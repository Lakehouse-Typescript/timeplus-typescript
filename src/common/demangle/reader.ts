/** Reads the small parts that names of symbols are made of. */
import { Name, type Node } from "./nodes.ts";

/** Thrown where a text is not the name of a symbol. */
export class NotMangled extends Error {}

export const fail = (): never => {
	throw new NotMangled();
};

export const isDigit = (letter: string): boolean => letter >= "0" && letter <= "9" && letter.length === 1;

export const signed = (number: string): string => (number.startsWith("n") ? `-${number.slice(1)}` : number);

export abstract class Reader {
	protected readonly text: string;
	protected at = 0;

	constructor(text: string) {
		this.text = text;
	}

	protected look(ahead = 0): string {
		return this.text[this.at + ahead] ?? "";
	}

	protected take(prefix: string): boolean {
		if (!this.text.startsWith(prefix, this.at)) return false;
		this.at += prefix.length;
		return true;
	}

	protected expect(prefix: string): void {
		if (!this.take(prefix)) fail();
	}

	protected get isAtEnd(): boolean {
		return this.at >= this.text.length;
	}

	/** Reads with `read` until there is an `end`. */
	protected until(end: string, read: () => Node): Node[] {
		const nodes: Node[] = [];
		while (!this.take(end)) nodes.push(read());
		return nodes;
	}

	protected number(allowsMinus = false): string {
		const pattern = allowsMinus ? /n?\d+/y : /\d+/y;
		pattern.lastIndex = this.at;
		const number = pattern.exec(this.text)?.[0] ?? "";
		this.at += number.length;
		return number;
	}

	protected neededNumber(allowsMinus = false): string {
		return this.number(allowsMinus) || fail();
	}

	/** A name behind its length. */
	protected bareName(): string {
		const length = Number(this.neededNumber());
		if (length === 0 || length > this.text.length - this.at) fail();
		this.at += length;
		return this.text.slice(this.at - length, this.at);
	}

	protected sourceName(): Node {
		const name = this.bareName();
		return new Name(name.startsWith("_GLOBAL__N") ? "(anonymous namespace)" : name);
	}

	/** A number to the base 36. */
	protected sequenceNumber(): number {
		const pattern = /[\dA-Z]+/y;
		pattern.lastIndex = this.at;
		const digits = pattern.exec(this.text)?.[0] ?? fail();
		this.at += digits.length;
		return Number.parseInt(digits, 36);
	}

	protected qualifiers(): string {
		const isRestrict = this.take("r");
		const isVolatile = this.take("V");
		return (this.take("K") ? " const" : "") + (isVolatile ? " volatile" : "") + (isRestrict ? " restrict" : "");
	}

	protected referenceQualifier(): string {
		return this.take("O") ? " &&" : this.take("R") ? " &" : "";
	}
}
