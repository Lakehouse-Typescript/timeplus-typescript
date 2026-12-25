/** The parts that names of C++ symbols are made of, and how they are printed. */

/** Precedence of operators, from the strongest on. */
export const precedence = {
	primary: 0,
	postfix: 1,
	unary: 2,
	cast: 3,
	memberPointer: 4,
	multiplicative: 5,
	additive: 6,
	shift: 7,
	spaceship: 8,
	relational: 9,
	equality: 10,
	and: 11,
	xor: 12,
	or: 13,
	andIf: 14,
	orIf: 15,
	conditional: 16,
	assign: 17,
	comma: 18,
	none: 19,
} as const;

/** Short symbols can stand for endless names, as each part may refer to earlier ones more than once. */
const mostLetters = 1 << 24;

/** Text that grows, and what the printing of a part depends on. */
export class Output {
	text = "";
	/** Which element of parameter packs is printed, and how many there are; `packSize` is infinite while no pack was met. */
	packIndex = Number.POSITIVE_INFINITY;
	packSize = Number.POSITIVE_INFINITY;
	/** Brackets that are open since the last `<`; without them a `>` would end the template arguments. */
	depth = 1;

	open(): void {
		this.depth++;
		this.text += "(";
	}

	close(): void {
		this.depth--;
		this.text += ")";
	}

	/** Prints something between `<` and `>`. */
	angles(print: () => void): void {
		const { depth } = this;
		this.depth = 0;
		this.text += "<";
		print();
		this.text += ">";
		this.depth = depth;
	}
}

/** Declarations of C++ wrap around names, so most types have a left and a right part, as in `int (*)[3]`. */
export abstract class Node {
	get precedence(): number {
		return precedence.primary;
	}

	/** The name without its scope and its template arguments, for constructors. */
	get baseName(): string {
		return "";
	}

	abstract printLeft(out: Output): void;
	printRight(_out: Output): void {}

	hasRight(_out: Output): boolean {
		return false;
	}

	isArray(_out: Output): boolean {
		return false;
	}

	isFunction(_out: Output): boolean {
		return false;
	}

	/** What stands here in the end, if this is a parameter. */
	resolved(_out: Output): Node {
		return this;
	}

	print(out: Output): void {
		if (out.text.length > mostLetters) throw new RangeError("The name of the symbol is too long");
		this.printLeft(out);
		if (this.hasRight(out)) this.printRight(out);
	}

	/** Prints it in brackets if it binds weaker than what is around it. */
	printOperand(out: Output, around: number = precedence.none, strictly = false): void {
		const needsBrackets = this.precedence >= around + (strictly ? 1 : 0);
		if (needsBrackets) out.open();
		this.print(out);
		if (needsBrackets) out.close();
	}
}

export function printList(out: Output, nodes: readonly Node[]): void {
	let isFirst = true;
	for (const node of nodes) {
		const before = out.text;
		if (!isFirst) out.text += ", ";
		const { length } = out.text;
		node.printOperand(out, precedence.comma);
		// Empty packs leave no comma.
		if (out.text.length === length) out.text = before;
		else isFirst = false;
	}
}

function printInBrackets(out: Output, nodes: readonly Node[]): void {
	out.open();
	printList(out, nodes);
	out.close();
}

export class Name extends Node {
	readonly name: string;

	constructor(name: string) {
		super();
		this.name = name;
	}

	override get baseName(): string {
		return this.name;
	}

	printLeft(out: Output): void {
		out.text += this.name;
	}
}

type Piece = string | Node;

/** Some parts one after the other. */
export class Sequence extends Node {
	readonly #pieces: readonly Piece[];
	readonly #base: Node | undefined;
	readonly #precedence: number;

	constructor(pieces: readonly Piece[], options: { readonly base?: Node; readonly precedence?: number } = {}) {
		super();
		this.#pieces = pieces;
		this.#base = options.base;
		this.#precedence = options.precedence ?? precedence.primary;
	}

	override get precedence(): number {
		return this.#precedence;
	}

	override get baseName(): string {
		return this.#base?.baseName ?? "";
	}

	printLeft(out: Output): void {
		for (const piece of this.#pieces) {
			if (typeof piece === "string") out.text += piece;
			else piece.print(out);
		}
	}
}

/** Something that is printed by a function. */
export class Custom extends Node {
	readonly #print: (out: Output) => void;
	readonly #precedence: number;

	constructor(print: (out: Output) => void, weight: number = precedence.primary) {
		super();
		this.#print = print;
		this.#precedence = weight;
	}

