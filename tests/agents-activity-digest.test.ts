import assert from "node:assert/strict";
import test from "node:test";
import { buildActivityDigest, DIGEST_LIMITS } from "../lib/agents-activity-digest.ts";
import { applyTaskEvent, emptyThread, TASK_EVENT, type TaskThread } from "../lib/agents-protocol.ts";

// Dynamic specialists: the parent consults what the child DID, not just what it
// answered. The digest is bounded, deterministic, and honest about what the
// thread itself dropped.

let callId = 0;
function tool(thread: TaskThread, name: string, args: Record<string, unknown>, output = "", isError = false): TaskThread {
	const id = `${name}-${++callId}`;
	const started = applyTaskEvent(thread, { type: TASK_EVENT.TOOL_START, callId: id, name, args });
	return applyTaskEvent(started, { type: TASK_EVENT.TOOL_END, callId: id, output, isError });
}
function note(thread: TaskThread, text: string): TaskThread {
	return applyTaskEvent(thread, { type: TASK_EVENT.NOTE, text });
}

test("reads are reported by what they read, not by argument order", () => {
	let thread = emptyThread();
	thread = tool(thread, "read", { path: "lib/a.ts" }, "contents");
	thread = tool(thread, "grep", { pattern: "TODO", path: "lib" }, "3 matches");
	thread = tool(thread, "find", { pattern: "**/*.test.ts" }, "12 files");
	const digest = buildActivityDigest(thread);
	assert.equal(digest.counts.reads, 3);
	assert.equal(digest.counts.tools, 3);
	assert.match(digest.text, /read lib\/a\.ts/);
	assert.match(digest.text, /grep "TODO" in lib/);
	assert.match(digest.text, /find \*\*\/\*\.test\.ts/);
});

