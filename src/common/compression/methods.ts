/** The ways to compress files and the bodies of requests, and how to choose one. */
import { DbError } from "../errors.ts";

/** They have the names that HTTP uses. */
export type CompressionMethod = "none" | "gzip" | "deflate" | "br" | "xz" | "zstd" | "lz4" | "bz2" | "snappy";

/** All names, as hints and as the extensions of files. */
const methodNames: ReadonlyMap<string, CompressionMethod> = new Map([
	["gzip", "gzip"],
	["gz", "gzip"],
	["deflate", "deflate"],
	["brotli", "br"],
	["br", "br"],
	["lzma", "xz"],
	["xz", "xz"],
	["zstd", "zstd"],
	["zst", "zstd"],
	["lz4", "lz4"],
	["bz2", "bz2"],
	["snappy", "snappy"],
]);

const isAuto = (hint: string): boolean => hint === "" || hint === "auto";

/** The method that `hint` names, or the one for the extension of the file if the hint is empty or `auto`. */
export function chooseCompressionMethod(path: string, hint = ""): CompressionMethod {
	const extension = isAuto(hint) && path.includes(".") ? path.slice(path.lastIndexOf(".") + 1) : "";
	const method = methodNames.get((extension || hint).toLowerCase());
	if (method) return method;
	if (isAuto(hint) || hint === "none") return "none";
	throw new DbError(
		"NOT_IMPLEMENTED",
		`Unknown compression method '${hint}'. Only 'auto', 'none', 'gzip', 'deflate', 'br', 'xz', 'zstd', 'lz4', 'bz2', 'snappy' are supported as compression methods`,
	);
}

/** The best comes first. */
const preferredMethods: readonly CompressionMethod[] = ["zstd", "br", "lz4", "snappy", "gzip", "deflate", "xz", "bz2"];

/** The best method in a header like `Accept-Encoding`. */
export function chooseHttpCompressionMethod(list: string): CompressionMethod {
	return preferredMethods.find((method) => list.includes(method)) ?? "none";
}

/** The value for the header `Content-Encoding`; empty if there is no compression. */
export const contentEncodingOf = (method: CompressionMethod): string => (method === "none" ? "" : method);

/** The lowest and the highest level of a method. */
export function compressionLevels(method: CompressionMethod): readonly [lowest: number, highest: number] {
	return [1, method === "zstd" ? 22 : method === "lz4" ? 12 : 9];
}
