/** Data to read, right and wrong. The texts are byte strings. */
export interface InputCase {
	readonly format: string;
	readonly structure: string;
	readonly settings?: Readonly<Record<string, string | number>>;
	readonly data: readonly string[];
}

const values = (structure: string, data: readonly string[], settings?: InputCase["settings"]): InputCase => ({
	format: "Values",
	structure,
	data,
	...(settings && { settings }),
});

const noTemplates = { input_format_values_deduce_templates_of_expressions: 0 };
const noExpressions = { input_format_values_interpret_expressions: 0 };
const nullsAreWrong = { input_format_null_as_default: 0 };

const valuesCases: InputCase[] = [
	values("a uint8", ["(300+0),(1+300),(-1),(256)", "(256)", "", " ", ";", "(1)", "\xef\xbb\xbf(1)", "()", "(", ")", "1", "(1", "(1))"]),
	values("a uint8", ["(300+0),(1+300)", "(-1+0),(5)"], noTemplates),
	values("a string", [
		"(to_type_name(1)),(to_type_name(-1)),(to_type_name(1.5)),(to_type_name([1,2])),(to_type_name('a')),(to_type_name((1,'a'))),(to_type_name(NULL))",
		"(to_type_name((1,2))),(to_type_name(('a','b'))),(to_type_name([1,NULL])),(to_type_name([NULL])),(to_type_name([-1])),(to_type_name([1,-1]))",
		"(to_type_name(true)),(to_type_name({'a':1})),(to_type_name([[1]])),(to_type_name(['a','b'])),(to_type_name([1.5,2.5]))",
		"(1),(1+1),(1.50),(NULL),(DEFAULT)",
		"(1),(1+1),(1.50),(NULL),([1,2]),(true)",
		"(DEFAULT),(1+1),(2),(DEFAULT)",
		"(DEFAULT),(1+1),('x'),(DEFAULT),(default)",
		"('a\\'b'),('it''s'),('(('),('\\n\\\\'),(concat('a', ')')),('b')",
		"(upper('a')),(upper('b')),(lower('C')), (upper('d')) (upper('e'))",
		"(/* ' */ 'a'),('b' -- x\n)",
		"(repeat('ab', 3)),(repeat('c', 2)),(format_datetime(to_date('2020-01-02'), '%Y')),(array_string_concat(['a','b'], ','))",
		"('a' 'b')",
		"(a)",
		"('a'), (b), ('c'",
		"(array_map(x -> x + 1, [1,2])),(to_string(array_map(x -> x + 1, [1,2])))",
		"((select 'x')),('y')",
		"(1 in (1,2)),(3 in (1,2))",
		"(nothing_like_this(1))",
		"(array_join([1,2]))",
		"(sum(1))",
	]),
	values(
		"a string",
		["(to_type_name(1)),(to_type_name(-1)),(to_type_name([1,2])),(to_type_name('a'))", "(upper('a')),(upper('b'))"],
		noTemplates,
	),
	values("a nullable(string)", ["(to_type_name(1)),(NULL),(null),(NULL || 'x'),(DEFAULT)", "(null_if('a', 'a')),(null_if('a', 'b'))"]),
	values("a int32", ["(NULL+1),(NULL),(null)", "(NULL+1),(DEFAULT)", "(1), (2 +3 ),( 4 )\n,\n(5)", "(1+1),((select 7))", "(1/0),(1/2)"]),
	values("a int32", ["(1),(NULL+1)", "(1),(NULL)", "(null_if(1,1)),(2)"], nullsAreWrong),
	values("a int32", ["(1),(NULL+1)"], { ...nullsAreWrong, ...noTemplates }),
	values("a int32", ["(1+1),(z)", "(1+1),(to_int32('5')),((select 7))", "(1+1),(2+2)"], noExpressions),
	values("a int32", ["(1+1),(2+2)", "(1),('5')"], { ...noExpressions, ...noTemplates }),
	values("a array(int32)", [
		"([1,NULL]),([1+1,NULL]),(array(1,2)),([])",
		"([1,NULL]),(array(1,2)),([]),([NULL])",
		"([1,2]),([3,'4'])",
		"([1+1,2]),([]),(range(3))",
	]),
	values("a array(int32)", ["([1,NULL])", "([1, 2+2])"], nullsAreWrong),
	values("a array(int32)", ["([1,NULL]),([2+3,1])"], noTemplates),
	values("a tuple(int32, string)", ["((1,NULL)),((1+1,'z')),((1,'a'))", "((1)),(1)", "((1,2,3))", "((1,2)),(('1','2'))"]),
	values("a map(string,int32)", ["({'a':1}),(map_cast('b',2)),({'a':NULL})", "({'a':1}),({}),(map_cast('b',2)),(map_cast('c',3,'d',4))"]),
	values("a int32, b int32", [
		"(1,2),(3)",
		"(1,2),(3,4,5)",
		"(1,2),(3,4",
		"(1,2) (3,4);  ",
		"(1,2) (3,4); (5,6)",
		"(1,2),,(3,4)",
		"(1,2) x",
		"(1,DEFAULT),(DEFAULT,2),(1+1,3),(4,1+1),(5+5,6+6)",
		"(1+1,2),(x,'y')",
		"(1+1,2),('z1',3)",
		"(1+1,2),(1,3",
	]),
	values("a date, b datetime('UTC')", [
		"('2020-01-01','2020-01-01 00:00:00'),(to_date('2020-01-02'), 1),('x', 1)",
		"('2020-01-01','2020-01-01 00:00:00'),(to_date('2020-01-02'), 1),('2020-01-05'::date, to_datetime('2020-01-01 01:02:03', 'UTC'))",
		"(1, '2020-01-01T00:00:00')",
	]),
	values("a decimal(5,2)", ["(1.5),('2.5'),(1+1),(12345.6)", "(1.5),('2.5'),(1+1),(99999+0)", "(1.555),(-1.555)"]),
	values("a enum8('x'=1)", ["('x'),(1),('y')", "(concat('x',''))", "('x'),(2)"]),
	values("a float64", ["(1),(inf),(nan),(1/3),(pi()),(-1.5e3),(+4),(.5)"]),
	values("a bool", ["(true),(1),(false),(1=1),(TRUE),('t')"]),
	values("a uuid, b ipv4", [
		"('61f0c404-5cb3-11e7-907b-a6006ad3dba0','1.2.3.4'),(to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba1'), to_ipv4('4.3.2.1'))",
	]),
	values("a low_cardinality(string)", ["('a'),(upper('b')),('a'),(NULL)"]),
	values("a low_cardinality(nullable(string))", ["('a'),(upper('b')),('a'),(NULL),(null_if('a','a'))"]),
	values("a int256, b decimal(76, 10)", [
		"(123456789012345678901234567890123456789012345, 1.5),(-1+1, 123456789012345678901234567890.123)",
		"('5', '7.5'),(to_int256('99999999999999999999999999999'), 1+1)",
	]),
	values("a fixed_string(3)", ["('abc'),(upper('ab')),('a')", "('abcd')", "(repeat('a', 4))"]),
	values("a datetime64(3, 'UTC')", ["('2020-01-01 00:00:00.123'),(1),(1.5),(to_datetime64('2020-01-01 00:00:00.5', 1, 'UTC'))"]),
	values("a uint8", ["(1),(2+2),(3)"], { max_insert_block_size: 1 }),
];

export const inputCases: readonly InputCase[] = [...valuesCases];
