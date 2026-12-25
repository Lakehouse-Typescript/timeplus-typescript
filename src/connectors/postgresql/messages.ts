import { type BigEndianReader, BigEndianWriter } from "../big-endian.ts";

/** The messages of the protocol of PostgreSQL, version 3. Texts are byte strings. */

const code = (letter: string): number => letter.charCodeAt(0);

/** First byte of what the server sends. */
export const from = {
	authentication: code("R"),
	error: code("E"),
	notice: code("N"),
	notification: code("A"),
	parameter: code("S"),
	keys: code("K"),
	ready: code("Z"),
	columns: code("T"),
	row: code("D"),
	copyIn: code("G"),
	copyOut: code("H"),
	copyData: code("d"),
	copyDone: code("c"),
} as const;

/** What the server wants to know at a login. */
export const logins = { ok: 0, password: 3, md5: 5, sasl: 10, saslNext: 11, saslLast: 12 } as const;

/** Numbers in the place of a version, for connections that want something else than a session. */
const requests = { tls: 80877103, cancel: 80877102 } as const;
const version = 3 << 16;

/** Collects messages for the server. */
export class MessageWriter extends BigEndianWriter {
	#start = 0;

	begin(letter: string): this {
		this.u8(code(letter));
		return this.#leaveLength();
	}

	#leaveLength(): this {
		this.#start = this.length;
		this.int32(0);
		return this;
	}

	end(): this {
		this.setInt32(this.#start, this.length - this.#start);
		return this;
	}

	/** A text with a zero behind it. */
	zeroText(text: string): this {
		this.text(text);
		this.u8(0);
		return this;
	}

	/** A message that is just a text. */
	simple(letter: string, text: string): this {
		return this.begin(letter).zeroText(text).end();
	}

	tlsRequest(): this {
		this.#leaveLength().int32(requests.tls);
		return this.end();
	}

	cancelRequest(process: number, secret: number): this {
		this.#leaveLength().int32(requests.cancel);
		this.int32(process);
		this.int32(secret);
		return this.end();
	}

	startup(parameters: Readonly<Record<string, string>>): this {
		this.#leaveLength().int32(version);
		for (const [name, value] of Object.entries(parameters)) this.zeroText(name).zeroText(value);
		this.u8(0);
		return this.end();
	}

	/** Gives the values of a prepared statement and runs it. All values are texts. */
	run(statement: string, values: readonly (string | null)[]): this {
		this.begin("B").zeroText("").zeroText(statement);
		this.i16(0);
		this.i16(values.length);
		for (const value of values) {
			this.int32(value === null ? -1 : value.length);
			if (value !== null) this.text(value);
		}
		this.i16(0);
		this.end();
		this.begin("E").zeroText("").int32(0);
		return this.end();
	}
}

export function zeroTextOf(input: BigEndianReader): string {
	const end = input.bytes.indexOf(0, input.position);
	const text = input.text((end < 0 ? input.end : end) - input.position);
	if (!input.atEnd) input.position++;
	return text;
}

/** The fields of an error or a notice, by their letter. */
export function readFields(input: BigEndianReader): ReadonlyMap<string, string> {
	const fields = new Map<string, string>();
	while (!input.atEnd && input.peek() !== 0) {
		const letter = String.fromCharCode(input.u8());
		fields.set(letter, zeroTextOf(input));
	}
	return fields;
}
