import { createServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

const END = '\r\n';

/** Complete commands at the start of `buffer`, and what is left. Clients send arrays of strings. */
function parse(buffer: Buffer): { readonly commands: string[][]; readonly rest: Buffer } {
  const commands: string[][] = [];
  let at = 0;
  const line = (from: number) => {
    const end = buffer.indexOf(END, from);
    return end < 0 ? undefined : { text: buffer.toString('utf8', from, end), next: end + 2 };
  };
  for (;;) {
    const head = line(at);
    if (head === undefined) break;
    let next = head.next;
    const parts: string[] = [];
    while (parts.length < Number(head.text.slice(1))) {
      const size = line(next);
      if (size === undefined) break;
      const end = size.next + Number(size.text.slice(1));
      if (buffer.length < end + 2) break;
      parts.push(buffer.toString('utf8', size.next, end));
      next = end + 2;
    }
    if (parts.length < Number(head.text.slice(1))) break;
    commands.push(parts);
    at = next;
  }
  return { commands, rest: buffer.subarray(at) };
}

/** Speaks as much of the Redis protocol as the cache needs, on the loopback interface. */
export async function startFakeRedis({ port = 0, rejectsPassword = false } = {}) {
  const values = new Map<string, string>();
  const commands: string[][] = [];
  const sockets = new Set<Socket>();
  let silent = false;
  let refusing = false;

  const answer = ([name = '', key = '', value = '']: readonly string[]): string => {
    switch (name.toUpperCase()) {
      case 'HELLO':
        if (rejectsPassword) return `-WRONGPASS invalid pair for hunter2secret${END}`;
        return `%1${END}$5${END}proto${END}:3${END}`;
      case 'GET': {
        if (refusing) return `-OOM out of memory${END}`;
        const found = values.get(key);
        return found === undefined
          ? `_${END}`
          : `$${String(Buffer.byteLength(found))}${END}${found}${END}`;
      }
      case 'SET':
        if (refusing) return `-OOM out of memory${END}`;
        values.set(key, value);
        return `+OK${END}`;
      case 'DEL':
        if (refusing) return `-READONLY You can't write against a read only replica.${END}`;
        return `:${values.delete(key) ? '1' : '0'}${END}`;
      default:
        return `-ERR unknown command${END}`;
    }
  };

  const server = createServer((socket) => {
    let pending: Buffer = Buffer.alloc(0);
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (chunk) => {
      const parsed = parse(Buffer.concat([pending, chunk]));
      pending = parsed.rest;
      for (const command of parsed.commands) {
        commands.push(command);
        if (!silent) socket.write(answer(command));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    url: `redis://user:hunter2secret@127.0.0.1:${String(address.port)}`,
    port: address.port,
    values,
    commands,
    connections: () => sockets.size,
    /** Accepts commands but never answers. */
    silence: () => {
      silent = true;
    },
    /** Answers every command with an error. */
    refuse: () => {
      refusing = true;
    },
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
