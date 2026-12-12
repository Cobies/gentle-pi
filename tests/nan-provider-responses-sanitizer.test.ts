import assert from "node:assert/strict";
import test from "node:test";
import { lazyApi } from "@earendil-works/pi-ai";
import { createNanProviderConfig, stripResponsesOutputOnlyFields } from "../lib/nan-provider.ts";

// Pi replays finished history on /responses with output-only fields NaN refuses as input
// parameters (HTTP 400 `Unknown parameter: 'input[N].status'`). These probes pin the strip
// down to exactly those fields, on /responses only, and the unchanged completions path.

const signature = JSON.stringify({ v: 1, id: "msg_abc", phase: "final_answer" });
const responsesHistory = [
	{ role: "user", content: [{ type: "text", text: "first" }], timestamp: 1 },
	{ role: "assistant", content: [
		{ type: "text", text: "earlier answer", textSignature: signature },
		{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "a" } },
	], api: "openai-responses", provider: "nan", model: "gpt-6.1-sol",
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 2 },
	{ role: "toolResult", toolCallId: "call_1|fc_1", toolName: "read",
		content: [{ type: "text", text: "file" }], isError: false, timestamp: 3 },
	{ role: "user", content: [{ type: "text", text: "second" }], timestamp: 4 },
];
const completionsHistory = [
	{ role: "user", content: [{ type: "text", text: "first" }], timestamp: 1 },
	{ role: "assistant", content: [{ type: "text", text: "earlier" }], api: "openai-completions", provider: "nan",
		model: "deepseek-v4-flash", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: 2 },
	{ role: "user", content: [{ type: "text", text: "second" }], timestamp: 3 },
];
const sseResponses = 'data: {"type":"response.completed","response":{"id":"synthetic","status":"completed","output":[]}}\n\n';
const sseCompletions = 'data: {"id":"x","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
type Sink = { url?: string; body?: string };
const capture = (sink: Sink, stream: string) => async (input: string | URL | Request, init?: RequestInit) => {
	sink.url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	sink.body = String(init?.body);
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
};
const drain = async (stream: AsyncIterable<unknown>) => { for await (const _ of stream) void _; };
const findModel = (id: string) => {
	const model = createNanProviderConfig().getModels().find((candidate) => candidate.id === id);
	assert.ok(model, `${id} must be in the catalog`);
	return model;
};

test("the sanitizer drops only status and phase, keeps every other field, and is idempotent", () => {
	// A body it cannot parse, or with nothing to strip, must be returned byte-identically.
	for (const body of ["", "not json", "{", '{"model":"m","messages":[]}', '{"model":"m","input":"text"}', '{"input":[]}'])
		assert.equal(stripResponsesOutputOnlyFields(body), body, `must forward ${JSON.stringify(body)} unchanged`);
	const stripped = stripResponsesOutputOnlyFields(JSON.stringify({
		model: "m", input: [
			{ type: "message", role: "assistant", status: "completed", phase: "final_answer",
				id: "m1", content: [{ type: "output_text", text: "a", status: "nested" }] },
			{ type: "function_call", status: "completed", id: "fc_1", call_id: "c1", name: "n", arguments: "{}" },
			"scalar", null,
		], max_output_tokens: 128000,
	}));
	// Item-level output-only fields go; nested same-named keys, other fields and item order stay.
	assert.deepEqual(JSON.parse(stripped), {
		model: "m", input: [
			{ type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "a", status: "nested" }] },
			{ type: "function_call", id: "fc_1", call_id: "c1", name: "n", arguments: "{}" },
			"scalar", null,
		], max_output_tokens: 128000,
	});
	assert.deepEqual(Object.keys(JSON.parse(stripped)), ["model", "input", "max_output_tokens"]);
	assert.equal(stripResponsesOutputOnlyFields(stripped), stripped, "stripping must be idempotent");
});

