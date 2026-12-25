import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { decodeUtf8, encodeUtf8, stringToBytes } from "../../common/bstr.ts";
import type { ErrorCodeName } from "../../common/error-codes.ts";
import { DbError } from "../../common/errors.ts";
import { Chunk } from "../../processors/chunk.ts";
import { TupleType } from "../../types/index.ts";
import type { AnyRequest, CodeHost, CodeProgram } from "../code-host.ts";
import { fromPython, pythonShapeOf, toPython } from "./convert.ts";
import type { PythonWire, TableRequest } from "./wire.ts";

/** The code in Python behind an external stream or a table function. */
export interface TableCode {
	readonly source: string;
	/** Of the function that gives the rows, or gets them. */
	readonly name: string;
	/** Whether the function gives all rows at once, or step by step. */
	readonly mode: "auto" | "streaming" | "batch";
	/** A function that is called before all others, with a text if there is one. */
	readonly init?: { readonly name: string; readonly parameters: string } | undefined;
	/** Functions that are called at the end. */
	readonly last: readonly string[];
}

/** What a query wants to do with it. */
export interface TableUse {
	/** All columns that the code gives. */
	readonly columns: Header;
	/** Those that the query asks for. */
	readonly wanted: readonly string[];
	/** Nobody expects the code to come to an end. */
	readonly isEndless?: boolean;
	/** With whose name the code can log in to the server. */
	readonly user?: { readonly name: string; readonly password: string } | undefined;
}

type PythonTuple = Extract<PythonWire, { kind: "tuple" }>;

/** The running code of a table. Its functions for the end are called when it has given all rows, by {@link end}, or when it is closed. */
export class TableProgram {
	/** The columns that are wanted. */
	readonly header: Header;
	readonly #host: CodeHost;
	readonly #program: CodeProgram;

	constructor(host: CodeHost, { source, name, mode, init, last }: TableCode, { columns, wanted, user }: TableUse) {
		this.#host = host;
		this.#program = host.open();
		const places = wanted.map((one) => columns.findIndex((column) => column.name === one));
		this.header = places.map((i) => columns[i]!);
		const request: TableRequest = {
			do: "load",
			name: decodeUtf8(name),
			source: stringToBytes(source),
			isAggregate: false,
			hook: init && { name: decodeUtf8(init.name), args: init.parameters ? [decodeUtf8(init.parameters)] : [] },
			result: pythonShapeOf(new TupleType(columns.map(({ type }) => type))),
			wanted: places,
			mode,
			last: last.map(decodeUtf8),
			variables: user ? { __timeplus_local_api_user: user.name, __timeplus_local_api_password: user.password } : {},
		};
		this.#program.send(request);
	}

	async #ask(request: AnyRequest): Promise<Chunk | undefined> {
		const answer = this.#program.send(request);
		await answer.arrival;
		const { error, data } = answer.get();
		if (error) throw new DbError(error.code as ErrorCodeName, encodeUtf8(error.message));
		if (!data) return undefined;
		const { elements, size } = data as PythonTuple;
		return new Chunk(
			elements.map((element, i) => fromPython(element, this.header[i]!.type)),
			size,
		);
	}

	/** Calls the function. Gives all rows, or nothing if they come step by step. */
	start(): Promise<Chunk | undefined> {
		return this.#ask({ do: "start" });
	}

	/** The rows of the next step, or nothing at the end. */
	next(): Promise<Chunk | undefined> {
		return this.#ask({ do: "next" });
	}

	/** Makes rows out of others. */
	async turn(args: Header, columns: readonly Column[]): Promise<Chunk> {
		return (await this.#ask({ do: "turn", args: args.map(({ type }, i) => toPython(columns[i]!.full(), type)) }))!;
	}

	/** Gives rows to the function. */
	async take(args: Header, columns: readonly Column[]): Promise<void> {
		await this.#ask({ do: "take", args: args.map(({ type }, i) => toPython(columns[i]!.full(), type)) });
	}

	/** Calls a function that writes down what the code has kept so far. */
	async flush(name: string): Promise<void> {
		await this.#ask({ do: "flush", name: decodeUtf8(name) });
	}

	/** Calls the functions for the end, and throws their error. */
	async end(): Promise<void> {
		await this.#ask({ do: "end" });
	}

	/** For the case that something else has failed, or that nobody wants more rows. */
	close(reason?: unknown): void {
		this.#host.close(reason);
	}
}
