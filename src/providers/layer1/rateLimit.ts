/**
 * Recognises a rate limit and reads how long the provider asks to wait.
 *
 * Layer 0 already throws `RateLimitError`. Native adapters (Gemini, Groq, Cohere…)
 * throw a plain `Error`, whose text is then the only clue.
 */

import { Layer0Error, RateLimitError } from '../layer0/errors.js';

const RATE_LIMIT_TEXT =
  /\b429\b|quota|rate[ _-]?limit|too many requests|resource[ _]exhausted|insufficient (?:balance|credit|funds)/i;
/** « retry in 23.4s », « try again in 7m12s », « retry after 30 s ». */
const DELAY_INTRODUCTION = /(?:retry|again) (?:in|after) /i;
const LEADING_MINUTES = /^(\d{1,4})m(?!s)/i;
const LEADING_SECONDS = /^([\d.]{1,12}) ?s/i;
const DEFAULT_WAIT_SECONDS = 60;

export function isRateLimit(error: unknown): error is Error {
  if (error instanceof RateLimitError) return true;
  if (!(error instanceof Error) || error instanceof Layer0Error) return false;
  return RATE_LIMIT_TEXT.test(error.message);
}

function secondsInText(message: string): number | undefined {
  const introduction = DELAY_INTRODUCTION.exec(message);
  if (!introduction) return undefined;
  const delay = message.slice(introduction.index + introduction[0].length);
  const minutes = LEADING_MINUTES.exec(delay);
  const seconds = LEADING_SECONDS.exec(minutes ? delay.slice(minutes[0].length) : delay);
  if (!minutes && !seconds) return undefined;
  const total = Number(minutes?.[1] ?? 0) * 60 + Number(seconds?.[1] ?? 0);
  return Number.isNaN(total) ? undefined : total;
}

/** Whole seconds, at least one: Redis refuses an expiry of zero. */
export function waitSecondsOf(error: Error): number {
  if (error instanceof RateLimitError && error.retryAfterMs !== undefined) {
    return Math.max(1, Math.ceil(error.retryAfterMs / 1000));
  }
  return Math.max(1, Math.ceil(secondsInText(error.message) ?? DEFAULT_WAIT_SECONDS));
}
