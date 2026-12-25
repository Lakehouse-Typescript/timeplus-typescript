/** Reads expressions, which stand in arguments of templates and in types like `decltype(…)`. */

import { formatHexFloat } from "./hex-float.ts";
import {
	binary,
	type Closure,
	Custom,
	call,
	Expansion,
	inScope,
	LeftOnly,
	Name,
	type Node,
	type Output,
	precedence,
	printList,
	Sequence,
} from "./nodes.ts";
import { type Operator, operators } from "./operators.ts";
import { fail, isDigit, Reader, signed } from "./reader.ts";

/** What is written with a number of this type: a suffix, or a cast if it is longer than three letters. */
const literalTypes: Readonly<Record<string, string>> = {
	w: "wchar_t",
	c: "char",
	a: "signed char",
	h: "unsigned char",
	s: "short",
	t: "unsigned short",
	i: "",
	j: "u",
	l: "l",
	m: "ul",
	x: "ll",
	y: "ull",
	n: "__int128",
	o: "unsigned __int128",
};

/** Something in braces that begins with `.field` or `[index]`. */
class Designator extends Sequence {}

export abstract class ExpressionReader extends Reader {
	/** What later parts of the symbol refer to by number. */
	protected readonly substitutions: Node[] = [];

	protected abstract type(): Node;
	/** A type whose template parameters have no arguments of their own. */
	protected abstract plainType(): Node;
	protected abstract name(): Node;
	protected abstract encoding(): Node;
	protected abstract lambda(): Node;
	protected abstract substitution(): Node;
	protected abstract operatorName(): Node;
	protected abstract maybeInstance(name: Node): Node;
	protected abstract templateParameter(): Node;
	protected abstract templateArgument(): Node;

	protected operator(): Operator | undefined {
		const operator = operators.get(this.text.slice(this.at, this.at + 2));
		if (operator) this.at += 2;
		return operator;
	}

	protected decltype(): Node {
		this.at += 2;
		const node = this.expression();
		this.expect("E");
		return new Sequence(["decltype", inBrackets(node)]);
	}

