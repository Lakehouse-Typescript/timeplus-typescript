import type { CodeRequest, CodeResponse } from "./wire.ts";

/** What a request gives, sooner or later. */
export interface Answer {
	/** Settles, and never fails, once the answer is there. Absent if it is there already. */
	readonly arrival?: Promise<void> | undefined;
	/** The answer; blocks the thread until it is there. Throws if the place where the code runs has broken down. */
	get(): CodeResponse;
}

/** The code of one function, loaded somewhere. Requests are carried out one after the other. */
export interface CodeProgram {
	send(request: CodeRequest): Answer;
	/** Forgets the code and all of its states. */
	close(): void;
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
}

export type CodeHostFactory = (options: CodeHostOptions) => CodeHost;
