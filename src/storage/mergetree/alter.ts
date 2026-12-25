import { ColumnVector, vectorWidth } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { castColumn } from "../../interpreter/cast.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { type AlterCommand, backQuoteIfNeeded, formatNode, type LiteralValue, type Partition } from "../../parser/index.ts";
import { type DataType, isLowCardinality, makeType, type TypeId } from "../../types/index.ts";
import {
	applyCommands,
	columnOfCommand,
	containsEnum,
	effectiveCommands,
	hasNested,
	mutationsOf,
	needsMutation,
} from "../alter-commands.ts";
import type { StoragePolicy } from "../disks/policy.ts";
import type { KeyDescription, TableMetadata } from "../table.ts";
import { checkFileNames, checkProperties, checkSampling, checkTtl } from "./check-definition.ts";
import { policyOf, withOwnDisk } from "./definition.ts";
import { canBeVersion, type MergingRules } from "./merging-rules.ts";
import { formatCommands } from "./mutation-queue.ts";
import type { DataPart } from "./part.ts";
import { mergeTreeSettingInfo, readonlySettings, StorageSettings } from "./settings.ts";

const forbidden = (message: string): DbError => new DbError("ALTER_OF_COLUMN_IS_FORBIDDEN", message);
const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);

/** Bytes that a value takes in a column. */
function widthOf(type: DataType): number {
	const column = type.createColumn();
	return column instanceof ColumnVector ? vectorWidth[column.kind] : 0;
}

const familyOf = (id: TypeId): string => /^(u?int|float)/.exec(id)?.[0] ?? id;

function checkVersionType(name: string, old: DataType, type: DataType): void {
	const column = backQuoteIfNeeded(name);
	if (!canBeVersion(type)) {
		throw forbidden(
			`Cannot alter version column ${column} to type ${type.name} because version column must be of an integer type or of type Date or DateTime`,
		);
	}
	const start = `Cannot alter version column ${column} from type ${old.name} to type ${type.name} because new type`;
	const hint = "The only possible conversion is expansion of the number of bytes of the current type.";
	if (familyOf(old.id) !== familyOf(type.id) && old.id !== "datetime64") {
		throw forbidden(`${start} will change sort order of version column. ${hint}`);
	}
	if (widthOf(type) < widthOf(old)) throw forbidden(`${start} is smaller than current in the number of bytes. ${hint}`);
}

/** Whether values of a key are written in the same way after a change of the type. */
function keepsKey(from: DataType, to: DataType): boolean {
	if (from.name === to.name || containsEnum(to, from)) return true;
	if (from.id === "enum8") return to.id === "int8";
	if (from.id === "enum16") return to.id === "int16";
	if (isLowCardinality(from)) return from.nested.equals(to);
	return isLowCardinality(to) && to.nested.equals(from);
}

/** Columns that expressions of a key are computed from, as opposed to those that are in the key as they are. */
function columnsInExpressions(key: KeyDescription | undefined): string[] {
	return key?.actions.nodes.flatMap(({ children }) => children.map(({ name }) => name)) ?? [];
}

const literalText = (value: LiteralValue): string => formatNode({ kind: "literal", value });

export interface AlterChecks {
	readonly engine: string;
	readonly metadata: TableMetadata;
	readonly settings: StorageSettings;
	readonly policy: StoragePolicy;
	readonly rules: MergingRules;
	/** The table was made with the syntax that partitions by month. */
	readonly isOld: boolean;
	readonly parts: readonly DataPart[];
	readonly partitionId: (partition: Partition) => string;
	/** Throws if a column cannot be dropped because of what reads it. */
	readonly checkDrop: (column: string) => Promise<void>;
}

