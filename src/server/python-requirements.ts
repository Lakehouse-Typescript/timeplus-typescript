import { encodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { S3Client, type S3Options } from "../connectors/s3/client.ts";
import { awsCredentials } from "../connectors/s3/credentials.ts";
import { parseS3Url } from "../connectors/s3/location.ts";
import type { LocalEngine } from "../engine.ts";
import { PlaceConfig } from "../storage/disks/config.ts";
import { readHeaders } from "../storage/disks/objects/s3-config.ts";
import { asking } from "../storage/external/s3/requests.ts";
import { PythonRequirements } from "../udf/python/requirements.ts";
import type { Configuration } from "./config/node.ts";

/** Reads `python_requirements` in the configuration of a server: which file in S3 names the packages for functions in Python. */

/** Seconds between two looks at the file. */
const USUAL_PAUSE = 300;
const SHORTEST_PAUSE = 5;

function readPause(config: Configuration): number {
	const text = config.string("poll_interval_sec", String(USUAL_PAUSE));
	if (!/^\d+$/.test(text)) throw new DbError("POCO_EXCEPTION", `Syntax error: Not a valid unsigned integer: ${text}`);
	return text === "0" ? 0 : Math.max(Number(text), SHORTEST_PAUSE);
}

/** Without keys in the configuration, those of the environment or the machine are taken. */
function readCredentials(config: Configuration, { web, host, log }: LocalEngine): S3Options["credentials"] {
	if (config.bool("no_sign_request")) return undefined;
	const [accessKey, secretKey] = [config.string("access_key_id"), config.string("secret_access_key")];
	if (accessKey !== "" || secretKey !== "") return { accessKey, secretKey, token: config.string("session_token") || undefined };
	const usesEnvironment = config.bool("use_environment_credentials", true);
	return awsCredentials({ fetch: web!.fetch, host, usesEnvironment, log: (message) => log("debug", "AWSClient", message) });
}

/** The first bytes of an object: all if it has at most `most`, or else a few more. */
async function readStart(client: S3Client, key: string, most: number, signal: AbortSignal): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of await client.open(key, { signal })) {
		chunks.push(chunk);
		size += chunk.length;
		if (size > most) break;
	}
	const start = new Uint8Array(Math.min(size, most + 1));
	let at = 0;
	for (const chunk of chunks) {
		start.set(chunk.subarray(0, start.length - at), at);
		at += chunk.length;
	}
	return start;
}

/** Undefined if the configuration names no such file. */
export function pythonRequirements(whole: Configuration, engine: LocalEngine): PythonRequirements | undefined {
	const config = whole.section("python_requirements");
	const url = config?.string("url") ?? "";
	if (!config || url === "") return undefined;
	const { web, userFunctions } = engine;
	let client: S3Client | undefined;
	const read = async (most: number, signal: AbortSignal): Promise<Uint8Array> => {
		const location = parseS3Url(url);
		const { key } = location;
		const asked = (client ??= new S3Client({
			fetch: web!.fetch,
			location,
			region: config.string("region"),
			credentials: readCredentials(config, engine),
			headers: readHeaders(new PlaceConfig(config.root)),
			retries: 2,
			timeout: 30_000,
		}));
		try {
			return await asking(
				location,
				() => readStart(asked, key, most, signal),
				(reason) => `${reason}: while reading key: ${key}, from bucket: ${asked.bucket}`,
			);
		} catch (error) {
			// The next try is with new keys.
			client = undefined;
			throw error;
		}
	};
	return new PythonRequirements({
		url: encodeUtf8(url),
		read,
		pause: readPause(config),
		indexUrl: encodeUtf8(config.string("index_url")),
		extraIndexUrls: config.list("", "extra_index_url").map(encodeUtf8),
		packages: () => (userFunctions.code.isAvailable("python") ? userFunctions.code.packages : undefined),
		log: (level, message) => engine.log(level, "PythonRequirementsReconciler", message),
	});
}
