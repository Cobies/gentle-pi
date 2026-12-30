import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test, { after } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGentleAiExtension } from "../extensions/gentle-ai.ts";
import { allowedEditSurfacesWithOptions, rejectUnscopedBoundedWriterDispatch } from "../lib/bounded-writer-admission.ts";
import {
	SKILL_CURATION_CLOSE_TOOLS,
	SKILL_CURATION_ROOT_ENV,
	curationSurfaceEntries,
	listCurationSkills,
	memoryCloseToolName,
	resolveSkillCurationRoot,
	shouldNudgeSkillCuration,
	skillCurationNudgeText,
	validateSkillCurationRoot,
} from "../lib/skill-curation-close.ts";

// skill-curation-on-close T1-T3 (S1, S2, S4, S6): the close trigger, the
// configurable curation root, and the one documented absolute-path exception to
// the `## Allowed edit surfaces` rule. The always-on prompt never carries the
// nudge text (its budget has zero headroom): the text comes from this module.

const scratchRoots: string[] = [];
after(() => {
	for (const dir of scratchRoots) rmSync(dir, { recursive: true, force: true });
});

function fixture(): { home: string; configHome: string } {
	const base = mkdtempSync(join(tmpdir(), "skill-curation-"));
	scratchRoots.push(base);
	const home = join(base, "home");
	const configHome = join(base, "config");
	mkdirSync(home, { recursive: true });
	mkdirSync(configHome, { recursive: true });
	return { home, configHome };
}

const DEFAULT_ROOT = (home: string) => join(home, ".agents", "skills");

function writeConfig(configHome: string, value: unknown): void {
	writeFileSync(join(configHome, "skill-curation.json"), typeof value === "string" ? value : JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// The resolver's precedence, and the reason a source was skipped.
// ---------------------------------------------------------------------------

test("the default root is <home>/.agents/skills when no source answers", () => {
	const { home, configHome } = fixture();
	const resolved = resolveSkillCurationRoot({ env: {}, home, configHome });
	assert.deepEqual(resolved, { root: DEFAULT_ROOT(home), source: "default", fallbacks: [] });
});

test("precedence: the environment variable wins over the config file and the default", () => {
	const { home, configHome } = fixture();
	const fromEnv = join(home, "env-skills");
	const fromConfig = join(home, "config-skills");
	writeConfig(configHome, { skillsRoot: fromConfig });
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: fromEnv }, home, configHome });
	assert.deepEqual(resolved, { root: fromEnv, source: "env", fallbacks: [] });
});

test("precedence: the config file answers when the environment variable is absent", () => {
	const { home, configHome } = fixture();
	const fromConfig = join(home, "config-skills");
	writeConfig(configHome, { skillsRoot: fromConfig });
	const resolved = resolveSkillCurationRoot({ env: {}, home, configHome });
	assert.deepEqual(resolved, { root: fromConfig, source: "config", fallbacks: [] });
});

test("a missing config file is the ordinary case and reports no fallback reason", () => {
	const { home, configHome } = fixture();
	const resolved = resolveSkillCurationRoot({ home, configHome });
	assert.equal(resolved.source, "default");
	assert.deepEqual(resolved.fallbacks, []);
});

test("an invalid environment value falls through to the config file and names why", () => {
	const { home, configHome } = fixture();
	const fromConfig = join(home, "config-skills");
	writeConfig(configHome, { skillsRoot: fromConfig });
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: "relative/skills" }, home, configHome });
	assert.equal(resolved.source, "config");
	assert.equal(resolved.root, fromConfig);
	assert.deepEqual(resolved.fallbacks.map(entry => entry.source), ["env"]);
	assert.match(resolved.fallbacks[0].reason, /not an absolute path/);
});

test("an empty environment value is treated as absent, and says so", () => {
	const { home, configHome } = fixture();
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: "   " }, home, configHome });
	assert.equal(resolved.source, "default");
	assert.deepEqual(resolved.fallbacks.map(entry => entry.source), ["env"]);
	assert.match(resolved.fallbacks[0].reason, /empty/);
});

