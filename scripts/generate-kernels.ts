/**
 * Makes `src/common/kernels/module.ts` from the WebAssembly text in `scripts/kernels`: a small assembler for the part of the format that
 * is used there. Instructions have to be written with their operands in parentheses. Functions with `(inline)` behind their name become part
 * of those that call them, since engines do not do that on their own, and a call can take longer than what is done there.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

type Node = string | readonly Node[];

/** All instructions for vectors begin with this byte. */
const VECTORS = 0xfd;

const types: Readonly<Record<string, number>> = { i32: 0x7f, i64: 0x7e, v128: 0x7b };

/** Instructions that give a zero of each type. */
const zeros: Readonly<Record<string, readonly number[]>> = {
	i32: [0x41, 0],
	i64: [0x42, 0],
	v128: [VECTORS, 12, ...new Array(16).fill(0)],
};

/** Instructions whose code is all there is to them. */
const plain: Readonly<Record<string, number | readonly number[]>> = {
	unreachable: 0x00,
	return: 0x0f,
	drop: 0x1a,
	select: 0x1b,
	"i32.eqz": 0x45,
	"i32.eq": 0x46,
	"i32.ne": 0x47,
	"i32.lt_s": 0x48,
	"i32.lt_u": 0x49,
	"i32.gt_s": 0x4a,
	"i32.gt_u": 0x4b,
	"i32.le_s": 0x4c,
	"i32.le_u": 0x4d,
	"i32.ge_s": 0x4e,
	"i32.ge_u": 0x4f,
	"i64.eqz": 0x50,
	"i64.eq": 0x51,
	"i64.ne": 0x52,
	"i64.lt_u": 0x54,
	"i32.clz": 0x67,
	"i32.ctz": 0x68,
	"i32.add": 0x6a,
	"i32.sub": 0x6b,
	"i32.mul": 0x6c,
	"i32.div_u": 0x6e,
	"i32.and": 0x71,
	"i32.or": 0x72,
	"i32.xor": 0x73,
	"i32.shl": 0x74,
	"i32.shr_s": 0x75,
	"i32.shr_u": 0x76,
	"i32.rotl": 0x77,
	"i64.clz": 0x79,
	"i64.ctz": 0x7a,
	"i64.add": 0x7c,
	"i64.sub": 0x7d,
	"i64.mul": 0x7e,
	"i64.div_u": 0x80,
	"i64.and": 0x83,
	"i64.or": 0x84,
	"i64.xor": 0x85,
	"i64.shl": 0x86,
	"i64.shr_u": 0x88,
	"i64.rotl": 0x89,
	"i64.rotr": 0x8a,
	"i32.wrap_i64": 0xa7,
	"i64.extend_i32_s": 0xac,
	"i64.extend_i32_u": 0xad,
	"i8x16.splat": [VECTORS, 15],
	"i8x16.eq": [VECTORS, 35],
	"i8x16.lt_s": [VECTORS, 37],
	"i8x16.lt_u": [VECTORS, 38],
	"v128.or": [VECTORS, 80],
	"i8x16.bitmask": [VECTORS, 100],
};

/** Instructions that read or write memory, with the binary logarithm of the alignment that they have if nothing is said. */
const memory: Readonly<Record<string, readonly [code: readonly number[], alignment: number]>> = {
	"i32.load": [[0x28], 2],
	"i64.load": [[0x29], 3],
	"i32.load8_u": [[0x2d], 0],
	"i32.load16_u": [[0x2f], 1],
	"i32.store": [[0x36], 2],
	"i64.store": [[0x37], 3],
	"i32.store8": [[0x3a], 0],
	"i32.store16": [[0x3b], 1],
	"v128.load": [[VECTORS, 0], 4],
	"v128.store": [[VECTORS, 11], 4],
};

const variables: Readonly<Record<string, number>> = { "local.get": 0x20, "local.set": 0x21, "local.tee": 0x22 };

function parse(text: string): Node[] {
	const stack: Node[][] = [[]];
	for (const [token] of text.replace(/;;.*/g, "").matchAll(/[()]|"[^"]*"|[^\s()]+/g)) {
		if (token === "(") stack.push([]);
		else if (token === ")") {
			const done = stack.pop()!;
			if (stack.length === 0) throw new Error("There is a parenthesis too many");
			stack.at(-1)!.push(done);
		} else stack.at(-1)!.push(token);
	}
	if (stack.length !== 1) throw new Error("A parenthesis is missing");
	return stack[0]!;
}

