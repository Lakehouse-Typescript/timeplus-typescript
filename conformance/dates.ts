/** Compares the functions of dates and times with a running Proton. Arguments: groups of functions to run, all if there are none. */
import "../src/functions/dates/index.ts";
import { type CompareOptions, column, constant, FunctionComparer, type Input, randomColumn } from "./functions.ts";
import { pick, quote, random } from "./random-values.ts";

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
	/** Numbers so large that the arithmetic wraps. */
	async shiftFar() {
		for (const unit of ["day", "week", "month", "quarter", "year", "hour", "second", "millisecond"]) {
			for (const name of [`add_${unit}s`, `subtract_${unit}s`]) {
				for (const moment of moments()) {
					await compare(name, [moment, randomColumn("int64", 40)]);
					for (const delta of ["nan", "1e30", "18446744073709551615", "9223372036854775807", "-9223372036854775807"])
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
