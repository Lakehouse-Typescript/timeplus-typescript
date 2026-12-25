import { DbError } from "../../../common/errors.ts";
import type { Settings } from "../../../common/settings.ts";
import { Throttler } from "../../../common/throttler.ts";
import { isLasting, S3Client, S3Error, type S3Options } from "../../../connectors/s3/client.ts";
import { awsCredentials, googleAuthorization, roleCredentials } from "../../../connectors/s3/credentials.ts";
import { parseS3Url, regionOf, type S3Location } from "../../../connectors/s3/location.ts";
import type { UploadOptions } from "../../../connectors/s3/upload.ts";
import { bandwidth } from "../../../interpreter/bandwidth.ts";
import type { Engine, QueryContext } from "../../../interpreter/context.ts";
import type { DataPlace } from "../../formatted-rows.ts";
import { checkUrl, networkError } from "../../http.ts";
import type { ExternalSettings } from "../settings.ts";

/** How external tables ask a server of S3, and what they say if that fails. */

/** What a table knows of its place, whoever asks. */
export type S3Access = Pick<S3Options, "fetch" | "region" | "credentials" | "authorization"> & { readonly location: S3Location };

/** Finds out who asks: the keys in the settings, those of the machine, a role that one of them takes on, or a machine at Google. */
export function s3Access(url: string, settings: ExternalSettings, { web, host }: Engine, log: (message: string) => void): S3Access {
	const location = parseS3Url(url);
	const { fetch } = checkUrl(web, url.replace(/^(s3|gc?s|oss):/, "https:"));
	const text = (name: string): string => settings.string(name);
	const [accessKey, secretKey, token] = [text("access_key_id"), text("secret_access_key"), text("session_token") || undefined];
	const [role, region] = [text("role_arn"), text("region")];
	const usesEnvironment = role !== "" || settings.bool("use_environment_credentials");
	const google = { fetch, account: text("service_account"), service: text("metadata_service"), path: text("request_token_path") };
	const access = { fetch, location, region };
	if (text("http_client") === "gcp_oauth") return { ...access, authorization: googleAuthorization(google) };
	const own = accessKey || secretKey ? { accessKey, secretKey, token } : awsCredentials({ fetch, host, usesEnvironment, log });
	if (role === "") return { ...access, credentials: own };
	const name = { name: role, session: text("role_session_name"), region: region || regionOf(location.endpoint) };
	return { ...access, credentials: roleCredentials(own, name, { fetch, host, log }) };
}

const throttlerEvents = {
	get: { amount: "S3GetRequestThrottlerCount", wait: "S3GetRequestThrottlerSleepMicroseconds" },
	put: { amount: "S3PutRequestThrottlerCount", wait: "S3PutRequestThrottlerSleepMicroseconds" },
} as const;

/** So many requests a second, and so many at once after a rest. */
function requestLimit(kind: "get" | "put", settings: Settings): Throttler | undefined {
	const speed = settings.number(`s3_max_${kind}_rps`);
	return speed > 0 ? new Throttler({ speed, burst: settings.number(`s3_max_${kind}_burst`), events: throttlerEvents[kind] }) : undefined;
}

/** The requests of a query. Views do not give up unless they are told to. */
export function s3Client(access: S3Access, settings: Settings, query?: QueryContext, forView = false): S3Client {
	const name = "s3_max_aws_request_failure_retries";
	const tries = forView && !settings.isChanged(name) ? Number.POSITIVE_INFINITY : settings.number(name);
	const requests = { get: requestLimit("get", settings), put: requestLimit("put", settings), counters: query?.counters };
	const bytes = query && { read: bandwidth(query, "remote read"), write: bandwidth(query, "remote write") };
	return new S3Client({
		...access,
		retries: Math.max(0, tries - 1),
		readTries: settings.number("s3_max_single_read_retries"),
		writeTries: settings.number("s3_max_unexpected_write_error_retries"),
		timeout: settings.number("s3_request_timeout_ms"),
		limits: { ...requests, ...bytes },
	});
}

/** How large files are cut into parts. */
export function uploadOptions(settings: Settings): UploadOptions {
	const number = (name: string): number => settings.number(`s3_${name}`);
	return {
		contentType: "binary/octet-stream",
		mostAtOnce: number("max_single_part_upload_size"),
		partSize: number("min_upload_part_size"),
		mostPartSize: number("max_upload_part_size"),
		exactPartSize: number("strict_upload_part_size"),
		growsBy: Math.max(1, number("upload_part_size_multiply_factor")),
		growsAfter: number("upload_part_size_multiply_parts_count_threshold"),
		// Parts wait in memory until they are sent.
		parallel: Math.min(number("max_inflight_parts_for_one_file") || 4, 4),
	};
}

/** Runs a request. `text` says what goes wrong, with the reason that the server gives. */
export async function asking<Result>(
	{ endpoint }: S3Location,
	work: () => Promise<Result>,
	text: (reason: string, error: S3Error) => DbError | string,
): Promise<Result> {
	try {
		return await work();
	} catch (error) {
		if (!(error instanceof S3Error)) throw error;
		const reason = error.status === 0 && error.cause ? networkError(error.cause, endpoint).display() : error.message;
		const told = text(reason, error);
		throw typeof told === "string" ? new DbError("S3_ERROR", told, { cause: error }) : told;
	}
}

type Bytes = ReadableStream<Uint8Array> | undefined;

/** Opens a file. The key is named if asking again cannot help. */
export async function reading(
	location: S3Location,
	client: S3Client,
	key: string,
	signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
	const place = `while reading key: ${key}, from bucket: ${client.bucket}`;
	const text = (reason: string, error: S3Error): string => (isLasting(error) ? `${reason}: ${place}` : reason);
	const reader = (await asking(location, () => client.open(key, { signal }), text)).getReader();
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const { done, value } = await reader.read();
					if (done) controller.close();
					else controller.enqueue(value);
				} catch (error) {
					const isBroken = error instanceof S3Error && error.status === 0 && error.cause;
					throw isBroken ? networkError(error.cause, location.endpoint) : error;
				}
			},
			cancel: (reason) => reader.cancel(reason),
		},
		{ highWaterMark: 0 },
	);
}

/** Whoever reads the bytes hears that they could not be had. */
// biome-ignore lint/correctness/useYield: it stands in for bytes
async function* failing(error: unknown): AsyncGenerator<Uint8Array, void> {
	throw error;
}

/** Opens up to `most` files before they are read, so that nobody waits for each of them. */
export async function* openAhead<File>(
	files: AsyncIterable<File>,
	most: number,
	open: (file: File) => Promise<Bytes>,
	place: (file: File) => Omit<DataPlace, "open">,
): AsyncGenerator<DataPlace, void> {
	const opened: { readonly file: File; readonly bytes: Promise<Bytes> }[] = [];
	const next = (): DataPlace => {
		const { file, bytes } = opened.shift()!;
		return { ...place(file), open: () => bytes.then((stream) => stream as unknown as AsyncIterable<Uint8Array> | undefined, failing) };
	};
	try {
		for await (const file of files) {
			const bytes = open(file);
			bytes.catch(() => {});
			opened.push({ file, bytes });
			if (opened.length > most) yield next();
		}
		while (opened.length > 0) yield next();
	} finally {
		for (const { bytes } of opened) bytes.then((stream) => stream?.cancel()).catch(() => {});
	}
}