test("a leading ~/ expands against the supplied home instead of the process home", () => {
	const { home, configHome } = fixture();
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: "~/.agents/skills" }, home, configHome });
	assert.equal(resolved.root, DEFAULT_ROOT(home));
	assert.equal(resolved.source, "env");
});

test("a trailing separator is normalized away so the root compares exactly", () => {
	const { home, configHome } = fixture();
	const root = join(home, "skills");
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: `${root}//` }, home, configHome });
	assert.equal(resolved.root, root);
});

// ---------------------------------------------------------------------------
// Every rejection reason: the resolver never throws and always reports why.
// ---------------------------------------------------------------------------

test("a relative path is rejected with its reason", () => {
	const { home, configHome } = fixture();
	assert.match(String((validateSkillCurationRoot("agents/skills", home) as { reason: string }).reason), /not an absolute path/);
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: "agents/skills" }, home, configHome });
	assert.equal(resolved.root, DEFAULT_ROOT(home));
	assert.match(resolved.fallbacks[0].reason, /not an absolute path/);
});

test("the filesystem root is rejected with its reason", () => {
	const { home, configHome } = fixture();
	assert.match(String((validateSkillCurationRoot("/", home) as { reason: string }).reason), /filesystem root/);
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: "/" }, home, configHome });
	assert.equal(resolved.root, DEFAULT_ROOT(home));
	assert.match(resolved.fallbacks[0].reason, /filesystem root/);
});

test("the home directory itself is rejected: it would make every path under it writable", () => {
	const { home, configHome } = fixture();
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: "~" }, home, configHome });
	assert.equal(resolved.root, DEFAULT_ROOT(home));
	assert.match(resolved.fallbacks[0].reason, /home directory/);
});

test("a `.atl` segment is rejected because that directory is a generated, gitignored index", () => {
	const { home, configHome } = fixture();
	const reason = String((validateSkillCurationRoot(join(home, ".atl", "skills"), home) as { reason: string }).reason);
	assert.match(reason, /\.atl/);
	assert.match(reason, /generated/);
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: join(home, ".atl", "skills") }, home, configHome });
	assert.equal(resolved.root, DEFAULT_ROOT(home));
});

test("a path inside `.git` is rejected", () => {
	const { home, configHome } = fixture();
	const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: join(home, "repo", ".git", "skills") }, home, configHome });
	assert.equal(resolved.root, DEFAULT_ROOT(home));
	assert.match(resolved.fallbacks[0].reason, /\.git/);
});

test("a path inside a secrets-looking directory is rejected", () => {
	const { home, configHome } = fixture();
	for (const directory of [".ssh", ".aws", ".gnupg", "secrets", "credentials"]) {
		const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: join(home, directory, "skills") }, home, configHome });
		assert.equal(resolved.root, DEFAULT_ROOT(home), directory);
		assert.match(resolved.fallbacks[0].reason, /secret|credential/i, directory);
	}
});

test("an unreadable or invalid config file falls back to the default and reports why", () => {
	const { home, configHome } = fixture();
	writeConfig(configHome, "{ this is not json");
	const invalid = resolveSkillCurationRoot({ env: {}, home, configHome });
	assert.equal(invalid.root, DEFAULT_ROOT(home));
	assert.equal(invalid.source, "default");
	assert.deepEqual(invalid.fallbacks.map(entry => entry.source), ["config"]);
	assert.match(invalid.fallbacks[0].reason, /not valid JSON/);

	writeConfig(configHome, { skillsRoot: 7 });
	const wrongType = resolveSkillCurationRoot({ env: {}, home, configHome });
	assert.equal(wrongType.root, DEFAULT_ROOT(home));
	assert.match(wrongType.fallbacks[0].reason, /skillsRoot/);

	writeConfig(configHome, { skillsRoot: "~/inside" });
	const homeRelative = resolveSkillCurationRoot({ env: {}, home, configHome });
	assert.equal(homeRelative.root, join(home, "inside"), "the config value expands ~/ like the environment variable");

	// A directory where the file belongs is a read failure, never a throw.
	rmSync(join(configHome, "skill-curation.json"), { force: true });
	mkdirSync(join(configHome, "skill-curation.json"));
	const unreadable = resolveSkillCurationRoot({ home, configHome });
	assert.equal(unreadable.root, DEFAULT_ROOT(home));
	assert.match(String(unreadable.fallbacks[0]?.reason), /could not be read/);
});

