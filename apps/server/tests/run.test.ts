import { describe, expect, it, vi } from 'vitest';
import { AppError, type Application } from '@trickstarr/server';
import { run, type Host } from '../src/run.js';
import { ENV, PASSWORD } from '../../../tests/support/env.js';

function host() {
  const signals = new Map<string, (cause?: unknown) => void>();
  const written: string[] = [];
  const exit = vi.fn<(code: number) => void>();
  const value: Host = {
    env: ENV,
    once: (signal, handler) => signals.set(signal, handler),
    exit,
    stderr: { write: (text) => written.push(text) },
  };
  return { value, signals, written, exit };
}

const application = (stop: () => Promise<void>): Application =>
  ({ start: () => Promise.resolve('address'), stop }) as Application;

describe('run', () => {
  it('starts the real application and exits cleanly on a signal', async () => {
    const { value, signals, exit } = host();
    const started = await run(value);
    expect(started).toBeDefined();
    signals.get('SIGTERM')?.();
    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(0);
    });
    expect(signals.has('SIGINT')).toBe(true);
  });

  it('reports startup problems without secret values', async () => {
    const { value, written, exit } = host();
    const env = { TRICKSTARR_PASSWORD: PASSWORD };
    await expect(run({ ...value, env })).resolves.toBeUndefined();
    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.parse(written[0] ?? '{}')).toMatchObject({
      level: 'fatal',
      code: 'SECRETS_INVALID',
      issues: ['TRICKSTARR_API_KEY is required'],
    });
    expect(written.join('')).not.toContain(PASSWORD);
  });

  it('names unexpected startup errors without their message', async () => {
    const { value, written } = host();
    await run(value, () => Promise.reject(new Error('bind https://u:pw@a.example/?k=v')));
    expect(written.join('')).toContain('STARTUP_FAILED');
    expect(written.join('')).not.toContain('a.example');
    expect(JSON.parse(written[0] ?? '{}')).toMatchObject({ err: { type: 'Error' } });
  });

  it('reports a crash as one line that quotes nothing, and exits', async () => {
    const { value, signals, written, exit } = host();
    await run(value, () => Promise.resolve(application(() => Promise.resolve())));
    signals.get('uncaughtException')?.(
      Object.assign(new TypeError(`page said\n    at ${PASSWORD}`), { code: 'E_ODD' }),
    );
    expect(exit).toHaveBeenCalledWith(1);
    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0] ?? '{}') as { err: { stack: string[] }; time: string };
    expect(line).toMatchObject({
      level: 'fatal',
      code: 'CRASHED',
      err: { type: 'TypeError', code: 'E_ODD' },
    });
    expect(line.err.stack[0]).toContain('run.test.ts');
    expect(Date.parse(line.time)).not.toBeNaN();
    expect(written[0]).not.toContain(PASSWORD);
  });

  it('exits with a failure when shutdown fails', async () => {
    const { value, signals, written, exit } = host();
    await run(value, () =>
      Promise.resolve(application(() => Promise.reject(new AppError('CONFIG_INVALID', 'x')))),
    );
    signals.get('SIGINT')?.();
    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(1);
    });
    expect(written.join('')).toContain('CONFIG_INVALID');
  });

  it('forces exit when shutdown hangs', async () => {
    const { value, signals, exit } = host();
    await run(value, () => Promise.resolve(application(() => new Promise(() => undefined))), 10);
    signals.get('SIGTERM')?.();
    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(1);
    });
  });
});
