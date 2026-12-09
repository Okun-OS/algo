import { pino, type Logger } from 'pino';
import { globalRedactor } from './redact.js';

export type Log = Logger;

/** Strukturierte Protokolle; jede Zeile läuft vor der Ausgabe durch die Schwärzung. */
export function createLogger(level: string = process.env.LOG_LEVEL ?? 'info'): Log {
  return pino({
    level,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    hooks: {
      streamWrite: (line: string) => globalRedactor.redact(line),
    },
  });
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return globalRedactor.redact(err.message);
  return globalRedactor.redact(String(err));
}
