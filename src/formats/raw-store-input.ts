import type { StringBuilder } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { Regex, RegexError } from "../common/regex/index.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { JsonDocument, JsonKind } from "../serialization/json-document.ts";
import { skipSpaces, tryByte } from "../serialization/read-text.ts";
import type { InputParams } from "./input-format.ts";
import { JsonEachRowInput } from "./json-input.ts";
import { expectArrayEnd, semicolon } from "./json-parts.ts";

const rawColumn = "_raw";
const timeColumn = "_tp_time";

/** Forms of times that are looked for in events if nothing says where they are. */
const usualTimes = [
	"(\\d{8}T(\\d{2}(\\d{4}(\\.\\d+)?)?)?(([+-]\\d\\d(:?\\d\\d)?)|Z)?)",
	"(\\d{8}(\\d{6})?(\\.\\d+)?(([+-]\\d\\d(:?\\d\\d)?)|Z)?)",
	"(\\d{4}-\\d\\d(-\\d\\d([ T]\\d\\d(:\\d\\d(:\\d\\d(\\.\\d+)?)?)?)?)?(([+-]\\d\\d(:?\\d\\d)?)|Z)?)",
];
const mostScanned = 500;

function compileRule(rule: string): Regex {
	try {
		return new Regex(rule);
	} catch (error) {
		if (!(error instanceof RegexError)) throw error;
		throw new DbError(
			"CANNOT_COMPILE_REGEXP",
			`Cannot compile re2: ${rule} for http handling rule, error: ${error.message}. Look at https://github.com/google/re2/wiki/Syntax for reference.`,
		);
	}
}

/** Follows a path such as `a.b[0].c` through a JSON text; gives the value as text, or nothing. */
function valueAt(document: JsonDocument, path: string): string {
	let at = 0;
	for (const step of path.split(".")) {
		const name = step.replace(/\[.*$/, "");
		if (name !== "") {
			if (document.kind(at) !== JsonKind.object) return "";
			const member = document.members(at).findLast(([key]) => key === name);
			if (!member) return "";
			at = member[1];
		}
		for (const [, index] of step.matchAll(/\[(\d+)\]/g)) {
			if (document.kind(at) !== JsonKind.array) return "";
			const element = document.elements(at)[Number(index)];
			if (element === undefined) return "";
			at = element;
		}
	}
	const kind = document.kind(at);
	if (kind === JsonKind.string) return document.string(at);
	if (document.isNumber(at)) return String(kind === JsonKind.double ? document.number(at) : document.integer(at));
	if (kind === JsonKind.true) return "true";
	return kind === JsonKind.false ? "false" : "";
}

/** Rows with an event in `_raw`, whose time is taken out of it if there is none in `_tp_time`. */
export class RawStoreInput extends JsonEachRowInput {
	readonly #raw: number;
	readonly #time: number;
	readonly #document = new JsonDocument();
	#regex: Regex | undefined;
	/** The group of the expression that has the time. */
	#group = 0;
	/** The usual forms were tried already. */
	#hasTried = false;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		const { timeExtractionType: type, timeExtractionRule: rule } = settings.rawstore;
		const wrong = (message: string): never => {
			throw new DbError("UNRECOGNIZED_ARGUMENTS", message);
		};
		if (type !== "" && type !== "json_path" && type !== "regex") {
			wrong(`time_extraction_type should be either 'json' or 'regex' ${type} is not supported.`);
		}
		if (type === "regex") {
			this.#regex = compileRule(rule);
			this.#group = this.#regex.names.indexOf(timeColumn) + 1;
			if (this.#group === 0) wrong(`No '${timeColumn}' group defined in 'time_extraction_rule': ${rule}`);
		} else if (type === "json_path" && rule === "") wrong("'time_extraction_rule' is empty");
		this.#raw = header.findIndex(({ name }) => name === rawColumn);
		this.#time = header.findIndex(({ name }) => name === timeColumn);
		if (this.#raw < 0 || this.#time < 0) {
			wrong(`It is suitable for RawStoreFormat, either '${rawColumn}' or '${timeColumn}' is missing`);
		}
	}

	protected override readSuffix(): void {
		const { input } = this;
		skipSpaces(input);
		if (this.isInBrackets) {
			expectArrayEnd(input);
			skipSpaces(input);
		}
		tryByte(input, semicolon);
	}

	protected override endRow(): void {
		if (this.seen[this.#time] !== 0) return;
		if (this.seen[this.#raw] === 0) throw new DbError("LOGICAL_ERROR", "Logical error: no _raw column in the input data");
		if (this.header[this.#raw]!.type.id !== "string") throw new DbError("INCORRECT_DATA", "_raw column is not String type");
		const { chars, offsets, size } = this.cells[this.#raw]!.builder as StringBuilder;
		const start = offsets[size - 1]!;
		const end = offsets[size]!;
		const time = this.#findTime(chars, start, end);
		if (time === undefined) return;
		const cell = this.cells[this.#time]!;
		cell.serialization.readText("json", new ByteReader(stringToBytes(`"${time}"`)), cell.builder, this.settings);
		this.seen[this.#time] = 1;
	}

	#findTime(chars: Uint8Array, start: number, end: number): string | undefined {
		const { timeExtractionType: type, timeExtractionRule: rule } = this.settings.rawstore;
		if (type === "json_path") {
			if (!this.#document.parse(chars, start, end)) {
				throw new DbError("INCORRECT_DATA", "parse _raw field as JSON failed, inner exception is: JSON Exception");
			}
			const time = valueAt(this.#document, rule);
			if (time === "") throw new DbError("INCORRECT_DATA", `extract _time from _raw failed with rule: ${rule}`);
			return time;
		}
		const slots = new Int32Array(2 * (this.#group + 1));
		const textOf = (group: number): string => (slots[2 * group]! < 0 ? "" : bytesToString(chars, slots[2 * group]!, slots[2 * group + 1]!));
		if (type === "regex") {
			if (!this.#regex!.find(chars, start, end, start, slots)) {
				const text = bytesToString(chars, start, end);
				throw new DbError("INCORRECT_DATA", `Cannot extract _time from '${text}', time_extraction_rule: ${rule}`);
			}
			return textOf(this.#group);
		}
		const last = Math.min(end, start + mostScanned);
		if (this.#regex) return this.#regex.find(chars, start, last, start, slots) ? textOf(0) : undefined;
		if (this.#hasTried) return undefined;
		this.#hasTried = true;
		for (const form of usualTimes) {
			const regex = new Regex(form);
			if (!regex.find(chars, start, last, start, slots)) continue;
			this.#regex = regex;
			return textOf(0);
		}
		return undefined;
	}
}
