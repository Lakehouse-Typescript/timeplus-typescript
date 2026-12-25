/**
 * Bytes that the states of aggregate functions take in Proton, without what they point to. They are those for numbers of 64 bits; other types
 * can take a bit more or less.
 */
const functionsBySize: Readonly<Record<number, string>> = {
	0: "nothing",
	8: "count group_bit_and group_bit_or group_bit_xor sum sum_with_overflow",
	16: "any any_last avg avg_weighted earliest exponential_moving_average first_value last_value latest max min sum_count sum_kahan",
	24: "any_heavy group_array_insert_at group_array_sorted max_intersections max_intersections_position single_value_or_null stddev_pop stddev_pop_stable stddev_samp stddev_samp_stable var_pop var_pop_stable var_samp var_samp_stable",
	32: "arg_max arg_min covar_pop covar_pop_stable covar_samp covar_samp_stable delta_sum group_array group_array_last group_array_moving_avg group_array_moving_sum moving_avg moving_sum skew_pop skew_samp",
	40: "bounding_ratio group_array_sample kurt_pop kurt_samp simple_linear_regression",
	41: "unique_up_to",
	48: "corr corr_stable delta_sum_timestamp student_ttest welch_ttest",
	56: "group_concat median_deterministic quantile_deterministic",
	64: "largest_triangle_three_buckets lttb mann_whitney_utest median_exact median_exact_high median_exact_low quantile_exact quantile_exact_exclusive quantile_exact_high quantile_exact_inclusive quantile_exact_low quantiles_exact quantiles_exact_exclusive quantiles_exact_high quantiles_exact_inclusive quantiles_exact_low rank_corr",
	72: "analysis_of_variance anova median_timing median_timing_weighted quantile_timing quantile_timing_weighted quantiles_timing",
	80: "uniq unique unique_combined",
	96: "interval_length_sum",
	120: "histogram median p90 p95 p99 quantile quantiles",
	128: "median_tdigest median_tdigest_weighted quantile_t_digest quantile_t_digest_weighted quantiles_t_digest stochastic_linear_regression stochastic_logistic_regression",
	144: "unique_combined64",
	152: "uniq_hll12 unique_hll12",
	168: "group_uniq_array",
	184: "uniq_exact unique_exact",
	256: "sparkbar",
	296: "group_bitmap",
	440: "entropy median_bfloat16 median_bfloat16_weighted median_exact_weighted quantile_b_float16 quantile_b_float16_weighted quantile_exact_weighted quantiles_b_float16",
	488: "top_k_exact top_k_exact_weighted",
	512: "approx_top_k approx_top_k_count approx_top_k_sum top_k top_k_weighted",
	760: "max_k min_k",
	1464: "contingency cramers_v cramers_v_bias_corrected theils_u",
};

const USUAL_SIZE = 64;

const sizes = new Map<string, number>();
for (const [size, names] of Object.entries(functionsBySize)) for (const name of names.split(" ")) sizes.set(name, Number(size));

/** Bytes of a state of a function. */
export const stateSize = (functionName: string): number => sizes.get(functionName) ?? USUAL_SIZE;
