import type { VectorBuilder } from "../../../columns/index.ts";
import type { Header } from "../../../common/block.ts";
import { bytesToString } from "../../../common/bstr.ts";
import { ByteReader } from "../../../common/bytes.ts";
import { readDateTimeText } from "../../../common/date-text.ts";
import { DbError } from "../../../common/errors.ts";
import { TimeZone } from "../../../common/time-zone.ts";
import { type MySqlConnection, MySqlError, type MySqlRows } from "../../../connectors/mysql/connection.ts";
import { type ColumnInfo, columnTypes } from "../../../connectors/mysql/packets.ts";
import type { Lease } from "../../../connectors/pool.ts";
import type { Chunk } from "../../../processors/chunk.ts";
import { type Next, Operator } from "../../../processors/operator.ts";
import type { DataType } from "../../../types/index.ts";
import { plainType, type ReadValue, TextRows, valueReader } from "../databases/values.ts";
import { type MySqlPool, mySqlFailure } from "./pool.ts";

/** The bits of a `bit` column, the highest first. */
const readBits: ReadValue = (bytes, start, end, output) => {
	let high = 0;
	let low = 0;
	for (let i = start; i < end; i++) {
		high = (high << 8) | (low >>> 24);
		low = (low << 8) | bytes[i]!;
	}
	(output as VectorBuilder).appendWords(low, high);
};

