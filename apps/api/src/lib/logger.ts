import { pino, type DestinationStream, type Logger as PinoLogger } from 'pino';
import { redact } from './redact.js';

export type Logger = PinoLogger;

export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      // Every log line goes through the redactor: a leaked token must be impossible,
      // not merely unlikely (specs/provider-connections).
      formatters: {
        log: (object) => redact(object) as Record<string, unknown>,
      },
      hooks: {
        logMethod(args, method) {
          const redacted = args.map((arg) =>
            typeof arg === 'string' ? redact(arg) : arg,
          ) as Parameters<typeof method>;
          method.apply(this, redacted);
        },
      },
    },
    destination,
  );
}
