/** `sequence_next_node`: the value that comes after a sequence of events. */
import type { Column, ColumnBuilder, ColumnString } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { type DataType, NullableType } from "../types/index.ts";
import { isCondition, isTime } from "./event-sequences.ts";
import { BoundAggregate, type Call, defineAggregate, illegalType, type RowStep, wrongCount } from "./support.ts";

interface Node {
	readonly value: string;
	readonly time: number;
	/** The events that this value matches, a bit for each. */
	readonly events: bigint;
	readonly canBeBase: boolean;
}

interface Nodes {
	list: Node[];
	sorted: boolean;
}

const MAX_EVENTS = 64;
const FIRST_EVENT = 3;

/** `strncmp` for the length that both have, and then the lengths. */
function compareNodes(a: Node, b: Node): number {
	if (a.time !== b.time) return a.time - b.time;
	const [x, y] = [a.value, b.value].map((text) => text.slice(0, Math.min(a.value.length, b.value.length)).split("\0", 1)[0]!) as [
		string,
		string,
	];
	return x < y ? -1 : x > y ? 1 : a.value.length - b.value.length;
}

type Base = "head" | "tail" | "first_match" | "last_match";

class SequenceNextNodeFunction extends BoundAggregate<Nodes> {
	readonly resultType: DataType;
	readonly #isForward: boolean;
	readonly #base: Base;
	readonly #count: number;

	constructor({ name, types, parameters }: Call) {
		const type = new NullableType(types[1]!);
		super(name, [type], parameters);
		this.resultType = type;
		this.#isForward = parameters[0] === "forward";
		this.#base = parameters[1] as Base;
		this.#count = types.length - FIRST_EVENT;
	}

	override get stateKey(): string {
		return `${this.name}(${this.argumentTypes.map((type) => type.baseName).join(", ")})`;
	}

	create(): Nodes {
		return { list: [], sorted: false };
	}

	bind([time, value, base, ...events]: readonly Column[]): RowStep<Nodes> {
		return (state, row) => {
			let bits = 0n;
			for (let i = 0; i < events.length; i++) if (events[i]!.get(row)) bits |= 1n << BigInt(i);
			state.list.push({
				value: (value as ColumnString).get(row) as string,
				time: Number(BigInt.asUintN(32, BigInt(time!.get(row) as number | bigint))),
				events: bits,
				canBeBase: Boolean(base!.get(row)),
			});
		};
	}

	merge(state: Nodes, other: Nodes): void {
		if (other.list.length === 0) return;
		for (const node of other.list) state.list.push(node);
		state.list.sort(compareNodes);
		state.sorted = true;
	}

