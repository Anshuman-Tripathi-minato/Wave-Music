// Minimal structured logger. Human-readable by default; with --debug every
// line also carries its fields as JSON so logs can be grepped/parsed.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({ debug = false, quiet = false } = {}) {
  const min = debug ? LEVELS.debug : quiet ? LEVELS.warn : LEVELS.info;
  const write = (level, msg, fields) => {
    if (LEVELS[level] < min) return;
    const ts = new Date().toISOString();
    const extra = fields && Object.keys(fields).length ? ' ' + safeJson(fields) : '';
    const line = `${ts} ${level.toUpperCase().padEnd(5)} ${msg}${extra}`;
    (level === 'error' || level === 'warn' ? console.error : console.log)(line);
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    isDebug: debug,
  };
}

function safeJson(o) {
  try {
    return JSON.stringify(o, (k, v) => (v instanceof Error ? { message: v.message } : v));
  } catch {
    return '{}';
  }
}
