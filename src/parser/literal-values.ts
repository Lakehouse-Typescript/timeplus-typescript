import type { ByteWriter } from "../common/bytes.ts";
import type { LiteralValue } from "./ast.ts";

/** The bytes of constants that go into hashes. */

/** Numbers of the types of constants, which also give their order. */
export const literalTypeNumbers: Readonly<Record<LiteralValue["type"], number>> = {
	null: 0,
	uint64: 1,
	int64: 2,
	float64: 3,
	uint128: 4,
	int128: 5,
	string: 16,
	array: 17,
	tuple: 18,
	decimal32: 19,
	decimal64: 20,
	decimal128: 21,
	decimal256: 23,
	uint256: 24,
	int256: 25,
	map: 26,
	uuid: 27,
	bool: 28,
	ipv4: 30,
	ipv6: 31,
};

/** Bytes of a number, if it is not 8. */
const sizes: Partial<Record<LiteralValue["type"], number>> = {
	uint128: 16,
	int128: 16,
	uint256: 32,
	int256: 32,
	decimal32: 4,
	decimal128: 16,
	decimal256: 32,
	uuid: 16,
	ipv4: 4,
};

export function writeLiteral(out: ByteWriter, literal: LiteralValue): void {
	out.u8(literalTypeNumbers[literal.type]);
	switch (literal.type) {
		case "null":
			break;
		case "bool":
			out.u8(literal.value ? 1 : 0);
			break;
		case "float64":
			out.f64(literal.value);
			break;
		case "string":
			out.u64(BigInt(literal.value.length));
			out.text(literal.value);
			break;
		case "ipv6":
			out.text(literal.value);
			break;
		case "array":
		case "tuple":
			out.u64(BigInt(literal.value.length));
			for (const item of literal.value) writeLiteral(out, item);
			break;
		case "map":
			out.u64(BigInt(literal.value.length));
			for (const value of literal.value) writeLiteral(out, { type: "tuple", value });
			break;
		default: {
			const size = sizes[literal.type] ?? 8;
			const value = BigInt(literal.value);
			if (size === 4) out.u32(Number(BigInt.asUintN(32, value)));
			else for (let i = 0; i < size; i += 8) out.u64(BigInt.asUintN(64, value >> BigInt(8 * i)));
		}
	}
}
