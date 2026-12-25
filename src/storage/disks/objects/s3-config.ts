import { bytesToString, stringToBytes } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import { digest, md5 } from "../../../common/hash/digest.ts";
import { formatReadableSize } from "../../../common/readable.ts";
import { S3Client, S3Error, type S3Headers, type S3Options } from "../../../connectors/s3/client.ts";
import { awsCredentials, roleCredentials, usualWindow } from "../../../connectors/s3/credentials.ts";
import { parseS3Url, regionOf } from "../../../connectors/s3/location.ts";
import type { UploadOptions } from "../../../connectors/s3/upload.ts";
import type { PlaceConfig } from "../config.ts";
import type { DiskPlace } from "../types.ts";
import { S3Storage } from "./s3-storage.ts";

/** Reads what a configuration says about a disk in S3. */

const MiB = 2 ** 20;
const GiB = 2 ** 30;

const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);
const invalid = (message: string): DbError => new DbError("INVALID_SETTING_VALUE", message);

function checkLimit(name: string, value: number, limit: number, isLeast = false): void {
	if (isLeast ? value >= limit : value <= limit) return;
	const [given, allowed] = [value, limit].map(formatReadableSize);
	throw invalid(`Setting ${name} has invalid value ${given} which is ${isLeast ? "less" : "grater"} than the s3 API limit ${allowed}`);
}

/** How large objects are cut into parts. */
function readUpload(config: PlaceConfig): UploadOptions {
	const size = (name: string, otherwise: number): number => config.size(`s3_${name}`, otherwise);
	const exact = size("strict_upload_part_size", 0);
	const least = size("min_upload_part_size", 16 * MiB);
	const most = size("max_upload_part_size", 5 * GiB);
	const factor = size("upload_part_size_multiply_factor", 2);
	const threshold = size("upload_part_size_multiply_parts_count_threshold", 1000);
	const parallel = size("max_inflight_parts_for_one_file", 20);
	const mostParts = size("max_part_number", 10_000);
	const atOnce = size("max_single_part_upload_size", 32 * MiB);
	const copied = size("max_single_operation_copy_size", 5 * GiB);
	const storageClass = config.string("s3_storage_class").toUpperCase();
	if (exact > 0) checkLimit("strict_upload_part_size", exact, 5 * MiB, true);
	checkLimit("min_upload_part_size", least, 5 * MiB, true);
	checkLimit("max_upload_part_size", most, 5 * GiB);
	checkLimit("max_single_part_upload_size", atOnce, 5 * GiB);
	checkLimit("max_single_operation_copy_size", copied, 5 * GiB);
	if (most < least) {
		const [mostText, leastText] = [most, least].map(formatReadableSize);
		throw invalid(`Setting max_upload_part_size (${mostText}) can't be less than setting min_upload_part_size ${leastText}`);
	}
	if (factor === 0) throw invalid("Setting upload_part_size_multiply_factor cannot be zero");
	if (threshold === 0) throw invalid("Setting upload_part_size_multiply_parts_count_threshold cannot be zero");
	if (mostParts === 0) throw invalid("Setting max_part_number cannot be zero");
	checkLimit("max_part_number", mostParts, 10_000);
	if (!["", "STANDARD", "INTELLIGENT_TIERING"].includes(storageClass)) {
		throw invalid(`Setting storage_class has invalid value ${storageClass} which only supports STANDARD and INTELLIGENT_TIERING`);
	}
	return {
		mostAtOnce: atOnce,
		partSize: exact || least,
		mostPartSize: exact || most,
		growsBy: exact ? 1 : factor,
		growsAfter: threshold,
		parallel: Math.min(parallel || 4, 4),
		...(storageClass !== "" && { headers: [["x-amz-storage-class", storageClass]] }),
	};
}

function decodeKey(text: string): Uint8Array {
	try {
		return stringToBytes(atob(text));
	} catch {
		throw wrong("server_side_encryption_customer_key_base64 is not Base64");
	}
}

/** Headers for all requests: those of the configuration, and the key that the server is to encrypt with. */
export function readHeaders(config: PlaceConfig): S3Headers {
	const headers: [string, string][] = [];
	for (const { name, text } of config.node.children) {
		if (!name.startsWith("header")) continue;
		const at = text.indexOf(":");
		if (at < 0) throw new DbError("INVALID_CONFIG_PARAMETER", "Malformed s3 header value");
		headers.push([text.slice(0, at), text.slice(at + 1)]);
	}
	const key = config.string("server_side_encryption_customer_key_base64");
	if (key !== "") {
		const start = "x-amz-server-side-encryption-customer";
		headers.push([`${start}-algorithm`, "AES256"], [`${start}-key`, key]);
		headers.push([`${start}-key-md5`, btoa(bytesToString(digest(md5, decodeKey(key))))]);
	}
	return headers;
}

