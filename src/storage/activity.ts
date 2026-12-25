import type { QueryContext } from "../interpreter/context.ts";
import { isViewQuery } from "../streaming/checkpoints/index.ts";

/** Rows and bytes that have gone into and out of a table. */
export interface Traffic {
	readRows: number;
	readBytes: number;
	writtenRows: number;
	writtenBytes: number;
}

export const noTraffic = (): Traffic => ({ readRows: 0, readBytes: 0, writtenRows: 0, writtenBytes: 0 });

/** What a table has done since it was made or loaded. */
export interface Activity {
	/** Milliseconds since 1970. */
	readonly since: number;
	readonly all: Traffic;
	/** The part of it that is not for materialized views. Only streams tell that apart. */
	readonly direct?: Traffic;
}

/** The traffic that a query counts for. */
export const trafficFor = ({ all, direct }: Activity, { queryId }: QueryContext): readonly Traffic[] =>
	direct && !isViewQuery(queryId) ? [all, direct] : [all];
