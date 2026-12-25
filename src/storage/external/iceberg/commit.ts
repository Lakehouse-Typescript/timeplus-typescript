import type { ByteString } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import type { Settings } from "../../../common/settings.ts";
import { randomUuid } from "../../../common/uuid.ts";
import { sleep } from "../../../connectors/timing.ts";
import type { RestCatalog, TablePath } from "./catalog.ts";
import type { TableFiles } from "./files.ts";
import { type DataFile, readManifestList, writeManifest, writeManifestList } from "./manifests.ts";
import { type TableMetadata, totalNames, type Totals } from "./metadata.ts";

/** Makes files with rows a part of a table. */

const newSnapshotId = (): bigint => crypto.getRandomValues(new BigUint64Array(1))[0]! & 0x7fff_ffff_ffff_ffffn;

/** Counts of all snapshots before and of a new file. */
function addTotals(before: Totals, { rows, size }: DataFile): Record<string, string> {
	const added: Totals = { "data-files": 1, records: rows, "files-size": size };
	const totals = totalNames.map((name) => [`total-${name}`, String((before[name] ?? 0) + (added[name] ?? 0))] as const);
	return {
		operation: "append",
		"added-files-size": String(size),
		"added-data-files": "1",
		"added-records": String(rows),
		...Object.fromEntries(totals),
	};
}

export interface CommitOptions {
	readonly catalog: RestCatalog;
	readonly path: TablePath;
	readonly files: TableFiles;
	readonly settings: Settings;
	readonly log: (message: string) => void;
}

export class Commits {
	readonly #options: CommitOptions;
	/** What the table was like when it was last looked at. */
	#table: TableMetadata;

	constructor(options: CommitOptions, table: TableMetadata) {
		this.#options = options;
		this.#table = table;
	}

	/** Adds a file as a new snapshot. If somebody else has changed the table, it is tried again on top of that. */
	async add(file: DataFile): Promise<void> {
		const { catalog, path, files, settings, log } = this.#options;
		const [retries, least, most, patience] = ["num_retries", "min_wait_ms", "max_wait_ms", "total_timeout_ms"].map((name) =>
			settings.number(`iceberg_commit_retry_${name}`),
		) as [number, number, number, number];
		const id = newSnapshotId();
		const commit = randomUuid();
		const address = `${this.#table.location}/metadata/${commit}-m0.avro`;
		const manifest = writeManifest(file, this.#table);
		await files.write(address, manifest);
		const start = performance.now();
		for (let [attempt, wait] = [0, least]; ; attempt++) {
			const list = `${this.#table.location}/metadata/snap-${id}-${attempt}-${commit}.avro`;
			const change = await this.#writeList(id, list, { address, size: manifest.length, file });
			try {
				this.#table = await catalog.commit(path, change);
				return;
			} catch (error) {
				if (!(error instanceof DbError) || error.codeName !== "ICEBERG_CONFLICT_ERROR") throw error;
				const elapsed = Math.floor(performance.now() - start);
				const failed = (how: string): DbError =>
					new DbError("ICEBERG_CONFLICT_ERROR", `Iceberg commit ${how}: DB::Exception: ${error.message}`);
				if (attempt >= retries) throw failed(`failed after ${attempt} retries`);
				if (elapsed >= patience) throw failed(`timed out after ${elapsed}ms (${attempt} attempts)`);
				log(`Iceberg commit conflict (409), attempt=${attempt}, retrying in ${wait}ms`);
				await sleep(wait);
				wait = Math.min(wait * 2, most);
				this.#table = await catalog.getTable(path);
			}
		}
	}

	/** Writes the list of all manifests with the new one, and gives the change that makes it count. */
	async #writeList(id: bigint, list: ByteString, { address, size, file }: { address: ByteString; size: number; file: DataFile }) {
		const { files } = this.#options;
		const { snapshot, sequenceNumber: last, uuid, schemaId } = this.#table;
		const sequenceNumber = last + 1;
		const manifest = {
			manifest_path: address,
			manifest_length: size,
			sequence_number: sequenceNumber,
			min_sequence_number: sequenceNumber,
			added_snapshot_id: id,
			added_files_count: 1,
			added_rows_count: file.rows,
			partitions: [],
		};
		const old = snapshot ? readManifestList(await files.read(snapshot.manifestList)) : [];
		await files.write(list, writeManifestList([manifest, ...old], { id, sequenceNumber }, this.#table));
		return {
			requirements: [
				// Without a snapshot there must still be none, or the rows of another first writer would be lost.
				{ type: "assert-ref-snapshot-id", ref: "main", "snapshot-id": snapshot?.id ?? null },
				{ type: "assert-table-uuid", uuid },
			],
			updates: [
				{
					action: "add-snapshot",
					snapshot: {
						"snapshot-id": id,
						...(snapshot && { "parent-snapshot-id": snapshot.id }),
						"sequence-number": sequenceNumber,
						"timestamp-ms": Date.now(),
						"manifest-list": list,
						summary: addTotals(snapshot?.totals ?? {}, file),
						"schema-id": schemaId,
					},
				},
				{ action: "set-snapshot-ref", "ref-name": "main", type: "branch", "snapshot-id": id },
			],
		};
	}
}
