import { ByteReader, type ByteWriter } from "../../common/bytes.ts";

/** The packets that MySQL and MariaDB send, and those that a client sends to them. */

/** What both sides can do, as bits. */
export const capabilities = {
	longPassword: 0x1,
	foundRows: 0x2,
	longFlag: 0x4,
	connectWithDatabase: 0x8,
	protocol41: 0x200,
	tls: 0x800,
	transactions: 0x2000,
	secureConnection: 0x8000,
	multiResults: 0x20000,
	pluginAuth: 0x80000,
	pluginAuthLongData: 0x200000,
	noEofPackets: 0x1000000,
} as const;

/** utf8mb4_general_ci */
export const charset = 45;

/** First byte of packets that are no rows. */
export const marks = { ok: 0x00, moreData: 0x01, localFile: 0xfb, end: 0xfe, error: 0xff } as const;

/** The type of a column in a result, as far as anybody asks for it. */
export const columnTypes = { time: 11, bit: 16, time2: 19 } as const;

/** Numbers and texts whose length comes first, in a form of its own. */
export class PacketReader extends ByteReader {
	/** Length of the next text, or -1 for `NULL`. */
	length(): number {
		const first = this.u8();
		if (first < 0xfb) return first;
		if (first === 0xfb) return -1;
		if (first === 0xfc) return this.u16();
		if (first === 0xfd) return this.u16() + this.u8() * 0x10000;
		return Number(this.u64());
	}

	override string(): string {
		return this.text(Math.max(0, this.length()));
	}

	/** A text that ends with a zero, or with the packet. */
	textUntilZero(): string {
		const end = this.bytes.indexOf(0, this.position);
		const text = this.text((end < 0 || end > this.end ? this.end : end) - this.position);
		if (this.position < this.end) this.position++;
		return text;
	}
}

export interface Greeting {
	readonly version: string;
	readonly capabilities: number;
	/** Bytes to mix the password with. */
	readonly salt: string;
	readonly plugin: string;
}

export function readGreeting(packet: Uint8Array): Greeting {
	const input = new PacketReader(packet, 1);
	const version = input.textUntilZero();
	input.u32();
	let salt = input.text(8);
	input.u8();
	let flags = input.u16();
	if (input.atEnd) return { version, capabilities: flags, salt, plugin: "mysql_native_password" };
	input.u8();
	input.u16();
	flags = (flags | (input.u16() << 16)) >>> 0;
	const saltLength = input.u8();
	input.text(10);
	salt += input.text(Math.min(input.remaining, Math.max(13, saltLength - 8))).slice(0, 12);
	return { version, capabilities: flags, salt, plugin: flags & capabilities.pluginAuth ? input.textUntilZero() : "mysql_native_password" };
}

export interface Login {
	readonly capabilities: number;
	readonly user: string;
	/** What the plugin makes of the password. */
	readonly answer: Uint8Array;
	readonly database: string;
	readonly plugin: string;
}

const largestPacket = 0x1000000;

/** The first part of a login, which stands alone before the connection is encrypted. */
export function writeLoginStart(output: ByteWriter, flags: number): void {
	output.u32(flags);
	output.u32(largestPacket);
	output.u8(charset);
	for (let i = 0; i < 23; i++) output.u8(0);
}

export function writeLogin(output: ByteWriter, { capabilities: flags, user, answer, database, plugin }: Login): void {
	writeLoginStart(output, flags);
	output.text(user);
	output.u8(0);
	output.u8(answer.length);
	output.append(answer);
	if (flags & capabilities.connectWithDatabase) {
		output.text(database);
		output.u8(0);
	}
	output.text(plugin);
	output.u8(0);
}

export interface ColumnInfo {
	readonly name: string;
	readonly type: number;
}

export function readColumn(packet: Uint8Array): ColumnInfo {
	const input = new PacketReader(packet);
	for (let i = 0; i < 4; i++) input.string();
	const name = input.string();
	input.string();
	input.length();
	input.u16();
	input.u32();
	return { name, type: input.u8() };
}

export function readError(packet: Uint8Array): { code: number; message: string } {
	const input = new PacketReader(packet, 1);
	const code = input.u16();
	// "#" and five characters of the SQL state.
	if (input.peek() === 0x23) input.text(6);
	return { code, message: input.text(input.remaining) };
}
