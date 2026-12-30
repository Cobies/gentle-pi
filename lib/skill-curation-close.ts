import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve } from "node:path";

// skill-curation-on-close (S1, S2, S6): where the user's own skills live, what
// the close of an Engram session asks the orchestrator to do, and the one
// absolute path the `## Allowed edit surfaces` rule admits outside the
// repository. Nothing here reads `process.env` and nothing throws: the caller
// supplies the environment, the home and the config home, and every failure is
// reported as a reason so the nudge always names a real, usable root.

/** The environment override, highest precedence. */
export const SKILL_CURATION_ROOT_ENV = "GENTLE_PI_SKILL_CURATION_ROOT";
/** `<configHome>/skill-curation.json`, second precedence: `{ "skillsRoot": "<absolute>" }`. */
export const SKILL_CURATION_CONFIG_FILE = "skill-curation.json";
/**
 * The Engram tool whose call closes the session: the one trigger (S1).
 * `mem_session_summary` is deliberately absent: it only writes a `session_summary`
 * observation and leaves the Engram session row open, so treating it as a close read
 * as "closed" while the session was still ended_at NULL (discovery obs #7975).
 */
export const SKILL_CURATION_CLOSE_TOOLS: readonly string[] = ["mem_session_end"];
/** The separator Pi uses between an MCP server id and its tool name. */
const MCP_TOOL_SEPARATOR = "__";
/** The prefix that marks a tool name as MCP-qualified. */
const MCP_TOOL_PREFIX = "mcp";
/** The visible message type the nudge is delivered under. */
export const SKILL_CURATION_NUDGE_TYPE = "gentle-pi.skill-curation";
/** The model-facing text stays under this many UTF-8 bytes. */
export const SKILL_CURATION_NUDGE_BYTE_LIMIT = 1200;

const DEFAULT_SEGMENTS = [".agents", "skills"];
// A generated index and the metadata that must never become a write surface.
const REJECTED_SEGMENTS: readonly { readonly segment: string; readonly reason: string }[] = [
	{ segment: ".atl", reason: "contains a `.atl` segment, which is a generated, gitignored index that does not survive the repository" },
	{ segment: ".git", reason: "is inside `.git`" },
	{ segment: ".ssh", reason: "is inside a secrets directory (`.ssh`)" },
	{ segment: ".aws", reason: "is inside a credentials directory (`.aws`)" },
	{ segment: ".gnupg", reason: "is inside a credentials directory (`.gnupg`)" },
	{ segment: "secrets", reason: "is inside a secrets directory (`secrets`)" },
	{ segment: "credentials", reason: "is inside a credentials directory (`credentials`)" },
];

export type SkillCurationRootSource = "env" | "config" | "default";

export interface SkillCurationFallback {
	readonly source: "env" | "config";
	readonly reason: string;
}

export interface SkillCurationRootResolution {
	/** The absolute skills root the nudge names and the admission admits. */
	readonly root: string;
	readonly source: SkillCurationRootSource;
	/** Why each higher-precedence source was skipped, in precedence order. */
	readonly fallbacks: readonly SkillCurationFallback[];
}

export interface SkillCurationRootInputs {
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly home: string;
	readonly configHome: string;
}

/** The documented default: the user's own skill directory, outside any repository. */
export function defaultSkillCurationRoot(home: string): string {
	return join(home, ...DEFAULT_SEGMENTS);
}

function segmentsOf(path: string): string[] {
	return path.replace(/\\/g, "/").split("/").filter(Boolean);
}

/** Strip trailing separators so the root and an entry can be compared exactly. */
function normalizeRoot(path: string): string {
	const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
	return resolve(trimmed);
}

function expandHome(candidate: string, home: string): string {
	const value = candidate.trim();
	if (value === "~") return home;
	if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
	return value;
}

/** Directories that are never a user's skills root, whatever the environment says. */
const SYSTEM_ROOT_SEGMENTS = new Set(["etc", "usr", "bin", "sbin", "lib", "lib32", "lib64", "libx32", "boot", "dev", "proc", "sys", "var", "root", "run", "opt", "srv"]);

/**
 * Validate one candidate root. Never throws: an unusable candidate returns the
 * exact reason the caller reports instead of a root.
 */
