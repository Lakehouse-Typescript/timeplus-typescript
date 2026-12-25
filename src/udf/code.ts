import type { Column } from "../columns/index.ts";
import { decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import type { ErrorCodeName } from "../common/error-codes.ts";
import { DbError } from "../common/errors.ts";
import type { FunctionContext } from "../functions/function.ts";
import type { DataType } from "../types/index.ts";
import type { Answer, CodeHost, CodeHostFactory, CodeHostOptions, CodeProgram } from "./code-host.ts";
import type { CodeFunction } from "./definition.ts";
import { fromJavaScript, shapeOf, toJavaScript } from "./javascript/convert.ts";
import { inlineHost } from "./javascript/inline.ts";
import { workerHosts } from "./javascript/worker.ts";
import type { CodeRequest, CodeResponse, Wire } from "./wire.ts";

type Language = CodeFunction["language"];

export interface CodeOptions {
	/** Whether functions of a language can be made. Both can by default. */
	readonly enabled?: Partial<Readonly<Record<Language, boolean>>>;
	/** Writes down what a function says. */
	readonly log?: (source: string, message: string) => void;
	/** What answers questions of the code. `tellsMissing` if it wants to know which keys a dictionary does not have. */
	readonly answers?: (tellsMissing: boolean) => CodeHostOptions["answer"];
}

/** A function in a query. */
export interface CodeRunner {
	send(request: CodeRequest): Answer;
	/** Throws the error of the code. */
	read(answer: Answer, canRepeat?: boolean): CodeResponse;
	/** Takes a column that is neither constant nor of low cardinality. */
	toWire(column: Column, type: DataType): Wire;
	/** Results as a column. */
	toColumn(wire: Wire): Column;
}

/** A function whose code is to be looked at. */
export type CodeToCheck = Pick<CodeFunction, "name" | "language" | "source" | "isAggregate"> & {
	readonly init?: { readonly name: string };
};

const languageNames: Readonly<Record<Language, string>> = { javascript: "JavaScript", python: "Python" };

const DEFAULT_MEMORY = 204_857_600;

/** Closes hosts of queries that nobody has ended in due form. */
const forgotten = new FinalizationRegistry<CodeHost>((host) => host.close());

/** Runs the code of user-defined functions, each query apart from all others. */
export class UserCode {
	readonly #options: CodeOptions;
	readonly #factories = new Map<Language, CodeHostFactory>();

	constructor(options: CodeOptions = {}) {
		this.#options = options;
	}

	checkEnabled(language: Language): void {
		if (this.#options.enabled?.[language] ?? true) return;
		const message = `${languageNames[language]} UDF creation is disabled by server config \`enable_${language}_udf\``;
		throw new DbError("FUNCTION_NOT_ALLOWED", message);
	}

	/** Whether functions of a language can run here. */
	isAvailable(language: Language): boolean {
		try {
			return this.#factory(language) !== undefined;
		} catch {
			return false;
		}
	}

	#factory(language: Language): CodeHostFactory {
		let factory = this.#factories.get(language);
		if (!factory) {
			if (language === "python") {
				throw new DbError("RESOURCE_NOT_INITED", "Embedded Python interpreter is not initialized or the initialization failed.");
			}
			factory = workerHosts() ?? inlineHost;
			this.#factories.set(language, factory);
		}
		return factory;
	}

	/** Throws if the code is no function of the kind. Tells whether an aggregate function says itself when it has results. */
	async check({ language, ...code }: CodeToCheck): Promise<boolean> {
		const host = this.#factory(language)({ maxMemory: DEFAULT_MEMORY });
		try {
			const answer = host.open().send({ do: "check", ...code, source: decodeUtf8(code.source) });
			await answer.arrival;
			return this.#read(answer, language, code.name).ownEmit ?? false;
		} finally {
			host.close();
		}
	}

	/** A place for one function in a query. All of them end with the query. */
	#open(language: Language, { settings, storage, onEnd }: FunctionContext): CodeProgram {
		const key = `code in ${language}`;
		let host = storage.get(key) as CodeHost | undefined;
		if (!host) {
			const made = this.#factory(language)({
				maxMemory: settings.number("javascript_max_memory_bytes"),
				answer: this.#options.answers?.(settings.bool("javascript_udf_getvalue_null_on_missing_key")),
			});
			host = made;
			storage.set(key, host);
			if (onEnd) onEnd((reason) => made.close(reason));
			else forgotten.register(storage, host);
		}
		return host.open();
	}

	/** Loads a function for a query. Its first answer tells if that has failed. */
	run({ name, language, source, isAggregate }: CodeFunction, resultType: DataType, context: FunctionContext): CodeRunner {
		const program = this.#open(language, context);
		program.send({ do: "load", name, source: decodeUtf8(source), isAggregate, result: shapeOf(resultType) });
		return {
			send: (request) => program.send(request),
			read: (answer, canRepeat) => this.#read(answer, language, name, canRepeat),
			toWire: (column, type) => toJavaScript(column, type, context),
			toColumn: (wire) => fromJavaScript(wire, resultType),
		};
	}

	/** Passes on what the code has written, and throws its error. */
	#read(answer: Answer, language: Language, name: string, canRepeat = false): CodeResponse {
		const response = answer.get(canRepeat);
		const { error, log = [] } = response;
		for (const line of log) this.#options.log?.(`${languageNames[language]}UDF(${name})`, encodeUtf8(line));
		if (error) throw new DbError(error.code as ErrorCodeName, encodeUtf8(error.message));
		return response;
	}
}
