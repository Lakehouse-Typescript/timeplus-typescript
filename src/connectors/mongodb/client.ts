import type { Address, Host } from "../host.ts";
import { sleep } from "../timing.ts";
import { type Bson, BsonCursor, type BsonValue, kinds, readDocument } from "./bson.ts";
import { type Answer, asDocument, binary, type Command, errorIn, labelOf, MongoConnection, type ServerFacts } from "./connection.ts";
import { MongoError } from "./errors.ts";
import type { MongoUri, ReadPreference } from "./uri.ts";

/** What somebody wants to read from a collection. */
export interface FindOptions {
	readonly collection: string;
	readonly filter: Command;
	readonly projection: Command;
	/** 1 or -1 for each name. */
	readonly sort?: Command | undefined;
	/** 0 means all. */
	readonly limit: number;
}

/** Some documents, one behind the other. */
export interface Documents {
	readonly bytes: Uint8Array;
	readonly view: DataView;
	/** Where each of them begins. */
	readonly starts: readonly number[];
}

/** Documents to insert, one behind the other. Each has an id. */
export interface NewDocuments {
	readonly bytes: Uint8Array;
	/** Where each of them begins, and at last where all end. */
	readonly starts: readonly number[];
}

/** Errors that go away when the command is sent once more, maybe to another server. */
const passing: ReadonlySet<number> = new Set([6, 7, 89, 91, 134, 189, 262, 9001, 10107, 11600, 11602, 13435, 13436]);
/** Seconds that a server may be behind include the time between two looks at it. */
const heartbeat = 60_000;
const shortPause = 500;
/** Bytes of a message that are kept free for the command itself. */
const commandSize = 16_384;

interface Batch extends Documents {
	/** To ask for more; 0 at the end. */
	readonly cursor: bigint;
}

const hasTags = ({ tags }: ServerFacts, wanted: Readonly<Record<string, string>>): boolean =>
	Object.entries(wanted).every(([name, value]) => tags[name] === value);

/** The servers of a replica set that may be read from, the preferred ones first. */
function choose(open: readonly MongoConnection[], { mode, tags, maxStaleness }: ReadPreference): MongoConnection[] {
	const primaries = open.filter(({ facts }) => facts.kind === "primary");
	let others = open.filter(({ facts }) => facts.kind === "secondary" || (mode === "nearest" && facts.kind === "primary"));
	if (maxStaleness !== undefined) {
		const newest = Math.max(...open.map(({ facts }) => facts.lastWrite));
		others = others.filter(({ facts }) => newest - facts.lastWrite + heartbeat <= maxStaleness * 1000);
	}
	const set = tags.find((wanted) => others.some(({ facts }) => hasTags(facts, wanted)));
	if (set) others = others.filter(({ facts }) => hasTags(facts, set));
	else if (tags.length > 0) others = [];
	switch (mode) {
		case "primary":
			return primaries;
		case "primaryPreferred":
			return [...primaries, ...others];
		case "secondaryPreferred":
			return [...others, ...primaries];
		default:
			return others;
	}
}

/** Everything that one query does at MongoDB. It uses one server at a time. */
export class MongoClient {
	readonly #host: Host;
	readonly #uri: MongoUri;
	#connection: MongoConnection | undefined;
	/** The replica set or the routers were looked for; if not, there is just the one server that the address names. */
	readonly #isSearched: boolean;
	#session: { readonly id: BsonValue } | undefined;
	#writes = 0n;

	constructor(host: Host, uri: MongoUri) {
		this.#host = host;
		this.#uri = uri;
		this.#isSearched =
			!uri.flag("directconnection") && !uri.flag("loadbalanced") && (uri.hosts.length > 1 || uri.text("replicaset") !== undefined);
		if (uri.isService)
			throw new MongoError("client", "could not construct client from URI: an invalid or out-of-bounds parameter was provided");
	}

	/** A connection to a server that can do what is wanted, with the user logged in. */
	async #connect(writes: boolean): Promise<MongoConnection> {
		if (this.#connection?.isOpen) return this.#connection;
		const connection = await this.#select(writes ? { mode: "primary", tags: [], maxStaleness: undefined } : this.#uri.readPreference);
		try {
			await connection.logIn();
		} catch (error) {
			connection.close();
			throw error;
		}
		if (connection.facts.hasSessions) this.#session ??= { id: binary(crypto.getRandomValues(new Uint8Array(16)), 4) };
		else this.#session = undefined;
		this.#connection = connection;
		return connection;
	}

