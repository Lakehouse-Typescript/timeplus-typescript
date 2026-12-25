/** Compares the functions of dates and times with a running Proton. Arguments: groups of functions to run, all if there are none. */
import "../src/functions/core/index.ts";
import "../src/functions/dates/index.ts";
import type { Column, Value } from "../src/columns/index.ts";
import { TimeZone } from "../src/common/time-zone.ts";
import { checkWindow, windowsOf } from "../src/functions/dates/windows.ts";
import type { IntervalUnit } from "../src/types/index.ts";
import { type AnswerColumn, readAnswer } from "./binary-values.ts";
import { type CompareOptions, column, constant, errorMessage, FunctionComparer, type Input, randomColumn } from "./functions.ts";
import { pick, quote, random } from "./random-values.ts";
import { reference } from "./reference.ts";

const comparer = new FunctionComparer(40);
const zones = [
	"UTC",
	"Europe/Berlin",
	"America/New_York",
	"Asia/Kolkata",
	"Australia/Lord_Howe",
	"Pacific/Apia",
	"America/St_Johns",
	"Africa/Monrovia",
	"Pacific/Kiritimati",
	"Asia/Shanghai",
	"America/Sao_Paulo",
	"Europe/Dublin",
	"Asia/Kathmandu",
	"Antarctica/Troll",
];
const zone = () => pick(zones);
const compare = (name: string, args: readonly Input[], options?: CompareOptions) => comparer.compare(name, args, options);

const rows = 60;
/** Columns of all kinds of dates and times, with and without a time zone. */
const days = () => [randomColumn("date", rows), randomColumn("date32", rows)];
const times = () => [
	randomColumn("datetime", rows),
	randomColumn(`datetime('${zone()}')`, rows),
	randomColumn("datetime64(3)", rows),
	randomColumn(`datetime64(0, '${zone()}')`, rows),
	randomColumn(`datetime64(${1 + random(8)}, '${zone()}')`, rows),
	randomColumn(`datetime64(9, '${zone()}')`, rows),
];
const moments = () => [...days(), ...times()];
/** Values that are not dates or times. */
const others = () => [constant("1"), constant("'2020-01-01'"), constant("[1]"), constant("1.5")];

