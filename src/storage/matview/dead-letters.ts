import type { Value } from "../../columns/index.ts";
import { type DbError, toDbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { NO_UUID } from "../../common/uuid.ts";
import type { Engine } from "../../interpreter/context.ts";
import { parseValue } from "../../interpreter/convert-value.ts";
import type { PlanRun } from "../../processors/run.ts";
import type { SequenceRange, StreamingSource } from "../../processors/streaming-source.ts";
import { types } from "../../types/index.ts";
import type { TableId } from "../table.ts";

/** Milliseconds without letters after too many records in a row were left out. */
const PAUSE = 60_000;
/** Number of this server, as in the other logs. */
const NODE = 1n;

const count = ({ start, end }: SequenceRange): number => end - start + 1;

/** Keeps the records that a materialized view had to leave out in `system.mat_view_dlq`, if the view has the setting `enable_dlq`. */
export class DeadLetters {
	readonly #engine: Engine;
	readonly #owner: { readonly id: TableId };
	/** Records that were left out one after the other, by source. */
	#dropped: (SequenceRange | undefined)[] = [];
	#pausedUntil = 0;

	constructor(engine: Engine, owner: { readonly id: TableId }) {
		this.#engine = engine;
		this.#owner = owner;
	}

	#countDropped(run: PlanRun, blamed: ReadonlySet<StreamingSource>): void {
		for (const [i, source] of run.sources.entries()) {
			if (!blamed.has(source)) continue;
			const { processed } = source.facts;
			const before = this.#dropped[i];
			this.#dropped[i] = before && before.end + 1 === processed.start ? { start: before.start, end: processed.end } : processed;
		}
	}

	/** Takes the records that a query has just failed with. */
	async add(run: PlanRun, error: DbError, settings: Settings): Promise<void> {
		const sources = run.blamedSources;
		this.#countDropped(run, new Set(sources));
		if (!settings.bool("enable_dlq")) return;
		if (this.#pausedUntil > 0) {
			if (Date.now() < this.#pausedUntil) return;
			this.#pausedUntil = 0;
			this.#dropped = [];
		}
		const { database, name, uuid = NO_UUID } = this.#owner.id;
		const most = settings.number("dlq_consecutive_failures_limit");
		if (most > 0 && this.#dropped.some((range) => range && count(range) > most)) {
			const message = `The MV has dropped more than ${most} records in a row, stop sending data to DLQ for the next 1 minute`;
			this.#engine.log("error", `${database}.${name}`, message);
			this.#pausedUntil = Date.now() + PAUSE;
			return;
		}
		const batch = settings.number("dlq_max_message_batch_size");
		const messages: string[][] = [];
		for (const source of sources) messages.push([...(await rawRecords(source, batch))]);
		const facts = sources.map((source) => source.facts);
		const row: Record<string, Value> = {
			node_id: NODE,
			database,
			view_name: name,
			uuid: parseValue(uuid, types.uuid),
			error: error.display(),
			"messages.source_name": facts.map((source) => source.name),
			"messages.source_desc": facts.map(({ description }) => description),
			"messages.sn_range.start": facts.map(({ processed }) => BigInt(processed.start)),
			"messages.sn_range.end": facts.map(({ processed }) => BigInt(processed.end)),
			"messages.raw_data": messages,
			_tp_time: BigInt(Date.now()),
		};
		this.#engine.addToLog?.("mat_view_dlq", row);
	}
}

async function rawRecords(source: StreamingSource, most: number): Promise<readonly string[]> {
	const { processed } = source.facts;
	const size = count(processed);
	if (size > most) {
		return [`Problematic message range is too big which is over the default limit ${size}, raw messages fetch is skipped`];
	}
	try {
		return await source.rawRecords(processed);
	} catch (error) {
		// Whoever reads the letters should know why there is no data.
		return [`Failed to fetch original data: ${toDbError(error).display()}`];
	}
}
