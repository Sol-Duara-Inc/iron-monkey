/**
 * Told answers: the control plane tells, by headers, how the mocked tool
 * answers one login, and the tool answers exactly that, positive or negative,
 * before the token and the login switch are consulted. Nothing is generated,
 * nothing is checked, and no secret is kept.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import {
  ExecutionStore,
  INQUIRY_WINDOW_MS,
  RETENTION_SLACK_MS,
} from '../../src/execution/store.js';
import { startInquiryServer } from '../../src/execution/server.js';
import type { InquiryServer, InquiryServerOptions } from '../../src/execution/server.js';
import { AnswerRefused, AnswerStore, parseAnswer } from '../../src/execution/answers.js';
import { fingerprint } from '../../src/execution/login.js';
import { createLogger, setLogger } from '../../src/logger/index.js';
import type { Manifest } from '../../src/manifest/types.js';

setLogger(createLogger({ level: 'fatal', format: 'json' }));

const E1 = '/api/executions/exec-1';
const ANSWERS = '/api/control/answers';
type Headers = Record<string, string>;
type Entry = Record<string, unknown>;

/** A store that answers 200 for `exec-1`, 410 for `old` and 404 for any other id. */
function store(): ExecutionStore {
  let now = 0;
  const s = new ExecutionStore({ capacity: 1, now: () => now });
  const manifest = { events: [] } as unknown as Manifest;
  s.open('old', 'wf', manifest);
  s.close('old');
  now += INQUIRY_WINDOW_MS + RETENTION_SLACK_MS + 1;
  s.open('exec-1', 'wf', manifest);
  return s;
}

const control = { startRun: () => Promise.resolve({ executionID: 'x', workflowId: 'wf' }) };

const running: InquiryServer[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
});

async function serve(opts: Partial<InquiryServerOptions> = {}): Promise<InquiryServer> {
  const server = await startInquiryServer({ store: store(), control, idleTimeoutMs: 0, ...opts });
  running.push(server);
  return server;
}

const basic = (s: string): string => `Basic ${Buffer.from(s).toString('base64')}`;

interface Tell {
  status?: string;
  body?: string | Uint8Array;
  delayMs?: string;
  location?: string;
  contentType?: string;
}

/** Tells an answer. A body given as bytes goes without a `Content-Type`. */
function tell(s: InquiryServer, login: string | undefined, t: Tell = {}): Promise<Response> {
  const headers: Headers = {};
  if (login !== undefined) headers['X-Iron-Monkey-Login'] = login;
  if (t.status !== undefined) headers['X-Iron-Monkey-Status'] = t.status;
  if (t.delayMs !== undefined) headers['X-Iron-Monkey-Delay-Ms'] = t.delayMs;
  if (t.location !== undefined) headers['X-Iron-Monkey-Location'] = t.location;
  if (t.contentType !== undefined) headers['Content-Type'] = t.contentType;
  return fetch(`${s.url}${ANSWERS}`, { method: 'POST', headers, body: t.body });
}

async function told(s: InquiryServer, login: string, t: Tell): Promise<void> {
  const res = await tell(s, login, t);
  expect(res.status, await res.clone().text()).toBe(201);
}

async function logins(s: InquiryServer): Promise<Entry[]> {
  return ((await (await fetch(`${s.url}/api/control/logins`)).json()) as { logins: Entry[] })
    .logins;
}

async function last(s: InquiryServer): Promise<Entry> {
  const all = await logins(s);
  return all[all.length - 1];
}

const get = (s: InquiryServer, headers: Headers = {}, path = E1, init: RequestInit = {}) =>
  fetch(`${s.url}${path}`, { headers, ...init });

