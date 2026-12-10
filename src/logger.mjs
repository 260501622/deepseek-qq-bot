const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

/**
 * Tiny dependency-free logger. Logs go to stderr so a command that prints JSON
 * to stdout stays machine-readable.
 *
 * @param {string} level
 * @param {(line: string) => void} [sink]
 */
export function createLogger(level = 'info', sink = (line) => console.error(line)) {
  const threshold = LEVELS[level] ?? LEVELS.info;

  const write = (name, message, fields) => {
    if (LEVELS[name] < threshold) return;
    const time = new Date().toISOString();
    let line = `${time} ${name.toUpperCase().padEnd(5)} ${message}`;
    if (fields && Object.keys(fields).length > 0) {
      line += ` ${safeJson(fields)}`;
    }
    sink(line);
  };

  const logger = {
    level,
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    child(prefix) {
      return {
        ...logger,
        debug: (message, fields) => write('debug', `[${prefix}] ${message}`, fields),
        info: (message, fields) => write('info', `[${prefix}] ${message}`, fields),
        warn: (message, fields) => write('warn', `[${prefix}] ${message}`, fields),
        error: (message, fields) => write('error', `[${prefix}] ${message}`, fields),
      };
    },
  };
  return logger;
}

function safeJson(value) {
  try {
    return JSON.stringify(value, (_key, item) => (item instanceof Error ? item.message : item));
  } catch {
    return '"[unserializable]"';
  }
}

export function errorFields(error) {
  if (!(error instanceof Error)) return { error: String(error) };
  return {
    error: error.message,
    ...(error.code ? { code: error.code } : {}),
    ...(error.status ? { status: error.status } : {}),
  };
}
