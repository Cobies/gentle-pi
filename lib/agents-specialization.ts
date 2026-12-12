// Gentle Agents dynamic specialization (ephemeral).
//
// A subagent archetype is a STEP of the process (explore, apply, verify). The
// expertise for one case comes from here: a bounded, validated block composed
// into the child's prompt at launch. Nothing is written to disk, so a
// specialist exists only for the task that requested it, and a request without
// a specialization composes exactly like it did before this module existed.

export const SPECIALIZATION_DOMAINS = ["code", "docs", "research", "data", "infra", "design", "custom"] as const;
export type SpecializationDomain = (typeof SPECIALIZATION_DOMAINS)[number];

export interface Specialization {
	domain: SpecializationDomain;
	mission: string;
	knowledge: string[];
	checklist: string[];
	avoid: string[];
	output: string | undefined;
}

// Bounds exist so an inline specialization can never inflate the child's prompt
// out of budget: the maximal valid specialization still renders under blockBytes.
// Bounds are UTF-8 BYTES, not characters: a char bound lets a multibyte payload
// (Spanish accents, CJK) render past the block ceiling, which then refuses a
// value every per-field bound accepted. 700 + 700 + 18x280 = 6,440 bytes, so the
// maximal valid specialization always fits under blockBytes by construction.
export const SPECIALIZATION_LIMITS = {
	mission: 700,
	item: 280,
	knowledge: 8,
	checklist: 6,
	avoid: 4,
	output: 700,
	blockBytes: 8_192,
} as const;

const DOMAIN_GUIDANCE: Record<SpecializationDomain, string> = {
	code: "Ground every statement in the code you read; cite path:line for each claim.",
	docs: "The documents are the subject: quote the exact lines you compare, and name what the code or the request actually says.",
	research: "Separate what a source states from what you infer; cite each source.",
	data: "Name the dataset, the query and the row counts behind every number you report.",
	infra: "Name the environment, the command and its observed output; never generalize from one run.",
	design: "Judge the rendered interface: name the screen, the state, and the rule or token that fails.",
	custom: "Write the domain's own acceptance criteria into the checklist before you start.",
};

export interface SpecializationParse {
	ok: boolean;
	value?: Specialization;
	error?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// Validation throws locally and parseSpecialization converts it, so the checked
// value is used directly instead of threading a result union through six fields.
class InvalidSpecialization extends Error {}

function text(raw: unknown, field: string, limit: number, required: boolean): string | undefined {
	if (raw === undefined || raw === null) {
		if (required) throw new InvalidSpecialization(`specialization.${field} is required`);
		return undefined;
	}
	if (typeof raw !== "string") throw new InvalidSpecialization(`specialization.${field} must be a string`);
	const value = raw.trim();
	if (value.length === 0) {
		if (required) throw new InvalidSpecialization(`specialization.${field} is required`);
		return undefined;
	}
	if (value.length > limit) throw new InvalidSpecialization(`specialization.${field} exceeds its ${limit}-byte bound (${Buffer.byteLength(value, "utf8")})`);
	return value;
}

function list(raw: unknown, field: string, maxItems: number): string[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw new InvalidSpecialization(`specialization.${field} must be a list of strings`);
	const kept: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry !== "string") throw new InvalidSpecialization(`specialization.${field} must be a list of strings`);
		const value = entry.trim();
		if (value.length === 0 || seen.has(value)) continue;
		if (value.length > SPECIALIZATION_LIMITS.item) throw new InvalidSpecialization(`specialization.${field} entry exceeds its ${SPECIALIZATION_LIMITS.item}-byte bound (${Buffer.byteLength(value, "utf8")})`);
		seen.add(value);
		kept.push(value);
	}
	if (kept.length > maxItems) throw new InvalidSpecialization(`specialization.${field} exceeds its ${maxItems}-entry bound (${kept.length})`);
	return kept;
}

/** Validates and normalizes one ephemeral specialization; never truncates silently. */
export function parseSpecialization(raw: unknown): SpecializationParse {
	try {
		if (!isRecord(raw)) throw new InvalidSpecialization("specialization must be an object");
		const domain = text(raw.domain, "domain", 32, true)!;
		if (!SPECIALIZATION_DOMAINS.includes(domain as SpecializationDomain)) {
			throw new InvalidSpecialization(`specialization.domain must be one of ${SPECIALIZATION_DOMAINS.join(", ")} (got "${domain}")`);
		}
		const value: Specialization = {
			domain: domain as SpecializationDomain,
			mission: text(raw.mission, "mission", SPECIALIZATION_LIMITS.mission, true)!,
			knowledge: list(raw.knowledge, "knowledge", SPECIALIZATION_LIMITS.knowledge),
			checklist: list(raw.checklist, "checklist", SPECIALIZATION_LIMITS.checklist),
			avoid: list(raw.avoid, "avoid", SPECIALIZATION_LIMITS.avoid),
			output: text(raw.output, "output", SPECIALIZATION_LIMITS.output, false),
		};
		// Defense in depth: the per-field bounds above are the contract, this keeps a
		// future field change from silently breaking the prompt budget.
		const bytes = Buffer.byteLength(renderSpecializationBlock(value), "utf8");
		if (bytes > SPECIALIZATION_LIMITS.blockBytes) throw new InvalidSpecialization(`specialization block exceeds its ${SPECIALIZATION_LIMITS.blockBytes}-byte ceiling (${bytes})`);
		return { ok: true, value };
	} catch (error) {
		if (error instanceof InvalidSpecialization) return { ok: false, error: error.message };
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Renders one specialization as its own child-prompt section. Deterministic for a given value. */
export function renderSpecializationBlock(spec: Specialization): string {
	const lines = ["## Dynamic specialization", "", `**Domain:** ${spec.domain}`, "", DOMAIN_GUIDANCE[spec.domain], "", "### Mission", spec.mission];
	if (spec.knowledge.length > 0) lines.push("", "### Evidence already established", ...spec.knowledge.map((entry) => `- ${entry}`));
	if (spec.checklist.length > 0) lines.push("", "### Checklist", ...spec.checklist.map((entry) => `- [ ] ${entry}`));
	if (spec.avoid.length > 0) lines.push("", "### Non-goals", ...spec.avoid.map((entry) => `- ${entry}`));
	if (spec.output) lines.push("", "### Output contract", spec.output);
	return lines.join("\n");
}

export interface ChildPromptInput {
	prompt: string;
	context: string | undefined;
	specialization?: Specialization;
}

/** The single composition point for a child's prompt: task, then context, then the ephemeral specialization. */
export function composeChildPrompt({ prompt, context, specialization }: ChildPromptInput): string {
	const sections = [prompt];
	if (context) sections.push(`## Context\n${context}`);
	if (specialization) sections.push(renderSpecializationBlock(specialization));
	return sections.join("\n\n");
}