describe('told answers, one server through tests 1, 2, 9 and 10', () => {
  let s: InquiryServer;
  let record: unknown;
  beforeAll(async () => {
    s = await startInquiryServer({ store: store(), control, idleTimeoutMs: 0 });
    record = await (await get(s)).json();
  });
  afterAll(async () => {
    await s.close();
  });

  it('1. answers one login as told, with the route’s own body when told none', async () => {
    const reply = await tell(s, 'basic sam-olsen', { status: '401' });
    expect(reply.status).toBe(201);
    expect(await reply.json()).toEqual({ login: 'basic sam-olsen', status: 401, delayMs: 0 });

    const res = await get(s, { Authorization: basic('sam-olsen:x') });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(record);
    expect((record as { executionID: string }).executionID).toBe('exec-1');
    expect(await last(s)).toMatchObject({
      presented: 'basic',
      identity: 'sam-olsen',
      outcome: 'told',
      status: 401,
    });
  });

  it('2. leaves another login untouched', async () => {
    const res = await get(s, { Authorization: basic('diego-mora:x') });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(record);
    expect(await last(s)).toMatchObject({
      presented: 'basic',
      identity: 'diego-mora',
      outcome: 'accepted',
      status: 200,
    });
  });

  it('9. replaces an answer for the same login, and lists it once', async () => {
    await told(s, 'basic sam-olsen', { status: '403' });
    await told(s, 'basic sam-olsen', { status: '418' });
    const listed = (await (await fetch(`${s.url}${ANSWERS}`)).json()) as { answers: Entry[] };
    expect(listed).toEqual({ answers: [{ login: 'basic sam-olsen', status: 418, delayMs: 0 }] });
    expect((await get(s, { Authorization: basic('sam-olsen:x') })).status).toBe(418);
  });

  it('10. clears every answer', async () => {
    const res = await fetch(`${s.url}${ANSWERS}`, { method: 'DELETE' });
    expect([res.status, await res.json()]).toEqual([200, { answers: [] }]);
    expect((await get(s, { Authorization: basic('sam-olsen:x') })).status).toBe(200);
  });
});

describe('told answers', () => {
  it('3. tells the data and its Content-Type', async () => {
    const s = await serve();
    const data = '{"status":"failed","withheld":[]}';
    await told(s, 'basic sam-olsen', { status: '200', body: new TextEncoder().encode(data) });
    const res = await get(s, { Authorization: basic('sam-olsen:x') });
    expect([res.status, res.headers.get('content-type'), await res.text()]).toEqual([
      200,
      'application/json',
      data,
    ]);
    expect(res.headers.get('cache-control')).toBe('no-store');

    await told(s, 'basic sam-olsen', {
      status: '200',
      body: 'not a record',
      contentType: 'text/plain',
    });
    const plain = await get(s, { Authorization: basic('sam-olsen:x') });
    expect([plain.status, plain.headers.get('content-type'), await plain.text()]).toEqual([
      200,
      'text/plain',
      'not a record',
    ]);
  });

  it('4. an answer naming the identity beats one naming only the form', async () => {
    const s = await serve();
    await told(s, 'bearer', { status: '403' });
    await told(s, `bearer ${fingerprint('t1')}`, { status: '200' });
    expect((await get(s, { Authorization: 'Bearer t1' })).status).toBe(200);
    expect((await get(s, { Authorization: 'Bearer t2' })).status).toBe(403);
  });

  it('5. reads a header an answer names, and only once it is named', async () => {
    const s = await serve();
    await get(s, { 'X-Api-Key': 'k1' });
    expect(await last(s)).toMatchObject({ presented: 'none', outcome: 'accepted' });
    expect(await last(s)).not.toHaveProperty('identity');

    await told(s, 'header:X-Api-Key', { status: '200' });
    expect((await get(s, { 'X-Api-Key': 'k1' })).status).toBe(200);
    expect(await last(s)).toMatchObject({
      presented: 'header:X-Api-Key',
      identity: fingerprint('k1'),
      outcome: 'told',
      status: 200,
    });
  });

  it('6. names the Authorization word, and fingerprints what follows it', async () => {
    const s = await serve();
    expect(fingerprint('abc')).toBe('sha256:ba7816bf8f01cfea');
    await get(s, { Authorization: 'token abc' });
    expect(await last(s)).toMatchObject({
      presented: 'token',
      identity: 'sha256:ba7816bf8f01cfea',
    });
    await get(s, { Authorization: 'Custom abc' });
    expect(await last(s)).toMatchObject({
      presented: 'authorization',
      identity: fingerprint('Custom abc'),
    });
  });

  it('7. waits the told delay before answering', async () => {
    const s = await serve();
    await told(s, 'basic sam-olsen', { status: '200', delayMs: '300' });
    const sent = performance.now();
    const res = await get(s, { Authorization: basic('sam-olsen:x') });
    expect(res.status).toBe(200);
    expect(performance.now() - sent).toBeGreaterThanOrEqual(300);
  });

  it('8. tells a redirect, with its Location', async () => {
    const s = await serve();
    await told(s, 'basic sam-olsen', { status: '302', location: 'http://example.invalid/x' });
    const res = await get(s, { Authorization: basic('sam-olsen:x') }, E1, { redirect: 'manual' });
    expect([res.status, res.headers.get('location')]).toEqual([302, 'http://example.invalid/x']);
  });

  it('11. refuses an answer outside its rules, with a sentence', async () => {
    const s = await serve();
    const cases: [string | undefined, Tell][] = [
      [undefined, { status: '200' }],
      ['weird', { status: '200' }],
      ['none sam', { status: '200' }],
      ['header:X_Api', { status: '200' }],
      ['header:', { status: '200' }],
      ['basic sam-olsen', { status: '99' }],
      ['basic sam-olsen', { status: '199' }],
      ['basic sam-olsen', { status: '600' }],
      ['basic sam-olsen', { status: 'abc' }],
      ['basic sam-olsen', { status: '200', delayMs: '-1' }],
      ['basic sam-olsen', { status: '200', delayMs: '600001' }],
      ['basic sam-olsen', { status: '200', body: new Uint8Array(65537) }],
    ];
    for (const [login, t] of cases) {
      const res = await tell(s, login, t);
      const body = (await res.json()) as { error?: string };
      expect([res.status, typeof body.error], JSON.stringify([login, t.status, t.delayMs])).toEqual(
        [400, 'string'],
      );
      expect(body.error!.length).toBeGreaterThan(0);
    }
    expect(await (await fetch(`${s.url}${ANSWERS}`)).json()).toEqual({ answers: [] });
  });

  it('12. a told answer beats the token and the login switch, but not darkness', async () => {
    const s = await serve({ token: 'T', login: 'fail' });
    await told(s, 'basic sam-olsen', { status: '200' });
    expect((await get(s, { Authorization: basic('sam-olsen:x') })).status).toBe(200);
    await fetch(`${s.url}/api/control/go-dark`, {
      method: 'POST',
      body: '{"mode":"5xx","seconds":60}',
    });
    expect((await get(s, { Authorization: basic('sam-olsen:x') })).status).toBe(503);
  });

  it('13. has no answers route without a control plane', async () => {
    const s = await serve({ control: undefined });
    const res = await tell(s, 'basic sam-olsen', { status: '200' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'control plane not enabled; start with `iron-monkey serve`',
    });
  });

  it('14. keeps no secret in the record or the answers', async () => {
    const s = await serve();
    // The answers and requests of tests 4, 5 and 6.
    await told(s, 'bearer', { status: '403' });
    await told(s, `bearer ${fingerprint('t1')}`, { status: '200' });
    await told(s, 'header:X-Api-Key', { status: '200' });
    await get(s, { Authorization: 'Bearer t1' });
    await get(s, { Authorization: 'Bearer t2' });
    await get(s, { 'X-Api-Key': 'k1' });
    await get(s, { Authorization: 'token abc' });
    await get(s, { Authorization: 'Custom abc' });

    const values: unknown[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
      else values.push(v);
    };
    walk(await (await fetch(`${s.url}/api/control/logins`)).json());
    walk(await (await fetch(`${s.url}${ANSWERS}`)).json());
    for (const secret of ['t1', 't2', 'abc', 'k1']) expect(values).not.toContain(secret);
    expect(values).toContain(fingerprint('t1'));
  });
});