/** Throws if the definition of a table cannot be changed in this way. */
export async function checkAlter(commands: readonly AlterCommand[], context: QueryContext, table: AlterChecks): Promise<void> {
	const { metadata: before, settings, policy, rules, isOld } = table;
	if (!context.settings.bool("allow_non_metadata_alters")) {
		const mutations = mutationsOf(commands, before, context);
		if (mutations.length > 0) {
			throw forbidden(
				`The following alter commands: '${formatCommands(mutations)}' will modify data on disk, but setting \`allow_non_metadata_alters\` is disabled`,
			);
		}
	}
	const after = applyCommands(before, commands, context);
	const immutable = policy.disks.find(({ hasLinks }) => !hasLinks);
	if (immutable) throw new DbError("SUPPORT_IS_DISABLED", `ALTER TABLE is not supported for immutable disk '${immutable.name}'`);
	const { partitionKey, sortingKey, columns, indexes = [] } = before;
	const fixed = new Set([...columnsInExpressions(partitionKey), ...columnsInExpressions(sortingKey)]);
	if (rules.sign) fixed.add(rules.sign);
	const inPartition = new Set(partitionKey?.actions.requiredNames);
	const inOrder = new Set(sortingKey?.actions.requiredNames);
	const inKeys = new Set([...fixed, ...inPartition, ...inOrder]);
	const inIndexes = new Map<string, string>();
	for (const { name, actions } of indexes) {
		for (const column of actions.requiredNames) if (!inIndexes.has(column)) inIndexes.set(column, name);
	}
	const effective = new Set(effectiveCommands(commands, before));
	const dropped = new Set<string>();
	const converted: string[] = [];

	for (const command of commands) {
		if ("partition" in command && command.partition) table.partitionId(command.partition as Partition);
		const name = columnOfCommand(command);
		const quoted = backQuoteIfNeeded(name ?? "");
		const old = columns.physical.find((column) => column.name === name)?.type;
		if (name !== undefined && name === rules.version) {
			if (command.kind === "modify_column") {
				if (command.column.type) checkVersionType(name, old!, makeType(command.column.type));
				continue;
			}
			if (command.kind === "drop_column" || command.kind === "clear_column") {
				throw forbidden(`Trying to ALTER DROP version ${quoted} column`);
			}
			if (command.kind === "rename_column") throw forbidden(`Trying to ALTER RENAME version ${quoted} column`);
		}
		if (isOld) checkOldSyntax(command);
		switch (command.kind) {
			case "modify_sample_by":
				checkSampling(after, settings, false);
				break;
			case "rename_column":
				if (inKeys.has(name!)) throw forbidden(`Trying to ALTER RENAME key ${quoted} column which is a part of key expression`);
				break;
			case "drop_column":
			case "clear_column": {
				if (inKeys.has(name!)) throw forbidden(`Trying to ALTER DROP key ${quoted} column which is a part of key expression`);
				if (command.kind === "drop_column") await table.checkDrop(name!);
				if (columns.has(name!)) dropped.add(name!);
				else if (hasNested(columns, name!)) {
					for (const column of columns) if (column.name.startsWith(`${name}.`)) dropped.add(column.name);
				}
				break;
			}
			case "reset_setting":
				for (const setting of command.names) {
					if (mergeTreeSettingInfo(setting)) continue;
					throw wrong(`Cannot reset setting '${setting}' because it doesn't exist for MergeTree engines family`);
				}
				break;
			default: {
				if (!effective.has(command) || !needsMutation(command, columns)) break;
				if (name === undefined) break;
				if (fixed.has(name)) throw forbidden(`ALTER of key column ${quoted} is forbidden`);
				const index = inIndexes.get(name);
				if (index !== undefined) throw forbidden(`Trying to ALTER ${quoted} column which is a part of index ${index}`);
				if (command.kind !== "modify_column" || !old) break;
				const type = makeType(command.column.type!);
				if (inPartition.has(name) && !keepsKey(old, type)) {
					throw forbidden(
						`ALTER of partition key column ${quoted} from type ${old.name} to type ${type.name} is not safe because it can change the representation of partition key`,
					);
				}
				if (inOrder.has(name) && !keepsKey(old, type)) {
					throw forbidden(
						`ALTER of key column ${quoted} from type ${old.name} to type ${type.name} is not safe because it can change the representation of primary key`,
					);
				}
				converted.push(name);
			}
		}
	}

	const changed = after.settings.length > 0 ? settings.renew(after.settings) : settings;
	checkFileNames(after.columns, changed);
	checkProperties(after, before, rules, { attach: false, allowNullableKey: settings.bool("allow_nullable_key") });
	checkTtl(after, before, policy);
	if (after.settings.length > 0) {
		const { disks } = context.engine;
		await withOwnDisk(after.settings, disks, () => policy.checkReplacement(policyOf(changed, disks)));
	}
	for (const name of converted) {
		const [from, to] = [columns.get(name)!.type, after.columns.get(name)!.type];
		castColumn(from.createColumn(), from, to, context);
	}
	checkSettings(table.engine, before, after);
	for (const part of table.parts) {
		if (dropped.size === 0 || part.columns.some(({ name }) => !dropped.has(name))) continue;
		throw wrong(
			`Cannot drop or clear column${dropped.size > 1 ? "s" : ""} '${[...dropped].sort().join(", ")}', because all columns in part '${part.name}' will be removed from disk. Empty parts are not allowed`,
		);
	}
}

const forNewSyntax: Partial<Record<AlterCommand["kind"], string>> = {
	modify_order_by: "ALTER MODIFY ORDER BY is not supported for default-partitioned tables created with the old syntax",
	modify_ttl: "ALTER MODIFY TTL is not supported for default-partitioned tables created with the old syntax",
	modify_sample_by: "ALTER MODIFY SAMPLE BY is not supported for default-partitioned tables created with the old syntax",
	add_index: "ALTER ADD INDEX is not supported for tables with the old syntax",
};

function checkOldSyntax({ kind }: AlterCommand): void {
	const message = forNewSyntax[kind];
	if (message) throw wrong(message);
}

function checkSettings(engine: string, before: TableMetadata, after: TableMetadata): void {
	const old = new Map(before.settings.map(({ name, value }) => [name, literalText(value)]));
	const readonly = (name: string): DbError => new DbError("READONLY_SETTING", `Setting '${name}' is readonly for storage '${engine}'`);
	const kept = new Set<string>();
	for (const change of after.settings) {
		const { name, value } = change;
		kept.add(name);
		new StorageSettings().apply([change]);
		if (readonlySettings.has(name) && old.get(name) !== literalText(value)) throw readonly(name);
	}
	for (const name of old.keys()) if (readonlySettings.has(name) && !kept.has(name)) throw readonly(name);
}

export const isSettingChange = ({ kind }: AlterCommand): boolean => kind === "modify_setting" || kind === "reset_setting";
