import { DbError } from "../../../common/errors.ts";
import type { Settings } from "../../../common/settings.ts";
import { S3Client, S3Error, type S3Options } from "../../../connectors/s3/client.ts";
import type { S3Location } from "../../../connectors/s3/location.ts";
import type { UploadOptions } from "../../../connectors/s3/upload.ts";
import { networkError } from "../../http.ts";

/** How external tables ask a server of S3, and what they say if that fails. */

/** What a table knows of its place, whoever asks. */
export type S3Access = Pick<S3Options, "fetch" | "region" | "credentials" | "authorization"> & { readonly location: S3Location };

/** Views do not give up unless they are told to. */
export function s3Client(access: S3Access, settings: Settings, forView = false): S3Client {
	const name = "s3_max_aws_request_failure_retries";
	const tries = forView && !settings.isChanged(name) ? Number.POSITIVE_INFINITY : settings.number(name);
	return new S3Client({ ...access, retries: Math.max(0, tries - 1), timeout: settings.number("s3_request_timeout_ms") });
}

/** How large files are cut into parts. */
export function uploadOptions(settings: Settings): UploadOptions {
	const number = (name: string): number => settings.number(`s3_${name}`);
	const exact = number("strict_upload_part_size");
	const least = number("min_upload_part_size");
	const most = number("max_upload_part_size");
	return {
		contentType: "binary/octet-stream",
		mostAtOnce: number("max_single_part_upload_size"),
		partSize: exact || least,
		mostPartSize: exact || most,
		growsBy: exact ? 1 : Math.max(1, number("upload_part_size_multiply_factor")),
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
