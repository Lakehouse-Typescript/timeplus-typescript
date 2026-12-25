import assert from "node:assert/strict";
import { test } from "node:test";
import { runLocally } from "../../conformance/local.ts";
import { bytesToString } from "../../src/common/bstr.ts";
import { DbError } from "../../src/common/errors.ts";

/** Calls with the type and the text of their results, or the code and the text of the error, all from a real Proton. */
const cases: Record<string, readonly (readonly [call: string, type: string, result: string])[]> = {
	"functions of one number": [
		["negate(5::uint8)", "int16", "-5"],
		["negate(-128::int8)", "int8", "-128"],
		["-(1.5::decimal(9, 2))", "decimal(9, 2)", "-1.5"],
		["abs(-128::int8)", "uint8", "128"],
		["abs(-1.5::decimal(9, 2))", "decimal(9, 2)", "1.5"],
		["abs('1')", "ILLEGAL_TYPE_OF_ARGUMENT", "Illegal type string of argument of function abs"],
		["sign(-0.5)", "int8", "-1"],
		["sign(0::uint8)", "int8", "0"],
		["bit_not(5::uint8)", "uint8", "250"],
		["bit_count(-1::int16)", "uint8", "16"],
		["bit_count(255::uint256)", "uint8", "8"],
		["round_to_exp2(1000)", "uint16", "512"],
		["factorial(10)", "uint64", "3628800"],
		["factorial(21)", "BAD_ARGUMENTS", "The maximum value for the input argument of function factorial is 20"],
		["int_exp2(10)", "uint64", "1024"],
		["int_exp10(19)", "uint64", "10000000000000000000"],
		["round_age(40)", "uint8", "35"],
		["round_duration(100)", "uint16", "60"],
		["negate((1, 2))", "UNKNOWN_FUNCTION", "Unknown function tupleNegate. Maybe you meant: ['tuple_negate']"],
	],
	rounding: [
		["round(2.5)", "float64", "2"],
		["round(3.5)", "float64", "4"],
		["round(-2.345, 2)", "float64", "-2.35"],
		["round(1234.5678, -2)", "float64", "1200"],
		["round(1250, -2)", "uint16", "1300"],
		["round_bankers(2.5::decimal(9, 1))", "decimal(9, 1)", "2"],
		["round(2.5::decimal(9, 1))", "decimal(9, 1)", "3"],
		["round(1.255::decimal(9, 3), 2)", "decimal(9, 3)", "1.26"],
		["floor(-1.5)", "float64", "-2"],
		["ceil(1.2345, 3)", "float64", "1.235"],
		["trunc(-1.2345::decimal(18, 4), 3)", "decimal(18, 4)", "-1.234"],
		["floor(12345, -3)", "uint16", "12000"],
		["round(1.5, 1000)", "float64", "1.5"],
		["round_down(3.5, [1, 2, 3, 4])", "float64", "3"],
		["round_down(3.5, [])", "ILLEGAL_TYPE_OF_ARGUMENT", "Elements of array of second argument of function round_down must be numeric type"],
		["round('1')", "ILLEGAL_TYPE_OF_ARGUMENT", "Illegal type string of argument of function round"],
	],
	mathematics: [
		["exp(1)", "float64", "2.718281828459045"],
		["exp(-745.13)", "float64", "5e-324"],
		["exp(to_float32(0.1))", "float64", "1.1051709197224806"],
		["exp2(0.3)", "float64", "1.2311444133449163"],
		["exp10(-3)", "float64", "0.001"],
		["exp10(2.5)", "float64", "316.2277660168379"],
		["log(10)", "float64", "2.302585092994046"],
		["ln(0)", "float64", "-inf"],
		["log(-1)", "float64", "nan"],
		["log2(3)", "float64", "1.584962500721156"],
		["log10(1000)", "float64", "3"],
		["log1p(1e-10)", "float64", "9.999999999500001e-11"],
		["sqrt(2::decimal(9, 2))", "float64", "1.4142135623730951"],
		["sqrt(null)", "nullable(nothing)", "\\N"],
		["pow(2, 0.5)", "float64", "1.4142135623730951"],
		["power(-8, 3)", "float64", "-512"],
		["pow(0.1, 20)", "float64", "1.0000000000000011e-20"],
		["sin(100000000000000000000000)", "float64", "-0.3240539376430033"],
		["cos(1)", "float64", "0.5403023058681398"],
		["tan(1.5707963267948966)", "float64", "16331239353195370"],
		["asin(0.6)", "float64", "0.6435011087932844"],
		["acos(-0.75)", "float64", "2.4188584057763776"],
		["atan(3)", "float64", "1.2490457723982544"],
		["atan2(-1, -2)", "float64", "-2.677945044588987"],
		["hypot(3, 4)", "float64", "5"],
		["sinh(0.7)", "float64", "0.7585837018395334"],
		["cosh(-3)", "float64", "10.067661995777765"],
		["tanh(0.001)", "float64", "0.000999999666666751"],
		["asinh(5)", "float64", "2.3124383412727525"],
		["acosh(1.5)", "float64", "0.9624236501192069"],
		["atanh(0.9)", "float64", "1.4722194895832204"],
		["sigmoid(-2)", "float64", "0.11920292202211755"],
		["erf(0.5)", "float64", "0.5204998778130465"],
		["erfc(3)", "float64", "0.000022090496998585438"],
		["lgamma(100.5)", "float64", "361.4355404677776"],
		["lgamma(-1)", "float64", "37.78343889855838"],
		["tgamma(5)", "float64", "24"],
		["tgamma(-inf)", "float64", "nan"],
		["degrees(1)", "float64", "57.29577951308232"],
		["radians(180)", "float64", "3.141592653589793"],
		["pi()", "float64", "3.141592653589793"],
		["e()", "float64", "2.718281828459045"],
		["exp('1')", "ILLEGAL_TYPE_OF_ARGUMENT", "Illegal type string of argument of function exp"],
		["pow(1::decimal(9, 2), 2)", "ILLEGAL_TYPE_OF_ARGUMENT", "Illegal type decimal(9, 2) of argument of function pow"],
		["pow(1::int128, 2)", "ILLEGAL_TYPE_OF_ARGUMENT", "Illegal type int128 of argument of function pow"],
		["sin()", "NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Number of arguments for function sin doesn't match: passed 0, should be 1"],
	],
	bits: [
		["bit_and(12, 10)", "uint8", "8"],
		["bit_or(-1::int8, 5::uint32)", "int32", "-1"],
		["hex(bit_xor('ab'::fixed_string(2), 'zz'::fixed_string(2)))", "string", "1B18"],
		["bit_and(1.5, 1)", "ILLEGAL_TYPE_OF_ARGUMENT", "Illegal types float64 and uint8 of arguments of function bit_and"],
		[
			"bit_and((-5)::int256, 340282366920938463463374607431768211455::uint128)",
			"CANNOT_PARSE_TEXT",
			"Cannot parse string '(-5)' as int256: parsing error at begin of string",
		],
		["bit_shift_left(1::uint8, 7)", "uint8", "128"],
		["bit_shift_left(200::uint8, 1)", "uint8", "144"],
		["bit_shift_left(1, 40)", "uint8", "0"],
		["bit_shift_left(1::int64, 40)", "int64", "1099511627776"],
		["bit_shift_left(-3::int128, 70)", "int128", "-3541774862152233910272"],
		["hex(bit_shift_left('Hello', 4))", "string", "048656C6C6F0"],
		["hex(bit_shift_left('Hello'::fixed_string(5), 12))", "string", "56C6C6F000"],
		["bit_shift_right(-128::int8, 3)", "int8", "-16"],
		["bit_shift_right(-128::int64, 3)", "int64", "-16"],
		["hex(bit_shift_right('Hello', 4))", "string", "048656C6C6"],
		["hex(bit_shift_right('Hello'::fixed_string(5), 12))", "string", "00048656C6"],
		["hex(bit_shift_right('Hello', 40))", "string", ""],
		["bit_shift_right(1, 1::uint128)", "NOT_IMPLEMENTED", "bit_shift_right is not implemented for big integers as second argument"],
		["bit_rotate_left(129::uint8, 1)", "uint8", "3"],
		["bit_rotate_left(-128::int8, 1)", "int8", "-1"],
		["bit_rotate_right(1::uint64, 1)", "uint64", "9223372036854775808"],
		["bit_rotate_right(1::uint256, 1)", "NOT_IMPLEMENTED", "Bit rotate is not implemented for big integers"],
		["bit_test(5, 2)", "uint8", "1"],
		["bit_test(-1::int64, 63)", "uint8", "1"],
		["bit_test_all(7, 0, 1, 2)", "uint8", "1"],
		["bit_test_all(5, 0, 1, 2)", "uint8", "0"],
		["bit_test_any(4, 0, 1, 200)", "uint8", "0"],
		["bit_test_any(4, 1::int8)", "ILLEGAL_TYPE_OF_ARGUMENT", "Illegal type int8 of 1 argument of function bit_test_any"],
		[
			"bit_test_any(4)",
			"TOO_FEW_ARGUMENTS_FOR_FUNCTION",
			"Number of arguments for function bit_test_any doesn't match: passed 1, should be at least 2",
		],
		["bit_hamming_distance(-1::int8, 0)", "uint8", "64"],
		["bit_hamming_distance(1.5, 3.7)", "uint8", "1"],
		["hex(bit_slice('Hello', 1, 8))", "string", "48"],
		["hex(bit_slice('Hello', 5))", "string", "8656C6C6F0"],
		["hex(bit_slice('Hello', -10, 6))", "string", "18"],
		["hex(bit_slice('Hello', 3, -9))", "string", "2195B1B0"],
		["bit_slice(materialize('Hello'), 0)", "ZERO_ARRAY_OR_TUPLE_INDEX", "Indices in strings are 1-based"],
		["__bit_bool_mask_and(3, 2)", "uint8", "2"],
		["__bit_bool_mask_or(3, 2::int8)", "BAD_ARGUMENTS", "It's a bug! Only uint8 type is supported by __bitBoolMaskOr"],
	],
};

async function run(call: string): Promise<[string, string]> {
	try {
		const answer = bytesToString(await runLocally(`SELECT ${call} AS x`, "TabSeparatedRawWithNamesAndTypes"));
		const [, type, value] = answer.split("\n") as [string, string, string];
		return [type, value];
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		return [error.codeName, error.message.replace(/: While [\s\S]*$/, "")];
	}
}

for (const [subject, calls] of Object.entries(cases)) {
	test(subject, async () => {
		for (const [call, type, result] of calls) {
			assert.deepEqual([call, ...(await run(call))], [call, type, result]);
		}
	});
}
