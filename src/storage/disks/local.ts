import { DbError, toDbError } from "../../common/errors.ts";
import { randomUuid } from "../../common/uuid.ts";
import { untilReady } from "../../functions/not-ready.ts";
import { fullPath } from "../full-path.ts";
import type { PlaceConfig } from "./config.ts";
import { Disk } from "./disk.ts";
import { type DiskPlace, registerDiskType } from "./types.ts";

/** Checks with a small file that a disk can be written and read. Waits only for disks that are far away. */
export function checkDisk({ name, files }: Pick<Disk, "name" | "files">): void | Promise<void> {
	const path = `timeplus_access_check_${randomUuid()}`;
	const text = new TextEncoder().encode("test");
	const compare = (found: Uint8Array): void => {
		if (found.length === text.length && found.every((byte, i) => byte === text[i])) return;
		throw new DbError("CANNOT_READ_ALL_DATA", `Content of ${name}::${path} does not matches after read`);
	};
	const settle = files.settle?.bind(files);
	if (!settle) {
		files.write(path, text);
		const found = files.read(path);
		files.remove(path);
		compare(found);
		return undefined;
	}
	const check = async (): Promise<void> => {
		files.write(path, text);
		await settle(path);
		compare(await untilReady(async () => files.read(path)));
		files.remove(path);
		await settle("");
	};
	return check().catch((error) => {
		const { codeName, message } = toDbError(error);
		throw new DbError(codeName, `${message}: While checking access for disk ${name}`, { cause: error });
	});
}

const wrong = (message: string): DbError => new DbError("UNKNOWN_ELEMENT_IN_CONFIG", message);
const excessive = (message: string): DbError => new DbError("EXCESSIVE_ELEMENT_IN_CONFIG", message);

/** Bytes of a disk that are left free, or the share of it. */
function readKeepFree(config: PlaceConfig): { bytes: number; ratio: number } {
	const hasRatio = config.has("keep_free_space_ratio");
	if (hasRatio && config.has("keep_free_space_bytes")) {
		throw excessive("Only one of 'keep_free_space_bytes' and 'keep_free_space_ratio' can be specified");
	}
	const bytes = config.size("keep_free_space_bytes");
	const ratio = config.number("keep_free_space_ratio");
	if (ratio < 0 || ratio > 1) throw excessive("'keep_free_space_ratio' have to be between 0 and 1");
	return { bytes, ratio };
}

/** The disk `default`, which is the data folder. */
export function defaultDisk(files: DiskPlace["files"], config?: PlaceConfig): Disk {
	if (config?.string("path")) {
		throw wrong('"default" disk path should be provided in <path> not it <storage_configuration>');
	}
	const { bytes, ratio } = config ? readKeepFree(config) : { bytes: 0, ratio: 0 };
	const type = files.root === undefined ? "Memory" : "Local";
	const keepFree = ratio > 0 ? Math.floor(files.capacity() * ratio) : bytes;
	return new Disk({ name: "default", files, path: fullPath(files, ""), kind: { type }, keepFree });
}

/** The folder of a disk on this machine. */
export function readLocalPath(name: string, config: PlaceConfig, { files }: Pick<DiskPlace, "files">): string {
	const path = config.string("path");
	if (path === "") throw wrong(`Disk path can not be empty. Disk ${name}`);
	if (!path.endsWith("/")) throw wrong(`Disk path must end with /. Disk ${name}`);
	if (path === fullPath(files, "")) throw wrong(`Disk path ('${path}') cannot be equal to <path>. Use <default> disk instead.`);
	return path;
}

registerDiskType("local", (name, config, place) => {
	const { disks, open } = place;
	const path = readLocalPath(name, config, place);
	const { bytes, ratio } = readKeepFree(config);
	for (const other of disks.values()) {
		if (other.path !== path) continue;
		throw new DbError("BAD_ARGUMENTS", `Disk ${name} and disk ${other.name} cannot have the same path (${path})`);
	}
	const skipsCheck = config.bool("skip_access_check");
	const files = open(path);
	const keepFree = ratio > 0 ? Math.floor(files.capacity() * ratio) : bytes;
	const disk = new Disk({ name, files, path, kind: { type: "Local" }, keepFree });
	if (!skipsCheck) void checkDisk(disk);
	return disk;
});
