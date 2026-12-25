import { type CompressionCodec, codecByName } from "../../common/compression/index.ts";
import type { Settings } from "../../common/settings.ts";

/** How blocks are compressed on their way, by `network_compression_method`. */
export function networkCodec(settings: Settings): CompressionCodec {
	const method = settings.string("network_compression_method").toUpperCase();
	return codecByName(method, method === "ZSTD" ? settings.number("network_zstd_compression_level") : undefined);
}
