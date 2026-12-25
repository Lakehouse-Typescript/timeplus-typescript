/** Names of functions in ClickHouse. Made by `scripts/generate-clickhouse-names.ts`. */

/** Names that Proton knows with underscores and ClickHouse without; there the case does not matter. */
const regular = (): string[] =>
	(
		"__avg_retract __bit_bool_mask_and __bit_bool_mask_or __bit_swap_last_two __bit_wrapper_func __count_retract __get_scalar " +
		"__group_array_retract __group_array_sorted_retract __group_uniq_array_retract __max_k_retract __max_retract __min_k_retract " +
		"__min_retract __streaming_neighbor __streaming_now __streaming_now64 __streaming_row_number __sum_kahan_retract __sum_retract " +
		"__sum_with_overflow_retract __to_time __unique_exact_retract __unique_retract abs accurate_cast accurate_cast_or_default " +
		"accurate_cast_or_null acos acosh add_days add_hours add_interval add_microseconds add_milliseconds add_minutes add_months " +
		"add_nanoseconds add_quarters add_seconds add_tuple_of_intervals add_weeks add_years address_to_line address_to_line_with_inlines " +
		"address_to_symbol aes_decrypt_mysql aes_encrypt_mysql age agg_throw alpha_tokens analysis_of_variance and any any_heavy any_last " +
		"append_trailing_char_if_absent approx_top_k approx_top_k_sum array_all array_auc array_avg array_cast array_compact array_concat " +
		"array_count array_cum_sum array_cum_sum_non_negative array_difference array_distinct array_element array_enumerate " +
		"array_enumerate_dense array_enumerate_dense_ranked array_enumerate_uniq array_enumerate_uniq_ranked array_exists array_fill " +
		"array_filter array_first array_first_index array_first_or_null array_flatten array_fold array_intersect array_jaccard_index " +
		"array_join array_last array_last_index array_last_or_null array_map array_max array_min array_pop_back array_pop_front " +
		"array_product array_push_back array_push_front array_reduce array_reduce_in_ranges array_resize array_reverse array_reverse_fill " +
		"array_reverse_sort array_reverse_split array_slice array_sort array_split array_string_concat array_sum array_uniq " +
		"array_with_constant array_zip ascii asin asinh assume_not_null atan atan2 atanh avg avg_weighted bar base58_decode base58_encode " +
		"base64_decode base64_encode bin bit_and bit_count bit_hamming_distance bit_not bit_or bit_positions_to_array bit_rotate_left " +
		"bit_rotate_right bit_shift_left bit_shift_right bit_slice bit_test bit_test_all bit_test_any bit_xor bitmap_and " +
		"bitmap_and_cardinality bitmap_andnot bitmap_andnot_cardinality bitmap_build bitmap_cardinality bitmap_contains bitmap_has_all " +
		"bitmap_has_any bitmap_max bitmap_min bitmap_or bitmap_or_cardinality bitmap_subset_in_range bitmap_subset_limit bitmap_to_array " +
		"bitmap_transform bitmap_xor bitmap_xor_cardinality bitmask_to_array bitmask_to_list block_number block_serialized_size block_size " +
		"boot_time bounding_ratio build_id byte_size case_with_expr case_with_expression case_without_expr case_without_expression cast " +
		"categorical_information_value cbrt ceil char city_hash64 coalesce concat concat_assume_injective contingency convert_charset corr " +
		"corr_stable cos cosh cosine_distance count count_digits count_distinct count_equal count_if count_substrings " +
		"count_substrings_case_insensitive count_substrings_case_insensitive_utf8 covar_pop covar_pop_stable covar_samp covar_samp_stable " +
		"cramers_v cramers_v_bias_corrected crc32 crc32_ieee crc64 current_database current_profiles current_roles current_user cut_ipv6 " +
		"date date_diff date_diff_within datetime64_to_snowflake datetime_to_snowflake decode_xml_component decrypt default_profiles " +
		"default_roles default_value_of_argument_type default_value_of_type_name degrees delta_sum delta_sum_timestamp demangle dense_rank " +
		"detect_charset detect_language detect_language_mixed detect_language_unknown detect_programming_language detect_tonality dict_get " +
		"dict_get_all dict_get_children dict_get_date dict_get_date_or_default dict_get_datetime dict_get_datetime_or_default " +
		"dict_get_descendants dict_get_float32 dict_get_float32_or_default dict_get_float64 dict_get_float64_or_default dict_get_hierarchy " +
		"dict_get_int16 dict_get_int16_or_default dict_get_int32 dict_get_int32_or_default dict_get_int64 dict_get_int64_or_default " +
		"dict_get_int8 dict_get_int8_or_default dict_get_ipv4 dict_get_ipv4_or_default dict_get_ipv6 dict_get_ipv6_or_default " +
		"dict_get_or_default dict_get_or_null dict_get_string dict_get_string_or_default dict_get_uint16 dict_get_uint16_or_default " +
		"dict_get_uint32 dict_get_uint32_or_default dict_get_uint64 dict_get_uint64_or_default dict_get_uint8 dict_get_uint8_or_default " +
		"dict_get_uuid dict_get_uuid_or_default dict_has dict_is_in divide divide_decimal dot_product dump_column_structure e earliest " +
		"earliest_timestamp edition emit_version empty empty_array_date empty_array_datetime empty_array_float32 empty_array_float64 " +
		"empty_array_int16 empty_array_int32 empty_array_int64 empty_array_int8 empty_array_string empty_array_to_single empty_array_uint16 " +
		"empty_array_uint32 empty_array_uint64 empty_array_uint8 enabled_profiles enabled_roles encode_xml_component encrypt ends_with " +
		"entropy equals erf erfc error_code_to_name eval_ml_method exp exp10 exp2 exponential_moving_average exponential_time_decayed_avg " +
		"exponential_time_decayed_count exponential_time_decayed_max exponential_time_decayed_sum extract extract_all " +
		"extract_all_groups_horizontal extract_all_groups_vertical extract_groups extract_key_value_pairs " +
		"extract_key_value_pairs_with_escaping extract_text_from_html factorial farm_fingerprint64 farm_hash64 file filesystem_available " +
		"filesystem_capacity filesystem_unreserved finalize_aggregation first_value flatten_tuple floor format format_datetime " +
		"format_datetime_in_joda_syntax format_readable_quantity format_readable_size format_readable_time_delta format_row " +
		"format_row_no_newline from_modified_julian_day from_modified_julian_day_or_null from_unix_timestamp from_unix_timestamp64_micro " +
		"from_unix_timestamp64_milli from_unix_timestamp64_nano from_unix_timestamp_in_joda_syntax full_host_name fuzz_bits gcc_murmur_hash " +
		"gcd geo_distance geo_to_h3 geo_to_s2 geohash_decode geohash_encode geohashes_in_box get_macro get_os_kernel_version " +
		"get_server_port get_setting get_size_of_enum_type get_type_serialization_streams global_in global_in_ignore_set global_not_in " +
		"global_not_in_ignore_set global_not_null_in global_not_null_in_ignore_set global_null_in global_null_in_ignore_set global_variable " +
		"great_circle_angle great_circle_distance greater greater_or_equals greatest grok group_array group_array_insert_at " +
		"group_array_last group_array_moving_avg group_array_moving_sum group_array_sample group_array_sorted group_bit_and group_bit_or " +
		"group_bit_xor group_bitmap group_bitmap_and group_bitmap_or group_bitmap_xor group_concat group_uniq_array h3_cell_area_m2 " +
		"h3_cell_area_rads2 h3_distance h3_edge_angle h3_edge_length_km h3_edge_length_m h3_exact_edge_length_km h3_exact_edge_length_m " +
		"h3_exact_edge_length_rads h3_get_base_cell h3_get_destination_index_from_unidirectional_edge h3_get_faces " +
		"h3_get_indexes_from_unidirectional_edge h3_get_origin_index_from_unidirectional_edge h3_get_pentagon_indexes h3_get_res0_indexes " +
		"h3_get_resolution h3_get_unidirectional_edge h3_get_unidirectional_edge_boundary h3_get_unidirectional_edges_from_hexagon " +
		"h3_hex_area_km2 h3_hex_area_m2 h3_hex_ring h3_indexes_are_neighbors h3_is_pentagon h3_is_res_class_iii h3_is_valid h3_line " +
		"h3_num_hexagons h3_point_dist_km h3_point_dist_m h3_point_dist_rads h3_to_center_child h3_to_children h3_to_geo h3_to_geo_boundary " +
		"h3_to_parent h3_to_string h3_unidirectional_edge_is_valid h3k_ring half_md5 has has_all has_any has_column_in_table has_substr " +
		"has_thread_fuzzer has_token_case_insensitive hashid hex histogram hive_hash hostname hypot identity if if_not_finite if_null " +
		"ignore ilike in in_ignore_set index_hint index_of initial_query_id initialize_aggregation int_div int_div_or_zero int_exp10 " +
		"int_exp2 int_hash32 int_hash64 interval_length_sum ipv4_cidr_to_range ipv4_num_to_string ipv4_num_to_string_class_c " +
		"ipv4_string_to_num ipv4_string_to_num_or_default ipv4_string_to_num_or_null ipv4_to_ipv6 ipv6_cidr_to_range ipv6_num_to_string " +
		"ipv6_string_to_num ipv6_string_to_num_or_default ipv6_string_to_num_or_null is_constant is_decimal_overflow is_finite is_infinite " +
		"is_ip_address_in_range is_ipv4_string is_ipv6_string is_nan is_not_null is_null is_nullable is_valid_json is_valid_utf8 " +
		"is_zero_or_null java_hash java_hash_utf16_le join_get join_get_or_null json_exists json_extract json_extract_array " +
		"json_extract_array_raw json_extract_bool json_extract_float json_extract_int json_extract_keys json_extract_keys_and_values " +
		"json_extract_keys_and_values_raw json_extract_raw json_extract_string json_extract_uint json_has json_key json_length json_type " +
		"json_value json_values jump_consistent_hash kostik_consistent_hash kurt_pop kurt_samp l1_distance l1_norm l1_normalize l2_distance " +
		"l2_norm l2_normalize l2_squared_distance l2_squared_norm lag lag_behind lag_in_frame lags largest_triangle_three_buckets " +
		"last_value latest lcm lead_in_frame least left left_pad left_pad_utf8 lemmatize length length_utf8 less less_or_equals lgamma like " +
		"linf_distance linf_norm linf_normalize log log10 log1p log2 log_trace low_cardinality_indices low_cardinality_keys lower " +
		"lower_utf8 lp_distance lp_norm lp_normalize mac_num_to_string mac_string_to_num mac_string_to_oui make_date make_date32 " +
		"make_datetime make_datetime64 mann_whitney_utest map_add map_apply map_cast map_contains map_contains_key_like " +
		"map_extract_key_like map_filter map_keys map_populate_series map_subtract map_update map_values match materialize max max2 " +
		"max_intersections max_intersections_position max_k max_mapped_arrays md4 md5 mean_ztest meili_match metro_hash64 min min2 min_k " +
		"min_mapped_arrays min_sample_size_continous min_sample_size_conversion minus modulo modulo_legacy modulo_or_zero monotonic " +
		"month_name morton_decode morton_encode multi_fuzzy_match_all_indices multi_fuzzy_match_any multi_fuzzy_match_any_index multi_if " +
		"multi_match_all_indices multi_match_any multi_match_any_index multi_search_all_positions " +
		"multi_search_all_positions_case_insensitive multi_search_all_positions_case_insensitive_utf8 multi_search_all_positions_utf8 " +
		"multi_search_any multi_search_any_case_insensitive multi_search_any_case_insensitive_utf8 multi_search_any_utf8 " +
		"multi_search_first_index multi_search_first_index_case_insensitive multi_search_first_index_case_insensitive_utf8 " +
		"multi_search_first_index_utf8 multi_search_first_position multi_search_first_position_case_insensitive " +
		"multi_search_first_position_case_insensitive_utf8 multi_search_first_position_utf8 multiply multiply_decimal murmur_hash2_32 " +
		"murmur_hash2_64 murmur_hash3_128 murmur_hash3_32 murmur_hash3_64 negate neighbor ngram_distance ngram_distance_case_insensitive " +
		"ngram_distance_case_insensitive_utf8 ngram_distance_utf8 ngram_min_hash ngram_min_hash_arg ngram_min_hash_arg_case_insensitive " +
		"ngram_min_hash_arg_case_insensitive_utf8 ngram_min_hash_arg_utf8 ngram_min_hash_case_insensitive " +
		"ngram_min_hash_case_insensitive_utf8 ngram_min_hash_utf8 ngram_search ngram_search_case_insensitive " +
		"ngram_search_case_insensitive_utf8 ngram_search_utf8 ngram_sim_hash ngram_sim_hash_case_insensitive " +
		"ngram_sim_hash_case_insensitive_utf8 ngram_sim_hash_utf8 ngrams normalize_query normalize_query_keep_names normalize_utf8_nfc " +
		"normalize_utf8_nfd normalize_utf8_nfkc normalize_utf8_nfkd normalized_query_hash normalized_query_hash_keep_names not not_empty " +
		"not_equals not_ilike not_in not_in_ignore_set not_like not_null_in not_null_in_ignore_set nothing now now64 now_in_block null_if " +
		"null_in null_in_ignore_set or p90 p95 p99 parse_datetime parse_datetime32_best_effort parse_datetime32_best_effort_or_null " +
		"parse_datetime32_best_effort_or_zero parse_datetime64_best_effort parse_datetime64_best_effort_or_null " +
		"parse_datetime64_best_effort_or_zero parse_datetime64_best_effort_us parse_datetime64_best_effort_us_or_null " +
		"parse_datetime_best_effort parse_datetime_best_effort_or_null parse_datetime_best_effort_or_zero parse_datetime_best_effort_us " +
		"parse_datetime_best_effort_us_or_null parse_datetime_best_effort_us_or_zero parse_datetime_in_joda_syntax parse_time_delta " +
		"partition_id pi plus point_in_ellipses point_in_polygon polygon_area_cartesian polygon_area_spherical " +
		"polygon_convex_hull_cartesian polygon_perimeter_cartesian polygon_perimeter_spherical polygons_distance_cartesian " +
		"polygons_distance_spherical polygons_equals_cartesian polygons_intersection_cartesian polygons_intersection_spherical " +
		"polygons_sym_difference_cartesian polygons_sym_difference_spherical polygons_union_cartesian polygons_union_spherical " +
		"polygons_within_cartesian polygons_within_spherical position_case_insensitive position_case_insensitive_utf8 position_utf8 " +
		"positive_modulo pow proportions_ztest quantile quantile_b_float16 quantile_b_float16_weighted quantile_deterministic " +
		"quantile_exact quantile_exact_exclusive quantile_exact_high quantile_exact_inclusive quantile_exact_low quantile_exact_weighted " +
		"quantile_t_digest quantile_t_digest_weighted quantile_timing quantile_timing_weighted quantiles quantiles_b_float16 " +
		"quantiles_b_float16_weighted quantiles_deterministic quantiles_exact quantiles_exact_exclusive quantiles_exact_high " +
		"quantiles_exact_inclusive quantiles_exact_low quantiles_exact_weighted quantiles_t_digest quantiles_t_digest_weighted " +
		"quantiles_timing quantiles_timing_weighted query_id radians rand rand64 rand_bernoulli rand_binomial rand_canonical " +
		"rand_chi_squared rand_constant rand_exponential rand_fisher_f rand_log_normal rand_negative_binomial rand_normal rand_poisson " +
		"rand_student_t rand_uniform random_fixed_string random_in_type random_printable_ascii random_string random_string_utf8 range rank " +
		"rank_corr read_wkt_multi_polygon read_wkt_point read_wkt_polygon read_wkt_ring regexp_quote_meta region_hierarchy region_in " +
		"region_to_area region_to_city region_to_continent region_to_country region_to_district region_to_name region_to_population " +
		"region_to_top_continent reinterpret reinterpret_as_date reinterpret_as_datetime reinterpret_as_fixed_string reinterpret_as_float32 " +
		"reinterpret_as_float64 reinterpret_as_int128 reinterpret_as_int16 reinterpret_as_int256 reinterpret_as_int32 reinterpret_as_int64 " +
		"reinterpret_as_int8 reinterpret_as_string reinterpret_as_uint128 reinterpret_as_uint16 reinterpret_as_uint256 " +
		"reinterpret_as_uint32 reinterpret_as_uint64 reinterpret_as_uint8 reinterpret_as_uuid repeat replace_all replace_one " +
		"replace_regexp_all replace_regexp_one replicate retention reverse reverse_dns_query reverse_utf8 revision right right_pad " +
		"right_pad_utf8 round round_age round_down round_duration round_to_exp2 row_number row_number_in_block running_accumulate " +
		"running_concurrency running_difference running_difference_starting_with_first_value s2_cap_contains s2_cap_union " +
		"s2_cells_intersect s2_get_neighbors s2_rect_add s2_rect_contains s2_rect_intersection s2_rect_union s2_to_geo sequence_count " +
		"sequence_match sequence_next_node server_uuid sha1 sha224 sha256 sha384 sha512 shard_count shard_num sigmoid sign " +
		"simple_json_extract_bool simple_json_extract_float simple_json_extract_int simple_json_extract_raw simple_json_extract_string " +
		"simple_json_extract_uint simple_json_has simple_linear_regression sin single_value_or_null sinh sip_hash128 sip_hash64 skew_pop " +
		"skew_samp sleep sleep_each_row snowflake_to_datetime snowflake_to_datetime64 sparkbar split_by_char split_by_non_alpha " +
		"split_by_regexp split_by_string split_by_whitespace sqrt starts_with stddev_pop stddev_pop_stable stddev_samp stddev_samp_stable " +
		"stem stochastic_linear_regression stochastic_logistic_regression string_to_h3 student_ttest sub_bitmap substring substring_utf8 " +
		"subtract_days subtract_hours subtract_interval subtract_microseconds subtract_milliseconds subtract_minutes subtract_months " +
		"subtract_nanoseconds subtract_quarters subtract_seconds subtract_tuple_of_intervals subtract_weeks subtract_years sum sum_count " +
		"sum_kahan sum_map_filtered sum_map_filtered_with_overflow sum_map_with_overflow sum_mapped_arrays sum_with_overflow svg synonyms " +
		"tan tanh tcp_port tgamma theils_u throw_if tid time_diff time_slot time_slots timezone timezone_of timezone_offset to_bool " +
		"to_column_type_name to_date to_date16 to_date32_or_default to_date32_or_null to_date32_or_zero to_date_or_default to_date_or_null " +
		"to_date_or_zero to_datetime to_datetime32 to_datetime64 to_datetime64_or_default to_datetime64_or_null to_datetime64_or_zero " +
		"to_datetime_or_default to_datetime_or_null to_datetime_or_zero to_day_of_month to_day_of_week to_day_of_year to_decimal " +
		"to_decimal128 to_decimal128_or_default to_decimal128_or_null to_decimal128_or_zero to_decimal256 to_decimal256_or_default " +
		"to_decimal256_or_null to_decimal256_or_zero to_decimal32 to_decimal32_or_default to_decimal32_or_null to_decimal32_or_zero " +
		"to_decimal64 to_decimal64_or_default to_decimal64_or_null to_decimal64_or_zero to_fixed_string to_float to_float32 " +
		"to_float32_or_default to_float32_or_null to_float32_or_zero to_float64 to_float64_or_default to_float64_or_null to_float64_or_zero " +
		"to_hour to_int to_int128 to_int128_or_default to_int128_or_null to_int128_or_zero to_int16 to_int16_or_default to_int16_or_null " +
		"to_int16_or_zero to_int256 to_int256_or_default to_int256_or_null to_int256_or_zero to_int32 to_int32_or_default to_int32_or_null " +
		"to_int32_or_zero to_int64 to_int64_or_default to_int64_or_null to_int64_or_zero to_int8 to_int8_or_default to_int8_or_null " +
		"to_int8_or_zero to_interval_day to_interval_hour to_interval_microsecond to_interval_millisecond to_interval_minute " +
		"to_interval_month to_interval_nanosecond to_interval_quarter to_interval_second to_interval_week to_interval_year to_ipv4 " +
		"to_ipv4_or_default to_ipv4_or_null to_ipv4_or_zero to_ipv6 to_ipv6_or_default to_ipv6_or_null to_ipv6_or_zero to_iso_week " +
		"to_iso_year to_json_string to_last_day_of_month to_low_cardinality to_minute to_modified_julian_day to_modified_julian_day_or_null " +
		"to_monday to_month to_nullable to_quarter to_relative_day_num to_relative_hour_num to_relative_minute_num to_relative_month_num " +
		"to_relative_quarter_num to_relative_second_num to_relative_week_num to_relative_year_num to_second to_start_of_day " +
		"to_start_of_fifteen_minutes to_start_of_five_minutes to_start_of_hour to_start_of_interval to_start_of_iso_year " +
		"to_start_of_microsecond to_start_of_millisecond to_start_of_minute to_start_of_month to_start_of_nanosecond to_start_of_quarter " +
		"to_start_of_second to_start_of_ten_minutes to_start_of_week to_start_of_year to_string to_string_cut_to_zero to_timezone " +
		"to_type_name to_uint128 to_uint128_or_null to_uint128_or_zero to_uint16 to_uint16_or_default to_uint16_or_null to_uint16_or_zero " +
		"to_uint256 to_uint256_or_default to_uint256_or_null to_uint256_or_zero to_uint32 to_uint32_or_default to_uint32_or_null " +
		"to_uint32_or_zero to_uint64 to_uint64_or_default to_uint64_or_null to_uint64_or_zero to_uint8 to_uint8_or_default to_uint8_or_null " +
		"to_uint8_or_zero to_unix_timestamp to_unix_timestamp64_micro to_unix_timestamp64_milli to_unix_timestamp64_nano to_uuid " +
		"to_uuid_or_default to_uuid_or_null to_uuid_or_zero to_valid_utf8 to_week to_year to_year_week to_yyyymm to_yyyymmdd " +
		"to_yyyymmddhhmmss today tokens top_k top_k_exact top_k_exact_weighted top_k_weighted transform translate translate_utf8 trim_both " +
		"trim_left trim_right trunc try_base58_decode try_base64_decode try_decrypt tuple_cast tuple_divide tuple_divide_by_number " +
		"tuple_element tuple_hamming_distance tuple_minus tuple_multiply tuple_multiply_by_number tuple_negate tuple_plus " +
		"tuple_to_name_value_pairs unbin unhex uniq_theta_intersect uniq_theta_not uniq_theta_union unique unique_combined " +
		"unique_combined64 unique_exact unique_exact_if unique_hll12 unique_theta unique_up_to upper upper_utf8 uptime url_hash " +
		"utc_timestamp uuid uuid_num_to_string uuid_string_to_num validate_nested_array_sizes var_pop var_pop_stable var_samp " +
		"var_samp_stable version visible_width weak_hash32 welch_ttest window_funnel wkt word_shingle_min_hash word_shingle_min_hash_arg " +
		"word_shingle_min_hash_arg_case_insensitive word_shingle_min_hash_arg_case_insensitive_utf8 word_shingle_min_hash_arg_utf8 " +
		"word_shingle_min_hash_case_insensitive word_shingle_min_hash_case_insensitive_utf8 word_shingle_min_hash_utf8 " +
		"word_shingle_sim_hash word_shingle_sim_hash_case_insensitive word_shingle_sim_hash_case_insensitive_utf8 " +
		"word_shingle_sim_hash_utf8 wy_hash64 xirr xor xx_hash32 xx_hash64 yesterday"
	).split(" ");

