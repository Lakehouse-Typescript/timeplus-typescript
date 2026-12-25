import type { Header } from "../../common/block.ts";
import { type ByteString, decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { chooseCompressionMethod } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { ReadWriteLock } from "../../common/read-write-lock.ts";
import type { Settings } from "../../common/settings.ts";
import { findFormat } from "../../formats/registry.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { evaluateOrName } from "../../interpreter/evaluate.ts";
import { changeSetting } from "../../interpreter/setting-changes.ts";
import type { AlterCommand, Expression, SettingChange } from "../../parser/ast.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { type FormatSettings, formatSettingsFrom } from "../../serialization/index.ts";
import { LowCardinalityType, types } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import { escapeFileName } from "../file-name.ts";
import { checkRenamingRule, renamed } from "../file-renamer.ts";
import { checkFormatName, type DataPlace, FormatReading, FormatSink, findColumns, noFiles } from "../formatted-rows.ts";
import { checkPartitionName, PartitionedSink } from "../partitioned-sink.ts";
import { readFromStorage } from "../rows-table.ts";
import { isFormatSetting } from "../storage-settings.ts";
import { nameOf, type ReadRequest, type Sink, streamsOf, Table, type TableFeatures, type TableId, type TableMetadata } from "../table.ts";
import {
	checkPlace,
	findUserFiles,
	isUserFolder,
	NOWHERE,
	normalPath,
	PARTITION_PLACE,
	relativePath,
	type UserFiles,
} from "../user-files.ts";
import { plainMetadata } from "./plain-metadata.ts";
import { type EngineArguments, registerTableEngine } from "./registry.ts";

/** How a table keeps its rows. */
export interface DataFormat {
	readonly name: string;
	/** Settings that the table was made with; those of each query count if there are none. */
	readonly settings?: FormatSettings | undefined;
	/** The name of a method, or `auto` to go by the ending of the file's name. */
	readonly compression: string;
}

interface FileOptions {
	readonly place: UserFiles;
	/** Absolute paths. */
	readonly paths: string[];
	/** The name that was given, in which there may be patterns. */
	readonly name: string;
	readonly format: DataFormat;
	/** The files belong to the table, and go away with it. */
	readonly ownFolder?: string | undefined;
	/** New names for files after they were read. */
	readonly renamingRule?: string;
}

/** 1 MiB. */
const pieceSize = 1 << 20;

const pathAndFile = ["_path", "_file"].map((name) => ({ name, type: new LowCardinalityType(types.string) }));

const isMissing = (place: UserFiles, path: string): boolean => path !== NOWHERE && !place.files.exists(relativePath(place, path));
const sizeOf = (place: UserFiles, path: string): number => (path === NOWHERE ? 0 : place.files.size(relativePath(place, path)));

/** The bytes of a file at an absolute path, in pieces. */
export function* bytesOf(place: UserFiles, path: string): Generator<Uint8Array, void> {
	if (path === NOWHERE) return;
	if (isUserFolder(place, path)) {
		const reason = "errno: 21, strerror: Is a directory";
		throw new DbError("CANNOT_READ_FROM_FILE_DESCRIPTOR", `Cannot read from file: ${encodeUtf8(path)}, ${reason}: , ${reason}`);
	}
	const file = place.files.open(relativePath(place, path), "read");
	try {
		// Rows that are added from now on do not count.
		const size = file.size();
		for (let at = 0; at < size; at += pieceSize) yield file.read(at, Math.min(pieceSize, size - at));
	} finally {
		file.close();
	}
}

/** Opens files one after the other. */
function dataPlace(place: UserFiles, path: string, compression: string, context: QueryContext): DataPlace {
	return {
		path: encodeUtf8(path),
		compression: chooseCompressionMethod(path, compression),
		bufferSize: context.settings.number("max_read_buffer_size"),
		open() {
			if (isMissing(place, path)) {
				const reason = "errno: 2, strerror: No such file or directory";
				throw new DbError("CANNOT_STAT", `Cannot stat file ${encodeUtf8(path)}, ${reason}: , ${reason}`);
			}
			if (!isUserFolder(place, path) && sizeOf(place, path) === 0 && context.settings.bool("engine_file_skip_empty_files"))
				return undefined;
			return bytesOf(place, path);
		},
	};
}

/** Finds out the columns from what is in the files. */
export async function columnsOfFiles(
	place: UserFiles,
	paths: readonly string[],
	format: DataFormat,
	context: QueryContext,
): Promise<ColumnsDescription> {
	if (paths.length === 0 && !findFormat(format.name).hasFixedColumns) throw noFiles(format.name);
	const places = paths.map((path) => dataPlace(place, path, format.compression, context));
	const known = context.settings.bool("schema_inference_use_cache_for_file") && {
		cache: context.engine.schemas.file,
		sources: paths.map(encodeUtf8),
		changed: (path: ByteString): number | undefined => {
			const own = decodeUtf8(path);
			return isMissing(place, own) || own === NOWHERE ? undefined : Math.floor(place.files.modified(relativePath(place, own)) / 1000);
		},
	};
	return findColumns(format.name, places, format.settings ?? formatSettingsFrom(context.settings), context, known || undefined);
}

function lockTimeout(settings: Settings): number {
	const [wait, longest] = [settings.number("lock_acquire_timeout"), settings.number("max_execution_time")];
	return 1000 * (longest > 0 ? Math.min(wait, longest) : wait);
}

/** Keeps its rows in a file, in any format. */
export class FileTable extends Table {
	readonly engine = "File";
	readonly #options: FileOptions;
	readonly #lock = new ReadWriteLock();
	#readers = 0;
	#wasRenamed = false;

	constructor(id: TableId, metadata: TableMetadata, options: FileOptions) {
		super(id, metadata);
		this.#options = options;
		if (options.renamingRule) checkRenamingRule(options.renamingRule);
		if (metadata.columns.all.some(({ defaultKind }) => defaultKind !== undefined && defaultKind !== "default")) {
			throw new DbError("BAD_ARGUMENTS", "Table engine File doesn't support special columns like MATERIALIZED, ALIAS or EPHEMERAL");
		}
	}

	override get features(): TableFeatures {
		return { subcolumns: true, insertPartitions: true, insertBlocks: this.#options.format.name === "ORC" ? "large" : "small" };
	}

	override get virtuals(): Header {
		return pathAndFile;
	}

	get #hasPatterns(): boolean {
		return this.#options.paths.length > 1;
	}

	override read(request: ReadRequest): PlanStep {
		const { context } = request;
		const { settings } = context;
		const { place, paths, format } = this.#options;
		const reading = new FormatReading(this, request, format.name, format.settings);
		// Nothing fits the pattern. Proton fails too, as soon as a column is needed.
		if (paths.length === 0) return readFromStorage(this.engine, [], []);
		if (paths.length === 1 && isMissing(place, paths[0]!)) {
			if (settings.bool("engine_file_empty_if_not_exists"))
				return readFromStorage(this.engine, reading.header, [], { processor: "NullSource" });
			throw new DbError("FILE_DOESNT_EXIST", `File ${encodeUtf8(paths[0]!)} doesn't exist`);
		}
		if (settings.string("storage_file_read_method") === "mmap") {
			throw new DbError("BAD_ARGUMENTS", "Using storage_file_read_method=mmap is not safe in server mode. Consider using pread.");
		}
		const source = () => {
			const places = paths.map((path) => dataPlace(place, path, format.compression, context));
			return reading.source(places, () => this.#startReading(settings));
		};
		const streams = Math.min(paths.length, streamsOf(request));
		return readFromStorage(this.engine, reading.header, source, { processor: this.engine, streams });
	}

	async #startReading(settings: Settings): Promise<(isDone: boolean) => void> {
		const release = await this.#lock.acquire("read", lockTimeout(settings));
		this.#readers++;
		return (isDone) => {
			this.#readers--;
			release();
			if (isDone && this.#readers === 0) this.#renameFiles();
		};
	}

	#renameFiles(): void {
		const { place, paths, renamingRule } = this.#options;
		if (!renamingRule || this.#wasRenamed) return;
		for (const [i, path] of paths.entries()) {
			const slash = path.lastIndexOf("/") + 1;
			const changed = normalPath(path.slice(0, slash) + renamed(path.slice(slash), renamingRule));
			try {
				checkPlace(place, changed, true);
				if (!isMissing(place, changed)) throw new DbError("FILE_ALREADY_EXISTS", `File ${changed} already exists`);
				place.files.rename(relativePath(place, path), relativePath(place, changed));
				paths[i] = changed;
				this.#wasRenamed = true;
			} catch {
				// The query has its rows, and the file keeps its name.
			}
		}
	}

	override async write(
		context: QueryContext,
		_columns?: readonly string[],
		options: { partitionBy?: Expression | undefined } = {},
	): Promise<Sink> {
		const { settings } = context;
		const { paths, place, name } = this.#options;
		const header = this.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		const pattern = paths[0] ?? name;
		if (options.partitionBy && pattern.includes(PARTITION_PLACE)) {
			const release = await this.#lock.acquire("write", lockTimeout(settings));
			const create = (partition: string): Sink => {
				const path = normalPath(pattern.replaceAll(PARTITION_PLACE, decodeUtf8(partition)));
				checkPartitionName(encodeUtf8(path), true);
				checkPlace(place, path, true);
				return this.#sink(header, path, context, () => {});
			};
			return releasing(await PartitionedSink.open(header, options.partitionBy, context, create), release);
		}
		if (this.#hasPatterns) {
			throw new DbError("DATABASE_ACCESS_DENIED", `Stream '${nameOf(this.id)}' is in readonly mode because of globs in filepath`);
		}
		if (paths.length === 0) {
			const reason = "errno: 2, strerror: No such file or directory";
			throw new DbError("FILE_DOESNT_EXIST", `Cannot open file , ${reason}: , ${reason}`);
		}
		const path = this.#fileToWrite(settings);
		return this.#sink(header, path, context, await this.#lock.acquire("write", lockTimeout(settings)));
	}

	/** The file for new rows, which is another one if nothing can be added to the first. */
	#fileToWrite(settings: Settings): string {
		const { paths, place, format } = this.#options;
		const path = paths[0]!;
		const formatSettings = format.settings ?? formatSettingsFrom(settings);
		if (settings.bool("engine_file_truncate_on_insert") || (findFormat(format.name).canAppend?.(formatSettings) ?? true)) return path;
		if (isMissing(place, path) || sizeOf(place, path) === 0) return path;
		if (!settings.bool("engine_file_allow_create_multiple_files")) {
			throw new DbError(
				"CANNOT_APPEND_TO_FILE",
				`File ${encodeUtf8(path)} already exists and data cannot be appended to this file as the ${format.name} format doesn't support appends. You can configure ClickHouse to create a new file on each insert by enabling the setting \`engine_file_allow_create_multiple_files\``,
			);
		}
		const dot = path.indexOf(".", path.lastIndexOf("/"));
		const [start, end] = dot < 0 ? [path, ""] : [path.slice(0, dot), path.slice(dot)];
		let number = paths.length;
		while (!isMissing(place, `${start}.${number}${end}`)) number++;
		paths.push(`${start}.${number}${end}`);
		return paths.at(-1)!;
	}

	#sink(header: Header, path: string, context: QueryContext, release: () => void): Sink {
		const { place, format } = this.#options;
		const { settings } = context;
		const file = path === NOWHERE ? undefined : place.files.open(relativePath(place, path), "write");
		const close = (): void => {
			file?.close();
			release();
		};
		try {
			if (settings.bool("engine_file_truncate_on_insert")) file?.truncate(0);
			return new FormatSink(
				header,
				format.name,
				format.settings ?? formatSettingsFrom(settings),
				{ write: (bytes) => file?.append(bytes), finish: close, abort: close },
				{
					compression: chooseCompressionMethod(path, format.compression),
					level: settings.number("output_format_compression_level"),
					windowLog: settings.number("output_format_compression_zstd_window_log"),
					continues: (file?.size() ?? 0) > 0,
				},
			);
		} catch (error) {
			close();
			throw error;
		}
	}

	override async truncate(): Promise<void> {
		const { paths, place } = this.#options;
		if (this.#hasPatterns) {
			throw new DbError("DATABASE_ACCESS_DENIED", `Can't truncate stream '${nameOf(this.id)}' in readonly mode`);
		}
		for (const path of paths) {
			if (path === NOWHERE || isMissing(place, path)) continue;
			const file = place.files.open(relativePath(place, path), "write");
			file.truncate(0);
			file.close();
		}
	}

	override async checkAlter(commands: readonly AlterCommand[]): Promise<void> {
		this.allowOnly(commands, ({ kind }) => kind === "modify_comment");
	}

	override drop(): void {
		const { ownFolder, place } = this.#options;
		if (ownFolder !== undefined) place.files.remove(ownFolder);
	}
}

