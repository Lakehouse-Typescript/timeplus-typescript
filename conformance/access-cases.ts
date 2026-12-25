/**
 * What users do in `access.ts`. Each line is `who: statement`, where `who` can have settings: `name?readonly=1: SELECT 1`. With `@` the
 * statement runs in a session that lasts: `name@session: SET ROLE x`.
 */

export interface Scenario {
	readonly name: string;
	readonly steps: string;
	/** Who tries the statements in `everything` after the steps. */
	readonly triesAll?: string;
}

/** Things that all scenarios have. */
export const setup = `
proton: CREATE DATABASE acl_d
proton: CREATE STREAM acl_d.t(a int, b string)
proton: CREATE STREAM acl_d.t2(a int, b string)
proton: CREATE VIEW acl_d.v AS SELECT a FROM acl_d.t
proton: CREATE MATERIALIZED VIEW acl_d.mv AS SELECT a FROM acl_d.t
proton: CREATE STREAM acl_d.m(a int, b string, c int) ENGINE = Memory
proton: INSERT INTO acl_d.m(a, b, c) VALUES (1, 'x', 10), (2, 'y', 20), (3, 'z', 30)
proton: CREATE USER acl_n
proton: CREATE ROLE acl_role
`;

/** The statements that users with different rights try. */
export const everything = `
select 1
select a from table(acl_d.t)
select count() from table(acl_d.t)
select 1 from table(acl_d.t)
select * from table(acl_d.t)
select a from table(acl_d.v)
select a from table(acl_d.nosuch)
select * from numbers(2)
select * from url('http://localhost:1/', 'CSV', 'a int')
select * from file('x.csv', 'CSV', 'a int')
select * from remote('localhost', acl_d.t)
insert into acl_d.t(a) values (1)
insert into acl_d.t(a, b) values (1, 'x')
insert into acl_d.nosuch(a) values (1)
create stream acl_d.x(a int)
create stream x(a int)
create stream if not exists acl_d.t(a int)
create stream acl_nodb.x(a int)
create view acl_d.x as select 1
create or replace view acl_d.v as select 1
create materialized view acl_d.x as select a from acl_d.t
create materialized view acl_d.x into acl_d.t2 as select a, b from acl_d.t
create stream acl_d.x engine = Memory as select a from acl_d.t
create stream acl_d.x as acl_d.t
create temporary stream x(a int) engine=Memory
create external stream acl_d.x(raw string) settings type='kafka', brokers='localhost:1', topic='x'
create external table acl_d.x settings type='clickhouse', address='localhost:1', table='x'
create database acl_x
create dictionary acl_d.d(a uint64, b string) primary key a source(null()) layout(flat()) lifetime(0)
drop stream acl_d.t
drop view acl_d.v
drop view acl_d.mv
drop stream acl_d.v
drop stream acl_d.nosuch
drop stream if exists acl_d.nosuch
drop database acl_d
drop database acl_nodb
truncate stream acl_d.t
truncate database acl_d
rename stream acl_d.t to acl_d.t3
rename stream acl_d.t to acl_d.t3, acl_d.t2 to acl_d.t4
exchange streams acl_d.t and acl_d.t2
rename database acl_d to acl_e
alter stream acl_d.t add column c int
alter stream acl_d.t drop column b, comment column a 'x'
alter stream acl_d.t delete where a = 1
alter stream acl_d.t modify setting x = 1
alter stream acl_d.t modify ttl _tp_time + interval 1 day
alter stream acl_d.t add index i(a) type minmax
alter stream acl_d.nosuch add column c int
alter view acl_d.mv modify query select 1 as a
alter stream acl_d.t drop partition 1
alter stream acl_d.t update a = 1, b = 'x' where 1
delete from acl_d.t where a = 1
optimize stream acl_d.t
check stream acl_d.t
describe acl_d.t
describe acl_d.nosuch
describe stream acl_d.v
describe (select a from acl_d.t)
describe numbers(3)
show create acl_d.t
show create view acl_d.v
show create database acl_d
show create stream acl_d.nosuch
exists stream acl_d.t
exists database acl_d
exists acl_d.nosuch
use acl_d
use acl_nodb
show databases
show streams
show streams from acl_d
show grants
show grants for acl_n
show grants for proton
show access
show users
show roles
show current roles
show enabled roles
show profiles
show quotas
show quota
show policies
show row policies on acl_d.t
show create user
show create user acl_n
show create user proton
show create role acl_role
show create quota default
show create quota
show create settings profile default
show create row policy p on acl_d.t
show create policies
show privileges
show format schemas
show alerts
show tasks
create user acl_x
create role acl_x
create quota acl_x
create settings profile acl_x
create row policy acl_x on acl_d.t
alter user acl_n identified by 'x'
alter role acl_role settings max_threads = 1
drop user acl_n
drop role acl_role
drop quota acl_x
drop settings profile acl_x
drop row policy acl_x on acl_d.t
grant select on acl_d.t to acl_role
grant acl_role to acl_n
revoke select on acl_d.t from acl_n
revoke acl_role from acl_n
grant none on *.* to acl_n
set role acl_role
set role none
set role all
set role default
set default role none to acl_n
set default role acl_role to acl_n
kill query where query_id = 'x'
kill mutation where 1
kill query where query_id = 'nosuch'
system flush logs
system drop mark cache
system drop dns cache
system reload config
system reload dictionaries
system stop merges
system stop merges acl_d.t
system start listen queries
system pause materialized view acl_d.mv
system pause stream acl_d.t
system sync replica acl_d.t
system set log level 'information'
system reload functions
system shutdown
create function acl_f as (x) -> x + 1
create or replace function acl_f as (x) -> x + 1
drop function acl_f
show create function acl_f
create named collection acl_nc as a = 1
drop named collection acl_nc
create format schema acl_fs as 'x' type Protobuf
drop format schema acl_fs type Protobuf
create disk acl_disk disk(type = 'local', path = '/tmp/acl/')
drop disk acl_disk
create storage policy acl_sp as 'volumes: {}'
drop storage policy acl_sp
drop alert acl_a
drop task acl_t
explain select a from table(acl_d.t)
explain syntax select a from table(acl_d.t)
explain ast select a from table(acl_d.t)
explain pipeline select a from table(acl_d.t)
select dictGet('acl_d.d', 'b', 1)
select dict_get('acl_d.d', 'b', 1)
select demangle('x')
select address_to_line(1)
backup stream acl_d.t to Null
select name from system.databases
select database, name from system.tables where database = 'acl_d'
select name from system.columns where database = 'acl_d'
select name from system.users
select name from system.roles
select count() from system.grants
select count() from system.role_grants
select * from system.current_roles
select * from system.enabled_roles
select name from system.quotas
select count() from system.quota_limits
select count() from system.quota_usage
select count() from system.quotas_usage
select count() from system.row_policies
select name from system.settings_profiles
select count() from system.settings_profile_elements
select count() from system.user_directories
select count() from system.privileges
select number from system.numbers limit 1
select count() from system.one
select count() from system.named_collections
select count() from system.dictionaries
select count() from system.disks
select count() from information_schema.tables
set max_threads = 1
`;

