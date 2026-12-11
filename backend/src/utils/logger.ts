export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

function formatMessage(level: LogLevel, msg: string, meta?: Record<string, unknown>): string {
  const ts = new Date().toISOString();
  const base = `[${ts}] [${level.toUpperCase()}] ${msg}`;
  if (!meta || Object.keys(meta).length === 0) return base;
  return `${base} ${JSON.stringify(meta)}`;
}

export const logger = {
  debug(msg: string, meta?: Record<string, unknown>): void {
    if (process.env.LOG_LEVEL === 'debug') {
      console.debug(formatMessage('debug', msg, meta));
    }
  },
  info(msg: string, meta?: Record<string, unknown>): void {
    if (process.env.NODE_ENV !== 'test' || process.env.LOG_LEVEL === 'debug') {
      console.info(formatMessage('info', msg, meta));
    }
  },
  warn(msg: string, meta?: Record<string, unknown>): void {
    if (process.env.NODE_ENV !== 'test' || process.env.LOG_LEVEL === 'debug') {
      console.warn(formatMessage('warn', msg, meta));
    }
  },
  error(msg: string, meta?: Record<string, unknown>): void {
    console.error(formatMessage('error', msg, meta));
  },
};
