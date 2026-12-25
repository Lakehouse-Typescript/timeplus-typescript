import { type FileHandle, mkdir, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUuid } from "../../common/uuid.ts";
import type { ServerCore } from "../core.ts";

/** So many bytes are read at once. */
const PIECE = 1 << 20;

/** The folder for temporary files. */
export function temporaryFolder(core: ServerCore): string {
	return resolve(core.option("tmp_path") || join(core.option("path") ?? "", "tmp"));
}

/** Bytes that are too many for the memory. The file has no name any more while it is used, so it is gone with the server, however that ends. */
export class TemporaryFile {
	readonly #file: FileHandle;

	private constructor(file: FileHandle) {
		this.#file = file;
	}

	static async open(folder: string): Promise<TemporaryFile> {
		await mkdir(folder, { recursive: true });
		const path = join(folder, `tmp${randomUuid()}`);
		const file = await open(path, "wx+");
		await unlink(path);
		return new TemporaryFile(file);
	}

	async append(bytes: Uint8Array): Promise<void> {
		await this.#file.appendFile(bytes);
	}

	/** All bytes from the start on. */
	async *read(): AsyncGenerator<Uint8Array, void> {
		for (let at = 0; ; ) {
			const { buffer, bytesRead } = await this.#file.read(new Uint8Array(PIECE), 0, PIECE, at);
			if (bytesRead === 0) return;
			at += bytesRead;
			yield buffer.subarray(0, bytesRead);
		}
	}

	async close(): Promise<void> {
		await this.#file.close();
	}
}
