import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { ActionsDag } from "../../interpreter/actions.ts";
import { backQuote, backQuoteIfNeeded } from "../../parser/index.ts";
import { getSerialization } from "../../serialization/index.ts";
import { type ArrayType, type DataType, isArray, isLowCardinality, isMap, isNullable, isTuple } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import type { StoragePolicy } from "../disks/policy.ts";
import type { KeyDescription, TableMetadata } from "../table.ts";
import { rangeColumns } from "./definition.ts";
import { validateSkipIndex } from "./indexes/index.ts";
import { checkMergingRules, type MergingRules } from "./merging-rules.ts";
import type { StorageSettings } from "./settings.ts";
import { supportsSparse } from "./sparse.ts";
import { hashedName, nestedName, streamFileName } from "./streams.ts";

const wrongArguments = (text: string): DbError => new DbError("BAD_ARGUMENTS", text);

function containsNullable(type: DataType): boolean {
	if (isNullable(type)) return true;
	if (isLowCardinality(type) || isArray(type)) return containsNullable(type.nested);
	if (isTuple(type)) return type.elements.some(containsNullable);
	return isMap(type) && containsNullable(type.value);
}

/** Throws if an expression gives other values for the same rows. */
export function assertDeterministic(actions: ActionsDag, suffix = ""): void {
	const node = actions.nodes.find(({ deterministic }) => !deterministic);
	if (!node) return;
	throw wrongArguments(`Expression must be deterministic but it contains non-deterministic part \`${node.name}\`${suffix}`);
}

function checkKey(key: KeyDescription, what: string, allowNullable: boolean): void {
	const { actions, names } = key;
	if (actions.nodes.some(({ kind }) => kind === "array_join")) {
		throw new DbError("ILLEGAL_COLUMN", `${what} key cannot contain array joins`);
	}
	assertDeterministic(actions, `: for ${what} key`);
	for (const name of names) {
		const { constant, type } = actions.get(name);
		if (constant) throw new DbError("ILLEGAL_COLUMN", `${what} key cannot contain constants`);
		if (allowNullable || !containsNullable(type)) continue;
		const message = `${what} key contains nullable columns, but merge tree setting \`allow_nullable_key\` is disabled`;
		throw new DbError("ILLEGAL_COLUMN", message);
	}
}

function checkPrimaryKey(sortingKey: KeyDescription, primaryKey: KeyDescription, { mode }: MergingRules): void {
	const all = sortingKey.names;
	const first = primaryKey.names;
	if (first.length > all.length) {
		throw wrongArguments(
			`Primary key must be a prefix of the sorting key, but its length: ${first.length} is greater than the sorting key length: ${all.length}`,
		);
	}
	const mayHaveVersion = mode === "versioned_collapsing" || mode === "replacing";
	if (mayHaveVersion && first.length !== all.length && first.length + 1 !== all.length) {
		throw new DbError(
			"SYNTAX_ERROR",
			"Primary key must equal the sorting key (MergeTree-direct) or be one column shorter (Stream auto-append) for ReplacingMergeTree / VersionedCollapsingMergeTree / versioned_kv / changelog_kv",
		);
	}
	for (const [i, name] of first.entries()) {
		if (name !== all[i]) {
			throw wrongArguments(
				`Primary key must be a prefix of the sorting key, but the column in the position ${i} is ${all[i]}, not ${name}`,
			);
		}
		if (first.indexOf(name) < i) throw wrongArguments("Primary key contains duplicate columns");
	}
}

/** A sorting key can only grow by columns that are new, so that old parts stay sorted. */
function checkAddedKeys(now: TableMetadata, before: TableMetadata): void {
	const old = before.sortingKey?.names ?? [];
	const key = now.sortingKey!;
	const added: string[] = [];
	let at = 0;
	for (const name of key.names) {
		if (at < old.length && name === old[at]) at++;
		else added.push(name);
	}
	if (added.length === 0) return;
	const { required } = key.actions.subgraph(added.map((name) => key.actions.get(name)));
	for (const { name } of required) {
		const column = now.columns.get(name);
		if (before.columns.physical.some((other) => other.name === name && column?.type.equals(other.type))) {
			throw wrongArguments(
				`Existing column ${backQuoteIfNeeded(name)} is used in the expression that was added to the sorting key. You can add expressions that use only the newly added columns`,
			);
		}
		if (column?.defaultKind) {
			throw wrongArguments(
				`Newly added column ${backQuoteIfNeeded(name)} has a default expression, so adding expressions that use it to the sorting key is forbidden`,
			);
		}
	}
}

function checkNames(list: readonly { readonly name: string }[], what: string): void {
	const names = new Set<string>();
	for (const { name } of list) {
		if (names.has(name)) throw new DbError("LOGICAL_ERROR", `${what} with name ${backQuote(name)} already exists`);
		names.add(name);
	}
}

/** Checks keys, indexes and projections. `before` is the definition that an `ALTER` changes. */
export function checkProperties(
	now: TableMetadata,
	before: TableMetadata | undefined,
	rules: MergingRules,
	options: DefinitionChecks,
): void {
	const { sortingKey, primaryKey, indexes = [], projections = [] } = now;
	if (!sortingKey) throw wrongArguments("ORDER BY cannot be empty");
	checkPrimaryKey(sortingKey, primaryKey ?? sortingKey, rules);
	if (before) checkAddedKeys(now, before);
	for (const index of indexes) validateSkipIndex(index, options.attach);
	checkNames(indexes, "Index");
	checkNames(projections, "Projection");
	checkKey(sortingKey, "Sorting", options.allowNullableKey);
}