/** Calls `release` when the sink is done. */
function releasing(sink: Sink, release: () => void): Sink {
	return {
		header: sink.header,
		write: (chunk) => sink.write(chunk),
		async finish() {
			try {
				await sink.finish();
			} finally {
				release();
			}
		},
		abort(error) {
			sink.abort(error);
			release();
		},
	};
}

/** Settings of formats that stand in `SETTINGS` of a table; those of the user who makes it do not count. */
export function tableFormatSettings(changes: readonly SettingChange[] | undefined, context: QueryContext): FormatSettings {
	const settings = context.engine.settings.clone();
	for (const { name, value } of changes ?? []) {
		if (!isFormatSetting(name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}`);
		changeSetting(settings, name, value);
	}
	return formatSettingsFrom(settings);
}

/** Puts the value of an argument in its place and gives its text. */
export async function textArgument(args: Expression[], i: number, name: string, context: QueryContext): Promise<string> {
	const value = await evaluateOrName(args[i]!, context);
	args[i] = { kind: "literal", value };
	if (value.type === "string") return value.value;
	throw new DbError("BAD_ARGUMENTS", `Argument '${name}' must be a literal with type string, got ${value.type}`);
}

/** The file that the second argument names. */
function sourceName(argument: Expression): string {
	const notAllowed = (): DbError =>
		new DbError("DATABASE_ACCESS_DENIED", "Using file descriptor as source of storage isn't allowed for server daemons");
	if (argument.kind === "identifier") {
		const name = argument.parts.join(".");
		if (["stdin", "stdout", "stderr"].includes(name)) throw notAllowed();
		throw new DbError("UNKNOWN_IDENTIFIER", `Unknown identifier '${name}' in second arg of File storage constructor`);
	}
	if (argument.kind !== "literal") return "";
	const { value } = argument;
	if (value.type === "string") return value.value;
	if (value.type === "uint64") throw notAllowed();
	if (value.type === "int64") return "";
	throw new DbError("BAD_ARGUMENTS", "Second argument must be path or file descriptor");
}

/** A table for files that a user names. */
export async function userFileTable(
	id: TableId,
	metadata: TableMetadata,
	name: string,
	format: DataFormat,
	context: QueryContext,
	renamingRule = "",
): Promise<FileTable> {
	const place = context.engine.userFiles;
	const paths = findUserFiles(place, decodeUtf8(name));
	const columns = metadata.columns.size > 0 ? metadata.columns : await columnsOfFiles(place, paths, format, context);
	return new FileTable(id, { ...metadata, columns }, { place, paths, name: decodeUtf8(name), format, renamingRule });
}

registerTableEngine("File", {
	features: { settings: true, schemaInference: true },
	async create(given) {
		const { args, id, path, storage, context } = given;
		if (args.length < 1 || args.length > 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				"Storage File requires from 1 to 3 arguments: name of used format, source and compression_method.",
			);
		}
		const name = await textArgument(args, 0, "format_name", context);
		const settings = tableFormatSettings(storage?.settings, context);
		if (args.length === 1) return ownFileTable(given, { name, settings, compression: "" }, path);
		const source = sourceName(args[1]!);
		const compression = args[2] ? await textArgument(args, 2, "compression_method", context) : "auto";
		checkFormatName(name);
		return userFileTable(id, plainMetadata(given), source, { name, settings, compression }, context);
	},
});

/** A table whose file is in the folder of its database. */
async function ownFileTable(given: EngineArguments, format: DataFormat, path: string): Promise<FileTable> {
	checkFormatName(format.name);
	const { files } = given.context.engine;
	const root = files.root === undefined ? "" : normalPath(files.root);
	const place: UserFiles = { files, root, folder: root, anywhere: true };
	const paths = [`${root}/${path}/data.${escapeFileName(format.name)}`];
	const metadata = plainMetadata(given);
	const columns = metadata.columns.size > 0 ? metadata.columns : await columnsOfFiles(place, paths, format, given.context);
	return new FileTable(given.id, { ...metadata, columns }, { place, paths, name: paths[0]!, format, ownFolder: path });
}
