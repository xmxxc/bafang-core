import { createClient } from '@redis/client';

async function probe(url: string): Promise<void> {
  const client = createClient({
    url,
    socket: { connectTimeout: 1_000, reconnectStrategy: false },
    commandOptions: { timeout: 1_000, rejectInFlight: true },
  });
  client.on('error', () => {});
  // Include the protocol handshake and database selection in the deadline.
  const deadline = setTimeout(() => process.exit(1), 2_500);
  try {
    await client.connect();
    if ((await client.ping()) !== 'PONG') process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
    if (client.isOpen) client.destroy();
  }
}

const url = process.env.MARKET_REDIS_URL;
if (!url) process.exitCode = 1;
else {
  try {
    await probe(url);
  } catch {
    process.exitCode = 1;
  }
}
