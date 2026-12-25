import { ByteWriter } from "../../src/common/bytes.ts";
import type { Connection } from "../../src/connectors/host.ts";
import { capabilities, PacketReader } from "../../src/connectors/mysql/packets.ts";
import { nativeAnswer } from "../../src/connectors/mysql/passwords.ts";
import { Wire } from "../../src/connectors/wire.ts";
import { type Answer, FakeHost } from "./fake-host.ts";

/** Columns of the query for the columns of tables, which may find nothing. */
const columnsOfTables = 9;

const salt = "abcdefghijklmnopqrst";

/** A server without encryption for the user `u` with the password `p`. */
export class FakeMySql extends FakeHost {
	readonly #answer: Answer;
	/** All statements that have come, without those for settings. */
	readonly heard: string[] = [];

	constructor(answer: Answer) {
		super(3306);
		this.#answer = answer;
	}

	protected override async serve(connection: Connection): Promise<void> {
		const wire = new Wire(connection);
		let sequence = 0;
		const send = (write: (output: ByteWriter) => void): Promise<void> => {
			const body = new ByteWriter(64);
			write(body);
			const packet = new ByteWriter(64);
			packet.u32((body.length | (sequence++ << 24)) >>> 0);
			packet.append(body.view());
			return wire.write(packet.view());
		};
		const receive = async (): Promise<PacketReader> => {
			const head = await wire.take(4);
			sequence = head[3]! + 1;
			return new PacketReader((await wire.take(head[0]! | (head[1]! << 8) | (head[2]! << 16))).slice());
		};
		const ok = (): Promise<void> => send((output) => output.append(Uint8Array.of(0, 0, 0, 2, 0, 0, 0)));
		const end = (): Promise<void> => send((output) => output.append(Uint8Array.of(0xfe, 0, 0, 2, 0)));
		const fail = (code: number, message: string): Promise<void> =>
			send((output) => {
				output.u8(0xff);
				output.u16(code);
				output.text(`#HY000${message}`);
			});

		const flags = capabilities.pluginAuth | capabilities.protocol41 | capabilities.connectWithDatabase;
		await send((output) => {
			output.text("\x0a8.0.0\0\x01\0\0\0");
			output.text(`${salt.slice(0, 8)}\0`);
			output.u16(flags & 0xffff);
			output.u8(45);
			output.u16(2);
			output.u16(flags >>> 16);
			output.u8(21);
			output.text(`${"\0".repeat(10)}${salt.slice(8)}\0mysql_native_password\0`);
		});
		const login = await receive();
		login.text(32);
		const user = login.textUntilZero();
		const answer = login.text(login.u8());
		if (user !== "u" || answer !== String.fromCharCode(...nativeAnswer("p", salt))) return fail(1045, "Access denied");
		await ok();
		for (;;) {
			const request = await receive();
			const command = request.u8();
			if (command === 1) return;
			const query = command === 3 ? request.text(request.remaining) : "";
			if (query && !query.startsWith("SET ")) this.heard.push(query);
			const rows = /^SELECT/.test(query) ? this.#answer(query) : undefined;
			if (rows instanceof Error) await fail(1146, rows.message);
			else if (!rows) await ok();
			else {
				const width = rows[0]?.length ?? (query.includes("INFORMATION_SCHEMA.TABLES") ? 2 : columnsOfTables);
				await send((output) => output.u8(width));
				for (let i = 0; i < width; i++) {
					await send((output) => {
						for (const text of ["def", "", "", "", `c${i}`, ""]) output.string(text);
						output.append(Uint8Array.of(12, 45, 0, 0, 0, 0, 0, 253, 0, 0, 0, 0, 0));
					});
				}
				await end();
				for (const row of rows) {
					await send((output) => {
						for (const value of row) value === null ? output.u8(0xfb) : output.string(value);
					});
				}
				await end();
			}
		}
	}
}