// ---------------------------------------------------------------------------
// The surfaces exception (S4): exactly the root and its descendants.
// ---------------------------------------------------------------------------

test("the curator surfaces entry is the resolved root itself", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	assert.deepEqual(curationSurfaceEntries(root), [root]);
	assert.deepEqual(curationSurfaceEntries(`${root}//`), [root]);
});

function curatorTask(entries: readonly string[]): string {
	return `Curate the skills this unit established.\n\n## Allowed edit surfaces\n${entries.join("\n")}\n`;
}

test("the admission accepts exactly the configured root and the paths under it", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	const options = { curationRoot: root };
	for (const entry of [root, join(root, "thesis-citations", "SKILL.md"), join(root, "thesis-citations")]) {
		assert.equal(
			rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: curatorTask([entry]), context: undefined }, options),
			undefined,
			`${entry} must be admitted under the curation root`,
		);
	}
	assert.deepEqual(allowedEditSurfacesWithOptions([curatorTask([root])], options), [root]);
	assert.deepEqual(
		allowedEditSurfacesWithOptions([curatorTask([join(root, "thesis-citations", "SKILL.md")])], options),
		[join(root, "thesis-citations", "SKILL.md")],
	);
	assert.equal(allowedEditSurfacesWithOptions([curatorTask(["/etc"])], options), undefined, "/etc is outside the root, so the reader rejects it too");
});

test("every other absolute path stays rejected with today's message", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	const options = { curationRoot: root };
	for (const entry of ["/etc", "~", join(home, "..", "other", ".agents", "skills"), "/home/other/.agents/skills"]) {
		const denied = rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: curatorTask([entry]), context: undefined }, options);
		assert.equal(denied?.block, true, `${entry} must stay rejected`);
		assert.match(String(denied?.reason), /is absolute or home-relative; use a repository-relative path/, String(entry));
	}
});

test("PRESERVE: without the option the curation root is rejected exactly as before", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	const denied = rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: curatorTask([root]), context: undefined });
	assert.equal(denied?.block, true);
	assert.match(String(denied?.reason), /is absolute or home-relative; use a repository-relative path/);
});

test("PRESERVE: the exception is the curator's alone; a generic writer is rejected for the same entry", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	const denied = rejectUnscopedBoundedWriterDispatch({ agent: "gentle-ai-worker", task: curatorTask([root]), context: undefined }, { curationRoot: root });
	assert.equal(denied?.block, true, "the absolute exception never reaches a generic writer");
});

test("PRESERVE: a repository-relative surface is still admitted with the option present", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	assert.equal(
		rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: curatorTask(["skills/**"]), context: undefined }, { curationRoot: root }),
		undefined,
	);
});

// ---------------------------------------------------------------------------
// The once-per-session truth table (S1).
// ---------------------------------------------------------------------------

test("the nudge fires only for the Engram close tools, never for a child, never twice", () => {
	assert.deepEqual([...SKILL_CURATION_CLOSE_TOOLS], ["mem_session_end"]);
	for (const toolName of SKILL_CURATION_CLOSE_TOOLS) {
		assert.equal(shouldNudgeSkillCuration({ toolName, isChild: false, alreadyNudged: false }), true, `${toolName} closes the session`);
		assert.equal(shouldNudgeSkillCuration({ toolName, isChild: true, alreadyNudged: false }), false, `${toolName} in a child must stay silent`);
		assert.equal(shouldNudgeSkillCuration({ toolName, isChild: false, alreadyNudged: true }), false, `${toolName} fires once per session`);
	}
	for (const toolName of ["mem_save", "mem_search", "mem_context", "bash", "subagent_run", ""]) {
		assert.equal(shouldNudgeSkillCuration({ toolName, isChild: false, alreadyNudged: false }), false, `${toolName} is not a close`);
	}
});

