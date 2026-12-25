import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { bytesToString, decodeUtf8, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import type { FormatServices } from "../common/format-services.ts";
import { NodeHost } from "../connectors/node-host.ts";
import { MemoryFiles } from "../storage/files.ts";
import { newFormatServices } from "../storage/format-services.ts";

/** Lets formats of the client read and write files with schemas anywhere on the machine; other paths begin at `folder`. */
export function clientFormatServices(folder: string): FormatServices {
	const placeOf = (path: string): string => resolve(folder, decodeUtf8(path));
	const { askRegistry } = newFormatServices({ schemaFiles: new MemoryFiles(), web: { fetch }, host: new NodeHost() });
	return {
		schemaFolder: `${encodeUtf8(resolve(folder))}/`,
		anywhere: true,
		readSchema(path) {
			try {
				return bytesToString(readFileSync(placeOf(path)));
			} catch {
				return undefined;
			}
		},
		writeSchema(path, text) {
			mkdirSync(dirname(placeOf(path)), { recursive: true });
			writeFileSync(placeOf(path), stringToBytes(text));
		},
		askRegistry,
	};
}
