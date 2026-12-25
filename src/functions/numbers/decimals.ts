/** `multiply_decimal` and `divide_decimal`, which compute with as many digits as it takes and give the wanted scale. */
import { DbError } from "../../common/errors.ts";
import { DecimalType, isDecimal } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { bigintReader, runBigints } from "../core/numbers.ts";
import type { FunctionDefinition } from "../function.ts";

const maxScale = 76;
const powers = Array.from({ length: 3 * maxScale + 1 }, (_, i) => 10n ** BigInt(i));

type Operation = (a: bigint, b: bigint, scaleA: number, scaleB: number, scale: number) => bigint;

/** Moves the point: digits after it are added or cut off. */
const rescale = (value: bigint, digits: number) => (digits >= 0 ? value * powers[digits]! : value / powers[-digits]!);

const multiply: Operation = (a, b, scaleA, scaleB, scale) => rescale(a * b, scale - scaleA - scaleB);

const divide: Operation = (a, b, scaleA, scaleB, scale) => {
	if (b === 0n) throw new DbError("ILLEGAL_DIVISION", "Division by zero");
	const dividend = rescale(a, scaleB + scale - scaleA);
	// The long division of Proton gives zero for dividends of one digit.
	return dividend > -10n && dividend < 10n ? 0n : dividend / b;
};

function decimalFunction(name: string, operation: Operation): FunctionDefinition {
	return {
		name,
		cheap: true,
		constantArguments: [2],
		returnType(args) {
			if (args.length !== 2 && args.length !== 3) {
				throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Number of arguments for function ${name} does not match: 2 or 3 expected`);
			}
			const [left, right, digits] = args.map(({ type }) => type);
			if (!isDecimal(left!) || !isDecimal(right!)) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Arguments for ${name} function must be decimal`);
			}
			let scale = Math.max(left.scale, right.scale);
			if (digits) {
				if (digits.id !== "uint8") {
					throw new DbError(
						"ILLEGAL_TYPE_OF_ARGUMENT",
						`Illegal type ${digits.name} of third argument of function ${name}. Should be constant uint8 from range[0, 76]`,
					);
				}
				if (!args[2]!.constant) {
					throw new DbError("ILLEGAL_COLUMN", `Illegal column of third argument of function ${name}. Should be constant uint8`);
				}
				scale = args[2]!.constant.get(0) as number;
			}
			if (scale > maxScale) {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal value of third argument of function ${name}: must be integer in range [0, 76]`,
				);
			}
			return DecimalType.widest("decimal256", scale);
		},
		execute([left, right], resultType, rows) {
			const [readA, readB] = [bigintReader(left!.column), bigintReader(right!.column)];
			const [scaleA, scaleB, scale] = [left!.type, right!.type, resultType].map((type) => (type as DecimalType).scale) as [
				number,
				number,
				number,
			];
			const limit = powers[maxScale]!;
			return runBigints(
				(row) => {
					const result = operation(readA(row), readB(row), scaleA, scaleB, scale);
					if (result >= limit || result <= -limit) {
						throw new DbError("DECIMAL_OVERFLOW", "Numeric overflow: result bigger that decimal256");
					}
					return result;
				},
				"i256",
				rows,
			);
		},
	};
}

register(decimalFunction("multiply_decimal", multiply), decimalFunction("divide_decimal", divide));
