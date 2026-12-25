/** Times in seconds. */

export const randomBetween = (min: number, max: number): number => min + Math.floor(Math.random() * (max - min + 1));

/** Seconds until the next try after so many errors in a row. */
export const waitAfterErrors = (errors: number): number =>
	Math.min(600, 5 + randomBetween(0, 2 ** (Math.min(Math.max(errors, 1), 11) - 1)));
