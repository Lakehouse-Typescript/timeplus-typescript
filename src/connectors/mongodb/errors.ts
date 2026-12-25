/** Where an error of MongoDB comes from. */
export type MongoErrorKind =
	/** The address of the server is wrong. */
	| "address"
	/** Nothing can be done with a right address. */
	| "client"
	/** The server refuses something, or there is no connection to it. */
	| "server";

export class MongoError extends Error {
	readonly kind: MongoErrorKind;
	/** The number that the server gave it, or 0. */
	readonly code: number;
	/** The connection cannot be used any more. */
	readonly isLost: boolean;
	/** Names for what can be done about it, such as `RetryableWriteError`. */
	readonly labels: readonly string[];

	constructor(
		kind: MongoErrorKind,
		message: string,
		{ code = 0, isLost = false, labels = [], cause }: { code?: number; isLost?: boolean; labels?: readonly string[]; cause?: unknown } = {},
	) {
		super(message, { cause });
		this.name = "MongoError";
		this.kind = kind;
		this.code = code;
		this.isLost = isLost;
		this.labels = labels;
	}
}
