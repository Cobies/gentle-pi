import assert from "node:assert/strict";
import test from "node:test";
import { writerDispatchPrompt, rejectUnscopedBoundedWriterDispatch, allowedEditSurfacesWithOptions } from "../lib/bounded-writer-admission.ts";

const root = "/tmp/curation-root";
const options = { curationRoot: root };
const md = (path: string) => `Do it.\n\n## Allowed edit surfaces\n${path}\n`;

test("merge risk 1: structured surfaces only for generic writers", () => {
	for (const agent of ["skill-curator", "jd-fix-agent", "gentle-ai-verify"]) {
		const input = { agent, task: "Do it.", allowed_edit_surfaces: ["src/a.ts"] };
		assert.match(rejectUnscopedBoundedWriterDispatch(input, options)?.reason ?? "", /only for worker and gentle-ai-worker/);
		assert.throws(() => writerDispatchPrompt(input, "Do it."), /only for worker and gentle-ai-worker/);
	}
	const writer = { agent: "worker", task: "Do it.", allowed_edit_surfaces: ["src/b.ts", "`docs/a b.md`", "src/b.ts"] };
	assert.equal(rejectUnscopedBoundedWriterDispatch(writer, options), undefined);
	assert.equal(writerDispatchPrompt(writer, "Do it."), "Do it.\n\n## Allowed edit surfaces\n`docs/a b.md`\n`src/b.ts`\n");
	assert.match(rejectUnscopedBoundedWriterDispatch({ ...writer, task: md("src/a.ts") })?.reason ?? "", /not both/);
});

test("merge risk 1: curationRoot exception stays curator-only", () => {
	assert.equal(rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: md(`${root}/x/SKILL.md`) }, options), undefined);
	assert.ok(rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: md(`${root}/x/SKILL.md`) })?.block);
	assert.ok(rejectUnscopedBoundedWriterDispatch({ agent: "skill-curator", task: md("/etc/passwd") }, options)?.block);
	assert.deepEqual(allowedEditSurfacesWithOptions([md(root)], options), [root]);
	for (const agent of ["worker", "gentle-ai-worker", "jd-fix-agent"]) {
		assert.ok(rejectUnscopedBoundedWriterDispatch({ agent, task: md(`${root}/x/SKILL.md`) }, options)?.block);
	}
});
