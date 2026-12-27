import { build } from "esbuild";

// Share the engine between the public entries. Keep the thread launcher
// and shared chunks beside the worker it resolves relative to import.meta.url.
await build({
	entryPoints: [
		"src/error-catalog.ts",
		"src/index.ts",
		"src/node.ts",
		"src/server/index.ts",
		"src/cli.ts",
		"src/storage/threads/merge-threads.ts",
		"src/storage/threads/merge-worker.ts",
	],
	outbase: "src",
	outdir: "dist",
	chunkNames: "storage/threads/chunk-[hash]",
	bundle: true,
	splitting: true,
	format: "esm",
	platform: "neutral",
	external: ["node:*"],
	target: "es2022",
});
