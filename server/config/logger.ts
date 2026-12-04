import pino from "pino";

/**
 * Structured logger using pino.
 * In development: pretty-printed, colorized output.
 * In production: JSON output for log aggregation (ELK, Datadog, etc.)
 */
/**
 * Sensitive keys censored wherever they appear at the top level or one or two
 * levels deep (`*.key`, `*.*.key`). Wildcards are bounded on purpose: pino
 * compiles each path into a fixed accessor, so cost does not grow with depth.
 */
const SENSITIVE_KEYS = [
  "password",
  "passwordHash",
  "token",
  "accessToken",
  "refreshToken",
  "apiKey",
  "secret",
  "clientSecret",
  "authorization",
  "cookie",
  "iban",
  "accountNumber",
];

export const LOG_REDACT_PATHS: string[] = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers['set-cookie']",
  "headers.authorization",
  "headers.cookie",
  ...SENSITIVE_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]),
];

function buildLogger(destination?: pino.DestinationStream) {
  const options: pino.LoggerOptions = {
    level: destination ? "info" : process.env.LOG_LEVEL || "info",
    // Serialize Error objects under both `err` (pino convention) and `error`
    // (used widely in this codebase). Without this, `log.fatal({ error })`
    // emitted `{}` — a fatal log with no message or stack, which made a
    // failed production boot undiagnosable.
    serializers: {
      err: pino.stdSerializers.errWithCause,
      error: pino.stdSerializers.errWithCause,
    },
    transport:
      !destination && process.env.NODE_ENV !== "production"
        ? {
            target: "pino-pretty",
            options: {
              colorize: true,
              translateTime: "HH:MM:ss.l",
              ignore: "pid,hostname",
            },
          }
        : undefined,
    // In production, output structured JSON
    ...(process.env.NODE_ENV === "production" && {
      formatters: {
        level: (label: string) => ({ level: label }),
      },
      timestamp: pino.stdTimeFunctions.isoTime,
    }),
    // Redact sensitive fields from logs (top level plus one and two levels of nesting)
    redact: { paths: LOG_REDACT_PATHS, censor: "[REDACTED]" },
  };
  return destination ? pino(options, destination) : pino(options);
}

export const logger = buildLogger();

/** Test seam: the real logger configuration writing to an in-memory destination. */
export function createLoggerForTest(destination: pino.DestinationStream) {
  return buildLogger(destination);
}

/**
 * Create a child logger with a specific context.
 * Usage: const log = createLogger('auth');
 *        log.info('User logged in');
 */
export function createLogger(context: string) {
  return logger.child({ context });
}
