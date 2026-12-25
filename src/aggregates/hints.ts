/** All names in the order in which Proton goes through them, which decides between names that are equally near. */
export const aggregateFunctionOrder: readonly string[] = `
	__unique_retract __group_array_sorted_retract __max_k_retract __max_retract __sum_retract min_k max_k
	exponential_time_decayed_count dense_rank distinct_json_paths_and_types largest_triangle_three_buckets sparkbar
	exponential_moving_average interval_length_sum single_value_or_null nothing mean_ztest rank_corr categorical_information_value
	__sum_kahan_retract group_array_moving_avg group_array_moving_sum simple_linear_regression entropy stochastic_linear_regression
	exponential_time_decayed_sum retention histogram max_intersections __unique_exact_retract rank stochastic_logistic_regression
	group_bitmap_xor group_bitmap_or nth_value group_bitmap __group_array_retract cramers_v_bias_corrected cramers_v __count_retract
	group_bit_xor group_bit_or lead_in_frame delta_sum_timestamp covar_pop top_k_exact p95 approx_top_k_sum top_k unique_up_to
	unique_combined64 distinct_json_paths quantiles_t_digest unique_combined exponential_time_decayed_max min_mapped_arrays
	sum_mapped_arrays sum_kahan mann_whitney_utest skew_pop stddev_pop corr flameGraph stddev_samp distinct_dynamic_types
	quantiles_exact var_pop var_samp quantile corr_stable __avg_retract covar_samp_stable stddev_pop_stable stddev_samp_stable
	agg_throw var_samp_stable quantiles_timing latest last_value group_bit_and p99 group_array any_heavy unique max any_last
	sum_map_filtered welch_ttest quantile_t_digest earliest any __sum_with_overflow_retract min arg_min skew_samp bounding_ratio
	quantiles_b_float16_weighted analysis_of_variance quantile_b_float16_weighted __arg_min_retract __min_retract group_array_sorted
	quantiles_b_float16 __group_uniq_array_retract p90 window_funnel quantiles_t_digest_weighted top_k_exact_weighted
	quantile_b_float16 quantile_t_digest_weighted arg_max quantiles_timing_weighted contingency delta_sum top_k_weighted
	quantile_timing_weighted unique_exact quantile_timing quantiles_exact_exclusive max_intersections_position max_mapped_arrays
	quantile_exact_exclusive quantiles_exact_low quantile_exact_low var_pop_stable quantile_exact_weighted sum_with_overflow
	quantiles_exact_weighted group_array_sample unique_hll12 sum_map_with_overflow __arg_max_retract sum_count quantiles_deterministic
	quantiles sum kurt_samp group_array_insert_at group_uniq_array sequence_next_node quantile_exact_high covar_samp xirr
	quantile_deterministic approx_top_k student_ttest group_bitmap_and sequence_count avg row_number quantiles_exact_high
	__min_k_retract kurt_pop group_concat lag_in_frame sum_map_filtered_with_overflow count group_array_last covar_pop_stable
	sequence_match quantile_exact_inclusive avg_weighted exponential_time_decayed_avg first_value theils_u quantile_exact
	quantiles_exact_inclusive uniq uniq_hll12 moving_sum anova moving_avg approx_top_k_count median_bfloat16_weighted
	median_tdigest_weighted median_exact_low median_tdigest median_exact_weighted median_exact_high median_bfloat16 median_exact
	median_timing uniq_exact median median_timing_weighted lttb median_deterministic`
	.trim()
	.split(/\s+/);

/** The number of letters to change, add or take away, where case does not count. */
function distance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let diagonal = row[0]!;
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const above = row[j]!;
			row[j] = Math.min(above + 1, row[j - 1]! + 1, diagonal + Number(a[i - 1] !== b[j - 1]));
			diagonal = above;
		}
	}
	return row[b.length]!;
}

const MOST_HINTS = 2;

/** Names that someone who has written `name` may have meant, nearest first. */
export function aggregateFunctionHints(name: string): string[] {
	const mistakes = Math.floor((name.length + 2) / 3);
	const found: { distance: number; index: number }[] = [];
	for (const [index, prompt] of aggregateFunctionOrder.entries()) {
		const difference = Math.abs(name.length - prompt.length);
		if (difference > 0 && Math.floor(name.length / difference) < 3) continue;
		if (difference > mistakes) continue;
		const letters = distance(prompt.toLowerCase(), name.toLowerCase());
		if (letters <= mistakes) found.push({ distance: letters, index });
	}
	found.sort((a, b) => a.distance - b.distance || a.index - b.index);
	return found.slice(0, MOST_HINTS).map(({ index }) => aggregateFunctionOrder[index]!);
}
