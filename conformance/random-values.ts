/** Random values of any type as SQL literals, with the ends of the range and other odd ones more often than chance has them. */
import { decodeUtf8 } from "../src/common/bstr.ts";
import {
	ArrayType,
	type DataType,
	DateTime64Type,
	DecimalType,
	EnumType,
	FixedStringType,
	IntegerType,
	LowCardinalityType,
	MapType,
	NullableType,
	parseType,
	TupleType,
} from "../src/types/index.ts";

export const random = (limit: number): number => Math.floor(Math.random() * limit);
export const pick = <T>(list: ArrayLike<T>): T => list[random(list.length)]!;
export const quote = (text: string): string => `'${text.replace(/[\\']/g, "\\$&").replaceAll("\0", "\\0")}'`;

function randomBig(bits: number, signed: boolean): bigint {
	// Few bits as often as many
	const used = 1 + random(signed ? bits - 1 : bits);
	let value = 0n;
	for (let i = 0; i < used; i += 30) value = (value << 30n) | BigInt(random(2 ** 30));
	value = BigInt.asUintN(used, value);
	return signed && Math.random() < 0.4 ? -value : value;
}

function randomInteger(bits: number, signed: boolean): string {
	const limit = signed ? 1n << BigInt(bits - 1) : 1n << BigInt(bits);
	const odd = [0n, 1n, 2n, 10n, limit - 1n, limit - 2n, ...(signed ? [-1n, -limit, 1n - limit] : [])];
	const text = String(Math.random() < 0.3 ? pick(odd) : randomBig(bits, signed));
	// Larger ones would become floats on their way.
	return bits > 64 ? `'${text}'` : text;
}

function randomFloat(): string {
	const odd = ["0", "-0.", "1", "-1", "0.5", "-0.5", "1.5", "2.5", "1e-10", "1e10", "1e20", "-1e20", "nan", "inf", "-inf", "123456789.125"];
	if (Math.random() < 0.35) return pick(odd);
	return String((Math.random() * 2 - 1) * 10 ** (random(20) - 6));
}

const words = [
	"",
	"a",
	"abc",
	"Hello, World!",
	"0",
	"-1",
	"1.5",
	" x ",
	"NULL",
	"été",
	"漢字",
	"a'b\\c",
	"a\tb\nc",
	"\0",
	"AbC aBc",
	"2020-01-02",
];

function randomText(): string {
	if (Math.random() < 0.5) return pick(words);
	const letters = pick(["abcABC", "0123456789", "ab c.,;:/", "äß漢🙂x"]);
	return Array.from({ length: random(12) }, () => pick([...letters])).join("");
}

const two = (value: number) => String(value).padStart(2, "0");

function dateText(day: number): string {
	return new Date(day * 86400000).toISOString().slice(0, 10);
}

const firstDay = -25567;
const lastDay = 120529;

function randomDay(least: number, most: number): number {
	const odd = [least, least + 1, most, most - 1, 0, 1, 365, 10956, 18321, 19723];
	return Math.random() < 0.25 ? pick(odd.filter((day) => day >= least && day <= most)) : least + random(most - least + 1);
}

function randomClock(): string {
	if (Math.random() < 0.3) return pick(["00:00:00", "23:59:59", "12:00:00", "02:30:00", "00:30:00", "01:59:59"]);
	return `${two(random(24))}:${two(random(60))}:${two(random(60))}`;
}

/** One value of a type as an SQL literal. */
export function randomLiteral(type: DataType): string {
	if (type instanceof NullableType) return Math.random() < 0.2 ? "NULL" : randomLiteral(type.nested);
	if (type instanceof LowCardinalityType) return randomLiteral(type.nested);
	if (type instanceof IntegerType) return randomInteger(type.bits, type.signed);
	if (type instanceof DecimalType) {
		// Proton reads no more than 38 digits here.
		const digits = String(randomBig(255, false)).slice(0, 1 + random(Math.min(type.precision, 38)));
		const padded = digits.padStart(type.scale + 1, "0");
		const whole = padded.slice(0, padded.length - type.scale);
		return `'${Math.random() < 0.4 ? "-" : ""}${whole}${type.scale > 0 ? `.${padded.slice(whole.length)}` : ""}'`;
	}
	if (type instanceof ArrayType) return `[${Array.from({ length: random(5) }, () => randomLiteral(type.nested)).join()}]`;
	if (type instanceof MapType) {
		const keys = [...new Set(Array.from({ length: random(4) }, () => randomLiteral(type.key)))];
		return `{${keys.map((key) => `${key}:${randomLiteral(type.value)}`).join()}}`;
	}
	if (type instanceof TupleType) return `(${type.elements.map(randomLiteral).join()}${type.elements.length === 1 ? "," : ""})`;
	if (type instanceof EnumType) return quote(decodeUtf8(pick(type.values)[0]));
	if (type instanceof FixedStringType) {
		return quote(Array.from({ length: random(type.width + 1) }, () => pick("abcxyz019 ")).join(""));
	}
	if (type instanceof DateTime64Type) {
		const most = type.scale === 9 ? 106750 : lastDay;
		const fraction = type.scale > 0 ? `.${Array.from({ length: type.scale }, () => random(10)).join("")}` : "";
		return `'${dateText(randomDay(firstDay, most))} ${randomClock()}${Math.random() < 0.2 ? "" : fraction}'`;
	}
	switch (type.id) {
		case "bool":
			return pick(["true", "false"]);
		case "float32": {
			const text = randomFloat();
			return /^-?[\d.e+-]+$/.test(text) && Number(text) !== 0 ? String(Math.fround(Number(text))) : text;
		}
		case "float64":
			return randomFloat();
		case "date":
			return quote(dateText(randomDay(0, 65535)));
		case "date32":
			return quote(dateText(randomDay(firstDay, lastDay)));
		case "datetime":
			return Math.random() < 0.2 ? pick(["0", "1", "4294967295", "2147483648"]) : String(random(2 ** 32));
		case "string":
			return quote(randomText());
		case "uuid":
			return `'${Math.random() < 0.1 ? "00000000-0000-0000-0000-000000000000" : crypto.randomUUID()}'`;
		case "ipv4":
			return `'${Array.from({ length: 4 }, () => pick([0, 1, 127, 255, random(256)])).join(".")}'`;
		case "ipv6":
			return `'${pick(["::", "::1", "2001:db8::", "::ffff:"])}${pick(["", "1", "ff"])}'`.replace("ffff:'", "ffff:1.2.3.4'");
		default:
			throw new Error(`No random values of type ${type.name}`);
	}
}

/** Random values of a type given by its name. */
export function randomLiterals(type: string, count: number): string[] {
	const parsed = parseType(type);
	return Array.from({ length: count }, () => randomLiteral(parsed));
}
