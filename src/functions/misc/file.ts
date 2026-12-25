/** The function `file`, which reads a file of the server as a text. */
import { ColumnNullable, type ColumnString } from "../../columns/index.ts";
import { type ByteString, decodeUtf8, stringToBytes } from "../../common/bstr.ts";
import type { ErrorCodeName } from "../../common/error-codes.ts";
import { DbError } from "../../common/errors.ts";
import { nodeModule } from "../../common/node.ts";
import { isNullable, NullableType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { TextWriter, wrongCount } from "../text/texts.ts";
import { factsOf, type ServerFacts } from "./server.ts";

const USUAL_FOLDER = "/var/lib/proton/user_files";

/** Resolves `.` and `..` in an absolute path. */
function normalPath(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "..") parts.pop();
		else if (part !== "" && part !== ".") parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/** The error of the system: its code, the word before the path, and its number and text. */
const systemErrors: Readonly<Record<string, readonly [code: ErrorCodeName, failed: string, reason: string]>> = {
	ENOENT: ["FILE_DOESNT_EXIST", "Cannot open file ", "errno: 2, strerror: No such file or directory"],
	EACCES: ["CANNOT_OPEN_FILE", "Cannot open file ", "errno: 13, strerror: Permission denied"],
	ENOTDIR: ["CANNOT_OPEN_FILE", "Cannot open file ", "errno: 20, strerror: Not a directory"],
	EISDIR: ["CANNOT_READ_FROM_FILE_DESCRIPTOR", "Cannot read from file: ", "errno: 21, strerror: Is a directory"],
};

function readFile(name: ByteString, folder: string, read: ServerFacts["readUserFile"]): Uint8Array {
	const relative = decodeUtf8(name);
	const path = normalPath(relative.startsWith("/") ? relative : `${folder}/${relative}`);
	if (path !== folder && !path.startsWith(`${folder}/`)) throw new DbError("DATABASE_ACCESS_DENIED", `File is not inside ${folder}`);
	const kept = read?.(path);
	if (kept) return kept;
	try {
		const files = read ? undefined : nodeModule("node:fs");
		if (files) return files.readFileSync(path);
	} catch (error) {
		const known = systemErrors[(error as { code: string }).code];
		if (!known) throw new DbError("CANNOT_OPEN_FILE", `Cannot open file ${path}: ${(error as Error).message}`);
		const [code, failed, reason] = known;
		throw new DbError(code, `${failed}${path}, ${reason}: , ${reason}`);
	}
	const [code, failed, reason] = systemErrors.ENOENT!;
	throw new DbError(code, `${failed}${path}, ${reason}: , ${reason}`);
}

register({
	name: "file",
	ownNulls: true,
	dynamicResult: types.string,
	constantArguments: [1],
	returnType(args) {
		if (args.length < 1 || args.length > 2) throw wrongCount("file", args.length, "1 or 2");
		if (args[0]!.type.id !== "string") throw new DbError("NOT_IMPLEMENTED", "file is only implemented for type string");
		const second = args[1]?.type;
		if (second && isNullable(second) && second.nested.id === "nothing") return new NullableType(types.string);
		if (second && second.id !== "string") throw new DbError("NOT_IMPLEMENTED", "file only accepts string or null as second argument");
		return types.string;
	},
	/** The second argument stands in place of files that cannot be read. */
	execute([name, byDefault], type, rows, context) {
		const names = name!.column.full() as ColumnString;
		const { userFilesPath, readUserFile } = factsOf(context);
		const folder = normalPath(userFilesPath ?? USUAL_FOLDER);
		const instead = byDefault && type.id === "string" ? stringToBytes(dataOf(byDefault.column).get(0) as string) : new Uint8Array(0);
		const nulls = new Uint8Array(rows);
		const texts = new TextWriter(rows, 0);
		for (let row = 0; row < rows; row++) {
			try {
				texts.add(readFile(names.get(row), folder, readUserFile));
			} catch (error) {
				if (!byDefault) throw error;
				nulls[row] = 1;
				texts.add(instead);
			}
			texts.endRow();
		}
		return isNullable(type) ? new ColumnNullable(texts.finish(), nulls) : texts.finish();
	},
});