/** `-hh:mm:ss.f` as microseconds. */
const readTime: ReadValue = (bytes, start, end, output) => {
	const text = bytesToString(bytes, start, end);
	const [, sign, hours, minutes, seconds, fraction = ""] = /^(-?)(\d+):(\d+):(\d+)(?:\.(\d+))?$/.exec(text) ?? [];
	if (hours === undefined) throw new DbError("NOT_IMPLEMENTED", "Unsupported value format");
	const time = (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1e6 + Number(fraction.padEnd(6, "0").slice(0, 6));
	(output as VectorBuilder).appendInteger(sign ? -time : time);
};

/** Times in whole numbers are seconds since 1970. */
function orTime(readNumber: ReadValue, zone: TimeZone): ReadValue {
	return (bytes, start, end, output) => {
		const length = end - start;
		const isTime = (length === 10 || length === 19) && bytes[start + 4] === 45 && bytes[start + 7] === 45;
		if (isTime) output.append(readDateTimeText(new ByteReader(bytes, start, end), zone));
		else readNumber(bytes, start, end, output);
	};
}

function readerFor(type: DataType, info: ColumnInfo, zone: TimeZone): ReadValue {
	const read = valueReader(type);
	if (type.id === "uint64" && info.type === columnTypes.bit) return readBits;
	if (type.id === "int64" && (info.type === columnTypes.time || info.type === columnTypes.time2)) return readTime;
	return type.id.startsWith("int") ? orTime(read, zone) : read;
}

export interface MySqlSourceOptions {
	readonly header: Header;
	readonly query: string;
	readonly timeZone: string;
	/** Rows of a chunk. */
	readonly maxRows: number;
	/** Bytes of a chunk; 0 stands for any number. */
	readonly maxBytes?: number;
	/** Closes the connection after the query. */
	readonly closes?: boolean;
	/** How many times the query is sent again because a connection was lost; 5 if it is left out. */
	readonly retries?: number;
	/** Finds the columns of the result by their names, and not by their order. */
	readonly byName?: boolean;
}

/** Takes the rows of a query out of a connection. */
class RowReader {
	readonly #rows: MySqlRows;
	readonly #collected: TextRows;
	readonly #options: MySqlSourceOptions;
	/** For each value of a row the column that it goes to, or -1. */
	readonly #places: readonly number[];

	constructor(rows: MySqlRows, options: MySqlSourceOptions) {
		const { header, timeZone, byName } = options;
		const { columns } = rows;
		if (byName) {
			const missing = header.filter(({ name }) => !columns.some((column) => column.name === name));
			if (missing.length > 0) {
				const names = missing.map(({ name }) => name).join(", ");
				throw new DbError("NUMBER_OF_COLUMNS_DOESNT_MATCH", `mysqlxx::UseQueryResult must contain columns: ${names}`);
			}
		} else if (columns.length !== header.length) {
			const problem = `mysqlxx::UseQueryResult contains ${columns.length} columns while ${header.length} expected`;
			throw new DbError("NUMBER_OF_COLUMNS_DOESNT_MATCH", problem);
		}
		this.#places = columns.map((column, i) => (byName ? header.findIndex(({ name }) => name === column.name) : i));
		const zone = TimeZone.get(timeZone);
		const readers = header.map(({ type }, i) => readerFor(plainType(type), columns[this.#places.indexOf(i)]!, zone));
		const types = header.map(({ type }) => type);
		this.#rows = rows;
		this.#options = options;
		this.#collected = new TextRows(types, readers);
	}

	#add(row: Uint8Array): void {
		const collected = this.#collected;
		collected.next();
		let at = 0;
		for (const place of this.#places) {
			let length = row[at++]!;
			if (length === 0xfb) {
				if (place >= 0) collected.appendNull(place);
				continue;
			}
			if (length > 0xfb) {
				const width = length === 0xfc ? 2 : length === 0xfd ? 3 : 8;
				length = 0;
				for (let i = width - 1; i >= 0; i--) length = length * 256 + row[at + i]!;
				at += width;
			}
			if (place >= 0) collected.append(place, row, at, at + length);
			at += length;
		}
	}

	/** The next rows; a chunk with less than there could be is the last one. */
	async next(): Promise<{ chunk: Chunk; isLast: boolean }> {
		const { maxRows, maxBytes = 0 } = this.#options;
		const collected = this.#collected;
		for (;;) {
			let row = this.#rows.next();
			if (row instanceof Promise) row = await row;
			if (!row) return { chunk: collected.take(), isLast: true };
			this.#add(row);
			if (collected.rows >= maxRows || (maxBytes > 0 && collected.bytes >= maxBytes)) return { chunk: collected.take(), isLast: false };
		}
	}
}

/** Runs a query at MySQL. */
export class MySqlSource extends Operator {
	readonly name = "MySQL";
	readonly #pool: MySqlPool;
	readonly #options: MySqlSourceOptions;
	#lease: Lease<MySqlConnection> | undefined;
	#reader: RowReader | undefined;
	#isOver = false;

	constructor(pool: MySqlPool, options: MySqlSourceOptions) {
		super(options.header);
		this.#pool = pool;
		this.#options = options;
	}

	/** A connection that was lost while nobody used it does not matter. */
	async #start(): Promise<RowReader> {
		const { query, retries = 5 } = this.#options;
		for (let losses = 0; ; losses++) {
			this.#lease = await this.#pool.take();
			const { connection } = this.#lease;
			try {
				return new RowReader(await connection.query(query), this.#options);
			} catch (error) {
				this.#lease.drop();
				if (!(error instanceof MySqlError && error.isLost) || losses === retries) throw mySqlFailure(error, connection, query);
			}
		}
	}

	next(): Next {
		return this.#isOver ? undefined : this.#next();
	}

	async #next(): Promise<Chunk | undefined> {
		this.#reader ??= await this.#start();
		let read: Awaited<ReturnType<RowReader["next"]>>;
		try {
			read = await this.#reader.next();
		} catch (error) {
			const failure = mySqlFailure(error, this.#lease!.connection);
			this.close();
			throw failure;
		}
		if (read.isLast) this.#end();
		return read.chunk;
	}

	#end(): void {
		this.#isOver = true;
		if (this.#options.closes) this.#lease?.drop();
		else this.#lease?.release();
	}

	override close(): void {
		this.#isOver = true;
		this.#lease?.release();
		super.close();
	}
}

/** Runs a query and gives all rows. */
export async function allRows(pool: MySqlPool, options: MySqlSourceOptions): Promise<Chunk[]> {
	const source = new MySqlSource(pool, options);
	const chunks: Chunk[] = [];
	try {
		for (let chunk = await source.next(); chunk; chunk = await source.next()) chunks.push(chunk);
	} finally {
		source.close();
	}
	return chunks;
}

/** Runs statements that give no rows. */
export async function execute(connection: MySqlConnection, statement: string): Promise<void> {
	try {
		await connection.execute(statement);
	} catch (error) {
		throw mySqlFailure(error, connection, statement);
	}
}
