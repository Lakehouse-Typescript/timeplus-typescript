import type { ByteString } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import type { Settings } from "../../../common/settings.ts";
import type { S3Client } from "../../../connectors/s3/client.ts";
import type { S3Location } from "../../../connectors/s3/location.ts";
import { asking, type S3Access, s3Client } from "../s3/requests.ts";

/** The files of a table, which are named by their whole addresses. */

export interface FilePlace {
	readonly client: S3Client;
	readonly location: S3Location;
	readonly key: ByteString;
}

export class TableFiles {
	readonly #access: S3Access;
	readonly #settings: Settings;
	readonly #isForView: boolean;
	readonly #clients = new Map<string, S3Client>();

	constructor(access: S3Access, settings: Settings, isForView = false) {
		this.#access = access;
		this.#settings = settings;
		this.#isForView = isForView;
	}

	/** Takes `s3://bucket/key` apart. Nothing is encoded in it. */
	place(address: ByteString): FilePlace {
		const [, bucket, key] = /^\w+:\/\/([^/]+)\/+(.+)$/s.exec(address) ?? [];
		if (!bucket || !key) throw new DbError("NOT_IMPLEMENTED", `Unexpected path format: ${address}`);
		const location = { ...this.#access.location, bucket, key };
		let client = this.#clients.get(bucket);
		if (!client) this.#clients.set(bucket, (client = s3Client({ ...this.#access, location }, this.#settings, undefined, this.#isForView)));
		return { client, location, key };
	}

	/** Reads a small file. */
	read(address: ByteString): Promise<Uint8Array> {
		const { client, location, key } = this.place(address);
		return asking(
			location,
			() => client.get(key),
			(reason) => `${reason}: while reading key: ${key}, from bucket: ${client.bucket}`,
		);
	}

	write(address: ByteString, bytes: Uint8Array): Promise<void> {
		const { client, location, key } = this.place(address);
		return asking(
			location,
			() => client.put(key, bytes),
			(reason) => `Message: ${reason}, bucket ${client.bucket}, key ${key}, object size ${bytes.length}`,
		);
	}
}