const sampleTypes = new Set(["bool", "uint8", "uint16", "uint32", "uint64"]);

export function checkSampling(metadata: TableMetadata, settings: StorageSettings, attach: boolean): void {
	const { samplingKey, primaryKey } = metadata;
	if (!samplingKey) return;
	const { names, types } = samplingKey;
	if (names.length === 0) throw new DbError("INCORRECT_QUERY", "There are no columns in sampling expression");
	const anywhere = attach || settings.bool("compatibility_allow_sampling_expression_not_in_primary_key");
	if (!anywhere && !primaryKey?.names.includes(names[0]!)) {
		throw wrongArguments("Sampling expression must be present in the primary key");
	}
	if (attach || !settings.bool("check_sample_column_is_correct") || (types.length === 1 && sampleTypes.has(types[0]!.id))) return;
	throw new DbError(
		"ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER",
		`Invalid sampling column type in storage parameters: ${types[0]!.name}. Must be one unsigned integer type`,
	);
}

/** Two columns must not have files of the same name. */
export function checkFileNames(columns: ColumnsDescription, settings: StorageSettings): void {
	const longest = settings.bool("replace_long_file_name_to_hash") ? settings.number("max_file_name_length") : Number.POSITIVE_INFINITY;
	const sparse = settings.number("ratio_of_defaults_for_sparse_serialization") < 1;
	const files = new Map<string, { stream: string; name: string }>();
	for (const [name, members] of collectNested(columns.physical)) {
		const streams = new Set<string>();
		for (const { name: column, type } of members) {
			getSerialization(type).streams([], (path) => streams.add(streamFileName(column, path)));
			if (sparse && supportsSparse(type)) streams.add(streamFileName(column, [{ kind: "sparse_offsets" }]));
		}
		for (const stream of streams) {
			const file = stream.length > longest ? hashedName(stream) : stream;
			const other = files.get(file);
			if (!other) {
				files.set(file, { stream, name });
				continue;
			}
			const hint = Number.isFinite(longest)
				? ". It may be a collision between a filename for one column and a hash of filename for another column (see setting 'replace_long_file_name_to_hash')"
				: "";
			throw wrongArguments(
				`Columns '${name}' and '${other.name}' have streams (${stream} and ${other.stream}) with collision in file name ${file}${hint}`,
			);
		}
	}
}

/** Puts columns such as `n.a` and `n.b` together, which have a file with their sizes in common. The keys are names with types. */
function collectNested(columns: Header): Map<string, NameAndType[]> {
	const single = new Map<string, NameAndType[]>();
	const nested = new Map<string, NameAndType[]>();
	for (const column of columns) {
		const { name, type } = column;
		const outer = nestedName(name);
		if (!isArray(type) || outer === name) single.set(`${name} ${type.name}`, [column]);
		else nested.set(outer, [...(nested.get(outer) ?? []), column]);
	}
	for (const [name, members] of [...nested].sort(([a], [b]) => (a < b ? -1 : 1))) {
		const inner = members.map((member) => `${member.name.slice(name.length + 1)} ${(member.type as ArrayType).nested.name}`);
		single.set(`${name} nested(${inner.join(", ")})`, members);
	}
	return single;
}

/** `before` has the keys that columns with a `TTL` must not be in. */
export function checkTtl({ columnTtl, ttl }: TableMetadata, { partitionKey, sortingKey }: TableMetadata, policy: StoragePolicy): void {
	const forbidden = new Set([...rangeColumns(partitionKey), ...(sortingKey?.actions.requiredNames ?? [])]);
	for (const name of columnTtl?.keys() ?? []) {
		if (forbidden.has(name)) throw new DbError("ILLEGAL_COLUMN", `Trying to set TTL for key column ${name}`);
	}
	for (const { destination } of ttl?.moves ?? []) {
		if (!destination || destination.ifExists) continue;
		if (destination.type === "disk" ? policy.disk(destination.name) : policy.volume(destination.name)) continue;
		throw new DbError("BAD_TTL_EXPRESSION", `No such ${destination.type} ${backQuote(destination.name)} for given storage policy`);
	}
}

export interface DefinitionChecks {
	readonly attach: boolean;
	readonly allowNullableKey: boolean;
}

interface TableChecks {
	readonly attach: boolean;
	/** The disks that `TTL` may name. */
	readonly policy: StoragePolicy;
}

/** All checks of a new table. */
export function checkDefinition(
	metadata: TableMetadata,
	settings: StorageSettings,
	rules: MergingRules,
	{ attach, policy }: TableChecks,
): void {
	const allowNullableKey = attach || settings.bool("allow_nullable_key");
	const { partitionKey } = metadata;
	if (partitionKey && partitionKey.names.length > 0) checkKey(partitionKey, "Partition", allowNullableKey);
	checkProperties(metadata, undefined, rules, { attach, allowNullableKey });
	checkMergingRules(rules, metadata.columns);
	checkSampling(metadata, settings, attach);
	if (!attach) checkFileNames(metadata.columns, settings);
	checkTtl(metadata, metadata, policy);
}