// S1 (revised): the Engram session is ended by `mem_session_end` only. A summary
// writes a `session_summary` observation and leaves the session row open, so it
// must never read as a close — the model used to say "closed" after it.
test("mem_session_summary is not a close, bare or MCP-qualified", () => {
	for (const toolName of ["mem_session_summary", "mcp__engram__mem_session_summary", "mcp__another-server__mem_session_summary"]) {
		assert.equal(memoryCloseToolName(toolName), undefined, `${toolName} must not resolve to a close`);
		assert.equal(shouldNudgeSkillCuration({ toolName, isChild: false, alreadyNudged: false }), false, `${toolName} is not a close`);
	}
	assert.equal(memoryCloseToolName("mem_session_end"), "mem_session_end");
	assert.equal(memoryCloseToolName("mcp__engram__mem_session_end"), "mem_session_end");
});

// Pi reports a memory tool under its bare name, and — through an MCP server — as
// `mcp__<server>__<tool>`. Both close the session; a lookalike leaf never does, and
// the qualification cannot smuggle in a non-close tool from the same server.
test("an MCP-qualified close tool nudges, and no lookalike name does", () => {
	for (const toolName of [
		"mcp__engram__mem_session_end",
		"mcp__another-server__mem_session_end",
	]) assert.equal(shouldNudgeSkillCuration({ toolName, isChild: false, alreadyNudged: false }), true, `${toolName} closes the session`);

	for (const toolName of [
		// A qualified non-close tool from the very server the trigger names.
		"mcp__engram__mem_save", "mcp__engram__mem_search", "mcp__engram__mem_context",
		// The summary is the classic false close: an observation, never an end.
		"mem_session_summary", "mcp__engram__mem_session_summary",
		// Close-tool lookalikes: a suffix, a prefix, and a leaf suffix.
		"mem_session_end_v2", "not_mem_session_end", "mem_session_endings",
		// Malformed qualifications that never resolve to a real leaf.
		"mcp__mem_session_end", "mem_session_end__extra", "mcp__engram__mem_session", "mcp__engram__mem_session_end__x",
	]) assert.equal(shouldNudgeSkillCuration({ toolName, isChild: false, alreadyNudged: false }), false, `${toolName} is not a close`);
});

// ---------------------------------------------------------------------------
// The model-facing text: it names the resolved root and asks for one launch.
// ---------------------------------------------------------------------------

test("the nudge names the resolved root, the surfaces section, and exactly one launch", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	const text = skillCurationNudgeText({ root, existingSkills: ["thesis-citations", "regulatory-corpus"] });
	assert.ok(text.includes(root), "the model must never invent where skills live");
	assert.ok(text.includes("## Allowed edit surfaces"), "the launch must carry the section the admission reads");
	assert.match(text, /exactly ONE/i);
	assert.match(text, /IMPROVE/i, "an existing skill is edited instead of duplicated");
	assert.match(text, /no skill is warranted/i, "zero skills stays a valid outcome");
	assert.ok(text.includes("thesis-citations"), "the existing skills the model must improve, not duplicate");
	assert.ok(Buffer.byteLength(text) <= 1200, `the nudge stays under 1200 bytes, measured ${Buffer.byteLength(text)}`);
});

test("the nudge text used verbatim as the curator task passes admission on the first launch", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	const text = skillCurationNudgeText({ root, existingSkills: ["thesis-citations"] });
	assert.deepEqual(
		allowedEditSurfacesWithOptions([text], { curationRoot: root }),
		[root],
		"copying the nudge into the task must not leave prose inside the `## Allowed edit surfaces` section",
	);
	assert.equal(
		rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: text }, { curationRoot: root }),
		undefined,
		"the first delegation is admitted, never rejected on the prose that follows the root",
	);
});

