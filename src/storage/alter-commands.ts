import { checkCodec } from "../common/compression/index.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { hintsSuffix } from "../common/hints.ts";
import type { QueryContext } from "../interpreter/context.ts";
import {
	type AlterCommand,
	type AnyNode,
	backQuote,
	type ConstraintDeclaration,
	cloneNode,
	type Expression,
	formatNode,
	type Identifier,
	type IndexDeclaration,
	type SelectUnion,
	type SettingChange,
	type TtlElement,
	walk,
} from "../parser/index.ts";
import { type DataType, isArray, isEnum, isNullable, makeType, type TypeId } from "../types/index.ts";
import { type ColumnDescription, ColumnsDescription } from "./columns.ts";
import { keyExpressions, MINMAX_COUNT_PROJECTION, TableDescriber } from "./describe.ts";
import { flattenNested } from "./make-columns.ts";
import type { KeyDescription, PartitionCommand, TableMetadata } from "./table.ts";

type CommandOf<Kind extends AlterCommand["kind"]> = Extract<AlterCommand, { kind: Kind }>;

export const alterName = ({ parts }: { readonly parts: readonly string[] }): string => parts.join(".");

/** The column that a command is about. */
export function columnOfCommand(command: AlterCommand): string | undefined {
	switch (command.kind) {
		case "add_column":
		case "modify_column":
			return command.column.name;
		case "drop_column":
		case "clear_column":
		case "rename_column":
		case "comment_column":
			return alterName(command.name);
		default:
			return undefined;
	}
}

/** Whether there are columns inside of a nested one. */
export const hasNested = (columns: Iterable<{ readonly name: string }>, name: string): boolean =>
	Array.from(columns).some((column) => column.name.startsWith(`${name}.`));

/** Leaves out commands with `IF EXISTS` and `IF NOT EXISTS` that have nothing to do. */
export function effectiveCommands(commands: readonly AlterCommand[], { columns }: TableMetadata): AlterCommand[] {
	return commands.filter((command) => {
		const name = columnOfCommand(command);
		if (name === undefined) return true;
		const isThere = columns.has(name) || hasNested(columns, name);
		if (command.kind === "add_column") return !(isThere && command.ifNotExists);
		return isThere || !("ifExists" in command && command.ifExists);
	});
}

/** The column with this name, or else those inside of the nested one, as a range of the list. */
function findColumns(list: readonly ColumnDescription[], name: string): { start: number; end: number } {
	const own = list.findIndex((column) => column.name === name);
	if (own >= 0) return { start: own, end: own + 1 };
	const isInside = (column: ColumnDescription | undefined): boolean => column?.name.startsWith(`${name}.`) ?? false;
	const start = list.findIndex(isInside);
	if (start < 0) return { start, end: start };
	let end = start + 1;
	while (isInside(list[end])) end++;
	return { start, end };
}

/** Names of the key that the engine added on its own. */
function additionalColumn(key: KeyDescription): string | undefined {
	return key.expressions.length > keyExpressions(key.definition).length ? key.names.at(-1) : undefined;
}

/** Whether a table says `PRIMARY KEY` itself, or whether that is its `ORDER BY`. */
export const hasOwnPrimaryKey = ({ primaryKey, sortingKey }: TableMetadata): boolean =>
	primaryKey !== undefined && primaryKey.definition !== sortingKey?.definition;

/** Puts another name in the place of a column in whatever stands in a definition. */
function renamed<T extends object>(node: T, from: string, to: string): T {
	const copy = cloneNode(node);
	walk(copy as AnyNode, (inner) => {
		const name = inner.kind === "identifier" ? (inner as Identifier) : undefined;
		if (name && alterName(name) === from) name.parts = [to];
		return undefined;
	});
	return copy;
}

/** The definition of a table while commands change it. */
class Draft {
	readonly #before: TableMetadata;
	readonly #context: QueryContext;
	columns: ColumnDescription[];
	comment: string;
	settings: SettingChange[];
	partition: Expression | undefined;
	order: Expression | undefined;
	readonly #additional: string | undefined;
	/** Undefined if it is the same as {@link order}. */
	primary: Expression | undefined;
	sample: Expression | undefined;
	ttl: readonly TtlElement[] | undefined;
	indexes: IndexDeclaration[];
	constraints: ConstraintDeclaration[];
	select: SelectUnion | undefined;

