import type { FastifyInstance, FastifyRequest } from 'fastify';

type Connection = FastifyRequest['raw']['socket'];

/**
 * Lets the server stop although clients keep connections open. Closing ends those that wait for their next request,
 * but would wait for two others until the client gives them up: those that were never used, which browsers open in
 * advance, and those whose last answer was sent while the server was closing.
 */
export function endOpenConnections(app: FastifyInstance): void {
  const unused = new Set<Connection>();
  let isClosing = false;
  app.server.on('connection', (connection: Connection) => {
    if (isClosing) {
      connection.destroy();
      return;
    }
    unused.add(connection);
    connection.once('close', () => unused.delete(connection));
  });
  app.server.on('request', ({ socket }, response) => {
    unused.delete(socket);
    response.once('close', () => {
      if (isClosing) socket.end();
    });
  });
  app.addHook('preClose', (done) => {
    isClosing = true;
    for (const connection of unused) connection.destroy();
    done();
  });
}
