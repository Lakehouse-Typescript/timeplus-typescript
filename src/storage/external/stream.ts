import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { AlterCommand } from "../../parser/ast.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { type Activity, noTraffic, type Traffic as PlainTraffic } from "../activity.ts";
import type { EngineArguments } from "../engines/registry.ts";
import { isCommentChange, type Sink, Table, type TableFeatures, type TableMetadata } from "../table.ts";
import { type ExternalSettings, streamSettings } from "./settings.ts";

/** What stands behind `CREATE EXTERNAL STREAM`: a table whose rows are somewhere else and keep coming. */

export interface ExternalStreamArguments extends EngineArguments {
	readonly metadata: TableMetadata;
	readonly settings: ExternalSettings;
}

/** What has gone through a stream since it was made or loaded, with the messages that could not be read or written. */
export interface Traffic extends PlainTraffic {
	readFailed: number;
	writtenFailed: number;
}

export interface ExternalStreamType {
	/** Finds the columns if the query has none, or throws. Without it, a query needs them. */
	inferColumns?(settings: ExternalSettings, context: QueryContext): Promise<TableMetadata["columns"]>;
	/** Columns may be left out, and the stream finds them by itself. */
	readonly findsColumns?: boolean;
	/** If the type does not exist for everybody. */
	isKnown?(context: QueryContext): boolean;
	create(given: ExternalStreamArguments): ExternalStream | Promise<ExternalStream>;
}

const types = new Map<string, ExternalStreamType>();

/** Makes `SETTINGS type = 'name'` known. */
export function registerExternalStreamType(name: string, type: ExternalStreamType): void {
	types.set(name, type);
}

export function externalStreamType(name: string, context: QueryContext): ExternalStreamType | undefined {
	const type = types.get(name);
	return type?.isKnown?.(context) === false ? undefined : type;
}

export abstract class ExternalStream extends Table {
	readonly engine: string = "ExternalStream";
	/** The name of the engine in messages and in `EXPLAIN`. */
	abstract readonly kind: string;
	readonly settings: ExternalSettings;
	readonly traffic: Traffic = { ...noTraffic(), readFailed: 0, writtenFailed: 0 };
	override readonly activity: Activity = { since: Date.now(), all: this.traffic };
	#dataFormat: string | undefined;

	constructor({ id, metadata, settings }: ExternalStreamArguments) {
		super(id, metadata);
		this.settings = settings;
	}

	get type(): string {
		return this.settings.string("type");
	}

	/** How messages are written: a stream with one text gets them as they are. */
	get dataFormat(): string {
		this.#dataFormat ??= this.settings.string("data_format") || this.#guessFormat();
		return this.#dataFormat;
	}

	#guessFormat(): string {
		const special = new Set(this.virtuals.map(({ name }) => name));
		const own = Array.from(this.metadata.columns).filter(({ name, defaultKind }) => !defaultKind && !special.has(name));
		return own.length === 1 && ["string", "fixed_string"].includes(own[0]!.type.id) ? "RawBLOB" : "JSONEachRow";
	}

	/** Each message is a row, so that the number of messages is that of the rows. */
	get hasOneMessagePerRow(): boolean {
		const { settings } = this;
		if (settings.isChanged("one_message_per_row")) return settings.bool("one_message_per_row");
		if (this.dataFormat !== "Avro") return this.dataFormat === "RawBLOB" || this.dataFormat === "ProtobufSingle";
		return settings.string("format_schema") !== "" || settings.string("kafka_schema_registry_url") !== "";
	}

	/** Settings for the format of messages. */
	protected formatSettings(context: QueryContext): FormatSettings {
		return this.settings.messageSettings(context);
	}

	/** Tells the log of the server something about this stream. */
	protected log(context: QueryContext, level: "error" | "warning" | "information", message: string): void {
		context.engine.log(level, `ExternalStream-${this.id.name}`, message);
	}

	override get sinkName(): string {
		return this.kind.replace("ExternalStream", "Sink");
	}

	override get features(): TableFeatures {
		return {
			streaming: true,
			subcolumns: true,
			dynamicSubcolumns: false,
			settings: true,
			accurateSeek: true,
			external: true,
			insertBlocks: "as they come",
		};
	}

	/** Throws if the stream cannot have these settings. They count from the next start on. */
	checkSettings(_settings: ExternalSettings, _context: QueryContext): void {}

	/** Throws if the stream cannot work; not asked when it is loaded. */
	validate(_context: QueryContext): void | Promise<void> {}

	override write(_context: QueryContext): Sink | Promise<Sink> {
		throw new DbError("NOT_IMPLEMENTED", `Method write is not supported by storage ${this.kind}`);
	}

	override optimize(): boolean {
		throw new DbError("NOT_IMPLEMENTED", `Method optimize is not supported by storage ${this.kind}`);
	}

	override checkAlter(commands: readonly AlterCommand[], context: QueryContext): void {
		let changes = [...this.metadata.settings];
		let isChanged = false;
		for (const command of commands) {
			if (command.kind === "modify_setting") {
				const names = new Set(command.settings.map(({ name }) => name));
				changes = [...changes.filter(({ name }) => !names.has(name)), ...command.settings];
				isChanged = true;
			} else if (command.kind === "reset_setting") {
				changes = changes.filter(({ name }) => !command.names.includes(name));
				isChanged = true;
			} else if (!isCommentChange(command)) {
				throw new DbError("NOT_IMPLEMENTED", "Alter command '{}' is not supported by external stream");
			}
		}
		if (!isChanged) return;
		const settings = streamSettings(changes, context);
		if (settings.string("type") !== this.type) throw new DbError("UNSUPPORTED", "Alter external stream type is not supported");
		this.checkSettings(settings, context);
	}
}
