/** Compares `morton_*` and the functions of places and shapes with a running Proton: `node conformance/numbers-geo.ts [group…]`. */
import "../src/functions/core/index.ts";
import { normalize } from "../src/functions/numbers/geo/polygon/plane.ts";
import { problemOf } from "../src/functions/numbers/geo/polygon/validity.ts";
import "../src/functions/numbers/index.ts";
import { column, constant, FunctionComparer, type Input, randomColumn } from "./functions.ts";
import { pick, random } from "./random-values.ts";

const comparer = new FunctionComparer();
const compare = comparer.compare.bind(comparer);
const rows = 60;
/** How much to compare: `SHARE=0.1` for a quick look. */
const share = Number(process.env.SHARE ?? 1);
const list = <T>(count: number, value: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => value(i));

const unsigned = ["uint8", "uint16", "uint32", "uint64"];
const others = [
	"int8",
	"bool",
	"uint128",
	"float64",
	"string",
	"nullable(uint8)",
	"low_cardinality(uint32)",
	"decimal(9, 2)",
	"date",
	"ipv4",
];
const strange = [
	"string",
	"fixed_string(3)",
	"date",
	"datetime64(3)",
	"uuid",
	"ipv4",
	"array(int8)",
	"enum8('a' = 1)",
	"tuple(uint8, uint8)",
];
const numbers = ["int8", "int64", "int128", "uint8", "uint64", "uint256", "float32", "float64", "bool", "decimal(9, 2)", "decimal(38, 10)"];

/** A place on earth, often on the border of cells, and now and then outside. */
function coordinate(most: number): string {
	const kind = random(10);
	if (kind === 0) return pick(["0", "-0.", "nan", "inf", "-inf", "1e30", "-1e9", "180", "-180", "90", "-90", "181", "-91"]);
	if (kind < 4) return String((random(1 << 12) / (1 << 11) - 1) * most);
	return String((Math.random() * 2 - 1) * most);
}
/** The nearest number that a column of `type` can hold. */
const fit = (type: string, value: number) =>
	String(type === "float32" ? Math.fround(value) : value)
		.replace("Infinity", "inf")
		.replace("NaN", "nan");
const numberOf = (value: string) => Number(value.replace("inf", "Infinity"));
const places = (type: string, most: number, count = rows): Input =>
	column(
		type,
		list(count, () => fit(type, numberOf(coordinate(most)))),
	);

type Place = readonly [number, number];
const written = (places: readonly Place[]) => `[${places.map(([x, y]) => `(${x}, ${y})`).join(", ")}]`;
const turned = <T>(items: readonly T[]) => (random(2) === 0 ? items : [...items].reverse());

/** A ring around a centre, with corners at random distances, on whole numbers if asked for. */
function star(corners: number, [x, y]: Place, radius: number, isWhole: boolean): Place[] {
	const angles = list(corners, () => Math.random() * 2 * Math.PI).sort((a, b) => a - b);
	return angles.map((angle) => {
		const distance = radius * (0.3 + 0.7 * Math.random());
		const place: Place = [x + distance * Math.cos(angle), y + distance * Math.sin(angle)];
		return isWhole ? [Math.round(place[0]), Math.round(place[1])] : place;
	});
}

/** Points in and around a ring, many of them on its corners and edges and on the lines of the grid that Proton puts over it. */
function pointsAround(ring: readonly Place[], count: number): Input {
	const xs = ring.map(([x]) => x);
	const ys = ring.map(([, y]) => y);
	const [left, right, bottom, top] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
	const point = (): Place => {
		const [x1, y1] = pick(ring);
		const [x2, y2] = pick(ring);
		const step = random(9) / 8;
		const kind = random(6);
		if (kind === 0) return [x1, y1];
		if (kind === 1) return [x1 + (x2 - x1) * step, y1 + (y2 - y1) * step];
		if (kind === 2) return [left + ((right - left) * random(9)) / 8, bottom + ((top - bottom) * random(9)) / 8];
		if (kind === 3)
			return [Math.round(left) + random(2 * (right - left + 2)) / 2 - 1, Math.round(bottom) + random(2 * (top - bottom + 2)) / 2 - 1];
		return [left + (right - left) * (1.1 * Math.random() - 0.05), bottom + (top - bottom) * (1.1 * Math.random() - 0.05)];
	};
	return column(
		"tuple(float64, float64)",
		list(count, () => `(${point().join(", ")})`),
	);
}

