import { stringToBytes } from "../../common/bstr.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { quoteString } from "../../parser/index.ts";
import type { PlaceConfig } from "./config.ts";
import { Disk } from "./disk.ts";
import { algorithms, checkKeySize, EncryptedFiles, type EncryptionKeys, encryptionKeys } from "./encrypted-files.ts";
import { FolderFiles } from "./folder-files.ts";
import { checkDisk } from "./local.ts";
import { registerDiskType } from "./types.ts";

const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);

function fromHex(text: string): Uint8Array {
	if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) {
		throw wrong("Cannot read key_hex, check for valid characters [0-9a-fA-F] and length");
	}
	return Uint8Array.from({ length: text.length / 2 }, (_, i) => Number.parseInt(text.slice(2 * i, 2 * i + 2), 16));
}

const isSame = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Reads `key`, `key_hex` with their ids, and which of them new files are written with. */
function readKeys(config: PlaceConfig): EncryptionKeys {
	const byId = new Map<bigint, Uint8Array>();
	let others: Uint8Array[] = [];
	for (const { name, text, attributes } of config.node.children) {
		if (name !== "key" && name !== "key_hex") continue;
		const key = name === "key" ? stringToBytes(text) : fromHex(text.trim());
		const idText = attributes.get("id");
		if (idText === undefined) {
			others.push(key);
			continue;
		}
		const id = BigInt(idText);
		if (byId.has(id)) throw wrong(`Multiple keys specified for same ID ${id}`);
		byId.set(id, key);
	}
	if (byId.size === 0 && others.length === 0) throw wrong("No encryption keys found");
	if (byId.size === 0 && others.length === 1) {
		byId.set(0n, others[0]!);
		others = [];
	}
	const current = readCurrentKey(config, byId, others);
	const algorithm = config.has("algorithm") ? algorithms.indexOf(config.string("algorithm").toLowerCase()) : 0;
	if (algorithm < 0) {
		const known = algorithms.join(", ");
		throw wrong(`Encryption algorithm '${config.string("algorithm")}' is not supported, specify one of the following: ${known}`);
	}
	checkKeySize(current, algorithm);
	return encryptionKeys(byId, others, current, algorithm);
}

function readCurrentKey(config: PlaceConfig, byId: ReadonlyMap<bigint, Uint8Array>, others: readonly Uint8Array[]): Uint8Array {
	const given = ["current_key", "current_key_hex", "current_key_id"].filter((name) => config.has(name));
	if (given.length > 1) throw wrong("The current key is specified multiple times");
	const [name] = given;
	if (name === undefined) {
		const only = byId.get(0n);
		if (byId.size === 1 && others.length === 0 && only) return only;
		throw wrong("The current key is not specified");
	}
	if (name === "current_key_id") {
		const id = config.size(name);
		const key = byId.get(BigInt(id));
		if (!key) throw wrong(`Not found a key with the current ID ${id}`);
		return key;
	}
	const key = name === "current_key" ? stringToBytes(config.string(name)) : fromHex(config.string(name));
	if (![...byId.values(), ...others].some((other) => isSame(other, key))) throw wrong("The current key is not found in keys");
	return key;
}

/** Another disk with everything encrypted that is written to it. */
registerDiskType("encrypted", (name, config, { disks }) => {
	let keys: EncryptionKeys;
	let inner: Disk | undefined;
	let path: string;
	try {
		keys = readKeys(config);
		const innerName = config.string("disk");
		if (innerName === "") throw wrong("Name of the wrapped disk must not be empty. Encrypted disk is a wrapper over another disk");
		inner = disks.get(innerName);
		if (!inner) throw wrong(`The wrapped disk must have been announced earlier. No disk with name ${innerName}`);
		path = config.string("path");
		if (path !== "" && !path.endsWith("/")) throw wrong(`Disk path must ends with '/', but '${quoteString(path)}' doesn't.`);
	} catch (error) {
		const { codeName, message } = toDbError(error);
		throw new DbError(codeName, `${message}: Disk ${name}`);
	}
	const folder = path.slice(0, -1);
	const files = new EncryptedFiles(folder === "" ? inner.files : new FolderFiles(inner.files, folder), keys);
	const disk = new Disk({ name, files, path: `${inner.path}${path}`, kind: { ...inner.kind, encrypted: true }, inner });
	if (config.bool("skip_access_check") || disk.kind.readOnly) return disk;
	const checked = checkDisk(disk);
	return checked ? checked.then(() => disk) : disk;
});