	constructor(metadata: TableMetadata, context: QueryContext) {
		const { columns, comment, settings, partitionKey, sortingKey, primaryKey, samplingKey, ttl, indexes, constraints, select } = metadata;
		this.#before = metadata;
		this.#context = context;
		this.columns = [...columns];
		this.comment = comment;
		this.settings = [...settings];
		this.partition = partitionKey?.definition;
		this.order = sortingKey?.definition;
		this.#additional = sortingKey && additionalColumn(sortingKey);
		this.primary = hasOwnPrimaryKey(metadata) ? primaryKey?.definition : undefined;
		this.sample = samplingKey?.definition;
		this.ttl = ttl?.definition;
		this.indexes = (indexes ?? []).map(({ definition }) => definition);
		this.constraints = (constraints ?? []).map(({ definition }) => definition);
		this.select = select;
	}

	get description(): ColumnsDescription {
		return new ColumnsDescription(this.columns);
	}

	get #describer(): TableDescriber {
		return new TableDescriber(this.description, this.#context);
	}

	#primaryKey(describer: TableDescriber): KeyDescription | undefined {
		return describer.key(this.primary ?? this.order);
	}

	apply(command: AlterCommand): void {
		switch (command.kind) {
			case "add_column":
				this.#addColumn(command);
				break;
			case "drop_column":
				this.#dropColumn(alterName(command.name));
				break;
			case "clear_column":
			case "clear_index":
				break;
			case "modify_column":
				this.#modify(command.column.name, (column) => this.#modified(command, column));
				break;
			case "comment_column":
				this.#modify(alterName(command.name), (column) => ({ ...column, comment: command.comment }));
				break;
			case "rename_column":
				this.#rename(alterName(command.name), alterName(command.to));
				break;
			case "modify_order_by":
				// Both keys go their own ways from now on.
				this.primary ??= this.order;
				this.#describer.key(command.expression, this.#additional);
				this.order = command.expression;
				break;
			case "modify_sample_by":
				this.#describer.key(command.expression);
				this.sample = command.expression;
				break;
			case "remove_sample_by":
				this.sample = undefined;
				break;
			case "modify_comment":
				this.comment = command.comment;
				break;
			case "add_index":
				this.#addIndex(command);
				break;
			case "drop_index": {
				const name = alterName(command.name);
				if (this.indexes.some((index) => index.name === name)) this.indexes = this.indexes.filter((index) => index.name !== name);
				else if (!command.ifExists) {
					throw new DbError("BAD_ARGUMENTS", `Wrong index name. Cannot find index ${backQuote(name)} to drop.`);
				}
				break;
			}
			case "add_constraint": {
				const { name } = command.constraint;
				if (!this.constraints.some((constraint) => constraint.name === name)) this.constraints.push(command.constraint);
				else if (!command.ifNotExists) {
					throw new DbError("ILLEGAL_COLUMN", `Cannot add constraint ${name}: constraint with this name already exists`);
				}
				break;
			}
			case "drop_constraint": {
				const name = alterName(command.name);
				const at = this.constraints.findIndex((constraint) => constraint.name === name);
				if (at >= 0) this.constraints.splice(at, 1);
				else if (!command.ifExists) {
					throw new DbError("BAD_ARGUMENTS", `Wrong constraint name. Cannot find constraint \`${name}\` to drop`);
				}
				break;
			}
			case "modify_ttl": {
				const describer = this.#describer;
				describer.ttl(command.ttl, this.#primaryKey(describer));
				this.ttl = command.ttl;
				break;
			}
			case "remove_ttl":
				this.ttl = undefined;
				break;
			case "modify_setting":
				this.settings = changedSettings(this.settings, command.settings);
				break;
			case "reset_setting":
				this.settings = this.settings.filter(({ name }) => !command.names.includes(name));
				break;
			case "modify_query":
				this.select = command.select;
				break;
			case "modify_query_setting":
				this.#changeQuerySettings((settings) => changedSettings(settings, command.settings));
				break;
			case "reset_query_setting":
				this.#changeQuerySettings((settings) => settings.filter(({ name }) => !command.names.includes(name)));
				break;
			default:
				throw new DbError("LOGICAL_ERROR", "Wrong parameter type in ALTER query");
		}
	}

	#addColumn({ column }: CommandOf<"add_column">): void {
		const { name, default: made, comment = "", codec, ttl } = column;
		if (this.columns.some((other) => other.name === name)) {
			throw new DbError("ILLEGAL_COLUMN", `Cannot add column ${name}: column with this name already exists`);
		}
		const type = makeType(column.type!);
		this.columns.push({
			name,
			type,
			...(made?.expression && { defaultKind: made.type, defaultExpression: made.expression }),
			comment,
			codec: codec && checkCodec(codec, type, { allowSuspicious: true, allowExperimental: true }),
			ttl,
		});
		if (this.#context.settings.bool("flatten_nested")) this.columns = this.columns.flatMap(flattenNested);
	}

	#dropColumn(name: string): void {
		const { start, end } = findColumns(this.columns, name);
		if (start < 0) {
			throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no column ${name} in stream${this.#hints(name)}`);
		}
		this.columns.splice(start, end - start);
	}

	#hints(name: string): string {
		return hintsSuffix(this.description.hints(name));
	}

	#modify(name: string, change: (column: ColumnDescription) => ColumnDescription): void {
		const at = this.columns.findIndex((column) => column.name === name);
		if (at < 0) throw new DbError("LOGICAL_ERROR", `Cannot find column ${name} in ColumnsDescription${this.#hints(name)}`);
		this.columns[at] = change(this.columns[at]!);
	}

	#modified({ column, remove }: CommandOf<"modify_column">, old: ColumnDescription): ColumnDescription {
		if (remove === "comment") return { ...old, comment: "" };
		if (remove === "codec" || remove === "ttl") return { ...old, [remove]: undefined };
		if (remove) return { ...old, defaultKind: undefined, defaultExpression: undefined };
		const { default: made, comment = old.comment, codec, ttl = old.ttl } = column;
		const type = column.type ? makeType(column.type) : old.type;
		const changed = {
			...old,
			type,
			comment,
			ttl,
			codec: codec ? checkCodec(codec, type, { allowSuspicious: true, allowExperimental: true }) : old.codec,
		};
		if (made?.expression) return { ...changed, defaultKind: made.type, defaultExpression: made.expression };
		if (!column.type) return changed;
		// With a new type, the default stays as it was before the whole statement.
		const { defaultKind, defaultExpression } = this.#before.columns.get(column.name) ?? {};
		return {
			...changed,
			...(defaultExpression ? { defaultKind, defaultExpression } : { defaultKind: undefined, defaultExpression: undefined }),
		};
	}

	#rename(from: string, to: string): void {
		const change = <T extends object>(node: T | undefined): T | undefined => node && renamed(node, from, to);
		this.#modify(from, (column) => ({ ...column, name: to }));
		this.columns = this.columns.map((column) => ({
			...column,
			defaultExpression: change(column.defaultExpression),
			ttl: change(column.ttl),
		}));
		this.ttl = this.ttl?.map((element) => renamed(element, from, to));
		this.constraints = this.constraints.map((constraint) => renamed(constraint, from, to));
		this.indexes = this.indexes.map((index) => renamed(index, from, to));
		this.order = change(this.order);
		this.primary = change(this.primary);
		this.sample = change(this.sample);
		this.partition = change(this.partition);
	}

	#addIndex({ index, ifNotExists }: CommandOf<"add_index">): void {
		if (this.indexes.some(({ name }) => name === index.name)) {
			if (ifNotExists) return;
			throw new DbError("ILLEGAL_COLUMN", `Cannot add index ${index.name}: index with this name already exists`);
		}
		this.#describer.index(index);
		this.indexes.push(index);
	}

	/** Changes the settings at the end of a view's query. */
	#changeQuerySettings(change: (settings: readonly SettingChange[]) => SettingChange[]): void {
		if (!this.select) return;
		this.select = cloneNode(this.select);
		const last = this.select.queries.at(-1);
		if (last?.kind !== "select") return;
		const settings = change(last.settings ?? []);
		if (settings.length > 0) last.settings = settings;
		else delete last.settings;
	}

	/** Works out keys, indexes and all else for the columns as they are now. */
	finish(): TableMetadata {
		const describer = this.#describer;
		const sortingKey = describer.key(this.order, this.#additional);
		const primaryKey = this.#primaryKey(describer);
		const partitionKey = describer.partitionKey(this.partition);
		const samplingKey = describer.key(this.sample);
		const indexes = this.indexes.map((index) => {
			try {
				return describer.index(index);
			} catch (error) {
				throw toDbError(error).addMessage(`Cannot apply mutation because it breaks skip index ${index.name}`);
			}
		});
		const { projections, version } = this.#before;
		const ranges = partitionKey?.actions.requiredNames ?? [];
		const withTtl = this.columns.filter(({ ttl }) => ttl);
		return {
			columns: describer.columns,
			comment: this.comment,
			settings: this.settings,
			partitionKey,
			sortingKey,
			primaryKey,
			samplingKey,
			indexes,
			constraints: this.constraints.map((constraint) => describer.constraint(constraint)),
			projections: projections?.map((projection) =>
				projection.name === MINMAX_COUNT_PROJECTION
					? describer.minMaxCount(ranges, partitionKey, primaryKey)
					: describer.projection(projection.definition),
			),
			columnTtl: new Map(withTtl.map(({ name, ttl }) => [name, describer.columnTtl(ttl!)])),
			ttl: this.ttl && describer.ttl(this.ttl, primaryKey),
			select: this.select,
			version: version + 1,
		};
	}
}

