/** Names of columns that streaming queries make on their way. */

export const windowStart = "window_start";
export const windowEnd = "window_end";
/** The time of the rows, if a query gives an expression for it, as in `tumble(stream, to_datetime(t), 5s)`. */
export const timestampColumn = "__tp_ts";
/** Conditions of `session` for the first and the last row of a session. */
export const sessionStart = "__tp_session_start";
export const sessionEnd = "__tp_session_end";
export const emitVersionColumn = "emit_version()";
