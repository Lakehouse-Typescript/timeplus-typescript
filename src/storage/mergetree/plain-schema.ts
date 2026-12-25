import type { ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { Expression, IndexDeclaration, ProjectionDeclaration, SettingChange, TtlElement } from "../../parser/index.ts";
import { parseType } from "../../types/index.ts";
import { type ColumnDescription, ColumnsDescription } from "../columns.ts";
import { keyExpressions, TableDescriber } from "../describe.ts";
import type { KeyDescription, TableMetadata, TtlDescription } from "../table.ts";
import { describeTable } from "./definition.ts";
import { PartSchema } from "./schema.ts";
import { StorageSettings } from "./settings.ts";

/** The definition of a table in objects without methods, which other threads can get. */
export interface PlainSchema {
	readonly columns: readonly (Omit<ColumnDescription, "type"> & { readonly type: string })[];
	readonly partition: Expression | undefined;
	readonly order: Expression;
	readonly primary: Expression;
	readonly sample: Expression | undefined;
	/** A column that rows with the same key are ordered by. */
	readonly additional: string | undefined;
	/** The old syntax, which has nothing but keys. */
	readonly onlyKeys: boolean;
	readonly ttl: readonly TtlElement[] | undefined;
	readonly indexes: readonly IndexDeclaration[];
	readonly projections: readonly ProjectionDeclaration[];
	readonly version: number;
	readonly changes: readonly SettingChange[];
	/** Settings of the table with all that they come from. */
	readonly settings: ReadonlyMap<string, string | number>;
	/** What {@link outlineOf} says about the schema. */
	readonly outline: string;
}

/** What the expressions of a schema have become: names and types of all that is computed. Schemas that differ in it write other parts. */
function outlineOf({ metadata, settings }: PartSchema): string {
	const actions = (dag: ActionsDag) => dag.nodes.map(({ kind, name, type }) => [kind, name, type.name]);
	const key = (one: KeyDescription | undefined) => one && [one.names, one.types.map(({ name }) => name), actions(one.actions)];
	const ttl = ({ mode, column, actions: dag, where, groupBy, destination }: TtlDescription) => [
		mode,
		column,
		actions(dag),
		where && [where.column, actions(where.actions)],
		groupBy && [
			groupBy.keys,
			groupBy.aggregates.map(({ name }) => name),
			groupBy.assignments.map((assignment) => [assignment.column, assignment.result, actions(assignment.actions)]),
		],
		destination,
	];
	const keys = ({ partitionKey, sortingKey, primaryKey }: TableMetadata) => [partitionKey, sortingKey, primaryKey].map(key);
	return JSON.stringify([
		metadata.columns.all.map(({ name, type, defaultKind }) => [name, type.name, defaultKind]),
		keys(metadata),
		metadata.indexes?.map(({ name, type, names, types, granularity, actions: dag }) => [
			[name, type, names, granularity],
			types.map((one) => one.name),
			actions(dag),
		]),
		metadata.projections?.map((one) => [one.name, one.kind, one.required, one.keys, actions(one.actions), keys(one.metadata)]),
		[metadata.ttl?.rows ?? [], metadata.ttl?.rowsWhere, metadata.ttl?.moves, metadata.ttl?.recompression, metadata.ttl?.groupBy]
			.flatMap((one) => one ?? [])
			.map(ttl),
		Array.from(metadata.columnTtl ?? [], ([name, one]) => [name, ttl(one)]),
		[...settings.values],
	]);
}

/** Undefined for tables without a key. `onlyKeys` is true for the old syntax. */
export function plainSchemaOf(schema: PartSchema, onlyKeys: boolean): PlainSchema | undefined {
	const { metadata, settings } = schema;
	const { columns, partitionKey, sortingKey, primaryKey, samplingKey } = metadata;
	if (!sortingKey || !primaryKey) return undefined;
	return {
		columns: columns.all.map((column) => ({ ...column, type: column.type.name })),
		partition: partitionKey?.definition,
		order: sortingKey.definition,
		primary: primaryKey.definition,
		sample: samplingKey?.definition,
		additional: sortingKey.names[keyExpressions(sortingKey.definition).length],
		onlyKeys,
		ttl: metadata.ttl?.definition,
		indexes: metadata.indexes?.map(({ definition }) => definition) ?? [],
		projections: schema.projections.map(({ definition }) => definition),
		version: metadata.version,
		changes: metadata.settings,
		settings: settings.values,
		outline: outlineOf(schema),
	};
}

/** The schema again. Undefined if it is not the same any more, for example because `context` has other settings. */
export function schemaOfPlain(plain: PlainSchema, context: QueryContext): PartSchema | undefined {
	const { partition, order, primary, sample, additional, onlyKeys, ttl, version } = plain;
	const columns = new ColumnsDescription(plain.columns.map((column) => ({ ...column, type: parseType(column.type) })));
	const settings = new StorageSettings();
	for (const [name, value] of plain.settings) settings.set(name, value);
	const metadata = describeTable({
		keys: { partition, order, primary, sample },
		additional,
		storage: { kind: "storage", settings: [...plain.changes], ...(ttl && { ttl: [...ttl] }) },
		definition: { kind: "columns_definition", columns: [], indices: [...plain.indexes], projections: [...plain.projections] },
		columns,
		comment: "",
		describer: new TableDescriber(columns, context),
		onlyKeys,
		version,
	});
	const schema = new PartSchema(metadata, settings);
	return outlineOf(schema) === plain.outline ? schema : undefined;
}
