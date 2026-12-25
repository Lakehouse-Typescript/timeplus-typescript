/** Compares `encrypt`, `decrypt` and the like with a running Proton. */
import "../src/functions/hashing/index.ts";
import { column, constant, FunctionComparer, type Input } from "./functions.ts";
import { pick, random } from "./random-values.ts";

const comparer = new FunctionComparer(Number(process.env.SHOW ?? 40));
/** The error number of OpenSSL that Proton shows can be one that an earlier query left behind, so messages are not compared for these. */
const loose = { ignoreMessages: true };

const hexOf = (size: number) => Array.from({ length: size }, () => random(256).toString(16).padStart(2, "0")).join("");
/** Random bytes as SQL. */
const bytes = (size: number) => `unhex('${hexOf(size)}')`;
const texts = (rows: number, size: () => number) =>
	column(
		"string",
		Array.from({ length: rows }, () => bytes(size())),
	);

const plainModes = ["ecb", "cbc", "cfb", "cfb1", "cfb8", "ofb"];
const modes = [...plainModes, "ctr", "gcm"];
const sizes = [16, 24, 32];
const quote = (text: string) => constant(`'${text}'`);

/** Encrypts, and gives what the server made of it back to the function that decrypts. */
async function both(mode: string, size: number, prefix: "mysql" | "", iv: number | undefined, extra: boolean): Promise<void> {
	const cipher = `aes-${size * 8}-${mode}`;
	const encrypt = prefix ? "aes_encrypt_mysql" : "encrypt";
	const decrypts = prefix ? ["aes_decrypt_mysql"] : ["decrypt", "try_decrypt"];
	const text = column(
		"string",
		Array.from({ length: 40 }, (_, i) => bytes(i < 34 ? i : random(3000))),
	);
	const key = random(2) ? constant(bytes(size)) : texts(40, () => size);
	const rest: Input[] = [];
	if (iv !== undefined) rest.push(random(2) ? constant(bytes(iv)) : texts(40, () => iv));
	if (extra) rest.push(texts(40, () => random(40)));
	await comparer.compare(encrypt, [quote(cipher), text, key, ...rest]);
	// The arguments are known to the server only as SQL, so the text is encrypted there.
	const parts = `${[key, ...rest].map((input) => ("sql" in input ? input.sql : input.values[0])).join(", ")}`;
	const secret = ("values" in text ? text.values : []).map((value) => `${encrypt}('${cipher}', ${value}, ${parts})`);
	const given = parts.split(", ").map(constant);
	for (const decrypt of decrypts) {
		await comparer.compare(decrypt, [quote(cipher), column("string", secret), ...given], loose);
		// A wrong key, damaged and cut texts
		await comparer.compare(
			decrypt,
			[quote(cipher), column("string", secret.slice(0, 20)), constant(bytes(size)), ...given.slice(1)],
			loose,
		);
		const damaged = secret.slice(0, 20).map((value) => `concat(${value}, 'x')`);
		await comparer.compare(decrypt, [quote(cipher), column("string", damaged), ...given], loose);
		const cut = secret.slice(3, 20).map((value) => `substring(${value}, 1, ${1 + random(20)})`);
		await comparer.compare(decrypt, [quote(cipher), column("string", cut), ...given], loose);
	}
}

const names = [
	..."aes-128-ccm aes-256-xts aes-192-xts aes-128-ocb aes-128-wrap aes-256-wrap-pad aes-128-cbc-hmac-sha1 aes-192-cbc-hmac-sha1".split(" "),
	..."aes-256-cbc-hmac-sha256 AES-128-ECB aes-128-ECB aes-128-CTR aes-128-gCm aes-128 aes-128-cfb128 aes-512-ecb des-ecb aes-128-xyz aes-".split(
		" ",
	),
	..."aes-128-ecb0 aes-128-cbc-cts aes-128-siv id-aes128-GCM aes128 aes-128-cfb64 aes-128-ecb-x aes-128-gcm-siv".split(" "),
	"",
];
for (const name of ["encrypt", "aes_encrypt_mysql", "decrypt", "try_decrypt", "aes_decrypt_mysql"]) {
	const optionsFor = (cipher: string, iv = 0) => (name.includes("decrypt") || cipher.includes("hmac") || iv > 128 ? loose : {});
	const options = optionsFor("");
	const text = texts(1, () => 32);
	const mode = quote("aes-128-cbc");
	for (const cipher of names) {
		const size = /256/.test(cipher) ? 32 : /192/.test(cipher) ? 24 : 16;
		for (const input of [text, texts(1, () => 33), column("string", ["''"])]) {
			await comparer.compare(name, [quote(cipher), input, constant(bytes(size))], optionsFor(cipher));
			await comparer.compare(name, [quote(cipher), input, constant(bytes(size)), constant(bytes(16))], optionsFor(cipher));
		}
	}
	for (const cipher of ["aes-128-cbc", "aes-192-ctr", "aes-256-gcm", "aes-256-ecb"]) {
		for (const size of [0, 1, 15, 16, 17, 24, 31, 32, 33, 80]) {
			await comparer.compare(name, [quote(cipher), text, constant(bytes(size))], optionsFor(cipher, size));
			await comparer.compare(name, [quote(cipher), text, constant(bytes(size)), constant(bytes(16))], options);
		}
		const key = constant(bytes(Number(cipher.slice(4, 7)) / 8));
		for (const size of [0, 1, 12, 15, 17, 128, 129, 200])
			await comparer.compare(name, [quote(cipher), text, key, constant(bytes(size))], optionsFor(cipher, size));
		await comparer.compare(name, [quote(cipher), text, key, constant(bytes(16)), constant("'more'")], options);
	}
	await comparer.compare(name, [], options);
	await comparer.compare(name, [mode], options);
	await comparer.compare(name, [mode, text, text, text, text, text], options);
	await comparer.compare(name, [mode, column("uint8", ["1"]), text], options);
	await comparer.compare(name, [mode, text, constant("1")], options);
	await comparer.compare(name, [mode, text, constant(bytes(16)), constant("1")], options);
	await comparer.compare(name, [column("string", ["'aes-128-cbc'"]), text, text], options);
	await comparer.compare(name, [mode, column("nullable(string)", [pick(["'abc'", "''"]), "NULL"]), constant(bytes(16))], options);
	await comparer.compare(name, [mode, column("low_cardinality(string)", ["'abc'", "'abc'", "''"]), constant(bytes(16))], options);
	await comparer.compare(name, [mode, column("fixed_string(5)", ["'abc'", "'abc'", "''"]), constant(bytes(16))], options);
	await comparer.compare(name, [mode, constant("'abc'"), constant(bytes(16))], options);
	await comparer.compare(name, [mode, constant("NULL"), constant(bytes(16))], options);
}
for (let round = 0; round < Number(process.env.ROUNDS ?? 2); round++) {
	for (const size of sizes) {
		for (const mode of modes) {
			const ivs = mode === "ecb" ? [undefined] : mode === "gcm" ? [12, 1, 16, 60, 128] : [undefined, 0, 16];
			for (const iv of ivs) for (const extra of mode === "gcm" ? [false, true] : [false]) await both(mode, size, "", iv, extra);
		}
		for (const mode of plainModes) for (const iv of [undefined, 0, 16, 20]) await both(mode, size, "mysql", iv, false);
	}
}

comparer.report();