const groups: Record<string, () => Promise<void>> = {
	async extract() {
		const names = [
			..."year quarter month day_of_month day_of_year iso_year iso_week YYYYMM YYYYMMDD YYYYMMDDhhmmss hour minute second".split(" "),
			...["year", "quarter", "month", "week", "day", "hour", "minute", "second"].map((unit) => `relative_${unit}_num`),
		].map((name) => `to_${name}`);
		for (const name of [...names, "__to_time", "timezone_offset"]) {
			for (const moment of [...moments(), ...others()]) {
				await compare(name, [moment]);
				await compare(name, [moment, constant(quote(zone()))]);
			}
			await compare(name, [column("date", ["'2020-01-01'"]), constant("'Nowhere'")]);
			await compare(name, [column("datetime", ["1"]), constant("''")]);
			await compare(name, [column("datetime", ["1"]), constant("1")]);
			await compare(name, [column("datetime", ["1"]), column("string", ["'UTC'", "'Asia/Tokyo'"])]);
			await compare(name, []);
			await compare(name, [constant("1"), constant("1"), constant("1")]);
			await compare(name, [randomColumn("nullable(datetime)", rows)]);
			await compare(name, [randomColumn("low_cardinality(date)", rows)]);
		}
	},
	async weeks() {
		for (const name of ["to_week", "to_year_week", "to_day_of_week", "to_start_of_week"]) {
			for (const moment of [...moments(), ...others()]) {
				await compare(name, [moment]);
				for (let mode = 0; mode < 16; mode++) await compare(name, [moment, constant(String(mode))]);
				await compare(name, [moment, constant(String(random(256))), constant(quote(zone()))]);
			}
			await compare(name, []);
			await compare(name, [constant("today()"), constant("'a'")]);
			await compare(name, [constant("today()"), constant("300")]);
			await compare(name, [constant("today()"), column("uint8", ["1", "2"])]);
			await compare(name, [constant("today()"), constant("1"), constant("1")]);
			await compare(name, [constant("now()"), constant("1"), constant("'UTC'"), constant("1")]);
		}
	},
	async round() {
		const periods = "monday last_day_of_month start_of_month start_of_quarter start_of_year start_of_iso_year start_of_day start_of_hour";
		const names = [
			...periods.split(" ").map((name) => `to_${name}`),
			...["minute", "five_minutes", "ten_minutes", "fifteen_minutes"].map((name) => `to_start_of_${name}`),
			...["second", "millisecond", "microsecond", "nanosecond"].map((name) => `to_start_of_${name}`),
			"time_slot",
		];
		for (const name of names) {
			for (const extended of ["0", "1"]) {
				const settings = { enable_extended_results_for_datetime_functions: extended };
				for (const moment of [...moments(), ...others()]) {
					await compare(name, [moment], { settings });
					await compare(name, [moment, constant(quote(zone()))], { settings });
				}
			}
			await compare(name, [column("datetime", ["1"]), constant("''")]);
			await compare(name, [column("datetime", ["1"]), column("string", ["'UTC'", "'Asia/Tokyo'"])]);
			await compare(name, [constant("now()"), constant("'UTC'"), constant("1")]);
		}
	},
	async intervals() {
		const units = "nanosecond microsecond millisecond second minute hour day week month quarter year".split(" ");
		for (const unit of units) {
			for (const moment of [...moments(), ...others()]) {
				for (const count of [1, 2, 3, 7, 10, 15, 60, 100, 1 + random(1000), 1 + random(1e6)]) {
					const interval = constant(`to_interval_${unit}(${count})`);
					await compare("to_start_of_interval", [moment, interval]);
					if (Math.random() < 0.4) await compare("to_start_of_interval", [moment, interval, constant(quote(zone()))]);
				}
				if (/second/.test(unit) && unit !== "second") continue;
				await compare("date_trunc", [constant(quote(unit)), moment]);
				await compare("date_trunc", [constant(quote(unit)), moment, constant(quote(zone()))]);
			}
			await compare("to_start_of_interval", [constant("now()"), constant(`to_interval_${unit}(0)`)]);
			await compare("to_start_of_interval", [constant("now()"), constant(`to_interval_${unit}(-1)`)]);
			await compare("to_start_of_interval", [randomColumn("datetime", 5), constant(`to_interval_${unit}(100000000000000)`)]);
		}
		await compare("to_start_of_interval", [constant("now()"), constant("1")]);
		await compare("to_start_of_interval", [constant("now()")]);
		await compare("to_start_of_interval", [constant("now()"), constant("to_interval_day(1)"), constant("1")]);
		await compare("date_trunc", [constant("''"), constant("now()")]);
		await compare("date_trunc", [constant("'x'"), constant("now()")]);
		await compare("date_trunc", [constant("1"), constant("now()")]);
		await compare("date_trunc", [constant("'day'")]);
		await compare("date_trunc", [constant("'day'"), constant("now()"), constant("1")]);
		await compare("date_trunc", [constant("'day'"), constant("'2020-01-01'")]);
		await compare("date_trunc", [column("string", ["'day'", "'hour'"]), constant("now()")]);
	},
	async difference() {
		const units = "year yy quarter q month m week wk day d hour h minute n second s millisecond ms microsecond us".split(" ");
		/** Two columns of times close to each other. */
		const near = (): [Input, Input] => {
			const type = pick(["datetime64(3)", "datetime64(6)", "datetime64(9)", "datetime64(0)", "datetime64(5)", "datetime"]);
			const base = random(4e9) - (type === "datetime" ? 0 : 2e9);
			const value = () => {
				const time = Math.max(base + random(10 ** random(9)) - random(10 ** random(9)), type === "datetime" ? 0 : -2e9);
				const text = `${new Date(time * 1000).toISOString().slice(0, 19).replace("T", " ")}`;
				return type === "datetime" ? quote(text) : quote(`${text}.${pick(["000000000", "123456789", "999999999", String(random(1e9))])}`);
			};
			const values = () => column(type, Array.from({ length: rows }, value));
			return [values(), values()];
		};
		for (const name of ["date_diff", "age"]) {
			for (const unit of units) {
				const constantUnit = constant(quote(unit));
				for (const from of moments()) {
					const to = pick(moments());
					await compare(name, [constantUnit, from, to]);
					await compare(name, [constantUnit, from, to, constant(quote(zone()))]);
				}
				for (let i = 0; i < 6; i++) {
					await compare(name, [constantUnit, ...near()]);
					await compare(name, [constantUnit, ...near(), constant(quote(zone()))]);
				}
				await compare(name, [constantUnit, constant("'2020-05-17'::date"), pick(moments())]);
				await compare(name, [constantUnit, pick(moments()), constant("'2020-05-17 03:04:05.678'::datetime64(3)")]);
			}
			const now = constant("now()");
			await compare(name, [constant("'x'"), now, now]);
			await compare(name, [constant("'DAY'"), now, now]);
			await compare(name, [constant("'nanosecond'"), now, now]);
			await compare(name, [constant("1"), now, now]);
			await compare(name, [constant("'day'"), constant("1"), now]);
			await compare(name, [constant("'day'"), now, constant("1")]);
			await compare(name, [constant("'day'"), now, now, constant("1")]);
			await compare(name, [constant("'day'"), now]);
			await compare(name, [column("string", ["'day'", "'hour'"]), now, now]);
		}
		for (const from of moments()) for (const to of moments()) await compare("time_diff", [from, to]);
		await compare("time_diff", [constant("now()"), constant("1")]);
		await compare("time_diff", [constant("1"), constant("now()")]);
		await compare("time_diff", [constant("1")]);
	},
	async names() {
		for (const part of "year quarter month week day_of_year day weekday hour minute second x Year".split(" ")) {
			for (const moment of moments()) {
				await compare("date_name", [constant(quote(part)), moment]);
				await compare("date_name", [constant(quote(part)), moment, constant(quote(zone()))]);
			}
		}
		for (const moment of [...moments(), ...others()]) await compare("month_name", [moment]);
		await compare("month_name", []);
		await compare("date_name", []);
		await compare("date_name", [constant("1"), constant("now()")]);
		await compare("date_name", [constant("'day'"), constant("1")]);
		await compare("date_name", [constant("'day'"), constant("now()"), constant("1")]);
		await compare("date_name", [constant("'day'"), constant("now()"), constant("'x'")]);
		await compare("date_name", [constant("'day'"), constant("today()"), constant("'x'")]);
		await compare("date_name", [column("string", ["'day'", "'hour'"]), constant("now()")]);
	},
	async intervalSums() {
		const units = "nanosecond microsecond millisecond second minute hour day week month quarter year".split(" ");
		const interval = () => `to_interval_${pick(units)}(${random(20) - 10})`;
		const tuple = () => constant(`tuple_cast(${Array.from({ length: 1 + random(3) }, interval).join(", ")})`);
		for (let i = 0; i < 100; i++) {
			for (const name of ["add_tuple_of_intervals", "subtract_tuple_of_intervals"]) {
				for (const moment of moments()) {
					// Nanoseconds change whole seconds to numbers around 10^18, whose last digits depend on how the server rounds.
					const isWhole = "type" in moment && moment.type.startsWith("datetime64(0");
					const isFar = (value: Value) => typeof value === "bigint" && (value > 2n ** 53n || value < -(2n ** 53n));
					const normalize = (value: Value) => (isWhole && isFar(value) ? "far" : value);
					await compare(name, [moment, tuple()], { ignoreMessages: true, normalize });
				}
				await compare(name, [constant("'2020-01-31'::date"), constant("to_interval_day(1)")]);
				await compare(name, [constant("'2020-01-31'::date"), constant("(1, 2)")]);
				await compare(name, [constant("'2020-01-31'::date"), constant("(1, 'a')")]);
				await compare(name, [constant("1"), tuple()]);
			}
			for (const name of ["add_interval", "subtract_interval"]) {
				await compare(name, [constant(interval()), constant(interval())]);
				await compare(name, [tuple(), constant(interval())]);
				await compare(name, [constant("to_interval_day(1)"), constant("to_interval_day(5)")]);
				await compare(name, [constant("1"), constant("to_interval_day(5)")]);
				await compare(name, [constant("(1, 2)"), constant("to_interval_day(5)")]);
				await compare(name, [constant("to_interval_day(5)"), constant("1")]);
			}
		}
	},
	async now() {
		// The time of the server is another one: only types and errors can be the same.
		const options = { normalize: () => 0 };
		const nullable = constant("to_nullable('UTC')");
		const wrong = [constant("1"), constant("'x'"), constant("''"), constant("[1]"), nullable, constant("null"), constant("now()")];
		const zones = [constant("'Asia/Tokyo'"), constant("'UTC'::low_cardinality(string)"), column("string", ["'UTC'", "'Asia/Tokyo'"])];
		for (const name of ["now", "now_in_block", "earliest_timestamp", "earliest_ts", "today", "yesterday", "utc_timestamp", "timezone"]) {
			await compare(name, [], options);
			for (const arg of [...wrong, ...zones]) await compare(name, [arg], options);
			await compare(name, [constant("'UTC'"), constant("1")], options);
		}
		await compare("now64", [], options);
		for (const scale of ["0", "3::uint64", "9", "10", "18", "19", "256", "-1", "true", "null", "to_nullable(2)", "1.5", "'a'"]) {
			await compare("now64", [constant(scale)], options);
			for (const arg of [...wrong, ...zones]) await compare("now64", [constant(scale), arg], options);
		}
		await compare("now64", [column("uint8", ["1", "2"])], options);
		await compare("now64", [constant("1"), constant("'UTC'"), constant("1")], options);
	},
	async zones() {
		const nullables = [randomColumn("nullable(datetime('Asia/Tokyo'))", rows), constant("null")];
		for (const moment of [...moments(), ...others(), ...nullables, randomColumn("low_cardinality(datetime)", rows)]) {
			await compare("timezone_of", [moment]);
			for (const name of ["UTC", "", "x", zone(), zone()]) await compare("to_timezone", [moment, constant(quote(name))]);
			await compare("to_timezone", [moment, column("string", ["'UTC'", "'Asia/Tokyo'"])]);
			await compare("to_timezone", [moment, constant("1")]);
			await compare("to_timezone", [moment]);
		}
	},
	async make() {
		const integers = (from: number, until: number, type = "int32") => {
			const values = Array.from({ length: rows }, () => String(from + random(until - from)));
			return column(type, values);
		};
		const parts = (first: number, last: number) => [
			integers(first, last),
			integers(1, 13, pick(["uint8", "float32", "int256"])),
			integers(1, 32, pick(["uint8", "float64", "decimal(9, 2)"])),
			integers(0, 24),
			integers(0, 60, "uint64"),
			integers(0, 60),
		];
		const fractions = ["float32", "float64"].map((type) =>
			column(
				type,
				Array.from({ length: rows }, () =>
					pick(["nan", "-1", "0", type === "float32" ? "1.75" : "1.7", "123", "999.5", "1e8", String(random(2 ** 24))]),
				),
			),
		);
		for (let i = 0; i < 20; i++) {
			for (const name of ["make_date", "make_date32"]) {
				await compare(name, parts(1960, 2160).slice(0, 3));
				await compare(name, parts(1890, 2310).slice(0, 3));
				await compare(name, [integers(2140, 2155), integers(4, 8), integers(3, 8)]);
				await compare(name, [integers(1890, 2310), integers(-1, 15), integers(-1, 35)]);
				await compare(name, [randomColumn("float32", rows), randomColumn("float64", rows), randomColumn("decimal(18, 5)", rows)]);
				await compare(name, [integers(1950, 2100), constant("2"), integers(28, 32)]);
				await compare(name, [constant("2020.7"), constant("2.9"), constant(String(random(32)))]);
			}
			const all = () => [
				parts(1960, 2120),
				parts(1890, 2310),
				[integers(1890, 2310), integers(-1, 15), integers(-1, 35), integers(-2, 102), integers(-2, 102), integers(-2, 102)],
			];
			for (const args of all()) {
				await compare("make_datetime", args);
				await compare("make_datetime", [...args, constant(quote(zone()))]);
				await compare("make_datetime64", args);
				await compare("make_datetime64", [...args, pick(fractions)]);
				await compare("make_datetime64", [...args, pick(fractions), constant(String(random(10)))]);
				await compare("make_datetime64", [...args, constant("5"), constant("9"), constant(quote(zone()))]);
			}
		}
		const one = constant("1");
		const text = constant("'1'");
		for (const name of ["make_date", "make_date32", "make_datetime", "make_datetime64"]) {
			for (let count = 0; count < 11; count++) {
				const ones = Array.from({ length: count }, () => one);
				await compare(name, ones);
				for (let i = 0; i < count; i++) await compare(name, ones.with(i, text));
				if (count > 0) await compare(name, ones.with(0, constant("null")));
				if (count > 0) await compare(name, ones.with(count - 1, constant("now()")));
				if (count > 0) await compare(name, ones.with(count - 1, column("nullable(uint8)", ["1", "null", "2"])));
			}
		}
		for (const precision of ["-1", "0", "9", "10", "1.7", "1.7::decimal(9, 2)", "0.05::decimal(9, 2)", "-0.5", "nan"]) {
			await compare("make_datetime64", [...Array.from({ length: 7 }, () => one), constant(precision)]);
		}
	},
	async slots() {
		const durations = (type: string, most: number) =>
			column(
				type,
				Array.from({ length: rows }, () => String(random(most) + (type === "uint32" ? 0 : -5))),
			);
		for (let i = 0; i < 40; i++) {
			const start = pick([
				randomColumn("datetime", rows),
				randomColumn(`datetime('${zone()}')`, rows),
				constant("'2020-01-01 10:20:30'::datetime"),
			]);
			const width = constant(pick(["1000", "3600", "77::uint8", "100000::uint64"]));
			for (const duration of [durations("uint32", 10000), constant("5000::uint32")]) {
				await compare("time_slots", [start, duration]);
				await compare("time_slots", [start, duration, width]);
			}
			const start64 = pick([
				randomColumn(`datetime64(${random(9)}, '${zone()}')`, rows),
				constant("'2020-01-01 10:20:30.123'::datetime64(3)"),
			]);
			const width64 = constant(pick(["1000::decimal64(0)", "3600.5::decimal64(1)", "77.1::decimal64(4)"]));
			for (const duration of [durations(`decimal64(${random(9)})`, 1000), constant("5000::decimal64(2)")]) {
				await compare("time_slots", [start64, duration]);
				await compare("time_slots", [start64, duration, width64]);
			}
		}
		const now = constant("'2020-01-01 10:20:30'::datetime");
		const now64 = constant("'2020-01-01 10:20:30'::datetime64(3)");
		const ten = constant("10::uint32");
		await compare("time_slots", [now]);
		await compare("time_slots", [now, constant("1")]);
		await compare("time_slots", [now, ten, constant("0")]);
		await compare("time_slots", [now, ten, constant("'a'")]);
		await compare("time_slots", [now, ten, constant("1"), constant("1")]);
		await compare("time_slots", [now, ten, column("uint8", ["1", "2"])]);
		await compare("time_slots", [now64, ten]);
		await compare("time_slots", [now64, constant("1::decimal32(2)")]);
		await compare("time_slots", [now64, constant("1::decimal64(2)"), ten]);
		await compare("time_slots", [now64, constant("1::decimal64(2)"), constant("0::decimal64(2)")]);
		await compare("time_slots", [now64, constant("1::decimal64(2)"), constant("-1::decimal64(2)")]);
		await compare("time_slots", [constant("today()"), ten]);
		await compare("time_slots", [constant("1"), ten]);
	},
	async format() {
		const mysql = [..."abcCdDefFgGhHiIjklmMnpQrRsStTuUvVwWxXyYzqZ%"].map((letter) => `%${letter}`);
		const joda = [..."GCYxweEyDMdaKhHkmszZb"].flatMap((letter) => [1, 2, 3, 4, 6].map((count) => letter.repeat(count)));
		// Proton writes what happens to be in memory for some parts next to %W.
		const uncertain = /%[WM].*%[DFrRTfez]|%[DFrRTfez].*%[WM]/;
		const mysqlFormats = [
			"",
			"no parts",
			"%",
			"%Y%",
			"%W%",
			"%W%U%",
			"%U%",
			"%Y-%m-%d %H:%i:%S.%f",
			"%%%Y%%",
			"\n%W, %d %b\t%Y",
			"%M %d, %y",
		];
		const jodaFormats = ["", "yyyy-MM-dd HH:mm:ss", "'a''b' yy ''' '", "'abc", "yyyy'", "[yyyy]ü", "''''"];
		const names = ["format_datetime", "from_unix_timestamp", "DATE_FORMAT", "from_unixtime"];
		for (const name of [...names, "format_datetime_in_joda_syntax", "from_unix_timestamp_in_joda_syntax"]) {
			const isJoda = name.endsWith("syntax");
			const parts = isJoda ? joda : mysql;
			const mixed = Array.from({ length: 30 }, () =>
				Array.from({ length: 1 + random(5) }, () => pick(parts) + pick(["", " ", "-", ".", "::"])).join(""),
			);
			for (const format of [...parts, ...(isJoda ? jodaFormats : mysqlFormats), ...mixed]) {
				if (uncertain.test(format)) continue;
				const text = constant(quote(format));
				for (const value of format.includes("M") ? ["0", "1"] : ["0"]) {
					const options = { settings: { formatdatetime_parsedatetime_m_is_month_name: value }, errorRows: 2 };
					const chosen = [pick(days()), pick(times()), pick(times())];
					if (name.startsWith("from")) chosen.push(randomColumn(pick(["uint8", "int32", "uint32", "int64", "uint64"]), 20));
					const ownZones = column(
						"string",
						Array.from({ length: rows }, () => quote(zone())),
					);
					for (const moment of chosen) {
						await compare(name, [moment, text], options);
						await compare(name, [moment, text, pick([constant(quote(zone())), ownZones])], options);
					}
					await compare(name, [constant("'2020-05-06 17:08:09.012'::datetime64(3)"), text, constant("'Asia/Tokyo'")], options);
				}
			}
			const text = constant("'%Y yyyy'");
			for (const first of [...others(), constant("to_int256(1)"), constant("true"), constant("now()")]) {
				if (!name.startsWith("from")) await compare(name, [first]);
				await compare(name, [first, text]);
				await compare(name, [first, constant("1")]);
				await compare(name, [first, constant("1"), constant("'UTC'")]);
				await compare(name, [first, text, constant("''")]);
				await compare(name, [first, text, constant("1")]);
				await compare(name, [first, text, constant("'x'")]);
				await compare(name, [first, text, text, text]);
			}
			await compare(name, [constant("now()"), column("string", ["'%Y'", "'%d'"])]);
			for (const zones of [constant("''"), column("string", ["'UTC'", "''"]), column("string", ["'UTC'", "'x'"])]) {
				await compare(name, [column("datetime", ["1", "2"]), text, zones]);
			}
			await compare(name, []);
		}
		// Parts of a second whose first digit is not 0; the rest is left to chance in Proton.
		for (let scale = 1; scale <= 9; scale++) {
			const seconds = Array.from({ length: rows }, () => {
				const digits = `${1 + random(9)}${random(1e9)}`.padEnd(scale, "7").slice(0, scale);
				return quote(`2020-01-02 03:04:05.${digits}`);
			});
			for (let count = 1; count < 12; count++) {
				const text = constant(quote("S".repeat(count)));
				await compare("format_datetime_in_joda_syntax", [column(`datetime64(${scale})`, seconds), text]);
			}
		}
	},
	/** Texts that are read with a format: ones that match it, nearly match it or do not match it at all. */
	async parse() {
		const two = (from: number, to: number) => () => String(from + random(to - from + 1)).padStart(2, "0");
		const month = two(0, 13);
		const day = two(0, 32);
		const hour = two(0, 25);
		const sixty = two(0, 61);
		const year = () => String(pick([1969, 1970, 1999, 2000, 2024, 2100, 2106, 2107, 1970 + random(137)]));
		const cased = (text: string) => pick([text, text.toLowerCase(), text.toUpperCase()]);
		const months = [
			"January",
			"February",
			"March",
			"April",
			"May",
			"June",
			"July",
			"August",
			"September",
			"October",
			"November",
			"December",
		];
		const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
		const monthName = () => cased(pick([...months, "Foobar"]));
		const weekdayName = () => cased(pick([...weekdays, "Foobar"]));
		const digit = () => String(random(10));
		const half = () => pick(["am", "PM", "pm", "Am", "xm"]);
		const mysql: Record<string, () => string> = {
			a: () => weekdayName().slice(0, 3),
			b: () => monthName().slice(0, 3),
			c: month,
			C: two(18, 22),
			d: day,
			D: () => `${two(1, 12)()}/${two(1, 28)()}/${pick(["20", "x"])}`,
			e: () => pick([day(), ` ${digit()}`]),
			F: () => `${year()}-${month()}-${day()}`,
			g: two(0, 99),
			G: year,
			j: () => String(random(380)).padStart(3, "0"),
			m: month,
			M: () => pick([monthName(), sixty()]),
			u: digit,
			V: two(0, 54),
			w: digit,
			W: weekdayName,
			y: two(0, 99),
			Y: year,
			z: () => pick(["+", "-", "x"]) + hour() + sixty(),
			p: half,
			r: () => `${two(0, 13)()}:${sixty()} ${half()}`,
			R: () => `${hour()}:${sixty()}`,
			s: sixty,
			S: sixty,
			T: () => `${hour()}:${sixty()}:${sixty()}`,
			h: two(0, 13),
			H: hour,
			i: sixty,
			I: two(0, 13),
			k: hour,
			l: two(0, 13),
			t: () => "\t",
			n: () => "\n",
			"%": () => "%",
		};
		const signed = () => pick(["", "", "-", "+"]) + pick([year(), two(0, 99)(), "2147483648", "012020"]);
		const short = (value: () => string) => () => pick([value(), value().replace(/^0/, ""), `0${value()}`]);
		const joda: Record<string, () => string> = {
			G: () => pick(["AD", "ad", "BC", "xx"]),
			C: two(18, 22),
			Y: signed,
			x: signed,
			w: short(two(0, 54)),
			e: digit,
			E: () => pick([weekdayName(), weekdayName().slice(0, 3)]),
			y: signed,
			D: short(() => String(random(380)).padStart(3, "0")),
			M: () => pick([monthName(), monthName().slice(0, 3), short(month)()]),
			d: short(day),
			a: half,
			K: short(two(0, 13)),
			h: short(two(0, 13)),
			H: short(hour),
			k: short(hour),
			m: short(sixty),
			s: short(sixty),
		};
		const spoil = (text: string) => {
			const at = random(text.length + 1);
			return pick([text.slice(0, at), `${text}x`, text.slice(0, at) + pick(["a", "7", " ", "-"]) + text.slice(at + 1), ""]);
		};
		for (const name of ["parse_datetime", "TO_UNIXTIME", "parse_datetime_in_joda_syntax"]) {
			const isJoda = name.endsWith("syntax");
			const letters = isJoda ? joda : mysql;
			const parts = Object.keys(letters);
			const written = (letter: string) => (isJoda ? letter.repeat(pick([1, 2, 2, 3, 4, 5])) : `%${letter}`);
			const formats: [string, () => string][] = [];
			const add = (chosen: readonly string[], separators: readonly string[]) => {
				const format = chosen.map((letter, i) => written(letter) + separators[i]!).join("");
				formats.push([format, () => chosen.map((letter, i) => letters[letter]!() + separators[i]!).join("")]);
			};
			for (const letter of parts) for (let i = 0; i < (isJoda ? 5 : 1); i++) add([letter], [""]);
			const useful = isJoda
				? ["yMdHms", "yMdhma", "xwe", "yD", "GYMd", "CDH", "yMdKa", "dMy"]
				: ["FT", "YmdHiS", "GVu", "Yj", "gVw", "dby", "YMdIip", "FTz", "er", "FR", "CmdR", "WdbY"];
			for (const group of useful)
				for (let i = 0; i < 6; i++)
					add(
						[...group],
						[...group].map(() => pick(["", " ", "-", "/", ":"])),
					);
			for (let i = 0; i < 60; i++) {
				const chosen = Array.from({ length: 1 + random(5) }, () => pick(parts));
				add(
					chosen,
					chosen.map(() => pick(["", " ", "-", ".", "::"])),
				);
			}
			for (const [format, text] of formats) {
				const texts = Array.from({ length: 30 }, () => (random(5) ? text() : spoil(text())));
				const options = { settings: { formatdatetime_parsedatetime_m_is_month_name: pick(["0", "1"]) } };
				await compare(name, [column("string", texts.map(quote)), constant(quote(format)), constant(quote(zone()))], options);
				await compare(name, [constant(quote(texts[0]!)), constant(quote(format))], options);
			}
			const strange = isJoda
				? ["", "S", "z", "ZZ", "b", "qq", "'ab' yyyy", "'a''b'", "'ab", "yyyy''", "ü", "[yy]", "yyyy--"]
				: ["", "%", "%Y%", "%Q", "%f", "%U", "%v", "%x", "%X", "%E", "%Yü", "a%Y%%", "%Y%%%%", "x"];
			for (const format of strange) {
				const text = column("string", ["'2020'", "''", "'2020%'", "'a2020%'", "'ab 2020'", "'a''b'", "'2020''b'", "'ü'", "'2020ü'", "'x'"]);
				await compare(name, [text, constant(quote(format))]);
			}
			const text = constant("'x'");
			await compare(name, []);
			for (const first of [...others(), text, constant("now()"), constant("to_fixed_string('2020', 4)")]) {
				await compare(name, [first]);
				await compare(name, [first, text]);
				await compare(name, [first, constant("1")]);
				await compare(name, [first, text, text]);
				await compare(name, [first, text, constant("1")]);
				await compare(name, [first, text, constant("''")]);
				await compare(name, [first, text, text, text]);
			}
			await compare(name, [text, column("string", ["'%Y'", "'%d'"])]);
			// A time zone that is not constant is left out: it makes Proton crash.
			await compare(name, [column("string", ["'2020-01-02 03:04:05'", "'2020-01-02 03:04:5'"])]);
		}
	},
	/** Counts of milliseconds, microseconds and nanoseconds, and numbers of days. */
	async ticks() {
		const integers = [
			..."int8 int16 int32 int64 uint8 uint16 uint32 uint64 bool".split(" ").map((type) => randomColumn(type, rows)),
			column("int128", ["1", "-700000", "60000", "4000000"]),
			column("uint256", ["1", "60000", "4000000"]),
		];
		for (const unit of ["milli", "micro", "nano"]) {
			const to = `to_unix_timestamp64_${unit}`;
			const from = `from_unix_timestamp64_${unit}`;
			for (let scale = 0; scale <= 9; scale++) {
				for (let i = 0; i < 4; i++) await compare(to, [randomColumn(`datetime64(${scale})`, rows)]);
			}
			for (const numbers of integers) {
				await compare(from, [numbers]);
				await compare(from, [numbers, constant(quote(zone()))]);
			}
			for (const first of [...others(), constant("now()"), constant("now64()"), constant("null"), randomColumn("nullable(int64)", rows)]) {
				await compare(to, [first], { normalize: () => 0 });
				await compare(from, [first]);
				await compare(from, [first, constant("''")]);
				await compare(from, [first, constant("'x'")]);
				await compare(from, [first, constant("1")]);
				await compare(from, [first, column("string", ["'UTC'"])]);
				await compare(from, [first, constant("'UTC'"), constant("1")]);
			}
			await compare(to, []);
			await compare(from, []);
		}
		const julian = Array.from({ length: 200 }, () => String(random(3_800_000) - 750_000));
		const edges = ["-678942", "-678941", "2973119", "2973120", "0", "-1", "40587"];
		const dates = Array.from({ length: 400 }, () => {
			const parts = [String(random(10_000)).padStart(4, "0"), String(random(14)).padStart(2, "0"), String(random(33)).padStart(2, "0")];
			return quote(parts.join("-"));
		});
		const wrong = ["", "2020", "2020-01", "2020-1-1", "2020/01/01", "2020-01/01", "2020-01-01 ", "x020-01-01", "2020-02-30", "1900-02-29"];
		for (const end of ["", "_or_null"]) {
			await compare(`from_modified_julian_day${end}`, [column("int32", [...edges, ...julian])]);
			for (const numbers of integers) await compare(`from_modified_julian_day${end}`, [numbers]);
			await compare(`to_modified_julian_day${end}`, [column("string", [...dates, ...wrong.map(quote)])]);
			await compare(`to_modified_julian_day${end}`, [column("fixed_string(10)", dates.slice(0, 50))]);
			await compare(`to_modified_julian_day${end}`, [column("fixed_string(12)", dates.slice(0, 5))]);
			await compare(`to_modified_julian_day${end}`, [column("nullable(string)", ["'2020-01-01'", "null", "'x'"])]);
			for (const first of [...others(), constant("null"), constant("now()")]) {
				await compare(`from_modified_julian_day${end}`, [first]);
				await compare(`to_modified_julian_day${end}`, [first]);
			}
			await compare(`from_modified_julian_day${end}`, []);
			await compare(`to_modified_julian_day${end}`, [constant("1"), constant("1")]);
		}
	},
	/** Times in ULIDs, UUIDs and snowflakes. */
	async ids() {
		const letters = "0123456789ABCDEFGHJKMNPQRSTVWXYZabcdefghjkmnpqrstvwxyzOoIiLl";
		const word = (length: number, from: string) => Array.from({ length }, () => pick([...from])).join("");
		const ulids = Array.from({ length: rows }, () => quote(random(5) ? `0${word(25, letters)}` : word(26, `${letters}U-`)));
		const uuids = Array.from({ length: rows }, () => {
			const hex = "0123456789abcdef";
			return quote(`${word(8, hex)}-${word(4, hex)}-${random(4) ? 7 : random(10)}${word(3, hex)}-${word(4, hex)}-${word(12, hex)}`);
		});
		const idColumns = {
			ulid_string_to_datetime: [column("string", ulids), column("fixed_string(26)", ulids), column("nullable(string)", ulids)],
			uuidv7_to_datetime: [column("uuid", uuids), randomColumn("nullable(uuid)", rows), constant(`${uuids[0]!}::uuid`)],
		};
		for (const [name, columns] of Object.entries(idColumns)) {
			for (const first of [...columns, ...others(), constant("'x'"), constant("null"), randomColumn("fixed_string(25)", 3)]) {
				await compare(name, [first]);
				for (const other of [constant(quote(zone())), constant("''"), constant("'x'"), constant("1"), column("string", ["'UTC'"])]) {
					await compare(name, [first, other]);
				}
				await compare(name, [first, constant("'UTC'"), constant("1")]);
			}
			await compare(name, []);
		}
	},
	/** Needs the port with streaming semantics, as `PROTON_URL=http://localhost:3218`. The other one changes these names to snake case. */
	async snowflakes() {
		const settings = { allow_deprecated_snowflake_conversion_functions: "1" };
		for (const options of [{ settings }, {}]) {
			for (const moment of times()) {
				const name = "type" in moment && moment.type.startsWith("datetime64") ? "dateTime64ToSnowflake" : "dateTimeToSnowflake";
				await compare(name, [moment], options);
			}
			for (const name of ["snowflakeToDateTime", "snowflakeToDateTime64"]) {
				for (const type of ["int64", "int32", "uint64", "string", "nullable(int64)"]) {
					await compare(name, [randomColumn(type, rows)], options);
					await compare(name, [randomColumn(type, rows), constant(quote(zone()))], options);
				}
			}
		}
	},
	async timeDelta() {
		const names =
			"years year yr y months month mo weeks week w days day d hours hour hr h minutes minute min m seconds second sec s " +
			"milliseconds millisecond millisec ms microseconds microsecond microsec μs us nanoseconds nanosecond nanosec ns x µs Year .s";
		const number = () =>
			pick([String(random(100)), String(random(1e9)), `${random(100)}.${random(1000)}`, `${random(9)}.`, "", "1".repeat(130)]);
		const good = () => pick([String(random(100)), `${random(100)}.${random(1000)}`]);
		const between = () => pick(["", " ", ";", "-", "+", ",", ":", " , ", "  ", pick([";;", ".", "- -"])]);
		const texts = Array.from({ length: 3000 }, (_, i) => {
			const parts = Array.from({ length: 1 + random(4) }, () => {
				const value = i % 3 ? good() : number();
				return `${value}${pick(["", " ", "  "])}${pick(names.split(" ").slice(0, i % 3 ? -4 : undefined))}${between()}`;
			});
			return quote(pick(["", "", " "]) + parts.join("") + pick(["", "", ".", " .", pick(["5", "-"])]));
		});
		for (let i = 0; i < texts.length; i += 100) {
			const some = texts.slice(i, i + 100);
			if (i % 300) await compare("parse_time_delta", [column("string", some)]);
			else for (const text of some) await compare("parse_time_delta", [constant(text)]);
		}
		for (const text of ["", " ", ".", ". .", "1", "a", "1a", "1.s", "1 .5s", "1h2", "\u00001s", "1s\n", "1\ts"]) {
			await compare("parse_time_delta", [constant(quote(text))]);
		}
		const floats = Array.from({ length: 300 }, () => (pick([1, -1]) * Math.random() * 10 ** random(25)).toExponential());
		const whole = Array.from({ length: 300 }, () => String(random(2) ? random(1e8) : random(400) * 86400));
		const units = ["years", "months", "days", "hours", "minutes", "seconds", "", "weeks", "year"].map((unit) => constant(quote(unit)));
		for (const name of ["format_readable_time_delta"]) {
			for (const deltas of [column("float64", floats), column("float64", whole)]) {
				await compare(name, [deltas]);
				for (const unit of units) await compare(name, [deltas, unit]);
			}
			for (const type of "int8 int64 uint64 float32 float64 decimal(9,2) nullable(int32) bool datetime string".split(" ")) {
				await compare(name, [randomColumn(type, 50)]);
			}
			for (const first of [...others(), constant("null"), constant("nan"), constant("-inf"), constant("-0."), constant("1::int128")]) {
				await compare(name, [first]);
				for (const other of [constant("1"), constant("'days'::fixed_string(4)"), constant("null"), column("string", ["'days'"])]) {
					await compare(name, [first, other]);
				}
				await compare(name, [first, constant("'days'"), constant("1")]);
				await compare("parse_time_delta", [first]);
				await compare("parse_time_delta", [first, first]);
			}
			await compare(name, []);
			await compare("parse_time_delta", []);
		}
	},
	/** Start and end of windows, which are plain functions here and columns of `tumble` on the server. */
	async windows() {
		const units: Record<string, number[]> = {
			...{ nanosecond: [1, 7, 1000, 7_000_000], microsecond: [1, 3, 5000, 1_200_000], millisecond: [1, 7, 500, 1200, 5000] },
			...{ second: [1, 5, 7, 60, 90, 3600], minute: [1, 7, 15, 60, 90], hour: [1, 2, 5, 6, 24, 25] },
			...{ day: [1, 2, 7, 30], week: [1, 2, 5], month: [1, 2, 5, 12, 13], quarter: [1, 2, 5], year: [1, 2, 5, 100] },
		};
		let compared = 0;
		for (const [unit, counts] of Object.entries(units)) {
			for (const count of counts) {
				for (const typeName of ["datetime", "datetime64(1)", "datetime64(3)", "datetime64(6)", "datetime64(9)"]) {
					const name = zone();
					const values = Array.from({ length: 40 }, () => 86400 * 366 + random(3e9) + random(1000) / 1000);
					const list = values.map((value) => `(${typeName === "datetime" ? Math.trunc(value) : value})`).join(", ");
					const answer = await reference(
						`WITH source AS (SELECT cast(a, '${typeName}') AS t FROM values('a ${typeName === "datetime" ? "uint32" : "decimal(18, 3)"}', ${list})) ` +
							`SELECT t, window_start, window_end FROM tumble(source, t, to_interval_${unit}(${count}), '${name}')`,
						"RowBinaryWithNamesAndTypes",
					);
					const size = { unit: unit as IntervalUnit, count: BigInt(count) };
					const show = (column: Column) => Array.from({ length: column.size }, (_, row) => String(column.get(row))).join();
					const digits = Number(/\d(?=\))/.exec(typeName)?.[0] ?? 0);
					let ours: string;
					let theirs: string;
					if (answer.code !== 0) {
						theirs = errorMessage(answer.text);
						ours = "no error";
						try {
							checkWindow("tumble", size.unit, size.count, digits);
						} catch (error) {
							ours = (error as Error).message;
						}
					} else {
						const [t, starts, ends] = readAnswer(answer.bytes) as [AnswerColumn, AnswerColumn, AnswerColumn];
						const found = windowsOf(t, size.unit, size.count, TimeZone.get(name));
						ours = `${show(found.starts)}\n${show(found.ends)}`;
						theirs = `${show(starts.column)}\n${show(ends.column)}`;
					}
					compared++;
					if (ours !== theirs) console.log(`tumble ${typeName} ${count} ${unit} ${name}\n  proton ${theirs}\n  here   ${ours}`);
				}
			}
		}
		console.log(`${compared} calls of tumble with 40 rows`);
	},
	/** `bool` stands for a number nearly everywhere. */
	async bools() {
		const flags = [constant("true"), constant("false"), randomColumn("bool", rows), randomColumn("nullable(bool)", rows)];
		const day = randomColumn("date", rows);
		const time = randomColumn("datetime", rows);
		const one = constant("1");
		for (const flag of flags) {
			for (const unit of ["second", "day", "week", "month", "year"]) {
				await compare(`add_${unit}s`, [time, flag]);
				await compare(`subtract_${unit}s`, [day, flag]);
			}
			for (const name of ["to_week", "to_year_week", "to_start_of_week", "to_day_of_week"]) await compare(name, [day, flag]);
			await compare("time_slots", [time, flag, one]);
			await compare("time_slots", [time, constant("1::uint32"), flag]);
			await compare("from_unixtime", [flag]);
			for (const format of ["%Y-%m-%d %H:%i:%S", "%s"]) await compare("from_unixtime", [flag, constant(quote(format))]);
			for (const name of ["make_date", "make_date32"]) {
				for (let i = 0; i < 3; i++) await compare(name, [one, one, one].with(i, flag));
				await compare(name, [constant("2000"), flag, flag]);
			}
			const start = [constant("2000"), one, one, one, one, one];
			for (let i = 0; i < 6; i++) await compare("make_datetime", start.with(i, flag));
			await compare("make_datetime64", [...start, flag]);
			await compare("make_datetime64", [...start, one, flag]);
			await compare("now64", [flag], { normalize: () => 0 });
			await compare("to_start_of_interval", [time, flag]);
		}
	},
	/** Numbers so large that the arithmetic wraps. */
	async shiftFar() {
		for (const unit of ["day", "week", "month", "quarter", "year", "hour", "second", "millisecond"]) {
			for (const name of [`add_${unit}s`, `subtract_${unit}s`]) {
				for (const moment of moments()) {
					await compare(name, [moment, randomColumn("int64", 40)]);
					for (const delta of ["nan", "18446744073709551615", "9223372036854775807", "-9223372036854775807"])
						await compare(name, [moment, constant(delta)]);
				}
			}
		}
	},
	async shift() {
		const units = "nanosecond microsecond millisecond second minute hour day week month quarter year".split(" ");
		const small = () =>
			column(
				"int64",
				Array.from({ length: rows }, () => String(random(2 * 10 ** random(9)) - 10 ** random(9))),
			);
		for (const unit of units) {
			for (const name of [`add_${unit}s`, `subtract_${unit}s`]) {
				for (const moment of moments()) {
					await compare(name, [moment, small()]);
					await compare(name, [moment, randomColumn(pick(["int8", "uint8", "int16", "uint32"]), rows)]);
					await compare(name, [moment, randomColumn("float32", 3)]);
					await compare(name, [moment, randomColumn("uint64", 3)]);
					for (const delta of ["1", "-1", "100000", "1.9", "-1.9"]) await compare(name, [moment, constant(delta)]);
				}
				await compare(name, [randomColumn("datetime", rows), small(), constant(quote(zone()))]);
				await compare(name, [constant(`'2020-01-31'::${pick(["date", "date32", "datetime", "datetime64(4)"])}`), small()]);
				await compare(name, [constant("'2020-01-31'::date"), constant("1"), constant("'UTC'")]);
				await compare(name, [constant("'2020-01-31'::date"), constant("'a'")]);
				await compare(name, [constant("1"), constant("1")]);
				await compare(name, [constant("1")]);
			}
		}
	},
};

const chosen = process.argv.slice(2);
for (const [name, run] of Object.entries(groups)) {
	if (chosen.length > 0 && !chosen.includes(name)) continue;
	console.log(name);
	await run();
}
comparer.report();
