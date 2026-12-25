import type { CodeHost, CodeHostFactory, CodeProgram } from "../code-host.ts";
import { javascriptKernel, type KernelHost } from "./kernel.ts";
import { textCodec } from "./text-codec.ts";

/**
 * Runs JavaScript functions in the thread and the realm of the engine, for browsers: there the page guards everything else already, and
 * the code can do no more than any other script of the page. A page whose policy forbids `eval` cannot have such functions.
 */

const kernelHost: KernelHost = {
	...textCodec(),
	self: undefined,
	compile(source, name, globals) {
		const names = Object.keys(globals);
		const run = new Function(...names, `${source}\n;return typeof ${name} === "undefined" ? undefined : ${name};`);
		return () => run(...names.map((key) => globals[key]));
	},
	checkMemory() {},
};

export const inlineHost: CodeHostFactory = (): CodeHost => ({
	open(): CodeProgram {
		const kernel = javascriptKernel(kernelHost);
		return {
			send(request) {
				const response = kernel(request);
				return { get: () => response };
			},
			close() {},
		};
	},
	close() {},
});
