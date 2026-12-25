import type { ByteString } from "../../common/bstr.ts";
import type { EnumValue, ProtoEnum, ProtoField, ProtoFile, ProtoMessage } from "./descriptors.ts";

/** What a full name stands for. */
export type Symbol = { readonly file: ProtoFile } & (
	| { readonly kind: "message"; readonly message: ProtoMessage }
	| { readonly kind: "enum"; readonly enum: ProtoEnum }
	| { readonly kind: "value"; readonly value: EnumValue }
	| { readonly kind: "field"; readonly field: ProtoField }
	| { readonly kind: "package" | "service" | "method" | "oneof" }
);

const holdsNames: ReadonlySet<Symbol["kind"]> = new Set<Symbol["kind"]>(["message", "enum", "package", "service"]);

/** What was looked for and not found, for the error. */
export interface NotFound {
	/** What the first part of the name led to, where the rest was not. */
	readonly resolved?: ByteString;
	/** A file that has it, but that is not imported. */
	readonly file?: ProtoFile;
	readonly fileName?: ByteString;
}

/** The names that a file can use: its own, and those of the files that it imports. */
export class Scope {
	readonly #symbols: Map<ByteString, Symbol>;
	readonly #file: ProtoFile;
	readonly #visible = new Set<ProtoFile>();
	/** Why the last name was not found. */
	notFound: NotFound = {};

	constructor(symbols: Map<ByteString, Symbol>, file: ProtoFile, imports: readonly ProtoFile[]) {
		this.#symbols = symbols;
		this.#file = file;
		const add = (imported: ProtoFile): void => {
			if (this.#visible.has(imported)) return;
			this.#visible.add(imported);
			for (const next of imported.publicImports) add(next);
		};
		for (const imported of imports) add(imported);
		this.#visible.add(file);
	}

	get(name: ByteString): Symbol | undefined {
		return this.#symbols.get(name);
	}

	/** Adds a name; gives what has the name already. */
	add(name: ByteString, symbol: Symbol): Symbol | undefined {
		const known = this.#symbols.get(name);
		if (!known) this.#symbols.set(name, symbol);
		return known;
	}

	#find(name: ByteString): Symbol | undefined {
		const symbol = this.#symbols.get(name);
		if (!symbol || this.#visible.has(symbol.file)) return symbol;
		if (symbol.kind === "package") {
			for (const file of [this.#file, ...this.#visible]) {
				if (file.package === name || file.package.startsWith(`${name}.`)) return symbol;
			}
		}
		this.notFound = { ...this.notFound, file: symbol.file, fileName: name };
		return undefined;
	}

	/** Looks a name up from the inside to the outside, as C++ does. */
	find(name: ByteString, from: ByteString, onlyTypes = false): Symbol | undefined {
		this.notFound = {};
		if (name.startsWith(".")) return this.#find(name.slice(1));
		const point = name.indexOf(".");
		const first = point < 0 ? name : name.slice(0, point);
		let scope = from;
		for (;;) {
			const end = scope.lastIndexOf(".");
			if (end < 0) return this.#find(name);
			scope = scope.slice(0, end);
			const found = this.#find(`${scope}.${first}`);
			if (!found) continue;
			if (point < 0) {
				if (!onlyTypes || found.kind === "message" || found.kind === "enum") return found;
			} else if (holdsNames.has(found.kind)) {
				const whole = `${scope}.${name}`;
				const symbol = this.#find(whole);
				if (!symbol) this.notFound = { ...this.notFound, resolved: whole };
				return symbol;
			}
		}
	}

	/** The error for a name that was not found. */
	problemOf(name: ByteString): string {
		const { file, fileName, resolved } = this.notFound;
		if (!file && resolved === undefined) return `"${name}" is not defined.`;
		if (file) {
			return `"${fileName}" seems to be defined in "${file.path}", which is not imported by "${this.#file.path}".  To use it here, please add the necessary import.`;
		}
		return `"${name}" is resolved to "${resolved}", which is not defined. The innermost scope is searched first in name resolution. Consider using a leading '.'(i.e., ".${name}") to start from the outermost scope.`;
	}
}
