/** Reads names of symbols that follow the Itanium C++ ABI, the way the demangler of LLVM does. */

import { ExpressionReader } from "./expressions.ts";
import {
	ArgumentPack,
	ArrayOf,
	Closure,
	Custom,
	call,
	Expansion,
	ForwardReference,
	FunctionNode,
	Instance,
	inScope,
	LeftOnly,
	MemberPointer,
	Name,
	type Node,
	ObjcProtocol,
	Pack,
	ParameterDeclaration,
	Pointer,
	printList,
	Qualified,
	Reference,
	Sequence,
	Standard,
} from "./nodes.ts";
import { operatorName } from "./operators.ts";
import { fail, isDigit } from "./reader.ts";

const builtinTypes: Readonly<Record<string, string>> = {
	v: "void",
	w: "wchar_t",
	b: "bool",
	c: "char",
	a: "signed char",
	h: "unsigned char",
	s: "short",
	t: "unsigned short",
	i: "int",
	j: "unsigned int",
	l: "long",
	m: "unsigned long",
	x: "long long",
	y: "unsigned long long",
	n: "__int128",
	o: "unsigned __int128",
	f: "float",
	d: "double",
	e: "long double",
	g: "__float128",
	z: "...",
	Dd: "decimal64",
	De: "decimal128",
	Df: "decimal32",
	Dh: "half",
	Di: "char32_t",
	Ds: "char16_t",
	Du: "char8_t",
	Da: "auto",
	Dc: "decltype(auto)",
	Dn: "std::nullptr_t",
};

const standardNames: Readonly<Record<string, string>> = {
	a: "allocator",
	b: "basic_string",
	d: "iostream",
	i: "istream",
	o: "ostream",
	s: "string",
};

/** Codes behind `T` of the names of things that the compiler makes for a type. */
const typeTables: Readonly<Record<string, string>> = { V: "vtable for ", T: "VTT for ", I: "typeinfo for ", S: "typeinfo name for " };

/** What is learned about a function while its name is read. */
interface NameState {
	isConversion: boolean;
	hasArguments: boolean;
	/** The first parameter is the object itself, as in `this Self&& self`. */
	hasObject: boolean;
	qualifiers: string;
	readonly forwardReferences: number;
}

/** A name of a module, which stands in front of names in it. */
class ModuleName extends Sequence {}

export class Parser extends ExpressionReader {
	/** Template arguments by level, for the parameters that refer to them. */
	#levels: (Node[] | undefined)[] = [];
	#forwardReferences: ForwardReference[] = [];
	#readsArguments = true;
	#allowsForwardReferences = false;
	#lambdaLevel = -1;
	#isInConstraint = false;
	#invented = { T: 0, N: 0, TT: 0 };

	/** A symbol, or a type alone. */
	parse(): Node {
		if (this.take("_Z") || this.take("__Z")) {
			let node = this.encoding();
			if (this.look() === ".") {
				node = new Sequence([node, ` (${this.text.slice(this.at)})`]);
				this.at = this.text.length;
			}
			return this.isAtEnd ? node : fail();
		}
		if (this.take("___Z") || this.take("____Z")) {
			const node = this.encoding();
			this.expect("_block_invoke");
			const needsNumber = this.take("_");
			if (this.number() === "" && needsNumber) fail();
			if (!this.isAtEnd && this.look() !== ".") fail();
			return new Sequence(["invocation function for block in ", node]);
		}
		const type = this.type();
		return this.isAtEnd ? type : fail();
	}

