import { DbError } from "../common/errors.ts";
import { Settings } from "../common/settings.ts";
import { settingText } from "../interpreter/setting-changes.ts";
import type { SettingChange } from "../parser/ast.ts";

/** The settings of a small engine: names with their defaults, which are all numbers or booleans. */
export class EngineSettings<Name extends string> {
	readonly #values: Record<Name, number>;

	constructor(defaults: Readonly<Record<Name, number>>, engine: string, changes: readonly SettingChange[] = []) {
		this.#values = { ...defaults };
		for (const { name, value } of changes) {
			if (!Object.hasOwn(defaults, name)) throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}: for storage ${engine}`);
			const text = settingText(value).toLowerCase();
			this.#values[name as Name] = text === "true" ? 1 : text === "false" ? 0 : Number(text);
		}
	}

	get(name: Name): number {
		return this.#values[name];
	}
}

const otherFormatSettings = new Set(
	(
		"aggregate_state_ttl_sec bool_false_representation bool_true_representation column_names_for_schema_inference " +
		"cross_to_inner_join_rewrite date_time_input_format date_time_output_format dictionary_use_async_executor errors_output_format " +
		"force_refresh_schema include_session_end insert_distributed_one_random_shard join_state_ttl_sec kafka_schema_registry_ca_location " +
		"kafka_schema_registry_cert_file kafka_schema_registry_credentials kafka_schema_registry_private_key_file " +
		"kafka_schema_registry_skip_cert_check kafka_schema_registry_url kv_options merge_open_sessions output_batch_max_delay_ms " +
		"output_batch_max_messages output_batch_max_size_bytes precise_float_parsing pulsar_max_pending_messages " +
		"rawstore_time_extraction_rule rawstore_time_extraction_type regexp_dict_allow_hyperscan regexp_dict_flag_case_insensitive " +
		"regexp_dict_flag_dotall schema_inference_hints schema_inference_make_columns_nullable schema_inference_make_json_columns_nullable " +
		"substreams type_json_skip_duplicated_paths"
	).split(" "),
);

/** Looks like a setting of a format, but belongs to the query. */
const querySettings =
	/^(input_format_(arrow|orc|parquet)_import_nested|input_format_parallel_parsing|output_format_(compression_zstd_window_log|parallel_formatting))$/;

/** Engines that read or write formats take these settings too. */
export function isFormatSetting(name: string): boolean {
	return otherFormatSettings.has(name) || (/^(input_|output_)?format_/.test(name) && !querySettings.test(name) && new Settings().has(name));
}

/** Throws if data is to be kept on a disk that is not there. */
export function checkDisk(name: string): void {
	if (name !== "default") throw new DbError("UNKNOWN_DISK", `Unknown disk ${name}`);
}
