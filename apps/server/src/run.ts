import { createApplication, type Application } from './composition-root.js';
import { AppError } from './domain/errors.js';
import { describeError, scrub } from './infrastructure/logger.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface Host {
  readonly env: NodeJS.ProcessEnv;
  once(
    event: 'SIGINT' | 'SIGTERM' | 'uncaughtException',
    handler: (cause?: unknown) => void,
  ): unknown;
  exit(code: number): void;
  readonly stderr: { write(text: string): unknown };
}

/** One line of the same form as those of the logger, which may not exist yet or no more. */
function write(host: Host, failure: Readonly<Record<string, unknown>>): void {
  const time = new Date().toISOString();
  host.stderr.write(`${JSON.stringify({ level: 'fatal', time, ...failure })}\n`);
}

function report(host: Host, error: unknown): void {
  const failure =
    error instanceof AppError
      ? { code: error.code, issues: error.issues }
      : { code: 'STARTUP_FAILED', issues: [scrub(String(error))] };
  write(host, failure);
}

/** Starts the service and wires process signals to a bounded, graceful shutdown. */
export async function run(
  host: Host,
  create: typeof createApplication = createApplication,
  shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS,
): Promise<Application | undefined> {
  // Node.js would print the error as it is, with whatever its message quotes.
  host.once('uncaughtException', (error) => {
    write(host, { code: 'CRASHED', err: describeError(error) });
    host.exit(1);
  });
  let application: Application;
  try {
    application = await create({ env: host.env });
    await application.start();
  } catch (error) {
    report(host, error);
    host.exit(1);
    return undefined;
  }

  const shutdown = (): void => {
    const timer = setTimeout(() => {
      host.exit(1);
    }, shutdownTimeoutMs);
    application.stop().then(
      () => {
        clearTimeout(timer);
        host.exit(0);
      },
      (error: unknown) => {
        clearTimeout(timer);
        report(host, error);
        host.exit(1);
      },
    );
  };
  host.once('SIGINT', shutdown);
  host.once('SIGTERM', shutdown);
  return application;
}
