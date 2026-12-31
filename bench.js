import { createRelayServer } from './src/server.js';

const CONCURRENT_CALLS = 12;
const TURNS_PER_CALL = 25;

const { server, store } = createRelayServer({ chunkDelayMs: 0 });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const wsUrl = `ws://127.0.0.1:${port}/ws/conversation-relay`;

async function runCaller(idx) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let turnsDone = 0;
    const sendNext = () => {
      if (turnsDone >= TURNS_PER_CALL) {
        ws.close();
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'prompt',
          voicePrompt: `Payments API spike on shard ${idx}-${turnsDone}`,
          last: true,
        })
      );
    };
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'setup', sessionId: `VX-B-${idx}`, callSid: `CA-B-${idx}` }));
      sendNext();
    });
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'text' && msg.last) {
        turnsDone++;
        sendNext();
      }
    });
    ws.addEventListener('close', resolve);
    ws.addEventListener('error', reject);
  });
}

const t0 = performance.now();
await Promise.all(Array.from({ length: CONCURRENT_CALLS }, (_, i) => runCaller(i)));
const elapsedMs = performance.now() - t0;
const totalTurns = CONCURRENT_CALLS * TURNS_PER_CALL;
if (
  store.metrics.ticketsCreated !== totalTurns ||
  store.metrics.textChunksSent !== totalTurns * 4 ||
  store.metrics.wsActive !== 0
) {
  server.close();
  throw new Error(
    `benchmark invariant failed: tickets=${store.metrics.ticketsCreated}, ` +
      `chunks=${store.metrics.textChunksSent}, wsActive=${store.metrics.wsActive}`
  );
}

console.log(
  JSON.stringify({
    verified: true,
    node_version: process.version,
    concurrent_calls: CONCURRENT_CALLS,
    total_turns: totalTurns,
    tickets_created: store.metrics.ticketsCreated,
    text_chunks_sent: store.metrics.textChunksSent,
    elapsed_ms: Number(elapsedMs.toFixed(2)),
    turns_per_sec: Number(((totalTurns / elapsedMs) * 1000).toFixed(1)),
    avg_ms_per_turn: Number((elapsedMs / totalTurns).toFixed(3)),
  })
);
server.close();
