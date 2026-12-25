import { encodeUtf8 } from "../../common/bstr.ts";
import { nodeModule } from "../../common/node.ts";
import { measureTexts } from "./measure-texts.ts";

/** Numbers about the process and the machine that it runs on, read where Proton reads them: from `/proc` and `/sys` of Linux. */

export type MeasureName = keyof typeof measureTexts;

export interface Measure {
	readonly name: string;
	readonly value: number;
	readonly description: string;
}

/** What one round of reading has found. */
export class Measures {
	readonly list: Measure[] = [];

	/** Some names go on, with a device for example. */
	add(name: MeasureName, value: number, more = "", description: string = measureTexts[name]): void {
		this.list.push({ name: encodeUtf8(name + more), value, description: encodeUtf8(description) });
	}
}

/** Linux counts the time of processors in hundredths of a second, whatever the machine. */
const TICKS = 100;
const SECTOR = 512;
/** Numbers are read again when they are older than this, in milliseconds. */
const PAUSE = 1000;

const processorTimes = [
	"OSUserTime",
	"OSNiceTime",
	"OSSystemTime",
	"OSIdleTime",
	"OSIOWaitTime",
	"OSIrqTime",
	"OSSoftIrqTime",
	"OSStealTime",
	"OSGuestTime",
	"OSGuestNiceTime",
] as const;

/** The fields of the file `stat` that `/sys/block` has for each device, in their order, and what one of each is worth. The times are a thousand times too small in Proton. */
const blockFields: readonly (readonly [name: MeasureName, worth: number])[] = [
	["BlockReadOps_", 1],
	["BlockReadMerges_", 1],
	["BlockReadBytes_", SECTOR],
	["BlockReadTime_", 1e-6],
	["BlockWriteOps_", 1],
	["BlockWriteMerges_", 1],
	["BlockWriteBytes_", SECTOR],
	["BlockWriteTime_", 1e-6],
	["BlockInFlightOps_", 1],
	["BlockActiveTime_", 1e-6],
	["BlockQueueTime_", 1e-6],
	["BlockDiscardOps_", 1],
	["BlockDiscardMerges_", 1],
	["BlockDiscardBytes_", SECTOR],
	["BlockDiscardTime_", 1e-6],
];

/** The fields of `/proc/net/dev` by their place. */
const networkFields: readonly (readonly [name: MeasureName, place: number])[] = [
	["NetworkReceiveBytes_", 0],
	["NetworkReceivePackets_", 1],
	["NetworkReceiveErrors_", 2],
	["NetworkReceiveDrop_", 3],
	["NetworkSendBytes_", 8],
	["NetworkSendPackets_", 9],
	["NetworkSendErrors_", 10],
	["NetworkSendDrop_", 11],
];

const memoryFields: Readonly<Record<string, MeasureName>> = {
	MemTotal: "OSMemoryTotal",
	MemFree: "OSMemoryFreeWithoutCached",
	MemAvailable: "OSMemoryAvailable",
	Buffers: "OSMemoryBuffers",
	Cached: "OSMemoryCached",
};

/** What the kernel says of the memory of the process with `/proc/self/smaps_rollup`. */
const rollupFields: Readonly<Record<string, MeasureName>> = {
	Anonymous: "MemoryAnonymous",
	AnonHugePages: "MemoryAnonHugePages",
	Private_Dirty: "MemoryPrivateDirty",
	Pss: "MemoryPss",
	Swap: "MemorySwap",
};

const otherCounts: Readonly<Record<string, MeasureName>> = {
	intr: "OSInterrupts",
	ctxt: "OSContextSwitches",
	processes: "OSProcessesCreated",
};

const evenly = (name: string): string =>
	`The value is similar to \`${name}\` but divided to the number of CPU cores to be measured in the [0..1] interval regardless of the number of cores. This allows you to average the values of this metric across multiple servers in a cluster even if the number of cores is non-uniform, and still get the average resource utilization metric.`;

function addLoad(found: Measures, minutes: number, load: number): void {
	const text = measureTexts.LoadAverage.replace("{} minutes", minutes === 1 ? "1 minute" : `${minutes} minutes`);
	found.add("LoadAverage", load, String(minutes), text);
}

/** The words of a line of numbers. */
const wordsOf = (line: string): string[] => line.trim().split(/\s+/);

/** Values of lines like `Name:  5 kB`, in bytes. */
function sizesIn(text: string): Map<string, number> {
	return new Map(Array.from(text.matchAll(/^(\w+):\s+(\d+) kB$/gm), ([, name, size]) => [name!, Number(size) * 1024]));
}

/** Remembers how much there was in all of things that only grow, to tell how much of them there is in a second. */
export class Machine {
	readonly #totals = new Map<string, number>();
	#time = 0;
	#list: readonly Measure[] = [];