/** Headers for new objects, if the server is to encrypt them with a key of its own. */
function readHeadersForNew(config: PlaceConfig): S3Headers {
	const start = "x-amz-server-side-encryption";
	if (config.has("server_side_encryption_kms_key_id")) {
		const key = config.string("server_side_encryption_kms_key_id");
		const context = config.string("server_side_encryption_kms_encryption_context");
		const usesBucketKey = config.has("server_side_encryption_kms_bucket_key_enabled");
		return [
			[start, "aws:kms"],
			...(key === "" ? [] : [[`${start}-aws-kms-key-id`, key] as const]),
			...(context === "" ? [] : [[`${start}-context`, context] as const]),
			...(usesBucketKey
				? [[`${start}-bucket-key-enabled`, String(config.bool("server_side_encryption_kms_bucket_key_enabled"))] as const]
				: []),
		];
	}
	const kind = config.string("server_side_encryption");
	return kind === "" ? [] : [[start, kind]];
}

/** Names of hosts that nobody knows are not asked for again and again. */
const failsFast =
	(run: typeof fetch): typeof fetch =>
	async (input, init) => {
		try {
			return await run(input, init);
		} catch (error) {
			const { code = "" } = (error as { cause?: { code?: string } }).cause ?? {};
			if (code !== "ENOTFOUND" && code !== "EAI_AGAIN") throw error;
			throw new S3Error(0, code, "Not found address of host", { cause: error });
		}
	};

/** Throws if keys are to be made in a way that needs a feature which is off. */
function checkKeys(name: string, config: PlaceConfig): void {
	const fail = (message: string): DbError => wrong(`Wrong configuration in ${name}. ${message}`);
	if (config.string("key_template") === "") {
		if (config.string("key_compatibility_prefix") === "") return;
		throw fail("Setting 'key_compatibility_prefix' can be defined only with setting 'key_template'.");
	}
	if (config.bool("send_metadata")) throw fail("s3 does not supports send_metadata with setting 'key_template'.");
	throw fail("Feature 'storage_metadata_write_full_object_key' has to be enabled in order to use setting 'key_template'.");
}

/**
 * Keys of the configuration, or else those that the environment, the machine or a file of the user has. If the configuration names a role,
 * they are only good for getting the keys of that.
 */
export function readCredentials(
	config: PlaceConfig,
	{ web, host, log }: Pick<DiskPlace, "web" | "host"> & { readonly log: (message: string) => void },
	{ endpoint, usesEnvironment = false }: { readonly endpoint: string; readonly usesEnvironment?: boolean },
): S3Options["credentials"] {
	if (config.bool("no_sign_request")) return undefined;
	const options = { fetch: web!.fetch, host, log, window: config.size("expiration_window_seconds", usualWindow) };
	const [accessKey, secretKey] = [config.string("access_key_id"), config.string("secret_access_key")];
	const role = config.string("role_arn");
	const own =
		accessKey !== "" || secretKey !== ""
			? { accessKey, secretKey, token: config.string("session_token") || undefined }
			: awsCredentials({ ...options, usesEnvironment: role !== "" || config.bool("use_environment_credentials", usesEnvironment) });
	if (role === "") return own;
	const region = config.string("region") || regionOf(endpoint);
	return roleCredentials(own, { name: role, session: config.string("role_session_name"), region }, options);
}

export function readS3(name: string, config: PlaceConfig, place: DiskPlace): S3Storage {
	if (!place.web) throw new DbError("NOT_IMPLEMENTED", `Disk ${name} needs requests to other servers, which are switched off here`);
	if (!config.has("endpoint")) throw new DbError("POCO_EXCEPTION", `Not found: ${name}.endpoint`);
	const endpoint = place.expand(config.string("endpoint"));
	const location = parseS3Url(endpoint);
	const upload = readUpload(config);
	if (!location.key.endsWith("/")) throw wrong(`S3 path must ends with '/', but '${location.key}' doesn't.`);
	if (endpoint.includes("s3express") && !config.has("region")) {
		throw new DbError("NO_ELEMENTS_IN_CONFIG", `Region should be explicitly specified for directory buckets (${name})`);
	}
	const client = new S3Client({
		fetch: failsFast(place.web.fetch),
		location,
		region: config.string("region"),
		credentials: readCredentials(config, { ...place, log: (message) => place.log("warning", message) }, location),
		headers: readHeaders(config),
		headersForNew: readHeadersForNew(config),
		retries: config.size("retry_attempts", config.size("s3_retry_attempts", 10)),
		timeout: config.size("request_timeout_ms", 30_000),
	});
	checkKeys(name, config);
	return new S3Storage({ client, prefix: location.key, endpoint: location.endpoint, upload });
}