export const scenarios: readonly Scenario[] = [
	{ name: "no rights", steps: "", triesAll: "acl_n" },
	{
		name: "only reading",
		steps: `
proton: CREATE USER acl_r SETTINGS readonly = 1
proton: GRANT ALL ON *.* TO acl_r WITH GRANT OPTION`,
		triesAll: "acl_r",
	},
	{
		name: "rights for some columns",
		steps: `
proton: CREATE USER acl_c
proton: GRANT SELECT(a), INSERT(a), ALTER ADD COLUMN(c) ON acl_d.t TO acl_c
proton: GRANT SHOW TABLES ON acl_d.t2 TO acl_c
proton: GRANT SELECT(b) ON acl_d.m TO acl_c`,
		triesAll: "acl_c",
	},
	{
		name: "rights for some tables",
		steps: `
proton: CREATE USER acl_s
proton: GRANT SELECT, INSERT ON acl_d.t TO acl_s WITH GRANT OPTION
proton: GRANT SELECT ON acl_d.v TO acl_s
proton: GRANT CREATE TABLE ON acl_d.* TO acl_s
proton: GRANT SHOW USERS, SHOW ROLES, KILL QUERY ON *.* TO acl_s`,
		triesAll: "acl_s",
	},
	{
		name: "dropping",
		steps: `
proton: CREATE USER acl_a
acl_a: DROP DATABASE acl_nodb
acl_a: DROP DATABASE acl_d
proton: GRANT DROP DATABASE ON acl_d.* TO acl_a
acl_a: DROP DATABASE acl_d
proton: CREATE DATABASE acl_x
proton: CREATE STREAM acl_x.m1(a int) ENGINE = Memory
proton: GRANT DROP DATABASE ON acl_x.* TO acl_a
acl_a: DROP DATABASE acl_x CASCADE
acl_a: DROP VIEW acl_d.t
acl_a: DROP STREAM acl_d.v
proton: GRANT DROP VIEW ON acl_d.* TO acl_a
acl_a: DROP STREAM acl_d.v
acl_a: DROP STREAM acl_d.m
acl_a: TRUNCATE STREAM acl_d.mv
acl_a: TRUNCATE STREAM acl_d.m
acl_a: DETACH STREAM acl_d.m
acl_a: DETACH STREAM acl_d.t
proton: GRANT DROP TABLE, TRUNCATE ON *.* TO acl_a
acl_a: TRUNCATE STREAM acl_d.m
acl_a: DROP DATABASE acl_x CASCADE`,
	},
	{
		name: "users",
		steps: `
proton: CREATE USER acl_a
proton: CREATE USER acl_a
proton: CREATE USER IF NOT EXISTS acl_a HOST LOCAL
proton: SHOW CREATE USER acl_a
proton: CREATE USER OR REPLACE acl_a HOST LOCAL
proton: SHOW CREATE USER acl_a
proton: CREATE USER acl_b IDENTIFIED BY 'secret' HOST IP '10.0.0.0/8', IP '::1', NAME 'a.b', REGEXP '.*\\.x', LIKE '%.y' DEFAULT DATABASE acl_d
proton: SHOW CREATE USER acl_b
proton: CREATE USER acl_e IDENTIFIED WITH plaintext_password BY 'secret', acl_f
proton: CREATE USER acl_e, acl_f IDENTIFIED WITH plaintext_password BY 'secret'
proton: CREATE USER acl_g@'%.x.com', acl_h@localhost DEFAULT ROLE NONE GRANTEES NONE
proton: SHOW CREATE USER acl_e, acl_f
proton: SHOW CREATE USER \`acl_g@%.x.com\`, \`acl_h@localhost\`
proton: ALTER USER acl_a RENAME TO acl_b
proton: ALTER USER acl_a RENAME TO acl_a2
proton: ALTER USER acl_a HOST ANY
proton: ALTER USER IF EXISTS acl_a HOST ANY
proton: ALTER USER acl_a2 ADD HOST NAME 'q', DROP HOST LOCAL
proton: SHOW CREATE USER acl_a2
proton: ALTER USER acl_a2 DEFAULT ROLE acl_role
proton: ALTER USER acl_a2 DEFAULT ROLE nosuch
proton: GRANT acl_role TO acl_a2
proton: ALTER USER acl_a2 DEFAULT ROLE acl_role
proton: SHOW CREATE USER acl_a2
proton: ALTER USER acl_a2 DEFAULT ROLE ALL EXCEPT acl_role
proton: SHOW CREATE USER acl_a2
proton: CREATE USER acl_i DEFAULT ROLE acl_role
proton: SHOW CREATE USER acl_i
proton: CREATE USER acl_j GRANTEES acl_a2, acl_role EXCEPT acl_role
proton: SHOW CREATE USER acl_j
proton: ALTER USER acl_j GRANTEES ANY EXCEPT acl_j
proton: SHOW CREATE USER acl_j
proton: CREATE USER acl_k GRANTEES acl_k
proton: SHOW CREATE USER acl_k
proton: CREATE USER acl_l SETTINGS max_threads = 3 MIN 1 MAX 5 CONST, max_memory_usage = 1000 WRITABLE, PROFILE 'default'
proton: SHOW CREATE USER acl_l
proton: CREATE USER acl_o SETTINGS nosuch = 3
proton: CREATE USER acl_o SETTINGS PROFILE 'nosuch'
proton: CREATE USER acl_o SETTINGS max_threads = 3 CHANGEABLE_IN_READONLY
proton: CREATE USER acl_o SETTINGS max_threads = 'x'
proton: ALTER USER acl_l SETTINGS NONE
proton: SHOW CREATE USER acl_l
proton: ALTER USER acl_a2, acl_nosuch HOST NONE
proton: SHOW CREATE USER acl_a2
proton: ALTER USER acl_l, default HOST ANY
proton: ALTER USER acl_l, default HOST LOCAL
proton: ALTER USER IF EXISTS default HOST NONE
proton: DROP USER default
proton: DROP USER IF EXISTS default
proton: DROP USER acl_l, acl_nosuch
proton: DROP USER acl_l
proton: DROP USER IF EXISTS acl_l
proton: DROP USER acl_l
proton: CREATE USER default
proton: ALTER USER default HOST LOCAL
proton: DROP USER default
proton: SHOW CREATE USER nosuch
proton: SHOW USERS
proton: SELECT * EXCEPT id FROM system.users WHERE name LIKE 'acl%' ORDER BY name
proton: SHOW CREATE USERS acl_a2, acl_j
proton: SHOW CREATE USER
proton: DROP ROLE acl_role
proton: SHOW CREATE USER acl_a2
proton: SHOW GRANTS FOR acl_a2`,
	},
	{
		name: "roles",
		steps: `
proton: CREATE USER acl_a, acl_b
proton: CREATE ROLE acl_r1, acl_r2, acl_r3
proton: CREATE ROLE acl_r1
proton: CREATE ROLE IF NOT EXISTS acl_r1
proton: CREATE ROLE acl_r4 SETTINGS max_threads = 7, PROFILE 'default'
proton: SHOW CREATE ROLE acl_r4
proton: ALTER ROLE acl_r4 RENAME TO acl_r5 SETTINGS max_threads = 8 READONLY
proton: SHOW CREATE ROLE acl_r5
proton: SHOW CREATE ROLE acl_r4
proton: GRANT SELECT ON acl_d.m TO acl_r1
proton: GRANT INSERT ON acl_d.m TO acl_r2
proton: GRANT acl_r2 TO acl_r1 WITH ADMIN OPTION
proton: GRANT acl_r1, acl_r3 TO acl_a
proton: SHOW GRANTS FOR acl_a
proton: SHOW GRANTS FOR acl_r1
proton: SHOW GRANTS FOR acl_a, acl_r1, acl_r2
proton: SELECT * FROM system.role_grants WHERE user_name LIKE 'acl%' OR role_name LIKE 'acl%' ORDER BY user_name, role_name, granted_role_name
acl_a: SELECT * FROM system.current_roles ORDER BY role_name
acl_a: SELECT * FROM system.enabled_roles ORDER BY role_name
acl_a: SHOW CURRENT ROLES
acl_a: SHOW ENABLED ROLES
acl_a: SHOW GRANTS
acl_a: SHOW GRANTS FOR acl_r1
acl_a: SHOW GRANTS FOR acl_r2
acl_a: SHOW GRANTS FOR acl_r5
acl_a: SELECT array_sort(current_roles()), array_sort(enabled_roles()), array_sort(default_roles())
acl_a: SELECT a FROM acl_d.m ORDER BY a
acl_a: INSERT INTO acl_d.m(a) VALUES (4)
acl_a: GRANT acl_r2 TO acl_b
acl_a: GRANT acl_r1 TO acl_b
acl_a: GRANT acl_r5 TO acl_b
acl_a: REVOKE acl_r2 FROM acl_b
acl_a: REVOKE acl_r1 FROM acl_b
acl_a: REVOKE acl_r3 FROM acl_a
acl_a: SET ROLE acl_r3
acl_a@s: SET ROLE acl_r3
acl_a@s: SHOW CURRENT ROLES
acl_a@s: SELECT a FROM acl_d.m ORDER BY a
acl_a@s: SET ROLE acl_r5
acl_a@s: SET ROLE nosuch
acl_a@s: SET ROLE ALL EXCEPT acl_r3
acl_a@s: SHOW CURRENT ROLES
acl_a@s: SHOW ENABLED ROLES
acl_a@s: SET ROLE NONE
acl_a@s: SHOW CURRENT ROLES
acl_a@s: SELECT a FROM acl_d.m ORDER BY a
acl_a@s: SET ROLE DEFAULT
acl_a@s: SHOW CURRENT ROLES
acl_a@s: SET ROLE ALL
acl_a@s: SHOW CURRENT ROLES
acl_a: SET DEFAULT ROLE acl_r3 TO acl_a
proton: SET DEFAULT ROLE acl_r3 TO acl_a
proton: SET DEFAULT ROLE acl_r5 TO acl_a
proton: SET DEFAULT ROLE acl_r3 TO acl_r1
acl_a: SHOW CURRENT ROLES
acl_a@s: SHOW CURRENT ROLES
acl_a@t: SHOW CURRENT ROLES
proton: SHOW CREATE USER acl_a
proton: SET DEFAULT ROLE ALL EXCEPT acl_r3 TO acl_a, acl_b
proton: SHOW CREATE USER acl_a, acl_b
proton: SET DEFAULT ROLE NONE TO acl_a
acl_a: SHOW CURRENT ROLES
proton: REVOKE ADMIN OPTION FOR acl_r2 FROM acl_r1
proton: SHOW GRANTS FOR acl_r1
proton: REVOKE ALL FROM acl_a
proton: REVOKE acl_r3 FROM acl_a
proton: SHOW GRANTS FOR acl_a
proton: GRANT acl_r2 TO acl_a WITH REPLACE OPTION
proton: SHOW GRANTS FOR acl_a
proton: GRANT acl_r1 TO acl_r2
proton: SHOW GRANTS FOR acl_r2
acl_a@u: SET ROLE ALL
acl_a@u: SHOW ENABLED ROLES
acl_a@u: SELECT a FROM acl_d.m ORDER BY a
proton: SHOW CREATE ROLES acl_r1, acl_r2
proton: DROP ROLE acl_r1, acl_r2, acl_r3
proton: SHOW GRANTS FOR acl_a
proton: SHOW ROLES
acl_a@u: SHOW ENABLED ROLES
acl_a@u: SELECT a FROM acl_d.m ORDER BY a`,
	},
	{
		name: "grants",
		steps: `
proton: CREATE USER acl_a, acl_b
proton: GRANT SELECT ON *.* TO acl_a
proton: SHOW GRANTS FOR acl_a
proton: REVOKE SELECT ON acl_d.* FROM acl_a
proton: SHOW GRANTS FOR acl_a
proton: GRANT SELECT ON acl_d.m TO acl_a WITH GRANT OPTION
proton: REVOKE SELECT(b, c) ON acl_d.m FROM acl_a
proton: SHOW GRANTS FOR acl_a
proton: SELECT * FROM system.grants WHERE user_name = 'acl_a'
acl_a: SELECT a FROM acl_d.m ORDER BY a
acl_a: SELECT * FROM acl_d.m ORDER BY a
acl_a: SELECT a, b FROM acl_d.m ORDER BY a
acl_a: SELECT count() FROM acl_d.m
acl_a: SELECT count() FROM acl_d.t2
acl_a: SELECT a FROM acl_d.m WHERE b = 'x'
acl_a: SELECT a FROM acl_d.m PREWHERE c = 10
acl_a: SELECT COLUMNS('a') FROM acl_d.m ORDER BY a
acl_a: SELECT x.a FROM acl_d.m AS x INNER JOIN acl_d.m AS y ON x.a = y.c
acl_a: GRANT SELECT(a) ON acl_d.m TO acl_b
acl_a: GRANT SELECT ON acl_d.m TO acl_b
acl_a: GRANT SELECT(b) ON acl_d.m TO acl_b
acl_a: GRANT SELECT(a), INSERT(a) ON acl_d.m TO acl_b
acl_a: GRANT SELECT ON *.* TO acl_b
acl_b: SELECT a FROM acl_d.m ORDER BY a
acl_a: REVOKE SELECT ON acl_d.m FROM acl_b
acl_a: REVOKE ALL ON acl_d.m FROM acl_b
acl_a: REVOKE ALL ON *.* FROM acl_b
proton: SHOW GRANTS FOR acl_b
proton: GRANT ALL ON acl_d.* TO acl_a WITH GRANT OPTION
proton: SHOW GRANTS FOR acl_a
proton: REVOKE GRANT OPTION FOR SELECT ON acl_d.* FROM acl_a
proton: SHOW GRANTS FOR acl_a
acl_a: GRANT SELECT ON acl_d.m TO acl_b
acl_a: GRANT INSERT ON acl_d.m TO acl_b
proton: GRANT CREATE TABLE, DROP TABLE ON acl_d.* TO acl_a WITH REPLACE OPTION
proton: SHOW GRANTS FOR acl_a
proton: GRANT NONE ON *.* TO acl_a
proton: SHOW GRANTS FOR acl_a
proton: GRANT NONE ON *.* TO acl_a WITH REPLACE OPTION
proton: SHOW GRANTS FOR acl_a
proton: GRANT SELECT(a), SELECT(b), INSERT, ALTER ON acl_d.m TO acl_a, acl_b
proton: SHOW GRANTS FOR acl_a, acl_b
proton: GRANT SHOW DATABASES, dictGet, KILL QUERY, SOURCES, INTROSPECTION ON *.* TO acl_a
proton: GRANT KILL QUERY ON acl_d.* TO acl_a
proton: GRANT SELECT(a) ON acl_d.* TO acl_a
proton: GRANT CREATE DATABASE ON acl_d.m TO acl_a
proton: GRANT ALTER USER ON acl_d.m TO acl_a
proton: SHOW GRANTS FOR acl_a
proton: REVOKE ALTER DELETE ON acl_d.m FROM acl_a
proton: SHOW GRANTS FOR acl_a
proton: GRANT SELECT ON acl_d.m TO nosuch
proton: GRANT SELECT ON acl_d.m TO default
proton: REVOKE SELECT ON *.* FROM default
proton: GRANT SELECT ON m TO acl_b
proton: GRANT SELECT ON * TO acl_b
proton: SHOW GRANTS FOR acl_b
proton: GRANT SELECT ON acl_d.m TO CURRENT_USER
proton: SHOW GRANTS FOR ALL EXCEPT default, local_api_user, local_api_role
proton: ALTER USER acl_a GRANTEES ANY EXCEPT acl_b
proton: GRANT SELECT ON acl_d.m TO acl_a WITH GRANT OPTION
acl_a: GRANT SELECT ON acl_d.m TO acl_b
acl_a: REVOKE SELECT ON acl_d.m FROM acl_b
acl_a: GRANT SELECT ON acl_d.m TO acl_role
acl_a: SHOW GRANTS FOR acl_role
acl_a: SHOW GRANTS FOR ALL
acl_a: SHOW GRANTS FOR acl_a, acl_b
proton: REVOKE ALL ON *.* FROM ALL EXCEPT default, proton, pgadmin, system, neutron, local_api_user, local_api_role
proton: SHOW GRANTS FOR acl_a, acl_b
proton: DROP USER acl_a
acl_a: SELECT 1`,
	},
	{
		name: "row policies",
		steps: `
proton: CREATE USER acl_a, acl_b
proton: GRANT SELECT ON acl_d.* TO acl_a, acl_b
proton: GRANT acl_role TO acl_b
proton: CREATE ROW POLICY acl_p1 ON acl_d.m USING a > 1 TO acl_a
proton: CREATE ROW POLICY acl_p1 ON acl_d.m USING a > 1 TO acl_a
proton: CREATE POLICY acl_p2, acl_p3 ON acl_d.m AS restrictive FOR SELECT USING c < 30 TO acl_role
proton: SHOW CREATE ROW POLICY acl_p1 ON acl_d.m
proton: SHOW CREATE POLICY acl_p2, acl_p3 ON acl_d.m
proton: SHOW CREATE POLICIES ON acl_d.m
proton: SHOW CREATE POLICIES acl_p1
proton: SHOW POLICIES
proton: SHOW POLICIES acl_p2
proton: SHOW POLICIES ON acl_d.m
proton: SHOW POLICIES ON acl_d.*
proton: SHOW CREATE ROW POLICY nosuch ON acl_d.m
proton: SELECT * EXCEPT id FROM system.row_policies ORDER BY name
proton: SELECT * FROM acl_d.m ORDER BY a
acl_a: SELECT * FROM acl_d.m ORDER BY a
acl_b: SELECT * FROM acl_d.m ORDER BY a
acl_n: SELECT * FROM acl_d.m ORDER BY a
acl_a: SELECT count() FROM acl_d.m
acl_a: SELECT b FROM acl_d.m WHERE c > 0 ORDER BY b
acl_a: SELECT b FROM acl_d.m PREWHERE c > 20 ORDER BY b
acl_a: SELECT count(), sum(a) FROM acl_d.m WHERE a = 1
acl_a: EXPLAIN SELECT b FROM acl_d.m WHERE c > 0
acl_a: EXPLAIN actions = 1 SELECT b FROM acl_d.m
acl_a: SELECT x.a, y.c FROM acl_d.m AS x INNER JOIN acl_d.m AS y ON x.a = y.a ORDER BY x.a
proton: ALTER ROW POLICY acl_p2 ON acl_d.m USING c < 20 AS permissive TO acl_role, acl_a
proton: SHOW CREATE POLICIES ON acl_d.m
acl_a: SELECT * FROM acl_d.m ORDER BY a
acl_b: SELECT * FROM acl_d.m ORDER BY a
proton: ALTER ROW POLICY acl_p1 ON acl_d.m RENAME TO acl_p4
proton: ALTER ROW POLICY acl_p4 ON acl_d.m USING NONE
proton: SHOW CREATE POLICY acl_p4 ON acl_d.m
proton: ALTER ROW POLICY acl_p4 ON acl_d.m USING a = 3 TO ALL EXCEPT acl_b
proton: SHOW CREATE POLICY acl_p4 ON acl_d.m
acl_a: SELECT * FROM acl_d.m ORDER BY a
proton: SELECT * FROM acl_d.m ORDER BY a
proton: CREATE ROW POLICY acl_p5 ON acl_d.m USING nosuch = 3 TO acl_b
acl_b: SELECT * FROM acl_d.m ORDER BY a
proton: DROP ROW POLICY acl_p5 ON acl_d.m
proton: CREATE ROW POLICY acl_p6 ON m USING 1
proton: SHOW CREATE ROW POLICY acl_p6 ON m
proton: DROP ROW POLICY acl_p6 ON m
proton: DROP ROW POLICY IF EXISTS acl_p6 ON m
proton: DROP ROW POLICY acl_p6 ON m
proton: CREATE ROW POLICY acl_p1 ON acl_d.t2, acl_d.v USING 1 TO acl_a
proton: SHOW POLICIES
proton: DROP POLICY acl_p1 ON acl_d.t2, acl_d.v
proton: DROP POLICY acl_p2, acl_p3, acl_p4 ON acl_d.m
acl_a: SELECT * FROM acl_d.m ORDER BY a`,
	},
	{
		name: "policies of stored rows",
		steps: `
proton: CREATE USER acl_a SETTINGS max_threads = 1
proton: CREATE STREAM acl_d.g(a int, b string, c int) ENGINE = MergeTree ORDER BY a PARTITION BY c % 2
proton: INSERT INTO acl_d.g(a, b, c) SELECT number, to_string(number), number % 10 FROM numbers(1000)
proton: INSERT INTO acl_d.t(a, b) VALUES (1, 'x'), (2, 'y'), (3, 'z')
proton: CREATE VIEW acl_d.gv AS SELECT a, c FROM acl_d.g
proton: GRANT SELECT, INSERT, CREATE TEMPORARY TABLE ON *.* TO acl_a
proton: CREATE ROW POLICY acl_p1 ON acl_d.g, acl_d.t2 USING c = 1 TO acl_a
proton: CREATE ROW POLICY acl_p4 ON acl_d.t USING a > 1 TO acl_a
acl_a: SELECT count() FROM acl_d.g
acl_a: SELECT count() FROM acl_d.g WHERE c % 2 = 1
acl_a: SELECT count() FROM acl_d.g WHERE a < 100
acl_a: SELECT count() FROM acl_d.g PREWHERE a < 100
acl_a: SELECT count() FROM acl_d.g PREWHERE a < 100 WHERE c > 0
acl_a: SELECT count() FROM acl_d.g WHERE c = 2
acl_a: SELECT count(), min(a), max(a) FROM acl_d.g
acl_a: SELECT min(a), max(a), min(c % 2) FROM acl_d.g
acl_a: SELECT a FROM acl_d.g ORDER BY a LIMIT 3
acl_a: SELECT a FROM acl_d.g LIMIT 3
acl_a: SELECT a, b FROM acl_d.g ORDER BY a DESC LIMIT 2
acl_a: SELECT DISTINCT c FROM acl_d.g
acl_a: SELECT c, count() FROM acl_d.g GROUP BY c
acl_a: SELECT count() FROM acl_d.g FINAL
acl_a: SELECT count() FROM (SELECT * FROM acl_d.g)
acl_a: SELECT count() FROM acl_d.gv
acl_a: SELECT count() FROM numbers(1000) WHERE number IN (SELECT a FROM acl_d.g)
acl_a: SELECT count() FROM numbers(1000) AS n INNER JOIN acl_d.g AS g ON n.number = g.a
acl_a: SELECT count() FROM numbers(1000) AS n LEFT JOIN acl_d.g AS g ON n.number = g.a WHERE g.b != ''
acl_a: SELECT count() FROM acl_d.g AS x INNER JOIN acl_d.g AS y ON x.c = y.c WHERE y.a = 1
acl_a: SELECT (SELECT count() FROM acl_d.g)
acl_a: WITH x AS (SELECT * FROM acl_d.g) SELECT count() FROM x
acl_a: SELECT _part != '', count() FROM acl_d.g GROUP BY 1
acl_a: SELECT count() FROM merge('acl_d', '^g$')
acl_a: SELECT count() FROM table(acl_d.t)
acl_a: SELECT a, b FROM table(acl_d.t) ORDER BY a
acl_a: SELECT a FROM acl_d.t WHERE _tp_time > earliest_ts() LIMIT 1
acl_a: EXPLAIN SELECT count() FROM acl_d.g
acl_a: EXPLAIN SELECT b FROM acl_d.g WHERE a < 10
acl_a: EXPLAIN SELECT b FROM acl_d.g PREWHERE a < 10
acl_a: EXPLAIN SELECT a FROM table(acl_d.t)
acl_a: EXPLAIN SELECT a FROM acl_d.t
acl_a: EXPLAIN SYNTAX SELECT b FROM acl_d.g WHERE a < 10
acl_a: INSERT INTO acl_d.m(a, b, c) SELECT a, b, c FROM acl_d.g
proton: SELECT count(), max(c) FROM acl_d.m
proton: SELECT count() FROM acl_d.g
proton: SELECT count() FROM table(acl_d.t)
proton: CREATE ROW POLICY acl_p3 ON acl_d.g USING 0 AS RESTRICTIVE TO acl_a
acl_a: SELECT count() FROM acl_d.g
acl_a: SELECT count(), sum(a) FROM acl_d.gv`,
	},
	{
		name: "quotas",
		steps: `
proton: CREATE USER acl_a, acl_b
proton: GRANT SELECT, INSERT ON acl_d.m TO acl_a, acl_b
proton: CREATE QUOTA acl_q1 FOR INTERVAL 100 year MAX queries = 4 TO acl_a
proton: CREATE QUOTA acl_q1 TO acl_a
proton: SHOW CREATE QUOTA acl_q1
proton: CREATE QUOTA acl_q2 KEYED BY client_key, user_name FOR RANDOMIZED INTERVAL 2 week MAX query_selects = 3, errors = 5, FOR INTERVAL 90 minute TRACKING ONLY
proton: SHOW CREATE QUOTA acl_q2
proton: CREATE QUOTA acl_q3 KEYED BY ip_address FOR INTERVAL 1 month MAX result_rows = 1000, read_bytes = 5e6, execution_time = 1.5, FOR INTERVAL 1 second NO LIMITS
proton: SHOW CREATE QUOTA acl_q3
proton: ALTER QUOTA acl_q3 RENAME TO acl_q4 NOT KEYED FOR INTERVAL 1 month MAX read_rows = 0
proton: SHOW CREATE QUOTA acl_q4
proton: ALTER QUOTA acl_q4 FOR INTERVAL 1 month NO LIMITS
proton: SHOW CREATE QUOTA acl_q4
proton: SELECT * EXCEPT id FROM system.quotas ORDER BY name
proton: SELECT * FROM system.quota_limits ORDER BY quota_name, duration
proton: SHOW QUOTAS
acl_a: SELECT 1
acl_a: SELECT nosuch
acl_a: SHOW GRANTS
acl_a: SELECT 3
proton: SELECT quota_name, quota_key, duration, queries, max_queries, query_selects, max_query_selects, query_inserts, errors, max_errors, result_rows, read_rows, written_bytes FROM system.quotas_usage WHERE quota_name = 'acl_q1'
acl_a: SHOW CURRENT QUOTA
acl_a: SELECT 4
acl_a: SELECT 5
acl_a: SELECT 6
acl_a: SHOW GRANTS
proton: ALTER QUOTA acl_q1 FOR INTERVAL 100 year MAX queries = 100, result_rows = 20, errors = 5
acl_a: SELECT 7
acl_a: SELECT number FROM numbers(30)
proton: SELECT quota_name, queries, max_queries, query_selects, errors, result_rows, max_result_rows FROM system.quotas_usage WHERE quota_name = 'acl_q1'
acl_a: SELECT 8
proton: ALTER QUOTA acl_q1 FOR INTERVAL 100 year MAX queries = 100, read_rows = 50
acl_a: SELECT 9
acl_a: SELECT count() FROM numbers(100)
acl_a: SELECT 10
proton: ALTER QUOTA acl_q1 FOR INTERVAL 100 year MAX written_bytes = 20
acl_a: INSERT INTO acl_d.m(a) VALUES (5)
acl_a: INSERT INTO acl_d.m(a) VALUES (6)
acl_a: INSERT INTO acl_d.m(a) VALUES (7)
acl_a: SELECT count() FROM acl_d.m
proton: ALTER QUOTA acl_q1 TO acl_b
acl_a: SELECT 11
proton: CREATE QUOTA acl_q5 KEYED BY client_key FOR INTERVAL 1 hour MAX queries = 100 TO acl_n
acl_n: SELECT 1
acl_n?quota_key=k: SELECT 1
acl_n: SELECT 'proton' AS a FROM system.one
proton: SELECT quota_name, quota_key, queries FROM system.quotas_usage WHERE quota_name = 'acl_q5'
proton: DROP QUOTA acl_q1, acl_q2, acl_q4, acl_q5
proton: DROP QUOTA IF EXISTS acl_q1
proton: DROP QUOTA acl_q1
proton: DROP QUOTA default`,
	},
	{
		name: "settings profiles",
		steps: `
proton: CREATE USER acl_a, acl_b
proton: CREATE SETTINGS PROFILE acl_p1 SETTINGS max_threads = 4 MIN 2 MAX 8, max_memory_usage = '1G' TO acl_a
proton: CREATE SETTINGS PROFILE acl_p1
proton: CREATE PROFILE IF NOT EXISTS acl_p1
proton: SHOW CREATE SETTINGS PROFILE acl_p1
proton: CREATE SETTINGS PROFILE acl_p2 SETTINGS join_algorithm = 'hash' CONST, max_execution_time MAX 5, INHERIT acl_p1, INHERIT 'default' TO acl_role
proton: SHOW CREATE PROFILE acl_p2
proton: CREATE SETTINGS PROFILE acl_p3 SETTINGS max_threadz = 1
proton: CREATE SETTINGS PROFILE acl_p3 SETTINGS INHERIT nosuch
proton: CREATE SETTINGS PROFILE acl_p3 SETTINGS max_threads = 'a'
proton: CREATE SETTINGS PROFILE acl_p3 SETTINGS readonly = 2 TO ALL EXCEPT proton, default, acl_a, acl_b, acl_n
proton: SHOW CREATE PROFILE acl_p3
proton: SELECT * EXCEPT id FROM system.settings_profiles ORDER BY name
proton: SELECT * FROM system.settings_profile_elements WHERE profile_name LIKE 'acl%' ORDER BY profile_name, index
proton: SHOW SETTINGS PROFILES
acl_a: SELECT name, value, changed, min, max, readonly FROM system.settings WHERE name IN ('max_threads', 'max_memory_usage', 'join_algorithm')
acl_a: SELECT get_setting('max_threads'), current_profiles(), enabled_profiles(), default_profiles()
acl_a: SELECT 1 SETTINGS max_threads = 1
acl_a: SELECT 1 SETTINGS max_threads = 9
acl_a: SELECT 1 SETTINGS max_threads = 8
acl_a: SELECT 1 SETTINGS max_threadz = 8
acl_a?max_threads=9: SELECT 1
acl_a@s: SET max_threads = 9
acl_a@s: SET max_threads = 7
acl_a@s: SELECT get_setting('max_threads')
acl_a@s: SET profile = 'acl_p2'
acl_a@s: SELECT get_setting('max_threads'), current_profiles(), enabled_profiles()
acl_a@s: SET join_algorithm = 'full_sorting_merge'
acl_a@s: SET max_execution_time = 6
acl_a@s: SET max_execution_time = 5
acl_a@s: SET profile = 'nosuch'
proton: ALTER SETTINGS PROFILE acl_p1 SETTINGS max_threads = 5
proton: SHOW CREATE PROFILE acl_p1
acl_a: SELECT get_setting('max_threads')
acl_a: SELECT 1 SETTINGS max_threads = 9
proton: ALTER USER acl_a SETTINGS max_threads = 6 MAX 6
acl_a: SELECT get_setting('max_threads')
acl_a: SELECT 1 SETTINGS max_threads = 9
proton: GRANT acl_role TO acl_b
acl_b: SELECT get_setting('max_threads'), get_setting('join_algorithm'), current_profiles(), enabled_profiles()
acl_b: SELECT 1 SETTINGS join_algorithm = 'grace_hash'
proton: ALTER USER acl_b SETTINGS readonly = 1
acl_b: SELECT 1 SETTINGS max_threads = 3
acl_b@s: SET max_threads = 3
acl_b: CREATE STREAM acl_d.z(a int)
proton: ALTER USER acl_b SETTINGS readonly = 2
acl_b: SELECT 1 SETTINGS max_threads = 3
acl_b: SELECT 1 SETTINGS readonly = 0
proton: ALTER USER acl_b SETTINGS allow_ddl = 0
proton: GRANT CREATE TABLE, DROP TABLE ON acl_d.* TO acl_b
acl_b: CREATE STREAM acl_d.z(a int)
acl_b?allow_ddl=1: CREATE STREAM acl_d.z(a int)
proton: ALTER SETTINGS PROFILE acl_p1 RENAME TO acl_p4
proton: SHOW CREATE PROFILE acl_p2
proton: DROP SETTINGS PROFILE acl_p4
proton: SHOW CREATE PROFILE acl_p2
proton: SELECT * FROM system.settings_profile_elements WHERE profile_name LIKE 'acl%' ORDER BY profile_name, index
proton: DROP SETTINGS PROFILE default
proton: DROP PROFILE acl_p2, acl_p3
acl_b: SELECT get_setting('max_threads') > 0, current_profiles(), enabled_profiles()`,
	},
	{
		name: "access of everything",
		steps: `
proton: CREATE USER acl_a IDENTIFIED BY 'secret'
proton: CREATE QUOTA acl_q TO acl_a
proton: CREATE ROW POLICY acl_p ON acl_d.m USING 1 TO acl_a
proton: CREATE PROFILE acl_p TO acl_role
proton: SHOW ACCESS
proton: SHOW PRIVILEGES
proton: SHOW GRANTS
proton: SHOW GRANTS FOR default
proton: SELECT * EXCEPT id FROM system.users ORDER BY name
proton: SELECT * FROM system.grants ORDER BY user_name, role_name
proton: SELECT name, type, precedence FROM system.user_directories`,
	},
];

