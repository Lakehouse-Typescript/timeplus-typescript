import { DbError } from "../common/errors.ts";
import type { ServerFacts } from "../functions/misc/server.ts";
import type { Files } from "./files.ts";
import { expandChoices, globToRegExp } from "./globs.ts";

/** Where the engine `File` and the function `file` find the files of the users. */
export interface UserFiles {
	readonly files: Files;
	/** Absolute path of the folder that the paths of {@link files} start from, without a slash at the end; empty for the root itself. */
	readonly root: string;
	/** Absolute path of the folder in which names without a slash at the start are looked for. */
	readonly folder: string;
	/** Files outside of the folder may be used too. */
	readonly anywhere?: boolean;
}

/** Reading it gives nothing, and what is written to it is lost. */
export const NOWHERE = "/dev/null";

/** Resolves `.` and `..` and slashes that stand twice. */
export function normalPath(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "..") parts.pop();
		else if (part !== "" && part !== ".") parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/** The way from one folder to a path; both are absolute. */
export function relativeTo(folder: string, path: string): string {
	const [from, to] = [folder, path].map((one) => one.split("/").filter((part) => part !== "")) as [string[], string[]];
	let same = 0;
	while (same < from.length && from[same] === to[same]) same++;
	return [...from.slice(same).map(() => ".."), ...to.slice(same)].join("/");
}

/** The files of the user folder that is part of the engine's own data, if nothing else is set up. */
export function defaultUserFiles(files: Files): UserFiles {
	const root = files.root === undefined ? "" : normalPath(files.root);
	return { files, root, folder: `${root}/user_files` };
}

/** What the function `file` that gives a text has to know. It reads from the disk itself, unless the files are elsewhere. */
export function userFileFacts(place: UserFiles): Pick<ServerFacts, "userFilesPath" | "readUserFile"> {
	const { files, folder } = place;
	const readUserFile = (path: string): Uint8Array | undefined => {
		const own = relativePath(place, path);
		return files.exists(own) && !files.isFolder(own) ? files.read(own) : undefined;
	};
	return { userFilesPath: folder, ...(files.root === undefined && { readUserFile }) };
}

/** The path that {@link UserFiles.files} knows a file by. */
export function relativePath({ root }: UserFiles, path: string): string {
	return path.slice(root.length + 1);
}

const isBelow = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** Tells whether there is a folder at an absolute path, as far as it can be seen. */
export function isUserFolder(place: UserFiles, path: string): boolean {
	return path !== NOWHERE && isBelow(path, place.root) && place.files.isFolder(relativePath(place, path));
}

/** Throws if a file must not be used. */
export function checkPlace(place: UserFiles, path: string, canBeFolder: boolean): void {
	const { root, folder, anywhere } = place;
	if (path !== NOWHERE && !isBelow(path, anywhere ? root : folder)) {
		throw new DbError("DATABASE_ACCESS_DENIED", `File \`${path}\` is not inside \`${anywhere ? root : folder}\``);
	}
	if (canBeFolder && isUserFolder(place, path)) {
		throw new DbError("INCORRECT_FILE_NAME", `File ${path} must not be a directory`);
	}
}

/** Adds the files below `folder` whose names match the pattern, which starts with a slash if there is something before it. */
function find(place: UserFiles, folder: string, pattern: string, recursive: boolean, found: string[]): void {
	const { files } = place;
	const glob = pattern.search(/[*?{]/);
	if (glob < 0) {
		const path = normalPath(folder + pattern);
		if (isBelow(path, place.root) && files.exists(relativePath(place, path))) found.push(path);
		return;
	}
	const slash = pattern.lastIndexOf("/", glob);
	const parent = normalPath(folder + pattern.slice(0, slash));
	const next = pattern.indexOf("/", slash + 1);
	const name = next < 0 ? pattern.slice(slash) : pattern.slice(slash, next);
	const expression = globToRegExp(name);
	const goesDeeper = recursive || name === "/**";
	// Folders above the root cannot be seen.
	if (!isBelow(parent, place.root) || !files.exists(relativePath(place, parent))) return;
	for (const entry of files.list(relativePath(place, parent))) {
		const path = parent === "/" ? `/${entry}` : `${parent}/${entry}`;
		if (files.isFolder(relativePath(place, path))) {
			if (goesDeeper) find(place, path, next < 0 ? name : pattern.slice(next), true, found);
			else if (next >= 0 && expression.test(`/${entry}`)) find(place, path, pattern.slice(next), false, found);
		} else if (next < 0 && (name === "/*" || expression.test(`/${entry}`))) found.push(path);
	}
}

/** Absolute paths of the files that a name with patterns means. A name without any gives itself, whether there is such a file or not. */
export function findUserFiles(place: UserFiles, name: string): string[] {
	const { folder } = place;
	const path = normalPath(name.startsWith("/") ? name : `${folder}/${name}`);
	let paths = [path];
	let canBeFolder = true;
	if (!path.includes(PARTITION_PLACE)) {
		const isFolder = isUserFolder(place, path);
		if (isFolder || /[*?{]/.test(path)) {
			canBeFolder = false;
			paths = [];
			for (const choice of expandChoices(isFolder ? `${path}/*` : path)) find(place, "", choice, false, paths);
			// What is outside has to be found too, only to be told that it is not allowed.
			const start = path.slice(0, path.search(/[*?{]/));
			if (!isFolder && paths.length === 0 && !start.startsWith(folder)) checkPlace(place, path, false);
		}
	}
	for (const one of paths) checkPlace(place, one, canBeFolder);
	return paths;
}

/** Stands in a name for the value of `PARTITION BY`. */
export const PARTITION_PLACE = "{_partition_id}";
