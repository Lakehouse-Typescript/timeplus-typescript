/**
 * Compares parts: reads those that a Proton server wrote, writes the same rows to compare the files byte by byte, and lets the server
 * attach what was written. The files of the server must be writable.
 *
 *     node --experimental-strip-types --no-warnings conformance/storage-parts.ts [text in the names of cases]
 */
import { Block } from "../src/common/block.ts";
import { blockSize } from "../src/common/compression/index.ts";
import { type Files, MemoryFiles } from "../src/storage/files.ts";
import { Checksums } from "../src/storage/mergetree/checksums.ts";
import { checksumsCompression, decompressAll } from "../src/storage/mergetree/codecs.ts";
import { readColumnList } from "../src/storage/mergetree/column-list.ts";
import { splitByPartition, writeNewPart } from "../src/storage/mergetree/insert.ts";
import { findMarkType, type MarkType } from "../src/storage/mergetree/marks.ts";
import { loadPart } from "../src/storage/mergetree/part.ts";
import { PartName } from "../src/storage/mergetree/part-name.ts";
import { readWholePart } from "../src/storage/mergetree/part-reader.ts";
import { lines, load } from "./server-data.ts";
import { storageCases } from "./storage-cases.ts";
import { insertRows, makeContext, run, serverTable } from "./storage-support.ts";

const table = "stg_parts";
const rowsTable = "stg_rows";
const attachedTable = "stg_attached";
const only = process.argv[2] ?? "";
let failed = 0;
let compared = 0;
/** Files with the same content that are compressed in another way. */
let otherwise = 0;

type ReadFile = (name: string) => Uint8Array;

const words = (bytes: Uint8Array): number[] => Array.from(new BigUint64Array(bytes.slice().buffer), Number);

/** Marks with the number of a compressed block in the place of its position in the file. */
function placesOf(bytes: Uint8Array, data: Uint8Array, columns: number, type: MarkType): string {
	const starts = new Map([[data.length, -1]]);
	for (let at = 0, i = 0; at < data.length; at += blockSize(data, at)!) starts.set(at, i++);
	const width = 2 * columns + (type.adaptive ? 1 : 0);
	return words(bytes)
		.map((word, i) => (i % width < 2 * columns && (i % width) % 2 === 0 ? `#${starts.get(word) ?? "?"}` : word))
		.join(" ");
}

/** Whether files hold the same and are only compressed in another way. */
function sameInside(file: string, mine: ReadFile, theirs: ReadFile): boolean {
	const same = (show: (read: ReadFile) => string | Uint8Array): boolean =>
		Buffer.compare(Buffer.from(show(mine)), Buffer.from(show(theirs))) === 0;
	if (file === "checksums.txt") {
		const names = new Set(Checksums.read(theirs(file), checksumsCompression).names());
		return same((read) =>
			Checksums.read(read(file), checksumsCompression)
				.entries()
				.map(([name, { size, hash, uncompressed }]) => {
					const otherwise = names.has(name) && !name.endsWith(".proj") && Buffer.compare(mine(name), theirs(name)) !== 0;
					const inside = uncompressed && `${uncompressed.size} ${Buffer.from(uncompressed.hash).toString("hex")}`;
					return `${name} ${otherwise ? "" : `${size} ${Buffer.from(hash).toString("hex")}`} ${/mrk/.test(name) && otherwise ? "" : inside}`;
				})
				.join("\n"),
		);
	}
	const type = findMarkType([file]);
	if (type) {
		const data = file.replace(/\.c?mrk[23]?$/, file.startsWith("skp_idx_") ? ".idx" : ".bin");
		return same((read) => {
			const columns = type.compact && file.startsWith("data.") ? readColumnList(read("columns.txt")).length : 1;
			return placesOf(type.compressed ? decompressAll(read(file)) : read(file), read(data), columns, type);
		});
	}
	if (/\.(bin|cidx)$/.test(file) || (file.startsWith("skp_idx_") && file.endsWith(".idx")))
		return same((read) => decompressAll(read(file)));
	return false;
}

function copyFolder(from: Files, folder: string, to: Files, target: string): void {
	to.makeFolder(target);
	for (const file of from.list(folder)) {
		if (from.isFolder(`${folder}/${file}`)) copyFolder(from, `${folder}/${file}`, to, `${target}/${file}`);
		else to.write(`${target}/${file}`, from.read(`${folder}/${file}`));
	}
}