	override get precedence(): number {
		return this.#precedence;
	}

	printLeft(out: Output): void {
		this.#print(out);
	}
}

/** Prints only the left part of a node, and something behind it. */
export class LeftOnly extends Node {
	readonly #child: Node;
	readonly #prefix: string;
	readonly #suffix: string;

	constructor(child: Node, prefix: string, suffix: string) {
		super();
		this.#child = child;
		this.#prefix = prefix;
		this.#suffix = suffix;
	}

	override get baseName(): string {
		return this.#child.baseName;
	}

	printLeft(out: Output): void {
		out.text += this.#prefix;
		this.#child.printLeft(out);
		out.text += this.#suffix;
	}
}

/** A type with `const`, `volatile` or `restrict`. */
export class Qualified extends Node {
	readonly #child: Node;
	readonly #qualifiers: string;

	constructor(child: Node, qualifiers: string) {
		super();
		this.#child = child;
		this.#qualifiers = qualifiers;
	}

	override hasRight(out: Output): boolean {
		return this.#child.hasRight(out);
	}

	override isArray(out: Output): boolean {
		return this.#child.isArray(out);
	}

	override isFunction(out: Output): boolean {
		return this.#child.isFunction(out);
	}

	printLeft(out: Output): void {
		this.#child.printLeft(out);
		out.text += this.#qualifiers;
	}

	override printRight(out: Output): void {
		this.#child.printRight(out);
	}
}

export class ObjcProtocol extends Node {
	readonly type: Node;
	readonly protocol: string;

	constructor(type: Node, protocol: string) {
		super();
		this.type = type;
		this.protocol = protocol;
	}

	get isObject(): boolean {
		return this.type instanceof Name && this.type.name === "objc_object";
	}

	printLeft(out: Output): void {
		this.type.print(out);
		out.text += `<${this.protocol}>`;
	}
}

const wraps = (node: Node, out: Output): boolean => node.isArray(out) || node.isFunction(out);

export class Pointer extends Node {
	readonly #pointee: Node;

	constructor(pointee: Node) {
		super();
		this.#pointee = pointee;
	}

	override hasRight(out: Output): boolean {
		return this.#pointee.hasRight(out);
	}

	printLeft(out: Output): void {
		const pointee = this.#pointee;
		if (pointee instanceof ObjcProtocol && pointee.isObject) {
			out.text += `id<${pointee.protocol}>`;
			return;
		}
		pointee.printLeft(out);
		if (pointee.isArray(out)) out.text += " ";
		if (wraps(pointee, out)) out.text += "(";
		out.text += "*";
	}

	override printRight(out: Output): void {
		if (wraps(this.#pointee, out)) out.text += ")";
		this.#pointee.printRight(out);
	}
}

export class Reference extends Node {
	readonly #pointee: Node;
	readonly #isRvalue: boolean;
	#isPrinting = false;

	constructor(pointee: Node, isRvalue: boolean) {
		super();
		this.#pointee = pointee;
		this.#isRvalue = isRvalue;
	}

	override hasRight(out: Output): boolean {
		return this.#pointee.hasRight(out);
	}

	/** References to references are one: `& &&` is `&`. */
	#collapse(out: Output): { pointee: Node; isRvalue: boolean } | undefined {
		let pointee = this.#pointee;
		let isRvalue = this.#isRvalue;
		const seen = new Set<Node>();
		for (;;) {
			const node = pointee.resolved(out);
			if (!(node instanceof Reference)) return { pointee, isRvalue };
			if (seen.has(node)) return undefined;
			seen.add(node);
			pointee = node.#pointee;
			isRvalue &&= node.#isRvalue;
		}
	}

	#guarded(out: Output, print: (pointee: Node, isRvalue: boolean) => void): void {
		if (this.#isPrinting) return;
		this.#isPrinting = true;
		const collapsed = this.#collapse(out);
		if (collapsed) print(collapsed.pointee, collapsed.isRvalue);
		this.#isPrinting = false;
	}

	printLeft(out: Output): void {
		this.#guarded(out, (pointee, isRvalue) => {
			pointee.printLeft(out);
			if (pointee.isArray(out)) out.text += " ";
			if (wraps(pointee, out)) out.text += "(";
			out.text += isRvalue ? "&&" : "&";
		});
	}

	override printRight(out: Output): void {
		this.#guarded(out, (pointee) => {
			if (wraps(pointee, out)) out.text += ")";
			pointee.printRight(out);
		});
	}
}

