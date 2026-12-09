import { type DestinationStream, type Logger, pino } from 'pino';
import { globalRedactor } from './redact.js';

export type Log = Logger;

/** Strukturierte Protokolle; jede Zeile läuft vor der Ausgabe durch die Schwärzung. */
export function createLogger(level: string = process.env.LOG_LEVEL ?? 'info', destination?: DestinationStream): Log {
  const options = {
    level,
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    hooks: {
      streamWrite: (line: string) => globalRedactor.redact(line),
    },
  };
  return destination ? pino(options, destination) : pino(options);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return globalRedactor.redact(err.message);
  return globalRedactor.redact(String(err));
}
