type LogLevel = 'info' | 'warn' | 'error' | 'debug';

const colors: Record<LogLevel | 'reset', string> = {
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  debug: '\x1b[90m',
  reset: '\x1b[0m',
};

const log = (level: LogLevel, message: string, ...args: unknown[]): void => {
  const timestamp = new Date().toISOString();
  const color = colors[level];
  const prefix = `${color}[${level.toUpperCase()}]${colors.reset} ${timestamp}`;

  const fn = level === 'debug' ? console.log : console[level];
  fn(prefix, message, ...args);
};

export const logger = {
  info: (msg: string, ...args: unknown[]) => log('info', msg, ...args),
  warn: (msg: string, ...args: unknown[]) => log('warn', msg, ...args),
  error: (msg: string, ...args: unknown[]) => log('error', msg, ...args),
  debug: (msg: string, ...args: unknown[]) => log('debug', msg, ...args),
};