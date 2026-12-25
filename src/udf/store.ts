import { type AggregateFunction, aggregateCombinators } from "../aggregates/index.ts";
import type { Value } from "../columns/index.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { FunctionContext, FunctionDefinition } from "../functions/function.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { UserFunctions } from "../interpreter/expression.ts";
import type { StoredObject } from "../interpreter/stored-objects.ts";
import type { FunctionCall } from "../parser/ast.ts";
import { parseStatement } from "../parser/index.ts";
import { completeFiles } from "../storage/complete-files.ts";
import type { Files } from "../storage/files.ts";
import type { DataType } from "../types/index.ts";
import { userAggregate } from "./aggregate.ts";
import { type CodeOptions, UserCode } from "./code.ts";
import type { FunctionConfig } from "./config.ts";
import { builtInKind, checkCode, checkName, checkNotBuiltIn, checkSql, definitionFrom } from "./create.ts";
import { describeFunction, isAggregate, type Modified, statementOf, type UserFunction } from "./definition.ts";
import { type FunctionPlaces, userScalar } from "./scalars.ts";

const folder = "user_functions";
const MOST_VERSIONS = 10;

interface Version extends Modified {
	/** Counts from 1. */
	readonly version: number;
	readonly definition: UserFunction;
}

interface Entry {
	/** Milliseconds since 1970. */
	readonly created: number;
	readonly createdBy: string;
	/** The oldest one first. */
	readonly versions: readonly Version[];
}

const languageNames: Readonly<Record<UserFunction["language"], string>> = {
	sql: "SQL",
	javascript: "Javascript",
	python: "Python",
	remote: "Remote",
	executable: "Executable",
};

export interface CreateOptions {
	/** Takes the place of a function with the same name. */
	readonly replace?: boolean;
	/** Nothing happens if there is a function with the name. */
	readonly unlessExists?: boolean;
}

/** The functions that users have made, each kept in a file of its own. */
export class UserFunctionStore implements UserFunctions {
	readonly #files: Files;
	readonly #entries = new Map<string, Entry>();
	readonly #lambdas = new WeakMap<UserFunction, FunctionCall>();
	readonly #scalars = new WeakMap<UserFunction, FunctionDefinition>();
	readonly #places: Omit<FunctionPlaces, "code">;
	readonly code: UserCode;

	constructor(files: Files, code: CodeOptions = {}, places: Omit<FunctionPlaces, "code"> = {}) {
		this.#files = files;
		this.code = new UserCode(code);
		this.#places = places;
		if (!files.exists(folder)) return;
		for (const file of completeFiles(files, folder)) {
			if (!file.endsWith(".json")) continue;
			this.#entries.set(file.slice(0, -".json".length), JSON.parse(bytesToString(files.read(`${folder}/${file}`))) as Entry);
		}
	}

	#path(name: string): string {
		return `${folder}/${name}.json`;
	}

	get(name: string): UserFunction | undefined {
		return this.#entries.get(name)?.versions.at(-1)?.definition;
	}

	/** Sorted by their names. */
	get all(): UserFunction[] {
		return [...this.#entries.keys()].sort().map((name) => this.get(name)!);
	}

	/** What `SHOW FUNCTIONS` and `SHOW CREATE FUNCTION` tell. */
	get storedObjects(): StoredObject[] {
		return this.all.map((definition) => {
			const { created, createdBy, versions } = this.#entries.get(definition.name)!;
			return {
				name: definition.name,
				type: isAggregate(definition) ? "Aggregate Function" : "Function",
				language: languageNames[definition.language],
				history: { created, createdBy, versions: versions.map((version) => ({ ...version, statement: statementOf(version.definition) })) },
			};
		});
	}

	/** A function as the server tells of it in JSON. */
	describe(name: string): object | undefined {
		const entry = this.#entries.get(name);
		const last = entry?.versions.at(-1);
		return entry && last && describeFunction(last.definition, entry, last);
	}

	/** Returns false if there was one already, and nothing was done. */
	async create(name: string, given: FunctionConfig, context: QueryContext, options: CreateOptions = {}): Promise<boolean> {
		checkName(name);
		const config = checkSql(await checkCode(given, context), context);
		checkNotBuiltIn(name);
		if (!options.replace && this.#entries.has(name)) {
			if (options.unlessExists) return false;
			throw new DbError("FUNCTION_ALREADY_EXISTS", `The function '${name}' already exists`);
		}
		this.#keep(definitionFrom(config, name, context), context.currentUser);
		return true;
	}

	#keep(definition: UserFunction, user: string): void {
		const { name } = definition;
		const modified = Date.now();
		const { created, createdBy, versions } = this.#entries.get(name) ?? { created: modified, createdBy: user, versions: [] };
		const next: Version = { version: (versions.at(-1)?.version ?? 0) + 1, modified, modifiedBy: user, definition };
		const entry: Entry = { created, createdBy, versions: [...versions, next].slice(-MOST_VERSIONS) };
		this.#files.makeFolder(folder);
		this.#files.write(this.#path(name), stringToBytes(JSON.stringify(entry)), { sync: true });
		this.#entries.set(name, entry);
	}

	/** Returns false if there is none. */
	remove(name: string, { ifExists = false }: { readonly ifExists?: boolean } = {}): boolean {
		if (builtInKind(name)) throw new DbError("CANNOT_DROP_FUNCTION", `Cannot drop system function '${name}'`);
		if (!this.#entries.delete(name)) {
			if (ifExists) return false;
			throw new DbError("UNKNOWN_FUNCTION", `User-defined function '${name}' doesn't exist`);
		}
		this.#files.remove(this.#path(name));
		return true;
	}

	sql(name: string): FunctionCall | undefined {
		const definition = this.get(name);
		if (definition?.language !== "sql") return undefined;
		let lambda = this.#lambdas.get(definition);
		if (!lambda) {
			const statement = parseStatement(definition.query, { maxDepth: 0 });
			lambda = (statement as { body?: FunctionCall }).body!;
			this.#lambdas.set(definition, lambda);
		}
		return lambda;
	}

	isAggregate(name: string): boolean {
		const definition = this.get(name);
		if (definition) return isAggregate(definition);
		if (this.#entries.size === 0) return false;
		const suffix = aggregateCombinators().find((combinator) => name.endsWith(combinator.name))?.name;
		return suffix !== undefined && this.isAggregate(name.slice(0, -suffix.length));
	}

	findAggregate(
		name: string,
		argumentTypes: readonly DataType[],
		parameters: readonly Value[],
		isChangelog: boolean,
		context: FunctionContext,
	): AggregateFunction | undefined {
		const definition = this.get(name);
		if (!definition || !("isAggregate" in definition) || !definition.isAggregate) return undefined;
		return userAggregate(definition, { argumentTypes, parameters, isChangelog }, this.code, context);
	}

	find(name: string): FunctionDefinition | undefined {
		const definition = this.get(name);
		if (!definition || definition.language === "sql" || isAggregate(definition)) return undefined;
		let found = this.#scalars.get(definition);
		if (!found) {
			found = userScalar(definition, { ...this.#places, code: this.code });
			this.#scalars.set(definition, found);
		}
		return found;
	}
}
