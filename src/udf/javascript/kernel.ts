import type { CodeQuestion, CodeRequest, CodeResponse, QuestionAnswer, Shape, Wire } from "../wire.ts";
import type { dictionaryFunctions } from "./dictionaries.ts";

/** What {@link javascriptKernel} needs from the place where it runs. The code of the user must never get hold of any of it. */
export interface KernelHost {
	/** `this` in functions that belong to no object. */
	readonly self: unknown;
	/** Reads a script, and gives what runs it and returns the thing that it has defined under `name`. */
	compile(source: string, name: string, globals: Readonly<Record<string, unknown>>): () => unknown;
	/** The strings of a column. */
	decode(chars: Uint8Array, offsets: Uint32Array, start: number, end: number, target: string[]): void;
	encode(strings: readonly string[]): { offsets: Uint32Array; chars: Uint8Array };
	/** Throws if the code takes more memory than it may. */
	checkMemory(fail: (code: string, message: string) => unknown): void;
	/** Asks the engine, and waits for the answer. Absent where nobody can wait. */
	readonly ask?: ((question: CodeQuestion) => QuestionAnswer) | undefined;
	readonly makeDictionaryFunctions: typeof dictionaryFunctions;
}

/**
 * Runs the code of one function of a user. Its text is sent into the realm of that code, so it must not use anything from outside of
 * itself. The code can change every built-in object there. So all that is needed of them is taken before it runs, and nothing here
 * goes through iterators or other methods that could have been replaced.
 */
