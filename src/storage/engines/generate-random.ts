import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { sipHash64 } from "../../common/hash/index.ts";
import type { Settings } from "../../common/settings.ts";
import { columnsOf } from "../../interpreter/table-reading.ts";
import type { Expression } from "../../parser/ast.ts";
import { Chunk } from "../../processors/chunk.ts";
import { Operator } from "../../processors/operator.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { randomColumn } from "../random/columns.ts";
import { randomParts } from "../random/parts.ts";
import { Pcg64 } from "../random/pcg64.ts";
import { readFromStorage } from "../rows-table.ts";
import { type ReadRequest, streamsOf, Table, type TableId, type TableMetadata } from "../table.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { registerTableEngine } from "./registry.ts";

/** Offsets in columns have 32 bits, and this much is far too much anyway. */
const MOST_BYTES = 2 ** 31;

export interface RandomTableOptions {
	readonly seed?: bigint | undefined;
	readonly maxStringLength?: bigint;
	readonly maxArrayLength?: bigint;
}

/** A seed that a user gives, or one that is different each time. */
export function seedOf(given: bigint | undefined): bigint {
	const bytes = new BigUint64Array(1);
	if (given === undefined) return crypto.getRandomValues(bytes)[0]!;
	bytes[0] = given;
	return sipHash64(new Uint8Array(bytes.buffer));
}

/** How large a column of random values can get. */
export function mostBytes(settings: Settings): number {
	return Math.min(settings.number("max_memory_usage") || MOST_BYTES, MOST_BYTES);
}

/** A whole number, which must be written out. */
export function numberLiteral(node: Expression, name: string): bigint {
	const type = node.kind === "literal" ? node.value.type : node.kind;
	if (node.kind === "literal" && node.value.type === "uint64") return BigInt(node.value.value);
	throw new DbError("BAD_ARGUMENTS", `Argument '${name}' must be a literal with type uint64, got ${type}`);
}

/** Reads `seed, max_string_length, max_array_length`. A seed of `NULL` is the same as none. */
export function readRandomArguments([seed, strings, arrays]: readonly Expression[], arraysName: string): RandomTableOptions {
	const isNull = seed?.kind === "literal" && seed.value.type === "null";
	return {
		seed: seed && !isNull ? numberLiteral(seed, "random_seed") : undefined,
		...(strings && { maxStringLength: numberLiteral(strings, "max_string_length") }),
		...(arrays && { maxArrayLength: numberLiteral(arrays, arraysName) }),
	};
}

const LONGEST = 2n ** 30n;

/** Gives random rows without end, the same ones each time if it has a seed. */
export class GenerateRandomTable extends Table {
	readonly engine = "GenerateRandom";
	readonly maxStringLength: number;
	readonly maxArrayLength: number;
	readonly #seed: bigint;

	constructor(id: TableId, metadata: TableMetadata, { seed, maxStringLength = 10n, maxArrayLength = 10n }: RandomTableOptions) {
		super(id, metadata);
		const check = (code: "TOO_LARGE_ARRAY_SIZE" | "TOO_LARGE_STRING_SIZE", what: string, size: bigint): void => {
			if (size > LONGEST) throw new DbError(code, `Too large ${what} size in GenerateRandom: ${size}, maximum: ${LONGEST}`);
		};
		check("TOO_LARGE_ARRAY_SIZE", "array", maxArrayLength);
		check("TOO_LARGE_STRING_SIZE", "string", maxStringLength);
		this.maxStringLength = Number(maxStringLength);
		this.maxArrayLength = Number(maxArrayLength);
		this.#seed = seedOf(seed);
	}

	override read(request: ReadRequest): PlanStep {
		const { maxBlockSize, context } = request;
		const header = columnsOf(this, request.columns);
		const streams = streamsOf(request);
		const source = (): Operator => {
			const seeds = new Pcg64(this.#seed);
			const generators = Array.from({ length: streams }, () => new Pcg64(seeds.long()));
			return new GenerateRandomSource(this, header, generators, maxBlockSize, mostBytes(context.settings));
		};
		return readFromStorage(this.engine, header, source, { processor: this.engine, streams });
	}
}

/** Types that only random streams know. */
const without = new Set(["map", "ipv4", "ipv6"]);

/** Proton has a source for each thread. Here they take turns. */
class GenerateRandomSource extends Operator {
	readonly name = "GenerateRandom";
	readonly #make: (random: Pcg64) => Chunk;
	readonly #generators: readonly Pcg64[];
	#turn = 0;

	constructor(table: GenerateRandomTable, header: Header, generators: readonly Pcg64[], rows: number, maxBytes: number) {
		super(header);
		this.#generators = generators;
		const parts = randomParts(header);
		const { engine: maker, maxStringLength, maxArrayLength } = table;
		this.#make = (random) => {
			const made = new Map<string, Column>();
			for (const { type, columns, split } of parts) {
				const column = randomColumn(type, rows, { random, maxStringLength, maxArrayLength, maxBytes, maker, without });
				for (const [i, one] of split(column).entries()) made.set(columns[i]!.name, one);
			}
			return new Chunk(
				header.map(({ name }) => made.get(name)!),
				rows,
			);
		};
	}

	next(): Chunk {
		const random = this.#generators[this.#turn]!;
		this.#turn = (this.#turn + 1) % this.#generators.length;
		return this.#make(random);
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}
}

registerTableEngine("GenerateRandom", {
	features: {},
	create({ id, args, ...rest }) {
		if (args.length > 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				"Storage GenerateRandom requires at most three arguments: random_seed, max_string_length, max_array_length.",
			);
		}
		return new GenerateRandomTable(id, plainMetadata(rest), readRandomArguments(args, "max_array_length"));
	},
});