export function validateSkillCurationRoot(candidate: string, home: string): { root: string } | { reason: string } {
	if (typeof candidate !== "string" || candidate.trim() === "") return { reason: "is empty" };
	const expanded = expandHome(candidate, home);
	if (!isAbsolute(expanded)) return { reason: "is not an absolute path" };
	let root: string;
	try {
		root = normalizeRoot(expanded);
	} catch {
		return { reason: "could not be resolved" };
	}
	if (root === parse(root).root) return { reason: "is the filesystem root" };
	if (home && isAbsolute(home)) {
		const homeRoot = normalizeRoot(home);
		if (root === homeRoot) return { reason: "is the home directory itself; name the skills directory inside it" };
		// The configured root is the one path outside the repository the curator may
		// write. Inside the home is the owner's own choice. Outside it, a system root
		// (/etc, /usr, /var, ...) can never become that surface -- checked after the
		// home test so a home that itself lives under such a path still works.
		const fromHome = relative(homeRoot, root);
		const insideHome = fromHome !== "" && !fromHome.startsWith("..") && !isAbsolute(fromHome);
		if (!insideHome && SYSTEM_ROOT_SEGMENTS.has(segmentsOf(root)[0]?.toLowerCase() ?? "")) {
			return { reason: "is a system directory; a curation root must be a user-writable skills directory" };
		}
	}
	const segments = segmentsOf(root);
	for (const rejected of REJECTED_SEGMENTS) {
		if (segments.some(segment => segment.toLowerCase() === rejected.segment)) return { reason: rejected.reason };
	}
	return { root };
}

function readConfigRoot(configHome: string, home: string): { root: string } | { reason: string } | undefined {
	const file = join(configHome, SKILL_CURATION_CONFIG_FILE);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		// A missing file is the ordinary case: nothing was configured, nothing to report.
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		return { reason: `${file} could not be read (${(error as NodeJS.ErrnoException)?.code ?? "unknown error"})` };
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return { reason: `${file} is not valid JSON` };
	}
	const configured = value && typeof value === "object" && !Array.isArray(value) ? (value as { skillsRoot?: unknown }).skillsRoot : undefined;
	if (typeof configured !== "string" || configured.trim() === "") return { reason: `${file} has no string \`skillsRoot\`` };
	const validated = validateSkillCurationRoot(configured, home);
	return "root" in validated ? validated : { reason: `${file}: \`skillsRoot\` ${validated.reason}` };
}

/**
 * Resolve the skills root: `GENTLE_PI_SKILL_CURATION_ROOT`, then
 * `<configHome>/skill-curation.json`, then `<home>/.agents/skills`. An invalid
 * or unreadable source falls through to the next one and reports why; the
 * default always answers, so this never throws and never returns nothing.
 */
export function resolveSkillCurationRoot(inputs: SkillCurationRootInputs): SkillCurationRootResolution {
	// A missing or relative HOME must never produce a relative default root (A5).
	const home = typeof inputs.home === "string" && isAbsolute(inputs.home) ? inputs.home : homedir();
	const { configHome } = inputs;
	const fallbacks: SkillCurationFallback[] = [];
	const configured = inputs.env?.[SKILL_CURATION_ROOT_ENV];
	if (typeof configured === "string") {
		if (configured.trim() === "") fallbacks.push({ source: "env", reason: `${SKILL_CURATION_ROOT_ENV} is empty` });
		else {
			const validated = validateSkillCurationRoot(configured, home);
			if ("root" in validated) return { root: validated.root, source: "env", fallbacks };
			fallbacks.push({ source: "env", reason: `${SKILL_CURATION_ROOT_ENV} ${validated.reason}` });
		}
	}
	let fromConfig: { root: string } | { reason: string } | undefined;
	try {
		fromConfig = readConfigRoot(configHome, home);
	} catch (error) {
		fromConfig = { reason: `${join(configHome, SKILL_CURATION_CONFIG_FILE)} could not be read (${(error as NodeJS.ErrnoException)?.code ?? "unknown error"})` };
	}
	if (fromConfig) {
		if ("root" in fromConfig) return { root: fromConfig.root, source: "config", fallbacks };
		fallbacks.push({ source: "config", reason: fromConfig.reason });
	}
	return { root: defaultSkillCurationRoot(home), source: "default", fallbacks };
}

/**
 * The entries the curator's `## Allowed edit surfaces` section carries: the
 * resolved root itself. The root is not repository-relative, so it is the one
 * documented exception `lib/bounded-writer-admission.ts` admits when the
 * curator admission hands it the same root as `curationRoot`.
 */
export function curationSurfaceEntries(root: string): string[] {
	if (typeof root !== "string" || root.trim() === "" || !isAbsolute(root)) return [];
	let normalized: string;
	try {
		normalized = normalizeRoot(root);
	} catch {
		return [];
	}
	return normalized === parse(normalized).root ? [] : [normalized];
}

