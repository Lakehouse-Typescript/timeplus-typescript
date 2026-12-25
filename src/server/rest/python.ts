import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import type { ErrorCodeName } from "../../common/error-codes.ts";
import { DbError } from "../../common/errors.ts";
import type { WantedPackages } from "../../udf/python/packages.ts";
import { type Json, type JsonObject, textOf } from "./json.ts";
import type { Answer, RestRequest } from "./request.ts";

/** `/v1/python_status` and `/v1/python_packages`. */

export const pythonStatus = ({ context }: RestRequest): Answer => ({
	status: 200,
	body: { initialized: context.engine.userFunctions.code.isAvailable("python") },
});

const statuses: Partial<Record<ErrorCodeName, number>> = {
	BAD_ARGUMENTS: 400,
	BAD_REQUEST_PARAMETER: 400,
	ACCESS_DENIED: 403,
	RESOURCE_NOT_INITED: 503,
	TIMEOUT_EXCEEDED: 408,
};

/** Answers with the error of a task, if it has one. */
async function guarded(request: RestRequest, task: string, body: () => Promise<Answer>): Promise<Answer> {
	try {
		return await body();
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		return request.refuse(error.code, decodeUtf8(`Failed to ${task}: ${error.message}`), statuses[error.codeName] ?? 500);
	}
}

export function listPackages(request: RestRequest): Promise<Answer> {
	const { engine, onEnd } = request.context;
	const { code } = engine.userFunctions;
	return guarded(request, "list Python packages", async () => {
		if (!code.isAvailable("python")) {
			throw new DbError("RESOURCE_NOT_INITED", "Embedded Python interpreter is not initialized or the initialization failed");
		}
		const packages = await code.packages.list(onEnd);
		return request.done({ data: packages.map(({ name, version }) => ({ name: decodeUtf8(name), version: decodeUtf8(`==${version}`) })) });
	});
}

const isText = (value: Json | undefined): value is string => typeof value === "string";
const isObject = (value: Json | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** What is wrong with a wish for packages. */
function problemOf(payload: JsonObject): string | undefined {
	const { name, packages, requirements } = payload;
	const ways = [name, packages, requirements].filter((way) => way !== undefined).length;
	if (ways === 0) return "One of 'name', 'packages', or 'requirements' is required";
	if (ways > 1) return "Only one of 'name', 'packages', or 'requirements' can be provided";
	const hasVersion = payload.version !== undefined || payload.VERSION !== undefined;
	if (name !== undefined) {
		if (!isText(name)) return "'name' must be a string";
		return name === "" ? "Package name cannot be empty" : undefined;
	}
	if (requirements !== undefined) {
		if (!isText(requirements)) return "'requirements' must be a string";
		if (requirements === "") return "Requirements text cannot be empty";
		return hasVersion ? "'version' and 'VERSION' are only valid for single package install" : undefined;
	}
	if (!Array.isArray(packages)) return "'packages' must be an array";
	if (packages.length === 0) return "'packages' cannot be empty";
	for (const one of packages) {
		if (!isObject(one)) return "'packages' array must contain objects";
		if (!isText(one.name) || one.name === "") return "Each package in 'packages' must have a non-empty string field 'name'";
	}
	return hasVersion ? "Top-level 'version' and 'VERSION' are not allowed when 'packages' is provided" : undefined;
}

function optionsIn({ index_url, extra_index_url = [] }: JsonObject): Pick<WantedPackages, "indexUrl" | "extraIndexUrls"> {
	if (index_url !== undefined && !isText(index_url)) throw new DbError("BAD_REQUEST_PARAMETER", "'index_url' must be a string");
	const urls = isText(extra_index_url) ? [extra_index_url] : extra_index_url;
	if (!Array.isArray(urls)) throw new DbError("BAD_REQUEST_PARAMETER", "'extra_index_url' must be a string or array of strings");
	if (!urls.every(isText)) throw new DbError("BAD_REQUEST_PARAMETER", "'extra_index_url' array must contain only strings");
	return { ...(index_url !== undefined && { indexUrl: encodeUtf8(index_url) }), extraIndexUrls: urls.map(encodeUtf8) };
}

/** Quoted for SQL, so that the rights for the statement count. */
const quote = (text: string): string => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

export async function installPackages(request: RestRequest): Promise<Answer> {
	const payload = await request.payload();
	const refusal = request.refuseIf(problemOf(payload));
	if (refusal) return refusal;
	return guarded(request, "install Python package", async () => {
		const { indexUrl, extraIndexUrls = [] } = optionsIn(payload);
		const urls = [
			...(indexUrl === undefined ? [] : [` INDEX_URL ${quote(decodeUtf8(indexUrl))}`]),
			...extraIndexUrls.map((url) => ` EXTRA_INDEX_URL ${quote(decodeUtf8(url))}`),
		].join("");
		if (payload.requirements !== undefined) {
			await request.run(`SYSTEM INSTALL PYTHON PACKAGE REQUIREMENTS ${quote(textOf(payload.requirements))}${urls}`);
			return request.done({ success: true, message: "Successfully installed Python requirements" });
		}
		const isList = payload.packages !== undefined;
		const wanted: { name: string; version: string }[] = [];
		for (const one of (isList ? payload.packages : [payload]) as JsonObject[]) {
			const versions = [one.version, one.VERSION].filter((version) => version !== undefined).map(textOf);
			if (versions.length === 2 && versions[0] !== versions[1]) {
				const message = "Conflicting parameters: both 'version' and 'VERSION' are provided with different values";
				return request.refuse("BAD_REQUEST_PARAMETER", isList ? `${message} in 'packages'` : message);
			}
			wanted.push({ name: textOf(one.name), version: versions[0] ?? "" });
		}
		for (const { name, version } of wanted) {
			await request.run(`SYSTEM INSTALL PYTHON PACKAGE ${quote(name)}${version && ` ${quote(version)}`}${urls}`);
		}
		const [first] = wanted;
		const message =
			wanted.length === 1
				? `Successfully installed Python package '${first!.name}${first!.version && `@${first!.version}`}'`
				: `Successfully installed ${wanted.length} Python packages`;
		return request.done({ success: true, message });
	});
}

export async function uninstallPackage(request: RestRequest): Promise<Answer> {
	const name = request.path.get("name") ?? "";
	if (name === "") return request.refuse("BAD_REQUEST_PARAMETER", "Missing package name in path");
	return guarded(request, "uninstall Python package", async () => {
		await request.run(`SYSTEM UNINSTALL PYTHON PACKAGE ${quote(name)}`);
		return request.done({ success: true, message: `Successfully uninstalled Python package '${name}'` });
	});
}
