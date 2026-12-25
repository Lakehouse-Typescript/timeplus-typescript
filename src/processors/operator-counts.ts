/** What an operator has given so far. */
export interface OperatorCounts {
	rows: number;
	bytes: number;
	/** Milliseconds in which others had to wait for it, with the time that it waited itself. */
	time: number;
}

export const noCounts = (): OperatorCounts => ({ rows: 0, bytes: 0, time: 0 });
