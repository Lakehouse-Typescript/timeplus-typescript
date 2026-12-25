/** Writes `src/connectors/kafka/properties-list.ts` from the sources of librdkafka: node scripts/generate-kafka-properties.ts <folder> */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const [folder = "."] = process.argv.slice(2);
const source = readFileSync(`${folder}/src/rdkafka_conf.c`, "utf8");
const headers = readdirSync(`${folder}/src`)
	.filter((name) => name.endsWith(".h"))
	.map((name) =>
		readFileSync(`${folder}/src/${name}`, "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replaceAll("\\\n", " "),
	)
	.join("\n");

/** What Proton's build has left out. */
const missing: Readonly<Record<string, string>> = {
	_UNSUPPORTED_HTTP: "libcurl not available at build time",
	_UNSUPPORTED_OIDC: "OAuth/OIDC depends on libcurl and OpenSSL which were not available at build time",
	_UNSUPPORTED_HTTPS: "HTTPS calls depend on libcurl and OpenSSL which were not available at build time",
	_UNSUPPORTED_GSSAPI: "cyrus-sasl/libsasl2 not available at build time",
};

const text = source
	.slice(source.indexOf("rd_kafka_properties[] = {"), source.indexOf("{0, /* End */}"))
	.replace(/^[\s\S]*?= \{/, "")
	.replace(/\/\*[\s\S]*?\*\//g, "")
	.replace(/^#ifdef _WIN32[\s\S]*?#else([\s\S]*?)#endif/gm, "$1")
	.replace(/^#if.*\n([\s\S]*?)(?:#else[\s\S]*?)?#endif.*$/gm, "$1");

/** Cuts a list at its commas, but not inside of strings and brackets. */
function cut(list: string): string[] {
	const parts: string[] = [];
	let [depth, start, quoted] = [0, 0, false];
	for (let i = 0; i < list.length; i++) {
		const letter = list[i]!;
		if (quoted) {
			if (letter === "\\") i++;
			else if (letter === '"') quoted = false;
		} else if (letter === '"') quoted = true;
		else if ("({".includes(letter)) depth++;
		else if (")}".includes(letter)) depth--;
		else if (letter === "," && depth === 0) {
			parts.push(list.slice(start, i).trim());
			start = i + 1;
		}
	}
	return [...parts, list.slice(start).trim()].filter((part) => part !== "");
}

const inner = (list: string): string => list.slice(list.indexOf("{") + 1, list.lastIndexOf("}"));
const stringOf = (value: string): string => [...value.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, part]) => JSON.parse(`"${part}"`)).join("");

const constants: Readonly<Record<string, number>> = { AF_UNSPEC: 0, AF_INET: 2, AF_INET6: 10, LOG_INFO: 6 };

function numberOf(value: string): number {
	if (value in constants) return constants[value]!;
	const plain = value.replace(/\(int\)|\bINT32_MAX\b|\bINT_MAX\b/g, (word) => (word === "(int)" ? "" : "2147483647")).trim();
	if (/^[-\d.x\sa-fA-F*/+()<]+$/.test(plain)) {
		const result = Number(new Function(`return ${plain}`)());
		return plain.includes("/") ? Math.trunc(result) : result;
	}
	const defined =
		new RegExp(`#define\\s+${plain}\\s+(.*?)(?:/\\*.*)?$`, "m").exec(headers + source)?.[1] ??
		new RegExp(`\\b${plain}\\s*=\\s*([^,/}]+)`).exec(headers + source)?.[1];
	if (defined) return numberOf(defined);
	const members = [...(headers + source).matchAll(/\benum\b[^{;]*\{([^}]*)\}/g)].map(([, body]) => cut(body!));
	for (const list of members) {
		const place = list.findIndex((member) => member.split("=")[0]!.trim() === plain);
		if (place >= 0) return place;
	}
	throw new Error(`Unknown number ${value}`);
}

const rows = cut(text).map((entry) => {
	const fields = cut(inner(entry));
	const named = new Map<string, string>();
	const plain: string[] = [];
	for (const field of fields) {
		const [, name, value] = /^\.(\w+)\s*=\s*([\s\S]*)$/.exec(field) ?? [];
		if (name) named.set(name, value!);
		else if (/^_UNSUPPORTED_/.test(field)) named.set("unsupported", field);
		else plain.push(field);
	}
	const [scopes = "", name = "", type = "", , description = "", ...numbers] = plain;
	const kind = type.replace("_RK_C_", "").toLowerCase();
	// Three numbers follow the description: least, most and default; doubles have names.
	const isAlias = kind === "alias";
	const row: Record<string, unknown> = {
		name: stringOf(name),
		scope: scopes.includes("_RK_TOPIC") ? "topic" : "global",
		kind,
	};
	if (scopes.includes("_RK_HIDDEN")) row.isHidden = true;
	const values = inner(named.get("s2i") ?? "{}");
	if (values) {
		const options = cut(values).flatMap((option) => {
			const [value = "", text = "", reason] = cut(inner(option));
			if (!text.startsWith('"')) return [];
			const number = kind === "str" || kind === "kstr" ? 0 : numberOf(value);
			return [[stringOf(text), number, ...(reason && missing[reason] ? [missing[reason]] : [])]];
		});
		if (options.length > 0) row.options = options;
	}
	if (isAlias) row.of = stringOf(named.get("sdef") ?? "");
	else if (kind === "invalid") row.message = stringOf(description);
	else if (kind === "dbl")
		Object.assign(row, { least: numberOf(named.get("dmin")!), most: numberOf(named.get("dmax")!), value: numberOf(named.get("ddef")!) });
	else if (kind === "int" || kind === "bool") {
		Object.assign(row, kind === "int" && { least: numberOf(numbers[0] ?? "0"), most: numberOf(numbers[1] ?? "0") });
		row.value = numberOf(numbers[2] ?? named.get("vdef") ?? "0");
	} else if (kind === "s2i" || kind === "s2f") row.value = numberOf(named.get("vdef") ?? numbers[2] ?? "0");
	else if (named.has("sdef")) row.value = named.get("sdef")!.startsWith('"') ? stringOf(named.get("sdef")!) : "";
	const reason = missing[named.get("unsupported") ?? ""];
	if (reason) row.unsupported = reason;
	return row;
});

const file = new URL("../src/connectors/kafka/properties-list.ts", import.meta.url).pathname;
writeFileSync(
	file,
	`/** A property of the Kafka client librdkafka. */
export interface KafkaProperty {
	readonly name: string;
	readonly scope: "global" | "topic";
	/** How the text of a value is read: \`s2i\` has one of the options, \`s2f\` a list of them, \`invalid\` is known not to work. */
	readonly kind: "str" | "kstr" | "patlist" | "int" | "dbl" | "bool" | "s2i" | "s2f" | "ptr" | "alias" | "internal" | "invalid";
	/** The default. */
	readonly value?: string | number;
	readonly least?: number;
	readonly most?: number;
	/** Names for numbers, and why some of them are not there in this build. */
	readonly options?: readonly (readonly [name: string, value: number, unsupported?: string])[];
	/** The property that this is another name of. */
	readonly of?: string;
	readonly message?: string;
	readonly unsupported?: string;
	readonly isHidden?: boolean;
}

/** All properties of librdkafka 2.11.0, in its order. Made by scripts/generate-kafka-properties.ts. */
export const kafkaProperties: readonly KafkaProperty[] = [
${rows.map((row) => `\t${JSON.stringify(row)},`).join("\n")}
];
`,
);
execFileSync("npx", ["biome", "format", "--write", file]);
execFileSync("npx", ["biome", "lint", "--write", file]);
