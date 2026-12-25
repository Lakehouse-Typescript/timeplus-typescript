import type { Value } from "../../src/columns/index.ts";
import { Block, type Header } from "../../src/common/block.ts";
import { bytesToString } from "../../src/common/bstr.ts";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { Settings } from "../../src/common/settings.ts";
import { createOutput, formatSettingsFrom } from "../../src/formats/index.ts";
import type { CheckpointRequest, CheckpointStates, SavingSteps } from "../../src/processors/checkpoint.ts";
import { Chunk, type ChunkContext, emptyChunk } from "../../src/processors/chunk.ts";
import { Operator } from "../../src/processors/operator.ts";
import { parseType } from "../../src/types/index.ts";

export function headerOf(columns: Readonly<Record<string, string>>): Header {
	return Object.entries(columns).map(([name, type]) => ({ name, type: parseType(type) }));
}

/** A chunk of rows, each with one value for each column. */
export function chunkOf(header: Header, rows: readonly (readonly Value[])[], context?: ChunkContext): Chunk {
	return new Chunk(
		header.map(({ type }, i) => type.columnOf(rows.map((row) => row[i]!))),
		rows.length,
		context,
	);
}

/** Gives chunks that were made before. */
export class ChunkSource extends Operator {
	readonly name = "ChunkSource";
	readonly #chunks: Chunk[];
	readonly #streams: number;

	/** With several `streams` the contexts of the chunks say from which input they are. */
	constructor(header: Header, chunks: readonly Chunk[], streams = 1) {
		super(header);
		this.#chunks = [...chunks];
		this.#streams = streams;
	}

	override get streams(): number {
		return this.#streams;
	}

	add(...chunks: readonly Chunk[]): void {
		this.#chunks.push(...chunks);
	}

	next(): Chunk | undefined {
		return this.#chunks.shift();
	}
}

const format = formatSettingsFrom(new Settings());

/** Each chunk as text: the rows, and what the context says. */
export async function read(operator: Operator): Promise<string[]> {
	const texts: string[] = [];
	for (let chunk = await operator.next(); chunk; chunk = await operator.next()) texts.push(textOf(operator.header, chunk));
	return texts;
}

export function textOf(header: Header, { columns, rows, context }: Chunk): string {
	const output = createOutput("TSV", header, format);
	output.write(
		new Block(
			header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
			rows,
		),
	);
	output.finish();
	const lines = bytesToString(output.take())
		.trimEnd()
		.split("\n")
		.map((line) => line.replaceAll("\t", " "));
	const said = Object.entries(context ?? {}).map(([name, value]) => (typeof value === "object" ? name : `${name}=${value}`));
	return [lines.join(", "), said.length > 0 ? `{${said.join(" ")}}` : ""].filter(Boolean).join(" ");
}

/** Saves a state in as many pieces as possible. */
export function savePieces(write: (output: ByteWriter) => SavingSteps): Uint8Array[] {
	const output = new ByteWriter();
	const pieces: Uint8Array[] = [];
	const cut = (): void => {
		pieces.push(output.copy());
		output.clear();
	};
	for (const canEnd of write(output)) if (canEnd) cut();
	cut();
	return pieces;
}

export function readPieces(pieces: readonly Uint8Array[]): ByteReader {
	const rest = pieces.slice();
	const input = new ByteReader(rest.shift()!);
	input.more = () => rest.shift() ?? new Uint8Array(0);
	return input;
}

/** Keeps the states that operators save. */
export class SavedStates implements CheckpointRequest, CheckpointStates {
	readonly epoch = 1;
	readonly #states = new Map<number, { version: number; pieces: readonly Uint8Array[] }>();

	save(node: number, version: number, write: (output: ByteWriter) => void): void {
		const output = new ByteWriter();
		write(output);
		this.#states.set(node, { version, pieces: [output.view()] });
	}

	async saveInSteps(node: number, version: number, write: (output: ByteWriter) => SavingSteps): Promise<void> {
		this.#states.set(node, { version, pieces: savePieces(write) });
	}

	finished(): void {}

	load(node: number, read: (input: ByteReader, version: number) => void): boolean {
		const state = this.#states.get(node);
		if (!state) return false;
		const input = readPieces(state.pieces);
		read(input, state.version);
		if (!input.atEnd) throw new Error(`${input.remaining} bytes of the state were not read`);
		return true;
	}

	/** The chunk that carries the request. */
	chunk(header: Header): Chunk {
		return emptyChunk(header, { checkpoint: this });
	}
}
