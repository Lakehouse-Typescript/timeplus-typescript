import type { Files } from "./files.ts";

/** Names of the files in a folder. They get them when they are complete; what a program left that ended before that is removed. */
export function completeFiles(files: Files, folder: string): string[] {
	return files.list(folder).filter((file) => {
		const isComplete = !file.endsWith(".tmp");
		if (!isComplete) files.remove(`${folder}/${file}`);
		return isComplete;
	});
}