function changedSettings(settings: readonly SettingChange[], changes: readonly SettingChange[]): SettingChange[] {
	const result = [...settings];
	for (const change of changes) {
		const at = result.findIndex(({ name }) => name === change.name);
		if (at >= 0) result[at] = change;
		else result.push(change);
	}
	return result;
}

/** The definition of a table after an `ALTER`. */
export function applyCommands(metadata: TableMetadata, commands: readonly AlterCommand[], context: QueryContext): TableMetadata {
	const draft = new Draft(metadata, context);
	for (const command of effectiveCommands(commands, metadata)) draft.apply(command);
	return draft.finish();
}

/** Types whose values are stored in the same way. */
const sameValues: Partial<Record<TypeId, readonly TypeId[]>> = {
	enum8: ["int8"],
	enum16: ["int16"],
	datetime: ["uint32"],
	uint32: ["datetime"],
	date: ["uint16"],
	uint16: ["date"],
};

/** Whether all values of an enum are in another one, with the same names. */
export function containsEnum(larger: DataType, smaller: DataType): boolean {
	if (larger.id !== smaller.id || !isEnum(larger) || !isEnum(smaller)) return false;
	const values = new Map(larger.values);
	return smaller.values.every(([name, value]) => values.get(name) === value);
}

/** Whether a column can get another type without its values being written anew. */
export function keepsValues(from: DataType, to: DataType): boolean {
	if (from.equals(to) || containsEnum(to, from) || sameValues[from.id]?.includes(to.id)) return true;
	const isBoth = (isArray(from) && isArray(to)) || (isNullable(from) && isNullable(to));
	return isBoth && keepsValues(from.nested, to.nested);
}