export function javascriptKernel(host: KernelHost): (request: CodeRequest) => CodeResponse {
	const { apply, getPrototypeOf, ownKeys } = Reflect;
	const { create, getOwnPropertyDescriptors, prototype: plainPrototype } = Object;
	const { isArray } = Array;
	const { stringify } = JSON;
	const List = Array;
	const Time = Date;
	const Text = String;
	const { getTime } = Date.prototype;
	const { floor, trunc } = Math;
	const Big = BigInt;
	const Memory = ArrayBuffer;
	const Counts = Uint32Array;
	const Bytes = Uint8Array;
	const ErrorClass = Error;
	const { isNaN } = Number;
	const entriesOfMap = Map.prototype.forEach;
	const entriesOfSet = Set.prototype.forEach;
	const vectors = {
		u8: Uint8Array,
		u16: Uint16Array,
		u32: Uint32Array,
		u64: BigInt64Array,
		i8: Int8Array,
		i16: Int16Array,
		i32: Int32Array,
		i64: BigInt64Array,
		f32: Float32Array,
		f64: Float64Array,
	} as const;

	type Callable = (...args: unknown[]) => unknown;
	type State = Record<string, unknown>;

	/** An error of Proton. All others are thrown by the code of the user. */
	class Failure {
		readonly code: string;
		readonly message: string;
		constructor(code: string, message: string) {
			this.code = code;
			this.message = message;
		}
	}
	const fail = (code: string, message: string): never => {
		throw new Failure(code, message);
	};

	function textOf(value: unknown): string {
		try {
			return Text(value);
		} catch {
			return "";
		}
	}

	/** An error as the engine writes it when nobody catches it. */
	function uncaught(error: unknown): string {
		if (typeof error !== "object" || error === null || error instanceof ErrorClass) return `Uncaught ${textOf(error)}`;
		if ("stack" in error && "message" in error) return `Uncaught ${textOf(error)}`;
		const { constructor } = error as { constructor?: { name?: unknown } };
		return `Uncaught #<${typeof constructor?.name === "string" ? constructor.name : "Object"}>`;
	}

	// The console

	let log: string[] = [];

	function shown(value: unknown): string {
		if (typeof value === "string") return value;
		if (typeof value !== "object" || value === null) return typeof value === "function" ? "undefined" : Text(value);
		const items: unknown[] = [];
		let count = 0;
		try {
			apply(entriesOfMap, value, [
				(inner: unknown, key: unknown) => {
					items[count++] = key;
					items[count++] = inner;
				},
			]);
			return Text(items);
		} catch {}
		try {
			apply(entriesOfSet, value, [
				(inner: unknown) => {
					items[count++] = inner;
				},
			]);
			return Text(items);
		} catch {}
		return value instanceof RegExp ? Text(value) : Text(stringify(value));
	}

	const console = {
		log(...values: unknown[]): void {
			let line = "";
			try {
				for (let i = 0; i < values.length; i++) line += (i > 0 ? " " : "") + shown(values[i]);
				if (log.length < 1000) log[log.length] = line;
			} catch {}
		},
	};

	// Arguments

	function toList(column: Wire, start: number, end: number): unknown[] {
		const list = new List(end - start);
		switch (column.kind) {
			case "number":
			case "bool": {
				const { data } = column;
				const isBool = column.kind === "bool";
				for (let row = start; row < end; row++) list[row - start] = isBool ? data[row] !== 0 : data[row];
				break;
			}
			case "date":
				for (let row = start; row < end; row++) list[row - start] = new Time(column.data[row]!);
				break;
			case "text":
				host.decode(column.chars, column.offsets, start, end, list as string[]);
				break;
			case "array":
				for (let row = start; row < end; row++) list[row - start] = toList(column.data, column.offsets[row]!, column.offsets[row + 1]!);
				break;
			case "nullable": {
				const inner = toList(column.data, start, end);
				for (let row = start; row < end; row++) list[row - start] = column.nulls[row] === 0 ? inner[row - start] : null;
				break;
			}
			case "tuple":
				for (let row = start; row < end; row++) list[row - start] = {};
				for (let i = 0; i < column.elements.length; i++) {
					const inner = toList(column.elements[i]!, start, end);
					for (let row = 0; row < inner.length; row++) (list[row] as unknown[])[i] = inner[row];
				}
		}
		return list;
	}

	// Results

	/** Collects values for a column. */
	interface Target {
		readonly size: number;
		add(value: unknown): void;
		finish(): Wire;
	}

	const mismatch = (expected: string, value: unknown): never => fail("TYPE_MISMATCH", `Expected ${expected}, typeof=${typeof value}`);

	/** As a 64-bit integer; what does not fit becomes the nearest one. */
	function toBig(value: number): bigint {
		if (isNaN(value)) return 0n;
		if (value >= 2 ** 63) return 9223372036854775807n;
		if (value <= -(2 ** 63)) return -9223372036854775808n;
		return Big(trunc(value));
	}

	class NumberTarget implements Target {
		size = 0;
		#data: { [index: number]: number | bigint; readonly length: number };
		/** The same memory in halves of 64-bit integers. */
		#halves: Uint32Array | undefined;
		readonly #isBig: boolean;
		readonly #isBool: boolean;
		readonly #Vector: (typeof vectors)[keyof typeof vectors];

		constructor(as: keyof typeof vectors, capacity: number) {
			this.#Vector = vectors[as];
			this.#isBig = as === "i64" || as === "u64";
			this.#data = this.#newData(capacity);
			this.#isBool = as === "u8";
		}

		add(value: unknown): void {
			if (this.size === this.#data.length) this.#resize(this.size * 2 + 8);
			if (typeof value === "number") {
				if (this.#halves) this.#addBig(value, this.#halves);
				else this.#data[this.size++] = value;
			} else if (this.#isBool && typeof value === "boolean") this.#data[this.size++] = value ? 1 : 0;
			else mismatch("Number", value);
		}

		#addBig(value: number, halves: Uint32Array): void {
			const place = this.size++;
			if (value > -(2 ** 53) && value < 2 ** 53) {
				const whole = trunc(value);
				halves[place * 2] = whole >>> 0;
				halves[place * 2 + 1] = floor(whole / 2 ** 32);
			} else this.#data[place] = toBig(value);
		}

		#newData(length: number): { [index: number]: number | bigint; readonly length: number } {
			if (!this.#isBig) return new this.#Vector(length);
			const memory = new Memory(length * 8);
			this.#halves = new Counts(memory);
			return new this.#Vector(memory);
		}

		#resize(length: number): void {
			const old = this.#data;
			const data = this.#newData(length);
			for (let i = 0; i < this.size; i++) data[i] = old[i]!;
			this.#data = data;
		}

		finish(): Wire {
			if (this.#data.length !== this.size) this.#resize(this.size);
			return { kind: "number", data: this.#data as unknown as Float64Array };
		}
	}

	class TextTarget implements Target {
		size = 0;
		readonly #strings: string[] = [];

		add(value: unknown): void {
			if (typeof value === "number") this.#strings[this.size++] = `${value}`;
			else if (typeof value === "string") this.#strings[this.size++] = value;
			else mismatch("String", value);
		}

		finish(): Wire {
			const { offsets, chars } = host.encode(this.#strings);
			return { kind: "text", offsets, chars };
		}
	}

	class DateTarget implements Target {
		readonly #numbers: NumberTarget;
		readonly #name: string;

		constructor(name: string, capacity: number) {
			this.#name = name;
			this.#numbers = new NumberTarget("f64", capacity);
		}

		get size(): number {
			return this.#numbers.size;
		}

		add(value: unknown): void {
			let time: unknown;
			if (typeof value === "number") time = value;
			else if (typeof value === "string") time = apply(getTime, new Time(value), []);
			else {
				try {
					time = apply(getTime, value, []);
				} catch {
					fail("TYPE_MISMATCH", `Expected Date, Number, or String for ${this.#name} type, got ${typeof value}`);
				}
			}
			this.#numbers.add(time);
		}

		finish(): Wire {
			return { kind: "date", data: (this.#numbers.finish() as { data: Float64Array }).data };
		}
	}

	class Marks {
		size = 0;
		#data: Uint8Array;

		constructor(capacity: number) {
			this.#data = new Bytes(capacity);
		}

		add(mark: number): void {
			if (this.size === this.#data.length) this.#resize(this.size * 2 + 8);
			this.#data[this.size++] = mark;
		}

		#resize(length: number): void {
			const data = new Bytes(length);
			for (let i = 0; i < this.size; i++) data[i] = this.#data[i]!;
			this.#data = data;
		}

		finish(): Uint8Array {
			if (this.#data.length !== this.size) this.#resize(this.size);
			return this.#data;
		}
	}

	class NullableTarget implements Target {
		readonly #nested: Target;
		readonly #nulls: Marks;
		readonly #empty: unknown;

		constructor(nested: Shape, capacity: number) {
			this.#nested = targetFor(nested, capacity);
			this.#nulls = new Marks(capacity);
			this.#empty = nested.kind === "text" ? "" : 0;
		}

		get size(): number {
			return this.#nulls.size;
		}

		#addOne(value: unknown): void {
			this.#nested.add(value === null ? this.#empty : value);
			this.#nulls.add(value === null ? 1 : 0);
		}

		add(value: unknown): void {
			// Each item of an array counts as a value of its own.
			if (isArray(value)) for (let i = 0; i < value.length; i++) this.#addOne(value[i]);
			else this.#addOne(value);
		}

		finish(): Wire {
			return { kind: "nullable", nulls: this.#nulls.finish(), data: this.#nested.finish() };
		}
	}

	class ArrayTarget implements Target {
		size = 0;
		readonly #nested: Target;
		#offsets: Uint32Array;

		constructor(nested: Shape, capacity: number) {
			this.#nested = targetFor(nested, capacity);
			this.#offsets = new Counts(capacity + 1);
		}

		#resize(length: number): void {
			const offsets = new Counts(length);
			for (let i = 0; i <= this.size; i++) offsets[i] = this.#offsets[i]!;
			this.#offsets = offsets;
		}

		add(value: unknown): void {
			if (!isArray(value)) fail("ILLEGAL_TYPE_OF_ARGUMENT", `UDF expect return Array but got ${typeof value}`);
			const items = value as unknown[];
			for (let i = 0; i < items.length; i++) this.#nested.add(items[i]);
			if (this.size + 1 === this.#offsets.length) this.#resize(this.size * 2 + 8);
			this.#offsets[++this.size] = this.#nested.size;
		}

		finish(): Wire {
			if (this.#offsets.length !== this.size + 1) this.#resize(this.size + 1);
			return { kind: "array", offsets: this.#offsets, data: this.#nested.finish() };
		}
	}

	class TupleTarget implements Target {
		size = 0;
		readonly #names: readonly string[];
		readonly #elements: Target[] = [];

		constructor(names: readonly string[], shapes: readonly Shape[], capacity: number) {
			this.#names = names;
			for (let i = 0; i < shapes.length; i++) this.#elements[i] = targetFor(shapes[i]!, capacity);
		}

		add(value: unknown): void {
			if ((typeof value !== "object" && typeof value !== "function") || value === null) {
				fail("TYPE_MISMATCH", "the result result is Tuple type, but the UDF does not return Object");
			}
			for (let i = 0; i < this.#names.length; i++) {
				const name = this.#names[i]!;
				const element = (value as Record<string, unknown>)[name];
				if (element === undefined) fail("TYPE_MISMATCH", `invalid result, the UDF does not return object with ${name} property`);
				this.#elements[i]!.add(element);
			}
			this.size++;
		}

		finish(): Wire {
			const elements: Wire[] = [];
			for (let i = 0; i < this.#elements.length; i++) elements[i] = this.#elements[i]!.finish();
			return { kind: "tuple", elements, size: this.size };
		}
	}

	/** For types that a result cannot have. */
	class NoTarget implements Target {
		size = 0;

		add(): void {
			this.size++;
		}

		finish(): Wire {
			return { kind: "none", size: this.size };
		}
	}

	function targetFor(shape: Shape, capacity: number): Target {
		switch (shape.kind) {
			case "number":
				return new NumberTarget(shape.as, capacity);
			case "text":
				return new TextTarget();
			case "date":
				return new DateTarget(shape.name, capacity);
			case "nullable":
				return new NullableTarget(shape.of, capacity);
			case "array":
				return new ArrayTarget(shape.of, capacity);
			case "tuple":
				return new TupleTarget(shape.names, shape.of, capacity);
			case "unknown":
			case "none":
				return new NoTarget();
		}
	}

	function addEach(returned: unknown, target: Target): void {
		if (!isArray(returned)) fail("ILLEGAL_TYPE_OF_ARGUMENT", `UDF should return Array but got ${typeof returned}`);
		const values = returned as unknown[];
		for (let i = 0; i < values.length; i++) target.add(values[i]);
	}

	const problemOf = (error: unknown): string | undefined => (error instanceof Failure ? error.message : undefined);
	const globals = { console, ...host.makeDictionaryFunctions({ ask: host.ask, toList, targetFor, problemOf }) };

	// The function

	let name = "";
	let result: Shape = { kind: "none" };
	let scalar: Callable | undefined;

	/** Runs the source, and gives what it has defined under the name of the function. */
	function evaluate(source: string): unknown {
		let run: () => unknown;
		try {
			run = host.compile(source, name, globals);
		} catch (error) {
			return fail("UDF_COMPILE_ERROR", `the JavaScript UDF ${name} is invalid. Detail error: ${uncaught(error)}`);
		}
		try {
			return run();
		} catch (error) {
			return fail("UDF_COMPILE_ERROR", `The JavaScript UDF ${name} is invalid. Detail error: ${uncaught(error)}:${textOf(error)}`);
		}
	}

	function loadScalar(source: string, isCheck: boolean): CodeResponse {
		const found = evaluate(source);
		if (typeof found !== "function") {
			const what = isCheck ? `'${name}' is invalid since the function '${name}' is not defined` : `${name} is invalid`;
			fail("UDF_COMPILE_ERROR", `the JavaScript UDF ${what}`);
		}
		scalar = found as Callable;
		return {};
	}

	function call(args: readonly Wire[]): CodeResponse {
		const values: unknown[] = [];
		let rows = 0;
		for (let i = 0; i < args.length; i++) {
			rows = sizeOf(args[i]!);
			values[i] = toList(args[i]!, 0, rows);
		}
		const target = targetFor(result, rows);
		const returned = invoke(scalar!, host.self, values, "UDF_INTERNAL_ERROR", `call JavaScript UDF '${name}' failed`);
		// Nobody asks for the result of a function that an alert calls.
		if (result.kind !== "none") addEach(returned, target);
		return { data: target.finish() };
	}

	function sizeOf(column: Wire): number {
		switch (column.kind) {
			case "text":
			case "array":
				return column.offsets.length - 1;
			case "nullable":
				return column.nulls.length;
			case "tuple":
			case "none":
				return column.size;
			default:
				return column.data.length;
		}
	}

	function invoke(callee: Callable, self: unknown, args: unknown[], code: string, what: string): unknown {
		try {
			return apply(callee, self, args);
		} catch (error) {
			return fail(code, `${what}:${textOf(error)}`);
		}
	}

	// Aggregate functions

	const members = ["initialize", "process", "finalize", "merge", "serialize", "deserialize"] as const;
	const methods: { [Name in (typeof members)[number]]?: Callable } = create(null);
	let blueprint: State = {};
	let isPlain = false;
	let ownEmit = false;
	const states: State[] = [];
	/** Results that a function with its own emit has announced. */
	const emits: number[] = [];

	function checkMembers(): void {
		const missing = (member: string) =>
			`Missing required member function: '${member}'. Please refer to the JavaScript UDA documents for details`;
		const invalid = (problem: string): never => fail("UDF_COMPILE_ERROR", `the JavaScript UDA ${name} is invalid. ${problem}`);
		for (let i = 0; i < 3; i++) if (typeof blueprint[members[i]!] !== "function") invalid(missing(members[i]!));
		const keys = ownKeys(blueprint);
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i]!;
			if (typeof key === "symbol" || typeof blueprint[key] === "function" || key === "has_customized_emit") continue;
			invalid(
				`It contains non-function data member : '${key}'. JavaScript UDA can contain only required data members and member functions. Please refer to the JavaScript UDA documents for details`,
			);
		}
	}

	function loadAggregate(source: string, isCheck: boolean): CodeResponse {
		const found = evaluate(`var ${name}=${source};`);
		if ((typeof found !== "object" && typeof found !== "function") || found === null) {
			fail(
				"UDF_COMPILE_ERROR",
				isCheck ? `the JavaScript UDA ${name} is invalid. The UDA object '${name}' is not defined` : "JavaScript UDA is not valid",
			);
		}
		blueprint = found as State;
		if (isCheck) {
			checkMembers();
			return { ownEmit: blueprint.has_customized_emit === true };
		}
		for (let i = 0; i < members.length; i++) {
			const member = blueprint[members[i]!];
			if (typeof member === "function") methods[members[i]!] = member as Callable;
			else if (members[i] === "process" || members[i] === "finalize") {
				fail("UDF_COMPILE_ERROR", `'${members[i]}' function is required in JavaScript UDA`);
			}
		}
		const { has_customized_emit: emit } = blueprint;
		if (emit !== undefined && typeof emit !== "boolean") mismatch("Boolean", emit);
		ownEmit = emit === true;
		isPlain = getPrototypeOf(blueprint) === plainPrototype;
		const keys = ownKeys(blueprint);
		const descriptors = getOwnPropertyDescriptors(blueprint) as Record<string | symbol, PropertyDescriptor>;
		for (let i = 0; i < keys.length; i++) {
			const { get, set, enumerable } = descriptors[keys[i]!]!;
			if (get || set || !enumerable) isPlain = false;
		}
		return {};
	}

	function newState(): State {
		const state = isPlain ? { ...blueprint } : (create(getPrototypeOf(blueprint), getOwnPropertyDescriptors(blueprint)) as State);
		if (methods.initialize) {
			invoke(methods.initialize, state, [], "UDF_INTERNAL_ERROR", "Failed to invoke 'initialize' function of JavaScript UDA");
		}
		return state;
	}

	function createStates(ids: Uint32Array): CodeResponse {
		for (let i = 0; i < ids.length; i++) {
			states[ids[i]!] = newState();
			emits[ids[i]!] = 0;
		}
		return {};
	}

	function process(ids: Uint32Array, ends: Uint32Array, args: readonly Wire[]): CodeResponse {
		const counts = ownEmit ? new Counts(ids.length) : undefined;
		let start = 0;
		for (let i = 0; i < ids.length; i++) {
			const values: unknown[] = [];
			for (let j = 0; j < args.length; j++) values[j] = toList(args[j]!, start, ends[i]!);
			start = ends[i]!;
			const what = `Failed to invoke JavaScript user defined aggregation function : ${name}`;
			const returned = invoke(methods.process!, states[ids[i]!], values, "AGGREGATE_FUNCTION_THROW", what);
			if (!counts) continue;
			let count = 0;
			if (returned !== undefined) {
				if (typeof returned !== "number") mismatch("Number", returned);
				count = returned as number;
			}
			counts[i] = count;
			emits[ids[i]!] = counts[i]!;
		}
		return counts ? { counts } : {};
	}

	function finalize(ids: Uint32Array): CodeResponse {
		const target = targetFor(result, ids.length);
		const counts = new Counts(ids.length);
		for (let i = 0; i < ids.length; i++) {
			const id = ids[i]!;
			const count = emits[id]!;
			if (ownEmit && count === 0) continue;
			const what = "Failed to invoke 'finalize' function of JavaScript UDA";
			const returned = invoke(methods.finalize!, states[id], [], "UDF_INTERNAL_ERROR", what);
			if (returned === null || returned === undefined) {
				fail("UDF_INTERNAL_ERROR", "Javascript UDA does not return the aggregate result");
			}
			const before = target.size;
			if (ownEmit) {
				if (!isArray(returned)) return fail("UDF_INTERNAL_ERROR", "Javascript UDA does not return the aggregate results in array");
				if (returned.length !== count) {
					fail("UDF_INTERNAL_ERROR", `Javascript UDA should emit ${count} times but only return ${returned.length} results`);
				}
				addEach(returned, target);
				emits[id] = 0;
			} else target.add(returned);
			counts[i] = target.size - before;
		}
		return { data: target.finish(), counts };
	}

	function savedState(id: number, code: string, inWhat: string): string {
		const what = `Failed to invoke 'serialize' function of JavaScript UDA${inWhat}`;
		const text = invoke(methods.serialize!, states[id], [], code, what);
		if (typeof text === "number") return `${text}`;
		return typeof text === "string" ? text : mismatch("String", text);
	}

	const savedForMerge = (id: number): string => savedState(id, "UDF_INTERNAL_ERROR", " in 'merge' function");

	const notImplemented = (functions: string, action: string): never =>
		fail("NOT_IMPLEMENTED", `JavaScript UDA doesn't define ${functions} function. Can't do proper state ${action}`);

	function serialize(ids: Uint32Array, isForMerge: boolean): CodeResponse {
		if (isForMerge && !methods.serialize) notImplemented("'serialize' or 'merge'", "merge");
		if (!methods.serialize) notImplemented("'serialize'", "serialization");
		const strings: string[] = [];
		for (let i = 0; i < ids.length; i++) {
			strings[i] = isForMerge ? savedForMerge(ids[i]!) : savedState(ids[i]!, "AGGREGATE_FUNCTION_THROW", "");
		}
		const { offsets, chars } = host.encode(strings);
		return { data: { kind: "text", offsets, chars } };
	}

	function deserialize(ids: Uint32Array, data: Wire): CodeResponse {
		createStates(ids);
		if (!methods.deserialize) notImplemented("'deserialize'", "deserialization");
		const saved = toList(data, 0, ids.length);
		const what = "Failed to invoke 'deserialize' function of JavaScript UDA";
		for (let i = 0; i < ids.length; i++) invoke(methods.deserialize!, states[ids[i]!], [saved[i]], "UDF_INTERNAL_ERROR", what);
		return {};
	}

	/** Merges states that are here, or those that were saved elsewhere. */
	function merge(ids: Uint32Array, from: Uint32Array | undefined, data?: Wire): CodeResponse {
		if (!methods.serialize || !methods.merge) notImplemented("'serialize' or 'merge'", "merge");
		const saved = data && toList(data, 0, ids.length);
		const what = "Failed to invoke 'merge' function of JavaScript UDA";
		for (let i = 0; i < ids.length; i++) {
			const text = saved ? saved[i] : savedForMerge(from![i]!);
			invoke(methods.merge!, states[ids[i]!], [text], "UDF_INTERNAL_ERROR", what);
		}
		return {};
	}

	function answer(request: CodeRequest): CodeResponse {
		switch (request.do) {
			case "check":
			case "load": {
				const isCheck = request.do === "check";
				name = request.name;
				if (!isCheck) result = request.result;
				if (!isCheck) host.checkMemory(fail);
				const source = request.source as string;
				return request.isAggregate ? loadAggregate(source, isCheck) : loadScalar(source, isCheck);
			}
			case "call":
				return call(request.args);
			case "create":
				host.checkMemory(fail);
				return createStates(request.states);
			case "process":
				host.checkMemory(fail);
				return process(request.states, request.ends, request.args);
			case "finalize":
				return finalize(request.states);
			case "serialize":
				return serialize(request.states, request.isForMerge === true);
			case "deserialize":
				return deserialize(request.states, request.data);
			case "merge":
				return merge(request.states, request.from);
			case "mergeSaved":
				return merge(request.states, undefined, request.data);
			case "drop":
				for (let i = 0; i < request.states.length; i++) states[request.states[i]!] = blueprint;
				return {};
		}
	}

	/** Why there is no function to call. */
	let broken: CodeResponse | undefined;

	return (request) => {
		if (broken) return broken;
		log = [];
		let response: CodeResponse;
		try {
			response = answer(request);
		} catch (error) {
			response = {
				error:
					error instanceof Failure
						? { code: error.code, message: error.message }
						: { code: "UDF_INTERNAL_ERROR", message: `call JavaScript UDF '${name}' failed:${textOf(error)}` },
			};
		}
		if (request.do === "load" && response.error) broken = response;
		return log.length > 0 ? { ...response, log } : response;
	};
}
