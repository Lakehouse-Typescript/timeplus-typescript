# Performance

How long usual queries take here and on Proton 3.0.33, both asked over HTTP on
the same machine. Times are milliseconds, medians of five runs. These are
numbers of a quiet machine.

| Times as long as Proton | Clock: 1 thread | default | Processor: 1 thread | default |
|---|---:|---:|---:|---:|
| geometric mean | 2.6 | 6.4 | 2.7 | 2.4 |
| least | 1.1 | 1.8 | 1.0 | 1.0 |
| most | 5.4 | 14.2 | 5.8 | 5.8 |

Proton uses as many threads as the machine has processors (4) for one query.
Here one query ran in one thread when this was measured. So the clock shows a
larger distance to the default of Proton than the time of the processor does.
Since then, two threads help with a `GROUP BY` over many rows, which takes about
half as long with them.

| | Clock: here | 1 thread | default | Processor: here | 1 thread | default |
|---|---:|---:|---:|---:|---:|---:|
| scan: count with a filter | 75 | 21 | 10 | 80 | 20 | 20 |
| scan: sum and average | 93 | 40 | 15 | 100 | 40 | 40 |
| scan: three conditions | 214 | 40 | 16 | 230 | 40 | 40 |
| scan: one key of the index | 5 | 3 | 3 | 10 | < 10 | < 10 |
| group: low_cardinality | 180 | 57 | 21 | 190 | 50 | 60 |
| group: 1,000 keys, five functions | 254 | 64 | 25 | 270 | 60 | 70 |
| group: two keys | 158 | 140 | 49 | 160 | 140 | 150 |
| group: 1,000,000 numbers | 652 | 208 | 93 | 780 | 210 | 330 |
| group: 5,000,000 texts | 4,386 | 1,626 | 506 | 5,510 | 1,660 | 1,880 |
| distinct: uniq | 141 | 57 | 30 | 160 | 60 | 90 |
| distinct: count(distinct) | 446 | 150 | 77 | 510 | 150 | 270 |
| quantiles by key | 313 | 96 | 38 | 370 | 100 | 120 |
| top: ten by number | 84 | 48 | 20 | 100 | 50 | 50 |
| top: ten by text | 337 | 119 | 41 | 340 | 120 | 130 |
| sort: all rows | 1,194 | 806 | 254 | 1,320 | 830 | 770 |
| text: LIKE | 361 | 152 | 49 | 370 | 150 | 160 |
| text: regular expression | 1,046 | 485 | 134 | 1,050 | 490 | 490 |
| text: domain and length | 1,193 | 283 | 84 | 1,200 | 280 | 300 |
| date: by hour | 204 | 47 | 18 | 210 | 50 | 60 |
| date: parts of a date | 196 | 43 | 16 | 210 | 40 | 50 |
| date: as text | 315 | 98 | 32 | 320 | 100 | 100 |
| join: 1,000,000 rows on the right | 988 | 551 | 209 | 1,110 | 550 | 580 |
| join: 1,000 rows on the right | 326 | 179 | 55 | 340 | 180 | 180 |
| in: a subquery | 187 | 105 | 37 | 200 | 110 | 110 |
| window: row_number | 672 | 301 | 285 | 700 | 300 | 340 |
| window: running sum | 1,197 | 512 | 224 | 1,350 | 520 | 570 |
| json: a text | 2,527 | 929 | 266 | 2,530 | 930 | 940 |
| json: a nested number | 4,664 | 1,540 | 433 | 4,670 | 1,560 | 1,630 |
| arrays: split and join | 485 | 109 | 55 | 610 | 110 | 150 |
| stream: count and sum | 45 | 23 | 9 | 50 | 20 | 20 |
| stream: last price by symbol | 344 | 262 | 68 | 350 | 260 | 250 |
| stream: windows of a minute | 463 | 147 | 109 | 530 | 150 | 360 |
| insert: 1,000,000 rows | 1,290 | 567 | 545 | 1,770 | 1,310 | 1,470 |

A thread that merges also writes the rows of streams from their log to the disk.
With 65,000 new rows every 250 ms, that takes a third off the main thread (407
ms of its time for a million rows, not 614), and the longest time in which it
does not answer goes from 52 ms to 20 ms.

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
- Other programs used about a fifth of one processor just before and after these
  numbers were taken. On a busy machine the distance to the default of Proton is
  smaller, since it does not get all processors then: with a load between 7 and
  24 it was 3.5 times on the clock and not 6.4.
- The insert goes into a table whose parts are merged meanwhile. These merges
  are part of its processor time.

To repeat it with two servers of your own:

```sh
node --experimental-strip-types conformance/benchmark.ts prepare --here=http://localhost:1111 --there=http://localhost:2222
node --experimental-strip-types conformance/benchmark.ts run --rounds=5 --here=… --there=… --here-pid=… --there-pid=… --out=times.json
node --experimental-strip-types conformance/benchmark.ts table --out=times.json
```
