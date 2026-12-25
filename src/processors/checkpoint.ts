import type { ByteReader, ByteWriter } from "../common/bytes.ts";

/** One round of saving the states of a query. */
export interface CheckpointRequest {
	/** Counts the rounds from 1. */
	readonly epoch: number;
	/** Saves the state of an operator under its number. `write` is called at once. */
	save(node: number, version: number, write: (output: ByteWriter) => void): void;
	/** The same for large states: `write` yields now and then, so that others have a turn. Nothing may change until the promise is kept. */
	saveInSteps(node: number, version: number, write: (output: ByteWriter) => Generator<void>): Promise<void>;
	/** Called by the end of the query when the request has come through all of it. */
	finished(): void;
}

/** The states of a query that goes on after a restart. */
export interface CheckpointStates {
	readonly epoch: number;
	/** Hands the saved state of an operator to `read`, or returns false if there is none. */
	load(node: number, read: (input: ByteReader, version: number) => void): boolean;
}