	/** The numbers of now, or those of less than a second ago. */
	measures(): readonly Measure[] {
		const now = performance.now();
		if (this.#time > 0 && now - this.#time < PAUSE) return this.#list;
		const found = new Measures();
		// What there was before the first round is spread over the time since the machine, or the process, has started.
		const [machine, process] = [nodeModule("node:os")?.uptime() ?? 0, now / 1000];
		const past = this.#time > 0 ? { machine: (now - this.#time) / 1000, process: (now - this.#time) / 1000 } : { machine, process };
		const grown = (name: string, total: number, seconds = past.machine): number => {
			const before = this.#totals.get(name) ?? 0;
			this.#totals.set(name, total);
			return (total - before) / seconds;
		};
		this.#process(found, (name, total) => grown(name, total, past.process));
		this.#memory(found);
		const quota = this.#group(found, grown);
		this.#processors(found, grown, quota);
		this.#devices(found, grown);
		if (found.list.length === 0) this.#elsewhere(found);
		found.add("AsynchronousMetricsCalculationTimeSpent", (performance.now() - now) / 1000);
		this.#time = now;
		this.#list = found.list;
		return found.list;
	}

	/** The few numbers that Node.js tells on machines without `/proc`. */
	#elsewhere(found: Measures): void {
		const os = nodeModule("node:os");
		if (!os) return;
		const { process } = globalThis as unknown as { process: NodeJS.Process };
		found.add("MemoryResident", process.memoryUsage().rss);
		found.add("OSMemoryTotal", os.totalmem());
		found.add("OSMemoryAvailable", os.freemem());
		found.add("OSUptime", os.uptime());
		for (const [i, load] of os.loadavg().entries()) addLoad(found, [1, 5, 15][i]!, load);
	}

