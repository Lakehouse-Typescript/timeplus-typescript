# Performance

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

How long usual queries take here and on Proton 3.0.33, both asked over HTTP on
the same machine. Times are milliseconds, medians of five runs. These are
numbers of a quiet machine, taken on 25 December 2026 with commit 1f7842a and
the change that came with this table.

| Times as long as Proton | Clock: 1 thread | default | Processor: 1 thread | default |
|---|---:|---:|---:|---:|
| geometric mean | 1.6 | 4.0 | 2.7 | 2.2 |
| least | 0.5 | 1.2 | 0.8 | 0.6 |
| most | 5.5 | 12.5 | 15.0 | 9.0 |

Proton uses as many threads as the machine has processors (4) for one query.
Here two threads help with a `GROUP BY` or an aggregation over many rows, unless
it has sums of floats, more than some 20,000 groups or functions that keep many
values. All else runs in one thread, so there the clock shows a larger distance
to the default of Proton than the time of the processor does.

| | Clock: here | 1 thread | default | Processor: here | 1 thread | default |
|---|---:|---:|---:|---:|---:|---:|
| scan: count with a filter | 74 | 20 | 10 | 80 | 20 | 20 |
| scan: sum and average | 97 | 39 | 16 | 120 | 40 | 50 |
| scan: three conditions | 207 | 38 | 17 | 450 | 30 | 50 |
| scan: one key of the index | 5 | 3 | 3 | 10 | < 10 | < 10 |
| group: low_cardinality | 178 | 51 | 22 | 200 | 50 | 60 |
| group: 1,000 keys, five functions | 141 | 65 | 20 | 440 | 60 | 70 |
| group: two keys | 76 | 144 | 45 | 260 | 140 | 150 |
| group: 1,000,000 numbers | 605 | 200 | 89 | 780 | 210 | 320 |
| group: 5,000,000 texts | 2,970 | 1,690 | 490 | 4,250 | 1,720 | 1,890 |
| distinct: uniq | 167 | 55 | 28 | 170 | 60 | 90 |
| distinct: count(distinct) | 159 | 138 | 75 | 170 | 140 | 280 |
| quantiles by key | 310 | 94 | 37 | 390 | 100 | 120 |
| top: ten by number | 84 | 48 | 15 | 100 | 40 | 50 |
| top: ten by text | 223 | 114 | 37 | 240 | 120 | 120 |
| sort: all rows | 856 | 809 | 288 | 1,040 | 820 | 750 |
| text: LIKE | 183 | 152 | 49 | 600 | 140 | 160 |
| text: regular expression | 401 | 473 | 139 | 1,300 | 480 | 490 |
| text: domain and length | 271 | 284 | 80 | 820 | 290 | 290 |
| date: by hour | 108 | 45 | 18 | 290 | 40 | 50 |
| date: parts of a date | 81 | 42 | 17 | 260 | 40 | 40 |
| date: as text | 140 | 96 | 36 | 400 | 90 | 110 |
| join: 1,000,000 rows on the right | 331 | 518 | 209 | 430 | 530 | 560 |
| join: 1,000 rows on the right | 158 | 182 | 52 | 170 | 190 | 180 |
| in: a subquery | 138 | 103 | 35 | 150 | 100 | 110 |
| window: row_number | 353 | 309 | 292 | 370 | 320 | 340 |
| window: running sum | 760 | 505 | 227 | 1,050 | 510 | 560 |
| json: a text | 577 | 915 | 256 | 1,800 | 940 | 920 |
| json: a nested number | 761 | 1,551 | 469 | 2,250 | 1,570 | 1,700 |
| arrays: split and join | 471 | 113 | 68 | 730 | 110 | 170 |
| stream: count and sum | 30 | 23 | 10 | 80 | 20 | 30 |
| stream: last price by symbol | 337 | 260 | 68 | 360 | 260 | 250 |
| stream: windows of a minute | 446 | 143 | 101 | 550 | 150 | 350 |
| insert: 1,000,000 rows | 1,227 | 575 | 535 | 2,410 | 970 | 1,240 |

A thread that merges also writes the rows of streams from their log to the disk.
At 65,000 new rows every 250 ms, this reduced main-thread time per million
rows from 614 ms to 407 ms. The longest pause fell from 52 ms to 20 ms.

## How it was measured

- `conformance/benchmark.ts` makes the data, runs the queries and shows the
  table. The rows are computed from their numbers, so they are the same
  everywhere, and the answers of both servers are compared in every run.
- Data: 5,000,000 events with nine columns in a `MergeTree` table, ordered by
  site and time; 1,000,000 users in another; 2,000,000 rows in a stream. Each
  table has one part when the queries start, and all of it is in the page cache.
- In each round a query runs here, then on Proton with `max_threads = 1`, then
  on Proton with its default, so that other work on the machine slows down all
  three.
- The time of the processor is that of the whole server process in
  `/proc/<pid>/stat`. It counts in steps of 10 ms, so small numbers are rough.
- Machine: 4 virtual processors (Intel Xeon, 2.1 GHz), 15 GB of memory, Linux,
  Node.js 22.24.
- Node.js had its usual limit for the heap, and Proton its usual settings.
- Other programs used about an eighth of one processor just before these numbers
  were taken. CPU contention narrows the difference from Proton’s default settings.
  An earlier version took 6.4 times as long as Proton on an idle machine
  and 3.5 times as long at a load between 7 and 24.
- The server had just been started, and it starts the threads that help only when
  queries have taken half a second. So the first line of the large table is
  without them, and the third has their start in it. All others with a `GROUP BY`
  found them there.
- A long query can start alone and gain threads as they become available. One of 1.0
  seconds took 0.8 then, and one of 1.5 took 1.0, with twice the time of the
  processor or more.
- The insert goes into a table whose parts are merged meanwhile. These merges
  are part of its processor time.

To repeat it with two servers of your own:

```sh
node --experimental-strip-types conformance/benchmark.ts prepare --here=http://localhost:1111 --there=http://localhost:2222
node --experimental-strip-types conformance/benchmark.ts run --rounds=5 --here=… --there=… --here-pid=… --there-pid=… --out=times.json
node --experimental-strip-types conformance/benchmark.ts table --out=times.json
```