function unsigned(value: number): number[] {
	const bytes: number[] = [];
	let rest = value;
	for (; rest > 127; rest = Math.floor(rest / 128)) bytes.push((rest % 128) | 128);
	return [...bytes, rest];
}

function signed(value: bigint): number[] {
	const bytes: number[] = [];
	for (let rest = value; ; rest >>= 7n) {
		const low = Number(rest & 127n);
		if (rest >> 6n === 0n || rest >> 6n === -1n) return [...bytes, low];
		bytes.push(low | 128);
	}
}

const vector = (items: readonly (readonly number[])[]): number[] => [...unsigned(items.length), ...items.flat()];
const named = (text: string): number[] => vector([...text].map((char) => [char.charCodeAt(0)]));
const section = (id: number, items: readonly (readonly number[])[]): number[] => {
	const content = vector(items);
	return [id, ...unsigned(content.length), ...content];
};

interface Function {
	readonly name: string;
	readonly exported: string | undefined;
	readonly params: readonly number[];
	readonly results: readonly number[];
	readonly code: number[];
}

const isInline = (node: Node): boolean => (node as readonly Node[]).some((part) => part[0] === "inline");

function readFunction(node: Node, functions: readonly string[], inline: ReadonlyMap<string, Node>): Function {
	const [, name, ...parts] = node as readonly [string, string, ...Node[]];
	let locals = new Map<string, number>();
	const params: number[] = [];
	const results: number[] = [];
	const others: number[] = [];
	let exported: string | undefined;
	const labels: string[] = [];
	/** Where the labels of the function begin whose code is written, which can be one inside of this one. */
	let ownLabels = 0;
	/** The variables of functions that became part of this one. */
	const inner = new Map<string, Map<string, number>>();

	const find = (local: Node | undefined): number[] => {
		const place = locals.get(local as string);
		if (place === undefined) throw new Error(`There is no variable ${local} in ${name}`);
		return unsigned(place);
	};
	/** Adds the variable of a parameter or a local. */
	const declare = (target: Map<string, number>, [, variable, type]: readonly string[], list: number[]): void => {
		target.set(variable!, params.length + others.length);
		list.push(types[type!]!);
	};
	const all = (nodes: readonly Node[]): number[] => nodes.flatMap(write);
	const block = (label: string, nodes: readonly Node[]): number[] => {
		labels.push(label);
		const code = all(nodes);
		labels.pop();
		return code;
	};
	const depth = (label: Node | undefined): number[] => {
		const place = labels.lastIndexOf(label as string);
		if (place < ownLabels) throw new Error(`There is no label ${label} in ${name}`);
		return unsigned(labels.length - 1 - place);
	};
	/** The code of a function in place of its call, with the operands on the stack. */
	const insert = (callee: Node): number[] => {
		const [, title, ...nodes] = callee as readonly [string, string, ...Node[]];
		const of = (kind: string): (readonly string[])[] => nodes.filter((part) => part[0] === kind) as (readonly string[])[];
		let own = inner.get(title);
		if (!own) {
			own = new Map();
			for (const part of [...of("param"), ...of("local")]) declare(own, part, others);
			inner.set(title, own);
		}
		const [outerLocals, outerLabels] = [locals, ownLabels];
		locals = own;
		ownLabels = labels.push("(return)") - 1;
		const code = [
			...of("param")
				.reverse()
				.flatMap(([, param]) => [variables["local.set"]!, ...find(param)]),
			...of("local").flatMap(([, local, type]) => [...zeros[type!]!, variables["local.set"]!, ...find(local)]),
			...[0x02, types[of("result")[0]?.[1] ?? ""] ?? 0x40],
			...all(nodes.filter((part) => !/^(param|local|result|inline)$/.test(part[0] as string))),
			0x0b,
		];
		labels.pop();
		[locals, ownLabels] = [outerLocals, outerLabels];
		return code;
	};

	function write(instruction: Node): number[] {
		const [operation, ...rest] = instruction as readonly [string, ...Node[]];
		if (operation === "return" && labels[ownLabels] === "(return)") return [...all(rest), 0x0c, ...unsigned(labels.length - 1 - ownLabels)];
		if (operation in plain) return [...all(rest), ...[plain[operation]!].flat()];
		if (operation in variables) return [...all(rest.slice(1)), variables[operation]!, ...find(rest[0])];
		if (operation in memory) {
			const [code, alignment] = memory[operation]!;
			const offset = typeof rest[0] === "string" ? Number(/^offset=(\d+)$/.exec(rest[0])![1]) : undefined;
			return [...all(offset === undefined ? rest : rest.slice(1)), ...code, alignment, ...unsigned(offset ?? 0)];
		}
		switch (operation) {
			case "i32.const":
				return [0x41, ...signed(BigInt.asIntN(32, BigInt(rest[0] as string)))];
			case "i64.const":
				return [0x42, ...signed(BigInt.asIntN(64, BigInt(rest[0] as string)))];
			case "block":
				return [0x02, 0x40, ...block(rest[0] as string, rest.slice(1)), 0x0b];
			case "loop":
				return [0x03, 0x40, ...block(rest[0] as string, rest.slice(1)), 0x0b];
			case "br":
				return [0x0c, ...depth(rest[0])];
			case "br_if":
				return [...all(rest.slice(1)), 0x0d, ...depth(rest[0])];
			case "if": {
				const [condition, yes, no] = rest as [Node, Node[], Node[]?];
				const other = no ? [0x05, ...block("", no.slice(1))] : [];
				return [...write(condition), 0x04, 0x40, ...block("", yes.slice(1)), ...other, 0x0b];
			}
			case "call": {
				const callee = inline.get(rest[0] as string);
				if (callee) return [...all(rest.slice(1)), ...insert(callee)];
				const place = functions.indexOf(rest[0] as string);
				if (place < 0) throw new Error(`There is no function ${rest[0]}`);
				return [...all(rest.slice(1)), 0x10, ...unsigned(place)];
			}
			case "memory.copy":
				return [...all(rest), 0xfc, 10, 0, 0];
			case "memory.fill":
				return [...all(rest), 0xfc, 11, 0];
		}
		throw new Error(`Unknown instruction ${operation} in ${name}`);
	}

	const code: number[] = [];
	for (const part of parts) {
		const [kind, first] = part as readonly string[];
		if (kind === "export") exported = first!.slice(1, -1);
		else if (kind === "param" || kind === "local") declare(locals, part as readonly string[], kind === "param" ? params : others);
		else if (kind === "result") results.push(types[first!]!);
		else code.push(...write(part));
	}
	const body = [...vector(others.map((type) => [1, type])), ...code, 0x0b];
	return { name, exported, params, results, code: [...unsigned(body.length), ...body] };
}

