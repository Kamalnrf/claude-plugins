/**
 * Axiom logging, ported from the axiom-logger val.
 * Without AXIOM_TOKEN and AXIOM_DATASET, logs only go to the console.
 */
import { Axiom } from "@axiomhq/js";
import type { Context, MiddlewareHandler } from "hono";

type LogLevel = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: Fields): void;
  info(message: string, fields?: Fields): void;
  warn(message: string, fields?: Fields): void;
  error(message: string, fields?: Fields): void;
  flush(): Promise<void>;
}

const LEVELS: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const token = process.env.AXIOM_TOKEN;
const dataset = process.env.AXIOM_DATASET;
const axiom = token && dataset ? new Axiom({ token }) : null;

type LoggerConfig = {
  /** Service name stored as `valName`, so existing Axiom queries keep working */
  name: string;
  /** Minimum level echoed to the console. Defaults to "warn", or "debug" without Axiom */
  console?: LogLevel | "none";
  fields?: Fields;
};

export function createLogger({ name, console: consoleLevel, fields = {} }: LoggerConfig): Logger {
  const minConsole = consoleLevel ?? (axiom ? "warn" : "debug");
  const buffer: Fields[] = [];

  const log = (level: LogLevel, message: string, extra: Fields = {}) => {
    const event = {
      level,
      message,
      valName: name,
      timestamp: new Date().toISOString(),
      ...fields,
      ...extra,
    };
    if (axiom) buffer.push(event);
    if (minConsole !== "none" && LEVELS[level] >= LEVELS[minConsole]) {
      const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
      fn(`[${level.toUpperCase()}] ${message}`, extra);
    }
  };

  return {
    debug: (m, f) => log("debug", m, f),
    info: (m, f) => log("info", m, f),
    warn: (m, f) => log("warn", m, f),
    error: (m, f) => log("error", m, f),
    async flush() {
      if (!axiom || !dataset || buffer.length === 0) return;
      try {
        axiom.ingest(dataset, buffer.splice(0));
        await axiom.flush();
      } catch {
        // Logging must never break a request or job
      }
    },
  };
}

export type LoggerEnv = { Variables: { log: Logger } };

/** Request-scoped logger, available as c.var.log or getLogger(c) */
export function loggerMiddleware(name: string): MiddlewareHandler<LoggerEnv> {
  return async (c, next) => {
    const startTime = Date.now();
    const log = createLogger({
      name,
      fields: {
        type: "HTTP",
        requestId: crypto.randomUUID(),
        method: c.req.method,
        path: new URL(c.req.url).pathname,
      },
    });
    c.set("log", log);
    // The path is already in the fields; the query can hold OAuth codes and state
    log.info("request started");
    try {
      await next();
    } finally {
      log.info("request completed", { status: c.res.status, duration: Date.now() - startTime });
      const flushing = log.flush();
      try {
        // Workers cancel work still pending after the response unless it is registered here
        c.executionCtx.waitUntil(flushing);
      } catch {
        // Bun has no execution context and keeps the process alive anyway
      }
    }
  };
}

export function getLogger(c: Context): Logger {
  return c.get("log") as Logger;
}

/** Wrap a scheduled job: logs start, completion or failure, and flushes */
export async function runJob(name: string, job: (log: Logger) => Promise<void>): Promise<void> {
  const log = createLogger({ name, console: "info", fields: { type: "CRON", requestId: crypto.randomUUID() } });
  const startTime = Date.now();
  log.info("job started");
  try {
    await job(log);
    log.info("job completed", { duration: Date.now() - startTime, success: true });
  } catch (err) {
    log.error("job failed", {
      duration: Date.now() - startTime,
      success: false,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    throw err;
  } finally {
    await log.flush();
  }
}
