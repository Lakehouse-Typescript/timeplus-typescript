import { bytesToString } from "../../src/common/bstr.ts";
import { BigEndianReader } from "../../src/connectors/big-endian.ts";
import type { Connection } from "../../src/connectors/host.ts";
import { from, MessageWriter } from "../../src/connectors/postgresql/messages.ts";
import { Wire } from "../../src/connectors/wire.ts";
import { type Answer, FakeHost } from "./fake-host.ts";

const lineOf = (row: readonly (string | null)[]): string => `${row.map((value) => value ?? "\\N").join("\t")}\n`;

/** A server without encryption for the password `p`. */
export class FakePostgres extends FakeHost {
	readonly #answer: Answer;
	/** All statements that have come, and the lines of `COPY … FROM STDIN`. */
	readonly heard: string[] = [];

	constructor(answer: Answer) {
		super(5432);
		this.#answer = answer;
	}

	protected override async serve(connection: Connection): Promise<void> {
		const wire = new Wire(connection);
		const say = (messages: MessageWriter): Promise<void> => wire.write(messages.view());
		const message = (kind: number): MessageWriter => new MessageWriter().begin(String.fromCharCode(kind));
		const ready = (): Promise<void> => {
			const output = message(from.ready);
			output.u8(73);
			return say(output.end());
		};
		const receive = async (hasKind = true): Promise<[kind: string, body: BigEndianReader]> => {
			const kind = hasKind ? String.fromCharCode((await wire.take(1))[0]!) : "";
			const length = new BigEndianReader((await wire.take(4)).slice()).int32();
			return [kind, new BigEndianReader((await wire.take(length - 4)).slice())];
		};
		const fail = (state: string, text: string): Promise<void> => {
			const output = message(from.error);
			for (const [letter, value] of Object.entries({ S: "ERROR", C: state, M: text })) output.text(`${letter}${value}\0`);
			output.u8(0);
			return say(output.end());
		};
		const login = (kind: number): Promise<void> => {
			const output = message(from.authentication);
			output.int32(kind);
			return say(output.end());
		};

		await receive(false);
		await wire.write(Uint8Array.of(78));
		await receive(false);
		await login(3);
		const [, password] = await receive();
		if (password.text(password.remaining) !== "p\0") return fail("28P01", "wrong password");
		await login(0);
		await ready();
		for (;;) {
			const [kind, body] = await receive();
			if (kind === "X") return;
			if (kind === "d") this.heard.push(bytesToString(body.bytes, body.position, body.end));
			if (kind === "S" || kind === "c") await ready();
			if (kind !== "Q") continue;
			const query = body.text(body.remaining - 1);
			this.heard.push(query);
			if (/FROM STDIN$/.test(query)) {
				await say(message(from.copyIn).end());
				continue;
			}
			const copied = /^COPY \((.*)\) TO STDOUT$/s.exec(query)?.[1];
			const rows = copied !== undefined || query.startsWith("SELECT") ? this.#answer(copied ?? query) : [];
			if (rows instanceof Error) await fail("42P01", rows.message);
			else {
				if (copied !== undefined) await say(message(from.copyOut).end());
				for (const row of rows) {
					const output = message(copied === undefined ? from.row : from.copyData);
					if (copied !== undefined) output.text(lineOf(row));
					else {
						output.i16(row.length);
						for (const value of row) {
							output.int32(value === null ? -1 : value.length);
							output.text(value ?? "");
						}
					}
					await say(output.end());
				}
				if (copied !== undefined) await say(message(from.copyDone).end());
			}
			await ready();
		}
	}
}
