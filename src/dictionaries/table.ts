import type { NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { untilReady } from "../functions/not-ready.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { stringArgument } from "../interpreter/evaluate.ts";
import type { AlterCommand } from "../parser/ast.ts";
import { backQuote } from "../parser/index.ts";
import { Chunk } from "../processors/chunk.ts";
import type { JoinDescription } from "../processors/descriptions.ts";
import { canAskForKeys, KeyValueSide } from "../processors/join/key-value-join.ts";
import { GeneratorOperator } from "../processors/operator.ts";
import type { PlanStep } from "../processors/plan.ts";
import { ColumnsDescription } from "../storage/columns.ts";
import { type EngineArguments, registerTableEngine } from "../storage/engines/registry.ts";
import { metadataOf, pickColumns, readFromStorage } from "../storage/rows-table.ts";
import {
	type ControlAction,
	type JoinSideAnswer,
	type JoinSideRequest,
	type ReadRequest,
	streamsOf,
	Table,
	type TableFeatures,
	type TableId,
	type TableMetadata,
} from "../storage/table.ts";
import { registerTableFunctions } from "../storage/table-functions/registry.ts";
import { functionId } from "../storage/table-functions/simple.ts";
import { makeNullableSafe } from "../types/index.ts";
import { type DictionaryConfig, readDefinition } from "./definition.ts";
import { type Dictionary, defaultReader } from "./dictionary.ts";
import type { DictionaryEntry } from "./loader.ts";
import type { DictionaryStructure } from "./structure.ts";

/** Reads all rows of a dictionary. */
class DictionaryReader extends GeneratorOperator {
	readonly name: string;
	/** Errors that come before there can be rows do not name it. */
	override isNamedInErrors = false;
	readonly #dictionary: Dictionary;
	readonly #maxBlockSize: number;
	readonly #context: QueryContext;

	constructor(header: readonly NameAndType[], dictionary: Dictionary, maxBlockSize: number, context: QueryContext) {
		super(header);
		this.name = dictionary.readerName;
		this.#dictionary = dictionary;
		this.#maxBlockSize = maxBlockSize;
		this.#context = context;
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const names = this.header.map(({ name }) => name);
		const blocks = await this.#dictionary.read(names, this.#maxBlockSize, this.#context);
		this.isNamedInErrors = true;
		for await (const { columns, rows } of blocks) {
			const picked = names.map((name) => columns.find((column) => column.name === name)!.column);
			yield new Chunk(picked, rows);
			await this.breathe();
		}
	}
}

/** Shows the rows of a dictionary as a table. */
abstract class DictionaryView extends Table {
	readonly engine = "Dictionary";

	protected abstract entry(context: QueryContext): DictionaryEntry;

	override async read(request: ReadRequest): Promise<PlanStep> {
		const { columns, maxBlockSize, context } = request;
		const dictionary = await untilReady(async () => this.entry(context).get());
		const known = dictionary.structure.tableHeader;
		const missing = columns.find((name) => !known.some((column) => column.name === name));
		if (missing !== undefined) {
			throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `No such column name ${missing} in dictionary ${dictionary.fullName}`);
		}
		dictionary.checkRead();
		const header = pickColumns(this, columns);
		const processor = dictionary.readerName;
		const streams = processor === defaultReader ? streamsOf(request) : 1;
		const source = (own: QueryContext) => new DictionaryReader(header, dictionary, maxBlockSize, own);
		return readFromStorage(this.engine, header, source, { processor, streams });
	}

	override get features(): TableFeatures {
		return { keyValue: true };
	}

	/** Joins ask for each key, if all keys are used and there is nothing else to compare. */
	override joinSide({ join, columns, context }: JoinSideRequest): JoinSideAnswer | undefined {
		const dictionary = this.entry(context).get();
		if (!dictionary.canBeJoined) return undefined;
		const { tableHeader: header, keyNames } = dictionary.structure;
		// The names of all columns as the query knows them.
		const names = new Map(columns.flatMap((name) => [join.renamed(name), join.renamedOrAlias(name)].map((known) => [known, name])));
		const ownName = (name: string) => names.get(name) ?? name;
		const known = Array.from(names, ([name, own]) => {
			const { type } = header.find((column) => column.name === own)!;
			return { name, type: join.rightBecomesNullable ? makeNullableSafe(type) : type };
		});
		const description = join.describe(known);
		const own: JoinDescription = {
			...description,
			clauses: description.clauses.map((clause) => ({ ...clause, rightKeys: clause.rightKeys.map(ownName) })),
			addedColumns: description.addedColumns.map((column) => ({ ...column, source: ownName(column.name) })),
			...(description.leftKeysFromRight && {
				leftKeysFromRight: description.leftKeysFromRight.map(({ leftName, name }) => ({ leftName, name: ownName(name) })),
			}),
		};
		if (!canAskForKeys(own, keyNames)) return undefined;
		dictionary.checkJoin(context);
		const side = new KeyValueSide({
			header,
			keys: keyNames,
			find: (keys, types, wanted) => dictionary.matches(wanted, dictionary.convertKeys(keys, types, context), context),
		});
		return { side, description: own };
	}

	override checkAlter(commands: readonly AlterCommand[], _context: QueryContext): void {
		this.allowOnly(commands, ({ kind }) => kind === "modify_comment");
	}
}