/** Whether a command has to change parts that are there already. */
export function needsMutation(command: AlterCommand, columns: ColumnsDescription): boolean {
	switch (command.kind) {
		case "drop_index":
		case "clear_index":
		case "rename_column":
			return true;
		case "drop_column":
		case "clear_column": {
			const name = alterName(command.name);
			const isThere = columns.physical.some((column) => column.name === name) || hasNested(columns.physical, name);
			return isThere || name === "_row_exists";
		}
		case "modify_column": {
			const { name, type } = command.column;
			const old = columns.physical.find((column) => column.name === name);
			return !command.remove && type !== undefined && old !== undefined && !keepsValues(old.type, makeType(type));
		}
		default:
			return false;
	}
}

function changesTtl(command: AlterCommand, columns: ColumnsDescription): boolean {
	if (command.kind === "modify_ttl") return true;
	if (command.kind !== "modify_column" || !command.column.ttl) return false;
	const old = columns.get(command.column.name)?.ttl;
	return !old || formatNode(old) !== formatNode(command.column.ttl);
}

/** Commands of an `ALTER` that parts have to go through. */
export function mutationsOf(commands: readonly AlterCommand[], metadata: TableMetadata, context: QueryContext): AlterCommand[] {
	const mutations: AlterCommand[] = [];
	const draft = new Draft(metadata, context);
	const effective = effectiveCommands(commands, metadata);
	for (const command of effective) {
		if (!needsMutation(command, draft.description)) continue;
		mutations.push(command);
		draft.apply(command);
	}
	const { description } = draft;
	if (context.settings.bool("materialize_ttl_after_modify") && effective.some((command) => changesTtl(command, description))) {
		mutations.push({ kind: "materialize_ttl" });
	}
	return mutations;
}

const isPart = ({ partition }: PartitionCommand): boolean => partition?.kind === "part";

const partitionWords: Record<PartitionCommand["kind"], (command: PartitionCommand) => string> = {
	drop_partition: (command) => ("detach" in command && command.detach ? "DETACH PARTITION" : "DROP PARTITION"),
	drop_detached_partition: (command) => `DROP DETACHED ${isPart(command) ? "PART" : "PARTITION"}`,
	attach_partition: (command) => `ATTACH ${isPart(command) ? "PART" : "PARTITION"}`,
	move_partition: () => "MOVE PARTITION",
	replace_partition: () => "REPLACE PARTITION",
	fetch_partition: (command) => `FETCH ${isPart(command) ? "PART" : "PARTITION"}`,
	freeze: ({ partition }) => (partition ? "FREEZE PARTITION" : "FREEZE ALL"),
	unfreeze: ({ partition }) => (partition ? "UNFREEZE PARTITION" : "UNFREEZE ALL"),
};

/** How messages and results name a command for partitions. */
export const partitionCommandName = (command: PartitionCommand): string => partitionWords[command.kind](command);
