/**
 * The TLS port: the same routes over HTTPS, where a client certificate's `CN`
 * is a login like any other. Iron Monkey asks every client for a certificate,
 * refuses none for lacking one, and checks none. The certificates here are
 * throwaway files the test makes; Iron Monkey generates nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import path from 'node:path';
import { ExecutionStore } from '../../src/execution/store.js';
import { startInquiryServer } from '../../src/execution/server.js';
import type { InquiryServer } from '../../src/execution/server.js';
import { createLogger, setLogger } from '../../src/logger/index.js';
import type { Manifest } from '../../src/manifest/types.js';
import { makeTmpDir } from '../helpers.js';

setLogger(createLogger({ level: 'fatal', format: 'json' }));

const E1 = '/api/executions/exec-1';
const EC = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

let dir: string;
let server: InquiryServer;
const file = (name: string): Buffer => readFileSync(path.join(dir, name));

beforeAll(async () => {
  dir = await makeTmpDir('im-tls');
  const openssl = (args: string[]): void => {
    execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  };
  openssl([
    'req',
    '-x509',
    ...EC,
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-days',
    '2',
    '-subj',
    '/CN=im-test-ca',
  ]);
  openssl(['req', ...EC, '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost']);
  writeFileSync(path.join(dir, 'server.ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  openssl([
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'server.pem',
    '-days',
    '2',
    '-extfile',
    'server.ext',
  ]);
  openssl(['req', ...EC, '-keyout', 'sam.key', '-out', 'sam.csr', '-subj', '/CN=sam-olsen']);
  openssl([
    'x509',
    '-req',
    '-in',
    'sam.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'sam.pem',
    '-days',
    '2',
  ]);

  const store = new ExecutionStore();
  store.open('exec-1', 'wf', { events: [] } as unknown as Manifest);
  server = await startInquiryServer({
    store,
    control: { startRun: () => Promise.resolve({ executionID: 'x', workflowId: 'wf' }) },
    idleTimeoutMs: 0,
    tls: { port: 0, cert: file('server.pem'), key: file('server.key') },
  });
});

afterAll(async () => {
  await server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A GET over HTTPS trusting the test CA, with the client certificate when given. */
function tlsGet(withCert: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: server.tlsPort,
        path: E1,
        method: 'GET',
        ca: file('ca.pem'),
        agent: false,
        ...(withCert ? { cert: file('sam.pem'), key: file('sam.key') } : {}),
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function last(): Promise<Record<string, unknown>> {
  const { logins } = (await (await fetch(`${server.url}/api/control/logins`)).json()) as {
    logins: Record<string, unknown>[];
  };
  return logins[logins.length - 1];
}

describe('the TLS port', () => {
  it('18. reads a client certificate’s CN as the login, and checks nothing', async () => {
    expect(server.tlsUrl).toBe(`https://127.0.0.1:${server.tlsPort}`);
    expect(await tlsGet(true)).toBe(200);
    const entry = await last();
    expect(entry).toMatchObject({
      presented: 'client-cert',
      identity: 'sam-olsen',
      outcome: 'accepted',
      status: 200,
    });
    expect(Object.keys(entry).sort()).toEqual(
      ['at', 'identity', 'method', 'outcome', 'presented', 'route', 'status'].sort(),
    );
  });

  it('19. a client with no certificate presents none', async () => {
    expect(await tlsGet(false)).toBe(200);
    expect(await last()).toMatchObject({ presented: 'none', outcome: 'accepted' });
  });

  it('20. answers a certificate’s login as told', async () => {
    const res = await fetch(`${server.url}/api/control/answers`, {
      method: 'POST',
      headers: { 'X-Iron-Monkey-Login': 'client-cert sam-olsen', 'X-Iron-Monkey-Status': '401' },
    });
    expect(res.status).toBe(201);
    expect(await tlsGet(true)).toBe(401);
    expect(await last()).toMatchObject({ presented: 'client-cert', outcome: 'told', status: 401 });
  });

  it('21. still answers on its HTTP port', async () => {
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
  });
});
