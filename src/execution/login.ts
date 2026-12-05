/**
 * @module execution/login
 * The mocked tool's login: the right credential in a form Conduit sends is
 * let in, anything else is refused, and a login set to fail refuses everyone,
 * as a tool refuses a revoked or expired credential. The credential is never
 * written down; the record keeps the FORM a request presented.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { TLSSocket } from 'node:tls';

/** How the tool takes its credential. */
export type TokenScheme = 'bearer' | 'basic' | `header:${string}`;

/** Whether the tool's login lets a caller in. */
export type LoginSetting = 'succeed' | 'fail';

const NO_CREDENTIAL = 'no credential was presented';
const WRONG_CREDENTIAL = 'the credential presented is not the one this tool takes';
const LOGIN_FAILS = "this tool's login is set to fail";

/** How many judged requests the login record keeps. */
export const LOGIN_RECORD_SIZE = 100;

/** The login a server runs with. */
export interface LoginSettings {
  /** Undefined or empty: no credential is asked. */
  token?: string;
  tokenScheme: TokenScheme;
  login: LoginSetting;
}

/** What the login made of one request. */
export interface LoginVerdict {
  /** The form the request presented, never its value. */
  presented: string;
  outcome: 'accepted' | 'refused';
  /** On a refusal only. */
  reason?: string;
}

/**
 * One login a request presented: its form, and who presented it. The identity
 * is never a secret: a user name, a certificate's `CN`, or a fingerprint.
 */
export interface PresentedLogin {
  presented: string;
  /** Present only when the login has one. */
  identity?: string;
}

/** One entry of the login record, written once its answer is sent. */
export interface LoginRecordEntry {
  /** When the request arrived, ISO-8601. */
  at: string;
  method: string;
  route: string;
  presented: string;
  identity?: string;
  /** `told` when a told answer was used; else as the login judged it. */
  outcome: 'accepted' | 'refused' | 'told';
  /** On a refusal only. */
  reason?: string;
  /** The HTTP status sent. */
  status: number;
}

/** A header name: letters, digits and hyphens. */
export const HEADER_NAME = /^[A-Za-z0-9-]+$/;

/**
 * Names a secret without keeping it: `sha256:` and the first 16 lower-case
 * hex digits of the SHA-256 of its UTF-8 bytes. A test that knows the
 * placeholder it sent can compute the same name; nobody can go back from it.
 */
export function fingerprint(material: string): string {
  return `sha256:${createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 16)}`;
}

/**
 * Reads a scheme as Conduit reads one, so a scheme copied from Conduit means
 * the same here: spaces around it are ignored, the word matches in any case,
 * and a header's name is kept as written.
 */
function parseTokenScheme(value: string): TokenScheme | undefined {
  const scheme = value.trim();
  const lower = scheme.toLowerCase();
  if (lower === 'bearer' || lower === 'basic') return lower;
  if (!lower.startsWith('header:')) return undefined;
  const name = scheme.slice('header:'.length).trim();
  return HEADER_NAME.test(name) ? `header:${name}` : undefined;
}

/**
 * The login `iron-monkey serve` starts with. A flag wins over its variable,
 * and an empty value is an unset one.
 *
 * @throws One line naming the setting, when a value is outside its values.
 */
export function resolveLoginSettings(
  flags: { token?: string; tokenScheme?: string; login?: string },
  env: NodeJS.ProcessEnv,
): LoginSettings {
  const token = flags.token ?? env.IRON_MONKEY_TOKEN;
  const scheme = flags.tokenScheme ?? env.IRON_MONKEY_TOKEN_SCHEME;
  const login = flags.login ?? env.IRON_MONKEY_LOGIN;

  let tokenScheme: TokenScheme = 'bearer';
  if (scheme !== undefined && scheme !== '') {
    const parsed = parseTokenScheme(scheme);
    if (parsed === undefined) {
      throw new Error(
        `--token-scheme (IRON_MONKEY_TOKEN_SCHEME) must be bearer, basic or header:<Name> with a name of letters, digits and hyphens, not ${JSON.stringify(scheme)}`,
      );
    }
    tokenScheme = parsed;
  }

  if (login !== undefined && login !== '' && login !== 'succeed' && login !== 'fail') {
    throw new Error(
      `--login (IRON_MONKEY_LOGIN) must be succeed or fail, not ${JSON.stringify(login)}`,
    );
  }

  return {
    token: token === '' ? undefined : token,
    tokenScheme,
    login: login === 'fail' ? 'fail' : 'succeed',
  };
}

/**
 * The challenge a refusal carries when a token is set: one for `bearer` and
 * `basic`, none for a header of the tool's own naming.
 */
export function loginChallenge(token: string | undefined, scheme: TokenScheme): string | undefined {
  if (token === undefined || token === '') return undefined;
  if (scheme === 'bearer') return 'Bearer realm="iron-monkey"';
  if (scheme === 'basic') return 'Basic realm="iron-monkey"';
  return undefined;
}

/** `Authorization` as its first word, lower-cased, and what follows the spaces after it. */
function authorization(headers: IncomingHttpHeaders): { word: string; rest?: string } | undefined {
  const value = headers.authorization;
  if (value === undefined || value === '') return undefined;
  const space = value.indexOf(' ');
  if (space < 0) return { word: value.toLowerCase() };
  return { word: value.slice(0, space).toLowerCase(), rest: value.slice(space).trimStart() };
}

