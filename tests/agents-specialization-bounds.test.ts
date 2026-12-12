import assert from "node:assert/strict";
import test from "node:test";
import { composeChildPrompt, parseSpecialization, renderSpecializationBlock, SPECIALIZATION_LIMITS as L, type Specialization } from "../lib/agents-specialization.ts";

// Dynamic specialists: every bound is a byte bound, so a value each field
// accepts can never be refused by the rendered block's ceiling afterwards.

const base = { domain: "code", mission: "m" } as const;
/** Exactly `bytes` UTF-8 bytes of two-byte characters, plus the ASCII tail that reaches the limit. */
const bytesOf = (bytes: number): string => `${"é".repeat(Math.floor(bytes / 2))}${"x".repeat(bytes % 2)}`;

test("every bound accepts its exact limit and refuses limit + 1 naming the limit", () => {
	assert.equal(parseSpecialization({ ...base, mission: "x".repeat(L.mission) }).ok, true);
	const missionOver = parseSpecialization({ ...base, mission: "x".repeat(L.mission + 1) });
	assert.equal(missionOver.ok, false);
	if (!missionOver.ok) assert.match(missionOver.error!, new RegExp(`${L.mission}-byte bound`));

	assert.equal(parseSpecialization({ ...base, checklist: ["y".repeat(L.item)] }).ok, true);
	const itemOver = parseSpecialization({ ...base, checklist: ["y".repeat(L.item + 1)] });
	assert.equal(itemOver.ok, false);
	if (!itemOver.ok) assert.match(itemOver.error!, new RegExp(`${L.item}-byte bound`));

	assert.equal(parseSpecialization({ ...base, output: "z".repeat(L.output) }).ok, true);
	assert.equal(parseSpecialization({ ...base, output: "z".repeat(L.output + 1) }).ok, false);

	for (const [field, max] of [["knowledge", L.knowledge], ["checklist", L.checklist], ["avoid", L.avoid]] as const) {
		const entries = Array.from({ length: max }, (_, index) => `${field}-${index}`);
		assert.equal(parseSpecialization({ ...base, [field]: entries }).ok, true, field);
		const over = parseSpecialization({ ...base, [field]: [...entries, `${field}-extra`] });
		assert.equal(over.ok, false, field);
		if (!over.ok) assert.match(over.error!, new RegExp(`${max}-entry bound`));
	}
});

test("a multibyte payload inside every field bound is accepted and still fits the ceiling", () => {
	const spec: Specialization = {
		domain: "docs",
		mission: bytesOf(L.mission),
		knowledge: Array.from({ length: L.knowledge }, (_, index) => `${bytesOf(L.item - 2)}${index}`),
		checklist: Array.from({ length: L.checklist }, (_, index) => `${bytesOf(L.item - 2)}${index}`),
		avoid: Array.from({ length: L.avoid }, (_, index) => `${bytesOf(L.item - 2)}${index}`),
		output: bytesOf(L.output),
	};
	const parsed = parseSpecialization(spec);
	assert.equal(parsed.ok, true, `a payload within every byte bound must parse: ${parsed.ok ? "" : parsed.error}`);
	if (!parsed.ok) return;
	const block = renderSpecializationBlock(parsed.value);
	assert.ok(Buffer.byteLength(block, "utf8") <= L.blockBytes, `block was ${Buffer.byteLength(block, "utf8")} bytes`);
});

test("an accepted value is never shortened: an at-limit entry survives verbatim", () => {
	const entry = "c".repeat(L.item);
	const parsed = parseSpecialization({ ...base, checklist: [entry] });
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.value.checklist[0], entry);
	assert.ok(renderSpecializationBlock(parsed.value).includes(`- [ ] ${entry}`));
});

test("a specialization is appended whole, so the pre-feature prompt stays its exact prefix", () => {
	const spec: Specialization = { domain: "research", mission: "cite every claim", knowledge: [], checklist: [], avoid: [], output: undefined };
	const plain = composeChildPrompt({ prompt: "task", context: "ctx" });
	assert.equal(composeChildPrompt({ prompt: "task", context: "ctx", specialization: spec }), `${plain}\n\n${renderSpecializationBlock(spec)}`);
});
