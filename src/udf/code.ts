import type { Column, ColumnString } from "../columns/index.ts";
import { decodeUtf8, encodeUtf8, stringToBytes } from "../common/bstr.ts";
import type { ErrorCodeName } from "../common/error-codes.ts";
import { DbError } from "../common/errors.ts";
import type { FunctionContext } from "../functions/function.ts";
import { type DataType, types } from "../types/index.ts";
import type { Answer, AnyRequest, AnyResponse, AnyWire, CodeHost, CodeHostFactory, CodeHostOptions, CodeProgram } from "./code-host.ts";
import type { CodeFunction } from "./definition.ts";
import { fromJavaScript, shapeOf, toJavaScript } from "./javascript/convert.ts";
import { inlineHost } from "./javascript/inline.ts";
import { workerHosts } from "./javascript/worker.ts";
import { fromPython, pythonShapeOf, toPython } from "./python/convert.ts";
import { type PythonHosts, pythonHosts } from "./python/host.ts";
import { PythonPackages } from "./python/packages.ts";
import { type TableCode, TableProgram, type TableUse } from "./python/table-program.ts";
import type { PythonWire } from "./python/wire.ts";
import type { Hook, Wire } from "./wire.ts";

type Language = CodeFunction["language"];

export interface CodeOptions {
	/** Whether functions of a language can be made. Both can by default. */
	readonly enabled?: Partial<Readonly<Record<Language, boolean>>>;
	/** The interpreter of Python. There may be none. */
	readonly python?: () => string | undefined;
	/** Where packages for Python are kept; by default where Python has those of the user. */
	readonly pythonFolder?: string;
	/** Finds an entry of a named collection; undefined if there is no such collection. */
	readonly collection?: (name: string) => { get(key: string): string | undefined } | undefined;
	/** Writes down what a function says. */
	readonly log?: (source: string, message: string) => void;
	/** What answers questions of the code. `tellsMissing` if it wants to know which keys a dictionary does not have. */
	readonly answers?: (tellsMissing: boolean) => CodeHostOptions["answer"];
}

/** A function in a query. */
export interface CodeRunner extends Pick<CodeProgram, "place"> {
	send(request: AnyRequest): Answer;
	/** Throws the error of the code. */
	read(answer: Answer, canRepeat?: boolean): AnyResponse;
	/** Takes a column that is neither constant nor of low cardinality. */
	toWire(column: Column, type: DataType): AnyWire;
	/** Results as a column. */
	toColumn(wire: AnyWire): Column;
	/** The texts of states. */
	toTexts(wire: AnyWire): ColumnString;
}

/** A function whose code is to be looked at. */
export type CodeToCheck = Pick<CodeFunction, "name" | "language" | "source" | "isAggregate" | "init">;

const languageNames: Readonly<Record<Language, string>> = { javascript: "JavaScript", python: "Python" };

const DEFAULT_MEMORY = 204_857_600;
/** Seconds that code may take to load when a function is made. */
const LONGEST_CHECK = 60;

/** Closes hosts of queries that nobody has ended in due form. */
const forgotten = new FinalizationRegistry<CodeHost>((host) => host.close());

