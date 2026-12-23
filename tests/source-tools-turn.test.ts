// End to end: a real chat turn (only the model's HTTP endpoint is faked) in
// each mode offers the source tools and feeds the file's text to the model.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-source-turn-"));
process.env.LH_DATA_DIR = scratch;
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { writeSettings } = await import("../src/store/settings.ts");
const { authorizeFixture } = await import("./helpers/custom-provider-auth.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { stores } = await import("../src/server/stores.ts");

const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; fs.rmSync(scratch, { recursive: true, force: true }); });

const model = { provider: "custom", id: "m" };
writeSettings({ version: 1, models: { strong: model, cheap: model }, customProvider: authorizeFixture({
	baseUrl: "http://fake/v1", authMode: "keyless", models: [{ id: "m", context: 100_000, maxTokens: 512 }],
}) });

stores.graphStore.upsertSource({ id: "src_abc", filePath: "Course/sealed.md", importedAt: "2026-11-01T00:00:00Z" });
stores.graphStore.writeSourceText("src_abc", "SEALED-SOURCE-TEXT");

type Body = { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
let requests: Body[] = [];
const sse = (delta: object, finish: string) => new Response(
	`data: ${JSON.stringify({ id: "f", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
	`data: ${JSON.stringify({ id: "f", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
	{ headers: { "content-type": "text/event-stream" } });
globalThis.fetch = async (_url, init) => {
	const body = JSON.parse(String(init?.body)) as Body;
	requests.push(body);
	if (!body.tools) return sse({ role: "assistant", content: "Title" }, "stop");
	if (body.messages.at(-1)!.role === "tool") return sse({ role: "assistant", content: "Ready." }, "stop");
	return sse({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function",
		function: { name: "read_source", arguments: JSON.stringify({ source: "sealed.md" }) } }] }, "tool_calls");
};

async function turn(chatId: string) {
	requests = [];
	const ack = await handleChatRequest(new Request("http://test/api/chat", {
		method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input: { type: "text", text: "use sealed.md" } }),
	}));
	assert.equal(ack.status, 200);
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	const agent = requests.filter((r) => r.tools);
	const names = agent[0]!.tools!.map((t) => t.function.name);
	assert.ok(names.includes("list_sources") && names.includes("read_source"), names.join());
	assert.match(JSON.stringify(agent.at(-1)!.messages.filter((m) => m.role === "tool")), /SEALED-SOURCE-TEXT/);
	return names;
}

function chat(kind?: "practice") {
	const record = stores.chatStore.createChat("Sources", kind);
	stores.chatStore.saveSettings(record.id, { model });
	return record.id;
}

it("probe mode reads an imported source", async () => {
	assert.ok((await turn(chat())).includes("probe_done"));
});

it("teach mode reads an imported source", async () => {
	const id = chat();
	stores.chatStore.saveMessages(id, [
		{ id: "u1", role: "user", content: "hi", timestamp: 1 },
		{ id: "a1", role: "assistant", content: [{ type: "toolCall", id: "done1", name: "probe_done", arguments: {} }],
			api: "openai-completions", provider: "custom", model: "m", stopReason: "toolUse", timestamp: 2,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
		{ id: "r1", role: "toolResult", toolCallId: "done1", toolName: "probe_done", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
		{ id: "a2", role: "assistant", content: [{ type: "text", text: "Assessment done." }],
			api: "openai-completions", provider: "custom", model: "m", stopReason: "stop", timestamp: 4,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
	]);
	assert.ok((await turn(id)).includes("plan_init"));
});

it("practice mode reads an imported source", async () => {
	assert.ok((await turn(chat("practice"))).includes("conclude"));
});