test("the nudge stays under budget with an empty skills root, a long root and a full list", () => {
	const longRoot = `/${"deeply-nested-skills/".repeat(4)}skills`;
	const text = skillCurationNudgeText({ root: longRoot, existingSkills: Array.from({ length: 40 }, (_, index) => `a-rather-long-skill-slug-${index}`) });
	assert.ok(Buffer.byteLength(text) <= 1200, `measured ${Buffer.byteLength(text)} with a long root and 40 skills`);
	assert.match(skillCurationNudgeText({ root: longRoot, existingSkills: [] }), /none yet/);
});

// ---------------------------------------------------------------------------
// The trigger itself (S1, S5): one visible message, primary only, once.
// ---------------------------------------------------------------------------

type ToolCallHandler = (event: { toolName: string; input: unknown }, ctx: ExtensionContext) => Promise<unknown>;

function harness(processEnv: Record<string, string>) {
	const handlers = new Map<string, ToolCallHandler>();
	const sent: { message: Record<string, unknown>; options: Record<string, unknown> | undefined }[] = [];
	const pi = {
		on(name: string, handler: ToolCallHandler) { handlers.set(name, handler); },
		events: { emit() {} },
		registerCommand() {},
		registerTool() {},
		sendMessage(message: Record<string, unknown>, options?: Record<string, unknown>) { sent.push({ message, options }); },
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null, processEnv })(pi);
	const toolCall = handlers.get("tool_call");
	assert.equal(typeof toolCall, "function");
	return { sent, toolCall: toolCall! };
}

function sessionContext(cwd: string, sessionId: string): ExtensionContext {
	const manager = {
		getSessionId: () => sessionId,
		getCwd: () => cwd,
		getBranch: () => [],
		getEntries: () => [],
	};
	return { cwd, hasUI: false, sessionManager: manager, ui: { notify() {}, setStatus() {}, confirm: async () => true } } as unknown as ExtensionContext;
}

async function closeToolCall(processEnv: Record<string, string>, toolName: string, sessionId: string) {
	const { sent, toolCall } = harness(processEnv);
	const cwd = mkdtempSync(join(tmpdir(), "skill-curation-cwd-"));
	scratchRoots.push(cwd);
	const ctx = sessionContext(cwd, sessionId);
	try { await toolCall({ toolName, input: {} }, ctx); } catch { /* The trigger's own effect is what this asserts. */ }
	return sent;
}

