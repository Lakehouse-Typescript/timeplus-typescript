import { type Column, ColumnFixedString, ColumnNullable, ColumnString, ColumnVector } from "../../columns/index.ts";
import { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { readIpv4, readIpv6 } from "../../serialization/quoted.ts";
import { type OnBadText, textsOf } from "./convert-text.ts";

/** Reads ip addresses the way of casts and of functions like `ipv4_string_to_num`, which stop at a zero byte. */

/** Calls `read` with the text of each row that is not skipped, and gives 1 for rows for which that fails. */
function readEach(
	column: Column,
	rows: number,
	skip: Uint8Array | undefined,
	read: (input: ByteReader, row: number) => boolean,
): Uint8Array {
	const { chars, start, end } = textsOf(column);
	const bad = new Uint8Array(rows);
	const input = new ByteReader(chars);
	for (let row = 0; row < rows; row++) {
		if (skip && skip[row] !== 0) {
			bad[row] = 1;
			continue;
		}
		const from = start(row);
		const to = end(row);
		const zero = chars.indexOf(0, from);
		input.position = from;
		input.end = zero >= 0 && zero < to ? zero : to;
		if (!read(input, row)) bad[row] = skip ? 2 : 1;
	}
	return bad;
}

function finish(values: Column, bad: Uint8Array, skip: Uint8Array | undefined, onBad: OnBadText, error: () => DbError): Column {
	if (onBad === "null")
		return new ColumnNullable(
			values,
			bad.map((mark) => (mark === 0 ? 0 : 1)),
		);
	if (onBad === "throw" && bad.includes(skip ? 2 : 1)) throw error();
	return values;
}

/** Strings into `ipv4`. */
export function textsToIpv4(column: Column, rows: number, onBad: OnBadText, skip?: Uint8Array): Column {
	if (!(column instanceof ColumnString)) {
		const name = column instanceof ColumnFixedString ? `fixed_string(${column.width})` : column.kind;
		throw new DbError("ILLEGAL_COLUMN", `Illegal column type ${name}. Expected String.`);
	}
	const data = new Uint32Array(rows);
	const bad = readEach(column, rows, skip, (input, row) => {
		const address = readIpv4(input);
		if (address === undefined || !input.atEnd) return false;
		data[row] = address;
		return true;
	});
	return finish(new ColumnVector("u32", data), bad, skip, onBad, () => new DbError("CANNOT_PARSE_IPV4", "Invalid ipv4 value"));
}

/** Strings into the 16 bytes of `ipv6`. An ipv4 address becomes `::ffff:a.b.c.d`, and 16 fixed bytes are an address already. */
export function textsToIpv6(column: Column, rows: number, onBad: OnBadText, skip?: Uint8Array): Column {
	if (column instanceof ColumnFixedString && column.width === 16) {
		return onBad === "null" ? new ColumnNullable(column, skip ?? new Uint8Array(rows)) : column;
	}
	const data = new Uint8Array(rows * 16);
	const bad = readEach(column, rows, skip, (input, row) => {
		const start = input.position;
		const target = data.subarray(row * 16, row * 16 + 16);
		const address = readIpv4(input);
		if (address !== undefined && input.atEnd) {
			target.set([255, 255, address >>> 24, address >>> 16, address >>> 8, address], 10);
			return true;
		}
		input.position = start;
		if (readIpv6(input, target) && input.atEnd) return true;
		target.fill(0);
		return false;
	});
	return finish(new ColumnFixedString(16, data), bad, skip, onBad, () => new DbError("CANNOT_PARSE_IPV6", "Invalid ipv6 value"));
}