/** Names that have underscores there too. */
const kept = ["date_diff", "json_query", "to_yyyymmddhhmmss", "to_yyyymmdd", "date_trunc", "date_add", "date_sub", "to_yyyymm"];

/** Names with a case of their own. */
const exact: Readonly<Record<string, string>> = {
	cast: "cast",
	encodeURLComponent: "encode_url_component",
	decodeURLComponent: "decode_url_component",
	URLHierarchy: "url_hierarchy",
	URLPathHierarchy: "url_path_hierarchy",
	extractURLParameterNames: "extract_url_parameter_names",
	extractURLParameters: "extract_url_parameters",
	generateUUIDv4: "generate_uuidv4",
	toYYYYMMDDhhmmss: "to_YYYYMMDDhhmmss",
	toYYYYMM: "to_YYYYMM",
	to_YYYYMM: "to_YYYYMM",
	BLAKE3: "blake3",
	connectionId: "connection_id",
	countMatches: "count_matches",
	countMatchesCaseInsensitive: "count_matches_case_insensitive",
	dateName: "date_name",
	displayName: "display_name",
	formatReadableDecimalSize: "format_readable_decimal_size",
	FQDN: "fqdn",
	hasToken: "has_token",
	leftUTF8: "left_utf8",
	position: "position",
	rightUTF8: "right_utf8",
	roundBankers: "round_bankers",
	starts: "starts",
	structureToCapnProtoSchema: "structure_to_capn_proto_schema",
	structureToProtobufSchema: "structure_to_protobuf_schema",
	xxh3: "xxh3",
};

let byName: Map<string, string> | undefined;

/** Gives Proton's name of a function for that of ClickHouse, such as `to_date` for `toDate`; other names stay as they are. */
export function fromClickhouseName(name: string): string {
	if (Object.hasOwn(exact, name)) return exact[name]!;
	byName ??= new Map([...regular().map((name) => [name.replaceAll("_", ""), name] as const), ...kept.map((name) => [name, name] as const)]);
	return byName.get(name.toLowerCase()) ?? name;
}
