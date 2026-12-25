# Performance

How long usual queries take here and on Proton 3.0.33, both asked over HTTP on
the same machine. Times are milliseconds, medians of five runs.

| Times as long as Proton | Clock: 1 thread | default | Processor: 1 thread | default |
|---|---:|---:|---:|---:|
| geometric mean | 2.6 | 3.5 | 2.8 | 2.4 |
| least | 1.2 | 1.6 | 1.0 | 1.0 |
| most | 5.9 | 8.3 | 8.0 | 5.0 |

Proton uses as many threads as the machine has processors (4) for one query.
Here one query runs in one thread. So the clock shows a larger distance to the
default of Proton than the time of the processor does.

| | Clock: here | 1 thread | default | Processor: here | 1 thread | default |
|---|---:|---:|---:|---:|---:|---:|
| scan: count with a filter | 106 | 40 | 31 | 80 | 20 | 20 |
| scan: sum and average | 160 | 64 | 48 | 100 | 40 | 40 |
| scan: three conditions | 267 | 67 | 45 | 240 | 30 | 50 |
| scan: one key of the index | 7 | 5 | 5 | 10 | < 10 | < 10 |
| group: low_cardinality | 215 | 64 | 50 | 190 | 50 | 60 |
| group: 1,000 keys, five functions | 338 | 83 | 66 | 270 | 60 | 70 |
| group: two keys | 166 | 141 | 64 | 160 | 140 | 150 |
| group: 1,000,000 numbers | 890 | 242 | 183 | 1,020 | 230 | 400 |
| group: 5,000,000 texts | 4,730 | 1,725 | 570 | 5,720 | 1,750 | 1,930 |
| distinct: uniq | 211 | 87 | 69 | 150 | 60 | 100 |
| distinct: count(distinct) | 652 | 262 | 220 | 580 | 170 | 300 |
| quantiles by key | 487 | 149 | 139 | 420 | 100 | 130 |
| top: ten by number | 121 | 80 | 54 | 100 | 50 | 50 |
| top: ten by text | 410 | 149 | 105 | 380 | 120 | 130 |
| sort: all rows | 2,161 | 1,168 | 1,183 | 1,570 | 830 | 820 |
| text: LIKE | 415 | 160 | 80 | 410 | 150 | 210 |
| text: regular expression | 1,028 | 517 | 264 | 1,000 | 490 | 500 |
| text: domain and length | 1,294 | 360 | 195 | 1,190 | 300 | 300 |
| date: by hour | 443 | 75 | 82 | 240 | 50 | 60 |
| date: parts of a date | 393 | 104 | 89 | 250 | 50 | 50 |
| date: as text | 727 | 233 | 190 | 350 | 110 | 130 |
| join: 1,000,000 rows on the right | 1,577 | 657 | 411 | 1,400 | 590 | 600 |
| join: 1,000 rows on the right | 377 | 206 | 97 | 340 | 180 | 190 |
| in: a subquery | 454 | 208 | 155 | 260 | 120 | 140 |
| window: row_number | 1,215 | 588 | 745 | 810 | 380 | 400 |
| window: running sum | 2,539 | 1,070 | 1,098 | 1,520 | 570 | 630 |
| json: a text | 2,618 | 985 | 539 | 2,510 | 940 | 970 |
| json: a nested number | 5,078 | 1,650 | 825 | 4,760 | 1,540 | 1,660 |
| arrays: split and join | 841 | 171 | 208 | 670 | 120 | 170 |
| stream: count and sum | 67 | 40 | 25 | 50 | 30 | 20 |
| stream: last price by symbol | 535 | 399 | 246 | 390 | 270 | 260 |
| stream: windows of a minute | 741 | 268 | 279 | 490 | 150 | 240 |
| insert: 1,000,000 rows | 5,302 | 2,127 | 2,818 | 3,000 | 1,230 | 1,520 |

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
- The machine was not idle: the load was between 7 and 24 while these numbers
  were taken. That makes the clock slower for both sides, and single rows differ
  by up to a third between two measurements.
- The insert goes into a table whose parts are merged meanwhile. These merges
  are part of its processor time.

To repeat it with two servers of your own:

```sh
node --experimental-strip-types conformance/benchmark.ts prepare --here=http://localhost:1111 --there=http://localhost:2222
node --experimental-strip-types conformance/benchmark.ts run --rounds=5 --here=… --there=… --here-pid=… --there-pid=… --out=times.json
node --experimental-strip-types conformance/benchmark.ts table --out=times.json
```