/** The header a `header:<Name>` scheme names, if present and not empty; Node lower-cases names. */
function namedHeader(headers: IncomingHttpHeaders, scheme: TokenScheme): string | undefined {
  if (!scheme.startsWith('header:')) return undefined;
  const value = headers[scheme.slice('header:'.length).toLowerCase()];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Compares two secrets in constant time, whatever their lengths. */
function sameSecret(presented: Buffer, expected: Buffer): boolean {
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * The words of `Authorization` the record names. Any other is `authorization`,
 * because a caller may have put the credential itself where the word goes.
 */
const NAMED_WORDS: ReadonlySet<string> = new Set(['bearer', 'basic', 'token']);

/** The form a request presented: the scheme's header, else a named word of `Authorization`. */
function presentedForm(headers: IncomingHttpHeaders, scheme: TokenScheme): string {
  if (namedHeader(headers, scheme) !== undefined) return scheme;
  const auth = authorization(headers);
  if (auth === undefined) return 'none';
  return NAMED_WORDS.has(auth.word) ? auth.word : 'authorization';
}

/** The user part of a Basic credential: the decoded text before the first `:`. */
function basicUser(encoded: string | undefined): string | undefined {
  if (encoded === undefined || encoded === '') return undefined;
  const decoded = Buffer.from(encoded, 'base64').toString('utf-8');
  const colon = decoded.indexOf(':');
  return colon > 0 ? decoded.slice(0, colon) : undefined;
}

/** A presented login, with the identity left out when there is none. */
function login(presented: string, identity: string | undefined): PresentedLogin {
  return identity === undefined || identity === '' ? { presented } : { presented, identity };
}

/** The subject `CN` of the client's certificate, `null` when it presented none. */
function clientCertificate(socket: TLSSocket | undefined): { cn?: string } | null {
  if (socket === undefined) return null;
  // An empty object, not null, is what Node answers when the client sent none.
  const peer = socket.getPeerCertificate();
  if (peer === null || typeof peer !== 'object' || Object.keys(peer).length === 0) return null;
  const cn: unknown = peer.subject?.CN;
  if (typeof cn === 'string') return { cn };
  if (Array.isArray(cn) && typeof cn[0] === 'string') return { cn: cn[0] };
  return {};
}

/**
 * Reads the one login a request to the mocked tool presents, checking in this
 * order: a named header, then `Authorization`, then a TLS client certificate,
 * else `none`. Nothing is checked: not a token, not a certificate's chain.
 *
 * @param headers - The request's headers; Node lower-cases their names.
 * @param named - The `header:<Name>` forms to look for, in order: the
 *   scheme's first, then the ones answers name, in the order they were set.
 *   The form is recorded with the name as it is written here.
 * @param socket - The TLS socket, on the TLS port only.
 */
export function readLogin(
  headers: IncomingHttpHeaders,
  named: readonly string[],
  socket?: TLSSocket,
): PresentedLogin {
  for (const form of named) {
    const value = headers[form.slice('header:'.length).toLowerCase()];
    if (typeof value === 'string' && value !== '') return login(form, fingerprint(value));
  }
  const auth = authorization(headers);
  if (auth !== undefined) {
    if (auth.word === 'bearer' || auth.word === 'token') {
      return login(auth.word, auth.rest ? fingerprint(auth.rest) : undefined);
    }
    if (auth.word === 'basic') return login('basic', basicUser(auth.rest));
    return login('authorization', fingerprint(headers.authorization as string));
  }
  const certificate = clientCertificate(socket);
  if (certificate !== null) return login('client-cert', certificate.cn);
  return { presented: 'none' };
}

/** The credential presented in the scheme's form, or `undefined` when none was. */
function presentedCredential(
  headers: IncomingHttpHeaders,
  scheme: TokenScheme,
): Buffer | undefined {
  if (scheme.startsWith('header:')) {
    const value = namedHeader(headers, scheme);
    return value === undefined ? undefined : Buffer.from(value);
  }
  const auth = authorization(headers);
  if (auth === undefined || auth.word !== scheme || auth.rest === undefined) return undefined;
  return Buffer.from(auth.rest, scheme === 'basic' ? 'base64' : 'utf-8');
}

/**
 * Judges one request to the tool's API. A login set to fail refuses first,
 * whatever was presented. A tool with no token lets every caller in.
 * Otherwise the request must present the token in the scheme's form.
 */
export function judgeLogin(headers: IncomingHttpHeaders, settings: LoginSettings): LoginVerdict {
  const { token, tokenScheme, login } = settings;
  const presented = presentedForm(headers, tokenScheme);
  if (login === 'fail') return { presented, outcome: 'refused', reason: LOGIN_FAILS };
  if (token === undefined || token === '') return { presented, outcome: 'accepted' };
  const credential = presentedCredential(headers, tokenScheme);
  if (credential === undefined) return { presented, outcome: 'refused', reason: NO_CREDENTIAL };
  if (!sameSecret(credential, Buffer.from(token))) {
    return { presented, outcome: 'refused', reason: WRONG_CREDENTIAL };
  }
  return { presented, outcome: 'accepted' };
}
