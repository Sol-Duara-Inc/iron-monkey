import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import type { LogLevel, LogFormat } from '../../logger/index.js';

/** The HTTPS port's settings, once read; `undefined` when there is no TLS port. */
export interface TlsSettings {
  port: number;
  cert: Buffer;
  key: Buffer;
}

/**
 * Reads `--tls-port`, `--tls-cert` and `--tls-key`, or their variables. A flag
 * wins over its variable, and an empty value is an unset one. The files are
 * read here, so a wrong setting stops `serve` before it listens. Iron Monkey
 * generates no certificate: these are files the test made.
 *
 * @throws One line naming the setting, when the files are missing or unreadable.
 */
export function resolveTlsSettings(
  flags: { tlsPort?: number | string; tlsCert?: string; tlsKey?: string },
  env: NodeJS.ProcessEnv,
): TlsSettings | undefined {
  const pick = (flag: number | string | undefined, variable: string | undefined) => {
    const value = flag ?? variable;
    return value === undefined || value === '' ? undefined : value;
  };
  const port = pick(flags.tlsPort, env.IRON_MONKEY_TLS_PORT);
  if (port === undefined) return undefined;
  const certPath = pick(flags.tlsCert, env.IRON_MONKEY_TLS_CERT) as string | undefined;
  const keyPath = pick(flags.tlsKey, env.IRON_MONKEY_TLS_KEY) as string | undefined;
  if (certPath === undefined || keyPath === undefined) {
    throw new Error(
      '--tls-port (IRON_MONKEY_TLS_PORT) needs --tls-cert and --tls-key (IRON_MONKEY_TLS_CERT, IRON_MONKEY_TLS_KEY)',
    );
  }
  const read = (flag: string, variable: string, file: string): Buffer => {
    try {
      return readFileSync(file);
    } catch (err) {
      throw new Error(
        `${flag} (${variable}) cannot be read: ${file}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`,
      );
    }
  };
  return {
    // Read as --port is read.
    port: typeof port === 'number' ? port : parseInt(port),
    cert: read('--tls-cert', 'IRON_MONKEY_TLS_CERT', certPath),
    key: read('--tls-key', 'IRON_MONKEY_TLS_KEY', keyPath),
  };
}

/**
 * `iron-monkey serve` — the daemon.
 *
 * The inquiry endpoint alone is not testable: proving Conduit's expiry
 * callback works means starting a run, withholding an event so a TTL really
 * breaches, asking IM what happened, and taking the endpoint away to prove
 * the no-answer path. All four have to be drivable from outside the process,
 * which is why the daemon carries a control plane and `run --serve` does not.
 *
 * Routes (see `docs/EXECUTION-INQUIRY.md`):
 *
 *   POST   /api/executions          start a run → 202 { executionID }
 *   GET    /api/executions          list the retained records
 *   GET    /api/executions/{id}     the inquiry answer
 *   POST   /api/control/go-dark     stop answering inquiries (5xx or hang)
 *   DELETE /api/control/go-dark     answer again
 *   GET    /api/control/login       whether the tool's login succeeds or fails
 *   PUT    /api/control/login       set it: { "login": "succeed" | "fail" }
 *   GET    /api/control/logins      the last 100 logins read, with their answers
 *   POST   /api/control/answers     tell how one login is answered (X-Iron-Monkey-* headers)
 *   GET    /api/control/answers     the told answers, in the order set
 *   DELETE /api/control/answers     forget them all
 *   POST   /oauth/token             the mocked token endpoint; answers only as told
 *   GET    /healthz                 always answers, even while dark
 *
 * Only the two GET routes on /api/executions (and HEAD on them) meet the
 * login that --token, --token-scheme and --login set, after any told answer
 * for that request's login; every other route but /oauth/token is the bench
 * and takes no credential. With --tls-port, --tls-cert and --tls-key the
 * same routes are also served over HTTPS, where a client certificate's CN is
 * a login like any other, and is never checked.
 */
