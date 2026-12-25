/**
 * Writes src/formats/protobuf/google-files.ts from the `.proto` files that Protocol Buffers bring along. The argument is the folder
 * where any.proto, descriptor.proto and the others are.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const names = ["any", "api", "descriptor", "duration", "empty", "field_mask", "source_context", "struct", "timestamp", "type", "wrappers"];
const folder = process.argv[2]!;
const target = new URL("../src/formats/protobuf/google-files.ts", import.meta.url);

/** Without comments, and without what only other languages need. */
function shorten(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "")
		.replace(/^option .*;$/gm, "")
		.replace(/\s*\n\s*/g, "\n")
		.trim();
}

const files = names.map(
	(name) => `\t"google/protobuf/${name}.proto": \`${shorten(readFileSync(join(folder, `${name}.proto`), "latin1"))}\`,`,
);

writeFileSync(
	target,
	`/** Files that every schema can import. Made by scripts/generate-google-protos.ts. */
export const googleFiles: Readonly<Record<string, string>> = {
${files.join("\n")}
};
`,
);
