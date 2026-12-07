import { validator } from 'hono/validator';
import type { ApiError, ClientLogEntry } from '@orcflix/shared';

/** At most this many entries are logged per minute (all clients together). */
export const CLIENT_LOG_PER_MINUTE = 120;
const MAX_FIELDS = 40;
const MAX_VALUE = 300;
const MAX_EVENT = 40;

type Value = string | number | boolean | null;

/** A field value made safe for one log line: short, printable, no newlines. */
function clean(value: unknown): Value | undefined {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, MAX_VALUE);
}

/** POST /api/client-log body: `{ event, data? }` with flat scalar data; else 400. */
export const clientLogBody = validator('json', (body, c) => {
  const b = body as Partial<ClientLogEntry> | null;
  const event = typeof b?.event === 'string' ? b.event.trim() : '';
  if (!/^[\w.:-]{1,40}$/.test(event)) {
    return c.json({ error: 'event must be a short name' } satisfies ApiError, 400);
  }
  const data: Record<string, Value> = {};
  const raw = b?.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : {};
  for (const [key, value] of Object.entries(raw).slice(0, MAX_FIELDS)) {
    const v = clean(value);
    if (v !== undefined && /^[\w.-]{1,40}$/.test(key)) data[key] = v;
  }
  return { event: event.slice(0, MAX_EVENT), data } satisfies ClientLogEntry;
});

/** One line per entry, `key=value` pairs (strings JSON-quoted), rate limited. */
export class ClientLog {
  private windowStart = 0;
  private count = 0;
  private dropped = 0;

  constructor(
    private readonly write: (line: string) => void = (line) => console.log(line),
    private readonly now: () => number = Date.now,
  ) {}

  log(entry: ClientLogEntry, from: string | undefined): boolean {
    const t = this.now();
    if (t - this.windowStart >= 60_000) {
      if (this.dropped) this.write(`[client] ${this.dropped} entries dropped (rate limit)`);
      this.windowStart = t;
      this.count = 0;
      this.dropped = 0;
    }
    if (this.count >= CLIENT_LOG_PER_MINUTE) {
      this.dropped++;
      return false;
    }
    this.count++;
    const fields = Object.entries(entry.data ?? {})
      .map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : String(v)}`)
      .join(' ');
    this.write(`[client] ${from ? `${from} ` : ''}${entry.event}${fields ? ` ${fields}` : ''}`);
    return true;
  }
}