export function serveCommand(): Command {
  const cmd = new Command('serve')
    .description('run the daemon: trigger runs and answer Conduit expiry inquiries')
    .option('--port <port>', 'listen port (default 8137; 0 picks a free one)', parseInt)
    .option('--host <host>', 'bind address (default 127.0.0.1)')
    .option('--token <token>', "credential the tool's API requires (env IRON_MONKEY_TOKEN)")
    .option(
      '--token-scheme <scheme>',
      'bearer | basic | header:<Name> (env IRON_MONKEY_TOKEN_SCHEME)',
    )
    .option('--login <login>', 'succeed | fail (env IRON_MONKEY_LOGIN)')
    .option(
      '--tls-port <port>',
      'also serve over HTTPS on this port (env IRON_MONKEY_TLS_PORT)',
      parseInt,
    )
    .option('--tls-cert <file>', 'PEM server certificate and chain (env IRON_MONKEY_TLS_CERT)')
    .option('--tls-key <file>', 'PEM server private key (env IRON_MONKEY_TLS_KEY)')
    .option('--config <path>', 'default Iron Monkey config for triggered runs')
    .option('--bus <name>', 'default bus for triggered runs')
    .option('--workflow-root <dir>', 'restrict triggered workflows to paths inside this directory')
    .option('--catalog <dir>', 'catalog directory for catalog:<id> triggers')
    .option(
      '--idle-timeout <ms>',
      'quiet window before the daemon retires itself; 0 never retires (default 3600000)',
      parseInt,
    )
    .option('--log-level <level>', 'error | warn | info | debug', 'info')
    .option('--log-format <fmt>', 'json | text', 'json');

  cmd.action(async (options: Record<string, unknown>) => {
    // First, so a bad setting stops the daemon before it listens.
    const { resolveLoginSettings } = await import('../../execution/login.js');
    const login = resolveLoginSettings(
      {
        token: options.token as string | undefined,
        tokenScheme: options.tokenScheme as string | undefined,
        login: options.login as string | undefined,
      },
      process.env,
    );
    const tls = resolveTlsSettings(
      {
        tlsPort: options.tlsPort as number | undefined,
        tlsCert: options.tlsCert as string | undefined,
        tlsKey: options.tlsKey as string | undefined,
      },
      process.env,
    );
    const { createLogger, setLogger } = await import('../../logger/index.js');
    const { getExecutionStore } = await import('../../execution/store.js');
    const { startInquiryServer } = await import('../../execution/server.js');
    const { createControlPlane } = await import('../../execution/control.js');
    const { resolveCatalogRoot } = await import('../../catalog/roots.js');
    const catalogRoot = resolveCatalogRoot({ flag: options.catalog as string | undefined });

    const logger = createLogger({
      level: (options.logLevel as LogLevel | undefined) ?? 'info',
      format: (options.logFormat as LogFormat | undefined) ?? 'json',
    });
    setLogger(logger);

    let resolveIdle: () => void = () => {};
    const idle = new Promise<void>((resolve) => {
      resolveIdle = resolve;
    });

    const server = await startInquiryServer({
      store: getExecutionStore(),
      port: (options.port as number | undefined) ?? 8137,
      host: options.host as string | undefined,
      token: login.token,
      tokenScheme: login.tokenScheme,
      login: login.login,
      ...(tls !== undefined ? { tls } : {}),
      idleTimeoutMs: options.idleTimeout as number | undefined,
      catalogDir: catalogRoot.dir,
      onIdleShutdown: () => resolveIdle(),
      control: createControlPlane({
        config: options.config as string | undefined,
        bus: options.bus as string | undefined,
        workflowRoot: options.workflowRoot as string | undefined,
        catalogDir: catalogRoot.dir,
        logLevel: options.logLevel as string | undefined,
        logFormat: options.logFormat as string | undefined,
      }),
    });

    process.stdout.write(`iron-monkey daemon: ${server.url}\n`);
    if (server.tlsUrl !== undefined) {
      process.stdout.write(`iron-monkey daemon (tls): ${server.tlsUrl}\n`);
    }
    logger.info(
      { url: server.url, tlsUrl: server.tlsUrl, workflowRoot: options.workflowRoot },
      'daemon ready',
    );

    const stop = (signal: string): void => {
      logger.info({ signal }, 'daemon stopping');
      void server.close().then(() => resolveIdle());
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));

    await idle;
  });

  return cmd;
}
