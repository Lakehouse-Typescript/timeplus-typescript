import type { PythonShape, PythonWire, TableRequest } from "./python/wire.ts";
import type { CodeQuestion, CodeRequest, CodeResponse, QuestionAnswer, Shape, Wire } from "./wire.ts";

/** A column in the form of one of the languages. */
export type AnyWire = Wire | PythonWire;
export type AnyRequest = CodeRequest<AnyWire, Shape | PythonShape> | TableRequest;
export type AnyResponse = CodeResponse<AnyWire>;

/** What a request gives, sooner or later. */
export interface Answer {
	/** Settles, and never fails, once the answer is there. Absent if it is there already. */
	readonly arrival?: Promise<void> | undefined;
	/**
	 * The answer; blocks the thread until it is there. If the code asks something meanwhile, that cannot be answered as long as the
	 * thread is blocked: then this throws `NotReady` if the caller can come again, and otherwise the code gets an error.
	 */
	get(canRepeat?: boolean): AnyResponse;
}

/** The code of one function, loaded somewhere. Requests are carried out one after the other. */
export interface CodeProgram {
	send(request: AnyRequest): Answer;
	/** Where to find its states, if other programs of the host can take them as they are. */
	readonly place?: { readonly host: CodeHost; readonly program: number };
}

/** A place where code of users runs, apart from everything else. A query has one of its own. */
export interface CodeHost {
	open(): CodeProgram;
	/** Ends all that still runs there. `reason` is the error of the query, if there is one. */
	close(reason?: unknown): void;
}

export interface CodeHostOptions {
	/** Bytes that the code may use. */
	readonly maxMemory: number;
	/** Seconds that one request may take; 0 stands for any time. */
	readonly longestCall: number;
	/** The code is told when the query ends in the middle, and has some time to come to an end. */
	readonly canSayGoodbye?: boolean;
	/** Answers what the code asks while it runs. Never fails. */
	readonly answer?: ((question: CodeQuestion) => Promise<QuestionAnswer>) | undefined;
}

export type CodeHostFactory = (options: CodeHostOptions) => CodeHost;
