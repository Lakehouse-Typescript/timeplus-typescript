import type { Settings } from "../common/settings.ts";

/**
 * Settings that make a query read or give only some of its rows, stop when it has done so much, or refuse to run without an index. A user or
 * a profile sets them for queries. Work that writes back what it has read would lose rows with them.
 */
const limiting = new RegExp(
	[
		"^max_(rows|bytes|result|columns|temporary|partitions_to_read|execution_speed)",
		"^min_execution_speed",
		"_overflow_mode(_leaf)?$",
		"^(limit|offset|limit_hint)$",
		"^additional_",
		"^force_(index|primary|data|optimize|aggregat)",
		"^parallel_replica",
	].join("|"),
);

interface Also {
	/** Work that has no end, or that nobody waits for, may take as long as it needs. */
	readonly time?: boolean;
	readonly memory?: boolean;
}

/** Goes back to the defaults of all settings that limit what a query reads, keeps and gives. */
export function dropLimits(settings: Settings, { time = false, memory = false }: Also = {}): void {
	const isLimit = (name: string): boolean =>
		limiting.test(name) || (time && name.startsWith("max_execution_time")) || (memory && name.startsWith("max_memory_usage"));
	for (const name of [...settings.changes().keys()]) if (isLimit(name)) settings.reset(name);
}