	/** Looks for a server, once or until the time for it is over. */
	async #select(preference: ReadPreference): Promise<MongoConnection> {
		// Whatever is behind a load balancer, there is nothing to choose from.
		if (this.#uri.flag("loadbalanced")) return MongoConnection.open(this.#host, this.#uri.hosts[0]!, this.#uri);
		const once = this.#uri.flag("serverselectiontryonce") ?? true;
		const end = performance.now() + (this.#uri.number("serverselectiontimeoutms") ?? 30_000);
		for (;;) {
			const problems: string[] = [];
			const found = await this.#look(preference, problems);
			if (found) return found;
			const isLate = performance.now() + shortPause > end;
			if (once || isLate) {
				const reason = once ? "(`serverSelectionTryOnce` set)" : ": `serverSelectionTimeoutMS` expired";
				const list = problems.map((problem) => `[${problem}]`).join(" ");
				throw new MongoError("server", `No suitable servers found${once ? " " : ""}${reason}${list && `: ${list}`}`);
			}
			await sleep(shortPause);
		}
	}

	/** Asks all servers what they are, until one that suits is among them. The first one that answers is the nearest. */
	async #look(preference: ReadPreference, problems: string[]): Promise<MongoConnection | undefined> {
		const open: MongoConnection[] = [];
		const found: string[] = [];
		const asked = new Set<string>();
		const setName = this.#uri.text("replicaset");
		let pending = 0;
		let isOver = false;
		let wake = (): void => {};
		const ask = async (address: Address): Promise<void> => {
			const label = labelOf(address);
			if (asked.has(label)) return;
			const place = asked.size;
			asked.add(label);
			pending++;
			try {
				const connection = await MongoConnection.open(this.#host, address, this.#uri);
				const { facts } = connection;
				const isStranger = this.#isSearched && (facts.kind === "alone" || (setName !== undefined && facts.setName !== setName));
				if (isOver || isStranger) connection.close();
				else open.push(connection);
				if (this.#isSearched && !isOver) for (const member of facts.members) ask(memberAddress(member));
			} catch (error) {
				found[place] = error instanceof Error ? error.message : String(error);
			}
			pending--;
			wake();
		};
		for (const address of this.#uri.hosts) ask(address);
		let chosen: MongoConnection | undefined;
		for (;;) {
			const isComplete = pending === 0;
			chosen = this.#pick(open, preference, isComplete);
			if (isComplete || chosen) break;
			await new Promise<void>((done) => {
				wake = done;
			});
		}
		isOver = true;
		for (const connection of open) if (connection !== chosen) connection.close();
		problems.push(...found.filter((problem) => problem !== undefined));
		return chosen;
	}

	/** The best server so far. Until all have answered, only one that no other could be better than. */
	#pick(open: readonly MongoConnection[], preference: ReadPreference, isComplete: boolean): MongoConnection | undefined {
		if (!this.#isSearched) return open[0];
		const router = open.find(({ facts }) => facts.kind === "router");
		if (router) return router;
		const best = choose(open, preference)[0];
		const { mode, tags, maxStaleness } = preference;
		const isPrimary = best?.facts.kind === "primary";
		const isSecondChoice = (mode === "primaryPreferred" && !isPrimary) || (mode === "secondaryPreferred" && isPrimary);
		return isComplete || !(isSecondChoice || tags.length > 0 || maxStaleness !== undefined) ? best : undefined;
	}

	/** What goes along with each command. */
	#extras({ facts: { kind } }: MongoConnection, isRead: boolean): Command {
		const { readPreference: given } = this.#uri;
		const { mode, maxStaleness, tags } = given;
		const level = this.#uri.text("readconcernlevel");
		// A server that was asked for itself answers whatever it is.
		const isMember = kind === "primary" || kind === "secondary" || kind === "other";
		const wanted = isMember && !this.#isSearched && mode === "primary" ? "primaryPreferred" : mode;
		const tells = isRead && kind !== "alone" && wanted !== "primary";
		return {
			$db: this.#uri.database,
			lsid: this.#session,
			...(tells && {
				$readPreference: {
					mode: wanted,
					...(tags.length > 0 && { tags }),
					...(maxStaleness !== undefined && { maxStalenessSeconds: maxStaleness }),
				},
			}),
			...(isRead && level !== undefined && { readConcern: { level } }),
		};
	}

	/** Gives batch after batch. */
	async *find({ collection, filter, projection, sort, limit }: FindOptions): AsyncGenerator<Documents, void, undefined> {
		const start = async (): Promise<Batch> => {
			const connection = await this.#connect(false);
			const command = {
				find: collection,
				filter,
				...(limit > 0 && { limit: limit <= 0x7fffffff ? limit : BigInt(limit) }),
				projection,
				sort,
				...this.#extras(connection, true),
			};
			return this.#batchOf(await connection.send(command));
		};
		let batch = await this.#again(start, this.#uri.flag("retryreads") ?? true);
		const connection = this.#connection!;
		try {
			for (;;) {
				yield batch;
				const { cursor } = batch;
				if (cursor === 0n) return;
				const { readConcern: _, ...extras } = this.#extras(connection, true);
				batch = this.#batchOf(await connection.send({ getMore: cursor, collection, ...extras }));
			}
		} finally {
			if (batch.cursor !== 0n && connection.isOpen) {
				const command = { killCursors: collection, cursors: [batch.cursor], $db: this.#uri.database, lsid: this.#session };
				await connection.tell(command).catch(() => {});
			}
		}
	}

	/** Does something twice if it fails for a reason that can go away. */
	async #again<Result>(work: () => Promise<Result>, mayRepeat: boolean): Promise<Result> {
		try {
			return await work();
		} catch (error) {
			const isPassing =
				error instanceof MongoError && (error.isLost || passing.has(error.code) || error.labels.includes("RetryableWriteError"));
			if (!mayRepeat || !isPassing) throw error;
			this.#connection?.close();
			try {
				return await work();
			} catch (second) {
				// The first one says more if there is no server any more.
				throw second instanceof MongoError && second.isLost ? second : error;
			}
		}
	}

	/** Finds the documents in the answer to `find` and `getMore`. */
	#batchOf({ bytes, view, start }: Answer): Batch {
		const answer = new BsonCursor().open(bytes, view, start);
		const starts: number[] = [];
		let cursor: bigint | undefined;
		while (answer.next()) {
			if (answer.kind !== kinds.document || answer.name !== "cursor") continue;
			const inner = new BsonCursor().open(bytes, view, answer.start);
			while (inner.next()) {
				if (inner.kind === kinds.int64 && inner.name === "id") cursor = view.getBigInt64(inner.start, true);
				if (inner.kind !== kinds.array) continue;
				const rows = new BsonCursor().open(bytes, view, inner.start);
				while (rows.next()) starts.push(rows.start);
			}
		}
		if (cursor === undefined) throw errorIn(readDocument(bytes, view, start)) ?? new MongoError("server", "Invalid reply to find command.");
		return { bytes, view, starts, cursor };
	}

	/** How sure the server has to be of new documents. */
	get #writeConcern(): { readonly command: Bson | undefined; readonly isAnswered: boolean } {
		const w = this.#uri.text("w");
		const journal = this.#uri.flag("journal");
		const timeout = this.#uri.number("wtimeoutms");
		const isNumber = w !== undefined && /^-?\d+$/.test(w);
		const isAnswered = w !== "0" && w !== "-1";
		if (w === undefined && journal === undefined && !timeout) return { command: undefined, isAnswered };
		const count = isNumber ? (Number(w) === -3 ? "majority" : Math.max(Number(w), 0)) : w;
		return { command: { w: count, j: journal, wtimeout: timeout || undefined }, isAnswered };
	}

