import assert from "node:assert/strict";
import test from "node:test";
import { buildActivityDigest, DIGEST_LIMITS } from "../lib/agents-activity-digest.ts";
import { applyTaskEvent, emptyThread, TASK_EVENT, type TaskThread } from "../lib/agents-protocol.ts";

// Dynamic specialists S4 limits: the digest honours the ceiling it is given, says
// when the 256-byte floor raised it, and reports which slice a tail read. The
// TOOL rejects a tail or ceiling that is not positive; this module documents the
// library fallback it applies once a caller hands it a usable number.

let callId = 0;
function read(thread: TaskThread, path: string): TaskThread {
	const id = `read-${++callId}`;
	const started = applyTaskEvent(thread, { type: TASK_EVENT.TOOL_START, callId: id, name: "read", args: { path } });
	return applyTaskEvent(started, { type: TASK_EVENT.TOOL_END, callId: id, output: "", isError: false });
}

function busyThread(): TaskThread {
	let thread = emptyThread();
	for (let index = 0; index < 80; index += 1) thread = read(thread, `lib/very/deep/path/number-${index}/module-${index}.ts`);
	for (let index = 0; index < 5; index += 1) {
		const id = `bash-${index}`;
		const started = applyTaskEvent(thread, { type: TASK_EVENT.TOOL_START, callId: id, name: "bash", args: { command: `pnpm run step-${index}` } });
		thread = applyTaskEvent(started, { type: TASK_EVENT.TOOL_END, callId: id, output: "", isError: false });
	}
	return applyTaskEvent(thread, { type: TASK_EVENT.NOTE, text: "docs contradict lib/a.ts:9" });
}

test("every ceiling at or above the documented floor is respected", () => {
	const thread = busyThread();
	for (const maxBytes of [DIGEST_LIMITS.maxBytes, 4_000, 1_200, 700, 256]) {
		const digest = buildActivityDigest(thread, { maxBytes });
		assert.ok(digest.bytes <= maxBytes, `maxBytes ${maxBytes} produced ${digest.bytes} bytes`);
		assert.match(digest.text, /^## Activity digest$/m, `maxBytes ${maxBytes} kept the summary header`);
	}
});

test("a ceiling below the 256-byte floor is raised to it and the digest names the raised ceiling", () => {
	const digest = buildActivityDigest(busyThread(), { maxBytes: 100 });
	assert.ok(digest.bytes > 100, "the floor, not the request, decides");
	assert.ok(digest.bytes <= 256, `floor exceeded: ${digest.bytes}`);
	assert.match(digest.text, /bounded at 256 bytes|… and \d+ more/);
	assert.equal(digest.truncated, true);
});

test("a positive tail reports which slice of the thread it read", () => {
	const digest = buildActivityDigest(busyThread(), { tail: 3 });
	assert.equal(digest.counts.tools, 2, "two of the last three items are tool calls");
	assert.match(digest.text, /last 3 of \d+ thread items/);
});

test("the library treats a non-positive or unusable tail as no tail, and then claims no slice", () => {
	const thread = busyThread();
	const whole = buildActivityDigest(thread);
	for (const tail of [0, -3, Number.NaN]) {
		const digest = buildActivityDigest(thread, { tail });
		assert.equal(digest.counts.tools, whole.counts.tools, `tail ${String(tail)} must not slice`);
		assert.doesNotMatch(digest.text, /thread items/, `tail ${String(tail)} must not claim a slice`);
	}
});
