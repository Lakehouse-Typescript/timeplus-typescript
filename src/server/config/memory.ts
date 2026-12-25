import { totalmem } from "node:os";
import type { MemoryLimits } from "../../common/memory-limit.ts";
import { formatReadableSize } from "../../common/readable.ts";
import type { Configuration } from "./node.ts";

/** Something that the log is to tell. */
export type Note = readonly [level: "information" | "warning", text: string];

/** The memory of the machine, or of the container that we are in if that has less. */
export function availableMemory(): number {
	const constrained = process.constrainedMemory();
	return constrained > 0 ? Math.min(constrained, totalmem()) : totalmem();
}

/** What queries and merges may take, by the configuration and the memory that there is. */
export function readMemoryLimits(config: Configuration, available = availableMemory()): { limits: MemoryLimits; notes: Note[] } {
	const notes: Note[] = [];
	/** The part of the memory that the setting of a ratio gives, and how the log tells of it. */
	const share = (name: string, usual: number): { bytes: number; formula: string; text: string } => {
		const ratio = config.number(name, usual);
		const bytes = Math.trunc(available * ratio);
		const formula = `${formatReadableSize(available)} available * ${ratio.toFixed(2)} ${name}`;
		return { bytes, formula, text: `${formatReadableSize(bytes)} (${formula})` };
	};

	let total = config.number("max_server_memory_usage", 0);
	const most = share("max_server_memory_usage_to_ram_ratio", 0.9);
	if (total === 0) notes.push(["information", `Setting max_server_memory_usage was set to ${most.text}`]);
	else if (total > most.bytes) {
		const reason = `because the system has low amount of memory. The amount was calculated as ${most.formula}`;
		notes.push(["information", `Setting max_server_memory_usage was lowered to ${formatReadableSize(most.bytes)} ${reason}`]);
	}
	if (total === 0 || total > most.bytes) total = most.bytes;

	let merges = config.number("merges_mutations_memory_usage_soft_limit", 0);
	const mostForMerges = share("merges_mutations_memory_usage_to_ram_ratio", 0.5);
	if (merges === 0 || merges > mostForMerges.bytes) {
		const text = `Setting merges_mutations_memory_usage_soft_limit was set to ${mostForMerges.text}`;
		notes.push([merges === 0 ? "information" : "warning", text]);
		merges = mostForMerges.bytes;
	}
	if (total !== 0 && merges > total) {
		const size = formatReadableSize(total);
		const reason = `to not exceed max_server_memory_usage (${size})`;
		notes.push(["warning", `Setting merges_mutations_memory_usage_soft_limit was lowered to ${size} ${reason}`]);
		merges = total;
	}
	notes.push(["information", `Merges and mutations memory limit is set to ${formatReadableSize(merges)}`]);

	const query = share("max_query_memory_usage_to_ram_ratio", 0.8);
	const hasLimit = query.bytes > 0 && query.bytes <= available;
	if (hasLimit) {
		const text = `Default max_query_memory_usage set to ${query.text}. Can be overridden per query with max_memory_usage setting.`;
		notes.push(["information", text]);
	}
	return { limits: { total, merges, query: hasLimit ? query.bytes : 0 }, notes };
}
