import { createHash, hkdfSync, timingSafeEqual } from 'node:crypto';
import { inspect } from 'node:util';
import { AppError } from '../domain/errors.js';

const REDACTED = '[REDACTED]';
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** Holds a secret so that printing or serializing it never reveals the value. */
export class Secret {
  readonly #digest: Buffer;

  constructor(value: string) {
    this.#digest = digest(value);
  }

  /** Constant-time comparison. */
  matches(candidate: string): boolean {
    return timingSafeEqual(this.#digest, digest(candidate));
  }

  /** A 32-byte key for one purpose. It changes with the secret and does not reveal it. */
  deriveKey(purpose: string): Buffer {
    // The former name of the project, on purpose: another label would change every GUID (ADR 029).
    return Buffer.from(hkdfSync('sha256', this.#digest, '', `trickster/${purpose}`, 32));
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}

export interface Secrets {
  /** For operator access only. Never accepted where an API key is expected. */
  readonly password: Secret;
  readonly apiKey: Secret;
  /** May contain a password. Absent when no Redis is used. */
  readonly redisUrl?: string;
}

function isRedisUrl(value: string): boolean {
  if (value.length > 2048 || !URL.canParse(value)) return false;
  const { protocol, hostname, pathname, search, hash, username, password } = new URL(value);
  try {
    // One by one, as the client does.
    decodeURIComponent(username);
    decodeURIComponent(password);
  } catch {
    return false;
  }
  return (
    (protocol === 'redis:' || protocol === 'rediss:') &&
    hostname !== '' &&
    /^\/?\d{0,3}$/.test(pathname) &&
    search === '' &&
    hash === ''
  );
}

const PLACEHOLDER =
  /change[-_ ]?me|replace[-_ ]?me|^(password|trickst(?:er|arr)|secret|admin|example)/i;

function weakness(value: string, minLength: number, allowed: RegExp): string | undefined {
  if (value === '') return 'is required';
  if (value.length < minLength) return `must have at least ${String(minLength)} characters`;
  if (value.length > 256 || !allowed.test(value)) return 'has invalid characters or length';
  if (PLACEHOLDER.test(value) || new Set(value).size < 5) return 'is an insecure default';
  return undefined;
}

export function loadSecrets(env: NodeJS.ProcessEnv): Secrets {
  const password = env['TRICKSTARR_PASSWORD'] ?? '';
  const apiKey = env['TRICKSTARR_API_KEY'] ?? '';
  const redisUrl = env['TRICKSTARR_REDIS_URL'] ?? '';
  const checks = [
    ['TRICKSTARR_PASSWORD', weakness(password, 12, /^[\x20-\x7E]+$/)],
    ['TRICKSTARR_API_KEY', weakness(apiKey, 32, /^[\x21-\x7E]+$/)],
  ] as const;
  const issues = checks.flatMap(([name, issue]) =>
    issue === undefined ? [] : [`${name} ${issue}`],
  );
  if (issues.length === 0 && password === apiKey) {
    issues.push('TRICKSTARR_PASSWORD and TRICKSTARR_API_KEY must differ');
  }
  if (redisUrl !== '' && !isRedisUrl(redisUrl)) {
    issues.push('TRICKSTARR_REDIS_URL must be a redis:// or rediss:// URL');
  }
  if (issues.length > 0) throw new AppError('SECRETS_INVALID', 'Invalid secrets', issues);
  return Object.freeze({
    password: new Secret(password),
    apiKey: new Secret(apiKey),
    ...(redisUrl === '' ? {} : { redisUrl }),
  });
}
