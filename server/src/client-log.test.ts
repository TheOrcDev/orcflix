import { describe, expect, it } from 'bun:test';
import { buildApp } from './app.js';
import { CLIENT_LOG_PER_MINUTE, ClientLog } from './client-log.js';
import { loadConfig } from './config.js';

function setup() {
  const lines: string[] = [];
  let now = 1_000_000;
  const clientLog = new ClientLog(
    (line) => lines.push(line),
    () => now,
  );
  const { app } = buildApp(loadConfig({}), { source: null, clientLog });
  const post = (body: unknown) =>
    app.request('/api/client-log', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { lines, post, tick: (ms: number) => (now += ms) };
}

describe('POST /api/client-log', () => {
  it('writes one line per entry and answers 204', async () => {
    const { lines, post } = setup();
    const res = await post({
      event: 'boot',
      data: { innerWidth: 1280, innerHeight: 720, dpr: 1.5, hasFocus: false, ua: 'Web0S TV' },
    });
    expect(res.status).toBe(204);
    expect(lines).toEqual([
      '[client] boot innerWidth=1280 innerHeight=720 dpr=1.5 hasFocus=false ua="Web0S TV"',
    ]);
  });

  it('cleans values: no newlines, short strings, scalars only', async () => {
    const { lines, post } = setup();
    await post({
      event: 'key',
      data: { key: 'Arrow\nDown', long: 'x'.repeat(1000), nested: { a: 1 }, 'bad key': 1, n: null },
    });
    expect(lines[0]).toStartWith('[client] key key="Arrow Down" long="');
    expect(lines[0]).not.toContain('nested');
    expect(lines[0]).not.toContain('bad key');
    expect(lines[0]).toEndWith(' n=null');
    expect(lines[0].length).toBeLessThan(400);
  });

  it('refuses a missing or odd event name', async () => {
    const { lines, post } = setup();
    expect((await post({ data: {} })).status).toBe(400);
    expect((await post({ event: 'two words' })).status).toBe(400);
    expect(lines).toEqual([]);
  });

  it('logs at most CLIENT_LOG_PER_MINUTE entries a minute, then says how many it dropped', async () => {
    const { lines, post, tick } = setup();
    for (let i = 0; i < CLIENT_LOG_PER_MINUTE + 5; i++) await post({ event: 'key' });
    expect(lines.length).toBe(CLIENT_LOG_PER_MINUTE);
    tick(60_000);
    await post({ event: 'boot' });
    expect(lines.slice(-2)).toEqual(['[client] 5 entries dropped (rate limit)', '[client] boot']);
  });
});
