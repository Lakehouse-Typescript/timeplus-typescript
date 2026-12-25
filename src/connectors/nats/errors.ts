/** The names of what can go wrong, in the words of the C client. */
export type NatsProblem =
	| "Error"
	| "Protocol Error"
	| "Connection Closed"
	| "Connection Disconnected"
	| "No server available for connection"
	| "Secure Connection not available"
	| "Authentication Violation"
	| "Not Found"
	| "Invalid Subject"
	| "Invalid Argument"
	| "Insufficient Buffer"
	| "Maximum Payload Exceeded"
	| "Timeout"
	| "SSL Error"
	| "No responders available for request"
	| "Limit reached"
	/** Some messages of a consumer have not arrived. */
	| "Mismatch";

export class NatsError extends Error {
	readonly problem: NatsProblem;

	/** `message` says more than the problem. */
	constructor(problem: NatsProblem, message: string = problem, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "NatsError";
		this.problem = problem;
	}
}
