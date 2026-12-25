import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { FunctionConfig } from "../../udf/config.ts";
import { errorClass, errorMessage } from "../error-text.ts";
import { checkSchema, type Json, type Schema, textOf } from "./json.ts";
import type { Answer, RestRequest } from "./request.ts";

/** `/v1/udfs`: functions of users. */

const schema: Schema = {
	required: { name: "string", type: "string", return_type: "string" },
	optional: { format: "string", command: "string", url: "string", auth_method: "string" },
};

export function getFunctions(request: RestRequest): Answer {
	const { userFunctions } = request.context.engine;
	const name = request.path.get("func") ?? "";
	if (name === "") return request.done({ data: userFunctions.all.map((one) => userFunctions.describe(one.name) as Json) });
	const found = userFunctions.describe(encodeUtf8(name));
	if (found) return request.done({ data: found as Json });
	return request.refuse("UNKNOWN_FUNCTION", `Failed to get function ${name}: error_code=46 error_message=UDF is not found`, 404);
}

export async function createFunction(request: RestRequest): Promise<Answer> {
	const { context } = request;
	const payload = await request.payload();
	const refusal = request.refuseIf(checkSchema(schema, payload));
	if (refusal) return refusal;
	const replace = payload.replace_if_exists === true;
	try {
		await context.engine.userFunctions.create(encodeUtf8(textOf(payload.name)), FunctionConfig.fromJson(payload), context, { replace });
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		return request.refuse(error.code, decodeUtf8(`${errorClass(error)}: ${errorMessage(error)}`));
	}
	return request.done();
}

export function dropFunction(request: RestRequest): Answer {
	const name = request.path.get("func") ?? "";
	if (name === "") return request.refuse("BAD_REQUEST_PARAMETER", "Missing UDF name");
	request.context.engine.userFunctions.remove(encodeUtf8(name));
	return request.done();
}