/** Runs the code of user-defined functions, each query apart from all others. */
export class UserCode {
	readonly #options: CodeOptions;
	readonly #factories = new Map<Language, CodeHostFactory>();
	#python: { readonly hosts: PythonHosts; readonly packages: PythonPackages } | undefined;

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
			factory = language === "python" ? this.#startPython().hosts.open : (workerHosts() ?? inlineHost);
			this.#factories.set(language, factory);
		}
		return factory;
	}

	#startPython(): { hosts: PythonHosts; packages: PythonPackages } {
		if (this.#python) return this.#python;
		const command = this.#options.python?.();
		const installation = command === undefined ? undefined : { command, folder: this.#options.pythonFolder };
		const hosts = installation && pythonHosts(installation);
		if (!hosts) {
			throw new DbError("RESOURCE_NOT_INITED", "Embedded Python interpreter is not initialized or the initialization failed.");
		}
		this.#python = { hosts, packages: new PythonPackages(installation, () => hosts.renew()) };
		return this.#python;
	}

	/** What `pip` has installed for the functions in Python. */
	get packages(): PythonPackages {
		if (this.isAvailable("python")) return this.#startPython().packages;
		const message = "Python Interpreter is not initialized, please check the python_path configuration, ensure each path is valid";
		throw new DbError("RESOURCE_NOT_INITED", message);
	}

	/** Throws if the code is no function of the kind. Tells whether an aggregate function says itself when it has results. */
	async check(code: CodeToCheck): Promise<boolean> {
		const host = this.#factory(code.language)({ maxMemory: DEFAULT_MEMORY, longestCall: LONGEST_CHECK });
		try {
			const answer = host.open().send({ do: "check", ...this.#codeOf(code) });
			await answer.arrival;
			return this.#read(answer, code.language, code.name).ownEmit ?? false;
		} finally {
			host.close();
		}
	}

	#codeOf({ name, language, source, isAggregate, init }: CodeToCheck) {
		if (language === "javascript") return { name: decodeUtf8(name), source: decodeUtf8(source), isAggregate };
		return { name: decodeUtf8(name), source: stringToBytes(source), isAggregate, hook: init && this.#hookOf(name, init) };
	}

	#hookOf(functionName: string, { name, parameters, collection }: NonNullable<CodeFunction["init"]>): Hook {
		const hook = decodeUtf8(name);
		const found = collection === undefined ? undefined : this.#options.collection?.(collection);
		if (collection !== undefined && !found) {
			const problem = `Named collection '${collection}' required by UDF '${functionName}' does not exist`;
			return { name: hook, args: [], problem: decodeUtf8(problem) };
		}
		const text = found?.get("init_function_parameters") ?? parameters;
		return { name: hook, args: text ? [decodeUtf8(text)] : [] };
	}

	/** A place for one function in a query. All of them end with the query. */
	#open(language: Language, { settings, storage, onEnd }: FunctionContext): CodeProgram {
		const key = `code in ${language}`;
		let host = storage.get(key) as CodeHost | undefined;
		if (!host) {
			const made = this.#factory(language)({
				maxMemory: settings.number("javascript_max_memory_bytes"),
				longestCall: settings.string("timeout_overflow_mode") === "break" ? 0 : settings.number("max_execution_time"),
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
	run(definition: CodeFunction, resultType: DataType, context: FunctionContext): CodeRunner {
		const { language, name } = definition;
		const isPython = language === "python";
		const program = this.#open(language, context);
		const result = isPython ? pythonShapeOf(resultType) : shapeOf(resultType);
		const toColumn = (wire: AnyWire, type: DataType): Column =>
			isPython ? fromPython(wire as PythonWire, type) : fromJavaScript(wire as Wire, type);
		program.send({ do: "load", ...this.#codeOf(definition), result });
		return {
			...program,
			read: (answer, canRepeat) => this.#read(answer, language, name, canRepeat),
			toWire: isPython ? toPython : (column, type) => toJavaScript(column, type, context),
			toColumn: (wire) => toColumn(wire, resultType),
			toTexts: (wire) => toColumn(wire, types.string) as ColumnString,
		};
	}

	/** Runs the code behind a table in a place of its own, since it may take any time to give the next rows. Ends with the query. */
	openTable(code: TableCode, use: TableUse, { settings, onEnd }: Pick<FunctionContext, "settings" | "onEnd">): TableProgram {
		const host = this.#factory("python")({
			maxMemory: DEFAULT_MEMORY,
			longestCall: use.isEndless || settings.string("timeout_overflow_mode") === "break" ? 0 : settings.number("max_execution_time"),
			canSayGoodbye: true,
		});
		onEnd?.((reason) => host.close(reason));
		return new TableProgram(host, code, use);
	}

	/** Passes on what the code has written, and throws its error. */
	#read(answer: Answer, language: Language, name: string, canRepeat = false): AnyResponse {
		const response = answer.get(canRepeat);
		const { error, log = [] } = response;
		for (const line of log) this.#options.log?.(`${languageNames[language]}UDF(${name})`, encodeUtf8(line));
		if (error) throw new DbError(error.code as ErrorCodeName, encodeUtf8(error.message));
		return response;
	}
}