/** What `CREATE DICTIONARY` makes. */
export class DictionaryTable extends DictionaryView {
	readonly #context: QueryContext;
	readonly #entry: DictionaryEntry;

	constructor(id: TableId, metadata: TableMetadata, config: DictionaryConfig, context: QueryContext) {
		super(id, metadata);
		this.#context = context;
		this.#entry = context.engine.dictionaries.add(this, config);
	}

	protected override entry(): DictionaryEntry {
		return this.#entry;
	}

	override get features(): TableFeatures {
		return { keyValue: !this.#entry.structure.range };
	}

	override control(action: ControlAction): Promise<void> {
		if (action !== "reload") throw new DbError("NOT_IMPLEMENTED", `Dictionaries cannot be told to ${action}`);
		return this.#entry.reload();
	}

	/** Loads it, and throws if that is not possible. */
	async load(): Promise<void> {
		await untilReady(async () => this.#entry.get());
	}

	override shutdown(): void {
		this.#context.engine.dictionaries.remove(this);
	}
}

/** Shows a dictionary under another name, for `ENGINE = Dictionary(name)` and the table function. */
export class DictionaryAlias extends DictionaryView {
	readonly #name: string;
	readonly #changes: readonly AlterCommand["kind"][];

	/** `changes` are the kinds of `ALTER` that it can take. */
	constructor(id: TableId, metadata: TableMetadata, name: string, changes: readonly AlterCommand["kind"][] = ["modify_comment"]) {
		super(id, metadata);
		this.#name = name;
		this.#changes = changes;
	}

	override checkAlter(commands: readonly AlterCommand[]): void {
		this.allowOnly(commands, ({ kind }) => this.#changes.includes(kind));
	}

	protected override entry({ engine, currentDatabase }: QueryContext): DictionaryEntry {
		return engine.dictionaries.require(this.#name, currentDatabase);
	}
}

const describe = (columns: readonly NameAndType[]): string => columns.map(({ name, type }) => `${name} ${type.name}`).join(", ");

function checkColumns(name: string, columns: ColumnsDescription, structure: DictionaryStructure): void {
	const known = structure.tableHeader;
	for (const { name: column, type } of columns.ordinary) {
		if (known.some((one) => one.name === column && one.type.equals(type))) continue;
		const message = `Not found column ${column} ${type.name} in dictionary ${backQuote(name)}. There are only columns ${describe(known)}`;
		throw new DbError("THERE_IS_NO_COLUMN", message);
	}
}

async function createAlias({ id, args, columns, query, context, attach }: EngineArguments): Promise<Table> {
	if (args.length !== 1) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Storage Dictionary requires single parameter: name of dictionary");
	}
	const name = await stringArgument(args[0]!, "dictionary_name", context);
	args[0] = { kind: "literal", value: { type: "string", value: name } };
	if (!attach) {
		const { structure } = await untilReady(async () => context.engine.dictionaries.get(name, "default"));
		checkColumns(name, columns, structure);
	}
	return new DictionaryAlias(id, { ...metadataOf(columns), comment: query.comment ?? "" }, name);
}

registerTableEngine("Dictionary", {
	features: {},
	async create(args) {
		const { query, id, context, attach } = args;
		if (query.object !== "dictionary") return createAlias(args);
		const { dictionaries } = context.engine;
		const name = `${id.database}.${id.name}`;
		if (dictionaries.isInFile(name)) throw new DbError("DICTIONARY_ALREADY_EXISTS", `Dictionary ${name} already exists.`);
		const config = readDefinition(query, id, context);
		const metadata = { ...metadataOf(ColumnsDescription.of(config.structure.tableHeader)), comment: query.comment ?? "" };
		const table = new DictionaryTable(id, metadata, config, context);
		if (attach || !dictionaries.loadsAtOnce) return table;
		try {
			await table.load();
			return table;
		} catch (error) {
			table.shutdown();
			throw error;
		}
	},
});

registerTableFunctions({
	name: "dictionary",
	async execute(call, context) {
		const { args } = call;
		if (args.length !== 1) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function ('dictionary') requires 1 arguments");
		const name = await stringArgument(args[0]!, "dictionary_name", context);
		const { structure } = context.engine.dictionaries.require(name, context.currentDatabase);
		return new DictionaryAlias(functionId(call), metadataOf(ColumnsDescription.of(structure.tableHeader)), name);
	},
});
