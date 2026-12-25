import { SourceFailure } from '../../application/network/failure.js';
import { parseRetryAfter } from '../../application/network/retry.js';

const SCANNED_CHARACTERS = 65_536;

// On a refusal, any sign of a challenge widget is enough.
const REFUSAL_MARKERS =
  /cf-chl-|cf_chl_opt|g-recaptcha|h-captcha|captcha-delivery\.com|px-captcha|ddos-guard|<title>\s*(just a moment|attention required)/i;
// A successful page may legitimately embed a captcha in a form, so only an interstitial counts.
const INTERSTITIAL_TITLE = /<title>\s*just a moment/i;
const INTERSTITIAL_SCRIPT = /cf_chl_opt|cf-chl-/i;

export interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** The start of the body as text. Read only when needed. */
  readonly text: () => string;
}

function isChallenge({ status, headers, text }: Answer): boolean {
  if (headers['cf-mitigated'] === 'challenge') return true;
  const start = text().slice(0, SCANNED_CHARACTERS);
  if (status >= 400) return REFUSAL_MARKERS.test(start);
  return INTERSTITIAL_TITLE.test(start) && INTERSTITIAL_SCRIPT.test(start);
}

/**
 * Decides whether a response is a failure of the source. Challenges are only detected and
 * reported; nothing here tries to get past one.
 */
export function failureOf(answer: Answer, now: number): SourceFailure | undefined {
  const { status, headers } = answer;
  const retryAfterMs = parseRetryAfter(headers['retry-after'], now);
  const message = `The source answered ${String(status)}`;

  if (isChallenge(answer)) {
    return new SourceFailure('CHALLENGE_REQUIRED', 'The source asked for a challenge', {
      impact: 'challenge',
      retryAfterMs,
    });
  }
  if (status === 429) {
    return new SourceFailure('RATE_LIMITED', message, { impact: 'rate-limited', retryAfterMs });
  }
  if (status === 401 || status === 403 || status === 451) {
    return new SourceFailure('ACCESS_DENIED', message, { impact: 'denied', retryAfterMs });
  }
  if (status < 500) return undefined;
  return new SourceFailure('UNAVAILABLE', message, {
    impact: 'failure',
    transient: status >= 502 && status <= 504,
    retryAfterMs,
  });
}