export class MemberPointer extends Node {
	readonly #scope: Node;
	readonly #member: Node;

	constructor(scope: Node, member: Node) {
		super();
		this.#scope = scope;
		this.#member = member;
	}

	override hasRight(out: Output): boolean {
		return this.#member.hasRight(out);
	}

	printLeft(out: Output): void {
		this.#member.printLeft(out);
		out.text += wraps(this.#member, out) ? "(" : " ";
		this.#scope.print(out);
		out.text += "::*";
	}

	override printRight(out: Output): void {
		if (wraps(this.#member, out)) out.text += ")";
		this.#member.printRight(out);
	}
}

export class ArrayOf extends Node {
	readonly #element: Node;
	readonly #size: Node | undefined;

	constructor(element: Node, size: Node | undefined) {
		super();
		this.#element = element;
		this.#size = size;
	}

	override hasRight(): boolean {
		return true;
	}

	override isArray(): boolean {
		return true;
	}

	printLeft(out: Output): void {
		this.#element.printLeft(out);
	}

	override printRight(out: Output): void {
		out.text += out.text.endsWith("]") ? "[" : " [";
		this.#size?.print(out);
		out.text += "]";
		this.#element.printRight(out);
	}
}

interface FunctionParts {
	readonly result?: Node | undefined;
	/** Undefined for types, which have no name. */
	readonly name?: Node | undefined;
	readonly parameters: readonly Node[];
	/** ` const`, ` &` and the like. */
	readonly qualifiers: string;
	/** The exception specification of a type, or the attributes of a function. */
	readonly suffix?: Node | undefined;
}

/** The type of a function, or a function with its name and parameters. */
export class FunctionNode extends Node {
	readonly #parts: FunctionParts;

	constructor(parts: FunctionParts) {
		super();
		this.#parts = parts;
	}

	override hasRight(): boolean {
		return true;
	}

	override isFunction(): boolean {
		return true;
	}

	printLeft(out: Output): void {
		const { result, name } = this.#parts;
		if (result) {
			result.printLeft(out);
			if (!name || !result.hasRight(out)) out.text += " ";
		}
		name?.print(out);
	}

	override printRight(out: Output): void {
		const { result, parameters, qualifiers, suffix } = this.#parts;
		printInBrackets(out, parameters);
		result?.printRight(out);
		out.text += qualifiers;
		suffix?.print(out);
	}
}

/** A name in a scope: `scope::name`. */
export const inScope = (scope: Node, name: Node): Node => new Sequence([scope, "::", name], { base: name });

/** A name with its template arguments. */
export class Instance extends Sequence {}

/** `std::string` and others that have an own short form. */
export class Standard extends Node {
	readonly #name: string;

	constructor(name: string) {
		super();
		this.#name = name;
	}

	override get baseName(): string {
		return this.#name;
	}

	printLeft(out: Output): void {
		out.text += `std::${this.#name}`;
	}

	/** The template behind the short form, which is what constructors and destructors belong to. */
	get expanded(): Node {
		if (this.#name === "allocator" || this.#name.startsWith("basic_")) return this;
		const allocator = this.#name === "string" ? ", std::allocator<char>" : "";
		const name = new Name(`basic_${this.#name}`);
		return new Sequence(["std::", name, `<char, std::char_traits<char>${allocator}>`], { base: name });
	}
}

/** A template argument that is a list of arguments. */
export class ArgumentPack extends Node {
	readonly elements: readonly Node[];

	constructor(elements: readonly Node[]) {
		super();
		this.elements = elements;
	}

	printLeft(out: Output): void {
		printList(out, this.elements);
	}
}

/** A parameter that stands for one element of a pack after the other. */
export class Pack extends Node {
	readonly #elements: readonly Node[];

	constructor(elements: readonly Node[]) {
		super();
		this.#elements = elements;
	}

	#current(out: Output): Node | undefined {
		if (out.packSize === Number.POSITIVE_INFINITY) {
			out.packSize = this.#elements.length;
			out.packIndex = 0;
		}
		return this.#elements[out.packIndex];
	}

	override resolved(out: Output): Node {
		return this.#current(out)?.resolved(out) ?? this;
	}

	override hasRight(out: Output): boolean {
		return this.#current(out)?.hasRight(out) ?? false;
	}

	override isArray(out: Output): boolean {
		return this.#current(out)?.isArray(out) ?? false;
	}

	override isFunction(out: Output): boolean {
		return this.#current(out)?.isFunction(out) ?? false;
	}

	printLeft(out: Output): void {
		this.#current(out)?.printLeft(out);
	}

	override printRight(out: Output): void {
		this.#current(out)?.printRight(out);
	}
}

/** Prints something for all elements of the pack in it. */
export class Expansion extends Node {
	readonly #child: Node;

	constructor(child: Node) {
		super();
		this.#child = child;
	}

	printLeft(out: Output): void {
		const { packIndex, packSize, text } = out;
		out.packIndex = Number.POSITIVE_INFINITY;
		out.packSize = Number.POSITIVE_INFINITY;
		this.#child.print(out);
		if (out.packSize === Number.POSITIVE_INFINITY) out.text += "...";
		else if (out.packSize === 0) out.text = text;
		else {
			for (let i = 1; i < out.packSize; i++) {
				out.text += ", ";
				out.packIndex = i;
				this.#child.print(out);
			}
		}
		out.packIndex = packIndex;
		out.packSize = packSize;
	}
}

/** A template parameter whose argument comes later in the symbol. */
export class ForwardReference extends Node {
	readonly index: number;
	target: Node | undefined;
	#isBusy = false;

	constructor(index: number) {
		super();
		this.index = index;
	}

	/** Parameters that refer to themselves are left out. */
	#guarded<T>(use: (target: Node) => T, otherwise: T): T {
		if (this.#isBusy || !this.target) return otherwise;
		this.#isBusy = true;
		const result = use(this.target);
		this.#isBusy = false;
		return result;
	}

	override resolved(out: Output): Node {
		return this.#guarded<Node>((target) => target.resolved(out), this);
	}

	override hasRight(out: Output): boolean {
		return this.#guarded((target) => target.hasRight(out), false);
	}

	override isArray(out: Output): boolean {
		return this.#guarded((target) => target.isArray(out), false);
	}

	override isFunction(out: Output): boolean {
		return this.#guarded((target) => target.isFunction(out), false);
	}

	printLeft(out: Output): void {
		this.#guarded((target) => target.printLeft(out), undefined);
	}

	override printRight(out: Output): void {
		this.#guarded((target) => target.printRight(out), undefined);
	}
}

/** The declaration of a template parameter of a lambda, with the name between its two parts. */
export class ParameterDeclaration extends Node {
	readonly #left: (out: Output) => void;
	readonly #right: (out: Output) => void;

	constructor(left: (out: Output) => void, right: (out: Output) => void) {
		super();
		this.#left = left;
		this.#right = right;
	}

	override hasRight(): boolean {
		return true;
	}

	printLeft(out: Output): void {
		this.#left(out);
	}

	override printRight(out: Output): void {
		this.#right(out);
	}
}

interface ClosureParts {
	readonly templateParameters: readonly Node[];
	readonly templateConstraint: Node | undefined;
	readonly parameters: readonly Node[];
	readonly constraint: Node | undefined;
	readonly number: string;
}

/** The type of a lambda. */
export class Closure extends Node {
	readonly #parts: ClosureParts;

	constructor(parts: ClosureParts) {
		super();
		this.#parts = parts;
	}

	printDeclarator(out: Output): void {
		const { templateParameters, templateConstraint, parameters, constraint } = this.#parts;
		if (templateParameters.length > 0) out.angles(() => printList(out, templateParameters));
		if (templateConstraint) {
			templateConstraint.print(out);
			out.text += " ";
		}
		printInBrackets(out, parameters);
		constraint?.print(out);
	}

	printLeft(out: Output): void {
		out.text += `'lambda${this.#parts.number}'`;
		this.printDeclarator(out);
	}
}

/** `lhs op rhs`. */
export function binary(left: Node, operator: string, right: Node, weight: number): Node {
	const isAssignment = weight === precedence.assign;
	return new Custom((out) => {
		// A bare `>` would end the template arguments.
		const needsBrackets = out.depth === 0 && (operator === ">" || operator === ">>");
		if (needsBrackets) out.open();
		left.printOperand(out, isAssignment ? precedence.orIf : weight, !isAssignment);
		out.text += `${operator === "," ? "" : " "}${operator} `;
		right.printOperand(out, weight, isAssignment);
		if (needsBrackets) out.close();
	}, weight);
}

/** `callee(arguments)`, where the callee may be any text or part. */
export function call(callee: Piece, args: readonly Node[], weight: number = precedence.primary): Node {
	return new Custom((out) => {
		if (typeof callee === "string") out.text += callee;
		else callee.print(out);
		printInBrackets(out, args);
	}, weight);
}