test("the Engram close fires one visible nudge naming the configured root", async () => {
	const { home, configHome } = fixture();
	const root = join(home, "skills");
	for (const toolName of SKILL_CURATION_CLOSE_TOOLS) {
		const sent = await closeToolCall({ GENTLE_PI_SKILL_CURATION_ROOT: root, GENTLE_PI_CONFIG_HOME: configHome }, toolName, `session-${toolName}`);
		assert.equal(sent.length, 1, `${toolName} must nudge exactly once`);
		assert.equal(sent[0].message.customType, "gentle-pi.skill-curation");
		assert.equal(sent[0].message.display, true, "the nudge is visible to the human");
		assert.ok(String(sent[0].message.content).includes(root), "the message names the resolved root");
		assert.deepEqual(sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	}
});

test("a second close in the same session is silent", async () => {
	const { home, configHome } = fixture();
	const root = join(home, "skills");
	const { sent, toolCall } = harness({ GENTLE_PI_SKILL_CURATION_ROOT: root, GENTLE_PI_CONFIG_HOME: configHome });
	const cwd = mkdtempSync(join(tmpdir(), "skill-curation-cwd-"));
	scratchRoots.push(cwd);
	const ctx = sessionContext(cwd, "one-session");
	// A summary is silent and must not spend the once-per-session claim: the end after it still nudges.
	try { await toolCall({ toolName: "mem_session_summary", input: {} }, ctx); } catch { /* Advisory only. */ }
	assert.equal(sent.length, 0, "a summary never nudges");
	for (const toolName of ["mem_session_end", "mem_session_end"]) {
		try { await toolCall({ toolName, input: {} }, ctx); } catch { /* Advisory only. */ }
	}
	assert.equal(sent.length, 1, "one nudge per session, whatever close tool follows it");
});

test("memoryCloseToolName is total, and a qualification with no server is silent", () => {
	for (const toolName of ["", "__", "mcp__", "mcp____", "mcp___", "\u0000", "a".repeat(100000),
		"__".repeat(50000) + "mem_session_end", "mcp__mem_session_end"]) {
		assert.equal(memoryCloseToolName(toolName), undefined, JSON.stringify(toolName.slice(0, 24)));
		assert.equal(shouldNudgeSkillCuration({ toolName, isChild: false, alreadyNudged: false }), false);
	}
	// Pi's own parser requires a non-empty server: `mcp____mem_session_end` names none.
	assert.equal(memoryCloseToolName("mcp____mem_session_end"), undefined);
	// An unusually long but well-formed server still resolves, so the guard rejects only the empty one.
	assert.equal(memoryCloseToolName("mcp__" + "s".repeat(50000) + "__mem_session_end"), "mem_session_end");
});

// The MCP qualification is a transport detail, not a second trigger: the once-per-session
// rule must hold across the bare and qualified spellings of the same close.
test("the mixed-spelling close claims the session on its FIRST close", async () => {
	const { home, configHome } = fixture();
	const root = join(home, "skills");
	const { sent, toolCall } = harness({ GENTLE_PI_SKILL_CURATION_ROOT: root, GENTLE_PI_CONFIG_HOME: configHome });
	const cwd = mkdtempSync(join(tmpdir(), "skill-curation-cwd-"));
	scratchRoots.push(cwd);
	const ctx = sessionContext(cwd, "mcp-claim-first");
	await toolCall({ toolName: "mcp__engram__mem_session_end", input: {} }, ctx);
	assert.equal(sent.length, 1, "the qualified spelling alone fires");
	assert.equal(sent[0].message.customType, "gentle-pi.skill-curation");
	assert.ok(String(sent[0].message.content).includes(root), "the message names the resolved root");
	await toolCall({ toolName: "mem_session_end", input: {} }, ctx);
	assert.equal(sent.length, 1, "the bare spelling cannot claim a second nudge");
});

// A suppressed close must not spend the once-per-session claim: the next close still nudges.
test("the aborted and root-less paths suppress without claiming the session", async () => {
	const { home, configHome } = fixture();
	const { sent, toolCall } = harness({ GENTLE_PI_SKILL_CURATION_ROOT: join(home, "skills"), GENTLE_PI_CONFIG_HOME: configHome });
	const cwd = mkdtempSync(join(tmpdir(), "skill-curation-cwd-"));
	scratchRoots.push(cwd);
	const aborted = { ...sessionContext(cwd, "aborted-session"), signal: { aborted: true } } as ExtensionContext;
	await toolCall({ toolName: "mem_session_end", input: {} }, aborted);
	assert.equal(sent.length, 0, "an aborted session is not nudged");
	await toolCall({ toolName: "mcp__engram__mem_session_end", input: {} }, sessionContext(cwd, "aborted-session"));
	assert.equal(sent.length, 1, "the suppressed close left no claim, so the next close still nudges");
});

test("a child session is never nudged", async () => {
	const { home, configHome } = fixture();
	const sent = await closeToolCall({ GENTLE_PI_SKILL_CURATION_ROOT: join(home, "skills"), GENTLE_PI_CONFIG_HOME: configHome, GENTLE_PI_AGENTS_CHILD: "1" }, "mem_session_end", "child");
	assert.deepEqual(sent, []);
});

test("another tool never nudges", async () => {
	const { home, configHome } = fixture();
	for (const toolName of ["mem_save", "bash"]) {
		const sent = await closeToolCall({ GENTLE_PI_SKILL_CURATION_ROOT: join(home, "skills"), GENTLE_PI_CONFIG_HOME: configHome }, toolName, `session-${toolName}`);
		assert.deepEqual(sent, [], toolName);
	}
});

// ---------------------------------------------------------------------------
// The bounded skills listing the nudge carries.
// ---------------------------------------------------------------------------

test("the listing names only directories that carry a SKILL.md", () => {
	const { home } = fixture();
	const root = join(home, "skills");
	mkdirSync(join(root, "b-skill"), { recursive: true });
	mkdirSync(join(root, "a-skill"), { recursive: true });
	mkdirSync(join(root, "not-a-skill"), { recursive: true });
	mkdirSync(join(root, ".hidden"), { recursive: true });
	writeFileSync(join(root, "a-skill", "SKILL.md"), "---\nname: a-skill\n---\n");
	writeFileSync(join(root, "b-skill", "SKILL.md"), "---\nname: b-skill\n---\n");
	writeFileSync(join(root, ".hidden", "SKILL.md"), "---\nname: .hidden\n---\n");
	assert.deepEqual(listCurationSkills(root), ["a-skill", "b-skill"]);
	assert.deepEqual(listCurationSkills(join(home, "missing")), [], "a root that does not exist yet lists nothing and never throws");
});

// Verification follow-ups (A1, A3, A5): a hostile root can never become the
// curator's write surface, and a failing nudge can never break the close tool.

test("a configured root outside the home directory is refused and the default answers", () => {
	const { home, configHome } = fixture();
	const defaultRoot = join(home, ".agents", "skills");
	for (const hostile of ["/etc", "/usr", "/var", "/boot"]) {
		const resolved = resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: hostile }, home, configHome });
		assert.equal(resolved.root, defaultRoot, hostile);
		assert.equal(resolved.source, "default", hostile);
		assert.match(resolved.fallbacks[0]!.reason, /system directory|is the filesystem root|is the home directory itself/, hostile);
	}
	// The owner's choice outside the home stays admitted as long as it is not a system root.
	assert.equal(resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: join(home, "..", "documentation-skills") }, home, configHome }).root, join(home, "..", "documentation-skills"));
	const chosen = join(home, "documentation-skills");
	assert.equal(resolveSkillCurationRoot({ env: { [SKILL_CURATION_ROOT_ENV]: chosen }, home, configHome }).root, chosen);
});