	/** Runs `read` with template parameters of its own. */
	#withOwnLevels<T>(read: () => T): T {
		const levels = this.#levels;
		this.#levels = [];
		const result = read();
		this.#levels = levels;
		return result;
	}

	get #isEndOfEncoding(): boolean {
		return this.isAtEnd || "E._".includes(this.look());
	}

	/** The name of a function with its types, of a variable, or of something the compiler made. */
	protected override encoding(): Node {
		return this.#withOwnLevels(() => {
			if (this.look() === "G" || this.look() === "T") return this.#specialName();
			const state: NameState = {
				isConversion: false,
				hasArguments: false,
				hasObject: false,
				qualifiers: "",
				forwardReferences: this.#forwardReferences.length,
			};
			const name = this.name(state);
			for (const reference of this.#forwardReferences.splice(state.forwardReferences)) {
				reference.target = this.#levels[0]?.[reference.index] ?? fail();
			}
			if (this.#isEndOfEncoding) return name;
			let suffix: Node | undefined;
			if (this.take("Ua9enable_ifI")) {
				const conditions = this.until("E", () => this.templateArgument());
				suffix = new Custom((out) => {
					out.text += " [enable_if:";
					printList(out, conditions);
					out.text += "]";
				});
			}
			const result = !state.isConversion && state.hasArguments ? this.type() : undefined;
			const parameters: Node[] = [];
			if (!this.take("v")) {
				do parameters.push(this.type());
				while (!this.#isEndOfEncoding && this.look() !== "Q");
				if (state.hasObject) parameters[0] = new Sequence(["this ", parameters[0]!]);
			}
			const constraint = this.#constraint();
			if (constraint) suffix = new Sequence([suffix ?? "", constraint]);
			return new FunctionNode({ result, name, parameters, qualifiers: state.qualifiers, suffix });
		});
	}

	/** Reads with `read` where the arguments of template parameters are not known. */
	#constrained<T>(read: () => T): T {
		const before = this.#isInConstraint;
		this.#isInConstraint = true;
		const result = read();
		this.#isInConstraint = before;
		return result;
	}

	/** What a template or function requires. */
	#constraint(): Node | undefined {
		if (!this.take("Q")) return undefined;
		return new Sequence([" requires ", this.#constrained(() => this.expression())]);
	}

	#specialName(): Node {
		const kind = this.look() + this.look(1);
		this.at += 2;
		const table = kind.startsWith("T") ? typeTables[kind[1]!] : undefined;
		if (table) return new Sequence([table, this.type()]);
		switch (kind) {
			case "TA":
				return new Sequence(["template parameter object for ", this.templateArgument()]);
			case "Tc":
				this.#callOffset();
				this.#callOffset();
				return new Sequence(["covariant return thunk to ", this.encoding()]);
			case "TC": {
				const outer = this.type();
				this.neededNumber(true);
				this.expect("_");
				return new Sequence(["construction vtable for ", this.type(), "-in-", outer]);
			}
			case "TW":
				return new Sequence(["thread-local wrapper routine for ", this.name()]);
			case "TH":
				return new Sequence(["thread-local initialization routine for ", this.name()]);
			case "GV":
				return new Sequence(["guard variable for ", this.name()]);
			case "GR": {
				const name = this.name();
				const hasNumber = /[\dA-Z]/.test(this.look()) && this.sequenceNumber() >= 0;
				if (!this.take("_") && hasNumber) fail();
				return new Sequence(["reference temporary for ", name]);
			}
			case "GI":
				return new Sequence(["initializer for module ", this.#moduleName() ?? fail()]);
		}
		if (!kind.startsWith("T")) return fail();
		this.at--;
		const isVirtual = this.look() === "v";
		this.#callOffset();
		return new Sequence([isVirtual ? "virtual thunk to " : "non-virtual thunk to ", this.encoding()]);
	}

	#callOffset(): void {
		const isVirtual = this.take("v");
		if (!isVirtual) this.expect("h");
		this.neededNumber(true);
		this.expect("_");
		if (!isVirtual) return;
		this.neededNumber(true);
		this.expect("_");
	}

	protected override name(state?: NameState): Node {
		if (this.look() === "N") return this.#nestedName(state);
		if (this.look() === "Z") return this.#localName(state);
		const { node, isSubstitution } = this.#unscopedName(state);
		if (this.look() !== "I") return isSubstitution ? fail() : node;
		if (!isSubstitution) this.substitutions.push(node);
		const instance = this.#instance(node, state !== undefined);
		if (state) state.hasArguments = true;
		return instance;
	}

	#instance(name: Node, setsLevels = false): Node {
		const args = this.#templateArguments(setsLevels);
		return new Instance([name, new Custom((out) => out.angles(() => printList(out, args)))], { base: name });
	}

	/** A name with arguments, if there are some. */
	protected override maybeInstance(name: Node): Node {
		return this.look() === "I" ? this.#instance(name) : name;
	}

	#unscopedName(state?: NameState): { node: Node; isSubstitution: boolean } {
		const scope = this.take("St") ? new Name("std") : undefined;
		let module: ModuleName | undefined;
		if (this.look() === "S") {
			const node = this.substitution();
			if (node instanceof ModuleName) module = node;
			else return scope ? fail() : { node, isSubstitution: true };
		}
		return { node: this.#unqualifiedName(state, scope, module), isSubstitution: false };
	}

	/** A name in a function. */
	#localName(state?: NameState): Node {
		this.expect("Z");
		const scope = this.encoding();
		this.expect("E");
		if (this.take("s")) {
			this.#discriminator();
			return inScope(scope, new Name("string literal"));
		}
		return this.#withOwnLevels(() => {
			if (this.take("d")) {
				this.number(true);
				this.expect("_");
				return inScope(scope, this.name(state));
			}
			const name = this.name(state);
			this.#discriminator();
			return inScope(scope, name);
		});
	}

	/** Tells names in the same function from each other, and is not printed. */
	#discriminator(): void {
		const pattern = /_\d|__\d*_|\d+$/y;
		pattern.lastIndex = this.at;
		this.at += pattern.exec(this.text)?.[0].length ?? 0;
	}

	#moduleName(parent?: ModuleName): ModuleName | undefined {
		let module = parent;
		while (this.take("W")) {
			const isPartition = this.take("P");
			const name = this.sourceName();
			const separator = isPartition ? ":" : module ? "." : "";
			module = new ModuleName(module ? [module, separator, name] : [separator, name]);
			this.substitutions.push(module);
		}
		return module;
	}

	#unqualifiedName(state: NameState | undefined, scope: Node | undefined, parentModule: ModuleName | undefined): Node {
		const module = this.#moduleName(parentModule);
		const isFriend = scope !== undefined && this.take("F");
		this.take("L");
		let around = scope;
		let name: Node;
		const next = this.look();
		if (next >= "1" && next <= "9") name = this.sourceName();
		else if (next === "U") name = this.#unnamedType(state);
		else if (this.take("DC")) {
			const bindings: Node[] = [];
			do bindings.push(this.sourceName());
			while (!this.take("E"));
			name = new Custom((out) => {
				out.text += "[";
				printList(out, bindings);
				out.text += "]";
			});
		} else if (next === "C" || next === "D") {
			if (!scope || module) return fail();
			around = scope instanceof Standard ? scope.expanded : scope;
			name = this.#constructorName(around, state);
		} else name = this.operatorName(state);
		if (module) name = new Sequence([name, "@", module], { base: name });
		name = this.#abiTags(name);
		if (!around) return name;
		return isFriend ? new Sequence([around, "::friend ", name], { base: name }) : inScope(around, name);
	}

	#abiTags(name: Node): Node {
		let tagged = name;
		while (this.take("B")) tagged = new LeftOnly(tagged, "", `[abi:${this.bareName()}]`);
		return tagged;
	}

	#constructorName(scope: Node, state: NameState | undefined): Node {
		const isDestructor = this.take("D");
		const isInherited = !isDestructor && this.take("C") && this.take("I");
		const variant = this.look();
		if (variant === "" || !(isDestructor ? "01245" : "12345").includes(variant)) fail();
		this.at++;
		if (state) state.isConversion = true;
		if (isInherited) this.name(state);
		return new Sequence([(isDestructor ? "~" : "") + scope.baseName]);
	}

	protected override operatorName(state?: NameState): Node {
		const operator = this.operator();
		if (operator?.kind === "cast") {
			// The type may refer to template arguments that come behind it.
			const type = this.plainType(state !== undefined);
			if (state) state.isConversion = true;
			return new Sequence(["operator ", type]);
		}
		if (operator) return new Name(operatorName(operator) ?? fail());
		if (this.take("li")) return new Sequence(['operator"" ', this.sourceName()]);
		this.expect("v");
		if (!isDigit(this.look())) fail();
		this.at++;
		return new Sequence(["operator ", this.sourceName()]);
	}

	protected override plainType(allowsForwardReferences = false): Node {
		const before = [this.#readsArguments, this.#allowsForwardReferences] as const;
		this.#readsArguments = false;
		this.#allowsForwardReferences ||= allowsForwardReferences;
		const type = this.type();
		[this.#readsArguments, this.#allowsForwardReferences] = before;
		return type;
	}

	#unnamedType(state?: NameState): Node {
		if (state) this.#levels = [];
		if (this.take("Ut")) {
			const number = this.number();
			this.expect("_");
			return new Sequence([`'unnamed${number}'`]);
		}
		if (this.take("Ub")) {
			this.number();
			this.expect("_");
			return new Name("'block-literal'");
		}
		this.expect("Ul");
		return this.lambda();
	}

	protected override lambda(): Node {
		const { length } = this.#levels;
		const outerLevel = this.#lambdaLevel;
		this.#lambdaLevel = length;
		const own: Node[] = [];
		this.#levels.push(own);
		const templateParameters: Node[] = [];
		while (this.#isAtDeclaration) templateParameters.push(this.#parameterDeclaration(own));
		// Without such parameters the ones for `auto` are at this level.
		if (templateParameters.length === 0) this.#levels.pop();
		const templateConstraint = this.#constraint();
		const parameters: Node[] = [];
		if (!this.take("v")) {
			do parameters.push(this.type());
			while (!/[EQ]/.test(this.look()));
		}
		const constraint = this.#constraint();
		this.expect("E");
		const number = this.number();
		this.expect("_");
		this.#levels.length = length;
		this.#lambdaLevel = outerLevel;
		return new Closure({ templateParameters, templateConstraint, parameters, constraint, number });
	}

	#nestedName(state?: NameState): Node {
		this.expect("N");
		const hasObject = this.take("H");
		const qualifiers = hasObject ? "" : this.qualifiers() + this.referenceQualifier();
		if (state) Object.assign(state, { hasObject, qualifiers });
		let soFar: Node | undefined;
		while (!this.take("E")) {
			if (state) state.hasArguments = false;
			const next = this.look();
			if (next === "T") soFar = soFar ? fail() : this.templateParameter();
			else if (next === "I") {
				if (!soFar || soFar instanceof Instance) return fail();
				soFar = this.#instance(soFar, state !== undefined);
				if (state) state.hasArguments = true;
			} else if (next === "D" && (this.look(1) === "t" || this.look(1) === "T")) soFar = soFar ? fail() : this.decltype();
			else {
				let module: ModuleName | undefined;
				if (next === "S") {
					const node = this.take("St") ? new Name("std") : this.substitution();
					if (node instanceof ModuleName) module = node;
					else {
						soFar = soFar ? fail() : node;
						continue;
					}
				}
				soFar = this.#unqualifiedName(state, soFar, module);
			}
			this.substitutions.push(soFar);
			this.take("M");
		}
		if (!soFar || this.substitutions.length === 0) return fail();
		this.substitutions.pop();
		return soFar;
	}

	protected override substitution(): Node {
		this.expect("S");
		const standard = standardNames[this.look()];
		if (standard) {
			this.at++;
			const node = new Standard(standard);
			const tagged = this.#abiTags(node);
			if (tagged !== node) this.substitutions.push(tagged);
			return tagged;
		}
		const index = this.take("_") ? 0 : this.sequenceNumber() + 1;
		if (index > 0) this.expect("_");
		return this.substitutions[index] ?? fail();
	}

	/** A number that is one less than what it stands for, where nothing stands for 0. */
	#index(): number {
		const number = this.number();
		this.expect("_");
		return number === "" ? 0 : Number(number) + 1;
	}

	protected override templateParameter(): Node {
		const start = this.at;
		this.expect("T");
		let level = 0;
		if (this.take("L")) {
			level = Number(this.neededNumber()) + 1;
			this.expect("_");
		}
		const index = this.#index();
		if (this.#isInConstraint) return new Name(this.text.slice(start, this.at - 1));
		if (this.#allowsForwardReferences && level === 0) {
			const reference = new ForwardReference(index);
			this.#forwardReferences.push(reference);
			return reference;
		}
		const node = this.#levels[level]?.[index];
		if (node) return node;
		// The types of parameters of lambdas that are `auto` are template parameters.
		if (this.#lambdaLevel !== level || level > this.#levels.length) return fail();
		if (level === this.#levels.length) this.#levels.push(undefined);
		return new Name("auto");
	}

	/** Whether the declaration of a template parameter is next. */
	get #isAtDeclaration(): boolean {
		return this.look() === "T" && /[yptnk]/.test(this.look(1));
	}

	#parameterDeclaration(own: Node[] | undefined): Node {
		const invent = (kind: "T" | "N" | "TT"): Node => {
			const number = this.#invented[kind]++;
			const name = new Name(`$${kind}${number > 0 ? number - 1 : ""}`);
			own?.push(name);
			return name;
		};
		if (this.take("Ty")) {
			const name = invent("T");
			return new ParameterDeclaration(
				(out) => {
					out.text += "typename ";
				},
				(out) => name.print(out),
			);
		}
		if (this.take("Tk")) {
			const constraint = this.name();
			const name = invent("T");
			return new ParameterDeclaration(
				(out) => {
					constraint.print(out);
					out.text += " ";
				},
				(out) => name.print(out),
			);
		}
		if (this.take("Tn")) {
			const name = invent("N");
			const type = this.type();
			return new ParameterDeclaration(
				(out) => {
					type.printLeft(out);
					if (!type.hasRight(out)) out.text += " ";
				},
				(out) => {
					name.print(out);
					type.printRight(out);
				},
			);
		}
		if (this.take("Tt")) {
			const name = invent("TT");
			const { length } = this.#levels;
			const inner: Node[] = [];
			this.#levels.push(inner);
			const { nodes, constraint } = this.#listed(() => this.#parameterDeclaration(inner));
			this.#levels.length = length;
			return new ParameterDeclaration(
				(out) => {
					out.text += "template";
					out.angles(() => printList(out, nodes));
					out.text += " typename ";
				},
				(out) => {
					name.print(out);
					constraint?.print(out);
				},
			);
		}
		this.expect("Tp");
		const parameter = this.#parameterDeclaration(own);
		return new ParameterDeclaration(
			(out) => {
				parameter.printLeft(out);
				out.text += "...";
			},
			(out) => parameter.printRight(out),
		);
	}

	/** Reads arguments or parameters of a template, behind which there may be a constraint. */
	#listed(read: () => Node): { readonly nodes: Node[]; readonly constraint?: Node } {
		const nodes: Node[] = [];
		while (!this.take("E")) {
			nodes.push(read());
			const constraint = this.#constraint();
			if (!constraint) continue;
			this.expect("E");
			return { nodes, constraint };
		}
		return { nodes };
	}

	#templateArguments(setsLevels: boolean): Node[] {
		this.expect("I");
		if (!setsLevels) return this.#listed(() => this.templateArgument()).nodes;
		const own: Node[] = [];
		this.#levels = [own];
		return this.#listed(() => {
			// LLVM does not expand packs whose parameter is declared.
			const isExpanded = !this.#isAtDeclaration;
			const argument = this.templateArgument();
			own.push(isExpanded && argument instanceof ArgumentPack ? new Pack(argument.elements) : argument);
			return argument;
		}).nodes;
	}

	protected override templateArgument(): Node {
		switch (this.look()) {
			case "X": {
				this.at++;
				const node = this.expression();
				this.expect("E");
				return node;
			}
			case "J":
				this.at++;
				return new ArgumentPack(this.until("E", () => this.templateArgument()));
			case "L": {
				if (!this.take("LZ")) return this.literal();
				const node = this.encoding();
				this.expect("E");
				return node;
			}
			case "T":
				if (this.#isAtDeclaration) {
					this.#parameterDeclaration(undefined);
					return this.templateArgument();
				}
		}
		return this.type();
	}

	protected override type(): Node {
		const code = this.look() === "D" ? this.text.slice(this.at, this.at + 2) : this.look();
		const builtin = builtinTypes[code];
		if (builtin) {
			this.at += code.length;
			return new Name(builtin);
		}
		const { node, isOld } = this.#compoundType(code);
		if (!isOld) this.substitutions.push(node);
		return node;
	}

	/** A type that can be substituted later; it `isOld` if it is not to be remembered. */
	#compoundType(code: string): { node: Node; isOld?: boolean } {
		if (/^[rVK]*(?:F|D[oOwx])/.test(this.text.slice(this.at, this.at + 5)) && /^r?V?K?[FD]/.test(this.text.slice(this.at, this.at + 4))) {
			return { node: this.#functionType() };
		}
		switch (code) {
			case "r":
			case "V":
			case "K":
			case "U":
				return { node: this.#qualifiedType() };
			case "u": {
				this.at++;
				const name = this.bareName();
				if (!this.take("I")) return { node: new Name(name) };
				const type = this.type();
				this.expect("E");
				return { node: new Sequence([`${name}(`, type, ")"]) };
			}
			case "DF": {
				this.at += 2;
				const bits = this.number();
				this.expect("_");
				return { node: new Name(`_Float${bits}`), isOld: true };
			}
			case "DB":
			case "DU": {
				this.at += 2;
				const size = isDigit(this.look()) ? this.number() : this.expression();
				this.expect("_");
				return { node: new Sequence([`${code === "DU" ? "unsigned " : ""}_BitInt(`, size, ")"]), isOld: true };
			}
			case "Dk":
			case "DK":
				this.at += 2;
				return { node: new LeftOnly(this.name(), "", code === "Dk" ? " auto" : " decltype(auto)"), isOld: true };
			case "Dt":
			case "DT":
				return { node: this.decltype() };
			case "Dv":
				return { node: this.#vectorType() };
			case "Dp":
				this.at += 2;
				return { node: new Expansion(this.type()) };
			case "A":
				return { node: this.#arrayType() };
			case "M": {
				this.at++;
				const scope = this.type();
				return { node: new MemberPointer(scope, this.type()) };
			}
			case "T": {
				if (/[sue]/.test(this.look(1))) break;
				const node = this.templateParameter();
				return { node: this.#readsArguments ? this.maybeInstance(node) : node };
			}
			case "P":
				this.at++;
				return { node: new Pointer(this.type()) };
			case "R":
			case "O":
				this.at++;
				return { node: new Reference(this.type(), code === "O") };
			case "C":
			case "G":
				this.at++;
				return { node: new LeftOnly(this.type(), "", code === "C" ? " complex" : " imaginary") };
			case "S": {
				if (this.look(1) === "t") break;
				const { node, isSubstitution } = this.#unscopedName();
				if (this.look() !== "I" || (isSubstitution && !this.#readsArguments)) return { node, isOld: isSubstitution };
				if (!isSubstitution) this.substitutions.push(node);
				return { node: this.#instance(node) };
			}
		}
		if (code.startsWith("D")) return fail();
		const kind = this.take("Ts") ? "struct " : this.take("Tu") ? "union " : this.take("Te") ? "enum " : "";
		const name = this.name();
		return { node: kind ? new Sequence([kind, name]) : name };
	}

	#qualifiedType(): Node {
		if (!this.take("U")) {
			const qualifiers = this.qualifiers();
			const type = this.type();
			return qualifiers ? new Qualified(type, qualifiers) : type;
		}
		const qualifier = this.bareName();
		const protocol = /^objcproto(\d+)(.*)$/s.exec(qualifier);
		if (protocol) {
			const length = Number(protocol[1]);
			if (length === 0 || length > protocol[2]!.length) fail();
			return new ObjcProtocol(this.#qualifiedType(), protocol[2]!.slice(0, length));
		}
		if (this.look() === "I") {
			const extension = this.#instance(new Name(` ${qualifier}`));
			return new Sequence([this.#qualifiedType(), extension]);
		}
		return new Sequence([this.#qualifiedType(), ` ${qualifier}`]);
	}

	#functionType(): Node {
		const qualifiers = this.qualifiers();
		let suffix: Node | undefined;
		if (this.take("Do")) suffix = new Name(" noexcept");
		else if (this.take("DO")) {
			suffix = call(" noexcept", [this.expression()]);
			this.expect("E");
		} else if (this.take("Dw"))
			suffix = call(
				" throw",
				this.until("E", () => this.type()),
			);
		this.take("Dx");
		this.expect("F");
		this.take("Y");
		const result = this.type();
		const parameters: Node[] = [];
		let reference = "";
		while (!this.take("E")) {
			if (this.take("v")) continue;
			if (this.look(1) === "E") {
				reference = this.referenceQualifier();
				if (reference) continue;
			}
			parameters.push(this.type());
		}
		return new FunctionNode({ result, parameters, qualifiers: qualifiers + reference, suffix });
	}

	#vectorType(): Node {
		this.expect("Dv");
		let size: Node | string = "";
		if (/[1-9]/.test(this.look())) size = this.number();
		else if (this.look() !== "_") size = this.expression();
		this.expect("_");
		if (typeof size === "string" && size !== "" && this.take("p")) return new Name(`pixel vector[${size}]`);
		return new Sequence([this.type(), " vector[", size, "]"]);
	}

	#arrayType(): Node {
		this.expect("A");
		let size: Node | undefined;
		if (isDigit(this.look())) size = new Name(this.number());
		else if (this.look() !== "_") size = this.expression();
		this.expect("_");
		return new ArrayOf(this.type(), size);
	}
}
