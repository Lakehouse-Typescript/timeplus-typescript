/** Names of databases, streams and columns as names of files: all but letters, digits and `_` becomes `%XX`. Takes byte strings. */
export function escapeFileName(name: string): string {
	return name.replace(/[^0-9A-Za-z_]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

export function unescapeFileName(name: string): string {
	return name.replace(/%([0-9A-Fa-f]{2})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
}
