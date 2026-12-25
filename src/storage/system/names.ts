import { aggregateCombinators, aggregateFunctionNames, findAggregateFamily } from "../../aggregates/index.ts";
import { encodeUtf8 } from "../../common/bstr.ts";
import { nodeModule } from "../../common/node.ts";
import { timeZoneNames } from "../../common/time-zone.ts";
import { EDITION, REVISION, VERSION } from "../../common/version.ts";
import { allFormats, type Format } from "../../formats/registry.ts";
import { findFunction, functionNames } from "../../functions/function.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { UserFunction } from "../../udf/definition.ts";
import { type TableEngine, tableEngines } from "../engines/registry.ts";
import { getTableFunction, tableFunctionNames } from "../table-functions/registry.ts";
import { functionDocs } from "./function-docs.ts";
import { buildOptions, licenses, typeFamilies } from "./lists.ts";
import { defineTable } from "./system-table.ts";

/** Tables that list what queries can name: functions, formats, engines, types and so on, and what the engine is made of. */

interface FunctionItem {
	readonly name: string;
	readonly isAggregate: boolean;
	readonly anyCase: boolean;
	readonly aliasOf: string;
	readonly origin?: string;
	readonly query?: string;
}

const special: readonly FunctionItem[] = [
	// An alias that is a function of its own here, because it keeps its name in the names of columns.
	{ name: "flatten", isAggregate: false, anyCase: false, aliasOf: "array_flatten" },
	// These are parts of queries.
	{ name: "array_join", isAggregate: false, anyCase: true, aliasOf: "" },
	{ name: "emit_version", isAggregate: false, anyCase: true, aliasOf: "" },
];

/** Names that start with two underscores are for the engine only. */
const isPublic = (name: string): boolean => !name.startsWith("__");

const origins: Readonly<Record<UserFunction["language"], string>> = {
	sql: "SQLUserDefined",
	executable: "ExecutableUserDefined",
	remote: "RemoteUserDefined",
	javascript: "JavaScriptUserDefined",
	python: "PythonUserDefined",
};

function functions({ engine }: QueryContext): FunctionItem[] {
	const list: FunctionItem[] = [...special];
	for (const definition of engine.userFunctions.all) {
		const { name, language } = definition;
		const query = language === "sql" ? definition.query : "";
		list.push({ name, isAggregate: false, anyCase: false, aliasOf: "", origin: origins[language], query });
	}
	for (const name of functionNames()) {
		if (special.some((item) => item.name === name)) continue;
		const { name: main, anyCase = false, exactNames } = findFunction(name)!;
		list.push({ name, isAggregate: false, anyCase: anyCase && !exactNames?.includes(name), aliasOf: main === name ? "" : main });
	}
	for (const name of aggregateFunctionNames()) {
		const { name: main, anyCase = false } = findAggregateFamily(name)!;
		list.push({ name, isAggregate: true, anyCase, aliasOf: main === name ? "" : main });
	}
	return list.sort((a, b) => (a.name < b.name ? -1 : 1));
}

const docsOf = ({ name }: FunctionItem, what: keyof (typeof functionDocs)[string]): string => encodeUtf8(functionDocs[name]?.[what] ?? "");

/** Descriptions of table functions have the line breaks and the spaces of the C++ source. */
const inSource = (...lines: readonly string[]): string => ["", ...lines, ""].join(`\n${" ".repeat(16)}`);

const zerosDescription = (other: string, threads: string, manner: string): string =>
	inSource(
		"Generates a stream of zeros (a table with one column 'zero' of type 'UInt8') of specified size.",
		"This table function is used in performance tests, where you want to spend as little time as possible to data generation while testing some other parts of queries.",
		`In contrast to the \`${other}\`, this table function is using ${threads}.`,
		"Example:",
		"[example:1]",
		`This query will test the speed of \`randomPrintableASCII\` function using ${manner}.`,
		"See also the `system.zeros` table.",
	);

const tableFunctionDescriptions: Readonly<Record<string, string>> = {
	viewExplain: inSource(
		"Returns result of EXPLAIN query.",
		"The function should not be called directly but can be invoked via `SELECT * FROM (EXPLAIN <query>)`.",
		"You can use this query to process the result of EXPLAIN further using SQL (e.g., in tests).",
		"Example:",
		"[example:1]",
	),
	// Each of these two has the text of the other.
	zeros: zerosDescription("zeros", "multiple threads for data generation, according to the `max_threads` setting", "multiple threads"),
	zeros_mt: zerosDescription("zeros_mt", "single thread for data generation", "single thread").trimEnd(),
};

/** What Node.js tells about itself; nothing in a browser. */
function factsOfNode(): Record<string, string> {
	const os = nodeModule("node:os");
	const { process } = globalThis as { process?: { versions?: Partial<Record<string, string>> } };
	const { v8 = "", openssl = "" } = process?.versions ?? {};
	return os ? { SYSTEM: os.type(), SYSTEM_PROCESSOR: os.machine(), CXX_COMPILER_VERSION: v8, USE_SSL: "1", OPENSSL_VERSION: openssl } : {};
}

