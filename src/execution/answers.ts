/**
 * @module execution/answers
 * Told answers: how the mocked tool answers one login, set by headers on the
 * control plane. Iron Monkey is a mock engine. The test says, for a login, what
 * the tool answers — the status, the data, a delay, a redirect — and Iron
 * Monkey answers exactly that, positive or negative, whether or not the
 * credential that arrived is "right". It generates nothing and keeps no
 * secret: an identity is a user name, a certificate's `CN`, or a fingerprint.
 */

import { HEADER_NAME } from './login.js';
import type { PresentedLogin } from './login.js';

/** The forms a told answer can name. `header:<Name>` is written out separately. */
const FORMS: readonly string[] = [
  'none',
  'bearer',
  'basic',
  'token',
  'authorization',
  'client-cert',
  'refresh',
];

/** Largest told body, and largest control body. */
export const MAX_ANSWER_BYTES = 64 * 1024;

const STATUS_MIN = 200;
const STATUS_MAX = 599;
const DELAY_MAX = 600_000;

/** One told answer. */
export interface ToldAnswer {
  /** The login text as set: `<form>` or `<form> <identity>`. */
  login: string;
  form: string;
  identity?: string;
  status: number;
  delayMs: number;
  location?: string;
  /** The control request's `Content-Type`, when it gave one. */
  contentType?: string;
  /** Sent byte for byte; empty means the route's own body. */
  body: Buffer;
}

/** What the control plane replies, and lists, for an answer. */
export interface AnswerView {
  login: string;
  status: number;
  delayMs: number;
}

/** An answer the control plane refused, with the sentence that says why. */
export class AnswerRefused extends Error {}

/** Header names compare without regard to case; every other form exactly. */
function formKey(form: string): string {
  return form.startsWith('header:') ? form.toLowerCase() : form;
}

function loginKey(form: string, identity: string | undefined): string {
  return identity === undefined ? formKey(form) : `${formKey(form)} ${identity}`;
}

/** Reads `X-Iron-Monkey-Login`: `<form>` or `<form> <identity>`, split at the first space. */
function parseLogin(value: string | undefined): { form: string; identity?: string } {
  if (value === undefined || value === '') {
    throw new AnswerRefused(
      'X-Iron-Monkey-Login is required: <form> or <form> <identity>, with a form of none, bearer, basic, token, authorization, header:<Name>, client-cert or refresh',
    );
  }
  const space = value.indexOf(' ');
  const form = space < 0 ? value : value.slice(0, space);
  const identity = space < 0 ? undefined : value.slice(space + 1);
  if (form.startsWith('header:')) {
    const name = form.slice('header:'.length);
    if (!HEADER_NAME.test(name)) {
      throw new AnswerRefused(
        `X-Iron-Monkey-Login: header:<Name> needs a name of letters, digits and hyphens, not ${JSON.stringify(name)}`,
      );
    }
  } else if (!FORMS.includes(form)) {
    throw new AnswerRefused(
      `X-Iron-Monkey-Login names an unknown form ${JSON.stringify(form)}: the forms are none, bearer, basic, token, authorization, header:<Name>, client-cert and refresh`,
    );
  }
  if (form === 'none' && identity !== undefined) {
    throw new AnswerRefused(
      `X-Iron-Monkey-Login: none takes no identity, not ${JSON.stringify(identity)}`,
    );
  }
  if (identity === '') {
    throw new AnswerRefused('X-Iron-Monkey-Login: an identity after the space must not be empty');
  }
  return identity === undefined ? { form } : { form, identity };
}

/** Reads an integer header within its range, or refuses with a sentence naming it. */
function parseInteger(
  header: string,
  value: string | undefined,
  min: number,
  max: number,
  fallback?: number,
): number {
  const rule = `${header} must be an integer from ${min} to ${max}`;
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback;
    throw new AnswerRefused(`${rule}, and is required`);
  }
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new AnswerRefused(`${rule}, not ${JSON.stringify(value)}`);
  }
  return n;
}

/** A control request's headers, as the answer reads them. */
export interface AnswerRequest {
  login?: string;
  status?: string;
  delayMs?: string;
  location?: string;
  contentType?: string;
}

/**
 * Builds a told answer from the control request's headers and body.
 *
 * @throws {AnswerRefused} With one sentence naming the header and its rule.
 */
export function parseAnswer(request: AnswerRequest, body: Buffer): ToldAnswer {
  const { form, identity } = parseLogin(request.login);
  const status = parseInteger('X-Iron-Monkey-Status', request.status, STATUS_MIN, STATUS_MAX);
  const delayMs = parseInteger('X-Iron-Monkey-Delay-Ms', request.delayMs, 0, DELAY_MAX, 0);
  if (body.length > MAX_ANSWER_BYTES) {
    throw new AnswerRefused(`the answer's body must be at most ${MAX_ANSWER_BYTES} bytes`);
  }
  const answer: ToldAnswer = {
    login: identity === undefined ? form : `${form} ${identity}`,
    form,
    status,
    delayMs,
    body,
  };
  if (identity !== undefined) answer.identity = identity;
  if (request.location !== undefined && request.location !== '') answer.location = request.location;
  if (request.contentType !== undefined && request.contentType !== '') {
    answer.contentType = request.contentType;
  }
  return answer;
}

/** The view the control plane replies with and lists. */
export function viewOf(answer: ToldAnswer): AnswerView {
  return { login: answer.login, status: answer.status, delayMs: answer.delayMs };
}

/** The told answers of one server, in memory, in the order they were set. */
export class AnswerStore {
  private answers: ToldAnswer[] = [];

  /** Sets one answer; an answer for the same login text is replaced. */
  set(answer: ToldAnswer): void {
    const key = loginKey(answer.form, answer.identity);
    this.answers = this.answers.filter((a) => loginKey(a.form, a.identity) !== key);
    this.answers.push(answer);
  }

  list(): ToldAnswer[] {
    return [...this.answers];
  }

  clear(): void {
    this.answers = [];
  }

  /** The `header:<Name>` forms the answers name, in the order they were set. */
  headerForms(): string[] {
    return this.answers.filter((a) => a.form.startsWith('header:')).map((a) => a.form);
  }

  /**
   * The answer for a login: the one naming its form and its identity, else the
   * one naming only its form, else none.
   */
  match(presented: PresentedLogin): ToldAnswer | undefined {
    const form = formKey(presented.presented);
    const ofForm = this.answers.filter((a) => formKey(a.form) === form);
    if (presented.identity !== undefined) {
      const exact = ofForm.find((a) => a.identity === presented.identity);
      if (exact) return exact;
    }
    return ofForm.find((a) => a.identity === undefined);
  }
}
