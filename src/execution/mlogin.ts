/**
 * @module execution/mlogin
 * The mock login endpoint, `/mlogin[/...]`: each request carries its own
 * answer in `X-Iron-Monkey-Resp-*` headers, and Iron Monkey gives that answer.
 *
 * Iron Monkey understands nothing it mocks and keeps nothing. It reads only
 * the headers addressed to it, never the method, path, query, any other
 * header or the body, so it never reads, judges or matches a login. The
 * tester wrote the test and holds the authority over what it asks for; the
 * one refusal is an answer Node cannot send, which is `501`.
 *
 * | Header                        | Value                                         |
 * |-------------------------------|-----------------------------------------------|
 * | `X-Iron-Monkey-Resp-Status`   | required: digits, 200 to 599                  |
 * | `X-Iron-Monkey-Resp-Delay-Ms` | digits, 0 or more, no ceiling; default 0      |
 * | `X-Iron-Monkey-Resp-Body`     | the body, the header's bytes as they arrived  |
 * | `X-Iron-Monkey-Resp-Header`   | repeatable: one header to send, `Name: value` |
 */

import { validateHeaderName } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';

/** The answer a request asked for. */
export interface MloginAnswer {
  status: number;
  /** Milliseconds to wait before answering. */
  delayMs: number;
  /** The headers to send, in the order asked, a name possibly repeated. */
  headers: [name: string, value: string][];
  body: Buffer;
}

/** A request whose answer Node cannot send: Iron Monkey answers it `501`. */
export interface MloginRefusal {
  error: string;
}

const NO_STATUS = 'the request carries no X-Iron-Monkey-Resp-Status';
const BAD_STATUS = 'X-Iron-Monkey-Resp-Status must be an integer from 200 to 599';
const BAD_DELAY = 'X-Iron-Monkey-Resp-Delay-Ms must be an integer of 0 or more';
const BAD_HEADER = 'X-Iron-Monkey-Resp-Header must be <Name>: <value>, with a name HTTP allows';

const DIGITS = /^\d+$/;

/** Node joins a repeated custom header with `, `; its type still allows a list. */
function text(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(', ') : value;
}

/**
 * Reads the answer a request asks for from its `X-Iron-Monkey-Resp-*`
 * headers, and nothing else. `distinct` is Node's `req.headersDistinct`, so a
 * repeated `X-Iron-Monkey-Resp-Header` whose value holds a comma stays whole.
 * The checks run in a fixed order, and the first that fails is answered.
 */
export function readMloginAnswer(
  headers: IncomingHttpHeaders,
  distinct: NodeJS.Dict<string[]>,
): MloginAnswer | MloginRefusal {
  const status = text(headers['x-iron-monkey-resp-status']);
  if (status === undefined) return { error: NO_STATUS };
  if (!DIGITS.test(status) || Number(status) < 200 || Number(status) > 599) {
    return { error: BAD_STATUS };
  }

  const delay = text(headers['x-iron-monkey-resp-delay-ms']) ?? '0';
  if (!DIGITS.test(delay)) return { error: BAD_DELAY };

  const asked: [string, string][] = [];
  for (const line of distinct['x-iron-monkey-resp-header'] ?? []) {
    const colon = line.indexOf(':');
    if (colon < 0) return { error: BAD_HEADER };
    const name = line.slice(0, colon);
    try {
      validateHeaderName(name);
    } catch {
      return { error: BAD_HEADER };
    }
    asked.push([name, line.slice(colon + 1).replace(/^ +/, '')]);
  }

  const body = text(headers['x-iron-monkey-resp-body']);
  return {
    status: Number(status),
    delayMs: Number(delay),
    headers: asked,
    // Node hands a header value over as latin1: this turns it back into the
    // bytes that arrived.
    body: body === undefined ? Buffer.alloc(0) : Buffer.from(body, 'latin1'),
  };
}