	#simpleId(): Node {
		return this.maybeInstance(this.sourceName());
	}

	#unresolvedType(): Node {
		const next = this.look();
		if (next !== "T" && next !== "D") return this.substitution();
		const type = next === "T" ? this.templateParameter() : /[tT]/.test(this.look(1)) ? this.decltype() : fail();
		this.substitutions.push(type);
		return type;
	}

	#baseUnresolvedName(): Node {
		if (isDigit(this.look())) return this.#simpleId();
		if (this.take("dn")) return new LeftOnly(isDigit(this.look()) ? this.#simpleId() : this.#unresolvedType(), "~", "");
		this.take("on");
		return this.maybeInstance(this.operatorName());
	}

	#unresolvedName(isGlobal: boolean): Node {
		if (this.take("srN")) {
			let scope = this.maybeInstance(this.#unresolvedType());
			while (!this.take("E")) scope = inScope(scope, this.#simpleId());
			return inScope(scope, this.#baseUnresolvedName());
		}
		const global = (name: Node) => (isGlobal ? new Sequence(["::", name]) : name);
		if (!this.take("sr")) return global(this.#baseUnresolvedName());
		if (!isDigit(this.look())) return inScope(this.maybeInstance(this.#unresolvedType()), this.#baseUnresolvedName());
		let scope = global(this.#simpleId());
		while (!this.take("E")) scope = inScope(scope, this.#simpleId());
		return inScope(scope, this.#baseUnresolvedName());
	}

	protected literal(): Node {
		this.expect("L");
		const code = this.look();
		const type = literalTypes[code];
		if (type !== undefined) {
			this.at++;
			const number = signed(this.neededNumber(true));
			this.expect("E");
			return type.length > 3 ? new Sequence([inBrackets(new Name(type)), number]) : new Name(number + type);
		}
		switch (code) {
			case "b":
				return new Name(this.take("b0E") ? "false" : this.take("b1E") ? "true" : fail());
			case "f":
			case "d":
			case "e": {
				this.at++;
				const pattern = code === "f" ? /[\da-f]{8}E/iy : code === "d" ? /[\da-f]{16}E/iy : /[\da-f]{20}E/iy;
				pattern.lastIndex = this.at;
				const digits = pattern.exec(this.text)?.[0] ?? fail();
				this.at += digits.length;
				return new Name(formatHexFloat(digits.slice(0, -1)));
			}
			case "_": {
				this.expect("_Z");
				const node = this.encoding();
				this.expect("E");
				return node;
			}
			case "A": {
				const node = this.type();
				this.expect("E");
				return new Sequence(['"<', node, '>"']);
			}
			case "D":
				this.expect("Dn");
				this.take("0");
				this.expect("E");
				return new Name("nullptr");
			case "T":
				return fail();
			case "U": {
				this.expect("Ul");
				const closure = this.lambda();
				this.expect("E");
				return new Custom((out) => {
					out.text += "[]";
					(closure as Closure).printDeclarator(out);
					out.text += "{...}";
				});
			}
		}
		const node = this.type();
		const number = signed(this.neededNumber(true));
		this.expect("E");
		return new Sequence([inBrackets(node), number]);
	}

	protected expression(): Node {
		const isGlobal = this.take("gs");
		const operator = this.operator();
		if (operator) return this.#operation(operator, isGlobal);
		if (this.text.length - this.at < 2) return fail();
		switch (this.look()) {
			case "L":
				return this.literal();
			case "T":
				return this.templateParameter();
			case "f":
				return this.look(1) === "p" || (this.look(1) === "L" && isDigit(this.look(2))) ? this.#functionParameter() : this.#fold();
			case "u": {
				this.at++;
				return this.#vendorCall();
			}
		}
		const code = this.text.slice(this.at, this.at + 2);
		switch (code) {
			case "il":
			case "tl": {
				this.at += 2;
				const type = code === "tl" ? this.type() : undefined;
				const values = this.until("E", () => this.#braced());
				return new Custom((out) => {
					type?.print(out);
					out.text += "{";
					printList(out, values);
					out.text += "}";
				});
			}
			case "mc": {
				this.at += 2;
				const type = this.type();
				const node = this.expression();
				this.number(true);
				this.expect("E");
				return new Sequence([inBrackets(type), inBrackets(node)], { precedence: precedence.unary });
			}
			case "nx":
				this.at += 2;
				return new Sequence(["noexcept ", inBrackets(this.expression())], { precedence: precedence.unary });
			case "so":
				this.at += 2;
				return this.#subobject();
			case "sp":
				this.at += 2;
				return new Expansion(this.expression());
			case "sZ": {
				this.at += 2;
				if (this.look() !== "T") return new Sequence(["sizeof... ", inBrackets(this.#functionParameter())]);
				return new Sequence(["sizeof...", inBrackets(new Expansion(this.templateParameter()))]);
			}
			case "sP":
				this.at += 2;
				return call(
					"sizeof... ",
					this.until("E", () => this.templateArgument()),
				);
			case "rq":
			case "rQ": {
				this.at += 2;
				const parameters = code === "rQ" ? this.until("_", () => this.type()) : [];
				const requirements: Node[] = [];
				do requirements.push(this.#requirement());
				while (!this.take("E"));
				return new Custom((out) => {
					out.text += "requires ";
					if (parameters.length > 0) {
						call("", parameters).print(out);
						out.text += " ";
					}
					out.text += "{";
					out.depth++;
					for (const requirement of requirements) requirement.print(out);
					out.depth--;
					out.text += " }";
				});
			}
			case "tr":
				this.at += 2;
				return new Name("throw");
			case "tw":
				this.at += 2;
				return new Sequence(["throw ", this.expression()]);
		}
		return this.#unresolvedName(isGlobal);
	}

	#requirement(): Node {
		if (this.take("T")) return new Sequence([" typename ", this.type(), ";"]);
		if (this.take("Q")) return new Sequence([" requires ", this.expression(), ";"]);
		this.expect("X");
		const node = this.expression();
		const suffix = this.take("N") ? " noexcept" : "";
		if (this.take("R")) return new Sequence([" {", node, `}${suffix} -> `, this.name(), ";"]);
		return new Sequence(suffix ? [" {", node, `}${suffix};`] : [" ", node, ";"]);
	}

	#operation(operator: Operator, isGlobal: boolean): Node {
		const { symbol, precedence: weight } = operator;
		const expression = () => this.expression();
		const prefix = () => {
			const child = this.expression();
			return new Custom((out) => {
				out.text += symbol;
				child.printOperand(out, weight);
			}, weight);
		};
		const global = isGlobal ? "::" : "";
		switch (operator.kind) {
			case "binary": {
				const left = this.expression();
				return binary(left, symbol, this.expression(), weight);
			}
			case "prefix":
				return prefix();
			case "postfix": {
				if (this.take("_")) return prefix();
				const child = this.expression();
				return new Custom((out) => {
					child.printOperand(out, weight, true);
					out.text += symbol;
				}, weight);
			}
			case "index": {
				const base = this.expression();
				const index = this.expression();
				return new Custom((out) => {
					base.printOperand(out, weight);
					out.depth++;
					out.text += "[";
					index.printOperand(out);
					out.text += "]";
					out.depth--;
				}, weight);
			}
			case "member": {
				const left = this.expression();
				const right = this.expression();
				return new Custom((out) => {
					left.printOperand(out, weight, true);
					out.text += symbol;
					right.printOperand(out, weight);
				}, weight);
			}
			case "new": {
				const places = this.until("_", expression);
				const type = this.type();
				const values: Node[] = [];
				if (this.take("pi")) values.push(...this.until("E", expression));
				else this.expect("E");
				return new Custom((out) => {
					out.text += global;
					if (places.length > 0) call(symbol, places).print(out);
					else out.text += symbol;
					out.text += " ";
					if (values.length > 0) call(type, values).print(out);
					else type.print(out);
				}, weight);
			}
			case "delete":
				return new Sequence([`${global}${symbol} `, this.expression()], { precedence: weight });
			case "call": {
				const callee = this.expression();
				return call(callee, this.until("E", expression), weight);
			}
			case "cast": {
				const type = this.plainType();
				const values = this.take("_") ? this.until("E", expression) : [this.expression()];
				return call(inBrackets(type), values, weight);
			}
			case "conditional": {
				const condition = this.expression();
				const then = this.expression();
				const otherwise = this.expression();
				return new Custom((out) => {
					condition.printOperand(out, weight);
					out.text += " ? ";
					then.printOperand(out);
					out.text += " : ";
					otherwise.printOperand(out, precedence.assign, true);
				}, weight);
			}
			case "namedCast": {
				const type = this.type();
				const child = this.expression();
				return new Custom((out) => {
					out.text += symbol;
					out.angles(() => type.printLeft(out));
					out.open();
					child.printOperand(out);
					out.close();
				}, weight);
			}
			case "ofType":
				return new Sequence([`${symbol} `, inBrackets(this.type())], { precedence: weight });
			case "ofValue":
				return new Sequence([`${symbol} `, inBrackets(this.expression())], { precedence: weight });
			case "nameOnly":
				return fail();
		}
	}

	#functionParameter(): Node {
		if (this.take("fpT")) return new Name("this");
		if (this.take("fL")) {
			this.neededNumber();
			this.expect("p");
		} else this.expect("fp");
		this.qualifiers();
		const number = this.number();
		this.expect("_");
		return new Name(`fp${number}`);
	}

	#fold(): Node {
		this.expect("f");
		const kind = this.look();
		if (!/[LRlr]/.test(kind)) return fail();
		this.at++;
		const isLeft = kind === "L" || kind === "l";
		const { kind: operatorKind, symbol } = this.operator() ?? fail();
		if (operatorKind !== "binary" && !(operatorKind === "member" && symbol.endsWith("*"))) return fail();
		const first = this.expression();
		const second = kind === "L" || kind === "R" ? this.expression() : undefined;
		const [pack, initial] = isLeft && second ? [second, first] : [first, second];
		const printPack = (out: Output) => inBrackets(new Expansion(pack)).print(out);
		const printInitial = (out: Output) => initial!.printOperand(out, precedence.cast, true);
		return new Custom((out) => {
			out.open();
			if (!isLeft || initial) {
				(isLeft ? printInitial : printPack)(out);
				out.text += ` ${symbol} `;
			}
			out.text += "...";
			if (isLeft || initial) {
				out.text += ` ${symbol} `;
				(isLeft ? printPack : printInitial)(out);
			}
			out.close();
		});
	}

	#vendorCall(): Node {
		const name = this.sourceName();
		if (name.baseName === "__uuidof") {
			if (this.take("t")) return call(name, [this.type()], precedence.postfix);
			if (this.take("z")) return call(name, [this.expression()], precedence.postfix);
		}
		return call(
			name,
			this.until("E", () => this.templateArgument()),
			precedence.postfix,
		);
	}

	#subobject(): Node {
		const type = this.type();
		const node = this.expression();
		const offset = signed(this.number(true)) || "0";
		while (this.take("_")) this.number();
		this.take("p");
		this.expect("E");
		return new Sequence([node, ".<", type, ` at offset ${offset}>`]);
	}

	/** An element of a list in braces. */
	#braced(): Node {
		const designate = (pieces: readonly (string | Node)[]): Node => {
			const value = this.#braced();
			return new Designator([...pieces, value instanceof Designator ? "" : " = ", value]);
		};
		if (this.take("di")) return designate([".", this.sourceName()]);
		if (this.take("dx")) return designate(["[", this.expression(), "]"]);
		if (!this.take("dX")) return this.expression();
		const first = this.expression();
		return designate(["[", first, " ... ", this.expression(), "]"]);
	}
}
function inBrackets(node: Node): Node {
	return new Custom((out) => {
		out.open();
		node.print(out);
		out.close();
	});
}
