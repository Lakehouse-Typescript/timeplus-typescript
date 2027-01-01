# Streaming SQL

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Streams](#streams) · [Time windows](#time-windows) · [When results come](#when-results-come) · [Materialized views](#materialized-views) · [Streams with keys](#streams-with-keys) · [Joins](#joins) · [Millions of keys](#millions-of-keys) · [Look back](#look-back) · [Functions of your own](#functions-of-your-own) · [Look inside](#look-inside)

The SQL is that of Timeplus Proton 3.0.33, and its
[documentation](https://docs.timeplus.com/query-syntax) holds here too. This
page shows the parts that make it a streaming database.

The examples build on each other. Under a query stand the rows that it has
given after the statements below it.

## Streams

A stream is a table that remembers in which order its rows came. Every stream
has a column `_tp_time` with the time of the event, which is the time of the
insert if you give none.

```sql
CREATE STREAM payments
(
	id int64,
	customer string,
	amount decimal(10, 2) DEFAULT 1,
	paid_at datetime64(3, 'UTC')
);

INSERT INTO payments (id, customer, amount, paid_at) VALUES
	(1, 'Ada', 12.50, '2026-01-01 10:00:01'),
	(2, 'Grace', 7, '2026-01-01 10:00:02');
```

A query on a stream waits for new rows. `table(…)` reads the rows that are
stored, and the query ends.

```sql
SELECT customer, amount FROM table(payments) ORDER BY id;
```

```text
customer  amount
Ada       12.5
Grace     7
```

The setting `seek_to` lets a streaming query start earlier: at `'earliest'`, at
a time, or at a time from now such as `'-1h'`.

| Kind of stream | |
|---|---|
| `CREATE STREAM s (…)` | Keeps every row. |
| `… PRIMARY KEY id SETTINGS mode = 'versioned_kv'` | [The newest row of each key counts](#streams-with-keys). |
| `… PRIMARY KEY id SETTINGS mode = 'changelog_kv'` | Rows come with `_tp_delta`: 1 adds a row and -1 takes it back. |
| `CREATE RANDOM STREAM s (…)` | Makes up rows, for trying things out. |
| `CREATE EXTERNAL STREAM s (…) SETTINGS type = 'kafka', …` | Reads and writes a topic of Kafka or [another system](connectors.md). |

`TTL to_datetime(_tp_time) + INTERVAL 7 DAY` in `CREATE STREAM` lets rows go
after a week.

## Time windows

`tumble` cuts time into windows of the same length. A window gives its result
once a row arrives that is later than its end.

```sql live
SELECT window_start, count() AS n, sum(amount) AS total
FROM tumble(payments, paid_at, 5s)
GROUP BY window_start;
```

```sql
INSERT INTO payments (id, customer, amount, paid_at) VALUES
	(3, 'Ada', 10, '2026-01-01 10:00:06'),
	(4, 'Grace', 20, '2026-01-01 10:00:09'),
	(5, 'Ada', 30, '2026-01-01 10:00:11');
```

```text
window_start             n  total
2026-01-01 10:00:05.000  2  30
```

| Window | |
|---|---|
| `tumble(s, at, 5s)` | One after the other, 5 seconds each. |
| `hop(s, at, 1s, 5s)` | 5 seconds long, and a new one starts every second. |
| `session(s, at, 5s)` | Ends after 5 seconds of inactivity. |

Each has the columns `window_start` and `window_end`. The column with the time
can be left out, and is `_tp_time` then.

## When results come

`EMIT` says when a query gives its results.

| | |
|---|---|
| `EMIT PERIODIC 2s` | Every two seconds. The default for unwindowed aggregates. |
| `EMIT ON UPDATE` | As soon as a result changes, and only what has changed. |
| `EMIT ON UPDATE WITH BATCH 100ms` | The same, at most ten times a second. |
| `EMIT AFTER WINDOW CLOSE` | When the window ends. The default for windowed aggregates. |
| `EMIT AFTER WINDOW CLOSE WITH DELAY 2s` | Two seconds later, so that rows can come late. |
| `EMIT TIMEOUT 5s` | Closes the window after five seconds of inactivity. |
| `EMIT CHANGELOG` | Results with `_tp_delta`: -1 takes back an earlier result, 1 gives the new one. |

```sql live
SELECT customer, count() AS n, _tp_delta
FROM payments
GROUP BY customer
EMIT CHANGELOG ON UPDATE;
```

```sql
INSERT INTO payments (id, customer) VALUES (6, 'Ada');
INSERT INTO payments (id, customer) VALUES (7, 'Ada');
```

```text
customer  n  _tp_delta
Ada       1  1
Ada       1  -1
Ada       2  1
```

## Materialized views

A materialized view runs a query in the background and stores its results in a
stream. Other queries follow the view or read it with `table(…)`.

```sql
CREATE MATERIALIZED VIEW spent AS
SELECT customer, sum(amount) AS total
FROM payments
GROUP BY customer
EMIT ON UPDATE;
```

```sql live
SELECT customer, total FROM spent;
```

```sql
INSERT INTO payments (id, customer, amount) VALUES (8, 'Alan', 5);
INSERT INTO payments (id, customer, amount) VALUES (9, 'Alan', 6);
```

```text
customer  total
Alan      5
Alan      11
```

The state of a view is written down in checkpoints. After a restart it goes on
from there. A crash can replay updates since the last checkpoint. Aggregate
state recovers, but the output stream can contain the same update twice.
Use the latest value per group when reading cumulative totals.

A checkpointed view with one native stream source and its own target can
suppress identical replays in the stored history. Add
`SETTINGS deduplicate_view_replay = 1` to the SELECT when creating the view.
The default is off. Choose either `deduplicate_view_replay = 1` or `idempotent_id`.

The key includes the view, checkpoint, source position, output order and a
digest of the projected block. A later input that produces the same total
still gets its own row. Computing the digest costs an extra serialization.
The guard is bounded by `max_idempotent_ids` on the target. Changed block
boundaries, different output or an evicted key can still produce another
row. Live subscribers can observe repeated log entries before the storage
engine filters them. Replay protection is best effort. For exactly-once effects,
make downstream processing idempotent.

`CREATE MATERIALIZED VIEW v INTO target
AS …` writes into a stream of yours or into an external one.

| | |
|---|---|
| `SYSTEM PAUSE MATERIALIZED VIEW v` | Stops it for now. |
| `SYSTEM RESUME MATERIALIZED VIEW v` | Lets it go on. |
| `SYSTEM RECOVER MATERIALIZED VIEW v` | Starts it again after an error. |
| `SELECT * FROM system.stream_metric_log` | What the views have done. |

## Streams with keys

In a stream with the mode `versioned_kv` the newest row of each key counts, for
reading and for joins.

```sql
CREATE STREAM products (id int32, name string, price float64)
PRIMARY KEY id
SETTINGS mode = 'versioned_kv';

INSERT INTO products (id, name, price) VALUES (1, 'pen', 2), (2, 'book', 12);
INSERT INTO products (id, name, price) VALUES (1, 'pen', 3);
SELECT id, name, price FROM table(products) ORDER BY id;
```

```text
id  name  price
1   pen   3
2   book  12
```

## Joins

A join of a stream with a stream that has keys looks up the row that is the
newest when a row comes.

```sql
CREATE STREAM sales (product int32, pieces int32);
```

```sql live
SELECT name, pieces * price AS total
FROM sales
JOIN products ON sales.product = products.id;
```

```sql
INSERT INTO sales (product, pieces) VALUES (1, 10), (2, 1);
```

```text
name  total
pen   30
book  12
```

Two streams join in both directions when rows of one belong to rows of the
other that are close in time. `date_diff_within` says how close, and rows that
are older than that are forgotten.

```sql
CREATE STREAM orders (id int32, item string);
CREATE STREAM shipments (order_id int32, carrier string);
```

```sql live
SELECT orders.item, shipments.carrier
FROM orders
JOIN shipments ON orders.id = shipments.order_id AND date_diff_within(2m);
```

```sql
INSERT INTO orders (id, item) VALUES (1, 'lamp');
INSERT INTO shipments (order_id, carrier) VALUES (1, 'by bike');
```

```text
item  carrier
lamp  by bike
```

| Join | |
|---|---|
| `stream JOIN table(…)`, `stream JOIN` a stream with keys | Looks up rows for each row of the stream. |
| `stream JOIN stream … AND date_diff_within(10s)` | Matches rows that are close in time. |
| `stream ASOF JOIN stream ON … AND a.at >= b.at` | Finds the closest earlier row, such as the price at the time of a trade. |
| `stream LATEST JOIN stream` | Finds the newest row. |

## Millions of keys

A query over a stream has its groups and the rows of its joins in memory. With
hybrid tables only the keys that were used last are in memory, and a server
moves the others to files.

```sql live
SELECT customer, count() AS times FROM payments
GROUP BY customer
EMIT ON UPDATE
SETTINGS default_hash_table = 'hybrid', max_hot_keys = 10000, aggregate_state_ttl_sec = 86400;
```

```sql
INSERT INTO payments (id, customer, amount) VALUES (10, 'Grace', 3);
INSERT INTO payments (id, customer, amount) VALUES (11, 'Grace', 4);
```

```text
customer  times
Grace     1
Grace     2
```

| Setting | |
|---|---|
| `default_hash_table = 'hybrid'` | For `GROUP BY` |
| `default_hash_join = 'hybrid'` | For joins |
| `max_hot_keys` | So many keys stay in memory. It is 100000 if you leave it out. |
| `aggregate_state_ttl_sec`, `join_state_ttl_sec` | Seconds after the last write before a stored key becomes eligible for eviction. After eviction the key starts with fresh state. |

As in Proton, eviction runs during file merges. Keys can remain past their
TTL indefinitely when files stay small enough to skip merging. Browser
queries keep all keys in memory and apply the same eviction rules.

## Look back

`lag` gives an earlier value of the stream, and `lags` gives several. With
`PARTITION BY` every key has its own past.

```sql
CREATE STREAM heat (sensor string, celsius float64);
```

```sql live
SELECT sensor, celsius, celsius - lag(celsius) OVER (PARTITION BY sensor) AS change FROM heat;
```

```sql
INSERT INTO heat (sensor, celsius) VALUES ('roof', 20), ('cellar', 12), ('roof', 21.5), ('cellar', 11);
```

```text
sensor  celsius  change
roof    20       20
roof    21.5     1.5
cellar  12       12
cellar  11       -1
```

`dedup(stream, column, 10s)` lets the first row of each value pass and drops
those that repeat it within ten seconds.

## Functions of your own

A function in SQL is a name for an expression. One in JavaScript gets the
arguments of many rows at once, as arrays, and gives an array back.

```sql
CREATE FUNCTION with_tax AS (net) -> net * 1.2;

CREATE FUNCTION initials(name string) RETURNS string LANGUAGE JAVASCRIPT AS $$
	function initials(names) {
		return names.map((name) => name.split(' ').map((part) => part[0]).join(''));
	}
$$;

SELECT with_tax(10) AS price, initials('Ada Lovelace') AS short;
```

```text
price  short
12     AL
```

An aggregate function has a state for each group:

```sql
CREATE AGGREGATE FUNCTION second_largest(value float64) RETURNS float64 LANGUAGE JAVASCRIPT AS $$
{
	initialize: function () { this.top = [-Infinity, -Infinity]; },
	process: function (values) { this.top = [...this.top, ...values].sort((a, b) => b - a).slice(0, 2); },
	finalize: function () { return this.top[1]; },
	serialize: function () { return JSON.stringify(this.top); },
	deserialize: function (text) { this.top = JSON.parse(text); },
	merge: function (text) { this.process(JSON.parse(text)); }
}
$$;

SELECT second_largest(number::float64) AS second FROM numbers(10);
```

```text
second
8
```

With `LANGUAGE PYTHON` functions run in the Python that is installed next to
Node.js.

## Look inside

| | |
|---|---|
| `EXPLAIN SELECT …` | The steps of a query. |
| `SELECT * FROM system.processes` | What runs right now. |
| `KILL QUERY WHERE query_id = '…'` | Ends a query. |
| `SELECT * FROM system.functions` | All functions, with what they do. |
| `SELECT * FROM system.settings` | All settings, with what they do. |
| `SHOW STREAMS`, `DESCRIBE s`, `SHOW CREATE s` | What there is, and how it was made. |