for (const { name, columns, engine = "MergeTree", rest, select, settings = {}, columnsRead, losesParts } of storageCases) {
	if (!name.includes(only)) continue;
	const report = (text: string): void => {
		failed++;
		console.log(`${name}: ${text}`);
	};
	try {
		const parameters = { max_threads: "1", max_block_size: "1000000", max_insert_block_size: "100000000", ...settings };
		await run(
			`DROP STREAM IF EXISTS ${table}`,
			`CREATE STREAM ${table} ${columns} ENGINE = ${engine} ${rest}`,
			`SYSTEM STOP MERGES ${table}`,
			`DROP STREAM IF EXISTS ${rowsTable}`,
			`CREATE STREAM ${rowsTable} ENGINE = Memory AS SELECT * FROM ${table} LIMIT 0`,
			`INSERT INTO ${rowsTable} ${select}`,
		);
		// The values under nulls are the same if both sides read the rows from the same bytes.
		await insertRows(table, `SELECT * FROM ${rowsTable}`, parameters);
		const context = makeContext(new MemoryFiles(), settings);
		const server = await serverTable(table, context);
		const { schema, rules, metadata, dateColumn } = server;
		const names = metadata.columns.physical.map((column) => column.name);
		if (server.parts.length === 0) report("the server has no parts");

		// Read what the server wrote.
		for (const part of server.parts) {
			const ours = loadPart(server.files, `${server.path}/${part}`, PartName.parse(part, dateColumn !== undefined), schema);
			for (const wanted of [names, ...(columnsRead ?? []).map((one) => [one])]) {
				const block = readWholePart(ours, wanted, { columns: metadata.columns, context });
				const list = wanted.map((one) => `\`${one}\``.replaceAll(".", "`.`")).join(", ");
				const expected = await load(`SELECT ${wanted === names ? "*" : list} FROM ${table} WHERE _part = '${part}'`);
				const [mine, theirs] = [block, new Block(expected.header.map((column, i) => ({ ...column, column: expected.columns[i]! })))].map(
					(rows) =>
						lines(
							rows.header,
							rows.columns.map(({ column }) => column),
							rows.rows,
						),
				);
				const row = theirs!.findIndex((line, i) => line !== mine![i]);
				if (row >= 0 || mine!.length !== theirs!.length)
					report(`${part} ${wanted}: row ${row} of ${theirs!.length} is\n  ${mine![row]}\n  ${theirs![row]}`);
				compared++;
			}
		}

		// Write the same rows. What the server inserted is what it reads now, but for the order.
		const source = await load(`SELECT * FROM ${rowsTable}`, parameters);
		const physical = metadata.columns.physical;
		const block = new Block(
			physical.map(({ name: column, type }, i) => ({
				name: column,
				type,
				column: source.columns[i]!,
			})),
		);
		const files = new MemoryFiles();
		const written = splitByPartition(block, schema, 0)
			.map((part, i) => writeNewPart(part, { files, folder: "t", prefix: "", schema, context, rules, blockNumber: i + 1, dateColumn }))
			.filter((part) => part !== undefined);
		const ours = written.map((part) => String(part.name)).sort();
		if (ours.join() !== server.parts.join()) report(`parts ${ours} and not ${server.parts}`);
		for (const part of ours) compareFolder(`t/${part}`, `${server.path}/${part}`);

		if (losesParts) continue;
		await run(`DROP STREAM IF EXISTS ${attachedTable}`, `CREATE STREAM ${attachedTable} ${columns} ENGINE = ${engine} ${rest}`);
		await run(`SYSTEM STOP MERGES ${attachedTable}`);
		const { path } = await serverTable(attachedTable, context);
		for (const part of ours) {
			copyFolder(files, `t/${part}`, server.files, `${path}/detached/${part}`);
			await run(`ALTER STREAM ${attachedTable} ATTACH PART '${part}'`);
		}
		const rowsOf = (from: string): Promise<string> => run(`SELECT * FROM ${from} ORDER BY _partition_id, _part_offset`);
		if ((await rowsOf(attachedTable)) !== (await rowsOf(table))) report("the server reads other rows from the attached parts");
		const checkOf = async (of: string): Promise<string> => {
			const answer = await run(`CHECK TABLE ${of} SETTINGS check_query_single_value_result = 0`);
			return answer.replace(/^\S+/gm, "");
		};
		// The server complains about some of its own parts too.
		const [mine, theirs] = [await checkOf(attachedTable), await checkOf(table)];
		if (mine !== theirs) report(`check of the attached parts:\n  ${mine}\n  ${theirs}`);
		compared += 2;

		function compareFolder(mine: string, theirs: string): void {
			const ourFiles = files.list(mine);
			const serverFiles = server.files.list(theirs);
			for (const file of new Set([...ourFiles, ...serverFiles])) {
				if (file === "uuid.txt") continue;
				if (!ourFiles.includes(file) || !serverFiles.includes(file)) {
					report(`${mine}/${file} is ${ourFiles.includes(file) ? "too much" : "missing"}`);
					continue;
				}
				if (files.isFolder(`${mine}/${file}`)) {
					compareFolder(`${mine}/${file}`, `${theirs}/${file}`);
					continue;
				}
				compared++;
				const a = files.read(`${mine}/${file}`);
				const b = server.files.read(`${theirs}/${file}`);
				if (Buffer.compare(a, b) === 0) continue;
				if (
					sameInside(
						file,
						(name) => files.read(`${mine}/${name}`),
						(name) => server.files.read(`${theirs}/${name}`),
					)
				) {
					otherwise++;
					continue;
				}
				const at = a.findIndex((byte, i) => byte !== b[i]);
				const text = file.endsWith(".txt") || file.endsWith(".json");
				const show = (bytes: Uint8Array): string =>
					text
						? Buffer.from(bytes).toString("latin1").slice(0, 400)
						: Buffer.from(bytes.subarray(Math.max(0, at - 8), at + 24)).toString("hex");
				report(`${mine}/${file} differs at ${at} (${a.length} and ${b.length} bytes)\n  ${show(a)}\n  ${show(b)}`);
			}
		}
	} catch (error) {
		report(error instanceof Error ? (error.stack ?? error.message) : String(error));
	}
}
await run(...[table, rowsTable, attachedTable].map((name) => `DROP STREAM IF EXISTS ${name}`));
console.log(`${compared} comparisons, ${failed} differences, ${otherwise} files only compressed otherwise`);
process.exitCode = failed > 0 ? 1 : 0;
