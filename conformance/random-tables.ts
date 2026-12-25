/** Random statements that make tables, fill them and change them. */
import { AS_USER, isCounting, ObjectMaker, type ObjectOptions } from "./random-objects.ts";
import type { Random } from "./random-queries.ts";

export interface TableColumn {
	readonly name: string;
	readonly type: string;
	/** `DEFAULT`, `MATERIALIZED`, `ALIAS` or nothing. */
	readonly kind: string;
}

/** A table as the server describes it. */
export interface Table {
	readonly name: string;
	readonly engine: string;
	readonly partitionKey: string;
	readonly sortingKey: string;
	/** What stands behind `ENGINE = `. */
	readonly engineArguments: string;
	/** `mode` of a stream; empty if the definition has none. */
	readonly mode: string;
	readonly primaryKey: string;
	/** A materialized view writes into it. */
	readonly isFilled: boolean;
	readonly columns: readonly TableColumn[];
	readonly indexes: readonly string[];
}

/** Stands in statements for the name of the database, for objects that are in none. */
export const DATABASE = "{db}";

/** Types with the value for the row `n`. */
const values: Readonly<Record<string, (n: string) => string>> = {
	int8: (n) => `${n} % 100 - 50`,
	int32: (n) => `${n} * 7 % 1000 - 300`,
	int64: (n) => `${n} * 1000000007`,
	uint8: (n) => `${n} % 5`,
	uint16: (n) => `${n} * 13 % 60000`,
	uint64: (n) => `${n}`,
	int128: (n) => `${n} - 5`,
	uint256: (n) => `${n} * 3`,
	float32: (n) => `${n} / 4`,
	float64: (n) => `${n} / 8 - 1`,
	string: (n) => `concat('s', to_string(${n} % 7))`,
	"fixed_string(3)": (n) => `to_string(${n} % 100)`,
	bool: (n) => `${n} % 2 = 0`,
	date: (n) => `to_date('2023-11-14') + ${n} % 40`,
	date32: (n) => `to_date32('2023-11-14') + ${n} % 40`,
	"datetime('UTC')": (n) => `to_datetime(1700000000 + ${n} * 3600, 'UTC')`,
	"datetime64(3, 'UTC')": (n) => `to_datetime64(1700000000 + ${n} * 1.5, 3, 'UTC')`,
	"decimal(10, 2)": (n) => `to_decimal64(${n} % 100, 2)`,
	"decimal(30, 5)": (n) => `to_decimal128(${n}, 5)`,
	uuid: (n) => `concat('00000000-0000-0000-0000-00000000000', to_string(${n} % 10))`,
	ipv4: (n) => `concat('10.0.0.', to_string(${n} % 200))`,
	ipv6: (n) => `concat('::', to_string(${n} % 10))`,
	// Where Proton puts in defaults itself it takes 0 for them, and here it is the first value; so these have to be the same.
	"enum8('a' = 0, 'b' = 2)": (n) => `if(${n} % 2 = 0, 'a', 'b')`,
	"enum16('z' = 0, 'x' = 300)": (n) => `if(${n} % 2 = 0, 'x', 'z')`,
	"nullable(int32)": (n) => `if(${n} % 3 = 0, null, ${n})`,
	"nullable(string)": (n) => `if(${n} % 3 = 1, null, to_string(${n}))`,
	"low_cardinality(string)": (n) => `concat('w', to_string(${n} % 3))`,
	"low_cardinality(nullable(string))": (n) => `if(${n} % 3 = 1, null, to_string(${n} % 4))`,
	"array(int32)": (n) => `range(${n} % 4)`,
	"array(nullable(string))": (n) => `[to_string(${n} % 3), null]`,
	"array(tuple(x int8, y string))": (n) => `[(${n} % 5, 'q')]`,
	"map(string, int32)": (n) => `map_cast('a', ${n} % 9, 'b', 1)`,
	"map(low_cardinality(string), array(uint8))": (n) => `map_cast('k', [${n} % 9])`,
	"tuple(int32, string)": (n) => `(${n} % 9, 'z')`,
	"tuple(a int32, b nullable(string))": (n) => `(${n} % 9, 'z')`,
};
const allTypes = Object.keys(values);
/** Types whose columns a sorting key can have without a setting. */
const keyTypes = allTypes.filter((type) => !/nullable|map|tuple\(x|array/.test(type));

/** Proton writes the condition of a row policy without quotes around other letters, and then cannot read it. */
export const isPlainName = ({ name }: TableColumn): boolean => /^[ -~]*$/.test(name);
const isNumber = (type: string): boolean => /^(u?int|float|decimal)/.test(type);
const isText = (type: string): boolean => /^(string|fixed_string|low_cardinality\(string)/.test(type);
const isTime = (type: string): boolean => /^date/.test(type);

const codecs = [
	"ZSTD(3)",
	"ZSTD",
	"LZ4",
	"LZ4HC(5)",
	"NONE",
	"Delta",
	"Delta(4), LZ4",
	"DoubleDelta",
	"DoubleDelta, ZSTD(1)",
	"Gorilla",
	"T64",
	"T64, LZ4",
	"FPC",
	"GCD, LZ4",
	"Default",
	"Delta, Default",
	"LZ4, LZ4",
];

const quoted = (name: string): string => (/^[A-Za-z_]\w*$/.test(name) ? name : `\`${name}\``);

export class StatementMaker {
	readonly #random: Random;
	/** The tables that there are now. */
	tables: readonly Table[] = [];
	/** Tables that were detached. */
	readonly #detached = new Set<string>();
	readonly #functions = new Set<string>();
	readonly #options: ObjectOptions;
	readonly #objects: ObjectMaker;
	/** What comes next. */
	#queue: string[] = [];
	#names = 0;

	constructor(random: Random, options: ObjectOptions = { isKilled: false }) {
		this.#random = random;
		this.#options = options;
		const tools = {
			name: (prefix: string) => this.#name(prefix),
			number: (columns: readonly TableColumn[]) => this.#number(columns),
			condition: (columns: readonly TableColumn[]) => this.#condition(columns),
			insertInto: (table: Table) => this.#insert(table),
		};
		this.#objects = new ObjectMaker(random, tools, options);
	}

	#name(prefix: string): string {
		return `${prefix}${++this.#names}`;
	}

	/** One of the tables; now and then one that is not there. */
	#table(isWanted: (table: Table) => boolean = () => true): Table {
		const random = this.#random;
		const tables = this.tables.filter(({ name }) => !isCounting(name));
		const wanted = tables.filter(isWanted);
		const nothing: Table = {
			name: "t0",
			engine: "MergeTree",
			partitionKey: "",
			sortingKey: "",
			engineArguments: "",
			mode: "",
			primaryKey: "",
			isFilled: false,
			columns: [],
			indexes: [],
		};
		if (random.once(60)) return nothing;
		if (wanted.length > 0 && !random.once(12)) return random.pick(wanted);
		return tables.length > 0 ? random.pick(tables) : nothing;
	}

	#column({ columns }: Table, isWanted: (column: TableColumn) => boolean = () => true): TableColumn {
		const random = this.#random;
		const wanted = columns.filter((column) => isWanted(column) && column.name !== "_tp_time" && column.name !== "_tp_sn");
		if (wanted.length === 0 || random.once(30)) return random.pick([...columns, { name: "nothing", type: "int32", kind: "" }]);
		return random.pick(wanted);
	}

	#type(): string {
		return this.#random.pick(allTypes);
	}

	/** An expression over some columns that gives a number. */
	#number(columns: readonly TableColumn[]): string {
		const random = this.#random;
		if (columns.length === 0) return String(random.below(10));
		const { name, type } = random.pick(columns);
		const column = quoted(name);
		if (/^(u?int(8|16|32|64)$)/.test(type)) return random.pick([column, `${column} % 3`, `${column} + 1`, `abs(${column})`]);
		if (isNumber(type)) return random.pick([`to_int64(${column})`, `(${column} > 1)::int8`]);
		if (isText(type)) return random.pick([`length(${column})`, `city_hash64(${column}) % 10`]);
		if (isTime(type)) return random.pick([`to_YYYYMM(${column})`, `to_day_of_month(${column})`]);
		if (/^(array|map)/.test(type)) return `length(${column})`;
		if (/nullable/.test(type)) return `is_null(${column})`;
		return `length(to_string(${column}))`;
	}

	#condition(columns: readonly TableColumn[]): string {
		const random = this.#random;
		const number = this.#number(columns);
		const simple = random.pick([`${number} > ${random.below(6)}`, `${number} % 2 = 0`, `${number} IN (1, 3, 5)`, `${number} != 2`]);
		return random.once(5) ? `${simple} ${random.pick(["AND", "OR"])} ${this.#condition(columns)}` : simple;
	}

	/** What stands for the value of a column that an INSERT leaves out. */
	#default(type: string, columns: readonly TableColumn[]): string {
		const random = this.#random;
		const plain = columns.filter(({ kind }) => kind !== "ALIAS");
		if (plain.length === 0 || random.once(2)) return `(${values[type]?.(String(random.below(20))) ?? "0"})::${type}`;
		if (isNumber(type)) return this.#number(plain);
		if (isText(type)) return `to_string(${this.#number(plain)})`;
		return values[type]?.(`(${this.#number(plain)})`) ?? "NULL";
	}

	/** The definition of a column behind its name. */
	#definition(type: string, columns: readonly TableColumn[]): { text: string; kind: string } {
		const random = this.#random;
		// Proton makes a column for each part of these, and cannot load the table again if there is an expression for the whole.
		const isNested = type.startsWith("array(tuple(");
		let text = random.once(25) && !isNested ? "" : type;
		let kind = "";
		if ((random.once(4) && !isNested) || text === "") {
			kind = random.pick(["DEFAULT", "DEFAULT", "MATERIALIZED", "ALIAS"]);
			text += ` ${kind} ${this.#default(type, columns)}`;
		}
		if (random.once(10)) text += ` COMMENT '${random.pick(["a text", "it\\'s", "é"])}'`;
		if (random.once(6)) text += ` CODEC(${random.pick(codecs)})`;
		if (random.once(20)) text += ` TTL ${this.#ttl(columns)}`;
		return { text, kind };
	}

	/** Rows end long ago or in a time far away. */
	#ttl(columns: readonly TableColumn[]): string {
		const random = this.#random;
		const times = columns.filter(({ type }) => isTime(type));
		const time = times.length > 0 && !random.once(10) ? quoted(random.pick(times).name) : "to_date('2020-01-01')";
		return `${time} + INTERVAL ${random.pick(["50 YEAR", "80 YEAR", "1 DAY", "20000 DAY"])}`;
	}

	/** What happens to rows at the end of their time; mostly they go away. */
	#ttlAction(sorting: readonly string[], columns: readonly TableColumn[]): string {
		const random = this.#random;
		if (random.once(4)) return ` DELETE WHERE ${this.#condition(columns)}`;
		if (random.once(6)) return " RECOMPRESS CODEC(ZSTD(5))";
		if (!random.once(6)) return "";
		const other = random.pick(columns);
		return ` GROUP BY ${sorting[0]}${sorting.includes(quoted(other.name)) ? "" : ` SET ${quoted(other.name)} = max(${quoted(other.name)})`}`;
	}

	#index(columns: readonly TableColumn[]): string {
		const random = this.#random;
		const kind = random.pick([
			"minmax",
			"set(10)",
			"set(0)",
			"bloom_filter",
			"bloom_filter(0.05)",
			"ngrambf_v1(3, 256, 2, 0)",
			"tokenbf_v1(256, 2, 0)",
		]);
		const texts = columns.filter(({ type }) => isText(type));
		const isOfText = kind.includes("bf_") && texts.length > 0 && !random.once(8);
		const expression = isOfText
			? quoted(random.pick(texts).name)
			: random.once(2)
				? this.#number(columns)
				: quoted(random.pick(columns).name);
		return `${expression} TYPE ${kind}${random.once(2) ? ` GRANULARITY ${1 + random.below(4)}` : ""}`;
	}

	#projection(columns: readonly TableColumn[]): string {
		const random = this.#random;
		const column = quoted(random.pick(columns).name);
		return random.once(2) ? `(SELECT ${column}, count() GROUP BY ${column})` : `(SELECT * ORDER BY ${column})`;
	}

	/** Columns, indexes, constraints and projections in brackets. */
	#body(): { text: string; columns: TableColumn[] } {
		const random = this.#random;
		const columns: TableColumn[] = [];
		const parts: string[] = [];
		const count = 1 + random.below(6);
		for (let i = 0; i < count; i++) {
			const name = random.once(25) ? random.pick(["a b", "Order", "select", "é"]) : this.#name("c");
			const type = i === 0 ? random.pick(keyTypes) : this.#type();
			const { text, kind } = i === 0 ? { text: type, kind: "" } : this.#definition(type, columns);
			parts.push(`${quoted(name)} ${text}`);
			columns.push({ name, type, kind });
		}
		const stored = columns.filter(({ kind }) => kind !== "ALIAS");
		if (random.once(5)) parts.push(`INDEX ${this.#name("i")} ${this.#index(stored)}`);
		if (random.once(8)) parts.push(`CONSTRAINT ${this.#name("k")} CHECK ${this.#condition(stored)}`);
		if (random.once(12)) parts.push(`PROJECTION ${this.#name("p")} ${this.#projection(stored)}`);
		return { text: `(${parts.join(", ")})`, columns };
	}

	#engine(columns: readonly TableColumn[]): string {
		const random = this.#random;
		const settings: string[] = [];
		const keys = columns.filter(({ type, kind }) => kind !== "ALIAS" && keyTypes.includes(type));
		const key = (): string => (keys.length === 0 || random.once(5) ? this.#number(columns) : quoted(random.pick(keys).name));
		const list = (most: number): string[] => [...new Set(Array.from({ length: 1 + random.below(most) }, key))];
		const isStream = random.once(3);
		let text = "";
		if (isStream) {
			const mode = random.pick(["", "", "append", "changelog_kv", "versioned_kv", "changelog"]);
			if (mode) settings.push(`mode = '${mode}'`);
			if (mode.endsWith("_kv")) text += ` PRIMARY KEY ${quoted(keys[0]?.name ?? "nothing")}`;
			else if (mode && keys[0] && random.once(3)) text += ` ORDER BY ${quoted(keys[0].name)}`;
			if (random.once(5)) settings.push(`shards = ${1 + random.below(3)}`);
			if (keys[0] && random.once(8)) settings.push(`sharding_expr = 'city_hash64(${quoted(keys[0].name)})'`);
			if (random.once(8)) text += ` TTL ${this.#ttl([...columns, { name: "_tp_time", type: "datetime64(3, 'UTC')", kind: "" }])}`;
		} else {
			const number = columns.find(({ type }) => /^u?int(8|16|32|64)$/.test(type));
			const name = random.pick([
				"MergeTree",
				"MergeTree",
				"MergeTree",
				number ? `ReplacingMergeTree(${number.name})` : "ReplacingMergeTree",
				"CollapsingMergeTree(sign)",
				`VersionedCollapsingMergeTree(sign, ${number?.name ?? "sign"})`,
				"Memory",
				"Null",
				"Set",
				// With `any` the row that stays after a restart is the one of the file that the folder lists first.
				`Join(all, left, ${quoted(columns[0]!.name)})`,
				...(this.tables.length > 0
					? [`Buffer(${DATABASE}, ${random.pick(this.tables).name}, 1, 1000, 1000, 10000, 10000, 10000000, 10000000)`]
					: []),
			]);
			text += ` ENGINE = ${name}`;
			if (!name.includes("MergeTree")) return text;
			const sorting = list(3);
			if (random.once(3)) text += ` PARTITION BY ${random.once(3) ? `(${list(2).join(", ")})` : this.#number(columns)}`;
			if (random.once(6)) text += ` PRIMARY KEY ${sorting[0]}`;
			text += random.once(12) ? " ORDER BY tuple_cast()" : ` ORDER BY ${sorting.length === 1 ? sorting[0] : `(${sorting.join(", ")})`}`;
			if (random.once(20)) text += ` SAMPLE BY ${sorting[0]}`;
			if (random.once(6)) text += ` TTL ${this.#ttl(columns)}${this.#ttlAction(sorting, columns)}`;
		}
		if (random.once(5)) settings.push(`index_granularity = ${random.pick([1, 3, 100])}`);
		if (random.once(10)) settings.push("min_bytes_for_wide_part = 0");
		if (random.once(12)) settings.push("allow_nullable_key = 1");
		if (settings.length > 0) text += ` SETTINGS ${settings.join(", ")}`;
		if (random.once(10)) text += ` COMMENT 'a table'`;
		return text;
	}

	#create(): string {
		const random = this.#random;
		const [first] = this.tables;
		const isNew = !first || !random.once(8);
		const name = isNew ? this.#name("t") : random.pick(this.tables).name;
		const start = isNew ? "CREATE STREAM" : random.pick(["CREATE STREAM", "CREATE STREAM IF NOT EXISTS"]);
		if (first && random.once(8)) {
			const { name: other, columns } = this.#table();
			if (random.once(2)) return `${start} ${name} AS ${other}`;
			const list = columns.filter(({ kind }) => kind !== "ALIAS").map((column) => quoted(column.name));
			return `${start} ${name} ENGINE = MergeTree ORDER BY tuple_cast() AS SELECT ${list.join(", ") || "*"} FROM table(${other})`;
		}
		const { text, columns } = this.#body();
		const engine = this.#engine(columns);
		return `${start} ${name} ${engine.includes("(sign") ? text.replace("(", "(sign int8 DEFAULT 1, ") : text}${engine}`;
	}

	#insert({ name, columns } = this.#table(({ engine }) => !/View|Dictionary/.test(engine))): string {
		const random = this.#random;
		// Proton cannot compute a default for a row if it needs a column that the INSERT does not name.
		const withDefaults = random.once(2);
		const given = columns.filter(({ kind, name }) => (kind === "" || (kind === "DEFAULT" && withDefaults)) && !name.startsWith("_tp_"));
		const chosen = random.once(4) ? given.filter(({ kind }) => kind === "" && !random.once(3)) : given;
		if (chosen.length === 0) return `INSERT INTO ${name} VALUES (1)`;
		const names = chosen.map((column) => quoted(column.name)).join(", ");
		const from = random.below(100);
		// The rows of Collapsing engines have 1 or -1 in this column.
		const cell = ({ name, type }: TableColumn, n: string): string =>
			name === "sign" ? `(1 - ${n} % 2 * 2)::int8` : `(${values[type]?.(n) ?? n})::${type}`;
		if (random.once(5)) {
			const row = (n: number): string => `(${chosen.map((column) => cell(column, String(n))).join(", ")})`;
			return `INSERT INTO ${name} (${names}) VALUES ${Array.from({ length: 1 + random.below(3) }, (_, i) => row(from + i)).join(", ")}`;
		}
		const other = random.once(5) ? this.#table(({ engine }) => /MergeTree|Memory|Stream/.test(engine)) : undefined;
		// Proton cannot read these while it writes to them.
		if (other && other.engine !== "Join") {
			const list = chosen.map((wanted) => {
				// Both servers have given their own times to the rows.
				const fits = ({ name, type }: TableColumn): boolean =>
					type === wanted.type && !name.startsWith("_tp_") && (name === "sign") === (wanted.name === "sign");
				const same = other.columns.filter(fits);
				return same.length > 0 ? quoted(random.pick(same).name) : cell(wanted, String(random.below(100)));
			});
			return `INSERT INTO ${name} (${names}) SELECT ${list.join(", ")} FROM ${other.engine === "Stream" ? `table(${other.name})` : other.name}`;
		}
		const list = chosen.map((column) => cell(column, "number"));
		return `INSERT INTO ${name} (${names}) SELECT ${list.join(", ")} FROM numbers(${from}, ${1 + random.below(20)})`;
	}

	/** One command of an ALTER. */
	#command(table: Table): string {
		const random = this.#random;
		const { columns, indexes } = table;
		const any = (): string => quoted(this.#column(table).name);
		const stored = columns.filter(({ kind }) => kind !== "ALIAS");
		const some = stored.length > 0 ? stored : [{ name: "nothing", type: "int32", kind: "" }];
		const place = (): string => (random.once(4) ? (random.once(3) ? " FIRST" : ` AFTER ${any()}`) : "");
		const partition = (): string => {
			const key = table.partitionKey;
			if (!key) return random.pick(["tuple_cast()", "ID 'all'"]);
			return random.pick([String(random.below(4)), `ID '${random.below(4)}'`, String(random.below(2)), "ALL"]);
		};
		// Proton takes the partition of a stream for an empty one, and replaces the rows with nothing.
		const withParts = (): string =>
			random.pick(["t0", ...this.tables.filter(({ engine }) => engine.endsWith("MergeTree")).map(({ name }) => name)]);
		// Proton refuses to rename a column of the key, but uses the new name in the defaults of other columns from then on.
		const toRename = (): string => {
			const hasDefaults = columns.some(({ kind }) => kind);
			const keys = `sign ${table.sortingKey} ${table.partitionKey} ${table.engineArguments}`;
			const names = columns.map(({ name }) => name).filter((name) => !hasDefaults || !keys.includes(name));
			return names.length > 0 ? quoted(random.pick(names)) : "nothing";
		};
		const commands: readonly (() => string)[] = [
			() => `ADD COLUMN ${random.once(6) ? "IF NOT EXISTS " : ""}${this.#name("c")} ${this.#definition(this.#type(), some).text}${place()}`,
			() => `ADD COLUMN ${random.once(8) ? any() : this.#name("c")} ${this.#definition(this.#type(), some).text}${place()}`,
			() => `DROP COLUMN ${random.once(6) ? "IF EXISTS " : ""}${any()}`,
			() => `RENAME COLUMN ${toRename()} TO ${random.once(10) ? any() : this.#name("c")}`,
			() => `MODIFY COLUMN ${any()} ${this.#type()}${place()}`,
			() => {
				const { name, type } = this.#column(table);
				const other = /^u?int|^float/.test(type)
					? random.pick(["int64", "string", "float64", "nullable(int64)"])
					: random.pick(["string", `nullable(${type})`]);
				return `MODIFY COLUMN ${quoted(name)} ${other}`;
			},
			() => {
				const { name, type } = this.#column(table);
				return `MODIFY COLUMN ${quoted(name)} ${
					this.#definition(
						type,
						some.filter((column) => column.name !== name),
					).text
				}${place()}`;
			},
			() => {
				const { name, type } = this.#column(table);
				const others = some.filter((column) => column.name !== name);
				return `MODIFY COLUMN ${quoted(name)} ${random.pick(["DEFAULT", "MATERIALIZED", "ALIAS"])} ${this.#default(type, others)}`;
			},
			() => `MODIFY COLUMN ${any()} REMOVE ${random.pick(["DEFAULT", "MATERIALIZED", "ALIAS", "COMMENT", "CODEC", "TTL"])}`,
			() => `MODIFY COLUMN ${any()} CODEC(${random.pick(codecs)})`,
			() => `MODIFY COLUMN ${any()} COMMENT 'new'`,
			() => `COMMENT COLUMN ${any()} '${random.pick(["", "some text"])}'`,
			() => `CLEAR COLUMN ${any()}${random.once(3) ? ` IN PARTITION ${partition()}` : ""}`,
			() => `ADD INDEX ${this.#name("i")} ${this.#index(some)}`,
			() => `${random.pick(["DROP", "CLEAR", "MATERIALIZE"])} INDEX ${indexes.length > 0 ? random.pick(indexes) : "i0"}`,
			() => `ADD CONSTRAINT ${this.#name("k")} CHECK ${this.#condition(some)}`,
			() => `DROP CONSTRAINT k${1 + random.below(this.#names + 1)}`,
			() => `ADD PROJECTION ${this.#name("p")} ${this.#projection(some)}`,
			() => `${random.pick(["DROP", "MATERIALIZE", "CLEAR"])} PROJECTION p${1 + random.below(this.#names + 1)}`,
			() => `MODIFY TTL ${this.#ttl(some)}`,
			() => "REMOVE TTL",
			() => "MATERIALIZE TTL",
			() => `MODIFY ORDER BY (${table.sortingKey || "tuple_cast()"}, ${any()})`,
			...(table.sortingKey ? [() => `MODIFY ORDER BY ${any()}`] : []),
			() =>
				`MODIFY SETTING ${random.pick(["index_granularity = 5", "merge_with_ttl_timeout = 100", "min_rows_for_wide_part = 7", "no_such_setting = 1"])}`,
			() => `RESET SETTING ${random.pick(["merge_with_ttl_timeout", "min_rows_for_wide_part", "index_granularity"])}`,
			() => "MODIFY COMMENT 'another'",
			() => {
				const { name, type } = this.#column(table);
				return `UPDATE ${quoted(name)} = ${this.#default(type, some)} WHERE ${this.#condition(some)}`;
			},
			() => `UPDATE ${any()} = ${any()} WHERE 1`,
			() => `DELETE WHERE ${this.#condition(some)}`,
			() => `${random.pick(["DROP", "DETACH", "DROP", "ATTACH", "DROP DETACHED"])} PARTITION ${partition()}`,
			() => `REPLACE PARTITION ${partition()} FROM ${withParts()}`,
			() => `ATTACH PARTITION ${partition()} FROM ${withParts()}`,
			() => `MOVE PARTITION ${partition()} TO STREAM ${this.#table().name}`,
		];
		return random.pick(commands)();
	}

	#alter(): string {
		const table = this.#table(({ engine }) => /MergeTree|Stream/.test(engine));
		const count = this.#random.once(6) ? 2 + this.#random.below(2) : 1;
		return `ALTER STREAM ${table.name} ${Array.from({ length: count }, () => this.#command(table)).join(", ")}`;
	}

	#view(): string {
		const random = this.#random;
		const table = this.#table();
		const chosen = table.columns.filter(({ name }) => name !== "_tp_time" && name !== "_tp_sn" && !random.once(3));
		const list = chosen.map(({ name }) => quoted(name)).join(", ") || "1 AS one";
		const isMaterialized = random.once(2);
		const kind = isMaterialized ? "MATERIALIZED VIEW" : random.pick(["VIEW", "VIEW", "OR REPLACE VIEW"]);
		const from = isMaterialized || random.once(4) ? table.name : `table(${table.name})`;
		// What a materialized view with groups has depends on the time.
		const grouped = !isMaterialized && random.once(4) ? `${this.#number(table.columns)} AS g, count() AS n` : "";
		const where = random.once(3) ? ` WHERE ${this.#condition(table.columns)}` : "";
		return `CREATE ${kind} ${this.#name("v")} AS SELECT ${grouped || list} FROM ${from}${where}${grouped ? " GROUP BY g" : ""}`;
	}

	/** Without a port both servers would ask whatever server there is on 8463. */
	#unreachable({ name }: Table): string {
		return `SOURCE(CLICKHOUSE(PORT 9 DB '${DATABASE}' TABLE '${name}' USER 'proton' PASSWORD 'proton@t+'))`;
	}

	/** A dictionary asks its own server for the rows of a table; Proton does not understand itself with the native protocol. */
	#overHttp({ name, engine }: Table, columns: readonly TableColumn[]): string {
		const from = engine === "Stream" ? `table(${name})` : name;
		const query = encodeURIComponent(`SELECT ${columns.map((column) => quoted(column.name)).join(", ")} FROM ${from}`);
		const user = `user=proton&password=${encodeURIComponent("proton@t+")}`;
		return `SOURCE(HTTP(URL 'http://127.0.0.1:{http}/?${user}&database=${DATABASE}&query=${query}' FORMAT 'TabSeparated'))`;
	}

	#dictionary(): string {
		const random = this.#random;
		const [known] = this.tables.filter(({ engine }) => engine === "Dictionary");
		if (known && random.once(2)) {
			if (random.once(2)) return `SYSTEM RELOAD DICTIONARY ${known.name}`;
			const [key, column] = known.columns;
			return `SELECT ${this.#number(known.columns)} AS x, dict_get('${DATABASE}.${known.name}', '${column?.name ?? "nothing"}', ${quoted(key?.name ?? "nothing")}) AS y FROM ${known.name} ORDER BY x, y`;
		}
		const table = this.#table(
			({ engine, columns }) => /MergeTree|Memory|Stream/.test(engine) && columns.some(({ type }) => type === "uint64"),
		);
		const [key, ...others] = table.columns
			.filter(({ name, kind }) => kind !== "ALIAS" && !name.startsWith("_tp_"))
			.sort((a, b) => Number(b.type === "uint64") - Number(a.type === "uint64"));
		if (!key) return `DROP DICTIONARY IF EXISTS ${this.#name("d")}`;
		const list = [key, ...others.slice(0, 3)].map(
			({ name, type }) => `${quoted(name)} ${type}${random.once(4) && isNumber(type) ? " DEFAULT 5" : ""}`,
		);
		const layout = random.pick(["FLAT()", "HASHED()", "HASHED_ARRAY()", "COMPLEX_KEY_HASHED()", "DIRECT()", "CACHE(SIZE_IN_CELLS 100)"]);
		const source =
			this.#options.isKilled || random.once(4) ? this.#unreachable(table) : this.#overHttp(table, [key, ...others.slice(0, 3)]);
		const life = layout === "DIRECT()" ? "" : ` LIFETIME(${random.pick(["0", "MIN 1000 MAX 2000"])})`;
		return `CREATE DICTIONARY ${this.#name("d")} (${list.join(", ")}) PRIMARY KEY ${quoted(key.name)} ${source} LAYOUT(${layout})${life}`;
	}

	#function(): string {
		const random = this.#random;
		const known = [...this.#functions];
		if (known.length > 0 && random.once(2)) {
			const name = random.pick(known);
			this.#functions.delete(name);
			return `DROP FUNCTION ${name}`;
		}
		const name = `${DATABASE}_${this.#name("f")}`;
		this.#functions.add(name);
		return `CREATE ${random.once(4) ? "OR REPLACE " : ""}FUNCTION ${name} AS ${random.pick(["x -> x + 1", "(x, y) -> concat(to_string(x), y)", "() -> 5", "(x) -> [x, x]"])}`;
	}

	/** A user and a role of the database, and what they may do. */
	#access(): string {
		const random = this.#random;
		const table = this.#table();
		const who = random.pick([`${DATABASE}_u`, `${DATABASE}_r`]);
		const right = (): string => {
			const column = quoted(this.#column(table).name);
			return random.pick([
				"SELECT",
				"INSERT",
				`SELECT(${column})`,
				`INSERT(${column})`,
				"ALTER",
				"ALTER UPDATE",
				"DROP STREAM",
				"SHOW",
				"CREATE VIEW",
				"ALL",
			]);
		};
		const rights = random.once(4) ? `${right()}, ${right()}` : right();
		const place = random.pick([`${DATABASE}.${table.name}`, `${DATABASE}.*`, table.name]);
		return random.pick([
			`CREATE USER ${random.once(2) ? "IF NOT EXISTS " : ""}${DATABASE}_u`,
			`CREATE ROLE ${random.once(2) ? "OR REPLACE " : ""}${DATABASE}_r`,
			`GRANT ${rights} ON ${place} TO ${who}${random.once(4) ? " WITH GRANT OPTION" : ""}`,
			`GRANT ${rights} ON ${place} TO ${who}`,
			`REVOKE ${rights} ON ${place} FROM ${who}`,
			`GRANT ${DATABASE}_r TO ${DATABASE}_u`,
			`CREATE ROW POLICY ${random.once(3) ? "OR REPLACE " : ""}y1 ON ${table.name} USING ${this.#condition(table.columns.filter(isPlainName))} TO ${who}`,
			`DROP ROW POLICY ${random.once(2) ? "IF EXISTS " : ""}y1 ON ${table.name}`,
			`ALTER USER ${DATABASE}_u SETTINGS max_threads = ${1 + random.below(4)}`,
		]);
	}

	/** The next statement. */
	make(): string {
		const random = this.#random;
		const next = this.#queue.shift();
		if (next) return next;
		if (this.tables.length === 0) return this.#create();
		if (random.once(6)) {
			const [first, ...others] = this.#objects.make(this.tables.filter(({ name }) => !isCounting(name)));
			this.#queue = others;
			if (first) return first;
		}
		const sql = this.#makeForTables();
		// Now and then the user with few rights tries it.
		return random.once(40) ? AS_USER + sql : sql;
	}

	#makeForTables(): string {
		const random = this.#random;
		const roll = random.below(100);
		if (roll < 12) return this.#create();
		if (roll < 34) return this.#insert();
		if (roll < 68) return this.#alter();
		if (roll < 74) return this.#view();
		if (roll < 77) return this.#dictionary();
		if (roll < 79) return this.#function();
		if (roll < 83) return this.#access();
		const table = this.#table();
		const { name } = table;
		switch (random.below(11)) {
			case 0:
			case 1: {
				// Proton crashes with a buffer that is its own destination, and goes on telling the old names of views.
				const isWanted = ({ engine }: Table): boolean => engine !== "Buffer" && engine !== "View";
				const [one, other] = [this.#table(isWanted), this.#table(isWanted)];
				if (!isWanted(one) || !isWanted(other)) return `EXISTS STREAM ${one.name}`;
				if (random.once(2)) return `RENAME STREAM ${one.name} TO ${random.once(5) ? other.name : this.#name("t")}`;
				return `RENAME STREAM ${one.name} TO ${this.#name("t")}, ${other.name} TO ${one.name}`;
			}
			case 2:
				return `TRUNCATE STREAM ${random.once(5) ? "IF EXISTS " : ""}${name}`;
			case 3:
				return `OPTIMIZE STREAM ${name} FINAL DEDUPLICATE${random.once(2) ? ` BY ${quoted(this.#column(table).name)}` : ""}`;
			case 4:
			case 5:
				return `OPTIMIZE STREAM ${name} FINAL`;
			case 6:
			case 7: {
				const [detached] = this.#detached;
				if (detached) {
					this.#detached.delete(detached);
					return `ATTACH STREAM ${detached}`;
				}
				this.#detached.add(name);
				return `DETACH ${random.pick(["STREAM", "STREAM", "VIEW"])} ${name}`;
			}
			case 8:
				return `DROP ${random.pick(["STREAM", "STREAM", "VIEW", "DICTIONARY"])} ${random.once(4) ? "IF EXISTS " : ""}${name}`;
			case 9:
				return `DELETE FROM ${name} WHERE ${this.#condition(table.columns)}`;
			default:
				return `CHECK STREAM ${name}`;
		}
	}
}
