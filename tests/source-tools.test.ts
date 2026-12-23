// Imported sources stay readable: import keeps the full text, and the
// sessions' read-only tools serve it by name or id.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Value } from "typebox/value";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-source-tools-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { POST } = await import("../app/api/graph/import/route.ts");
const { extraction, stores, deleteSources } = await import("../src/server/index.ts");
const { createExtractionPipeline } = await import("../src/agent/subagents/extraction.ts");
const { sourceTools } = await import("../src/agent/tools/sources.ts");
const { createProberTools, createTeacherTools } = await import("../src/agent/tools.ts");
const { practiceTools } = await import("../src/agent/tools/practice.ts");

const originalImport = extraction.importNotes;
after(() => { extraction.importNotes = originalImport; });

let modelCalls = 0;
let failModels = false;
const pipeline = createExtractionPipeline({
	chatStore: stores.chatStore,
	graphStore: stores.graphStore,
	engineFor: (role) => {
		const faux = createFauxCore({});
		faux.setResponses([() => {
			modelCalls++;
			if (failModels) throw new Error("synthetic model failure");
			return fauxAssistantMessage([role === "extractor"
				? fauxToolCall("submit_findings", { propositions: [{ id: "p1", name: "Idea", statement: "An idea holds.", aliases: [] }], chains: [] })
				: fauxToolCall("submit_review", { links: [] })], { stopReason: "toolUse" });
		}]);
		return { model: faux.getModel(), streamFn: faux.streamSimple };
	},
});
extraction.importNotes = pipeline.importNotes;

