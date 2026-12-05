/**
 * @module execution/server
 * The inquiry HTTP surface (`docs/EXECUTION-INQUIRY.md` §2) and, when a
 * control plane is supplied, the daemon surface that lets an operator — or an
 * agent driving the integration — start runs and simulate an unreachable
 * producer.
 *
 * Built on `node:http` with no framework: the surface is a handful of routes,
 * and IM is consumed as a library (hints, catalog resolver, chain derivation
 * are all exported), so a web framework here would tax every consumer.
 *
 * **Two modes, one server.** `run --serve` passes no `control`, so the surface
 * is strictly read-only — a pitch answers inquiries about itself and nothing
 * more. `iron-monkey serve` passes a control plane, which is the whole point
 * of the daemon: the callback path cannot be tested end to end unless the
 * tester can start runs, withhold events, and take the endpoint away on
 * demand.
 *
 * **The idle timer is IM's linger.** A callback fires when a TTL expires,
 * which can be twenty minutes after the run finished, so a process that exits
 * with its last emission can never answer. Two rules keep that honest: a run
 * still in flight VETOES shutdown outright, and the timer is `unref`'d so it
 * never holds the process open by itself. Shutdown closes keep-alive sockets
 * explicitly — `server.close()` alone waits for held connections, which turns
 * "shut down" into "shut down eventually".
 *
 * **The tool's API sits behind a login; the bench does not.** `GET` and
 * `HEAD` on `/api/executions` and `/api/executions/{id}` are the mocked tool's
 * API, and meet its login (`./login.ts`). The bench the person at the machine
 * drives never asks for a credential, as it stays reachable while dark. A
 * producer that is down never reads a credential, so darkness answers first.
 *
 * **Iron Monkey is a mock engine: a login is answered as it was told.** The
 * control plane sets a told answer for a login (`./answers.ts`): the status,
 * the body, a delay, a redirect. A request to the tool's API that presents
 * that login gets exactly that answer, before the token and the login switch
 * are consulted, so a test can refuse a right credential or let a wrong one
 * in. `POST /oauth/token` mocks a token endpoint the same way, and answers
 * only as told. Nothing is generated and nothing is checked.
 *
 * **One handler, two ports.** With `tls`, the same routes are served over
 * HTTPS on a second port, which asks every client for a certificate, refuses
 * no connection for lacking one, and checks none: a certificate's `CN` is a
 * login like any other.
 */

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import { TLSSocket } from 'node:tls';
import { getLogger } from '../logger/index.js';
import { AnswerRefused, AnswerStore, MAX_ANSWER_BYTES, parseAnswer, viewOf } from './answers.js';
import type { ToldAnswer } from './answers.js';
import { fingerprint, judgeLogin, loginChallenge, LOGIN_RECORD_SIZE, readLogin } from './login.js';
import type { LoginRecordEntry, LoginSetting, PresentedLogin, TokenScheme } from './login.js';
import { projectExecution, deriveStatus } from './projection.js';
import type { ExecutionStore } from './store.js';

/** Default quiet window before the server retires itself. */
export const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60_000;

/** Largest control-plane request body accepted. */
const MAX_BODY_BYTES = 64 * 1024;

/** A run the control plane was asked to start. */
export interface StartRunRequest {
  /** Path to the workflow YAML. */
  workflow: string;
  /** Path to an Iron Monkey config file. */
  config?: string;
  /** Bus name to emit on. */
  bus?: string;
  /** Injection specs, e.g. `['missing:artifact-signed', 'abort:build-finished']`. */
  inject?: string[];
  /** Exact per-event interval in ms. */
  interval?: number;
  /** Seed for deterministic ids and timing. */
  seed?: number;
  /** Skip Conduit registration and mint a local chain id. */
  noConduit?: boolean;
}

/** What the control plane reports once a triggered run has begun. */
export interface StartRunResult {
  executionID: string;
  workflowId: string;
}

/** The daemon's control plane. Absent ⇒ the server is read-only. */
export interface InquiryControlPlane {
  /**
   * Starts a run and resolves as soon as its execution is RECORDED — not when
   * it finishes. Rejects when the run could not be started at all.
   */
  startRun(request: StartRunRequest): Promise<StartRunResult>;
}

