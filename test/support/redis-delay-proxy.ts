import { createServer, connect, type Socket } from 'node:net';
import { once } from 'node:events';

export async function redisDelayProxy(target: string) {
  const url = new URL(target);
  const sockets = new Set<Socket>();
  let hold: (() => void) | undefined;
  const held: { client: Socket; chunk: Buffer }[] = [];
  const server = createServer((client) => {
    const upstream = connect(Number(url.port || 6379), url.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
    }
    client.pipe(upstream);
    upstream.on('data', (chunk: Buffer) => {
      if (hold) {
        held.push({ client, chunk });
        hold();
      } else client.write(chunk);
    });
    client.once('close', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Redis test proxy missing address');
  const proxyUrl = new URL(url);
  proxyUrl.hostname = '127.0.0.1';
  proxyUrl.port = String(address.port);

  function cut() {
    for (const socket of sockets) socket.destroy();
    held.length = 0;
  }

  return {
    url: proxyUrl.toString(),
    holdReplies: () => new Promise<void>((resolve) => (hold = resolve)),
    resumeReplies() {
      hold = undefined;
      for (const { client, chunk } of held.splice(0)) client.write(chunk);
    },
    cut,
    async close() {
      cut();
      const closed = once(server, 'close');
      server.close();
      await closed;
    },
  };
}