const idOf = (filePath: string) => `src_${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;

async function importFile(filePath: string, text: string) {
	const form = new FormData();
	form.append("files", new File([text], filePath.split("/").pop()!));
	form.append("paths", filePath);
	const response = await POST(new Request("http://localhost/api/graph/import", { method: "POST", body: form }));
	const { results } = await response.json();
	return results[0] as { ok: boolean; notice?: string; stats?: { nodes: number; chains: number } };
}

const tools = () => sourceTools({ graphStore: stores.graphStore, sourceOrganizationStore: stores.sourceOrganizationStore });
const call = async (name: string, input: Record<string, unknown> = {}) =>
	(await tools()[name]!.execute!("tc", input as never)).details as string;

beforeEach(() => { failModels = false; });

it("import then read: by file name, label, path and id, with the text verbatim", async () => {
	const text = "# Mock\n\n## Trade-offs\nBatch size against latency — café.";
	assert.equal((await importFile("Course/mock-notes.md", text)).ok, true);
	for (const source of ["mock-notes.md", "mock-notes", "Course/mock-notes.md", idOf("Course/mock-notes.md"), "MOCK-NOTES.MD"]) {
		assert.equal(await call("read_source", { source }), text, source);
	}
	const listing = await call("list_sources");
	assert.match(listing, new RegExp(idOf("Course/mock-notes.md")));
	assert.match(listing, /Course\/mock-notes\.md/);
	assert.doesNotMatch(listing, /Batch size/, "the listing never carries source text");
});

it("an old source without saved text: says so, and re-import fills it in without extraction or new ideas", async () => {
	await importFile("old.md", "old text");
	const id = idOf("old.md");
	fs.rmSync(path.join(root, "graph", "source-text", `${id}.txt`));
	const record = structuredClone(stores.graphStore.readSources().find((s) => s.id === id));

	assert.match(await call("list_sources"), /no saved text/);
	await assert.rejects(call("read_source", { source: "old.md" }), /import the same file again/);

	const calls = modelCalls, nodes = stores.graphStore.readNodes().length;
	const result = await importFile("old.md", "old text");
	assert.equal(result.ok, true);
	assert.match(result.notice ?? "", /extraction did not run again/);
	assert.deepEqual(result.stats, { nodes: 0, chains: 0 });
	assert.equal(modelCalls, calls, "no model call");
	assert.equal(stores.graphStore.readNodes().length, nodes, "no duplicated ideas");
	assert.deepEqual(stores.graphStore.readSources().find((s) => s.id === id), record, "record untouched");
	assert.equal(await call("read_source", { source: "old.md" }), "old text");

	// With the text saved, an explicit re-import extracts as it always has.
	await importFile("old.md", "old text");
	assert.ok(modelCalls > calls);
});

it("an old source that never finished extraction is extracted on re-import", async () => {
	failModels = true;
	assert.equal((await importFile("failed.md", "failed text")).ok, false);
	assert.equal(await call("read_source", { source: "failed.md" }), "failed text", "text is kept even when extraction fails");
	fs.rmSync(path.join(root, "graph", "source-text", `${idOf("failed.md")}.txt`));
	failModels = false;
	const calls = modelCalls;
	const result = await importFile("failed.md", "failed text");
	assert.equal(result.notice, undefined);
	assert.ok(modelCalls > calls, "extraction runs");
	assert.equal(await call("read_source", { source: "failed.md" }), "failed text");
});

it("a long source is read in parts", async () => {
	const lines = Array.from({ length: 4500 }, (_, i) => `line ${i + 1}`);
	await importFile("long.md", lines.join("\n"));
	const first = await call("read_source", { source: "long.md" });
	assert.match(first, /^line 1\n/);
	assert.match(first, /Use offset=2001 to continue/);
	assert.match(await call("read_source", { source: "long.md", offset: 4001 }), /^line 4001\n[\s\S]*line 4500$/);
	assert.match(await call("read_source", { source: "long.md", offset: 10, limit: 2 }), /^line 10\nline 11\n/);
});

it("a name typed with composed accents finds a decomposed file name", async () => {
	await importFile("re\u0301sume\u0301.md", "accented");
	assert.equal(await call("read_source", { source: "r\u00e9sum\u00e9.md" }), "accented");
});

it("an unknown name is refused and points to list_sources", async () => {
	await assert.rejects(call("read_source", { source: "nothing-here.md" }), /No imported source.*list_sources/);
});

it("a name shared by two sources asks for the id", async () => {
	await importFile("A/same.md", "from A");
	await importFile("B/same.md", "from B");
	await assert.rejects(call("read_source", { source: "same.md" }), (error: Error) =>
		error.message.includes(idOf("A/same.md")) && error.message.includes(idOf("B/same.md")));
	assert.equal(await call("read_source", { source: "B/same.md" }), "from B");
});

it("path tricks reach no file", async () => {
	const secret = path.join(root, "secret.txt");
	fs.writeFileSync(secret, "TOP SECRET");
	for (const source of [secret, "../secret.txt", "../../secret.txt", "src_/../../secret", "/etc/passwd", "~/.ssh/id_rsa", "."]) {
		await assert.rejects(call("read_source", { source }), /No imported source/, source);
	}
	// The store itself refuses an id that is not a plain file name.
	assert.equal(stores.graphStore.readSourceText("../../secret"), null);
	assert.throws(() => stores.graphStore.writeSourceText("../escape", "x"));
	assert.equal(fs.existsSync(path.join(root, "graph", "escape.txt")), false);
});

it("deleting a source deletes its saved text", async () => {
	await importFile("gone.md", "gone text");
	const id = idOf("gone.md");
	const file = path.join(root, "graph", "source-text", `${id}.txt`);
	assert.ok(fs.existsSync(file));
	deleteSources({ sourceIds: [id], folderIds: [], deleteSessions: false });
	assert.equal(fs.existsSync(file), false);
});

it("every conversation mode gets the two tools", () => {
	const sources = { graphStore: stores.graphStore, sourceOrganizationStore: stores.sourceOrganizationStore };
	const base = { chatId: "c1", chatStore: stores.chatStore, jobStore: stores.jobStore, spawn: () => {}, deliver: () => {} };
	for (const [mode, registry] of [
		["probe", createProberTools({ ...base, sources })],
		["teach", createTeacherTools({ ...base, sources })],
		["practice", practiceTools({ chatId: "c1", chatStore: stores.chatStore, sources })],
	] as const) {
		assert.ok("list_sources" in registry && "read_source" in registry, mode);
	}
});

it("the chat shows the call collapsed, never the text by itself", async () => {
	const { artifactRenderers } = await import("../components/artifacts/index.ts");
	for (const name of ["list_sources", "read_source"]) assert.ok(artifactRenderers[name], name);
	const Card = artifactRenderers.read_source!;
	const html = renderToStaticMarkup(createElement(Card, { part: {
		type: "tool-read_source", state: "output-available", toolCallId: "t1",
		input: { source: "sealed.md" }, output: "SEALED ANSWER",
	} } as never));
	assert.match(html, /^<details /);
	assert.doesNotMatch(html, /^<details [^>]*\bopen\b/);
	assert.match(html, /sealed\.md/);
	assert.doesNotMatch(html.split("</summary>")[0]!, /SEALED ANSWER/, "nothing of the text in the visible line");
});

it("an old source that only partly extracted is extracted again on re-import", async () => {
	// Long enough for two chunks, with only one of them checkpointed.
	const text = Array.from({ length: 2000 }, (_, i) => `partial line ${i}`).join("\n");
	const id = idOf("partial.md");
	stores.graphStore.upsertSource({ id, filePath: "partial.md", importedAt: "2026-11-01T00:00:00Z" });
	stores.graphStore.appendCheckpoint({ chatId: id, foldedAt: "2026-11-01T00:00:00Z" });
	const calls = modelCalls;
	const result = await importFile("partial.md", text);
	assert.equal(result.notice, undefined);
	assert.ok(modelCalls > calls, "extraction runs");
	assert.equal(await call("read_source", { source: "partial.md", limit: 1 }).then((t) => t.split("\n")[0]), "partial line 0");
});

it("two partial runs do not add up to a finished extraction", async () => {
	const text = Array.from({ length: 4000 }, (_, i) => `twice line ${i}`).join("\n");
	const id = idOf("twice.md");
	stores.graphStore.upsertSource({ id, filePath: "twice.md", importedAt: "2026-11-02T00:00:00Z" });
	for (const foldedAt of ["2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z"]) {
		for (let chunk = 0; chunk < 2; chunk++) stores.graphStore.appendCheckpoint({ chatId: id, foldedAt });
	}
	const calls = modelCalls;
	assert.equal((await importFile("twice.md", text)).notice, undefined);
	assert.ok(modelCalls > calls, "extraction runs");
});

it("a failed chunk in the latest run means extract again, whatever the chunk size is now", async () => {
	const id = idOf("raised.md");
	const importedAt = "2026-11-01T00:00:00.000Z";
	stores.graphStore.upsertSource({ id, filePath: "raised.md", importedAt });
	stores.graphStore.appendCheckpoint({ chatId: id, foldedAt: importedAt });
	const usage = { model: "m", steps: [] };
	stores.graphStore.appendSourceUsage(id, { startedAt: 1, at: "2026-11-01T00:00:05.000Z", durationMs: 1, stages: { extractor: usage, auditor: usage } });
	const calls = modelCalls;
	assert.equal((await importFile("raised.md", "one chunk at today's setting")).notice, undefined);
	assert.ok(modelCalls > calls, "extraction runs");
});

it("a fully extracted long source is backfilled without extraction", async () => {
	const text = Array.from({ length: 4000 }, (_, i) => `whole line ${i}`).join("\n");
	await importFile("whole.md", text);
	fs.rmSync(path.join(root, "graph", "source-text", `${idOf("whole.md")}.txt`));
	const calls = modelCalls;
	assert.match((await importFile("whole.md", text)).notice ?? "", /extraction did not run again/);
	assert.equal(modelCalls, calls);
});

it("offset and limit must be positive integers", () => {
	const parameters = tools().read_source!.parameters;
	for (const bad of [0, -1, 1.5]) {
		assert.equal(Value.Check(parameters, { source: "x", offset: bad }), false, `offset ${bad}`);
		assert.equal(Value.Check(parameters, { source: "x", limit: bad }), false, `limit ${bad}`);
	}
	assert.equal(Value.Check(parameters, { source: "x", offset: 1, limit: 2 }), true);
});

it("a newer data format refuses deletion before any saved text is removed", async () => {
	await importFile("kept.md", "kept text");
	const id = idOf("kept.md");
	const format = path.join(root, "graph", "format.json");
	const current = fs.readFileSync(format, "utf8");
	fs.writeFileSync(format, JSON.stringify({ version: 999 }));
	try {
		assert.throws(() => stores.graphStore.deleteSources(new Set([id])));
	} finally { fs.writeFileSync(format, current); }
	assert.equal(stores.graphStore.readSourceText(id), "kept text");
});

it("deleting a source that never had saved text works without the text folder", () => {
	fs.rmSync(path.join(root, "graph", "source-text"), { recursive: true, force: true });
	stores.graphStore.upsertSource({ id: "src_legacy", filePath: "legacy.md", importedAt: "2026-11-01T00:00:00Z" });
	assert.equal(stores.graphStore.deleteSources(new Set(["src_legacy"])), 1);
});
