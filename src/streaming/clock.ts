/** Milliseconds that only ever grow. Operators with timers take it as an argument, so that tests can set the time. */
export type Clock = () => number;

export const steadyClock: Clock = () => performance.now();
