/**
 * `/mlogin[/...]` answers each request as its own `X-Iron-Monkey-Resp-*`
 * headers say, reads nothing else, keeps nothing, and refuses with `501` only
 * an answer Node cannot send. Iron Monkey's own login is gone.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { request } from 'node:http';
import { connect } from 'node:net';
import {
  ExecutionStore,
  INQUIRY_WINDOW_MS,
  RETENTION_SLACK_MS,
} from '../../src/execution/store.js';
import { startInquiryServer } from '../../src/execution/server.js';
import type { InquiryServer } from '../../src/execution/server.js';
import { createLogger, setLogger } from '../../src/logger/index.js';
import type { Manifest } from '../../src/manifest/types.js';

setLogger(createLogger({ level: 'fatal', format: 'json' }));

const control = { startRun: () => Promise.resolve({ executionID: 'x', workflowId: 'wf' }) };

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

const running: InquiryServer[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
});

async function start(withControl = true): Promise<InquiryServer> {
  const server = await startInquiryServer({
    store: store(),
    ...(withControl ? { control } : {}),
    port: 0,
    idleTimeoutMs: 0,
  });
  running.push(server);
  return server;
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  rawHeaders: string[];
  body: string;
}

/** One request through `node:http`, so repeated headers go out as sent. */
function call(
  server: InquiryServer,
  path: string,
  headers: Record<string, string | string[]> = {},
  method = 'GET',
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(`${server.url}${path}`, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: Buffer.concat(chunks).toString('latin1'),
        }),
      );
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Writes `GET /mlogin` with these header lines on a raw socket; reads until the server ends it. */
function rawCall(server: InquiryServer, lines: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(server.port, '127.0.0.1');
    let got = '';
    socket.on('data', (chunk: Buffer) => (got += chunk.toString('latin1')));
    socket.on('end', () => resolve(got));
    socket.on('error', reject);
    socket.write(['GET /mlogin HTTP/1.1', 'Host: x', ...lines, '', ''].join('\r\n'));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const timers = (): number =>
  process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;

/** The answer test 3 asks for; tests 3 and 7 share it. */
const ASKED = {
  'X-Iron-Monkey-Resp-Status': '200',
  'X-Iron-Monkey-Resp-Header': 'Content-Type: application/json',
  'X-Iron-Monkey-Resp-Body': '{"status":"finished","withheld":[]}',
};

describe('/mlogin answers as its headers say', () => {
  it('1: a request that asks for nothing is refused 501', async () => {
    const reply = await call(await start(), '/mlogin');
    expect(reply.status).toBe(501);
    expect(reply.headers['content-type']).toBe('application/json');
    expect(JSON.parse(reply.body)).toEqual({
      error: 'the request carries no X-Iron-Monkey-Resp-Status',
    });
  });

  it('2: a status only, whatever login the request carries', async () => {
    const reply = await call(await start(), '/mlogin/api/executions/exec-1', {
      'X-Iron-Monkey-Resp-Status': '401',
      Authorization: 'Basic c2FtLW9sc2VuOng=',
    });
    expect(reply.status).toBe(401);
    expect(reply.body).toBe('');
    expect(reply.headers['content-type']).toBeUndefined();
  });

  it('3: a body and its type', async () => {
    const reply = await call(await start(), '/mlogin', ASKED);
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('{"status":"finished","withheld":[]}');
    expect(reply.headers['content-type']).toBe('application/json');
  });

  it('4: headers as asked, repeated and with commas, and framing as asked', async () => {
    const server = await start();
    const reply = await call(server, '/mlogin', {
      'X-Iron-Monkey-Resp-Status': '302',
      'X-Iron-Monkey-Resp-Header': [
        'Location: http://example.invalid/x',
        'WWW-Authenticate: Basic realm="a, b"',
        'WWW-Authenticate: Negotiate',
      ],
    });
    expect(reply.status).toBe(302);
    expect(reply.headers.location).toBe('http://example.invalid/x');
    const challenges = reply.rawHeaders.filter(
      (_, i) => i % 2 === 1 && reply.rawHeaders[i - 1].toLowerCase() === 'www-authenticate',
    );
    expect(challenges).toEqual(['Basic realm="a, b"', 'Negotiate']);

    const short = await rawCall(server, [
      'X-Iron-Monkey-Resp-Status: 200',
      'X-Iron-Monkey-Resp-Header: Content-Length: 100',
      'X-Iron-Monkey-Resp-Header: Connection: close',
      'X-Iron-Monkey-Resp-Body: short',
    ]);
    expect(short).toMatch(
      /^HTTP\/1\.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\nDate: [^\r]+\r\n\r\nshort$/,
    );

    const chunked = await rawCall(server, [
      'X-Iron-Monkey-Resp-Status: 200',
      'X-Iron-Monkey-Resp-Header: Transfer-Encoding: chunked',
      'X-Iron-Monkey-Resp-Header: Connection: close',
      'X-Iron-Monkey-Resp-Body: hello',
    ]);
    expect(chunked).toMatch(
      /^HTTP\/1\.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nDate: [^\r]+\r\n\r\n5\r\nhello\r\n0\r\n\r\n$/,
    );
  });

  it('5: the delay, a wait past one setTimeout, and the wait cleared on close', async () => {
    const server = await start();
    const sent = Date.now();
    const reply = await call(server, '/mlogin', {
      'X-Iron-Monkey-Resp-Status': '200',
      'X-Iron-Monkey-Resp-Delay-Ms': '300',
    });
    expect(reply.status).toBe(200);
    expect(Date.now() - sent).toBeGreaterThanOrEqual(300);

    const before = timers();
    const socket = connect(server.port, '127.0.0.1');
    let got = '';
    socket.on('data', (chunk: Buffer) => (got += chunk.toString('latin1')));
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    socket.write(
      [
        'GET /mlogin HTTP/1.1',
        'Host: x',
        'X-Iron-Monkey-Resp-Status: 200',
        'X-Iron-Monkey-Resp-Delay-Ms: 2147483648',
        '',
        '',
      ].join('\r\n'),
    );
    await sleep(500);
    expect(got).toBe('');
    expect(timers()).toBe(before + 1);
    socket.destroy();
    await sleep(100);
    expect(timers()).toBe(before);
  });

  it('6: HEAD gets the status and no body', async () => {
    const reply = await call(
      await start(),
      '/mlogin',
      { 'X-Iron-Monkey-Resp-Status': '200', 'X-Iron-Monkey-Resp-Body': 'hello' },
      'HEAD',
    );
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('');
  });

  it('7: the method, path, query, other headers and body change nothing', async () => {
    const server = await start();
    const seen = (r: Reply) => ({
      status: r.status,
      type: r.headers['content-type'],
      length: r.headers['content-length'],
      body: r.body,
    });
    const asked = seen(await call(server, '/mlogin', ASKED));
    const others = [
      await call(server, '/mlogin/a', ASKED),
      await call(
        server,
        '/mlogin/token?x=1',
        { ...ASKED, 'Content-Type': 'application/x-www-form-urlencoded' },
        'POST',
        'grant_type=refresh_token&refresh_token=r1',
      ),
      await call(server, '/mlogin', { ...ASKED, Authorization: 'Bearer t1' }, 'PUT'),
      await call(server, '/mlogin/b/c', { ...ASKED, 'X-Api-Key': 'k1' }, 'DELETE'),
    ];
    for (const reply of others) expect(seen(reply)).toEqual(asked);
  });

  it('8: nothing is kept between requests', async () => {
    const server = await start();
    const status = async (asked: string): Promise<number> =>
      (await call(server, '/mlogin', { 'X-Iron-Monkey-Resp-Status': asked })).status;
    expect([await status('401'), await status('200'), await status('401')]).toEqual([
      401, 200, 401,
    ]);
  });

  it('9: an answer that cannot be given is refused 501 with its sentence', async () => {
    const server = await start();
    const refusal = async (headers: Record<string, string>): Promise<[number, string]> => {
      const reply = await call(server, '/mlogin', headers);
      return [reply.status, (JSON.parse(reply.body) as { error: string }).error];
    };
    const status = 'X-Iron-Monkey-Resp-Status must be an integer from 200 to 599';
    for (const asked of ['99', '100', '199', '600', 'abc', '-1']) {
      expect(await refusal({ 'X-Iron-Monkey-Resp-Status': asked })).toEqual([501, status]);
    }
    const delay = 'X-Iron-Monkey-Resp-Delay-Ms must be an integer of 0 or more';
    for (const asked of ['-1', '1.5']) {
      expect(
        await refusal({ 'X-Iron-Monkey-Resp-Status': '200', 'X-Iron-Monkey-Resp-Delay-Ms': asked }),
      ).toEqual([501, delay]);
    }
    const header = 'X-Iron-Monkey-Resp-Header must be <Name>: <value>, with a name HTTP allows';
    for (const asked of ['Location', 'X Api: v']) {
      expect(
        await refusal({ 'X-Iron-Monkey-Resp-Status': '200', 'X-Iron-Monkey-Resp-Header': asked }),
      ).toEqual([501, header]);
    }
  });

  it('10: a body near the 64 KiB header limit', async () => {
    const body = 'a'.repeat(60_000);
    const reply = await call(await start(), '/mlogin', {
      'X-Iron-Monkey-Resp-Status': '200',
      'X-Iron-Monkey-Resp-Body': body,
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(body);
  });

  it('11: only /mlogin and the paths under it are the endpoint', async () => {
    const server = await start();
    const near = await call(server, '/mlogins');
    expect(near.status).toBe(404);
    expect(JSON.parse(near.body)).toEqual({ error: 'not found', route: '/mlogins' });
    const record = await call(server, '/api/executions/exec-1', {
      'X-Iron-Monkey-Resp-Status': '401',
    });
    expect(record.status).toBe(200);
    expect(JSON.parse(record.body)).toMatchObject({ executionID: 'exec-1' });
  });

  it('12: darkness does not reach the endpoint', async () => {
    const server = await start();
    const dark = await call(
      server,
      '/api/control/go-dark',
      { 'Content-Type': 'application/json' },
      'POST',
      '{"mode":"5xx","seconds":60}',
    );
    expect(dark.status).toBe(200);
    expect((await call(server, '/api/executions/exec-1')).status).toBe(503);
    expect((await call(server, '/mlogin', { 'X-Iron-Monkey-Resp-Status': '200' })).status).toBe(
      200,
    );
  });

  it('13: a server with no control plane serves it', async () => {
    const reply = await call(await start(false), '/mlogin', {
      'X-Iron-Monkey-Resp-Status': '204',
    });
    expect(reply.status).toBe(204);
  });
});

describe("Iron Monkey's own login is gone", () => {
  it('14: the tool API takes any request, and the login routes are unknown', async () => {
    const server = await start();
    for (const method of ['GET', 'HEAD']) {
      expect((await call(server, '/api/executions/exec-1', {}, method)).status).toBe(200);
      expect(
        (await call(server, '/api/executions/exec-1', { Authorization: 'Bearer anything' }, method))
          .status,
      ).toBe(200);
    }
    for (const route of ['/api/control/login', '/api/control/logins']) {
      const reply = await call(server, route);
      expect(reply.status).toBe(404);
      expect(JSON.parse(reply.body)).toEqual({ error: 'unknown control route', route });
    }
  });

  it('the store helper answers 410 for old and 404 for an unknown id', async () => {
    const server = await start();
    expect((await call(server, '/api/executions/old')).status).toBe(410);
    expect((await call(server, '/api/executions/nope')).status).toBe(404);
  });
});
