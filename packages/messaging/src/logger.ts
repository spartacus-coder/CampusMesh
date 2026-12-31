export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export interface Logger {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
  setLevel(level: LogLevel): void;
}

export function createLogger(
  scope: string,
  initialLevel: LogLevel = "warn",
): Logger {
  let level: LogLevel = initialLevel;

  const shouldLog = (target: LogLevel): boolean =>
    LEVEL_ORDER[target] >= LEVEL_ORDER[level];

  const formatPrefix = (target: LogLevel) =>
    `[${scope}:${target.toUpperCase()}]`;

  return {
    debug(message, meta) {
      if (!shouldLog("debug")) return;
      if (meta !== undefined) {
        console.info(formatPrefix("debug"), message, meta);
      } else {
        console.info(formatPrefix("debug"), message);
      }
    },
    info(message, meta) {
      if (!shouldLog("info")) return;
      if (meta !== undefined) {
        console.info(formatPrefix("info"), message, meta);
      } else {
        console.info(formatPrefix("info"), message);
      }
    },
    warn(message, meta) {
      if (!shouldLog("warn")) return;
      if (meta !== undefined) {
        console.warn(formatPrefix("warn"), message, meta);
      } else {
        console.warn(formatPrefix("warn"), message);
      }
    },
    error(message, meta) {
      if (!shouldLog("error")) return;
      if (meta !== undefined) {
        console.error(formatPrefix("error"), message, meta);
      } else {
        console.error(formatPrefix("error"), message);
      }
    },
    setLevel(next) {
      level = next;
    },
  };
}
