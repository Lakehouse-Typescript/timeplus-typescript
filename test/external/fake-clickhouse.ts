import { Block, type Header } from "../../src/common/block.ts";
import { ByteWriter } from "../../src/common/bytes.ts";
import { codecByName } from "../../src/common/compression/index.ts";
import { toDbError } from "../../src/common/errors.ts";
import { ConnectionFlow } from "../../src/connectors/clickhouse/flow.ts";
import type { Connection } from "../../src/connectors/host.ts";
import type { LocalEngine } from "../../src/engine.ts";
import { createOutput } from "../../src/formats/index.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { formatSettingsFrom } from "../../src/serialization/index.ts";
import { BlockInput } from "../../src/server/wire/block-input.ts";
import { BlockOutput } from "../../src/server/wire/block-output.ts";
import { ByteInput } from "../../src/server/wire/byte-input.ts";
import { readClientInfo } from "../../src/server/wire/client-info.ts";
import { ClientPacket, ServerPacket } from "../../src/server/wire/protocol.ts";

import { FakeHost } from "./fake-host.ts";

const names =
	"Int8 Int16 Int32 Int64 Int128 Int256 UInt8 UInt16 UInt32 UInt64 UInt128 UInt256 Float32 Float64 String FixedString Date Date32 DateTime DateTime64 Decimal Array Tuple Map Nullable LowCardinality UUID IPv4 IPv6 Bool Enum8 Enum16 JSON".split(
		" ",
	);
const byOwnName = new Map(names.map((name) => [name.toLowerCase(), name]));

/** The name that a type has in ClickHouse. */
const nameOf = (type: string): string =>
	type.replace(/'(?:[^'\\]|\\.)*'|[a-z]\w*/g, (word) => byOwnName.get(word.replace("_", "")) ?? word);

const REVISION = 54460;

/** Talks like a server of ClickHouse for a user `u` with the password `p`, and lets an engine of ours do the work. */
export class FakeClickHouse extends FakeHost {
	readonly #engine: LocalEngine;
	/** All statements that have come. */
	readonly heard: string[] = [];
	/** Names of the types in the blocks of the last `INSERT`. */
	types: string[] = [];

	constructor(engine: LocalEngine) {
		super(9000);
		this.#engine = engine;
	}

	#context(): QueryContext {
		return new QueryContext(new Session(this.#engine, "proton"), {});
	}

	override async serve(connection: Connection): Promise<void> {
		const input = new ByteInput(new ConnectionFlow(connection));
		const say = (write: (output: ByteWriter) => void): Promise<void> => {
			const output = new ByteWriter(256);
			write(output);
			return connection.write(output.view());
		};
		const fail = (error: unknown): Promise<void> =>
			say((output) => {
				const { code, message, codeName } = toDbError(error);
				output.varUInt(ServerPacket.exception);
				output.i32(code);
				output.string("DB::Exception");
				output.string(`DB::Exception: ${message}. (${codeName})`);
				output.string("");
				output.u8(0);
			});

		await input.varUInt();
		const [client, major, minor, revision] = [await input.string(), await input.varUInt(), await input.varUInt(), await input.varUInt()];
		const [database, user, password] = [await input.string(), await input.string(), await input.string()];
		this.heard.push(`hello ${client} ${major}.${minor} ${revision} ${database || "-"} ${user}`);
		if (user !== "u" || password !== "p") {
			await fail(new Error("Authentication failed"));
			return connection.close();
		}
		await say((output) => {
			output.varUInt(ServerPacket.hello);
			output.string("ClickHouse");
			for (const number of [24, 8, 54468]) output.varUInt(number);
			output.string("UTC");
			output.string("fake");
			output.varUInt(1);
		});
		await input.string();

		while (await input.wait(1)) {
			const packet = await input.varUInt();
			if (packet === ClientPacket.ping) {
				await say((output) => output.varUInt(ServerPacket.pong));
				continue;
			}
			if (packet !== ClientPacket.query) return connection.close();
			await input.string();
			await readClientInfo(input);
			const settings: string[] = [];
			for (let name = await input.string(); name; name = await input.string()) {
				await input.varUInt();
				settings.push(`${name}=${await input.string()}`);
			}
			await input.string();
			const [stage, compression, text] = [await input.varUInt(), await input.varUInt(), await input.string()];
			for (let name = await input.string(); name; name = await input.string());
			this.heard.push(
				`${text}${settings.length ? ` [${settings}]` : ""}${stage === 2 ? "" : ` stage ${stage}`}${compression ? "" : " plain"}`,
			);

			const context = this.#context();
			const format = formatSettingsFrom(context.settings);
			const wire = { revision: REVISION, settings: format };
			const blocks = new BlockInput(input, compression !== 0, { ...wire, fromClickhouse: true });
			const receive = async (): Promise<Block> => {
				await input.varUInt();
				await input.string();
				return blocks.read();
			};
			const send = (block: Block): Promise<void> => {
				const typeNames = new Map(block.columns.map(({ name, type }) => [name, nameOf(type.name)]));
				const output = new BlockOutput({ ...wire, codec: compression ? codecByName("LZ4") : undefined, clickhouse: { typeNames } });
				return connection.write(output.packet(ServerPacket.data, block));
			};
			await receive();
			try {
				const [, target, list] = /^INSERT INTO (.*?) \((.*)\) VALUES$/.exec(text) ?? [];
				if (target) {
					const header = await this.#headerOf(`SELECT ${list} FROM ${target} LIMIT 0`);
					await send(
						new Block(
							header.map((column) => ({ ...column, column: column.type.createColumn() })),
							0,
						),
					);
					for (let given = await receive(); given.rows > 0; given = await receive()) {
						const block = new Block(
							header.map(({ name }) => given.find(name)!),
							given.rows,
						);
						this.types = block.columns.map(({ type }) => nameOf(type.name));
						const output = createOutput("Values", header, format);
						output.write(block);
						for await (const _ of (await executeQuery(`${text} ${output.output.toString()}`, this.#context())).rows ?? []);
					}
				} else {
					const isDescribe = text.startsWith("DESCRIBE TABLE ");
					const { header, rows } = await executeQuery(isDescribe ? text.replace(" TABLE", "") : text, context);
					for await (const chunk of rows ?? []) {
						const columns = header.map((column, i) => {
							const given = chunk.columns[i]!.full();
							const isType = isDescribe && column.name === "type";
							const values = isType ? column.type.columnOf(given.toArray().map((name) => nameOf(name as string))) : given;
							return { ...column, column: values };
						});
						await send(new Block(columns, chunk.rows));
					}
				}
				await say((output) => output.varUInt(ServerPacket.endOfStream));
			} catch (error) {
				await fail(error);
			}
		}
	}

	async #headerOf(query: string): Promise<Header> {
		return (await executeQuery(query, this.#context())).header;
	}
}
