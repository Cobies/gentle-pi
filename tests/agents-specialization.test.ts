import assert from "node:assert/strict";
import test from "node:test";
import { promptText, type TaskRequest } from "../lib/agents-runner.ts";
import {
	composeChildPrompt,
	parseSpecialization,
	renderSpecializationBlock,
	SPECIALIZATION_DOMAINS,
	SPECIALIZATION_LIMITS,
	type Specialization,
} from "../lib/agents-specialization.ts";

// Dynamic specialists: the ephemeral specialization block is a bounded, validated
// section of the child's prompt. No file is written, and without it every child
// prompt stays byte-identical to the pre-feature behavior.

const base: Specialization = {
	domain: "docs",
	mission: "Audit the documented API against the shipped code",
	knowledge: ["docs/api.md:42 — documents `find` as synchronous"],
	checklist: ["Contradictions between docs and code"],
	avoid: ["Rewriting the documentation"],
	output: "finding | path:line | evidence",
};

test("every declared domain parses and the closed vocabulary rejects anything else", () => {
	for (const domain of SPECIALIZATION_DOMAINS) {
		const parsed = parseSpecialization({ domain, mission: "m" });
		assert.equal(parsed.ok, true, `${domain} must parse`);
		if (parsed.ok) assert.equal(parsed.value.domain, domain);
	}
	const unknown = parseSpecialization({ domain: "legal", mission: "m" });
	assert.equal(unknown.ok, false);
	if (!unknown.ok) assert.match(unknown.error, /domain/);
});

test("a mission is mandatory and an empty or blank one is rejected", () => {
	for (const mission of [undefined, "", "   ", 42]) {
		const parsed = parseSpecialization({ domain: "code", mission });
		assert.equal(parsed.ok, false, `mission ${JSON.stringify(mission)} must be rejected`);
	}
});

test("the specialization suppresses whitespace, duplicates and empty entries", () => {
	const parsed = parseSpecialization({
		domain: " code ",
		mission: "  map the parser  ",
		knowledge: ["  lib/a.ts:1 — x  ", "lib/a.ts:1 — x", "   ", ""],
		checklist: [],
	});
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.value.domain, "code");
	assert.equal(parsed.value.mission, "map the parser");
	assert.deepEqual(parsed.value.knowledge, ["lib/a.ts:1 — x"]);
	assert.equal(parsed.value.output, undefined);
});

test("every bounded field rejects its own oversize shape instead of truncating silently", () => {
	const cases: Array<[string, Record<string, unknown>]> = [
		["mission", { mission: "x".repeat(SPECIALIZATION_LIMITS.mission + 1) }],
		["knowledge", { knowledge: Array.from({ length: SPECIALIZATION_LIMITS.knowledge + 1 }, (_, index) => `f.ts:${index}`) }],
		["checklist", { checklist: Array.from({ length: SPECIALIZATION_LIMITS.checklist + 1 }, (_, index) => `c${index}`) }],
		["avoid", { avoid: Array.from({ length: SPECIALIZATION_LIMITS.avoid + 1 }, (_, index) => `a${index}`) }],
		["item", { checklist: ["y".repeat(SPECIALIZATION_LIMITS.item + 1)] }],
		["output", { output: "z".repeat(SPECIALIZATION_LIMITS.output + 1) }],
		["knowledge", { knowledge: "lib/a.ts:1" }],
	];
	for (const [field, override] of cases) {
		const parsed = parseSpecialization({ domain: "code", mission: "m", ...override });
		assert.equal(parsed.ok, false, `${field} over its bound must be rejected`);
		if (!parsed.ok) assert.ok(parsed.error.includes(field) || /bound|shape|list|string/.test(parsed.error), parsed.error);
	}
});

test("the rendered block states the domain, mission, evidence, checklist, non-goals and output contract", () => {
	const block = renderSpecializationBlock(base);
	assert.match(block, /^## Dynamic specialization$/m);
	assert.match(block, /\*\*Domain:\*\* docs/);
	assert.match(block, /### Mission\nAudit the documented API against the shipped code/);
	assert.match(block, /### Evidence already established\n- docs\/api\.md:42/);
	assert.match(block, /### Checklist\n- \[ \] Contradictions between docs and code/);
	assert.match(block, /### Non-goals\n- Rewriting the documentation/);
	assert.match(block, /### Output contract\nfinding \| path:line \| evidence/);
});

test("the rendered block never exceeds its byte ceiling", () => {
	const maximal: Specialization = {
		domain: "custom",
		mission: "x".repeat(SPECIALIZATION_LIMITS.mission),
		knowledge: Array.from({ length: SPECIALIZATION_LIMITS.knowledge }, () => "k".repeat(SPECIALIZATION_LIMITS.item)),
		checklist: Array.from({ length: SPECIALIZATION_LIMITS.checklist }, () => "c".repeat(SPECIALIZATION_LIMITS.item)),
		avoid: Array.from({ length: SPECIALIZATION_LIMITS.avoid }, () => "a".repeat(SPECIALIZATION_LIMITS.item)),
		output: "o".repeat(SPECIALIZATION_LIMITS.output),
	};
	const block = renderSpecializationBlock(maximal);
	assert.ok(Buffer.byteLength(block, "utf8") <= SPECIALIZATION_LIMITS.blockBytes, `block was ${Buffer.byteLength(block, "utf8")} bytes`);
});

test("the child prompt gains the specialization after its context and keeps the old shape without one", () => {
	const plain = composeChildPrompt({ prompt: "task", context: undefined });
	assert.equal(plain, "task");
	assert.equal(composeChildPrompt({ prompt: "task", context: "ctx" }), "task\n\n## Context\nctx");
	const specialized = composeChildPrompt({ prompt: "task", context: "ctx", specialization: base });
	assert.equal(specialized, `task\n\n## Context\nctx\n\n${renderSpecializationBlock(base)}`);
	assert.ok(composeChildPrompt({ prompt: "task", context: undefined, specialization: base }).startsWith("task\n\n## Dynamic specialization"));
});

test("promptText is the single composition point every launcher already uses", () => {
	const task = { prompt: "task", context: "ctx" } as unknown as TaskRequest;
	assert.equal(promptText(task), "task\n\n## Context\nctx");
	const specialized = { prompt: "task", context: "ctx", specialization: base } as unknown as TaskRequest;
	assert.equal(promptText(specialized), composeChildPrompt({ prompt: "task", context: "ctx", specialization: base }));
});