	/** The text of a file; empty if the machine does not have it or does not show it. */
	#read(path: string): string {
		try {
			return nodeModule("node:fs")?.readFileSync(path, "latin1") ?? "";
		} catch {
			return "";
		}
	}

	#process(found: Measures, grown: (name: string, total: number) => number): void {
		const status = sizesIn(this.#read("/proc/self/status"));
		const size = (name: string): number => status.get(name) ?? 0;
		const resident = size("VmRSS");
		if (resident === 0) return;
		found.add("MemoryVirtual", size("VmSize"));
		found.add("MemoryResident", resident);
		found.add("MemoryResidentWithoutPageCache", resident);
		found.add("MemoryResidentMax", size("VmHWM"));
		found.add("MemoryShared", size("RssFile") + size("RssShmem"));
		found.add("MemoryCode", size("VmExe"));
		found.add("MemoryDataAndStack", size("VmData") + size("VmStk"));
		const rollup = sizesIn(this.#read("/proc/self/smaps_rollup"));
		for (const [field, name] of Object.entries(rollupFields)) found.add(name, rollup.get(field) ?? 0);
		const anonymous = rollup.get("Anonymous") ?? 0;
		found.add("MemoryFileBacked", rollup.size > 0 ? Math.max(0, resident - anonymous) : 0);
		// The second field is the name of the program in brackets, and may have spaces.
		const stat = this.#read("/proc/self/stat");
		const times = wordsOf(stat.slice(stat.lastIndexOf(")") + 1)).slice(11, 15);
		for (const [i, name] of (["ProtonUserTime", "ProtonSystemTime", "ProtonChildUserTime", "ProtonChildSystemTime"] as const).entries()) {
			found.add(name, grown(name, Number(times[i]) / TICKS));
		}
	}

	#memory(found: Measures): void {
		const sizes = sizesIn(this.#read("/proc/meminfo"));
		if (sizes.size === 0) return;
		for (const [field, name] of Object.entries(memoryFields)) {
			const size = sizes.get(field) ?? 0;
			if (size > 0) found.add(name, size);
		}
		found.add("OSMemoryFreePlusCached", (sizes.get("MemFree") ?? 0) + (sizes.get("Cached") ?? 0));
	}

	/** What the control group of the process may use and does use. Returns how many processors that are, 0 if there is no limit. */
	#group(found: Measures, grown: (name: string, total: number) => number): number {
		const folder = "/sys/fs/cgroup";
		const own = /^0::(\/.*)$/m.exec(this.#read("/proc/self/cgroup"))?.[1] ?? "/";
		const newer = (file: string): string => this.#read(`${folder}${own === "/" ? "" : own}/${file}`) || this.#read(`${folder}/${file}`);
		const older = (file: string): string => this.#read(`${folder}/${file}`);
		const isNew = newer("cgroup.controllers") !== "";
		const used = isNew ? newer("cpu.stat") : older("cpuacct/cpuacct.stat");
		const time = (name: string): number =>
			Number(new RegExp(`^${name}(?:_usec)? (\\d+)`, "m").exec(used)?.[1] ?? 0) / (isNew ? 1e6 : TICKS);
		const spent = [
			["CGroupUserTime", time("user")],
			["CGroupSystemTime", time("system")],
		] as const;
		const [quota = "", period = ""] = isNew ? wordsOf(newer("cpu.max")) : [older("cpu/cpu.cfs_quota_us"), older("cpu/cpu.cfs_period_us")];
		// Without a limit there is `max` in new groups and -1 in old ones.
		const limits = { quota: Math.max(0, Number.parseInt(quota, 10) || 0), period: Number.parseInt(period, 10) || 0 };
		const processors = limits.period > 0 ? limits.quota / limits.period : 0;
		if (used !== "") {
			for (const [name, total] of spent) {
				const share = grown(name, total);
				found.add(name, share);
				if (processors > 0) found.add(name, share / processors, "Normalized", evenly(name));
			}
		}
		if (limits.period > 0) {
			const version = isNew ? "v2" : "v1";
			found.add("CGroupCpuCfsPeriod", limits.period, "", `CPU CFS period for cgroup ${version}, in microseconds.`);
			const without = isNew ? "max" : "-1";
			found.add(
				"CGroupCpuCfsQuota",
				limits.quota,
				"",
				`CPU CFS quota for cgroup ${version}, in microseconds (${without} means unlimited).`,
			);
		}
		const most = isNew ? newer("memory.max") : older("memory/memory.limit_in_bytes");
		const memory = isNew ? newer("memory.stat") : older("memory/memory.stat");
		if (most !== "" && memory !== "") {
			const parts = isNew ? ["anon", "sock", "kernel"] : ["rss"];
			const usage = parts.reduce((sum, part) => sum + Number(new RegExp(`^${part} (\\d+)`, "m").exec(memory)?.[1] ?? 0), 0);
			const all = nodeModule("node:os")!.totalmem();
			const limit = Number.parseInt(most, 10) || 0;
			found.add("CGroupMemoryTotal", limit === 0 || limit > all ? all : limit);
			found.add("CGroupMemoryUsed", usage);
		}
		return processors;
	}

	#processors(found: Measures, grown: (name: string, total: number) => number, quota: number): void {
		const lines = this.#read("/proc/stat").split("\n").map(wordsOf);
		const count = lines.filter(([name]) => /^cpu\d+$/.test(name!)).length;
		for (const [name = "", ...values] of lines) {
			if (name.startsWith("cpu")) {
				const which = name.slice(3);
				for (const [i, kind] of processorTimes.entries()) {
					const share = grown(kind + which, Number(values[i] ?? 0) / TICKS);
					if (which !== "") found.add(kind, share, `CPU${which}`);
					else {
						found.add(kind, share);
						found.add(kind, share / (quota || count || 1), "Normalized", evenly(kind));
					}
				}
			} else if (name === "procs_running") found.add("OSProcessesRunning", Number(values[0]));
			else if (name === "procs_blocked") found.add("OSProcessesBlocked", Number(values[0]));
			else if (Object.hasOwn(otherCounts, name)) found.add(otherCounts[name]!, grown(name, Number(values[0])));
		}
		for (const [i, [, mhz]] of [...this.#read("/proc/cpuinfo").matchAll(/^cpu MHz\s*:\s*([\d.]+)$/gm)].entries()) {
			found.add("CPUFrequencyMHz_", Number(mhz), String(i));
		}
		const [one, five, fifteen, threads = ""] = wordsOf(this.#read("/proc/loadavg"));
		if (!threads) return;
		for (const [i, load] of [one, five, fifteen].entries()) addLoad(found, [1, 5, 15][i]!, Number(load));
		const [runnable, all] = threads.split("/").map(Number);
		found.add("OSThreadsRunnable", runnable!);
		found.add("OSThreadsTotal", all!);
		found.add("OSUptime", Number(wordsOf(this.#read("/proc/uptime"))[0]));
		for (const [kind, file] of Object.entries({ CPU: "cpu", MEM: "memory", IO: "io" })) {
			for (const [, stall, total] of this.#read(`/proc/pressure/${file}`).matchAll(/^(\w+) .*total=(\d+)$/gm)) {
				const more = `${kind}_${stall}`;
				found.add("PSI_", grown(`PSI_${more}`, Number(total)), more);
			}
		}
	}

	#devices(found: Measures, grown: (name: string, total: number) => number): void {
		const files = wordsOf(this.#read("/proc/sys/fs/file-nr"));
		if (files.length > 1) found.add("OSOpenFiles", Number(files[0]));
		for (const device of this.#blockDevices()) {
			const values = wordsOf(this.#read(`/sys/block/${device}/stat`)).map(Number);
			if (values.length < blockFields.length) continue;
			for (const [i, [name, worth]] of blockFields.entries()) found.add(name, grown(name + device, values[i]!) * worth, device);
		}
		for (const line of this.#read("/proc/net/dev").split("\n").slice(2)) {
			const [device = "", numbers = ""] = line.split(":");
			if (numbers === "" || device.trim() === "lo") continue;
			const values = wordsOf(numbers).map(Number);
			for (const [name, place] of networkFields) found.add(name, grown(name + device, values[place]!), device.trim());
		}
	}

	#blockDevices(): string[] {
		try {
			return (nodeModule("node:fs")?.readdirSync("/sys/block") ?? []).filter((name) => !name.startsWith("loop"));
		} catch {
			return [];
		}
	}
}

/** The machine is the same for all databases of a process. */
export const machine = new Machine();
