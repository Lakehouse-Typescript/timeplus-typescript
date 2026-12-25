/** Modules of Node.js for the core, which must also run where there are none. */

interface Builtins {
	"node:buffer": typeof import("node:buffer");
	"node:zlib": typeof import("node:zlib");
	"node:crypto": typeof import("node:crypto");
	"node:fs": typeof import("node:fs");
	"node:os": typeof import("node:os");
	"node:child_process": typeof import("node:child_process");
	"node:worker_threads": typeof import("node:worker_threads");
}

let enabled = true;

/** A module of Node.js if the code runs there, to replace work that would be slower in plain TypeScript. */
export function nodeModule<Name extends keyof Builtins>(name: Name): Builtins[Name] | undefined {
	if (!enabled) return undefined;
	const { process } = globalThis as { process?: { getBuiltinModule?: (name: string) => unknown } };
	return process?.getBuiltinModule?.(name) as Builtins[Name] | undefined;
}

/** Turns {@link nodeModule} off and on, to test the code that runs without Node.js. */
export function useNodeModules(use: boolean): void {
	enabled = use;
}