/** The slugs of the skills already under the root, sorted; a missing root lists nothing. */
export function listCurationSkills(root: string, limit = 200): string[] {
	try {
		return readdirSync(root, { withFileTypes: true })
			.filter(entry => entry.isDirectory() && !entry.name.startsWith(".") && !entry.name.includes("/") && !entry.name.includes("\\"))
			.map(entry => entry.name)
			.filter((name) => {
				try {
					return existsSync(join(root, name, "SKILL.md")) && statSync(join(root, name, "SKILL.md")).isFile();
				} catch {
					return false;
				}
			})
			.sort()
			.slice(0, Math.max(0, limit));
	} catch {
		return [];
	}
}

/**
 * The close tool a call names, or undefined (S1). Pi reports a memory tool under its bare
 * name, and through an MCP server as `mcp__<server>__<tool>`; comparing the whole string
 * stayed silent for every qualified close, which is indistinguishable from no trigger at
 * all. Only a leaf that is itself a close tool counts, so `mcp__engram__mem_save` never
 * fires it, and neither do the lookalikes `mem_session_end_v2`, `not_mem_session_end`, or a
 * qualification that names no server at all (`mcp__<tool>`, `mcp____<tool>`) -- Pi's own
 * parser requires both segments, so accepting them would invent a trigger.
 */
export function memoryCloseToolName(toolName: string): string | undefined {
	if (typeof toolName !== "string") return undefined;
	if (SKILL_CURATION_CLOSE_TOOLS.includes(toolName)) return toolName;
	const segments = toolName.split(MCP_TOOL_SEPARATOR);
	if (segments.length < 3 || segments[0] !== MCP_TOOL_PREFIX || segments[1] === "") return undefined;
	const leaf = segments.at(-1) ?? "";
	return SKILL_CURATION_CLOSE_TOOLS.includes(leaf) ? leaf : undefined;
}

/** True only for the Engram close tools, never in a child, never twice per session (S1). */
export function shouldNudgeSkillCuration(input: { readonly toolName: string; readonly isChild: boolean; readonly alreadyNudged: boolean }): boolean {
	if (input.isChild || input.alreadyNudged) return false;
	return memoryCloseToolName(input.toolName) !== undefined;
}

const SHOWN_SKILLS = 8;
const SHOWN_SLUG_BYTES = 32;

function shownSkills(existing: readonly string[]): { line: string; more: number } {
	const unique = [...new Set(existing)].slice(0, SHOWN_SKILLS).map((slug) => {
		if (Buffer.byteLength(slug) <= SHOWN_SLUG_BYTES) return slug;
		let shown = "";
		for (const char of slug) {
			if (Buffer.byteLength(shown + char) > SHOWN_SLUG_BYTES) break;
			shown += char;
		}
		return `${shown}…`;
	});
	return { line: unique.join(", "), more: Math.max(0, existing.length - unique.length) };
}

/**
 * The model-facing instruction (S1, S3): name the resolved root, ask for
 * exactly one `skill-curator` launch carrying that root as its surfaces, ask
 * it to improve an existing `SKILL.md` or create a new one, and keep "no skill
 * is warranted" a valid outcome. Bounded by SKILL_CURATION_NUDGE_BYTE_LIMIT.
 *
 * The `## Allowed edit surfaces` sample is the LAST block of the text and
 * carries only the root line. Copied verbatim into the task (the usual first
 * attempt), every line after that heading is inside the surfaces section, so
 * any prose placed after the root is read as an invalid entry and costs one
 * rejection per line (gentle-shell skill-curator first-launch defect).
 */
export function skillCurationNudgeText(input: { readonly root: string; readonly existingSkills: readonly string[] }): string {
	const root = input.root;
	const skills = shownSkills(input.existingSkills ?? []);
	const existing = skills.line === "" ? "none yet" : `${skills.line}${skills.more > 0 ? ` (+${skills.more} more)` : ""}`;
	const compose = (skills: string): string => `Skill curation is due: this session is closing.\n\nThe close is \`mem_session_end\`: \`mem_session_summary\` writes only an observation and leaves the Engram session open.

Resolved skills root: ${root}
Skills already there: ${skills}

Launch exactly ONE \`skill-curator\` subagent (subagent_run, agent: "skill-curator") for this close. Have it read what this session established and either IMPROVE the existing SKILL.md that already covers the subject, in place, or create ${root}/<slug>/SKILL.md for a subject none covers. Zero skills is valid: "no skill is warranted", with the reason each candidate failed. One launch, never two; never curate from this session yourself.

The root is the sole absolute path admitted, and only for this launch; other entries stay repository-relative. End the task with this section, root alone on its line and nothing after it; put evidence under a heading above:

## Allowed edit surfaces
${root}`;
	const text = compose(existing);
	// An unusually long root can still overflow the budget: the list is what gives way, never the root or the ask.
	if (Buffer.byteLength(text) <= SKILL_CURATION_NUDGE_BYTE_LIMIT) return text;
	return compose(input.existingSkills.length === 0 ? "none yet" : "not listed here; read the root");
}
