/** Functions of the text of queries: `normalize_query` and `normalized_query_hash`. */
import { ColumnVector, StringBuilder } from "../../columns/index.ts";
import { bytesToString } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { normalizedQueryHash, normalizeQuery } from "../../parser/normalize-query.ts";
import { types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { illegalType } from "../function.ts";
import { textsOf, textToText } from "./texts.ts";

for (const keepNames of [false, true]) {
	const suffix = keepNames ? "_keep_names" : "";
	register(
		textToText(
			`normalize_query${suffix}`,
			(column) => {
				const { chars, offsets } = textsOf(column);
				const result = new StringBuilder(offsets.length - 1, chars.length);
				for (let row = 1; row < offsets.length; row++) {
					result.append(normalizeQuery(bytesToString(chars, offsets[row - 1]!, offsets[row]!), keepNames));
				}
				return result.finish();
			},
			{
				onFixedString() {
					throw new DbError("ILLEGAL_COLUMN", "Cannot apply function normalizeQuery to fixed string.");
				},
			},
		),
	);
	const name = `normalized_query_hash${suffix}`;
	register({
		name,
		arity: 1,
		dynamicResult: types.uint64,
		returnType([arg]) {
			if (arg!.type.id !== "string") illegalType({ name }, arg!.type);
			return types.uint64;
		},
		execute([arg], _resultType, rows) {
			const { chars, offsets } = textsOf(arg!.column);
			const result = new BigUint64Array(rows);
			for (let row = 0; row < rows; row++) {
				result[row] = normalizedQueryHash(bytesToString(chars, offsets[row]!, offsets[row + 1]!), keepNames);
			}
			return new ColumnVector("u64", result);
		},
	});
}