describe('the answer store', () => {
  const parse = (login: string, status = '200') => parseAnswer({ login, status }, Buffer.alloc(0));

  it('reads the login text, and refuses with a sentence naming the header', () => {
    expect(parse('basic sam-olsen')).toMatchObject({
      login: 'basic sam-olsen',
      form: 'basic',
      identity: 'sam-olsen',
      status: 200,
      delayMs: 0,
    });
    expect(parse('header:X-Api-Key').form).toBe('header:X-Api-Key');
    expect(() => parse('weird')).toThrow(AnswerRefused);
    expect(() => parse('weird')).toThrow(/X-Iron-Monkey-Login/);
    expect(() => parse('basic sam-olsen', '150')).toThrow(/X-Iron-Monkey-Status/);
    expect(() =>
      parseAnswer({ login: 'none', status: '200', delayMs: 'x' }, Buffer.alloc(0)),
    ).toThrow(/X-Iron-Monkey-Delay-Ms/);
  });

  it('matches by form and identity, else form, with header names in any case', () => {
    const answers = new AnswerStore();
    answers.set(parse('header:X-Api-Key', '403'));
    answers.set(parse(`header:x-api-key ${fingerprint('k1')}`, '200'));
    expect(
      answers.match({ presented: 'header:X-API-KEY', identity: fingerprint('k1') })?.status,
    ).toBe(200);
    expect(
      answers.match({ presented: 'header:X-Api-Key', identity: fingerprint('k2') })?.status,
    ).toBe(403);
    expect(answers.match({ presented: 'bearer', identity: fingerprint('k1') })).toBeUndefined();
    // The same header in another case is the same login: it replaces the first.
    answers.set(parse('header:x-API-key', '418'));
    expect(answers.list().map((a) => a.status)).toEqual([200, 418]);
  });
});