const options: Readonly<Record<string, string>> = {
	VERSION_FULL: `proton ${VERSION}`,
	VERSION_DESCRIBE: `v${VERSION}`,
	VERSION_INTEGER: String(VERSION.split(".").reduce((number, part) => number * 1000 + Number(part), 0)),
	VERSION_REVISION: String(REVISION),
	EDITION,
	TZDATA_VERSION: "2025a",
	BUILD_TYPE: "release",
	// What makes machine code out of this engine is the one that runs it.
	CXX_COMPILER: "V8",
	...factsOfNode(),
};

export const nameTables = [
	defineTable<FunctionItem>({
		name: "functions",
		columns: {
			name: ["string", (item) => item.name],
			is_aggregate: ["uint8", (item) => item.isAggregate],
			case_insensitive: ["uint8", (item) => item.anyCase],
			alias_to: ["string", (item) => item.aliasOf],
			create_query: ["string", ({ query = "" }) => query],
			origin: [
				"enum8('System' = 0, 'SQLUserDefined' = 1, 'ExecutableUserDefined' = 2, 'RemoteUserDefined' = 3, 'JavaScriptUserDefined' = 4, 'PythonUserDefined' = 5)",
				({ origin = "System" }) => origin,
			],
			description: ["string", (item) => docsOf(item, "description")],
			syntax: ["string", (item) => docsOf(item, "syntax")],
			arguments: ["string", (item) => docsOf(item, "args")],
			returned_value: ["string", (item) => docsOf(item, "returned")],
			examples: ["string", (item) => docsOf(item, "examples")],
			categories: ["string", (item) => docsOf(item, "categories")],
		},
		items: functions,
	}),
	defineTable<Format>({
		name: "formats",
		columns: {
			name: ["string", (format) => format.name],
			is_input: ["uint8", (format) => format.createInput !== undefined],
			is_output: ["uint8", (format) => format.createOutput !== undefined],
		},
		items: allFormats,
	}),
	defineTable<TableEngine>({
		name: "table_engines",
		columns: {
			name: ["string", ({ name }) => name],
			supports_settings: ["uint8", ({ features }) => features.settings],
			supports_skipping_indices: ["uint8", ({ features }) => features.skippingIndices],
			supports_projections: ["uint8", ({ features }) => features.projections],
			supports_sort_order: ["uint8", ({ features }) => features.sortOrder],
			supports_ttl: ["uint8", ({ features }) => features.ttl],
			supports_replication: ["uint8", ({ features }) => features.replication],
			supports_deduplication: ["uint8", ({ features }) => features.deduplication],
			supports_parallel_insert: ["uint8", ({ features }) => features.parallelInsert],
		},
		items: tableEngines,
	}),
	defineTable<string>({
		name: "table_functions",
		columns: {
			name: ["string", (name) => name],
			description: ["string", (name) => getTableFunction(name).description ?? tableFunctionDescriptions[name] ?? ""],
			allow_readonly: ["uint8", (name) => getTableFunction(name).allowReadonly],
		},
		items: () => tableFunctionNames().filter(isPublic).sort(),
	}),
	defineTable<ReturnType<typeof aggregateCombinators>[number]>({
		name: "aggregate_function_combinators",
		columns: {
			name: ["string", ({ name }) => name],
			is_internal: ["uint8", ({ isInternal }) => isInternal],
		},
		items: aggregateCombinators,
	}),
	defineTable<(typeof typeFamilies)[number]>({
		name: "data_type_families",
		engine: "SystemTableDataTypeFamilies",
		columns: {
			name: ["string", ([name]) => name],
			case_insensitive: ["uint8", ([, anyCase]) => anyCase],
			alias_to: ["string", ([, , aliasOf]) => aliasOf],
		},
		items: () => typeFamilies,
	}),
	defineTable<string>({
		name: "time_zones",
		columns: {
			time_zone: ["string", (name) => name],
		},
		items: () => timeZoneNames(),
	}),
	defineTable<string>({
		name: "build_options",
		columns: {
			name: ["string", (name) => name],
			value: ["string", (name) => options[name] ?? ""],
		},
		items: () => buildOptions,
	}),
	defineTable<(typeof licenses)[number]>({
		name: "licenses",
		columns: {
			library_name: ["string", ([library]) => library],
			license_type: ["string", ([, type]) => type],
			license_path: ["string", ([, , path]) => path],
			license_text: ["string"],
		},
		items: () => licenses,
	}),
	defineTable<string>({
		name: "contributors",
		columns: {
			name: ["string", (name) => name],
		},
		items: () => ["Lisen"],
	}),
	// Proton is built without the library that has the collations.
	defineTable<never>({
		name: "collations",
		engine: "SystemTableCollations",
		columns: {
			name: ["string"],
			language: ["nullable(string)"],
		},
		items: () => [],
	}),
];
