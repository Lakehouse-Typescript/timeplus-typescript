/**
 * What the numbers of `system.asynchronous_metrics` mean, in the words of Proton. Names that go on (with a device, a disk, a processor or the
 * minutes) are here without that end.
 */

const host = " This is a system-wide metric, it includes all the processes on the host machine, not just clickhouse-server.";
const block = `${host} Source: \`/sys/block\`. See https://www.kernel.org/doc/Documentation/block/stat.txt`;
const cores =
	" The value for a single CPU core will be in the interval [0..1]. The value for all CPU cores is calculated as a sum across them [0..num cores].";

export const measureTexts = {
	AsynchronousMetricsCalculationTimeSpent:
		"Time in seconds spent for calculation of asynchronous metrics (this is the overhead of asynchronous metrics).",
	BlockActiveTime_: `Time in seconds the block device had the IO requests queued.${block}`,
	BlockDiscardBytes_: `Number of discarded bytes on the block device. These operations are relevant for SSD. Discard operations are not used by ClickHouse, but can be used by other processes on the system.${block}`,
	BlockDiscardMerges_: `Number of discard operations requested from the block device and merged together by the OS IO scheduler. These operations are relevant for SSD. Discard operations are not used by ClickHouse, but can be used by other processes on the system.${block}`,
	BlockDiscardOps_: `Number of discard operations requested from the block device. These operations are relevant for SSD. Discard operations are not used by ClickHouse, but can be used by other processes on the system.${block}`,
	BlockDiscardTime_: `Time in seconds spend in discard operations requested from the block device, summed across all the operations. These operations are relevant for SSD. Discard operations are not used by ClickHouse, but can be used by other processes on the system.${block}`,
	BlockInFlightOps_: `This value counts the number of I/O requests that have been issued to the device driver but have not yet completed. It does not include IO requests that are in the queue but not yet issued to the device driver.${block}`,
	BlockQueueTime_: `This value counts the number of milliseconds that IO requests have waited on this block device. If there are multiple IO requests waiting, this value will increase as the product of the number of milliseconds times the number of requests waiting.${block}`,
	BlockReadBytes_: `Number of bytes read from the block device. It can be lower than the number of bytes read from the filesystem due to the usage of the OS page cache, that saves IO.${block}`,
	BlockReadMerges_: `Number of read operations requested from the block device and merged together by the OS IO scheduler.${block}`,
	BlockReadOps_: `Number of read operations requested from the block device.${block}`,
	BlockReadTime_: `Time in seconds spend in read operations requested from the block device, summed across all the operations.${block}`,
	BlockWriteBytes_: `Number of bytes written to the block device. It can be lower than the number of bytes written to the filesystem due to the usage of the OS page cache, that saves IO. A write to the block device may happen later than the corresponding write to the filesystem due to write-through caching.${block}`,
	BlockWriteMerges_: `Number of write operations requested from the block device and merged together by the OS IO scheduler.${block}`,
	BlockWriteOps_: `Number of write operations requested from the block device.${block}`,
	BlockWriteTime_: `Time in seconds spend in write operations requested from the block device, summed across all the operations.${block}`,
	CGroupCpuCfsPeriod: "CPU CFS period for cgroup v1, in microseconds.",
	CGroupCpuCfsQuota: "CPU CFS quota for cgroup v1, in microseconds (-1 means unlimited).",
	CGroupMemoryTotal: "Total memory limit for the cgroup where the server runs, in bytes (0 or very large value means unlimited).",
	CGroupMemoryUsed: "The amount of memory used in cgroup, in bytes (excluding page cache and reclaimable kernel memory).",
	CGroupSystemTime: "The ratio of time the CPU core was running OS kernel (system) code.",
	CGroupUserTime:
		"The ratio of time the CPU core was running userspace code. This includes also the time when the CPU was under-utilized due to the reasons internal to the CPU (memory loads, pipeline stalls, branch mispredictions, running another SMT core).",
	CPUFrequencyMHz_:
		"The current frequency of the CPU, in MHz. Most of the modern CPUs adjust the frequency dynamically for power saving and Turbo Boosting.",
	CompiledExpressionCacheBytes: "Total bytes used for the cache of JIT-compiled code.",
	CompiledExpressionCacheCount: "Total entries in the cache of JIT-compiled code.",
	DiskAvailable_: "Available bytes on the disk (virtual filesystem). Remote filesystems can show a large value like 16 EiB.",
	DiskTotal_: "The total size in bytes of the disk (virtual filesystem). Remote filesystems can show a large value like 16 EiB.",
	DiskUnreserved_:
		"Available bytes on the disk (virtual filesystem) without the reservations for merges, fetches, and moves. Remote filesystems can show a large value like 16 EiB.",
	DiskUsed_: "Used bytes on the disk (virtual filesystem). Remote filesystems not always provide this information.",
	FilesystemCacheBytes: "Total bytes in the `cache` virtual filesystem. This cache is hold on disk.",
	FilesystemCacheFiles: "Total number of cached file segments in the `cache` virtual filesystem. This cache is hold on disk.",
	FilesystemPathAvailableBytes: "Available bytes on the volume where the timeplus path is mounted.",
	FilesystemPathAvailableINodes:
		"The number of available inodes on the volume where the timeplus path is mounted. If it is close to zero, it indicates a misconfiguration, and you will get 'no space left on device' even when the disk is not full.",
	FilesystemPathTotalBytes: "The size of the volume where the timeplus path is mounted, in bytes.",
	FilesystemPathTotalINodes:
		"The total number of inodes on the volume where the timeplus path is mounted. If it is less than 25 million, it indicates a misconfiguration.",
	FilesystemPathUsedBytes: "Used bytes on the volume where the timeplus path is mounted.",
	FilesystemPathUsedINodes: "Used inodes on the volume where the timeplus path is mounted.",
	HashTableStatsCacheEntries:
		"The number of entries in the cache of hash table sizes. The cache for hash table sizes is used for predictive optimization of GROUP BY.",
	HashTableStatsCacheHits: "The number of times the prediction of a hash table size was correct.",
	HashTableStatsCacheMisses: "The number of times the prediction of a hash table size was incorrect.",
	Jitter:
		"The difference in time the thread for calculation of the asynchronous metrics was scheduled to wake up and the time it was in fact, woken up. A proxy-indicator of overall system latency and responsiveness.",
	LoadAverage:
		"The whole system load, averaged with exponential smoothing over {} minutes. The load represents the number of threads across all the processes (the scheduling entities of the OS kernel), that are currently running by CPU or waiting for IO, or ready to run but not being scheduled at this point of time. This number includes all the processes, not only clickhouse-server. The number can be greater than the number of CPU cores, if the system is overloaded, and many processes are ready to run but waiting for CPU or IO.",
	MMapCacheCells:
		"The number of files opened with `mmap` (mapped in memory). This is used for queries with the setting `local_filesystem_read_method` set to  `mmap`. The files opened with `mmap` are kept in the cache to avoid costly TLB flushes.",
	MarkCacheBytes: "Total size of mark cache in bytes",
	MarkCacheFiles: "Total number of mark files cached in the mark cache",
	MaxPartCountForPartition:
		"Maximum number of parts per partition across all partitions of all tables of MergeTree family. Values larger than 300 indicates misconfiguration, overload, or massive data loading.",
	MemoryAnonHugePages:
		"Subset of `MemoryAnonymous` backed by transparent huge pages. Non-zero values indicate jemalloc or mimalloc arenas promoted to THP. Zero if smaps_rollup is unavailable.",
	MemoryAnonymous:
		"Anonymous RSS of the process (heap, thread stacks, anonymous mmaps). On free-threaded CPython builds this includes the mimalloc heap owned by the embedded interpreter. `MemoryAnonymous - jemalloc.resident` isolates the non-jemalloc allocator footprint better than `NonJemallocMemory` because it excludes code and mapped files. Zero if /proc/self/smaps_rollup is unavailable on this kernel.",
	MemoryCode: "The amount of virtual memory mapped for the pages of machine code of the server process, in bytes.",
	MemoryDataAndStack:
		"The amount of virtual memory mapped for the use of stack and for the allocated memory, in bytes. It is unspecified whether it includes the per-thread stacks and most of the allocated memory, that is allocated with the 'mmap' system call. This metric exists only for completeness reasons. I recommend to use the `MemoryResident` metric for monitoring.",
	MemoryFileBacked:
		"File-backed RSS of the process (loaded `.so` libraries, `.py` modules, mmapped data files). Derived as `MemoryResident - MemoryAnonymous`. Zero if smaps_rollup is unavailable (cannot split file-backed from anonymous RSS without it).",
	MemoryPrivateDirty:
		"Private dirty pages — memory that would be lost if the process died. Practical upper bound on data the process is carrying that is not persisted anywhere else. Zero if smaps_rollup is unavailable.",
	MemoryPss:
		"Proportional set size: private pages plus each shared page divided by the number of processes mapping it. Fairer than RSS when multiple timeplusd processes share memory (embedded libs, page cache). Zero if smaps_rollup is unavailable.",
	MemoryResident: "The amount of physical memory used by the server process, in bytes.",
	MemoryResidentMax: "Maximum amount of physical memory used by the server process, in bytes.",
	MemoryResidentWithoutPageCache:
		"The amount of physical memory used by the server process, excluding userspace page cache, in bytes. This provides a more accurate view of actual memory usage when userspace page cache is utilized. When userspace page cache is disabled, this value equals MemoryResident.",
	MemoryShared:
		"The amount of memory used by the server process, that is also shared by another processes, in bytes. ClickHouse does not use shared memory, but some memory can be labeled by OS as shared for its own reasons. This metric does not make a lot of sense to watch, and it exists only for completeness reasons.",
	MemorySwap:
		"Resident pages that have been swapped out. Non-zero values indicate memory pressure; jemalloc/mimalloc stats will under-report true usage. Zero if smaps_rollup is unavailable.",
	"MemoryTracker.Amount": "Total amount of memory accounted by ClickHouse memory tracker, in bytes.",
	"MemoryTracker.Peak": "Peak amount of memory accounted by ClickHouse memory tracker since server start, in bytes.",
	MemoryVirtual:
		"The size of the virtual address space allocated by the server process, in bytes. The size of the virtual address space is usually much greater than the physical memory consumption, and should not be used as an estimate for the memory consumption. The large values of this metric are totally normal, and makes only technical sense.",
	NetworkReceiveBytes_: ` Number of bytes received via the network interface.${host}`,
	NetworkReceiveDrop_: ` Number of bytes a packet was dropped while received via the network interface.${host}`,
	NetworkReceiveErrors_: ` Number of times error happened receiving via the network interface.${host}`,
	NetworkReceivePackets_: ` Number of network packets received via the network interface.${host}`,
	NetworkSendBytes_: ` Number of bytes sent via the network interface.${host}`,
	NetworkSendDrop_: ` Number of times a packed was dropped while sending via the network interface.${host}`,
	NetworkSendErrors_: ` Number of times error (e.g. TCP retransmit) happened while sending via the network interface.${host}`,
	NetworkSendPackets_: ` Number of network packets sent via the network interface.${host}`,
	NumberOfDatabases: "Total number of databases on the server.",
	NumberOfTables:
		"Total number of tables summed across the databases on the server, excluding the databases that cannot contain MergeTree tables. The excluded database engines are those who generate the set of tables on the fly, like `Lazy`, `MySQL`, `PostgreSQL`, `SQlite`.",
	OSContextSwitches: `The number of context switches that the system underwent on the host machine.${host}`,
	OSGuestNiceTime: `The ratio of time spent running a virtual CPU for guest operating systems under the control of the Linux kernel, when a guest was set to a higher priority (See \`man procfs\`).${host} This metric is irrelevant for ClickHouse, but still exists for completeness.${cores}`,
	OSGuestTime: `The ratio of time spent running a virtual CPU for guest operating systems under the control of the Linux kernel (See \`man procfs\`).${host} This metric is irrelevant for ClickHouse, but still exists for completeness.${cores}`,
	OSIOWaitTime: `The ratio of time the CPU core was not running the code but when the OS kernel did not run any other process on this CPU as the processes were waiting for IO.${host}${cores}`,
	OSIdleTime: `The ratio of time the CPU core was idle (not even ready to run a process waiting for IO) from the OS kernel standpoint.${host} This does not include the time when the CPU was under-utilized due to the reasons internal to the CPU (memory loads, pipeline stalls, branch mispredictions, running another SMT core).${cores}`,
	OSInterrupts: `The number of interrupts on the host machine.${host}`,
	OSIrqTime: `The ratio of time spent for running hardware interrupt requests on the CPU.${host} A high number of this metric may indicate hardware misconfiguration or a very high network load.${cores}`,
	OSMemoryAvailable: `The amount of memory available to be used by programs, in bytes. This is very similar to the \`OSMemoryFreePlusCached\` metric.${host}`,
	OSMemoryBuffers: `The amount of memory used by OS kernel buffers, in bytes. This should be typically small, and large values may indicate a misconfiguration of the OS.${host}`,
	OSMemoryCached: `The amount of memory used by the OS page cache, in bytes. Typically, almost all available memory is used by the OS page cache - high values of this metric are normal and expected.${host}`,
	OSMemoryFreePlusCached: `The amount of free memory plus OS page cache memory on the host system, in bytes. This memory is available to be used by programs. The value should be very similar to \`OSMemoryAvailable\`.${host}`,
	OSMemoryFreeWithoutCached: `The amount of free memory on the host system, in bytes. This does not include the memory used by the OS page cache memory, in bytes. The page cache memory is also available for usage by programs, so the value of this metric can be confusing. See the \`OSMemoryAvailable\` metric instead. For convenience we also provide the \`OSMemoryFreePlusCached\` metric, that should be somewhat similar to OSMemoryAvailable. See also https://www.linuxatemyram.com/.${host}`,
	OSMemoryTotal: "The total amount of memory on the host system, in bytes.",
	OSNiceTime: `The ratio of time the CPU core was running userspace code with higher priority.${host}${cores}`,
	OSOpenFiles: `The total number of opened files on the host machine.${host}`,
	OSProcessesBlocked: `Number of threads blocked waiting for I/O to complete (\`man procfs\`).${host}`,
	OSProcessesCreated: `The number of processes created.${host}`,
	OSProcessesRunning: `The number of runnable (running or ready to run) threads by the operating system.${host}`,
	OSSoftIrqTime: `The ratio of time spent for running software interrupt requests on the CPU.${host} A high number of this metric may indicate inefficient software running on the system.${cores}`,
	OSStealTime: `The ratio of time spent in other operating systems by the CPU when running in a virtualized environment.${host} Not every virtualized environments present this metric, and most of them don't.${cores}`,
	OSSystemTime: `The ratio of time the CPU core was running OS kernel (system) code.${host}${cores}`,
	OSThreadsRunnable: "The total number of 'runnable' threads, as the OS kernel scheduler seeing it.",
	OSThreadsTotal: "The total number of threads, as the OS kernel scheduler seeing it.",
	OSUptime: "The uptime of the host server (the machine where ClickHouse is running), in seconds.",
	OSUserTime: `The ratio of time the CPU core was running userspace code.${host} This includes also the time when the CPU was under-utilized due to the reasons internal to the CPU (memory loads, pipeline stalls, branch mispredictions, running another SMT core).${cores}`,
	PSI_: "Microseconds of stall time since last measurement.Upstream docs can be found https://docs.kernel.org/accounting/psi.html for the metrics and how to interpret them",
	PrometheusThreads:
		"Number of threads in the server of the Prometheus endpoint. Note: prometheus endpoints can be also used via the usual HTTP/HTTPs ports.",
	ProtonChildSystemTime: "CPU time ratio spent in kernel mode by children of the proton process during the interval.",
	ProtonChildUserTime: "CPU time ratio spent in user mode by children of the proton process during the interval.",
	ProtonSystemTime: "CPU time ratio spent in kernel mode by the proton process during the interval.",
	ProtonUserTime: "CPU time ratio spent in user mode by the proton process during the interval.",
	ReplicasMaxAbsoluteDelay:
		"Maximum difference in seconds between the most fresh replicated part and the most fresh data part still to be replicated, across Replicated tables. A very high value indicates a replica with no data.",
	ReplicasMaxInsertsInQueue: "Maximum number of INSERT operations in the queue (still to be replicated) across Replicated tables.",
	ReplicasMaxMergesInQueue: "Maximum number of merge operations in the queue (still to be applied) across Replicated tables.",
	ReplicasMaxQueueSize: "Maximum queue size (in the number of operations like get, merge) across Replicated tables.",
	ReplicasMaxRelativeDelay:
		"Maximum difference between the replica delay and the delay of the most up-to-date replica of the same table, across Replicated tables.",
	ReplicasSumInsertsInQueue: "Sum of INSERT operations in the queue (still to be replicated) across Replicated tables.",
	ReplicasSumMergesInQueue: "Sum of merge operations in the queue (still to be applied) across Replicated tables.",
	ReplicasSumQueueSize: "Sum queue size (in the number of operations like get, merge) across Replicated tables.",
	TotalBytesOfMergeTreeTables: "Total amount of bytes (compressed, including data and indices) stored in all tables of MergeTree family.",
	TotalPartsOfMergeTreeTables:
		"Total amount of data parts in all tables of MergeTree family. Numbers larger than 10 000 will negatively affect the server startup time and it may indicate unreasonable choice of the partition key.",
	TotalRowsOfMergeTreeTables: "Total amount of rows (records) stored in all tables of MergeTree family.",
	UncompressedCacheBytes:
		"Total size of uncompressed cache in bytes. Uncompressed cache does not usually improve the performance and should be mostly avoided.",
	UncompressedCacheCells:
		"Total number of entries in the uncompressed cache. Each entry represents a decompressed block of data. Uncompressed cache does not usually improve performance and should be mostly avoided.",
	Uptime: "The server uptime in seconds. It includes the time spent for server initialization before accepting connections.",
} as const;