test("NaN /responses requests strip the replayed output-only fields and keep the turn intact", async () => {
	const model = findModel("gpt-6.1-sol");
	const sink: Sink = {};
	await drain(createNanProviderConfig().streamSimple(model, { messages: responsesHistory } as never, {
		apiKey: "synthetic-key", fetch: capture(sink, sseResponses) as never, maxRetries: 0, maxTokens: 16, timeoutMs: 5000,
	}));
	assert.equal(sink.url, "https://api.nan.builders/v1/responses");
	const body = JSON.parse(String(sink.body));
	assert.equal(body.model, "gpt-6.1-sol");
	assert.equal(body.input.length, 5, "no replayed item may be dropped");
	assert.equal(JSON.stringify(body.input).includes('"status"'), false, "no input item may replay status");
	assert.equal(JSON.stringify(body.input).includes('"phase"'), false, "no input item may replay phase");
	// The replayed turn survives without its output-only fields.
	const message = body.input.find((item: Record<string, unknown>) => item.type === "message");
	assert.equal(message.id, "msg_abc");
	assert.match(JSON.stringify(message.content), /earlier answer/);
	const call = body.input.find((item: Record<string, unknown>) => item.type === "function_call");
	assert.equal(call.id, "fc_1");
	assert.equal(call.call_id, "call_1");
	assert.equal(call.name, "read");
	assert.equal(call.arguments, '{"path":"a"}');
	assert.ok(body.input.some((item: Record<string, unknown>) => item.type === "function_call_output" && item.call_id === "call_1"));
});

test("a /responses body with nothing to strip reaches the wire byte-identically", async () => {
	const model = findModel("gpt-6.1-terra");
	const responses = await lazyApi(() => import("@earendil-works/pi-ai/api/openai-responses"));
	const fresh = { messages: [{ role: "user", content: [{ type: "text", text: "fresh" }], timestamp: 1 }] };
	const viaProvider: Sink = {};
	const viaPiAi: Sink = {};
	const options = (sink: Sink) => ({ apiKey: "k", fetch: capture(sink, sseResponses) as never, maxRetries: 0, maxTokens: 16, timeoutMs: 5000 });
	await drain(createNanProviderConfig().streamSimple(model, fresh as never, options(viaProvider)));
	await drain(responses.streamSimple({ ...model }, fresh as never, options(viaPiAi)));
	assert.equal(viaProvider.body, viaPiAi.body, "an untouched body must be forwarded byte-identically");
});

test("/chat/completions requests reach NaN exactly as Pi builds them on both entry points", async () => {
	const model = findModel("deepseek-v4-flash");
	const completions = await lazyApi(() => import("@earendil-works/pi-ai/api/openai-completions"));
	const options = (sink: Sink) => ({ apiKey: "k", fetch: capture(sink, sseCompletions) as never, maxRetries: 0, maxTokens: 16, timeoutMs: 5000 });
	const viaPiAi: Sink = {};
	await drain(completions.streamSimple({ ...model }, { messages: completionsHistory } as never, options(viaPiAi)));
	for (const entry of ["stream", "streamSimple"] as const) {
		const viaProvider: Sink = {};
		await drain(createNanProviderConfig()[entry](model, { messages: completionsHistory } as never, options(viaProvider) as never));
		assert.equal(viaProvider.url, viaPiAi.url, `${entry} url`);
		assert.equal(viaProvider.body, viaPiAi.body, `${entry} must not rewrite the completions body`);
	}
});

test("stream and streamSimple tolerate the documented omitted options", () => {
	const model = findModel("gpt-6.1-sol");
	const context = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] };
	const provider = createNanProviderConfig();
	// Provider.stream/streamSimple declare `options?`, so an omitted argument must not throw.
	for (const entry of ["stream", "streamSimple"] as const)
		assert.doesNotThrow(() => { provider[entry](model, context as never); }, `${entry} must tolerate omitted options`);
});
