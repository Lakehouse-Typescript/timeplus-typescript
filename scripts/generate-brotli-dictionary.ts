/**
 * Writes src/common/compression/streams/brotli-words.ts from the dictionary of brotli's own sources, whose path is the argument
 * (c/common/dictionary.bin).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";

const target = new URL("../src/common/compression/streams/brotli-words.ts", import.meta.url);
const words = readFileSync(process.argv[2]!);
const packed = deflateRawSync(words, { level: 9, memLevel: 9 }).toString("base64");
const lines = packed.match(/.{1,140}/g)!;

writeFileSync(
	target,
	`/** The ${words.length} bytes of words that every decoder of brotli knows, as raw deflate in base64. Made by scripts/generate-brotli-dictionary.ts. */
export const brotliWords: string = \`
${lines.join("\n")}
\`;
`,
);
