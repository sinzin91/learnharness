/**
 * THE IMPORTED-SOURCE TOOLS: read-only access to the text of files the
 * learner imported into the knowledge graph. Both conversation phases and
 * practice carry them; nothing is injected unasked. Like read, they are
 * always on: the graph-tools toggle governs the map readers only.
 *
 * No path from the model reaches the filesystem: the argument is only ever
 * compared against the source records, and the store reads by the matched
 * record's own id.
 */

import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import { readTextSlice } from "./read.ts";
import { sourceFileLabel } from "../../core/source-label.ts";
import { placementOf } from "../../core/source-organization.ts";
import type { GraphStore, SourceOrganizationStore } from "../../core/ports.ts";

export interface SourceToolContext {
	graphStore: Pick<GraphStore, "readSources" | "readSourceText">;
	sourceOrganizationStore: Pick<SourceOrganizationStore, "read">;
}

const listInput = Type.Object({});

const readInput = Type.Object({
	source: Type.String({ minLength: 1, description: "The imported source's id (src_…), file name, or displayed name" }),
	offset: Type.Optional(Type.Integer({ minimum: 1, description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read" })),
});

function imported(ctx: SourceToolContext) {
	const organization = ctx.sourceOrganizationStore.read();
	return ctx.graphStore.readSources().map((s) => ({
		id: s.id,
		filePath: s.filePath,
		name: placementOf(organization, s.id)?.name ?? sourceFileLabel(s.filePath),
	}));
}

/** Id first, then the exact import path, then any name the learner might use. */
function findSource(ctx: SourceToolContext, query: string) {
	const sources = imported(ctx);
	const exact = sources.find((s) => s.id === query) ?? sources.find((s) => s.filePath === query);
	if (exact) return exact;
	// NFC: a file name copied between systems may hold decomposed accents.
	const fold = (v: string) => v.normalize("NFC").toLowerCase();
	const wanted = fold(query);
	const matches = sources.filter((s) =>
		[s.name, s.filePath, s.filePath.split(/[\\/]/).pop()!].some((v) => fold(v) === wanted));
	if (matches.length === 1) return matches[0]!;
	if (matches.length > 1) {
		throw new Error(`Several imported sources match "${query}". Call read_source with one id:\n` +
			matches.map((s) => `- ${s.id}: ${s.filePath}`).join("\n"));
	}
	throw new Error(`No imported source matches "${query}". Call list_sources for the names and ids.`);
}

export function sourceTools(ctx: SourceToolContext): Record<string, AgentTool<any>> {
	return {
		list_sources: {
			name: "list_sources",
			label: "list_sources",
			description:
				"List the files the learner imported as sources (notes, PDFs): name, id, import path and length. " +
				"Use read_source to read one.",
			parameters: listInput,
			execute: serverExecute("list_sources", listInput, async (): Promise<string> => {
				const sources = imported(ctx);
				if (sources.length === 0) return "No files have been imported as sources.";
				const lines = sources.map((s) => {
					const text = ctx.graphStore.readSourceText(s.id);
					const size = text === null
						? "no saved text: the learner can import the same file again to add it"
						: `${text.split("\n").length} lines`;
					return `- ${s.name} — id: ${s.id}, path: ${s.filePath}, ${size}`;
				});
				return `${sources.length} imported source(s):\n${lines.join("\n")}`;
			}),
		},
		read_source: {
			name: "read_source",
			label: "read_source",
			description:
				"Read the full text of a file the learner imported as a source, by id, file name or displayed name. " +
				"These are not files on disk for read or find. " +
				"The chat keeps the result collapsed, so a source the learner wants kept sealed can be used as long as you do not write its text out. " +
				"Output is truncated to 2000 lines or 50.0KB; use offset to continue until complete.",
			parameters: readInput,
			execute: serverExecute("read_source", readInput, async ({ source, offset, limit }): Promise<string> => {
				const found = findSource(ctx, source);
				const text = ctx.graphStore.readSourceText(found.id);
				if (text === null) {
					throw new Error(`"${found.filePath}" was imported before source text was saved. Ask the learner to import the same file again.`);
				}
				return readTextSlice(text, offset, limit);
			}),
		},
	};
}
