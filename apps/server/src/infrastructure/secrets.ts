import { createHash, hkdfSync, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { AppError } from '../domain/errors.js';

const REDACTED = '[REDACTED]';
const MAX_SECRET_FILE_BYTES = 4096;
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

/** The content without the line break that editors and `echo` leave at the end, or what is wrong. */
function readSecretFile(path: string): { readonly value: string } | { readonly issue: string } {
  let file: number | undefined;
  try {
    // Non-blocking, so that a named pipe cannot hang startup.
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const status = fstatSync(file);
    if (!status.isFile()) return { issue: 'does not name a regular file' };
    if (status.size > MAX_SECRET_FILE_BYTES) return { issue: 'names a file that is too large' };
    const value = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    return value === '' ? { issue: 'names an empty file' } : { value };
  } catch {
    // Without the path: it may be the secret itself, put into the wrong variable.
    return { issue: 'names a file that cannot be read' };
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

type SecretName = 'TRICKSTARR_PASSWORD' | 'TRICKSTARR_API_KEY' | 'TRICKSTARR_REDIS_URL';

/** Takes a secret from its variable or from the file that `<name>_FILE` names, never from both. */
function readSecret(env: NodeJS.ProcessEnv, name: SecretName, issues: string[]) {
  const value = env[name] ?? '';
  const path = env[`${name}_FILE`] ?? '';
  if (path === '') return value;
  if (value !== '') {
    issues.push(`${name} and ${name}_FILE must not both be set`);
    return undefined;
  }
  const read = readSecretFile(path);
  if ('value' in read) return read.value;
  issues.push(`${name}_FILE ${read.issue}`);
  return undefined;
}

export function loadSecrets(env: NodeJS.ProcessEnv): Secrets {
  const issues: string[] = [];
  const password = readSecret(env, 'TRICKSTARR_PASSWORD', issues);
  const apiKey = readSecret(env, 'TRICKSTARR_API_KEY', issues);
  const redisUrl = readSecret(env, 'TRICKSTARR_REDIS_URL', issues);
  const check = (name: SecretName, issue: string | undefined) => {
    if (issue !== undefined) issues.push(`${name} ${issue}`);
  };
  if (password !== undefined) {
    check('TRICKSTARR_PASSWORD', weakness(password, 12, /^[\x20-\x7E]+$/));
  }
  if (apiKey !== undefined) check('TRICKSTARR_API_KEY', weakness(apiKey, 32, /^[\x21-\x7E]+$/));
  if (issues.length === 0 && password === apiKey) {
    issues.push('TRICKSTARR_PASSWORD and TRICKSTARR_API_KEY must differ');
  }
  if (redisUrl !== undefined && redisUrl !== '' && !isRedisUrl(redisUrl)) {
    issues.push('TRICKSTARR_REDIS_URL must be a redis:// or rediss:// URL');
  }
  if (password === undefined || apiKey === undefined || issues.length > 0) {
    throw new AppError('SECRETS_INVALID', 'Invalid secrets', issues);
  }
  return Object.freeze({
    password: new Secret(password),
    apiKey: new Secret(apiKey),
    ...(redisUrl === undefined || redisUrl === '' ? {} : { redisUrl }),
  });
}
