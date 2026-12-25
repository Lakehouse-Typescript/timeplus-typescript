import { Block, type Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { changeSetting, settingText } from "../../interpreter/setting-changes.ts";
import type { Expression } from "../../parser/ast.ts";
import { Chunk } from "../../processors/chunk.ts";
import type { JoinClause, JoinDescription, JoinKind, JoinStrictness } from "../../processors/descriptions.ts";
import { HashJoin } from "../../processors/join/hash-join.ts";
import { positionOf } from "../../processors/join/join.ts";
import { adaptColumn } from "../../processors/join/keys.ts";
import { ChunksSource } from "../../processors/operators/sources.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { makeNullableSafe } from "../../types/index.ts";
import { BlockFiles } from "../block-files.ts";
import type { Disk } from "../disks/disk.ts";
import { withFolder } from "../remote-files.ts";
import { pickColumns, readWithSources } from "../rows-table.ts";
import {
	type JoinSideAnswer,
	type JoinSideRequest,
	type MutationCommand,
	nameWithUuid,
	type ReadRequest,
	type Sink,
	Table,
	type TableFeatures,
	type TableId,
	type TableMetadata,
} from "../table.ts";
import { mutateBlocks } from "./memory-mutation.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";
import { parseBool } from "./set.ts";

/** Tables of these keys can be read and not only joined. */
const readableKeys: ReadonlySet<string> = new Set(["key8", "key16", "key32", "key64", "string"]);

type JoinType = Pick<JoinDescription, "kind" | "strictness">;

/** Which rows of a key come out when the table is read. */
function rowsPerKey({ kind, strictness }: JoinType): "one" | "all" | "none" {
	if (strictness === "right_any") return "one";
	if (strictness === "all") return "all";
	if (kind === "left" || (kind === "inner" && strictness === "any")) return "one";
	return kind === "right" ? "all" : "none";
}

const isSemiLeft = ({ kind, strictness }: JoinType): boolean => kind === "left" && strictness === "semi";
const isAnyInner = ({ kind, strictness }: JoinType): boolean => kind === "inner" && strictness === "right_any";

/** `SEMI LEFT` is what `ANY INNER` was in the past. */
const fits = (a: JoinType, b: JoinType): boolean =>
	(a.kind === b.kind && a.strictness === b.strictness) || (isSemiLeft(a) && isAnyInner(b)) || (isAnyInner(a) && isSemiLeft(b));

const incompatible = (message: string): DbError => new DbError("INCOMPATIBLE_TYPE_OF_JOIN", message);

/** The right side of a join that stays in memory. */
export class JoinTable extends Table {
	readonly engine = "Join";
	readonly join: JoinDescription;
	readonly #saved: BlockFiles;
	#side: HashJoin;
	/** The last `ALTER … DELETE`. */
	#mutation: Promise<void> = Promise.resolve();

	constructor(id: TableId, metadata: TableMetadata, join: JoinDescription, saved: BlockFiles) {
		super(id, metadata);
		this.join = join;
		this.#saved = saved;
		this.#side = this.#newSide();
		saved.load((block) => this.#insert(this.#side, block));
	}

	get keys(): readonly string[] {
		return this.join.clauses[0]!.rightKeys;
	}

	get side(): HashJoin {
		return this.#side;
	}

	get #header(): Header {
		return this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
	}

	#newSide(): HashJoin {
		const { useNulls, kind } = this.join;
		const nullable = useNulls && (kind === "left" || kind === "full");
		const header = this.#header;
		return new HashJoin(this.join, nullable ? header.map(({ name, type }) => ({ name, type: makeNullableSafe(type) })) : header);
	}

	#insert(side: HashJoin, block: Block): void {
		const columns = side.header.map(({ name, type }) => {
			const own = block.find(name)!;
			return adaptColumn(own.column, own.type, type);
		});
		side.add(columns, block.rows);
	}

	override get features(): TableFeatures {
		return { trivialCount: true, mutations: true };
	}

	override joinSide({ join, columns }: JoinSideRequest): JoinSideAnswer {
		if (!fits(join, this.join)) throw incompatible(`Table '${nameWithUuid(this.id)}' has incompatible type of JOIN`);
		const isOuter = join.kind === "left" || join.kind === "full";
		if (isOuter && join.useNulls !== this.join.useNulls) {
			throw incompatible(`Stream ${nameWithUuid(this.id)} needs the same join_use_nulls setting as present in LEFT or FULL JOIN`);
		}
		const [clause] = join.clauses;
		if (clause!.leftCondition || clause!.rightCondition) {
			throw incompatible("ON section of JOIN with filter conditions is not implemented");
		}
		const { keys } = this;
		if (clause!.rightKeys.length !== keys.length) {
			throw incompatible(
				`Number of keys in JOIN ON section (${clause!.rightKeys.length}) doesn't match number of keys in Join engine (${keys.length})`,
			);
		}
		// The names of all columns as the query knows them.
		const names = new Map(columns.map((name) => [keys.includes(name) ? join.renamedOrAlias(name) : join.renamed(name), name]));
		const ordered: JoinClause = {
			leftKeys: keys.map((key) => {
				const position = clause!.rightKeys.indexOf(join.renamedOrAlias(key));
				if (position >= 0) return clause!.leftKeys[position]!;
				const text = `Join engine key${keys.length > 1 ? "s" : ""} '${keys.join(", ")}' have to be used`;
				throw incompatible(`Key '${key}' not found in JOIN ON section. ${text}`);
			}),
			rightKeys: keys,
		};
		const { header } = this.#side;
		const description = join.describe(Array.from(names, ([name, own]) => ({ name, type: header[positionOf(header, own)]!.type })));
		return {
			side: this.#side,
			description: {
				...description,
				clauses: [ordered],
				addedColumns: description.addedColumns.map((column) => ({ ...column, source: names.get(column.name)! })),
				...(description.leftKeysFromRight && {
					leftKeysFromRight: description.leftKeysFromRight.map(({ leftName, name }) => ({ leftName, name: names.get(name) ?? name })),
				}),
			},
		};
	}

	override read(request: ReadRequest): PlanStep {
		const header = pickColumns(this, request.columns);
		const source = () => new ChunksSource("Join", header, this.#chunks(header, request.maxBlockSize));
		return readWithSources(this, request, header, source, { processor: "Join" });
	}

	*#chunks(header: Header, maxBlockSize: number): Iterable<Chunk> {
		const side = this.#side;
		if (side.empty) return;
		const index = side.indexes[0]!;
		if (!readableKeys.has(index.method)) {
			throw new DbError("UNSUPPORTED_JOIN_KEYS", `Unsupported JOIN keys of type ${index.method} in StorageJoin`);
		}
		const wanted = rowsPerKey(this.join);
		if (wanted === "none") return;
		const { columns } = side.rows.snapshot();
		const sources = header.map(({ name }) => positionOf(side.header, name));
		const take = (rows: Uint32Array): Chunk =>
			new Chunk(
				header.map(({ type }, i) => adaptColumn(columns[sources[i]!]!.gather(rows), side.header[sources[i]!]!.type, type)),
				rows.length,
			);
		const groups = index.order();
		if (wanted === "one") {
			const single = index.snapshot();
			const rows = groups.map((group) => single[group]!);
			for (let at = 0; at < rows.length; at += maxBlockSize) yield take(rows.subarray(at, at + maxBlockSize));
			return;
		}
		const { starts, rows: listed } = index.lists;
		const rows = new Uint32Array(listed.length);
		let count = 0;
		let begin = 0;
		for (const group of groups) {
			rows.set(listed.subarray(starts[group], starts[group + 1]), count);
			count += starts[group + 1]! - starts[group]!;
			if (count - begin < maxBlockSize) continue;
			yield take(rows.subarray(begin, count));
			begin = count;
		}
		if (count > begin) yield take(rows.subarray(begin, count));
	}

	override async write(): Promise<Sink> {
		await this.#mutation;
		return this.#saved.sink(this.#header, (block) => this.#insert(this.#side, block));
	}

	override totalRows(): number {
		return this.#side.size;
	}

	override totalBytes(): number {
		return this.#side.byteSize;
	}

	override async truncate(): Promise<void> {
		await this.#mutation;
		this.#saved.clear();
		this.#side = this.#newSide();
		await this.#saved.settled();
	}

	override drop(): void {
		this.#saved.drop();
	}

	override async mutate(commands: readonly MutationCommand[], context: QueryContext): Promise<void> {
		if (commands.some(({ kind }) => kind !== "delete")) {
			throw new DbError("NOT_IMPLEMENTED", "The engine Join supports only DELETE mutations");
		}
		const before = this.#mutation;
		const work = (async () => {
			await before;
			const header = this.#header;
			const side = this.#newSide();
			const blocks = (await mutateBlocks(this, [], commands, context)).map(
				(block) =>
					new Block(
						header.map(({ name }) => block.find(name)!),
						block.rows,
					),
			);
			for (const block of blocks) this.#insert(side, block);
			this.#saved.replace(blocks);
			this.#side = side;
			await this.#saved.settled();
		})();
		this.#mutation = work.catch(() => {});
		await work;
	}
}

