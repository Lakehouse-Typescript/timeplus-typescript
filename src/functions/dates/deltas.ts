import type { Column, ColumnConst, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import type { Argument } from "../function.ts";

/** Whole numbers of 64 bits, one for each row or one for all. */
export class Deltas {
	/** Low and high 32 bits of each number. */
	readonly words: Int32Array;
	/** 0 if there is just one number, and else 2. */
	readonly step: 0 | 2;

	constructor(words: Int32Array, constant: boolean) {
		this.words = words;
		this.step = constant ? 0 : 2;
	}

	/** The number as a double, which is not exact beyond 53 bits. */
	number(row: number): number {
		const at = row * this.step;
		return this.words[at + 1]! * 0x1_0000_0000 + (this.words[at]! >>> 0);
	}

	low(row: number): number {
		return this.words[row * this.step]!;
	}

	big(row: number): bigint {
		const at = row * this.step;
		return (BigInt(this.words[at + 1]!) << 32n) | BigInt(this.words[at]! >>> 0);
	}

	negated(): Deltas {
		const words = new Int32Array(this.words.length);
		for (let at = 0; at < words.length; at += 2) {
			const low = this.words[at]!;
			words[at] = -low;
			words[at + 1] = low === 0 ? -this.words[at + 1]! : ~this.words[at + 1]!;
		}
		return new Deltas(words, this.step === 0);
	}
}

function overflow(): never {
	throw new DbError("DECIMAL_OVERFLOW", "Numeric overflow");
}

const limit = 2 ** 63;

/**
 * Reads a column of numbers as whole numbers. Those that do not fit into 64 bits are an error, except if there is one constant for a column of
 * dates: then they become the least number, or, if unsigned, negative.
 */
export function readDeltas(arg: Argument, lenient: boolean): Deltas {
	const constant = arg.column.isConst;
	const column = (constant ? (arg.column as ColumnConst).data : arg.column) as ColumnVector;
	const { data, kind } = column;
	if (kind === "i64" || kind === "u64") {
		const { words } = column;
		if (kind === "u64" && !lenient) for (let at = 1; at < words.length; at += 2) if (words[at]! < 0) overflow();
		return new Deltas(words, constant);
	}
	const values = data as Float64Array;
	const words = new Int32Array(values.length * 2);
	const float = kind === "f32" || kind === "f64";
	for (let row = 0; row < values.length; row++) {
		let value = values[row]!;
		if (float) {
			if (!(value >= -limit && value < limit)) {
				if (!lenient && !Number.isNaN(value)) overflow();
				value = -limit;
			}
			value = Math.trunc(value);
		}
		words[2 * row] = value;
		words[2 * row + 1] = Math.floor(value / 0x1_0000_0000);
	}
	return new Deltas(words, constant);
}

/** The numbers of a column of intervals or other 64-bit numbers. */
export function deltasOf(column: Column): Deltas {
	return new Deltas(((column.isConst ? (column as ColumnConst).data : column) as ColumnVector).words, column.isConst);
}