/** How a darkened endpoint fails: a refusal, or silence. */
export type DarkMode = '5xx' | 'hang';

/** Options for {@link startInquiryServer}. */
export interface InquiryServerOptions {
  /** The record store the endpoint answers from. */
  store: ExecutionStore;
  /** Listen port; `0` picks an ephemeral one (tests, port-isolated benches). */
  port?: number;
  /**
   * Bind address. Defaults to loopback: this endpoint reports what your
   * pipelines are doing and — with a control plane — starts them, so it does
   * not listen on every interface unasked.
   */
  host?: string;
  /**
   * The credential a caller of the tool's API must present; unset or empty,
   * it takes none (dev default, paired with the loopback bind). Never the bench's.
   */
  token?: string;
  /** How the credential is presented. Defaults to `bearer`. */
  tokenScheme?: TokenScheme;
  /** The login at start, `succeed` by default; the control plane can switch it. */
  login?: LoginSetting;
  /** Quiet window before self-shutdown; `0` disables it entirely. */
  idleTimeoutMs?: number;
  /** Invoked after an idle shutdown, so a command can exit cleanly. */
  onIdleShutdown?: () => void;
  /** Supplying this enables the daemon's control plane. */
  control?: InquiryControlPlane;
  /**
   * Catalog root, so a caller can ask what it may trigger BEFORE triggering.
   * Answered in both modes: choosing an entry is not a control action.
   */
  catalogDir?: string;
  /**
   * Called whenever an execution is inquired about. The contract bench uses
   * it to observe whether Conduit's plugin actually CALLED — which is how the
   * callback gate distinguishes "the loop broke" from "the loop never ran".
   */
  onInquiry?: (executionID: string) => void;
  /**
   * Serves the same routes over HTTPS on a second port. The certificate and
   * key are PEM contents the test made; Iron Monkey generates none.
   */
  tls?: InquiryTlsOptions;
}

/** The HTTPS port's settings. */
export interface InquiryTlsOptions {
  /** Listen port; `0` picks an ephemeral one. */
  port?: number;
  /** PEM: the server certificate and its chain. */
  cert: string | Buffer;
  /** PEM: the server's private key. */
  key: string | Buffer;
}

/** A running inquiry server. */
export interface InquiryServer {
  /** The bound port (resolved, even when `0` was requested). */
  port: number;
  /** Base URL callers should be given. */
  url: string;
  /** The HTTPS port, when `tls` was given. */
  tlsPort?: number;
  /** The HTTPS base URL, when `tls` was given. */
  tlsUrl?: string;
  /** Marks activity — run lifecycle transitions count, not just requests. */
  touch(): void;
  /** Stops listening and drops keep-alive sockets. */
  close(): Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    // A stale inquiry answer is worse than none: statuses change as the run
    // progresses, and the plugin may poll within one window.
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/** Reads a JSON body, capped, rejecting anything oversized or unparseable. */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Reads a body, keeping at most `max` bytes. A longer body is read to its end
 * and dropped, so the connection stays usable, and reported as too large.
 */
async function readRaw(
  req: IncomingMessage,
  max: number,
): Promise<{ body: Buffer; tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) tooLarge = true;
    else chunks.push(chunk as Buffer);
  }
  return { body: tooLarge ? Buffer.alloc(0) : Buffer.concat(chunks), tooLarge };
}

/** What a route of the tool's API answers on its own: a status and a JSON body. */
interface RouteAnswer {
  status: number;
  body: unknown;
}

const NOT_TOLD = {
  error: 'not_told',
  error_description: 'Iron Monkey was told no answer for this login',
};

const TOO_LARGE = 'request body too large';

/**
 * Sends a told answer, after its delay. An empty told body is the route's own
 * body, when the route has one. `204` and `304` carry no body; `HEAD` gets none.
 *
 * @returns The status sent.
 */
