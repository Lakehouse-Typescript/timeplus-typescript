/** `flameGraph(trace[, size[, ptr]])`: sums of sizes for stacks of addresses, as lines for the tool that draws flame graphs. */
import type { ArrayBuilder, Column, ColumnArray, ColumnBuilder, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { ArrayType, types } from "../types/index.ts";
import { WordTable } from "./hash-tables.ts";
import { BoundAggregate, type Call, defineAggregate, illegalType, noParameters, type RowStep, wrongCount } from "./support.ts";

interface Frame {
	readonly parent: Frame | undefined;
	readonly address: bigint;
	readonly children: Map<bigint, Frame>;
	/** The bytes of this frame and of all that are in it. */
	size: bigint;
}

interface Allocation {
	readonly frame: Frame;
	readonly size: bigint;
}

/** What was allocated and what was freed at one address, as far as they do not belong together. New ones come at the end. */
interface Open {
	readonly allocations: Allocation[];
	readonly frees: bigint[];
}

interface Graph {
	root: Frame;
	addresses: WordTable;
	/** For the number of each address. */
	open: Open[];
}

const unsigned = (value: bigint): bigint => BigInt.asUintN(64, value);

function newFrame(parent: Frame | undefined, address: bigint): Frame {
	return { parent, address, children: new Map(), size: 0n };
}

/** The frame of a stack, which ends at the first address that is 0. */
function frameOf(root: Frame, stack: Iterable<bigint>): Frame {
	let frame = root;
	for (const address of stack) {
		if (address === 0n) break;
		let child = frame.children.get(address);
		if (!child) {
			child = newFrame(frame, address);
			frame.children.set(address, child);
		}
		frame = child;
	}
	return frame;
}

function addSize(frame: Frame, size: bigint): void {
	for (let one: Frame | undefined = frame; one; one = one.parent) one.size = unsigned(one.size + size);
}

/** Takes the last element with a size out of a list. */
function takeOut<T>(list: T[], hasSize: (element: T) => boolean): boolean {
	const index = list.findLastIndex(hasSize);
	if (index < 0) return false;
	list.splice(index, 1);
	return true;
}

function addTrace({ root, addresses, open }: Graph, address: bigint, size: bigint, stack: Iterable<bigint>): void {
	if (address === 0n) {
		if (size > 0n) addSize(frameOf(root, stack), size);
		return;
	}
	const number = addresses.number(Number(BigInt.asIntN(32, address)), Number(BigInt.asIntN(32, address >> 32n)));
	if (number === open.length) open.push({ allocations: [], frees: [] });
	const { allocations, frees } = open[number]!;
	if (size > 0n) {
		if (takeOut(frees, (one) => one === size)) return;
		const frame = frameOf(root, stack);
		addSize(frame, size);
		allocations.push({ frame, size });
	} else if (size < 0n) {
		const freed = -size;
		const index = allocations.findLastIndex((one) => one.size === freed);
		if (index < 0) frees.push(freed);
		else addSize(allocations.splice(index, 1)[0]!.frame, -freed);
	}
}

function stackOf(frame: Frame): bigint[] {
	const stack: bigint[] = [];
	for (let one = frame; one.parent; one = one.parent) stack.push(one.address);
	return stack.reverse();
}

const hex = (address: bigint): string => `0x${address.toString(16).padStart(16, "0")}`;

class FlameGraphFunction extends BoundAggregate<Graph> {
	readonly resultType = new ArrayType(types.string);

	create(): Graph {
		return { root: newFrame(undefined, 0n), addresses: new WordTable(8, "intHash64", true), open: [] };
	}

	bind(args: readonly Column[]): RowStep<Graph> {
		const { offsets, data } = args[0] as ColumnArray;
		const stacks = (data as ColumnVector).data as BigUint64Array;
		const sizes = (args[1] as ColumnVector | undefined)?.data as BigInt64Array | undefined;
		const addresses = (args[2] as ColumnVector | undefined)?.data as BigUint64Array | undefined;
		return (state, row) => {
			addTrace(state, addresses ? addresses[row]! : 0n, sizes ? sizes[row]! : 1n, stacks.subarray(offsets[row]!, offsets[row + 1]!));
		};
	}

	merge(state: Graph, other: Graph): void {
		// what belongs to an address is not counted a second time with the rest of the tree
		const counted = new Map<Frame, bigint>();
		other.addresses.each((low, top, number) => {
			const address = (BigInt(top >>> 0) << 32n) | BigInt(low >>> 0);
			const { allocations, frees } = other.open[number]!;
			for (const { frame, size } of allocations.toReversed()) {
				addTrace(state, address, size, stackOf(frame));
				for (let one: Frame | undefined = frame; one; one = one.parent) counted.set(one, (counted.get(one) ?? 0n) + size);
			}
			for (const size of frees.toReversed()) addTrace(state, address, -size, []);
		});
		const visit = (frame: Frame) => {
			if (frame.children.size > 0) {
				// Proton leaves out what was allocated right here
				for (const child of frame.children.values()) visit(child);
				return;
			}
			const size = unsigned(frame.size - (counted.get(frame) ?? 0n));
			if (frame.parent && size !== 0n) addTrace(state, 0n, BigInt.asIntN(64, size), stackOf(frame));
		};
		visit(other.root);
	}

	result({ root }: Graph, output: ColumnBuilder): void {
		const array = output as ArrayBuilder;
		const stack: string[] = [];
		const visit = (frame: Frame) => {
			let own = frame.size;
			for (const child of frame.children.values()) {
				own -= child.size;
				stack.push(hex(child.address));
				visit(child);
				stack.pop();
			}
			own = unsigned(own);
			if (own !== 0n) array.data.append(`${stack.join(";")} ${own}`);
		};
		visit(root);
		array.commit();
	}

	serialize(_state: Graph, _output: ByteWriter): void {
		fail("NOT_IMPLEMENTED", "Serialization for function flameGraph is not implemented.");
	}

	deserialize(_input: ByteReader): Graph {
		return fail("NOT_IMPLEMENTED", "Deserialization for function flameGraph is not implemented.");
	}

	override clone({ root, addresses, open }: Graph): Graph {
		const copies = new Map<Frame, Frame>();
		const copy = (frame: Frame, parent: Frame | undefined): Frame => {
			const same: Frame = { ...frame, parent, children: new Map() };
			copies.set(frame, same);
			for (const [address, child] of frame.children) same.children.set(address, copy(child, same));
			return same;
		};
		return {
			root: copy(root, undefined),
			addresses: addresses.clone(),
			open: open.map(({ allocations, frees }) => ({
				allocations: allocations.map(({ frame, size }) => ({ frame: copies.get(frame)!, size })),
				frees: frees.slice(),
			})),
		};
	}
}

const wanted = [
	["First argument (trace)", "array(uint64)", "Array(UInt64)"],
	["Second argument (size)", "int64", "Int64"],
	["Third argument (ptr)", "uint64", "UInt64"],
] as const;

function make(call: Call): FlameGraphFunction {
	const { name, types: argumentTypes, settings } = call;
	if (settings && !settings.bool("allow_introspection_functions")) {
		fail("FUNCTION_NOT_ALLOWED", "Introspection functions are disabled, because setting 'allow_introspection_functions' is set to 0");
	}
	noParameters(call);
	if (argumentTypes.length === 0 || argumentTypes.length > 3) {
		wrongCount(`Aggregate function ${name} requires 1 to 3 arguments : trace, [size = 1], [ptr = 0]`);
	}
	argumentTypes.forEach((type, i) => {
		const [what, typeName, text] = wanted[i]!;
		if (type.name !== typeName) illegalType(`${what} for function ${name} must be ${text}, but it has type ${type.name}`);
	});
	return new FlameGraphFunction(name, argumentTypes);
}

export function registerFlameGraph(): void {
	defineAggregate("flameGraph", make, { defaultWhenEmpty: true, dependsOnOrder: true });
}