/** All that the scenarios make. */
export const cleanup = `
proton: DROP DATABASE IF EXISTS acl_d CASCADE
proton: DROP DATABASE IF EXISTS acl_x CASCADE
proton: DROP ROW POLICY IF EXISTS acl_p1, acl_p2, acl_p3, acl_p4, acl_p5, acl_p ON acl_d.m
proton: DROP ROW POLICY IF EXISTS acl_p1 ON acl_d.t2, acl_d.v, acl_d.g
proton: DROP ROW POLICY IF EXISTS acl_p3 ON acl_d.g
proton: DROP ROW POLICY IF EXISTS acl_p4 ON acl_d.t
proton: DROP ROW POLICY IF EXISTS acl_p6 ON m
proton: DROP ROW POLICY IF EXISTS acl_x ON acl_d.t
proton: DROP USER IF EXISTS default, acl_a, acl_a2, acl_b, acl_c, acl_e, acl_f, \`acl_g@%.x.com\`, \`acl_h@localhost\`, acl_i, acl_j, acl_k, acl_l, acl_n, acl_o, acl_r, acl_s, acl_x
proton: DROP ROLE IF EXISTS acl_role, acl_r1, acl_r2, acl_r3, acl_r4, acl_r5, acl_x
proton: DROP QUOTA IF EXISTS acl_q, acl_q1, acl_q2, acl_q3, acl_q4, acl_q5, acl_x
proton: DROP SETTINGS PROFILE IF EXISTS acl_p, acl_p1, acl_p2, acl_p3, acl_p4, acl_x
`;