test("commands, writes, web, memory and nested delegation each land in their own section", () => {
	let thread = emptyThread();
	thread = tool(thread, "bash", { command: "pnpm test" }, "ok");
	thread = tool(thread, "edit", { path: "lib/b.ts" }, "edited");
	thread = tool(thread, "web_search", { query: "structured concurrency go" }, "results");
	thread = tool(thread, "mem_search", { query: "review authority" }, "2 hits");
	thread = tool(thread, "subagent_run", { agent: "gentle-ai-explore", label: "map config" }, "done");
	const digest = buildActivityDigest(thread);
	assert.equal(digest.counts.commands, 1);
	assert.equal(digest.counts.writes, 1);
	assert.equal(digest.counts.web, 1);
	assert.equal(digest.counts.memory, 1);
	assert.equal(digest.counts.delegations, 1);
	assert.match(digest.text, /### Commands\n- \$ pnpm test/);
	assert.match(digest.text, /### Writes\n- edit lib\/b\.ts/);
	assert.match(digest.text, /### Web\n/);
	assert.match(digest.text, /### Memory\n/);
	assert.match(digest.text, /### Delegation\n- gentle-ai-explore/);
});

test("a failed tool call is named with its own output, never reported as success", () => {
	let thread = emptyThread();
	thread = tool(thread, "bash", { command: "pnpm test" }, "1 test failed\nmore lines", true);
	const digest = buildActivityDigest(thread);
	assert.equal(digest.counts.failures, 1);
	assert.match(digest.text, /### Failures/);
	assert.match(digest.text, /bash — 1 test failed/);
});

test("an unrecognized tool is listed under its own name, never silently dropped", () => {
	let thread = emptyThread();
	thread = tool(thread, "mystery_tool", { arbitrary: true }, "fine");
	const digest = buildActivityDigest(thread);
	assert.match(digest.text, /### Other\n- mystery_tool/);
	assert.equal(digest.counts.tools, 1);
});

test("child notes reach the digest verbatim", () => {
	let thread = emptyThread();
	thread = note(thread, "docs/api.md contradicts lib/api.ts:42");
	const digest = buildActivityDigest(thread);
	assert.equal(digest.counts.notes, 1);
	assert.match(digest.text, /### Notes\n- docs\/api\.md contradicts lib\/api\.ts:42/);
});

test("a thread that dropped earlier items says so instead of implying completeness", () => {
	let thread = emptyThread();
	thread = tool(thread, "read", { path: "lib/a.ts" });
	thread = { ...thread, dropped: 7 };
	const digest = buildActivityDigest(thread);
	assert.match(digest.text, /7 earlier items were dropped/);
});

test("an empty thread states that nothing was recorded", () => {
	const digest = buildActivityDigest(emptyThread());
	assert.equal(digest.counts.tools, 0);
	assert.match(digest.text, /No tool activity recorded/);
	assert.equal(digest.truncated, false);
});

test("the digest never exceeds its byte budget and says when it bounded the activity", () => {
	let thread = emptyThread();
	for (let index = 0; index < 200; index += 1) thread = tool(thread, "read", { path: `lib/deeply/nested/path-${index}/file-${index}.ts` });
	const digest = buildActivityDigest(thread, { maxBytes: 1200 });
	assert.ok(digest.bytes <= 1200, `digest was ${digest.bytes} bytes`);
	assert.equal(digest.truncated, true);
	assert.match(digest.text, /bounded at 1200 bytes|… and \d+ more/);
	assert.ok(digest.entries < digest.counts.reads, "a bounded digest reports fewer entries than activity");
});

test("a byte cut names the sections that did not fit, never implying the earlier lines vanished", () => {
	let thread = emptyThread();
	for (let index = 0; index < 6; index += 1) thread = tool(thread, "read", { path: `lib/${index}/${"d".repeat(120)}.ts` });
	thread = tool(thread, "bash", { command: "pnpm test" }, "ok");
	thread = tool(thread, "write", { path: "lib/out.ts" }, "written");
	thread = tool(thread, "web_search", { query: "q" }, "hits");
	thread = tool(thread, "bash", { command: "pnpm build" }, "1 failing", true);
	thread = note(thread, "the docs contradict the code");
	const digest = buildActivityDigest(thread, { maxBytes: 700 });
	assert.ok(digest.bytes <= 700, `digest was ${digest.bytes} bytes`);
	assert.equal(digest.truncated, true);
	assert.match(digest.text, /bounded at 700 bytes/);
	assert.match(digest.text, /sections? dropped/, "the cut must say which sections did not fit");
	assert.doesNotMatch(digest.text, /earlier lines/, "the kept lines are the earlier ones: the marker must not invert that");
	assert.match(digest.text, /^## Activity digest$/m, "the summary always survives a byte cut");
});

test("the default byte budget is the documented one", () => {
	let thread = emptyThread();
	for (let index = 0; index < 400; index += 1) thread = tool(thread, "read", { path: `lib/${index}/file-with-a-long-name-${index}.ts` });
	const digest = buildActivityDigest(thread);
	assert.ok(digest.bytes <= DIGEST_LIMITS.maxBytes);
	assert.equal(digest.truncated, true);
});

test("tail selects the most recent activity so a long run can be read in slices", () => {
	let thread = emptyThread();
	for (const path of ["lib/1.ts", "lib/2.ts", "lib/3.ts", "lib/4.ts", "lib/5.ts"]) thread = tool(thread, "read", { path });
	const digest = buildActivityDigest(thread, { tail: 2 });
	assert.equal(digest.counts.tools, 2);
	assert.match(digest.text, /lib\/4\.ts/);
	assert.match(digest.text, /lib\/5\.ts/);
	assert.doesNotMatch(digest.text, /lib\/1\.ts/);
});

test("repeated reads of one file are represented once with a count", () => {
	let thread = emptyThread();
	for (let index = 0; index < 4; index += 1) thread = tool(thread, "read", { path: "lib/a.ts" });
	const digest = buildActivityDigest(thread);
	assert.equal(digest.counts.reads, 4);
	assert.equal(digest.text.match(/read lib\/a\.ts/g)?.length, 1);
	assert.match(digest.text, /read lib\/a\.ts \(×4\)/);
});
