import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { __testing } from "../extensions/gentle-ai.ts";
import { installPackageAssets } from "../lib/agent-assets.ts";
import { discoverAgents } from "../lib/agents-config.ts";
import { isBoundedWriter, rejectUnscopedBoundedWriterDispatch } from "../lib/bounded-writer-admission.ts";

// dynamic-specialists T3 (S5, S6, S7, S8): the close-time skill curator. The
// generic archetypes stay steps of the process; curation is one more bounded
// writer step that runs at the close of a unit, writes project skills under
// `<cwd>/skills/` (never the generated `.atl/` index), and never runs inside
// the synchronous `session_shutdown` handler.

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ASSETS = join(PACKAGE_ROOT, "assets");
const CURATOR_ASSET = "agents/skill-curator.md";
const CURATION_ADDON = "orchestrator-curation.md";

// The archetype declares exactly these tools: read-only until the parent names
// `## Allowed edit surfaces`, then filesystem writes bounded to that section.
// `codemode` is declared because the curator discovers (registry, existing
// skills) and implements (SKILL.md files) in one turn: tests/packaged-agent-codemode
// requires every packaged agent to sit on one side of that classification, and a
// writing curator cannot take the review actor's deny-all allowlist.
const DECLARED_TOOLS = ["read", "grep", "find", "write", "edit", "ls", "codemode"];
// Every agent the package shipped before this one; the new asset must not
// perturb discovery of them.
const PREVIOUS_AGENTS = [
	"gentle-ai-explore",
	"gentle-ai-verify",
	"gentle-ai-worker",
	"jd-fix-agent",
	"jd-judge-a",
	"jd-judge-b",
	"review-readability",
	"review-reliability",
	"review-resilience",
	"review-risk",
];

const readAsset = (relative: string): string => readFileSync(join(ASSETS, relative), "utf8");

let scratch: string;
const previousConfigHome = process.env.GENTLE_PI_CONFIG_HOME;
before(() => {
	scratch = mkdtempSync(join(tmpdir(), "t3-curator-"));
	process.env.GENTLE_PI_CONFIG_HOME = join(scratch, "config");
});
after(() => {
	if (previousConfigHome === undefined) delete process.env.GENTLE_PI_CONFIG_HOME;
	else process.env.GENTLE_PI_CONFIG_HOME = previousConfigHome;
	rmSync(scratch, { recursive: true, force: true });
});

// Walk the real path a packaged agent takes: install into a fresh agent home,
// then discover and parse it with the agent runtime.
function withDiscoveredAgents(
	run: (agents: ReturnType<typeof discoverAgents>["agents"]) => void,
): void {
	const agentHome = mkdtempSync(join(tmpdir(), "t3-curator-home-"));
	const previousAgentHome = process.env.GENTLE_PI_AGENT_HOME;
	const empty = mkdtempSync(join(tmpdir(), "t3-curator-cwd-"));
	try {
		process.env.GENTLE_PI_AGENT_HOME = agentHome;
		installPackageAssets(agentHome, false);
		const { agents, errors } = discoverAgents({ cwd: empty, home: empty, agentHome });
		assert.deepEqual(errors, [], "every packaged agent, the curator included, must parse through the agent runtime");
		run(agents);
	} finally {
		if (previousAgentHome === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = previousAgentHome;
		rmSync(empty, { recursive: true, force: true });
		rmSync(agentHome, { recursive: true, force: true });
	}
}

test("the packaged curator is discovered with exactly its declared tools in task mode", () => {
	withDiscoveredAgents((agents) => {
		const curator = agents.find((agent) => agent.name === "skill-curator");
		assert.ok(curator, `assets/${CURATOR_ASSET} must reach the agent runtime as \`skill-curator\``);
		assert.deepEqual(curator.tools, DECLARED_TOOLS, "the curator declares exactly the filesystem tools it curates with");
		assert.equal(curator.mode, "task", "curation runs as one bounded task, not an interactive session");
		assert.ok(curator.description.length > 0, "the runtime reads a one-line description for the curator");
	});
});

test("PRESERVE: every agent the package shipped before is still discovered unchanged", () => {
	withDiscoveredAgents((agents) => {
		for (const name of PREVIOUS_AGENTS) assert.ok(agents.some((agent) => agent.name === name), `${name} must still be discovered`);
		const worker = agents.find((agent) => agent.name === "gentle-ai-worker");
		assert.deepEqual(worker?.tools, ["read", "grep", "find", "edit", "write", "bash", "codemode", "mem_save"], "the generic writer keeps its tools (S5: archetypes stay as they are)");
	});
});

test("the curator is a bounded writer: unscopeable dispatch is rejected, a skills surface admits it", () => {
	assert.equal(isBoundedWriter("skill-curator"), true, "the curator writes files, so it is admitted through the edit-surface guard");
	const task = "Curate the skills this work unit established.";
	assert.match(String(rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task, context: undefined })?.reason), /## Allowed edit surfaces/, "a curator run with no edit surfaces must be rejected with the fix");
	assert.equal(
		rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: `${task}\n\n## Allowed edit surfaces\n- skills/**\n`, context: undefined }),
		undefined,
		"a curator run naming `skills/**` is admitted",
	);
});

test("PRESERVE: the existing bounded writers keep their admission behavior", () => {
	const task = "Implement the change.";
	for (const name of ["gentle-ai-worker", "worker", "jd-fix-agent"]) {
		assert.equal(isBoundedWriter(name), true, `${name} must stay a bounded writer`);
		assert.equal(rejectUnscopedBoundedWriterDispatch({ agent: name, task, context: undefined })?.block, true, `${name} without surfaces must still be rejected`);
	}
	assert.equal(isBoundedWriter("skill-curator-impostor"), false, "the guard admits exact names only");
});

test("the rendered primary prompt points at the lazy close-time curation addon", () => {
	const prompt = __testing.buildGentlePrompt("gentleman", join(scratch, "project"), ["read", "bash", "edit", "write", "subagent_run"], undefined, undefined, "organic");
	assert.ok(prompt.includes(CURATION_ADDON), `the always-on prompt must name ${CURATION_ADDON} for the close-time curation step`);
	assert.ok(!prompt.includes("## Close-Time Skill Curation"), "the procedure stays in the lazy addon, never inline in the always-on prompt");
});

test("the curation addon carries the close procedure, the skills home, and the registry refresh", () => {
	const addon = readAsset(CURATION_ADDON);
	for (const clause of [
		"session_shutdown",
		"<cwd>/skills",
		"/skill-registry:refresh",
		"skill-curator",
		"## Allowed edit surfaces",
		".atl/skills",
		".atl/skill-registry.md",
		// S1 (revised): the close is mem_session_end only, never the summary.
		"mem_session_end",
		"`mem_session_summary` is not a close",
	]) assert.ok(addon.includes(clause), `${CURATION_ADDON} must carry: ${clause}`);
});

test("the curator asset pins the skill shape, the versionable home, and the generated index it never edits", () => {
	const asset = readAsset(CURATOR_ASSET);
	for (const clause of [
		"## Allowed edit surfaces",
		"<cwd>/skills/<slug>/SKILL.md",
		"skills/skill-creator/SKILL.md",
		"docs/skill-style-guide.md",
		"license: Apache-2.0",
		"Trigger: ",
		".atl/skill-registry.md",
		".atl/skills/",
		"no skill is warranted",
		"/skill-registry:refresh",
	]) assert.ok(asset.includes(clause), `${CURATOR_ASSET} must carry: ${clause}`);
});
