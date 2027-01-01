# Other systems

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

A stream or a table can stand for data that lives in another system. You query
it with SQL, join it with your streams, and let a materialized view move rows
from one system to another. The rows stay where they are.

| System | Read | Write | How |
|---|---|---|---|
| [Kafka, Redpanda](#kafka) | live and stored | yes | `EXTERNAL STREAM`, `type = 'kafka'` or `'redpanda'` |
| [Pulsar](#pulsar) | live and stored | yes | `EXTERNAL STREAM`, `type = 'pulsar'` |
| [NATS JetStream](#nats-jetstream) | live and stored | yes | `EXTERNAL STREAM`, `type = 'nats_jetstream'` |
| [Another Proton or Timeplus](#another-server-of-this-kind) | live and stored | yes | `EXTERNAL STREAM`, `type = 'timeplus'` |
| [Services with an HTTP address](#http) | | yes | `EXTERNAL STREAM`, `type = 'http'` |
| [Your own code in Python](#python) | live and stored | yes | `EXTERNAL STREAM`, `type = 'python'` |
| [ClickHouse](#databases) | stored | yes | `EXTERNAL TABLE`, `type = 'clickhouse'` |
| [MySQL, PostgreSQL](#databases) | stored | yes | `EXTERNAL TABLE`, or a whole `DATABASE` |
| [MongoDB](#mongodb) | stored | yes | `EXTERNAL TABLE`, `type = 'mongodb'` |
| [Files in S3](#files-in-s3) | stored | yes | `EXTERNAL TABLE`, `type = 's3'` |
| [Iceberg](#iceberg) | stored | yes | `DATABASE`, `type = 'iceberg'` |

They work on the server and in programs with Node.js.

## Kafka

```sql ignore
CREATE EXTERNAL STREAM orders_topic (id int64, customer string, amount float64)
SETTINGS type = 'kafka', brokers = 'localhost:9092', topic = 'orders',
         data_format = 'JSONEachRow';
```

A query waits for new messages. With `seek_to = 'earliest'` it starts at the
first one that Kafka still has, and `table(…)` reads what is there and ends.

```sql ignore
SELECT customer, amount FROM orders_topic SETTINGS seek_to = 'earliest';

SELECT customer, sum(amount) FROM table(orders_topic) GROUP BY customer;
```

Each message also has these columns:

| Column | |
|---|---|
| `_tp_time` | Time of the message |
| `_tp_shard`, `_tp_sn` | Partition and offset |
| `_tp_message_key` | Key, as text |
| `_tp_message_headers` | Headers, as `map(string, string)` |

To keep the messages, let a materialized view copy them. It remembers its place
in every partition and goes on from there after a restart.

```sql ignore
CREATE STREAM orders (id int64, customer string, amount float64);

CREATE MATERIALIZED VIEW orders_from_kafka INTO orders AS
SELECT id, customer, amount, _tp_time FROM orders_topic
SETTINGS seek_to = 'earliest';
```

### Write

`INSERT` sends messages, and so does a view into an external stream. A column
`_tp_message_key` becomes the key of the message and `_tp_message_headers` its
headers.

```sql ignore
CREATE EXTERNAL STREAM totals_topic (customer string, total float64, _tp_message_key string)
SETTINGS type = 'kafka', brokers = 'localhost:9092', topic = 'totals',
         data_format = 'JSONEachRow';

INSERT INTO totals_topic (customer, total, _tp_message_key) VALUES ('Ada', 46.5, 'Ada');
```

With `one_message_per_row = true` each row is a message of its own; that is so
by itself if the stream has a column for the key, the headers or the time. The key
chooses the partition. In a stream without a column for it, an expression can do
that, such as `sharding_expr = 'weak_hash32(customer)'`.

### Formats

`data_format` says how a message is written: `JSONEachRow`, `CSV`, `TSV`, `Avro`,
`ProtobufSingle` and the other formats of Proton. A stream with one column of
type `string` takes the message as it is:

```sql ignore
CREATE EXTERNAL STREAM raw_orders (raw string)
SETTINGS type = 'kafka', brokers = 'localhost:9092', topic = 'orders';

SELECT raw:customer AS customer, raw:amount::float64 AS amount FROM table(raw_orders);
```

`Avro` and `ProtobufSingle` find their schemas in a registry with
`kafka_schema_registry_url = 'http://localhost:8081'`.

### Encryption and login

| Setting | |
|---|---|
| `security_protocol` | `'plaintext'`, `'SSL'`, `'SASL_PLAINTEXT'` or `'SASL_SSL'` |
| `sasl_mechanism` | `'PLAIN'`, `'SCRAM-SHA-256'`, `'SCRAM-SHA-512'`, or `'AWS_MSK_IAM'` for Amazon MSK |
| `username`, `password` | For the first three |
| `ssl_ca_cert_file`, `ssl_ca_pem` | The certificate that signs those of the brokers, as a file or as text |
| `properties` | Properties of librdkafka: `'fetch.min.bytes=1000;client.id=orders'` |

## Pulsar

```sql ignore
CREATE EXTERNAL STREAM readings (device string, value float64)
SETTINGS type = 'pulsar', service_url = 'pulsar://localhost:6650',
         topic = 'persistent://public/default/readings', data_format = 'JSONEachRow';
```

`jwt` is the token for the login, and `pulsar+ssl://` encrypts the connection.

## NATS JetStream

```sql ignore
CREATE EXTERNAL STREAM metrics (host string, load float64)
SETTINGS type = 'nats_jetstream', url = 'nats://localhost:4222',
         stream_name = 'METRICS', subject = 'metrics.*', data_format = 'JSONEachRow';
```

The column `_nats_subject` has the subject of each message. Log in with
`nats_username` and `nats_password`, `nats_token`, `nats_nkey_seed` or
`nats_creds_file`.

## Another server of this kind

```sql ignore
CREATE EXTERNAL STREAM orders_there
SETTINGS type = 'timeplus', hosts = 'localhost:8463', stream = 'orders',
         user = 'proton', password = 'proton@t+';
```

The columns come from the other server, which can be Timeplus Proton itself.
Queries wait for its new rows, and `INSERT` writes to it.

## HTTP

Rows go out as the bodies of requests, for example to a webhook:

```sql ignore
CREATE EXTERNAL STREAM alerts_out (text string)
SETTINGS type = 'http', url = 'https://hooks.example.com/alerts',
         data_format = 'JSONEachRow', http_header_X_Source = 'orders';
```

`write_method`, `compression_method`, `username` and `password` change the
requests. A setting `http_header_X_Source` sends the header `X-Source`.

## Databases

ClickHouse, MySQL and PostgreSQL say themselves which columns a table has:

```sql ignore
CREATE EXTERNAL TABLE customers
SETTINGS type = 'mysql', address = 'localhost:3306', database = 'shop',
         table = 'customers', user = 'reader', password = 'secret';
```

It joins with a stream like a table of your own:

```sql ignore
SELECT o.id, c.city FROM orders AS o JOIN customers AS c ON o.customer = c.name;
```

| Setting | |
|---|---|
| `type` | `'clickhouse'`, `'mysql'` or `'postgresql'` |
| `address` | Host and port, such as `'localhost:9000'`, `'localhost:3306'`, `'localhost:5432'` |
| `table` | The name there, if it is another one than here |
| `secure` | ClickHouse: `true` encrypts the connection |
| `replace_query`, `on_duplicate_clause` | MySQL: what an insert does with a key that is there already |
| `schema`, `on_conflict` | PostgreSQL: the schema, and the same as above, such as `'ON CONFLICT DO NOTHING'` |

A database shows all tables of MySQL or PostgreSQL at once:

```sql ignore
CREATE DATABASE shop
SETTINGS type = 'mysql', address = 'localhost:3306', database = 'shop',
         user = 'reader', password = 'secret';

SELECT count() FROM shop.customers;
```

### MongoDB

Name the columns that you want to see:

```sql ignore
CREATE EXTERNAL TABLE students (name string, grade float32)
SETTINGS type = 'mongodb', uri = 'mongodb://localhost:27017/school', collection = 'students';
```

## Files in S3

```sql ignore
CREATE EXTERNAL TABLE visits (day date, page string, visitors uint32)
SETTINGS type = 's3', region = 'eu-west-1', bucket = 'reports',
         read_from = 'visits/*.parquet', write_to = 'visits/new.parquet';
```

`endpoint = 'http://localhost:9000'` is for other stores that speak S3, such as
MinIO. `data_format` and `compression_method` come from the names of the files.
`PARTITION BY` writes one file for each value, with `{_partition_id}` in
`write_to`. The [keys](server.md#keys-for-s3) stand in the settings, in the
environment, or belong to the machine.

## Iceberg

A database stands for a REST catalog of Apache Iceberg with its files in S3:

```sql ignore
CREATE DATABASE lake
SETTINGS type = 'iceberg', catalog_uri = 'http://localhost:8181', warehouse = 's3://lake/warehouse',
         storage_endpoint = 'http://localhost:9000/lake', credential = 'key:secret';

CREATE STREAM lake.orders (id int64, customer string, amount float64);

INSERT INTO lake.orders (id, customer, amount) VALUES (1, 'Ada', 46.5);

SELECT * FROM lake.orders;
```

A materialized view `INTO lake.orders` fills the table from a stream.

## Python

Two functions make any library of Python a source and a target: one gives rows,
the other takes the columns of the rows that are written.

```sql ignore
CREATE EXTERNAL STREAM countdown (n int32) AS $$
def countdown():
    for n in (3, 2, 1):
        yield n
$$ SETTINGS type = 'python';

SELECT n FROM countdown;
```

`read_function_name` and `write_function_name` name the functions if they are
called otherwise than the stream. [Functions of your
own](sql.md#functions-of-your-own) shows Python in queries.

## Passwords in one place

A named collection keeps what several streams and tables share. `GRANT` decides
who may use it, and the definition of a table names only the collection:

```sql ignore
CREATE NAMED COLLECTION shop_login AS address = 'localhost:3306', user = 'reader', password = 'secret';

CREATE EXTERNAL TABLE products
SETTINGS type = 'mysql', named_collection = 'shop_login', database = 'shop', table = 'products';
```

`config_file` names a file with lines such as `password = secret` for the same
purpose. The log of queries and the list of those that run show `[HIDDEN]` in the
place of passwords and keys.
