/** Waits for something, but throws what `error` gives when it takes too long. */
export async function withinTime<Value>(run: Promise<Value>, milliseconds: number, error: () => Error): Promise<Value> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(error()), milliseconds);
	});
	try {
		return await Promise.race([run, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

export const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));