test("a relative or missing home never yields a relative default root", () => {
	for (const home of ["", "relative/home", undefined as unknown as string]) {
		const resolved = resolveSkillCurationRoot({ home, configHome: "/tmp/config", env: {} });
		assert.equal(isAbsolute(resolved.root), true, `home ${String(home)} produced ${resolved.root}`);
	}
});

test("the Engram close never throws and never blocks when the nudge cannot be sent", async () => {
	const { home, configHome } = fixture();
	const handlers = new Map<string, ToolCallHandler>();
	const pi = {
		on(name: string, handler: ToolCallHandler) { handlers.set(name, handler); },
		events: { emit() {} },
		registerCommand() {},
		registerTool() {},
		sendMessage() { throw new Error("send failed"); },
	} as unknown as ExtensionAPI;
	createGentleAiExtension({ nativeReviewCli: null, processEnv: { [SKILL_CURATION_ROOT_ENV]: join(home, "skills"), GENTLE_PI_CONFIG_HOME: configHome } })(pi);
	const cwd = mkdtempSync(join(tmpdir(), "skill-curation-throw-"));
	scratchRoots.push(cwd);
	for (const toolName of SKILL_CURATION_CLOSE_TOOLS) {
		const toolCall = handlers.get("tool_call")!;
		await assert.doesNotReject(async () => toolCall({ toolName, input: {} }, sessionContext(cwd, `throw-${toolName}`)));
		assert.equal(await toolCall({ toolName, input: {} }, sessionContext(cwd, `throw-again-${toolName}`)), undefined, toolName);
	}
});
