/**
 * The mocked token endpoint: `POST /oauth/token` reads the `refresh_token`
 * field only to know whose login it is, and answers only as told. Iron Monkey
 * generates no token: a told body carries whatever placeholder the test chose.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { ExecutionStore } from '../../src/execution/store.js';
import { startInquiryServer } from '../../src/execution/server.js';
import type { InquiryServer, InquiryServerOptions } from '../../src/execution/server.js';
import { fingerprint } from '../../src/execution/login.js';
import { createLogger, setLogger } from '../../src/logger/index.js';

setLogger(createLogger({ level: 'fatal', format: 'json' }));

const NOT_TOLD = {
  error: 'not_told',
  error_description: 'Iron Monkey was told no answer for this login',
};
const GRANT = 'grant_type=refresh_token&refresh_token=r1&client_id=c&client_secret=s';
const control = { startRun: () => Promise.resolve({ executionID: 'x', workflowId: 'wf' }) };

const running: InquiryServer[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
});

async function serve(opts: Partial<InquiryServerOptions> = {}): Promise<InquiryServer> {
  const server = await startInquiryServer({
    store: new ExecutionStore(),
    control,
    idleTimeoutMs: 0,
    ...opts,
  });
  running.push(server);
  return server;
}

const token = (s: InquiryServer, body: string | Uint8Array) =>
  fetch(`${s.url}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

async function tell(s: InquiryServer, login: string, status: string, body: string): Promise<void> {
  const res = await fetch(`${s.url}/api/control/answers`, {
    method: 'POST',
    headers: {
      'X-Iron-Monkey-Login': login,
      'X-Iron-Monkey-Status': status,
      'Content-Type': 'application/json',
    },
    body,
  });
  expect(res.status).toBe(201);
}

async function last(s: InquiryServer): Promise<Record<string, unknown>> {
  const { logins } = (await (await fetch(`${s.url}/api/control/logins`)).json()) as {
    logins: Record<string, unknown>[];
  };
  return logins[logins.length - 1];
}

describe('the token endpoint', () => {
  it('15. answers 501 not_told when told nothing, and records the login', async () => {
    const s = await serve();
    const res = await token(s, GRANT);
    expect([res.status, await res.json()]).toEqual([501, NOT_TOLD]);
    expect(await last(s)).toMatchObject({
      route: '/oauth/token',
      method: 'POST',
      presented: 'refresh',
      identity: fingerprint('r1'),
      outcome: 'accepted',
      status: 501,
    });
  });

  it('16. hands back the placeholder token it was told', async () => {
    const s = await serve();
    const placeholder =
      '{"access_token":"any-placeholder","token_type":"Bearer","expires_in":3600}';
    await tell(s, `refresh ${fingerprint('r1')}`, '200', placeholder);
    const res = await token(s, GRANT);
    expect([res.status, await res.text()]).toEqual([200, placeholder]);
    expect(await last(s)).toMatchObject({ outcome: 'told', status: 200 });
  });

  it('17. hands back a told refusal, and checks no body', async () => {
    const s = await serve();
    const refusal = '{"error":"invalid_grant","error_description":"told"}';
    await tell(s, `refresh ${fingerprint('r1')}`, '401', refusal);
    const res = await token(s, GRANT);
    expect([res.status, await res.text()]).toEqual([401, refusal]);

    const bare = await token(s, 'grant_type=refresh_token&client_id=c');
    expect([bare.status, await bare.json()]).toEqual([501, NOT_TOLD]);
    const entry = await last(s);
    expect(entry).toMatchObject({ presented: 'refresh', outcome: 'accepted', status: 501 });
    expect(entry).not.toHaveProperty('identity');
  });

  it('refuses a body over 64 KiB with 413, and serves without a control plane', async () => {
    const s = await serve({ control: undefined });
    const res = await token(s, new Uint8Array(64 * 1024 + 1));
    expect([res.status, await res.json()]).toEqual([413, { error: 'request body too large' }]);
    const told = await token(s, GRANT);
    expect([told.status, await told.json()]).toEqual([501, NOT_TOLD]);
  });
});