async function sendTold(
  res: ServerResponse,
  method: string,
  told: ToldAnswer,
  own?: RouteAnswer,
): Promise<number> {
  if (told.delayMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, told.delayMs).unref());
  }
  let body = told.body;
  let contentType = told.contentType ?? 'application/json';
  if (body.length === 0 && own !== undefined) {
    body = Buffer.from(JSON.stringify(own.body));
    contentType = 'application/json';
  }
  if (res.destroyed) return told.status;
  const bodiless = told.status === 204 || told.status === 304;
  const headers: Record<string, string | number> = {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  };
  if (told.location !== undefined) headers.Location = told.location;
  if (!bodiless) headers['Content-Length'] = body.length;
  res.writeHead(told.status, headers);
  res.end(bodiless || method === 'HEAD' ? undefined : body);
  return told.status;
}

/**
 * Starts the inquiry server.
 *
 * @returns The listening server, with its resolved port.
 */
export async function startInquiryServer(opts: InquiryServerOptions): Promise<InquiryServer> {
  const logger = getLogger();
  const host = opts.host ?? '127.0.0.1';
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const { store, control } = opts;

  let idleTimer: NodeJS.Timeout | undefined;
  let closed = false;
  /** Epoch ms until which inquiries are darkened; 0 = lit. */
  let darkUntil = 0;
  let darkMode: DarkMode = '5xx';
  /** The login in force; the control plane can switch it. */
  let login: LoginSetting = opts.login ?? 'succeed';
  const tokenScheme: TokenScheme = opts.tokenScheme ?? 'bearer';
  const challenge = loginChallenge(opts.token, tokenScheme);
  /** The last LOGIN_RECORD_SIZE requests the login read, oldest first. */
  const logins: LoginRecordEntry[] = [];
  /** How the tool answers each login, as the control plane told it. */
  const answers = new AnswerStore();

  const isDark = (): boolean => darkUntil > Date.now();

  /** `true` while any run is still open — an unconditional veto on shutdown. */
  const runInFlight = (): boolean => store.list().some((r) => r.endedAt === undefined);

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    void handle(req, res).catch((err: unknown) => {
      logger.error({ err: (err as Error).message }, 'inquiry request failed');
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
    });
    resetIdle();
  };
  const server: Server = createServer(onRequest);
  const tlsServer: HttpsServer | undefined =
    opts.tls === undefined
      ? undefined
      : createHttpsServer(
          {
            cert: opts.tls.cert,
            key: opts.tls.key,
            // Ask every client for a certificate, refuse none for lacking one,
            // and check none: Iron Monkey reads a certificate, it never judges one.
            requestCert: true,
            rejectUnauthorized: false,
          },
          onRequest,
        );

  /** The `header:<Name>` forms to read: the scheme's, then the answers', once each. */
  function namedHeaders(): string[] {
    const forms = [
      ...(tokenScheme.startsWith('header:') ? [tokenScheme] : []),
      ...answers.headerForms(),
    ];
    const seen = new Set<string>();
    return forms.filter((f) => {
      const key = f.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** Adds one entry to the login record, in the record's order of fields. */
  function record(
    at: string,
    method: string,
    route: string,
    presented: PresentedLogin,
    outcome: LoginRecordEntry['outcome'],
    status: number,
    reason?: string,
  ): void {
    logins.push({
      at,
      method,
      route,
      presented: presented.presented,
      ...(presented.identity !== undefined ? { identity: presented.identity } : {}),
      outcome,
      ...(reason !== undefined ? { reason } : {}),
      status,
    });
    if (logins.length > LOGIN_RECORD_SIZE) logins.shift();
  }

  /** What `GET /api/executions` and `GET /api/executions/{id}` answer on their own. */
  function executionsAnswer(route: string): RouteAnswer {
    if (route === '/api/executions') {
      return {
        status: 200,
        body: {
          executions: store.list().map((r) => ({
            executionID: r.executionID,
            workflowId: r.workflowId,
            status: deriveStatus(r),
            startedAt: new Date(r.startedAt).toISOString(),
            endedAt: r.endedAt === undefined ? undefined : new Date(r.endedAt).toISOString(),
          })),
        },
      };
    }
    const id = decodeURIComponent(route.slice('/api/executions/'.length));
    opts.onInquiry?.(id);
    const found = store.get(id);
    if (found.outcome === 'found') return { status: 200, body: projectExecution(found.record) };
    // 410 vs 404 is a real distinction for the caller: "I had this and let
    // it go" is a retention artifact, "I never had this" is a wrong id.
    if (found.outcome === 'gone') {
      return {
        status: 410,
        body: { error: 'execution record aged out of retention', executionID: id },
      };
    }
    return { status: 404, body: { error: 'unknown execution', executionID: id } };
  }

  /**
   * The tool's API, lit: the login is read, then a told answer is used, else
   * the login switch and the token judge it, then the route answers.
   */
  async function answerToolApi(
    req: IncomingMessage,
    res: ServerResponse,
    at: string,
    method: string,
    route: string,
    onBehalfOf: unknown,
  ): Promise<void> {
    const socket = req.socket instanceof TLSSocket ? req.socket : undefined;
    const presented = readLogin(req.headers, namedHeaders(), socket);
    const told = answers.match(presented);
    if (told !== undefined) {
      logger.info({ method, route, onBehalfOf, ...presented, outcome: 'told' }, 'inquiry request');
      const own = told.body.length === 0 ? executionsAnswer(route) : undefined;
      const status = await sendTold(res, method, told, own);
      record(at, method, route, presented, 'told', status);
      return;
    }
    const verdict = judgeLogin(req.headers, { token: opts.token, tokenScheme, login });
    // Logged verbatim so the bench can assert the runner identity arrived.
    // IM RECORDS this header; IM cannot verify it — it is inbound data, not
    // an authentication IM performs (docs/EXECUTION-INQUIRY.md §2).
    logger.info(
      { method, route, onBehalfOf, ...presented, outcome: verdict.outcome, reason: verdict.reason },
      'inquiry request',
    );
    if (verdict.outcome === 'refused') {
      if (challenge !== undefined) res.setHeader('WWW-Authenticate', challenge);
      json(res, 401, { error: 'unauthorized', reason: verdict.reason });
      record(at, method, route, presented, 'refused', 401, verdict.reason);
      return;
    }
    const own = executionsAnswer(route);
    json(res, own.status, own.body);
    record(at, method, route, presented, 'accepted', own.status);
  }

  /**
   * `POST /oauth/token`: the login is the `refresh_token` field, and the
   * answer is only ever a told one. Nothing else in the body is checked.
   */
  async function answerToken(
    req: IncomingMessage,
    res: ServerResponse,
    at: string,
    route: string,
    onBehalfOf: unknown,
  ): Promise<void> {
    const method = 'POST';
    const { body, tooLarge } = await readRaw(req, MAX_BODY_BYTES);
    if (tooLarge) {
      const presented: PresentedLogin = { presented: 'refresh' };
      logger.info(
        { method, route, onBehalfOf, ...presented, outcome: 'refused', reason: TOO_LARGE },
        'inquiry request',
      );
      json(res, 413, { error: TOO_LARGE });
      record(at, method, route, presented, 'refused', 413, TOO_LARGE);
      return;
    }
    const refreshToken = new URLSearchParams(body.toString('utf-8')).get('refresh_token');
    const presented: PresentedLogin =
      refreshToken === null || refreshToken === ''
        ? { presented: 'refresh' }
        : { presented: 'refresh', identity: fingerprint(refreshToken) };
    const told = answers.match(presented);
    if (told !== undefined) {
      logger.info({ method, route, onBehalfOf, ...presented, outcome: 'told' }, 'inquiry request');
      const status = await sendTold(res, method, told);
      record(at, method, route, presented, 'told', status);
      return;
    }
    logger.info(
      { method, route, onBehalfOf, ...presented, outcome: 'accepted' },
      'inquiry request',
    );
    json(res, 501, NOT_TOLD);
    record(at, method, route, presented, 'accepted', 501);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const at = new Date().toISOString();
    const onBehalfOf = req.headers['x-conduit-on-behalf-of'];
    const url = new URL(req.url ?? '/', `http://${host}`);
    const route = url.pathname;
    const method = req.method ?? 'GET';
    // Read once: the login and the dark answer below must agree on it.
    const dark = isDark();
    const toolApi =
      (method === 'GET' || method === 'HEAD') &&
      (route === '/api/executions' || route.startsWith('/api/executions/'));

    // Only the tool's API meets the login, and only while it is lit: a
    // producer that is down never reads a credential.
    if (toolApi && !dark) {
      await answerToolApi(req, res, at, method, route, onBehalfOf);
      return;
    }
    // The token endpoint answers only as told; darkness, the login switch
    // and the token are not its.
    if (route === '/oauth/token' && method === 'POST') {
      await answerToken(req, res, at, route, onBehalfOf);
      return;
    }

    logger.info({ method, route, onBehalfOf }, 'inquiry request');

    // ── control plane (daemon only) ─────────────────────────────────────────
    if (route.startsWith('/api/control/')) {
      if (!control) {
        json(res, 404, { error: 'control plane not enabled; start with `iron-monkey serve`' });
        return;
      }
      if (route === '/api/control/answers') {
        if (method === 'GET') {
          json(res, 200, { answers: answers.list().map(viewOf) });
          return;
        }
        if (method === 'DELETE') {
          answers.clear();
          logger.warn({}, 'told answers cleared');
          json(res, 200, { answers: [] });
          return;
        }
        if (method === 'POST') {
          const { body, tooLarge } = await readRaw(req, MAX_ANSWER_BYTES);
          const header = (name: string): string | undefined => {
            const value = req.headers[name];
            return typeof value === 'string' ? value : undefined;
          };
          try {
            if (tooLarge) {
              throw new AnswerRefused(
                `the answer's body must be at most ${MAX_ANSWER_BYTES} bytes`,
              );
            }
            const answer = parseAnswer(
              {
                login: header('x-iron-monkey-login'),
                status: header('x-iron-monkey-status'),
                delayMs: header('x-iron-monkey-delay-ms'),
                location: header('x-iron-monkey-location'),
                contentType: header('content-type'),
              },
              body,
            );
            answers.set(answer);
            logger.warn(
              { login: answer.login, status: answer.status, delayMs: answer.delayMs },
              'answer told',
            );
            json(res, 201, viewOf(answer));
          } catch (err) {
            if (!(err instanceof AnswerRefused)) throw err;
            json(res, 400, { error: err.message });
          }
          return;
        }
      }
      if (route === '/api/control/go-dark') {
        if (method === 'GET') {
          json(res, 200, {
            dark: isDark(),
            mode: darkMode,
            until: darkUntil === 0 ? undefined : new Date(darkUntil).toISOString(),
          });
          return;
        }
        if (method === 'DELETE') {
          darkUntil = 0;
          logger.warn({}, 'inquiries restored');
          json(res, 200, { dark: false });
          return;
        }
        if (method === 'POST') {
          const body = await readJson(req);
          const seconds = typeof body.seconds === 'number' ? body.seconds : 60;
          darkMode = body.mode === 'hang' ? 'hang' : '5xx';
          darkUntil = Date.now() + seconds * 1000;
          logger.warn({ mode: darkMode, seconds }, 'inquiries going dark');
          json(res, 200, {
            dark: true,
            mode: darkMode,
            until: new Date(darkUntil).toISOString(),
          });
          return;
        }
      }
      if (route === '/api/control/login') {
        if (method === 'GET') {
          json(res, 200, { login });
          return;
        }
        if (method === 'PUT') {
          let body: Record<string, unknown> = {};
          try {
            body = await readJson(req);
          } catch {
            // An unreadable body is refused below, as any other wrong body is.
          }
          if (body.login !== 'succeed' && body.login !== 'fail') {
            json(res, 400, { error: `field 'login' must be "succeed" or "fail"` });
            return;
          }
          login = body.login;
          logger.warn({ login }, 'login set');
          json(res, 200, { login });
          return;
        }
      }
      if (route === '/api/control/logins' && method === 'GET') {
        json(res, 200, { logins });
        return;
      }
      json(res, 404, { error: 'unknown control route', route });
      return;
    }

    // /healthz and the control plane stay reachable while dark ON PURPOSE:
    // the driver that darkened the endpoint has to be able to see it and turn
    // it back on. Only the inquiry routes — the ones Conduit calls — go away.
    if (route === '/healthz') {
      json(res, 200, {
        ok: true,
        executions: store.size(),
        runInFlight: runInFlight(),
        dark: isDark(),
        control: Boolean(control),
      });
      return;
    }

    if (route.startsWith('/api/executions') && dark) {
      if (darkMode === 'hang') {
        // Deliberately no response: the plugin's "endpoint hangs" row, which
        // exercises its ≤5-minute retry budget rather than a fast failure.
        logger.warn({ route }, 'dark: hanging the request');
        return;
      }
      json(res, 503, { error: 'producer unavailable (simulated)' });
      return;
    }

    // ── starting a run (daemon only) ────────────────────────────────────────
    if (route === '/api/executions' && method === 'POST') {
      if (!control) {
        json(res, 405, {
          error: 'this server is read-only; start with `iron-monkey serve` to trigger runs',
        });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJson(req);
      } catch (err) {
        json(res, 400, { error: (err as Error).message });
        return;
      }
      if (typeof body.workflow !== 'string' || body.workflow === '') {
        json(res, 400, { error: "field 'workflow' (path to a workflow YAML) is required" });
        return;
      }
      try {
        const started = await control.startRun({
          workflow: body.workflow,
          config: typeof body.config === 'string' ? body.config : undefined,
          bus: typeof body.bus === 'string' ? body.bus : undefined,
          inject: Array.isArray(body.inject) ? (body.inject as string[]) : undefined,
          interval: typeof body.interval === 'number' ? body.interval : undefined,
          seed: typeof body.seed === 'number' ? body.seed : undefined,
          noConduit: body.noConduit === true,
        });
        // 202: the run is under way, not finished. Poll the execution for its
        // progress — that is the whole point of the record being live.
        json(res, 202, { ...started, status: 'accepted' });
      } catch (err) {
        json(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      json(res, 405, { error: 'method not allowed', allowed: ['GET'] });
      return;
    }

    if (route === '/api/catalog') {
      if (opts.catalogDir === undefined) {
        json(res, 404, { error: 'no catalog configured' });
        return;
      }
      const { loadCatalog } = await import('../catalog/store.js');
      const catalog = loadCatalog(opts.catalogDir);
      json(res, 200, {
        dir: catalog.dir,
        entries: catalog.list().map((e) => ({
          ref: `catalog:${e.id}`,
          kind: e.kind,
          id: e.id,
        })),
        problems: catalog.problems().length,
        conflicts: catalog.conflicts().map((c) => c.id),
      });
      return;
    }

    // GET and HEAD on /api/executions… were answered above, lit or dark.
    json(res, 404, { error: 'not found', route });
  }

  function resetIdle(): void {
    if (idleTimeoutMs <= 0 || closed) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(onIdle, idleTimeoutMs);
    // Never let the idle timer itself be the reason the process is alive.
    idleTimer.unref();
  }

  function onIdle(): void {
    if (closed) return;
    if (runInFlight()) {
      // A pitch is still running; the quiet window restarts behind it.
      resetIdle();
      return;
    }
    logger.info(
      { idleMs: idleTimeoutMs, executions: store.size() },
      'inquiry server idle; shutting down',
    );
    void close().then(() => opts.onIdleShutdown?.());
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    const servers: (Server | HttpsServer)[] = tlsServer ? [server, tlsServer] : [server];
    await Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve());
            // Keep-alive sockets — and any request being deliberately hung —
            // would otherwise hold the close open until their own timeouts expire.
            s.closeIdleConnections();
            s.closeAllConnections();
          }),
      ),
    );
  }

  /** Listens on `port` and answers the bound one. */
  async function listen(s: Server | HttpsServer, wanted: number): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject);
      s.listen(wanted, host, () => {
        s.off('error', reject);
        resolve();
      });
    });
    const address = s.address();
    return typeof address === 'object' && address !== null ? address.port : wanted;
  }

  const port = await listen(server, opts.port ?? 0);
  let tlsPort: number | undefined;
  if (tlsServer !== undefined) {
    try {
      tlsPort = await listen(tlsServer, opts.tls?.port ?? 0);
    } catch (err) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw err;
    }
  }
  resetIdle();

  logger.info(
    {
      host,
      port,
      tlsPort,
      idleTimeoutMs,
      authenticated: Boolean(opts.token),
      control: Boolean(control),
    },
    'inquiry server listening',
  );

  return {
    port,
    url: `http://${host}:${port}`,
    ...(tlsPort !== undefined ? { tlsPort, tlsUrl: `https://${host}:${tlsPort}` } : {}),
    touch: resetIdle,
    close,
  };
}
