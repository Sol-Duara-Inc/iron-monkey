/**
 * `iron-monkey serve` reads no login setting: not from a flag, and not from
 * the environment. Driven through commander; each daemon retires itself after
 * a short idle window, so every run ends on its own.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Command } from 'commander';
import { serveCommand } from '../../src/cli/commands/serve.js';
import { runCommand } from '../../src/cli/commands/run.js';
import { pitchCommand } from '../../src/cli/commands/pitch.js';

const KEYS = ['IRON_MONKEY_TOKEN', 'IRON_MONKEY_TOKEN_SCHEME', 'IRON_MONKEY_LOGIN'];
const saved: Record<string, string | undefined> = {};
let printed = '';

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  printed = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    printed += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function serve(args: string[]): Promise<unknown> {
  const base = ['--port', '0', '--idle-timeout', '300', '--log-level', 'error'];
  return serveCommand().parseAsync([...base, ...args], { from: 'user' });
}

/** Starts the daemon; answers its address, read from the line it prints, and its run. */
async function daemon(args: string[]): Promise<[string, Promise<unknown>]> {
  const done = serve(args);
  for (let i = 0; i < 300; i++) {
    const found = printed.match(/iron-monkey daemon: (\S+)/);
    if (found) return [found[1], done];
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('the daemon never printed its address');
}

async function status(url: string, headers: Record<string, string> = {}): Promise<number> {
  return (await fetch(`${url}/api/executions`, { headers })).status;
}

describe('serve: no login', () => {
  it('15: starts whatever the old login variables hold, and takes no credential', async () => {
    process.env.IRON_MONKEY_TOKEN = 'im-env-token';
    process.env.IRON_MONKEY_TOKEN_SCHEME = 'bogus';
    process.env.IRON_MONKEY_LOGIN = 'bogus';
    const [url, done] = await daemon([]);
    expect(printed).toMatch(/iron-monkey daemon: http:\/\//);
    expect(await status(url)).toBe(200);
    await done;
  });

  it('16: has no login, inquiry-token or TLS flag', () => {
    const longs = (cmd: Command): (string | undefined)[] => cmd.options.map((o) => o.long);
    const serve = longs(serveCommand());
    for (const flag of ['--token', '--token-scheme', '--login']) expect(serve).not.toContain(flag);
    expect(serve.filter((flag) => flag?.startsWith('--tls'))).toEqual([]);
    expect(longs(runCommand())).not.toContain('--inquiry-token');
    expect(longs(pitchCommand())).not.toContain('--inquiry-token');
  });
});
