/** Words that can stand at the end of what is written. */

const keywords =
	"CREATE DATABASE IF NOT EXISTS TEMPORARY TABLE ON CLUSTER DEFAULT MATERIALIZED ALIAS ENGINE AS VIEW POPULATE SETTINGS ATTACH DETACH DROP RENAME TO ALTER ADD MODIFY CLEAR COLUMN AFTER COPY PROJECT PRIMARY KEY CHECK PARTITION PART FREEZE FETCH FROM SHOW INTO OUTFILE FORMAT TABLES DATABASES LIKE PROCESSLIST CASE WHEN THEN ELSE END DESCRIBE DESC USE SET OPTIMIZE FINAL DEDUPLICATE INSERT VALUES SELECT DISTINCT SAMPLE ARRAY JOIN GLOBAL LOCAL ANY ALL INNER LEFT RIGHT FULL OUTER CROSS USING PREWHERE WHERE GROUP BY WITH TOTALS HAVING ORDER COLLATE LIMIT UNION AND OR ASC IN KILL QUERY SYNC ASYNC TEST BETWEEN TRUNCATE USER ROLE PROFILE QUOTA POLICY ROW GRANT REVOKE OPTION ADMIN EXCEPT REPLACE IDENTIFIED HOST NAME READONLY WRITABLE PERMISSIVE FOR RESTRICTIVE RANDOMIZED INTERVAL LIMITS ONLY TRACKING IP REGEXP ILIKE EMIT STREAM STREAMS";

/** Characters between words. */
const breaks = new Set(" \t\v\f\b\r\n`~!@#$%^&*()-=+[{]}\\|;:'\",<.>/?");

export const isBreak = (character: string): boolean => breaks.has(character);

const compare = (left: string, right: string): number => {
	const [small, other] = [left.toLowerCase(), right.toLowerCase()];
	return small < other ? -1 : small > other ? 1 : left < right ? -1 : left > right ? 1 : 0;
};

export class Suggestions {
	/** Sorted without regard to case. */
	#words: readonly string[] = [];

	constructor() {
		this.add(keywords.split(" "));
	}

	add(words: readonly string[]): void {
		this.#words = [...new Set([...this.#words, ...words])].sort(compare);
	}

	/** Words that begin like this. Case only counts if there is a capital letter. */
	startingWith(beginning: string): readonly string[] {
		if (beginning === "") return [];
		const lower = beginning.toLowerCase();
		if (lower !== beginning) return this.#words.filter((word) => word.startsWith(beginning));
		return this.#words.filter((word) => word.toLowerCase().startsWith(lower));
	}
}

/** How far all words are the same, as the first of them has it. */
export function commonBeginning(words: readonly string[]): string {
	const [first = "", ...others] = words;
	const lower = others.map((word) => word.toLowerCase());
	let length = first.length;
	for (const other of lower) while (!other.startsWith(first.slice(0, length).toLowerCase())) length--;
	return first.slice(0, length);
}

/** Lines of a table of words, sorted from top to bottom. */
export function tableOf(words: readonly string[], columns: number): string[][] {
	const width = Math.max(...words.map((word) => word.length)) + 2;
	const perLine = Math.max(1, Math.floor(columns / width));
	const height = Math.ceil(words.length / perLine);
	return Array.from({ length: height }, (_, row) =>
		Array.from({ length: perLine }, (_, column) => words[column * height + row])
			.filter((word) => word !== undefined)
			.map((word, column) => ((column + 1) * height + row < words.length ? word.padEnd(width) : word)),
	);
}
