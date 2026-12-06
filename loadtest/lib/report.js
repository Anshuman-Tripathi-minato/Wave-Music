// Load-test metrics and pretty printing.

/** Inter-client skew: for each sampled frame heard by all clients, max - min of their play instants. */
export function computeSkew(skewLog, names) {
  const spreads = [];
  for (const m of skewLog.values()) {
    let hit = 0;
    let lo = Infinity;
    let hi = -Infinity;
    for (const n of names) {
      const t = m.get(n);
      if (t === undefined) continue;
      hit++;
      if (t < lo) lo = t;
      if (t > hi) hi = t;
    }
    if (hit === names.length && hit >= 2) spreads.push(hi - lo);
  }
  spreads.sort((a, b) => a - b);
  const pct = (p) => (spreads.length ? spreads[Math.min(spreads.length - 1, Math.floor(p * spreads.length))] : NaN);
  return { samples: spreads.length, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: spreads.length ? spreads[spreads.length - 1] : NaN };
}

export function summarize(values) {
  if (!values.length) return { avg: 0, max: 0 };
  return { avg: values.reduce((a, b) => a + b, 0) / values.length, max: Math.max(...values) };
}

export function table(rows, cols) {
  const widths = cols.map((c) => Math.max(c.label.length, ...rows.map((r) => String(c.fmt ? c.fmt(r[c.key], r) : r[c.key]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padStart(widths[i])).join('  ');
  const out = [line(cols.map((c) => c.label)), line(widths.map((w) => '-'.repeat(w)))];
  for (const r of rows) out.push(line(cols.map((c) => (c.fmt ? c.fmt(r[c.key], r) : r[c.key]))));
  return out.join('\n');
}

export const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');
export const f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '-');
export const f0 = (v) => (Number.isFinite(v) ? Math.round(v).toString() : '-');

export function parseCli(argv, defaults) {
  const out = { ...defaults };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = Number.isNaN(Number(next)) ? next : Number(next); i++; }
  }
  return out;
}
