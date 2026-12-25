import type { Files } from "./files.ts";

/** The place of a file or a folder as the file system has it. */
export const fullPath = ({ root = "" }: Pick<Files, "root">, path: string): string => `${root.replace(/\/$/, "")}/${path}`;
