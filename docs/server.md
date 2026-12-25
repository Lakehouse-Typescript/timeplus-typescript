# Server and command line

```sh
npx timeplus-ts server
```

The server keeps its data in `./proton-data` and opens the ports of Proton.
Programs that work with Proton find everything in its place.

It listens to other machines too, and the user `default` has no password. To keep
it to this machine:

```sh
npx timeplus-ts server -- --listen_host=127.0.0.1
```

| Port | | Queries on streams |
|---|---|---|
| 8463 | Native protocol, for `proton client` and the drivers | go on |
| 7587 | Native protocol | read what is there and end |
| 3218 | HTTP: SQL, inserts, REST | go on |
| 8123 | HTTP | read what is there and end |
| 5432 | PostgreSQL protocol, for `psql` and BI tools | go on |
| 9363 | `/metrics` for Prometheus | |

```sh
proton client -q "CREATE STREAM orders (id int32, item string)"

curl http://localhost:3218/proton/v1/ingest/streams/orders \
	-H "content-type: application/json" \
	-d '{"columns": ["id", "item"], "data": [[1, "lamp"], [2, "chair"]]}'

curl http://localhost:8123 -d "SELECT * FROM orders FORMAT JSONEachRow"

PGPASSWORD=pgadmin psql -h localhost -U pgadmin -d default -c "SELECT * FROM table(orders)"
```

## Drivers

The drivers of Proton connect as they do to Proton itself:

| Language | Package | Connects to |
|---|---|---|
| Python | `proton-driver` | 8463 |
| Go | `github.com/timeplus-io/proton-go-driver/v2` | 8463, 7587 |
| Java | `com.timeplus:timeplus-native-jdbc` | 8463 |
| Java | `com.timeplus:proton-jdbc` | 3218, live queries too |
| JavaScript | `@timeplus/proton-javascript-driver` | 3218 |
| JavaScript | `@clickhouse/client` | 8123 |
| Any | PostgreSQL drivers | 5432 |

```python
from proton_driver import client

connection = client.Client(host="localhost", port=8463)
for row in connection.execute_iter("SELECT id, item FROM orders"):
    print(row)
```

## Ports for the database of a program

A program that has a database open can let others use it too.

```ts
import { Timeplus } from "timeplus-typescript";
import { serve } from "timeplus-typescript/server";

const db = await Timeplus.open();
await db.exec("CREATE STREAM orders (id int32, item string)");
const server = await serve(db, { ports: { http: 0 } });

await fetch(`http://localhost:${server.ports.http}`, {
	method: "POST",
	body: "INSERT INTO orders (id, item) VALUES (1, 'lamp')",
});
console.log((await db.query("SELECT id, item FROM table(orders)")).rows);

await server.close();
await db.close();
```

```text
[ { id: 1, item: 'lamp' } ]
```

| Option | |
|---|---|
| `ports` | `tcp`, `http`, `tableTcp`, `tableHttp`, `postgresql` and `prometheus`. The system chooses a free port for 0, and `server.ports` tells which. Without `ports` the first four open with the numbers of Proton. |
| `host` | The address to listen on. It is `127.0.0.1` if you leave it out; `0.0.0.0` lets other machines in. |

The users are those of the database. At first there is `default`, who has no
password and may do everything. `ALTER USER default IDENTIFIED BY '…'` gives
them one.

## Configuration

The server reads the configuration files of Proton, in YAML or XML:

```sh
npx timeplus-ts server --config-file=/etc/proton-server/config.yaml
```

A small one is enough:

```yaml
path: ./data/
listen_host: 127.0.0.1
node:
  tcp: { port: 8463 }
  http: { port: 3218 }
