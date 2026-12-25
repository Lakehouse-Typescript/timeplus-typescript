/** There is only one thread. Work that takes long gives it away now and then, and goes on here when it is its turn again. */

/** Milliseconds that work may take before other work has its turn. */
const TURN = 10;

/** Calls something after what has come from outside, such as requests and timers, was looked after. */
const later: (run: () => void) => void =
	typeof setImmediate === "function"
		? (run) => void setImmediate(run)
		: (run) => {
				const { port1, port2 } = new MessageChannel();
				const receiver = port1 as unknown as { onmessage?: () => void; close(): void };
				receiver.onmessage = () => {
					receiver.close();
					run();
				};
				port2.postMessage(undefined);
			};

/** Work that did not need the thread for some time, and work that has just had it. They go on alternately. */
const eager: (() => void)[] = [];
const busy: (() => void)[] = [];
let wasEager = false;

/** When work began to go on after the last look outside; 0 if none has since then. */
let roundStart = 0;
let turnStart = 0;
let turns = 0;

function goOn(): void {
	const time = performance.now();
	if (roundStart === 0) {
		roundStart = time;
		later(() => {
			roundStart = 0;
		});
	} else if (time - roundStart > TURN) {
		later(goOn);
		return;
	}
	wasEager = eager.length > 0 && !(wasEager && busy.length > 0);
	turnStart = time;
	turns++;
	(wasEager ? eager : busy).shift()!();
}

/** Counts how often work has gone on. */
export const turnsSoFar = (): number => turns;

/** Whether other work should have its turn now. */
export const isTurnOver = (): boolean => performance.now() - turnStart > TURN;

/** Lets other work have its turn. `isEager` says that somebody else has had the thread since the last time. */
export function nextTurn(isEager = false): Promise<void> {
	return new Promise((resolve) => {
		(isEager ? eager : busy).push(resolve);
		later(goOn);
	});
}