/** The bytes of a module with all functions of some texts, and with a memory that it exports too. */
export function assemble(texts: readonly string[]): Uint8Array {
	const all = texts.flatMap(parse);
	const inline = new Map(all.filter(isInline).map((node) => [node[1] as string, node]));
	const nodes = all.filter((node) => !isInline(node));
	const names = nodes.map((node) => node[1] as string);
	const functions = nodes.map((node) => readFunction(node, names, inline));
	const exported = functions.flatMap(({ exported }, i) => (exported === undefined ? [] : [[...named(exported), 0, ...unsigned(i)]]));
	return Uint8Array.from([
		...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
		...section(
			1,
			functions.map(({ params, results }) => [0x60, ...vector(params.map((type) => [type])), ...vector(results.map((type) => [type]))]),
		),
		...section(
			3,
			functions.map((_, i) => unsigned(i)),
		),
		...section(5, [[0x00, 1]]),
		...section(7, [[...named("memory"), 2, 0], ...exported]),
		...section(
			10,
			functions.map(({ code }) => code),
		),
	]);
}

/** The bytes of all kernels. */
export function assembleKernels(): Uint8Array {
	const folder = new URL("./kernels/", import.meta.url);
	return assemble(
		readdirSync(folder)
			.sort()
			.map((name) => readFileSync(new URL(name, folder), "utf8")),
	);
}

if (import.meta.main) {
	const lines = Buffer.from(assembleKernels())
		.toString("base64")
		.match(/.{1,120}/g)!;
	writeFileSync(
		new URL("../src/common/kernels/module.ts", import.meta.url),
		`/** The WebAssembly module of \`scripts/kernels\` in base64, made by \`scripts/generate-kernels.ts\`. */\nexport const module =\n${lines
			.map((line) => `\t"${line}"`)
			.join(" +\n")};\n`,
	);
}
