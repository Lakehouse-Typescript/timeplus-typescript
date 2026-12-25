import type { NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { columnsOf } from "../../interpreter/table-reading.ts";
import type { Operator } from "../../processors/operator.ts";
import { StreamingUnion } from "../../processors/operators/streaming-union.ts";
import { UnionOperator } from "../../processors/operators/union.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { types } from "../../types/index.ts";
import { type Activity, noTraffic } from "../activity.ts";
import { Pcg64 } from "../random/pcg64.ts";
import { RandomSource, type RandomSourceOptions } from "../random/source.ts";
import { readFromStorage } from "../rows-table.ts";
import { EngineSettings, isFormatSetting } from "../storage-settings.ts";
import { type ReadRequest, Table, type TableFeatures, type TableId, type TableMetadata } from "../table.ts";
import { mostBytes, seedOf } from "./generate-random.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { registerTableEngine } from "./registry.ts";

const defaults = { eps: 1000, interval_time: 5, shards: 1 };

/** `CREATE RANDOM STREAM`: rows that are made up while a query reads them, so many in a second. */
export class RandomTable extends Table {
	readonly engine = "Random";
	override readonly activity: Activity = { since: Date.now(), all: noTraffic() };
	readonly #seed: bigint;
	readonly #rowsPerSecond: number;
	readonly #interval: number;
	readonly #shards: number;

	constructor(id: TableId, metadata: TableMetadata, seed: bigint | undefined) {
		super(id, metadata);
		const changes = metadata.settings.filter(({ name }) => !isFormatSetting(name));
		const unknown = changes.find(({ name }) => !Object.hasOwn(defaults, name))?.name;
		if (unknown) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${unknown}: for random stream: Unknown setting ${unknown}`);
		const settings = new EngineSettings(defaults, this.engine, changes);
		const wrong = (message: string): DbError => new DbError("INVALID_SETTING_VALUE", message);
		this.#interval = settings.get("interval_time");
		if (this.#interval === 0 || this.#interval > 1000) {
			throw wrong(
				"Storage Random requires eps and interval_time to be set and interval_time should be less than 1000ms and bigger than 0ms",
			);
		}
		this.#shards = settings.get("shards");
		if (this.#shards === 0) throw wrong("Invalid shards, shall not be 0");
		this.#rowsPerSecond = settings.get("eps");
		this.#seed = seedOf(seed);
	}

	override get features(): TableFeatures {
		return { streaming: true, evenReading: true };
	}

	override get virtuals(): readonly NameAndType[] {
		const shard = { name: "_tp_shard", type: types.int32 };
		return this.metadata.columns.has("_tp_sn") ? [shard] : [{ name: "_tp_sn", type: types.int64 }, shard];
	}

	override read({ columns: names, context, streaming, maxBlockSize: blockSize }: ReadRequest): PlanStep {
		const header = columnsOf(this, names);
		const isStreaming = streaming !== undefined;
		const speeds = this.#speeds(context);
		const total = context.settings.number("max_events");
		const share = Math.floor(total / speeds.length);
		const make = (): Operator => {
			const seeds = new Pcg64(this.#seed);
			const sources = speeds.map((speed, shard) => {
				return new RandomSource(header, {
					...speed,
					random: new Pcg64(seeds.long()),
					columns: this.metadata.columns,
					context,
					traffic: this.activity.all,
					shard,
					blockSize,
					streaming: isStreaming,
					total: shard === speeds.length - 1 ? total - share * shard : share,
					maxBytes: mostBytes(context.settings),
				});
			});
			if (sources.length === 1) return sources[0]!;
			return isStreaming ? new StreamingUnion(header, sources) : new UnionOperator(header, sources);
		};
		return readFromStorage(this.engine, header, make, { processor: this.engine, streams: speeds.length, streaming: isStreaming });
	}

	/** How fast each source is. There is a source for each shard, except if there are fewer rows in a second than shards. */
	#speeds({ settings }: QueryContext): Pick<RandomSourceOptions, "rowsPerSecond" | "interval">[] {
		const wanted = settings.number("eps");
		const all = wanted < 0 ? this.#rowsPerSecond : wanted;
		const shards = this.#shards;
		if (all < shards && all !== 0) return [{ rowsPerSecond: all, interval: 1000 }];
		const whole = Math.trunc(all);
		const each = Math.floor(whole / shards);
		return Array.from({ length: shards }, (_, i) => ({
			rowsPerSecond: i === shards - 1 ? each + (whole % shards) : each,
			interval: all === 0 ? 1000 : this.#interval,
		}));
	}
}

registerTableEngine("Random", {
	features: { settings: true, hasSetting: (name) => name in defaults },
	create({ id, args, ...rest }) {
		if (args.length > 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				"Storage Random requires at most three arguments: random_seed, max_string_length, max_array_length.",
			);
		}
		const [seed] = args;
		const value = seed?.kind === "literal" ? seed.value : undefined;
		if (seed && value?.type !== "null" && value?.type !== "uint64") {
			throw new DbError("BAD_GET", `Bad get: has ${value?.type ?? seed.kind}, requested UInt64`);
		}
		return new RandomTable(id, plainMetadata(rest), value?.type === "uint64" ? BigInt(value.value) : undefined);
	},
});
