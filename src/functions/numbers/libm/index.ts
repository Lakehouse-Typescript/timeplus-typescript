/** The mathematical functions that Proton uses. */
export const {
	cbrt,
	exp,
	log,
	log2,
	log10,
	log1p,
	sin,
	cos,
	tan,
	asin,
	acos,
	atan,
	sinh,
	cosh,
	tanh,
	asinh,
	acosh,
	atanh,
	pow,
	atan2,
	hypot,
} = Math;

export const exp2 = (x: number): number => 2 ** x;
export const exp10 = (x: number): number => 10 ** x;
export const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));
export const expSingle = exp;
export const logSingle = log;
export const tanhSingle = tanh;
export const sigmoidSingle = sigmoid;
