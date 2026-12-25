import type { Header } from "../../common/block.ts";
import { bytesToString } from "../../common/bstr.ts";
import { blockSize, decompressBlock } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import type { Files } from "../files.ts";
import { finishNow, readPiece, type Waiting } from "../remote-files.ts";
import { Checksums, type FileChecksum, FileHasher, filesWithoutChecksum } from "./checksums.ts";
import { checksumsCompression } from "./codecs.ts";
import { writeColumnList } from "./column-list.ts";
import type { DataPart } from "./part.ts";
import type { PartSparsity } from "./sparse.ts";
import { hasDynamicStreams, hashedName, streamFileName } from "./streams.ts";

/** Bytes that are read at once. */
const step = 1 << 20;

function* checksumOf(files: Files, path: string): Waiting<FileChecksum> {
	const file = files.open(path, "read");
	try {
		const hasher = new FileHasher();
		for (const size = file.size(); hasher.size < size; ) hasher.update(yield* readPiece(file, hasher.size, step));
		return { size: hasher.size, hash: hasher.digest() };
	} finally {
		file.close();
	}
}

/** Hashes a file of compressed blocks, and also what is in them. */
function* checksumOfCompressed(files: Files, path: string): Waiting<FileChecksum> {
	const file = files.open(path, "read");
	try {
		const [whole, inside] = [new FileHasher(), new FileHasher()];
		const size = file.size();
		let bytes = yield* readPiece(file, 0, step);
		while (whole.size < size) {
			const length = blockSize(bytes, 0);
			if (length === undefined || whole.size + length > size) {
				throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all data. Bytes read: ${bytes.length}. Bytes expected: ${length ?? 25}`);
			}
			if (length > bytes.length) bytes = yield* readPiece(file, whole.size, Math.max(step, length));
			inside.update(decompressBlock(bytes));
			whole.update(bytes.subarray(0, length));
			bytes = bytes.subarray(length);
			if (bytes.length < 25) bytes = yield* readPiece(file, whole.size, step);
		}
		return { size, hash: whole.digest(), uncompressed: { size: inside.size, hash: inside.digest() } };
	} finally {
		file.close();
	}
}

interface PartFolder {
	readonly files: Files;
	readonly path: string;
	readonly name: string;
	readonly columns: Header;
	readonly sparsity: PartSparsity;
	readonly isCompact: boolean;
	/** `checksums.txt`, if there is one. */
	readonly known?: Checksums | undefined;
}

/** Files with the values of a wide part. */
function dataFiles({ columns, sparsity, name: part }: PartFolder, names: ReadonlySet<string>): Set<string> {
	const found = new Set<string>();
	for (const column of columns) {
		if (hasDynamicStreams(column.type)) {
			// The streams depend on the values, but all of them start with the name of the column.
			const prefix = `${streamFileName(column.name, [])}.`;
			for (const name of names) if (name.startsWith(prefix) && name.endsWith(".bin")) found.add(name);
			continue;
		}
		sparsity.serialization(column).streams([], (path) => {
			const plain = streamFileName(column.name, path);
			const file = [plain, hashedName(plain)].map((name) => `${name}.bin`).find((name) => names.has(name));
			if (!file) throw new DbError("NO_FILE_IN_DATA_PART", `There is no file for column '${column.name}' in data part '${part}'`);
			found.add(file);
		});
	}
	return found;
}

/** Reads all files of a part that is here and works out their checksums. */
export const computeChecksums = (folder: PartFolder): Checksums => finishNow(checksumsOf(folder));

/** Reads all files of a part and works out their checksums. Those of projections are left out. */
function* checksumsOf(folder: PartFolder): Waiting<Checksums> {
	const { files, path, isCompact, known } = folder;
	const names = new Set(files.list(path));
	const compressed = isCompact ? new Set<string>() : dataFiles(folder, names);
	const result = new Checksums();
	for (const name of names) {
		if (filesWithoutChecksum.has(name) || files.isFolder(`${path}/${name}`)) continue;
		const hasInside = compressed.has(name) || (known?.get(name)?.uncompressed?.size && !(isCompact && name === "data.bin"));
		result.add(name, yield* (hasInside ? checksumOfCompressed : checksumOf)(files, `${path}/${name}`));
	}
	return result;
}

/** Throws if the files of a part are not what they were when they were written. */
export function* checkPart(part: DataPart): Waiting<Checksums> {
	const { files, path, columns, isCompact, parent } = part;
	if (part.inMemory) return part.content.checksums;
	const listed = bytesToString(files.read(`${path}/columns.txt`));
	const expected = bytesToString(writeColumnList(columns));
	if (listed !== expected) {
		throw new DbError("CORRUPTED_DATA", `Columns doesn't match in part ${path}. Expected: ${expected}. Found: ${listed}`);
	}
	const known = Checksums.read(files.read(`${path}/checksums.txt`), checksumsCompression);
	const { sparsity } = part.content;
	const found = yield* checksumsOf({ files, path, name: String(part.name), columns, sparsity, isCompact, known });
	const folders = new Set(files.list(path).filter((name) => name.endsWith(".proj")));
	for (const [name, projection] of part.content.projections) {
		const inner = yield* checkPart(projection);
		found.add(`${name}.proj`, { size: inner.totalSize, hash: inner.totalHash() });
		folders.delete(`${name}.proj`);
	}
	if (folders.size > 0) {
		const message = `Found unexpected projection directories: ${[...folders].join(",")}`;
		throw new DbError("UNEXPECTED_FILE_IN_DATA_PART", message);
	}
	// In compact parts, only the hash of the whole file counts.
	known.checkEqual(found, !isCompact && !parent);
	return found;
}
