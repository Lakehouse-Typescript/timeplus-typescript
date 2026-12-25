/** Schemas for formats that are read and written without a server. PROTON_SCHEMAS can name the folder in which Proton looks for them. */
import { existsSync, readFileSync } from "node:fs";
import type { FormatServices } from "../src/common/format-services.ts";
import { MemoryFiles } from "../src/storage/files.ts";
import { newFormatServices } from "../src/storage/format-services.ts";
import { templates } from "./input-cases.ts";

const folder = process.env.PROTON_SCHEMAS;
export const services: FormatServices = {
	...newFormatServices({ schemaFiles: new MemoryFiles(), web: { fetch }, host: undefined }),
	...(folder && { schemaFolder: `${folder}/` }),
	readSchema: (path) => {
		const file = `${folder}/${path}`;
		return templates[path] ?? (folder && existsSync(file) ? readFileSync(file, "latin1") : undefined);
	},
};