	/** Adds documents, in as many commands as are needed. */
	async insert(collection: string, { bytes, starts }: NewDocuments): Promise<void> {
		const count = starts.length - 1;
		for (let from = 0; from < count; ) {
			from = await this.#insertSome(collection, bytes, starts, from);
		}
	}

	/** Gives the number of the first document that is left. */
	async #insertSome(collection: string, bytes: Uint8Array, starts: readonly number[], from: number): Promise<number> {
		const { command: writeConcern, isAnswered } = this.#writeConcern;
		const { mostDocuments, mostBytes, hasSessions, kind } = (await this.#connect(true)).facts;
		const count = starts.length - 1;
		let to = from + 1;
		while (to < count && to - from < mostDocuments && starts[to + 1]! - starts[from]! <= mostBytes - commandSize) to++;
		const documents = { name: "documents", bytes: bytes.subarray(starts[from], starts[to]) };
		const mayRepeat = isAnswered && hasSessions && kind !== "alone" && (this.#uri.flag("retrywrites") ?? true);
		if (mayRepeat) this.#writes++;
		const write = async (): Promise<void> => {
			const connection = await this.#connect(true);
			const command = {
				insert: collection,
				ordered: true,
				...this.#extras(connection, false),
				...(mayRepeat && { txnNumber: this.#writes }),
				writeConcern,
			};
			if (!isAnswered) return connection.tell({ ...command, lsid: undefined }, documents);
			const { bytes: reply, view, start } = await connection.send(command, documents);
			const answer = readDocument(reply, view, start);
			const failure = errorIn(answer) ?? writeErrorIn(answer);
			if (failure) throw failure;
		};
		await this.#again(write, mayRepeat);
		return to;
	}

	/** Ends the session and the connection. */
	async close(): Promise<void> {
		const connection = this.#connection;
		this.#connection = undefined;
		if (!connection?.isOpen) return;
		if (this.#session) await connection.tell({ endSessions: [this.#session], $db: "admin" }).catch(() => {});
		connection.close();
	}
}

/** Errors of single documents, or of the promise that others have them, too. */
function writeErrorIn(answer: Command): MongoError | undefined {
	const errors = answer.writeErrors;
	const first = asDocument((Array.isArray(errors) ? errors[0] : undefined) ?? answer.writeConcernError);
	return typeof first.errmsg === "string" ? new MongoError("server", first.errmsg, { code: Number(first.code ?? 0) }) : undefined;
}

function memberAddress(text: string): Address {
	const colon = text.lastIndexOf(":");
	return {
		host: text
			.slice(0, colon)
			.replace(/^\[|\]$/g, "")
			.toLowerCase(),
		port: Number(text.slice(colon + 1)),
	};
}
