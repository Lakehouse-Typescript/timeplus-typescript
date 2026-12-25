import type { Expression, FunctionCall, KeyValuePair, Statement } from "./ast.ts";
import { type AnyNode, cloneNode, walk } from "./children.ts";

/** Finds passwords and keys in statements, so that logs do not get them. */

const hidden: Expression = { kind: "literal", value: { type: "string", value: "[HIDDEN]" } };

const isText = (node: Expression | undefined): boolean => node?.kind === "literal" && node.value.type === "string";

/** Positions of the first secret argument and of the first one behind the secrets. */
type Range = readonly [start: number, end: number];

/** `remote('addresses', db.table, 'user', 'password')`, or with the database and the table as two arguments. */
function secretsOfRemote(args: readonly Expression[]): Range | undefined {
	const [, place] = args;
	if (args.length < 3 || !place) return undefined;
	let next = 2;
	if (place.kind !== "function") {
		const name = place.kind === "literal" && place.value.type === "string" ? place.value.value : undefined;
		const parts = place.kind === "identifier" ? place.parts.length : name?.split(".").length;
		if (parts === undefined) {
			// The password may be in one of two places.
			const [user, password] = [isText(args[3]), isText(args[4])];
			return user || password ? [user ? 3 : 4, password ? 5 : 4] : undefined;
		}
		if (parts === 1) next++;
	}
	const password = next + 1;
	return isText(args[password]) ? [password, password + 1] : undefined;
}

const secretsOfCalls: Readonly<Record<string, (args: readonly Expression[]) => Range | undefined>> = {
	mysql: () => [4, 5],
	postgresql: () => [4, 5],
	remote: secretsOfRemote,
	remote_secure: secretsOfRemote,
	encrypt: ({ length }) => [1, length],
	decrypt: ({ length }) => [1, length],
	try_decrypt: ({ length }) => [1, length],
	aes_encrypt_mysql: ({ length }) => [1, length],
	aes_decrypt_mysql: ({ length }) => [1, length],
	MySQL: () => [4, 5],
	PostgreSQL: () => [4, 5],
};

function hideArguments(call: FunctionCall): boolean {
	const [start, end] = (Object.hasOwn(secretsOfCalls, call.name) && secretsOfCalls[call.name]!(call.args)) || [0, 0];
	if (start >= end || start >= call.args.length) return false;
	call.args.splice(start, end - start, hidden);
	return true;
}

function hidePasswords(pairs: KeyValuePair[]): boolean {
	let found = false;
	for (const [i, { key, value }] of pairs.entries()) {
		if (key === "password") {
			pairs[i] = { ...pairs[i]!, value: hidden };
			found = true;
		} else if (Array.isArray(value)) found = hidePasswords(value) || found;
	}
	return found;
}

/** A copy of a statement with `[HIDDEN]` in the place of its secrets; undefined if it has none. */
export function withoutSecrets<T extends Statement>(statement: T): T | undefined {
	const copy: Statement = cloneNode(statement);
	let found = false;
	if (copy.kind === "create_user" && copy.auth && (copy.auth.password ?? copy.auth.hash) !== undefined) {
		copy.auth = { type: copy.auth.type };
		found = true;
	}
	if (copy.kind === "create" && copy.dictionary?.source) found = hidePasswords(copy.dictionary.source.pairs);
	walk(copy as AnyNode, (node) => {
		if (node.kind === "function" && hideArguments(node as FunctionCall)) found = true;
		return undefined;
	});
	return found ? (copy as T) : undefined;
}