	#sort(state: Nodes): void {
		if (!state.sorted) state.list.sort(compareNodes);
		state.sorted = true;
	}

	/** The index of the node where the sequence begins, or -1. */
	#baseOf(list: readonly Node[]): number {
		const isBase = ({ events, canBeBase }: Node) => canBeBase && (events & 1n) === 1n;
		switch (this.#base) {
			case "head":
				return list[0]!.canBeBase ? 0 : -1;
			case "tail":
				return list[list.length - 1]!.canBeBase ? list.length - 1 : -1;
			case "first_match":
				return list.findIndex(isBase);
			case "last_match":
				return list.findLastIndex(isBase);
		}
	}

	#find(state: Nodes): Node | undefined {
		const { list } = state;
		const count = this.#count;
		if (list.length <= count) return undefined;
		this.#sort(state);
		const base = this.#baseOf(list);
		if (base < 0) return undefined;
		const step = this.#isForward ? 1 : -1;
		for (let i = 0; i < count; i++) {
			// going back, the first node cannot be one of the sequence, as there would be none before it
			const at = base + i * step;
			if (at >= list.length || (!this.#isForward && at <= 0)) return undefined;
			if (((list[at]!.events >> BigInt(i)) & 1n) === 0n) return undefined;
		}
		return list[count === 0 ? base : base + count * step];
	}

	result(state: Nodes, output: ColumnBuilder): void {
		output.append(this.#find(state)?.value ?? null);
	}

	/** Leaves out what no result can depend on. */
	serialize(state: Nodes, output: ByteWriter): void {
		this.#sort(state);
		const { list } = state;
		const size = Math.min(this.#count + 1, list.length);
		const nodes = this.#base === "head" ? list.slice(0, size) : this.#base === "tail" ? list.slice(list.length - size) : list;
		output.u8(1);
		output.varUInt(nodes.length);
		for (const { value, time, events, canBeBase } of nodes) {
			output.string(value);
			output.u32(time);
			output.u64(events);
			output.u8(canBeBase ? 1 : 0);
		}
	}

	deserialize(input: ByteReader): Nodes {
		const sorted = input.u8() !== 0;
		const count = input.varUInt();
		const list: Node[] = [];
		for (let i = 0; i < count; i++) {
			const size = input.varUInt();
			if (size > 0xffffff) fail("TOO_LARGE_ARRAY_SIZE", "Too large node state size");
			list.push({ value: input.text(size), time: input.u32(), events: input.u64(), canBeBase: input.u8() !== 0 });
		}
		return { list, sorted };
	}

	override clone({ list, sorted }: Nodes): Nodes {
		return { list: list.slice(), sorted };
	}
}

export function registerSequenceNextNode(): void {
	defineAggregate(
		"sequence_next_node",
		(call) => {
			const { name, types, parameters, settings } = call;
			// there are no settings where only a type is named
			if (settings && !settings.bool("allow_experimental_funnel_functions")) {
				fail(
					"UNKNOWN_AGGREGATE_FUNCTION",
					`Aggregate function ${name} is experimental. Set \`allow_experimental_funnel_functions\` setting to enable it`,
				);
			}
			if (parameters.length < 2) wrongCount(`Aggregate function '${name}' requires 2 parameters (direction, head)`);
			const [direction, base] = parameters;
			if (typeof direction !== "string" || typeof base !== "string") {
				return illegalType(`Aggregate function '${name}' requires 'String' parameters`);
			}
			for (const [parameter, known] of [
				[direction, /^(forward|backward)$/],
				[base, /^(head|tail|first_match|last_match)$/],
			] as const) {
				if (!known.test(parameter)) fail("BAD_ARGUMENTS", `Aggregate function ${name} doesn't support a parameter: ${parameter}`);
			}
			if ((base === "head" && direction === "backward") || (base === "tail" && direction === "forward")) {
				fail("BAD_ARGUMENTS", `Invalid argument combination of '${base}' with '${direction}'`);
			}
			if (types.length < FIRST_EVENT) wrongCount(`Aggregate function ${name} requires at least ${FIRST_EVENT} arguments.`);
			if (base.endsWith("_match") && types.length < FIRST_EVENT + 1) {
				wrongCount(`Aggregate function ${name} requires at least ${FIRST_EVENT + 1} arguments when base is first_match or last_match.`);
			}
			if (types.length > MAX_EVENTS + FIRST_EVENT) {
				wrongCount(
					`Aggregate function '${name}' requires at most ${MAX_EVENTS + FIRST_EVENT} (timestamp, value_column, ...${MAX_EVENTS} events) arguments.`,
				);
			}
			const [time, value, condition, ...events] = types as [DataType, DataType, DataType, ...DataType[]];
			if (!isCondition(condition)) {
				illegalType(`Illegal type ${condition.name} of third argument of aggregate function ${name}, must be uint8 or bool`);
			}
			events.forEach((type, i) => {
				if (isCondition(type)) return;
				illegalType(
					`Illegal type '${type.name}' of ${FIRST_EVENT + i + 1} argument of aggregate function '${name}', must be uint8 or bool`,
				);
			});
			if (value.id !== "string") {
				illegalType(`Illegal type ${value.name} of second argument of aggregate function ${name}, must be string`);
			}
			if (!isTime(time) || /^uint(128|256)$/.test(time.id)) {
				illegalType(`Illegal type ${time.name} of first argument of aggregate function ${name}, must be unsigned number, date, datetime`);
			}
			return new SequenceNextNodeFunction(call);
		},
		{ defaultWhenEmpty: true },
	);
}