const strictnesses = new Set<string>(["any", "all", "semi", "anti"]);
const kinds = new Set<string>(["left", "inner", "right", "full"]);

const nameOf = (argument: Expression | undefined): string | undefined =>
	argument?.kind === "identifier" ? argument.parts.join(".") : undefined;

const settingNames = new Set([
	"join_use_nulls",
	"max_rows_in_join",
	"max_bytes_in_join",
	"join_overflow_mode",
	"join_any_take_last_row",
	"any_join_distinct_right_table_keys",
]);

function readArguments({ args, storage, columns, context }: EngineArguments): { join: JoinDescription; place: Disk; persistent: boolean } {
	const settings = context.settings.clone();
	let persistent = true;
	let disk = "default";
	for (const { name, value } of storage?.settings ?? []) {
		if (settingNames.has(name)) changeSetting(settings, name, value);
		else if (name === "disk") disk = settingText(value);
		else if (name === "persistent") persistent = parseBool(settingText(value));
		else throw new DbError("BAD_ARGUMENTS", `Unknown setting ${name} for storage Join`);
	}
	const place = context.engine.disks.get(disk);
	if (args.length < 3) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			"Storage Join requires at least 3 parameters: Join(ANY|ALL|SEMI|ANTI, LEFT|INNER|RIGHT, keys...).",
		);
	}
	const [first, second] = args.map((argument) => nameOf(argument)?.toLowerCase() ?? "");
	if (!strictnesses.has(first!)) {
		throw new DbError("BAD_ARGUMENTS", "First parameter of storage Join must be ANY or ALL or SEMI or ANTI (without quotes).");
	}
	if (!kinds.has(second!)) {
		throw new DbError("BAD_ARGUMENTS", "Second parameter of storage Join must be LEFT or INNER or RIGHT or FULL (without quotes).");
	}
	const oldAny = first === "any" && (second === "full" || settings.bool("any_join_distinct_right_table_keys"));
	const rightKeys = args.slice(2).map((argument, i) => {
		const key = nameOf(argument);
		if (key === undefined) throw new DbError("BAD_ARGUMENTS", `Parameter №${i + 3} of storage Join don't look like column name.`);
		return key;
	});
	for (const key of rightKeys) {
		if (columns.physical.some(({ name }) => name === key)) continue;
		throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `Key column (${key}) does not exist in stream declaration.`);
	}
	const join: JoinDescription = {
		kind: second as JoinKind,
		strictness: oldAny ? "right_any" : (first as JoinStrictness),
		clauses: [{ leftKeys: [], rightKeys }],
		asofInequality: "greater_or_equals",
		useNulls: settings.bool("join_use_nulls"),
		addedColumns: [],
		rightKeysFromLeft: [],
		limits: {
			maxRows: settings.number("max_rows_in_join"),
			maxBytes: settings.number("max_bytes_in_join"),
			overflow: settings.string("join_overflow_mode") === "break" ? "break" : "throw",
		},
		maxBlockSize: 0,
		unmatchedBlockSize: settings.number("max_block_size"),
		anyTakesLast: settings.bool("join_any_take_last_row"),
	};
	return { join, place, persistent };
}

registerTableEngine("Join", {
	features: { settings: true, hasSetting: (name) => settingNames.has(name) },
	create(given) {
		const { join, place, persistent } = readArguments(given);
		const { id, path } = given;
		const saved = new BlockFiles(place.files, path, persistent);
		return withFolder([place], path, () => new JoinTable(id, plainMetadata(given), join, saved), true);
	},
});
