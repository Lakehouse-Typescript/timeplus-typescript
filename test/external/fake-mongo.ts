import { bytesToString } from "../../src/common/bstr.ts";
import type { Connection } from "../../src/connectors/host.ts";
import { type Bson, BsonWriter, type Document, readDocument, viewOf } from "../../src/connectors/mongodb/bson.ts";
import { Wire } from "../../src/connectors/wire.ts";
import { FakeHost } from "./fake-host.ts";

const nameEnd = (bytes: Uint8Array, start: number): number => bytes.indexOf(0, start);

/** Servers without a login, one for each port. */
export class FakeMongo extends FakeHost {
	readonly #hello: Readonly<Record<number, Document>>;
	readonly #answer: (command: Document) => Document;
	/** All commands that have come, without those that are about the connection. */
	readonly heard: Document[] = [];

	constructor(hello: Readonly<Record<number, Document>>, answer: (command: Document) => Document) {
		super(...Object.keys(hello).map(Number));
		this.#hello = hello;
		this.#answer = answer;
	}

	protected override async serve(connection: Connection, port: number): Promise<void> {
		const wire = new Wire(connection);
		for (;;) {
			const head = viewOf((await wire.take(16)).slice());
			const body = (await wire.take(head.getInt32(0, true) - 16)).slice();
			const view = viewOf(body);
			const isOld = head.getInt32(12, true) === 2004;
			const start = isOld ? nameEnd(body, 4) + 9 : 5;
			const command = readDocument(body, view, start);
			const end = start + view.getInt32(start, true);
			if (!isOld && end < body.length) {
				const name = bytesToString(body, end + 5, nameEnd(body, end + 5));
				const documents: Bson[] = [];
				for (let at = end + 6 + name.length; at < body.length; at += view.getInt32(at, true)) documents.push(readDocument(body, view, at));
				command[name] = documents;
			}
			const isHello = "isMaster" in command;
			if (!isHello && !("endSessions" in command)) this.heard.push(command);
			if (!isOld && (view.getUint32(0, true) & 2) !== 0) continue;
			const answer = new BsonWriter();
			for (const number of [0, 1, head.getInt32(4, true), isOld ? 1 : 2013]) answer.i32(number);
			for (let i = 0; i < (isOld ? 20 : 5); i++) answer.u8(0);
			answer.document({ ok: 1, ...(isHello ? this.#hello[port] : this.#answer(command)) });
			answer.setLength(0, answer.length);
			await wire.write(answer.view());
		}
	}
}

/** The first batch of an answer to `find`, or a later one. */
export const batch = (rows: readonly Bson[], cursor = 0n, name = "firstBatch"): Document => ({
	cursor: { [name]: rows, id: cursor, ns: "test.c" },
});
