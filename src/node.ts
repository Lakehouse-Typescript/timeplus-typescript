import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NativeRemotes } from "./client/remotes.ts";
import { encodeUtf8 } from "./common/bstr.ts";
import { DbError } from "./common/errors.ts";
import { NodeHost, nodeFetch } from "./connectors/node-host.ts";
import { usePlatform } from "./library/platform.ts";
import { DiskFiles } from "./storage/disk-files.ts";
import { NodeScripts } from "./storage/node-scripts.ts";
import { MergeThreads } from "./storage/threads/merge-threads.ts";

/** The library in Node.js: it can use the disk, the network and other programs. */

usePlatform({
	options(path) {
		if (path === "") throw new DbError("BAD_ARGUMENTS", "The path is empty. Name a folder, or leave it out to keep everything in memory");
		const folder = path === undefined ? undefined : resolve(path);
		return {
			...(folder !== undefined && { files: DiskFiles.alone(folder), scripts: new NodeScripts(join(folder, "user_scripts")) }),
			temporary: { files: new DiskFiles(folder === undefined ? tmpdir() : join(folder, "tmp")) },
			stateFiles: new DiskFiles(folder === undefined ? tmpdir() : join(folder, "query_states_spilled")),
			...(folder !== undefined && { disks: { open: (path: string) => new DiskFiles(path), customFolder: join(folder, "disks") } }),
			userFiles: { files: new DiskFiles("/"), root: "", folder: encodeUtf8(process.cwd()), anywhere: true },
			web: { fetch: nodeFetch, streamsBodies: true },
			host: new NodeHost(),
			remotes: new NativeRemotes(),
			merges: new MergeThreads(),
		};
	},
});

export * from "./index.ts";
