export type LogEntry = Record<string, unknown>;
export type Log = (entry: LogEntry) => void;

/** One JSON object per line on stdout, which is what a log collector wants. */
export const defaultLog: Log = (entry) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
};
