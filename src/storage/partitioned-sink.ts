import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { CompiledActions } from "../interpreter/actions.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { resolveExpressions } from "../interpreter/resolve.ts";
import { QueryRewriteContext } from "../interpreter/rewrite-context.ts";
import { call } from "../interpreter/tree.ts";
import { cloneNode, type Expression } from "../parser/index.ts";
import { Chunk } from "../processors/chunk.ts";
import type { Sink } from "./table.ts";

/** Throws if a value of `PARTITION BY` cannot stand in a name. */
export function checkPartitionName(name: string, allowSlash: boolean): void {
	for (let i = 0; i < name.length; i++) {
		const letter = name[i]!;
		if (letter >= " " && !"{}*?".includes(letter) && (allowSlash || letter !== "/")) continue;
		const code = letter.charCodeAt(0).toString(16).padStart(2, "0");
		throw new DbError("CANNOT_PARSE_TEXT", `Illegal character '\\x${code}' in partition id starting with '${name.slice(0, i)}'`);
	}
}

/** Splits rows by the value of an expression, and gives each part to a sink of its own that is made when its first row comes. */
export class PartitionedSink implements Sink {
	readonly header: Header;
	readonly #actions: CompiledActions;
	readonly #create: (partition: string) => Sink | Promise<Sink>;
	readonly #sinks = new Map<string, Sink>();

	private constructor(header: Header, actions: CompiledActions, create: (partition: string) => Sink | Promise<Sink>) {
		this.header = header;
		this.#actions = actions;
		this.#create = create;
	}

	static async open(
		header: Header,
		partitionBy: Expression,
		context: QueryContext,
		create: (partition: string) => Sink | Promise<Sink>,
	): Promise<PartitionedSink> {
		const text = call("to_string", cloneNode(partitionBy));
		const options = { aliases: true, project: true };
		const { actions } = await resolveExpressions([text], [...header], context, new QueryRewriteContext(context), options);
		return new PartitionedSink(header, new CompiledActions(actions, header), create);
	}

	async write({ columns, rows }: Chunk): Promise<void> {
		const texts = this.#actions.run(columns, rows).columns[0]!.full();
		const parts = new Map<string, number[]>();
		for (let row = 0; row < rows; row++) {
			const text = (texts.get(row) as string | null) ?? "null";
			const part = parts.get(text);
			if (part) part.push(row);
			else parts.set(text, [row]);
		}
		for (const [name, places] of parts) {
			let sink = this.#sinks.get(name);
			if (!sink) {
				sink = await this.#create(name);
				this.#sinks.set(name, sink);
			}
			const picked = Uint32Array.from(places);
			await sink.write(
				new Chunk(
					columns.map((column) => column.full().gather(picked)),
					places.length,
				),
			);
		}
	}

	async finish(): Promise<void> {
		for (const sink of this.#sinks.values()) await sink.finish();
	}

	abort(error: unknown): void {
		for (const sink of this.#sinks.values()) sink.abort(error);
	}
}
