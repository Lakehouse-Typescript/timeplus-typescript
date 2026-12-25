import type { Header } from "../../common/block.ts";
import { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { libraryError, withStatus } from "../arrow/errors.ts";
import { ArrowConverter, headerFromArrow } from "../arrow/from-arrow.ts";
import { type ArrowField, describeField } from "../arrow/types.ts";
import { type InputBlock, InputFormat, type InputParams } from "../input-format.ts";
import type { SchemaReader } from "../schema-reader.ts";
import { assemble, type FieldReader, pruneField } from "./assemble.ts";
import { LeafReader, type LeafRows } from "./leaf-reader.ts";
import { type FileMetadata, fileMetadata } from "./metadata.ts";
import { PageReader } from "./pages.ts";
import { type FileSchema, type Leaf, readSchema, type SchemaField, toArrowFields } from "./schema.ts";
import { readStruct } from "./thrift.ts";

const MAGIC = "PAR1";

interface ParquetFile {
	readonly bytes: Uint8Array;
	readonly metadata: FileMetadata;
	readonly schema: FileSchema;
	readonly fields: readonly SchemaField[];
	/** How many bytes the sizes of columns may be short of. */
	readonly padding: number;
}

/** Versions of the Java library before 1.2.9 forgot the header of the dictionary, which has at most 100 bytes. */
function paddingOf(createdBy = ""): number {
	const found = /^parquet-mr(?: version (\d+)\.(\d+)\.(\d+))?/.exec(createdBy);
	if (!found) return 0;
	const [major, minor, patch] = found.slice(1).map((part) => Number(part ?? 0)) as [number, number, number];
	return major < 1 || (major === 1 && (minor < 2 || (minor === 2 && patch < 9))) ? 100 : 0;
}

const badFile = (text: string): DbError => libraryError("parquet::ParquetInvalidOrCorruptedFileException", text);
const badArguments = (status: string): DbError => new DbError("BAD_ARGUMENTS", status);

function openFile(input: ByteReader): ParquetFile {
	const bytes = input.bytes.subarray(input.position, input.end);
	input.position = input.end;
	const isMagicAt = (at: number): boolean => at >= 0 && [...MAGIC].every((letter, i) => bytes[at + i] === letter.charCodeAt(0));
	if (!isMagicAt(0)) throw new DbError("INCORRECT_DATA", "Not a Parquet file");
	const { length } = bytes;
	if (length < 8) {
		throw badFile(`Parquet file size is ${length} bytes, smaller than the minimum file footer (8 bytes)`);
	}
	if (!isMagicAt(length - 4)) {
		throw badFile("Parquet magic bytes not found in footer. Either the file is corrupted or this is not a parquet file.");
	}
	const size = new DataView(bytes.buffer, bytes.byteOffset + length - 8, 4).getUint32(0, true);
	if (size > length - 8) {
		throw badFile(`Parquet file size is ${length} bytes, smaller than the size reported by footer's (${size}bytes)`);
	}
	let metadata: FileMetadata;
	try {
		metadata = readStruct(new ByteReader(bytes, length - 8 - size, length - 8), fileMetadata);
	} catch (error) {
		throw libraryError("parquet::ParquetException", `Couldn't deserialize thrift: ${error instanceof Error ? error.message : error}\n`);
	}
	const schema = readSchema(metadata.schema ?? []);
	return { bytes, metadata, schema, padding: paddingOf(metadata.createdBy), fields: withStatus(() => toArrowFields(schema), badArguments) };
}

const lower = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** Finds the columns of the file that belong to a name: those of a field, or of a part of it as in `field.part`. */
function leavesByName(fields: readonly SchemaField[], ignoresCase: boolean): Map<string, readonly Leaf[]> {
	const found = new Map<string, readonly Leaf[]>();
	const add = ({ field, children, leaf }: SchemaField, name: string, prefix: string): readonly Leaf[] => {
		const path = prefix === "" ? name : `${prefix}.${name}`;
		let leaves: readonly Leaf[];
		if (leaf) leaves = [leaf];
		else if (field.type.id === "struct") leaves = children.flatMap((child) => add(child, child.field.name, path));
		else if (field.type.id === "list" && field.type.item.type.id === "struct") leaves = add(children[0]!, name, prefix);
		else leaves = allLeaves(children);
		if (name !== "") found.set(ignoresCase ? lower(path) : path, leaves);
		return leaves;
	};
	const allLeaves = (children: readonly SchemaField[]): Leaf[] =>
		children.flatMap(({ leaf, children: more }) => (leaf ? [leaf] : allLeaves(more)));
	for (const field of fields) add(field, field.field.name, "");
	return found;
}

/** The columns of the file that a header needs. */
function wantedLeaves(header: Header, fields: readonly SchemaField[], { parquet }: FormatSettings): Set<Leaf> {
	const byName = leavesByName(fields, parquet.ignoresCase);
	const wanted = new Set<Leaf>();
	for (const { name } of header) {
		const leaves = byName.get(parquet.ignoresCase ? lower(name) : name);
		if (leaves) for (const leaf of leaves) wanted.add(leaf);
		else if (!parquet.allowsMissing) {
			const schema = fields.map(({ field }) => describeField(field)).join("\n");
			throw new DbError("LOGICAL_ERROR", `Not found field(${name}) in arrow schema:${schema}.`);
		}
	}
	return wanted;
}

/** One row group that is being read. */
interface OpenGroup {
	readonly leaves: ReadonlyMap<Leaf, LeafReader>;
	left: number;
}

const readingFailed = (status: string): DbError => new DbError("CANNOT_READ_ALL_DATA", `Error while reading Parquet data: ${status}`);

export class ParquetInput extends InputFormat {
	readonly #converter: ArrowConverter;
	#file: ParquetFile | undefined;
	#readers: readonly FieldReader[] = [];
	#fields: readonly ArrowField[] = [];
	#group = 0;
	#open: OpenGroup | undefined;

	constructor(header: Header, settings: FormatSettings, params: InputParams) {
		super(header, settings, params);
		this.#converter = this.#newConverter();
	}

	#newConverter(): ArrowConverter {
		const { parquet, nullAsDefault } = this.settings;
		return new ArrowConverter(this.header, {
			format: "Parquet",
			allowsMissing: parquet.allowsMissing,
			ignoresCase: parquet.ignoresCase,
			nullIsDefault: nullAsDefault,
			cast: this.params.cast,
		});
	}

	read(): InputBlock | undefined {
		if (!this.#file) this.#start();
		const { metadata } = this.#file!;
		const groups = metadata.rowGroups ?? [];
		while (this.#group < groups.length) {
			this.#open ??= this.#openGroup();
			const block = this.#readBlock(this.#open);
			if (block) return block;
			this.#open = undefined;
			this.#group++;
		}
		return undefined;
	}

	#start(): void {
		const file = openFile(this.input);
		const wanted = wantedLeaves(this.header, file.fields, this.settings);
		const place = new Map([...wanted].map((leaf, i) => [leaf, i]));
		const readers: { reader: FieldReader; first: number }[] = [];
		for (const field of file.fields) {
			let first = Number.POSITIVE_INFINITY;
			const reader = pruneField(field, (leaf) => {
				const at = place.get(leaf);
				if (at !== undefined) first = Math.min(first, at);
				return at !== undefined;
			});
			if (reader) readers.push({ reader, first });
		}
		this.#readers = readers.sort((a, b) => a.first - b.first).map(({ reader }) => reader);
		this.#fields = this.#readers.map(({ field }) => field.field);
		this.#file = file;
		this.#group = 0;
	}

	#openGroup(): OpenGroup {
		const { bytes, metadata, padding } = this.#file!;
		const { columns = [], rowCount = 0 } = metadata.rowGroups![this.#group]!;
		const leaves = new Map<Leaf, LeafReader>();
		const open = ({ field, children }: FieldReader): void => {
			for (const child of children) open(child);
			const { leaf, levels } = field;
			if (leaf) leaves.set(leaf, new LeafReader(leaf, levels.ancestor, new PageReader(bytes, columns[leaf.index] ?? {}, leaf, padding)));
		};
		withStatus(() => this.#readers.forEach(open), readingFailed);
		return { leaves, left: rowCount };
	}

	#readBlock(group: OpenGroup): InputBlock | undefined {
		const rows = Math.min(this.settings.parquet.maxBlockSize, group.left);
		if (rows <= 0) return undefined;
		group.left -= rows;
		const arrays = withStatus(() => {
			const read = new Map<Leaf, LeafRows>();
			for (const [leaf, reader] of group.leaves) read.set(leaf, reader.read(rows));
			return this.#readers.map((reader) => assemble(reader, (leaf) => read.get(leaf)!));
		}, readingFailed);
		if (arrays.some(({ length }) => length === 0)) return undefined;
		const count = arrays.length === 0 ? rows : Math.min(...arrays.map(({ length }) => length));
		const { defaultsForOmittedFields } = this.settings;
		const columns = this.#converter.convert(
			{ rows: count, fields: this.#fields, array: (column) => arrays[column]! },
			defaultsForOmittedFields ? this.missing : undefined,
		);
		return this.finishBlock(columns, count);
	}

	override reset(): void {
		super.reset();
		this.#file = undefined;
		this.#open = undefined;
		this.#group = 0;
	}
}

/** Reads the columns out of the footer. */
export class ParquetSchemaReader implements SchemaReader {
	readonly rowsRead = 0;
	readonly isDone = true;
	readonly hasFixedOrder = false;
	readonly #settings: FormatSettings;

	constructor(settings: FormatSettings) {
		this.#settings = settings;
	}

	read(input: ByteReader): Header {
		const { fields } = openFile(input);
		return headerFromArrow(
			fields.map(({ field }) => field),
			"Parquet",
			this.#settings.parquet.skipsUnsupported,
			this.#settings,
		);
	}
}
