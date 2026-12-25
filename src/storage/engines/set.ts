import type { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { PreparedSet } from "../../interpreter/set.ts";
import { settingText } from "../../interpreter/setting-changes.ts";
import type { SettingChange } from "../../parser/ast.ts";
import { BlockFiles } from "../block-files.ts";
import { withFolder } from "../remote-files.ts";
import { isFormatSetting } from "../storage-settings.ts";
import { type Sink, Table, type TableFeatures, type TableId, type TableMetadata } from "../table.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";

/** Keeps the different rows, for the right side of `IN`. They cannot be read. */
export class SetTable extends Table {
	readonly engine = "Set";
	readonly #saved: BlockFiles;
	#set: PreparedSet;

	constructor(id: TableId, metadata: TableMetadata, saved: BlockFiles) {
		super(id, metadata);
		this.#saved = saved;
		this.#set = this.#newSet();
		saved.load((block) => this.#insert(block));
	}

	get #header() {
		return this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
	}

	#newSet(): PreparedSet {
		const set = new PreparedSet(
			"",
			this.#header.map(({ type }) => type),
			{ limits: { maxRows: 0, maxBytes: 0, overflow: "throw" }, transformNull: true, mostElements: 0 },
		);
		set.finish();
		return set;
	}

	#insert({ columns, rows }: Block): void {
		this.#set.insert(
			columns.map(({ column }) => column),
			rows,
		);
	}

	override get features(): TableFeatures {
		return { trivialCount: true };
	}

	override get preparedSet(): PreparedSet {
		return this.#set;
	}

	override write(): Sink {
		return this.#saved.sink(this.#header, (block) => this.#insert(block));
	}

	override totalRows(): number {
		return this.#set.size;
	}

	override totalBytes(): number {
		return this.#set.byteSize;
	}

	override truncate(): void | Promise<void> {
		this.#saved.clear();
		this.#set = this.#newSet();
		return this.#saved.settled();
	}

	override drop(): void {
		this.#saved.drop();
	}
}

/** The name of the disk for the rows, and whether they are to survive a restart. */
function readSettings(changes: readonly SettingChange[] = []): { disk: string; persistent: boolean } {
	let disk = "default";
	let persistent = true;
	for (const { name, value } of changes) {
		if (name === "disk") disk = settingText(value);
		else if (name === "persistent") persistent = parseBool(settingText(value));
		else if (!isFormatSetting(name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}: for storage Set`);
	}
	return { disk, persistent };
}

/** The value of a setting that is on or off. */
export function parseBool(text: string): boolean {
	if (/^(1|true)$/i.test(text)) return true;
	if (/^(0|false)$/i.test(text)) return false;
	throw new DbError("CANNOT_PARSE_BOOL", `Cannot parse bool from string '${text}'`);
}

registerTableEngine("Set", {
	features: { settings: true },
	create({ id, args, storage, path, context, ...rest }: EngineArguments) {
		if (args.length > 0) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Engine Set doesn't support any arguments (${args.length} given)`);
		}
		const { disk, persistent } = readSettings(storage?.settings);
		const place = context.engine.disks.get(disk);
		const saved = new BlockFiles(place.files, path, persistent);
		return withFolder([place], path, () => new SetTable(id, plainMetadata({ storage, context, ...rest }), saved), true);
	},
});