const groups: Record<string, () => Promise<void>> = {
	async morton() {
		for (let count = 1; count <= 9; count++) {
			const ratios = () => `tuple_cast(${list(count, () => String(1 + random(8))).join(", ")})`;
			for (let round = 0; round < 6; round++) {
				const columns = list(count, () => pick(unsigned)).map((type) => randomColumn(type, rows));
				await compare("morton_encode", columns);
				await compare("morton_encode", [constant(ratios()), ...columns]);
				await compare("morton_decode", [constant(String(count)), randomColumn(pick(unsigned), rows)]);
				await compare("morton_decode", [constant(ratios()), randomColumn("uint64", rows)]);
			}
			await compare("morton_encode", [constant(ratios()), ...list(count, () => "5").map(constant)]);
			await compare("morton_decode", [constant(ratios()), constant("123456789")]);
		}
		for (const type of others) {
			await compare("morton_encode", [randomColumn(type, 5), constant("1")]);
			await compare("morton_encode", [constant("(1, 2)"), constant("1"), randomColumn(type, 5)]);
			if (type === "date" || type === "ipv4") continue;
			await compare("morton_encode", [constant(`(1, 1::${type})`), constant("1"), constant("1")]);
			await compare("morton_decode", [constant("2"), randomColumn(type, 5)]);
			await compare("morton_decode", [constant(`1::${type}`), constant("5")]);
			await compare("morton_decode", [constant(`(2, 1::${type})`), constant("5")]);
		}
		const wrong = ["(0, 1)", "(9, 1)", "(1, 2, 3)", "tuple_cast(1)", "null", "'a'", "(1, null)", "0", "9", "-1", "[1, 2]", "1::dynamic"];
		for (const shape of wrong) {
			await compare("morton_encode", [constant(shape), constant("1"), constant("2")]);
			await compare("morton_decode", [constant(shape), constant("1")]);
		}
		await compare("morton_encode", []);
		await compare("morton_decode", [constant("1")]);
		await compare("morton_decode", [randomColumn("uint8", 3), constant("1")]);
		await compare("morton_encode", [column("tuple(uint8, uint8)", ["(1, 2)", "(3, 4)"]), constant("1"), constant("2")]);
	},

	async geohash() {
		for (const type of ["float32", "float64"]) {
			for (let precision = 0; precision < 14; precision++) {
				await compare("geohash_encode", [places(type, 180), places(type, 90), constant(String(precision))]);
			}
			await compare("geohash_encode", [places(type, 180), places("float64", 90)]);
			await compare("geohash_encode", [constant(`1.5::${type}`), places(type, 90)]);
		}
		for (const sql of ["-1::int8", "300", "2::int128", "300::uint256", "null", "'a'", "2.5", "true", "5::nullable(uint8)", "5::dynamic"]) {
			await compare("geohash_encode", [constant("1.5"), constant("2.5"), constant(sql)]);
			await compare("geohash_encode", [places("float64", 180), places("float64", 90), constant(sql)]);
			await compare("geohash_encode", [constant("1.5"), constant(sql)]);
			await compare("geohash_encode", [constant(sql), constant("1.5")]);
			await compare("geohash_decode", [constant(sql)]);
		}
		await compare("geohash_encode", [constant("1.5"), constant("1.5"), randomColumn("uint8", 3)]);
		await compare("geohash_encode", [constant("1.5"), constant("1.5"), constant("1"), constant("1")]);
		await compare("geohash_encode", [constant("1.5")]);
		const letters = "0123456789bcdefghjkmnpqrstuvwxyz";
		const hash = () =>
			`'${list(random(15), () => (random(20) === 0 ? pick(["a", "Z", "!", "é", "\\0"]) : letters[random(32)]!)).join("")}'`;
		for (const type of ["string", "low_cardinality(string)", "nullable(string)"]) {
			for (let round = 0; round < 10; round++) await compare("geohash_decode", [column(type, list(rows, hash))]);
		}
		for (const width of [1, 5, 12, 20]) await compare("geohash_decode", [column(`fixed_string(${width})`, ["'e'", "'9'", "''"])]);
		for (const type of strange) await compare("geohash_decode", [randomColumn(type, 3)]);
	},

	async geohashes_in_box() {
		const box = (type: string, size: number, precision: string): Input[] => {
			const corners = Array.from({ length: 20 }, () => [coordinate(180), coordinate(90)] as const);
			const near = (from: string) => fit(type, numberOf(from) + (Math.random() * 1.1 - 0.1) * size);
			const same = (from: string) => fit(type, numberOf(from));
			return [
				column(
					type,
					corners.map(([x]) => same(x)),
				),
				column(
					type,
					corners.map(([, y]) => same(y)),
				),
				column(
					type,
					corners.map(([x]) => near(x)),
				),
				column(
					type,
					corners.map(([, y]) => near(y)),
				),
				column(
					"uint8",
					list(20, () => precision),
				),
			];
		};
		for (const type of ["float32", "float64"]) {
			for (let precision = 1; precision < 14; precision++) {
				const size = 1800 / 2 ** (2.5 * Math.min(precision, 12));
				for (let round = 0; round < 4; round++) await compare("geohashes_in_box", box(type, size * Math.random(), String(precision)));
			}
		}
		const whole = ["-180.", "-90.", "180.", "90."].map(constant);
		for (const sql of ["0", "1", "2", "5", "6", "12", "255", "256", "-1", "null", "true", "1.5"]) {
			await compare("geohashes_in_box", [...whole, constant(sql)]);
			await compare("geohashes_in_box", [constant(sql), ...whole]);
		}
		const mixed = ["1::float32", "1::float64", "1::float64", "1::float64"].map(constant);
		await compare("geohashes_in_box", [...mixed, constant("1")]);
		await compare("geohashes_in_box", mixed);
	},

	async distance() {
		for (const name of ["great_circle_angle", "great_circle_distance", "geo_distance"]) {
			for (const type of ["float32", "float64"]) {
				for (let round = 0; round < 30; round++) {
					const inside = (most: number) =>
						column(
							type,
							list(rows, () => fit(type, (Math.random() * 2 - 1) * most)),
						);
					await compare(name, [inside(180), inside(90), inside(180), inside(90)]);
					// Nearly on the other side of the earth.
					const [far, north] = [list(rows, () => Math.random() * 360 - 180), list(rows, () => Math.random() * 180 - 90)];
					const beyond = (value: number) => fit(type, value + (Math.random() - 0.5) * 30);
					const across = [far, north, far.map((x) => (x > 0 ? x - 180 : x + 180)), north.map((y) => -y)];
					await compare(
						name,
						across.map((values) => column(type, values.map(beyond))),
					);
					const xs = list(rows, () => (Math.random() * 2 - 1) * 180);
					const near = xs.map((x) => fit(type, x + (Math.random() * 2 - 1) * 14));
					await compare(name, [
						column(
							type,
							xs.map((x) => fit(type, x)),
						),
						inside(90),
						column(type, near),
						inside(90),
					]);
				}
			}
			for (const type of numbers) {
				const args = list(4, () => pick(numbers)).map((other) =>
					column(
						other,
						list(10, () => String(1 + random(90))),
					),
				);
				args[random(4)] = column(
					type,
					list(10, () => String(random(90))),
				);
				await compare(
					name,
					args.map((arg) => ("type" in arg && arg.type === "bool" ? randomColumn("bool", 10) : arg)),
				);
			}
			for (const type of strange) await compare(name, [randomColumn(type, 2), constant("1"), constant("2"), constant("3")]);
			for (const sql of [
				"null",
				"nan",
				"inf",
				"'a'",
				"1::nullable(float32)",
				"1::dynamic",
				"200",
				"-200",
				"95.5",
				"1000",
				"1e10",
				"1e25",
			]) {
				await compare(name, [constant("1.5"), constant(sql), constant("2"), constant("3")]);
				await compare(name, [constant(sql), constant("3.5"), constant("2"), constant("3")]);
				await compare(name, [constant("50"), constant("1"), constant("2"), constant(sql)]);
			}
			await compare(name, [constant("1")]);
		}
	},

	async ellipses() {
		const small = () => String((random(9) - 4) / 2);
		const ellipse = () => [small(), small(), String(random(6) / 2), String(random(6) / 2)].map((value) => constant(`${value}::float64`));
		for (let round = 0; round < 100; round++) {
			const ellipses = Array.from({ length: 1 + random(3) }, ellipse).flat();
			await compare("point_in_ellipses", [column("float64", list(rows, small)), column("float64", list(rows, small)), ...ellipses]);
			await compare("point_in_ellipses", [constant(`${small()}::float64`), constant(`${small()}::float64`), ...ellipses]);
		}
		for (const sql of [
			"1",
			"null",
			"1::float32",
			"nan",
			"1.5::nullable(float64)",
			"1.5::low_cardinality(float64)",
			"1.5::dynamic",
			"'a'",
		]) {
			await compare("point_in_ellipses", [constant("1."), constant(sql), ...ellipse()]);
			await compare("point_in_ellipses", [constant("1."), constant("1."), ...ellipse().slice(1), constant(sql)]);
		}
		await compare("point_in_ellipses", [randomColumn("float64", 3), constant("1."), ...ellipse()]);
		await compare("point_in_ellipses", [constant("1."), randomColumn("float64", 3), ...ellipse()]);
		await compare("point_in_ellipses", [constant("1."), constant("1."), ...ellipse().slice(1), randomColumn("float64", 3)]);
		for (let count = 0; count < 9; count++) await compare("point_in_ellipses", list(count, () => "1.").map(constant));
	},

	async shapes() {
		const names = ["area", "perimeter"].flatMap((name) => [`polygon_${name}_cartesian`, `polygon_${name}_spherical`]);
		const pairs = ["distance", "intersection", "sym_difference", "union", "within"];
		const all = [
			...names,
			"polygon_convex_hull_cartesian",
			"polygons_equals_cartesian",
			...pairs.flatMap((name) => [`polygons_${name}_cartesian`, `polygons_${name}_spherical`]),
			...["point", "ring", "polygon", "multi_polygon"].map((name) => `read_wkt_${name}`),
			"svg",
			"wkt",
		];
		for (const name of all) {
			await compare(name, []);
			for (const sql of [
				"1",
				"'a'",
				"null",
				"(1., 2.)",
				"[(1., 2.)]",
				"1::dynamic",
				"'a'::low_cardinality(string)",
				"'a'::nullable(string)",
			]) {
				await compare(name, [constant(sql)]);
				await compare(name, [constant(sql), constant("1")]);
				await compare(name, [constant(sql), constant("'a'")]);
			}
			await compare(name, [column("string", ["'a'", "'b'"])]);
			await compare(name, [constant("1"), constant("'a'"), constant("'a'")]);
		}
	},
	/** What is said about polygons that are not valid. */
	async polygon_checks() {
		const count = 500 * share;
		for (let i = 0; i < count; i++) {
			const size = pick([3, 4, 6, 9]);
			const ring = (least: number, corners: number) => list(corners, (): Place => [least + random(size), least + random(size)]);
			const holes = list(random(3), () =>
				random(3) === 0 ? ring(0, 3 + random(2)) : star(3 + random(3), [size / 2, size / 2], size / 4, true),
			);
			const outer = random(2) === 0 ? ring(0, 3 + random(5)) : star(4 + random(30), [0, 0], pick([4, 10, 100]), random(4) > 0);
			const isSquare = random(3) === 0;
			const rings = [
				isSquare
					? ([
							[0, 0],
							[size, 0],
							[size, size],
							[0, size],
						] as Place[])
					: outer,
				...holes,
			].map(turned);
			await compare("point_in_polygon", [constant("(1., 1.)"), constant(`[${rings.map(written).join(", ")}]`)]);
		}
	},
	async polygons() {
		const count = 300 * share;
		for (let i = 0; i < count; i++) {
			const isWhole = random(2) === 0;
			const radius = pick(isWhole ? [4, 8, 16, 100] : [0.001, 1, 5, 180, 1e6]);
			const centre: Place = random(2) === 0 ? [0, 0] : [random(50), random(50)];
			const outer = star(3 + random(12), centre, radius, isWhole);
			const holes = list(random(3), () =>
				star(3 + random(3), [centre[0] + (random(3) - 1) * radius * 0.2, centre[1]], radius * 0.15, isWhole),
			);
			const rings = [outer, ...holes].map(turned);
			const settings = { validate_polygons: random(4) === 0 ? "0" : "1" };
			// Without the check Proton says something about polygons that are not valid too, but nothing that has a meaning.
			if (settings.validate_polygons === "0" && !isValid(rings)) continue;
			await compare("point_in_polygon", [pointsAround(outer, 200), constant(`[${rings.map(written).join(", ")}]`)], { settings });
		}
	},
};

function isValid(rings: readonly (readonly Place[])[]): boolean {
	const [outer, ...holes] = rings.map((ring) => ring.map(([x, y]) => ({ x, y })));
	const polygon = { outer: outer ?? [], holes };
	normalize(polygon);
	return problemOf(polygon) === undefined;
}

const chosen = process.argv.slice(2);
for (const [name, run] of Object.entries(groups)) {
	if (chosen.length > 0 && !chosen.includes(name)) continue;
	console.log(name);
	await run();
}
comparer.report();