users_config: users.yaml
```

`users.yaml` has the users with a profile and a quota of the name `default`; the
[guide for operation](operation.md#users) shows a whole one.

Single values can stand after `--`, by their path in the file:

```sh
npx timeplus-ts server -- --path=./data --node.tcp.port=9000 --logger.level=warning
```

| Value | |
|---|---|
| `path` | The folder for the data. |
| `listen_host` | The addresses to listen on. |
| `node.tcp.port`, `node.http.port`, `node.table_tcp.port`, `node.table_http.port`, `node.postgresql.port`, `prometheus.port` | The ports. 0 leaves one closed. |
| `users_config` | The file with the users, their passwords, networks and profiles. |
| `settings.global` | Settings that every query starts with. Those of the default profile come before them. Views, alerts, tasks and changes of tables have both. |
| `openSSL.server`, `openSSL.client` | Certificates and keys: for ports with `is_tls_port`, and for connections to other servers. |
| `tmp_path` | The folder for what queries do not keep in memory, such as large sorts, groups and joins, and answers that wait for the end of their query. It is `tmp` in `path` if you leave it out. Files there have no name while they are used, so none stays when the server ends. |
| `query_state_spill_path` | The folder for the keys of streaming queries with `default_hash_table = 'hybrid'` that are not in memory. It is `query_states_spilled` in `path` if you leave it out. Files there have no name either. |
| `max_server_memory_usage` | Bytes that all queries together may take. |
| `shutdown_wait_unfinished` | Seconds that running queries have to end when the server stops. It is 5 if you leave it out. |
| `max_temporary_data_on_disk_size` | The most bytes that all queries together put there. 0 is no limit. |
| `background_pool_size` | The most threads that merge parts and help with a `GROUP BY` over many rows. There are never more than half as many as the machine has cores. With the setting `max_threads = 1` a query does without them. |
| `node.query_threads` | The most of these threads that help with one `GROUP BY`. If you leave it out, all may that are free. 0 is none, and so it is on machines with less than three cores. |
| `python_requirements` | `url` names a `requirements.txt` in S3 whose packages the server installs for functions in Python. It looks every `poll_interval_sec` seconds (300, 0 for only once) whether the file has changed. `index_url` and `extra_index_url` say where `pip` looks. |
| `logger.level` | How much the server tells: from `trace` to `fatal`. |

Without a file, the users are those that Proton comes with: `default` for all,
and `proton` with the password `proton@t+` for administration from the same
machine. `CREATE USER`, `GRANT`, `CREATE ROLE`, `CREATE ROW POLICY`,
`CREATE QUOTA` and `CREATE SETTINGS PROFILE` add to them.

### Keys for S3

External tables and disks in S3 take their keys from `access_key_id` and
`secret_access_key`. With `use_environment_credentials = true` they are those of
the environment (`AWS_ACCESS_KEY_ID`, …), of the container or of the machine;
`~/.aws/credentials` comes last.

With `role_arn` these keys are used to take on a role:

```sql ignore
CREATE EXTERNAL TABLE logs (line string)
SETTINGS type = 's3', region = 'eu-west-1', bucket = 'logs', read_from = '*.txt',
         data_format = 'LineAsString', role_arn = 'arn:aws:iam::123456789012:role/reader'
```

The service STS of the region gives the keys of the role. All queries share them,
and the server renews them two minutes before they end. `role_session_name` says
how the role is called in the logs of Amazon, and the variable
`AWS_ENDPOINT_URL_STS` names another address for STS. Databases of Iceberg, disks
and `python_requirements` take the same two values.

## In a container

This `Dockerfile` makes an image with the server. The first stage has git, which
npm needs to get the code:

```dockerfile
FROM node:24 AS build
WORKDIR /app
RUN npm install github:Lakehouse-Typescript/timeplus-typescript

FROM node:24-slim
COPY --from=build /app /app
WORKDIR /app
RUN mkdir /data && chown node /data
USER node
VOLUME /data
EXPOSE 8463 7587 3218 8123 5432 9363
CMD ["node_modules/.bin/timeplus-ts", "server", "--", "--path=/data"]
```

```sh
docker build -t timeplus-ts .
docker run -d --name timeplus -p 8463:8463 -p 3218:3218 -p 8123:8123 -v timeplus-data:/data timeplus-ts
docker exec timeplus npx timeplus-ts client -q "SELECT version()"
docker stop timeplus
```

`docker stop` lets queries end and writes down what is in memory. The data stays
in the volume.

## The client

```sh
npx timeplus-ts client -q "SELECT count() FROM table(orders)"
npx timeplus-ts client --host db.example.com --user reader --password secret
```

It takes the same options as `proton client`, with a query, with queries from a
file (`--queries-file`), or as a prompt to type into.

## Queries on files, without a server

`local` runs a query in its own process. With `--structure`, what comes in
through the pipe is a table. `auto` finds out its columns.

```sh
npx timeplus-ts local -q "SELECT count() FROM file('events.parquet')"
cat events.csv | npx timeplus-ts local --input-format CSVWithNames --structure auto --table events \
	-q "SELECT kind, count() FROM events GROUP BY kind"
```
