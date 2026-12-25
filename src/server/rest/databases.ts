import { decodeUtf8 } from "../../common/bstr.ts";
import { checkSchema, textOf } from "./json.ts";
import type { Answer, RestRequest } from "./request.ts";

/** `/v1/ddl/databases` */

export async function listDatabases(request: RestRequest): Promise<Answer> {
	const rows = await request.run("SHOW DATABASES");
	return request.done({ databases: rows.map(([name]) => decodeUtf8(name as string)) });
}

export async function createDatabase(request: RestRequest): Promise<Answer> {
	const payload = await request.payload();
	const refusal = request.refuseIf(checkSchema({ required: { name: "string" } }, payload));
	if (refusal) return refusal;
	await request.run(`CREATE DATABASE ${textOf(payload.name)}`);
	return request.done();
}

export async function dropDatabase(request: RestRequest): Promise<Answer> {
	await request.run(`DROP DATABASE ${request.path.get("database")}`);
	return request.done();
}
