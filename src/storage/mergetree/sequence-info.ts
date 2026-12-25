import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";

/** Records of the log that one part has rows of. Several parts share a range if the records were for several partitions. */
export interface SequenceRange {
	readonly start: number;
	readonly end: number;
	/** Which of the parts of the range this is, and how many there are. */
	readonly index: number;
	readonly parts: number;
}

/** Name of a block that was inserted, and its time, so that the same block is not taken twice. */
export interface IdempotentKey {
	readonly time: number;
	readonly name: string;
}

/** Content of `sn.txt`: which records of the log are in a part. */
export interface SequenceInfo {
	readonly ranges: readonly SequenceRange[];
	readonly keys: readonly IdempotentKey[] | undefined;
}

export const isValidRange = ({ start, end, index, parts }: SequenceRange): boolean =>
	start >= 0 && start <= end && ((index >= 0 && index < parts) || (index === 0 && parts === 0));

const integer = (text: string, whole: string): number => {
	if (!/^-?\d+$/.test(text)) throw new DbError("INVALID_CONFIG_PARAMETER", `Invalid sequences ${whole}`);
	return Number(text);
};

function parseRange(text: string): SequenceRange {
	const fields = text.split(",");
	if (fields.length !== 4) throw new DbError("INVALID_CONFIG_PARAMETER", `Invalid sequences ${text}`);
	const [start, end, index, parts] = fields.map((field) => integer(field, text));
	return { start: start!, end: end!, index: index!, parts: parts! };
}

function parseKey(text: string): IdempotentKey {
	const comma = text.indexOf(",");
	if (comma < 0) throw new DbError("INVALID_CONFIG_PARAMETER", `Invalid idempotent key ${text}`);
	return { time: integer(text.slice(0, comma), text), name: text.slice(comma + 1) };
}

const splitList = (text: string): string[] => text.split(";").filter((item) => item !== "");

/** `text` is a byte string. */
export function parseSequenceInfo(text: string): SequenceInfo {
	const [version, ranges, keys] = text.split("\n");
	if (version !== "1" || !ranges?.startsWith("seqs:") || (keys && !keys.startsWith("keys:"))) {
		throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", "Cannot parse input: expected '1\\nseqs:' in sn.txt");
	}
	const found = keys ? splitList(keys.slice(5)) : [];
	return { ranges: splitList(ranges.slice(5)).map(parseRange), keys: found.length > 0 ? found.map(parseKey) : undefined };
}

/** Empty if there is nothing to write down, or if a range makes no sense. */
export function formatSequenceInfo({ ranges, keys }: SequenceInfo): string {
	if ((ranges.length === 0 && !keys?.length) || !ranges.every(isValidRange)) return "";
	const list = ranges.map(({ start, end, index, parts }) => `${start},${end},${index},${parts}`).join(";");
	return `1\nseqs:${list}${keys ? `\nkeys:${keys.map(({ time, name }) => `${time},${name}`).join(";")}` : ""}`;
}

export const compareRanges = (a: SequenceRange, b: SequenceRange): number => a.start - b.start || a.index - b.index;

const compareKeys = (a: IdempotentKey, b: IdempotentKey): number => a.time - b.time || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * What a part has that several ones are merged into. Ranges up to `committed` need not be kept, except for the last one, and
 * no more than `mostKeys` of the newest keys are.
 */
export function mergeSequenceInfo(all: readonly SequenceInfo[], committed: number, mostKeys: number): SequenceInfo | undefined {
	if (all.length === 0) return undefined;
	const ranges = all.flatMap((info) => info.ranges).sort(compareRanges);
	const kept = ranges.filter((range) => isValidRange(range) && range.end > committed);
	if (kept.length === 0 && ranges.length > 0) kept.push(ranges.at(-1)!);

	const sorted = all.flatMap((info) => info.keys ?? []).sort(compareKeys);
	const keys = sorted.filter((key, i) => i === 0 || compareKeys(key, sorted[i - 1]!) !== 0);
	return { ranges: kept, keys: keys.length > 0 ? keys.slice(Math.max(0, keys.length - mostKeys)) : undefined };
}

/** {@link mergeSequenceInfo} for the content of files. */
export function mergeSequences(files: readonly (Uint8Array | undefined)[], committed: number, mostKeys: number): Uint8Array | undefined {
	const infos = files.filter((bytes) => bytes !== undefined).map((bytes) => parseSequenceInfo(bytesToString(bytes)));
	const merged = mergeSequenceInfo(infos, committed, mostKeys);
	const text = merged && formatSequenceInfo(merged);
	return text ? stringToBytes(text) : undefined;
}
