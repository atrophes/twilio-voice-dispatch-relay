import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { createRelayServer } from '../src/server.js';
import { encodeWsFrame, MAX_MESSAGE_BYTES } from '../src/ws_server.js';
import {
  buildConversationRelayTwiml,
  computeTwilioSignature,
  escapeXml,
  verifyTwilioSignature,
} from '../src/twilio_security.js';

async function startTestServer(options = {}) {
  const { server, store } = createRelayServer({ chunkDelayMs: 15, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    store,
    baseHttp: `http://127.0.0.1:${port}`,
    baseWs: `ws://127.0.0.1:${port}`,
  };
}

function connectWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    const messages = [];
    ws.addEventListener('message', (ev) => {
      messages.push(JSON.parse(ev.data));
    });
    ws.addEventListener('open', () => resolve({ ws, messages }));
    ws.addEventListener('error', (err) => reject(err));
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

test('1. TwiML generation escapes XML attributes and includes ConversationRelay parameters', () => {
  const xml = buildConversationRelayTwiml({
    websocketUrl: 'wss://relay.example.com/ws/conversation-relay',
    welcomeGreeting: 'Hello & welcome <caller> "today"',
    customParameters: { team: 'sre&ops' },
  });
  assert.match(xml, /<ConversationRelay /);
  assert.match(xml, /url="wss:\/\/relay\.example\.com\/ws\/conversation-relay"/);
  assert.match(xml, /Hello &amp; welcome &lt;caller&gt; &quot;today&quot;/);
  assert.match(xml, /<Parameter name="team" value="sre&amp;ops" \/>/);
});

test('2. X-Twilio-Signature enforces HMAC-SHA1 on /twiml/voice and rejects invalid signatures', async () => {
  const authToken = 'test-auth-token-12345';
  const { server, baseHttp } = await startTestServer({ twilioAuthToken: authToken });
  try {
    const params = { CallSid: 'CA123', From: '+15550101' };
    const fullUrl = `${baseHttp}/twiml/voice`;
    const body = new URLSearchParams(params).toString();

    const badRes = await fetch(fullUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': 'invalid-sig',
      },
      body,
    });
    assert.equal(badRes.status, 403);

    const goodSig = computeTwilioSignature(authToken, fullUrl, params);
    assert.equal(
      verifyTwilioSignature({ authToken, signatureHeader: goodSig, fullUrl, postParams: params }),
      true
    );

    const okRes = await fetch(fullUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': goodSig,
      },
      body,
    });
    assert.equal(okRes.status, 200);
    const xml = await okRes.text();
    assert.match(xml, /<ConversationRelay /);
    const badJsonRes = await fetch(fullUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'http',
      },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);
  } finally {
    server.close();
  }
});

test('3. ConversationRelay WebSocket setup -> prompt -> ticket creation -> DTMF ack -> DTMF 9 handoff end', async () => {
  const { server, store, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    ws.send(
      JSON.stringify({
        type: 'setup',
        sessionId: 'VX-TEST-1',
        callSid: 'CA-TEST-1',
        from: '+15550100',
        to: '+15550199',
      })
    );
    ws.send(
      JSON.stringify({
        type: 'prompt',
        voicePrompt: 'Payments API checkout timeouts are critical',
        last: true,
      })
    );

    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const replyText = messages
      .filter((m) => m.type === 'text')
      .map((m) => m.token)
      .join('');
    assert.match(replyText, /INC-101/);
    assert.match(replyText, /payments-api/);
    assert.equal(store.incidents.length, 1);
    assert.equal(store.incidents[0].severity, 'SEV-1');

    messages.length = 0;
    ws.send(JSON.stringify({ type: 'dtmf', digit: '1' }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    assert.equal(store.incidents[0].status, 'ACKNOWLEDGED');

    messages.length = 0;
    ws.send(JSON.stringify({ type: 'dtmf', digit: '9' }));
    await waitFor(() => messages.some((m) => m.type === 'end'));
    const endMsg = messages.find((m) => m.type === 'end');
    const handoff = JSON.parse(endMsg.handoffData);
    assert.equal(handoff.reason, 'dtmf_escalation');
    assert.deepEqual(handoff.openTickets, ['INC-101']);
  } finally {
    ws.close();
    server.close();
  }
});

test('4. Barge-in interrupt immediately cancels in-flight speech token stream', async () => {
  const { server, store, baseWs } = await startTestServer({ chunkDelayMs: 60 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-INT', callSid: 'CA-INT' }));
    ws.send(
      JSON.stringify({
        type: 'prompt',
        voicePrompt: 'Payments API is returning 500 errors across checkout',
        last: true,
      })
    );

    await waitFor(() => messages.length >= 1);
    ws.send(
      JSON.stringify({
        type: 'interrupt',
        utteranceUntilInterrupt: 'Logged SEV-1',
        durationUntilInterruptMs: 240,
      })
    );
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(store.metrics.interruptsTotal, 1);
    assert.equal(
      messages.some((m) => m.type === 'text' && m.last === true),
      false,
      'stream should have halted before sending final last:true chunk'
    );
  } finally {
    ws.close();
    server.close();
  }
});

test('5. WebSocket upgrade enforces X-Twilio-Signature when authToken is configured', async () => {
  const authToken = 'ws-auth-token-98765';
  const { server, baseWs } = await startTestServer({ twilioAuthToken: authToken, chunkDelayMs: 1 });
  try {
    await assert.rejects(
      () => connectWs(`${baseWs}/ws/conversation-relay`, { 'X-Twilio-Signature': 'bad-sig' }),
      /Unexpected server response|Error/i
    );

    const wsUrl = `${baseWs}/ws/conversation-relay`;
    const validSig = computeTwilioSignature(authToken, wsUrl.replace('ws://', 'wss://'));
    const { ws, messages } = await connectWs(wsUrl, { 'X-Twilio-Signature': validSig });
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-AUTH', callSid: 'CA-AUTH' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Check auth gateway health', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const reply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(reply, /auth-gateway is healthy/);
    ws.close();
  } finally {
    server.close();
  }
});

test('6. Multi-chunk prompt buffering + dynamic language switch emits ConversationRelay language frame', async () => {
  const { server, store, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-LANG', callSid: 'CA-LANG' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Please switch', last: false }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'to Spanish', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'language'));
    const langFrame = messages.find((m) => m.type === 'language');
    assert.equal(langFrame.ttsLanguage, 'es-ES');
    assert.equal(langFrame.transcriptionLanguage, 'es-ES');
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    assert.equal(store.sessions.get('VX-LANG').language, 'es-ES');
  } finally {
    ws.close();
    server.close();
  }
});

test('7. Voice & HTTP incident lifecycle: create -> resolve INC-101 -> export Markdown post-mortem', async () => {
  const { server, store, baseHttp, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-LIFE', callSid: 'CA-LIFE' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Database primary outage with 500s', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    assert.equal(store.incidents[0].id, 'INC-101');
    assert.equal(store.incidents[0].status, 'OPEN');

    messages.length = 0;
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Resolve INC-101 now', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    assert.equal(store.incidents[0].status, 'RESOLVED');
    assert.equal(store.metrics.ticketsResolved, 1);

    const mdRes = await fetch(`${baseHttp}/api/export/postmortem`);
    assert.equal(mdRes.status, 200);
    const md = await mdRes.text();
    assert.match(md, /INC-101/);
    assert.match(md, /RESOLVED/);
    assert.match(md, /resolve_incident/);
  } finally {
    ws.close();
    server.close();
  }
});

test('8. HTTP /api/incidents/:id/resolve, /twiml/voice?lang=es-ES, and Prometheus /metrics work', async () => {
  const { server, store, baseHttp } = await startTestServer({ chunkDelayMs: 1 });
  try {
    const t = store.createTicket({ serviceKey: 'inference', severity: 'SEV-2', summary: 'vLLM spike', callSid: 'CA-M1' });
    const res = await fetch(`${baseHttp}/api/incidents/${t.id}/resolve`, { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.incident.status, 'RESOLVED');

    const miss = await fetch(`${baseHttp}/api/incidents/INC-9999/resolve`, { method: 'POST' });
    assert.equal(miss.status, 404);

    const twimlRes = await fetch(`${baseHttp}/twiml/voice?lang=es-ES`, { method: 'POST' });
    assert.equal(twimlRes.status, 200);
    const xml = await twimlRes.text();
    assert.match(xml, /language="es-ES"/);

    const metricsRes = await fetch(`${baseHttp}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsTxt = await metricsRes.text();
    assert.match(metricsTxt, /relayops_tickets_resolved_total 1/);
    assert.match(metricsTxt, /relayops_tickets_open 0/);
  } finally {
    server.close();
  }
});

test('9. Body size limit returns 413 and JSON Twilio bodySHA256 signature verification works', async () => {
  const authToken = 'json-webhook-secret';
  const { server, baseHttp } = await startTestServer({ twilioAuthToken: authToken });
  try {
    const hugeBody = JSON.stringify({ pad: 'x'.repeat(300 * 1024) });
    const tooLargeRes = await fetch(`${baseHttp}/twiml/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeBody,
    });
    assert.equal(tooLargeRes.status, 413);

    const payload = JSON.stringify({ CallSid: 'CA-JSON-1', From: '+15550107777' });
    const shaHex = crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
    const urlWithSha = `${baseHttp}/twiml/voice?bodySHA256=${shaHex}`;
    const sig = computeTwilioSignature(authToken, urlWithSha, {});
    const okRes = await fetch(urlWithSha, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': sig,
      },
      body: payload,
    });
    assert.equal(okRes.status, 200);
    const xml = await okRes.text();
    assert.match(xml, /CA-JSON-1/);

    const badShaUrl = `${baseHttp}/twiml/voice?bodySHA256=${'0'.repeat(64)}`;
    const badShaSig = computeTwilioSignature(authToken, badShaUrl, {});
    const badRes = await fetch(badShaUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': badShaSig,
      },
      body: payload,
    });
    assert.equal(badRes.status, 403);

    const b64Sha = crypto.createHash('sha256').update(payload, 'utf8').digest('base64');
    const b64Url = `${baseHttp}/twiml/voice?bodySHA256=${encodeURIComponent(b64Sha)}`;
    const b64Sig = computeTwilioSignature(authToken, b64Url, {});
    const b64Res = await fetch(b64Url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': b64Sig,
      },
      body: payload,
    });
    assert.equal(b64Res.status, 403);
  } finally {
    server.close();
  }
});

test('10. Webhook alert ingestion, status/severity filtering, HTTP acknowledge, and outbound dryRun work', async () => {
  const { server, baseHttp } = await startTestServer({ chunkDelayMs: 1 });
  try {
    const createRes = await fetch(`${baseHttp}/api/incidents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceKey: 'database',
        severity: 'SEV-1',
        summary: 'Replica WAL lag exceeded 15s',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.incident.id, 'INC-101');
    assert.equal(created.incident.status, 'OPEN');

    const listOpen = await fetch(`${baseHttp}/api/incidents?status=OPEN&severity=SEV-1`);
    const listData = await listOpen.json();
    assert.equal(listData.count, 1);

    const ackRes = await fetch(`${baseHttp}/api/incidents/INC-101/acknowledge`, { method: 'POST' });
    assert.equal(ackRes.status, 200);
    const ackData = await ackRes.json();
    assert.equal(ackData.incident.status, 'ACKNOWLEDGED');

    const listAck = await fetch(`${baseHttp}/api/incidents?status=ACKNOWLEDGED`);
    assert.equal((await listAck.json()).count, 1);

    const outboundRes = await fetch(`${baseHttp}/api/calls/outbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+15550109999', lang: 'es-ES' }),
    });
    assert.equal(outboundRes.status, 200);
    const outbound = await outboundRes.json();
    assert.equal(outbound.dryRun, true);
    assert.match(outbound.twimlUrl, /lang=es-ES/);
  } finally {
    server.close();
  }
});

test('11. OpenAI-compatible multi-turn tool calling executes open_incident and switch_language', async () => {
  let turn = 0;
  const mockFetch = async () => {
    turn++;
    if (turn === 1) {
      return {
        ok: true,
        async json() {
          return {
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc-1',
                      function: {
                        name: 'open_incident',
                        arguments: JSON.stringify({
                          serviceKey: 'inference',
                          severity: 'SEV-1',
                          summary: 'vLLM OOM on node-4',
                        }),
                      },
                    },
                    {
                      id: 'tc-2',
                      function: {
                        name: 'switch_language',
                        arguments: JSON.stringify({ language: 'fr-FR' }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      };
    }
    return {
      ok: true,
      async json() {
        return {
          choices: [{ message: { content: 'Incident INC-101 opened for GPU inference cluster in French.' } }],
        };
      },
    };
  };

  const { server, store, baseWs } = await startTestServer({
    chunkDelayMs: 1,
    openAiKey: 'mock-key-for-test',
    fetchImpl: mockFetch,
  });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-LLM', callSid: 'CA-LLM' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'vLLM is crashing in French please', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    assert.equal(store.incidents.length, 1);
    assert.equal(store.incidents[0].service, 'llm-inference-cluster');
    assert.equal(messages.some((m) => m.type === 'language' && m.ttsLanguage === 'fr-FR'), true);
    const reply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(reply, /INC-101/);
  } finally {
    ws.close();
    server.close();
  }
});

test('12. Barge-in preserves utteranceUntilInterrupt context and setup seeds customParameters.lang', async () => {
  const { server, store, baseWs } = await startTestServer({ chunkDelayMs: 60 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    ws.send(
      JSON.stringify({
        type: 'setup',
        sessionId: 'VX-CTX',
        callSid: 'CA-CTX',
        customParameters: { lang: 'ja-JP' },
      })
    );
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Payments checkout failing', last: true }));
    await waitFor(() => messages.length >= 1);
    ws.send(
      JSON.stringify({
        type: 'interrupt',
        utteranceUntilInterrupt: 'Logged SEV-1 ticket',
        durationUntilInterruptMs: 180,
      })
    );
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(store.sessions.get('VX-CTX').language, 'ja-JP');
    assert.equal(store.sessions.get('VX-CTX').lastInterruptedUtterance, 'Logged SEV-1 ticket');

    messages.length = 0;
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Check database primary', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const reply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(reply, /Ryokai shimashita, kirikaemasu\./);
    assert.equal(store.sessions.get('VX-CTX').lastInterruptedUtterance, '');
    assert.equal(encodeWsFrame(0x1, Buffer.from('ok')).length, 4);
  } finally {
    ws.close();
    server.close();
  }
});

test('13. WebSocket single-frame MAX_MESSAGE_BYTES guard and RFC 6455 control frame bounds reject DoS frames immediately', async () => {
  const { server, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { port } = new URL(baseWs);
  try {
    const closeCode = await new Promise((resolve, reject) => {
      const sock = net.createConnection(Number(port), '127.0.0.1');
      let raw = Buffer.alloc(0);
      let upgraded = false;
      sock.on('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /ws/conversation-relay HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
          // Send only a masked 64-bit frame header claiming 2 MiB (> MAX_MESSAGE_BYTES) without sending body.
          const hdr = Buffer.alloc(14);
          hdr[0] = 0x81;
          hdr[1] = 0x80 | 127;
          hdr.writeBigUInt64BE(BigInt(MAX_MESSAGE_BYTES + 1024), 2);
          sock.write(hdr);
        }
        if (upgraded && raw.length >= 4 && (raw[0] & 0x0f) === 0x8) {
          resolve(raw.readUInt16BE(2));
          sock.destroy();
        }
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('timeout waiting for WS 1009 close')), 1500);
    });
    assert.equal(closeCode, 1009);

    // Control frame (Ping 0x9) with len > 125 must fail immediately with 1002.
    const ctrlCloseCode = await new Promise((resolve, reject) => {
      const sock = net.createConnection(Number(port), '127.0.0.1');
      let raw = Buffer.alloc(0);
      let upgraded = false;
      sock.on('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /ws/conversation-relay HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
          const hdr = Buffer.alloc(8);
          hdr[0] = 0x89; // FIN + Ping
          hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(200, 2);
          sock.write(hdr);
        }
        if (upgraded && raw.length >= 4 && (raw[0] & 0x0f) === 0x8) {
          resolve(raw.readUInt16BE(2));
          sock.destroy();
        }
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('timeout waiting for WS 1002 close')), 1500);
    });
    assert.equal(ctrlCloseCode, 1002);
  } finally {
    server.close();
  }
});

test('14. HTTP security headers, sliding-window 429 rate limiting, and maxConcurrentWs 503 cap hold', async () => {
  const { server, store, baseHttp, baseWs } = await startTestServer({
    chunkDelayMs: 1,
    rateLimitWindowMs: 5000,
    rateLimitMaxRequests: 2,
    maxConcurrentWs: 1,
  });
  let ws1;
  try {
    for (const path of ['/healthz', '/metrics', '/api/export/postmortem', '/']) {
      const r = await fetch(`${baseHttp}${path}`);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
    }
    const health = await (await fetch(`${baseHttp}/healthz`)).json();
    assert.equal(health.version, '0.9.0');

    // Rate limit allows 2 POST /api/incidents requests then returns 429 with Retry-After.
    const postInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serviceKey: 'auth', severity: 'SEV-3', summary: 'Check JWKS' }),
    };
    assert.equal((await fetch(`${baseHttp}/api/incidents`, postInit)).status, 201);
    assert.equal((await fetch(`${baseHttp}/api/incidents`, postInit)).status, 201);
    const limited = await fetch(`${baseHttp}/api/incidents`, postInit);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal(store.metrics.rateLimitedTotal, 1);

    // Concurrency cap allows 1 WS and rejects 2nd with 503 until 1st closes.
    ({ ws: ws1 } = await connectWs(`${baseWs}/ws/conversation-relay`));
    assert.equal(store.metrics.wsActive, 1);
    await assert.rejects(
      () => connectWs(`${baseWs}/ws/conversation-relay`),
      /503|Unexpected server response|Error/i
    );
    assert.equal(store.metrics.wsRejectedTotal, 1);

    ws1.close();
    await waitFor(() => store.metrics.wsActive === 0);
    const metricsTxt = await (await fetch(`${baseHttp}/metrics`)).text();
    assert.match(metricsTxt, /relayops_rate_limited_total 1/);
    assert.match(metricsTxt, /relayops_ws_rejected_total 1/);
    assert.match(metricsTxt, /relayops_ws_active 0/);
  } finally {
    if (ws1 && ws1.readyState === WebSocket.OPEN) ws1.close();
    server.close();
  }
});

test('15. Barge-in interrupt during in-flight OpenAI LLM inference aborts fetch signal and suppresses stale speech', async () => {
  let abortedObserved = false;
  let resolveFetchStarted;
  const fetchStarted = new Promise((r) => {
    resolveFetchStarted = r;
  });
  const slowMockFetch = (_url, init) =>
    new Promise((resolve) => {
      resolveFetchStarted();
      init.signal.addEventListener('abort', () => {
        abortedObserved = true;
        resolve({ ok: false, status: 499, async json() { return {}; } });
      });
    });

  const { server, store, baseWs } = await startTestServer({
    chunkDelayMs: 5,
    openAiKey: 'mock-key-interrupt',
    fetchImpl: slowMockFetch,
  });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-LLM-INT', callSid: 'CA-LLM-INT' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Payments outage on cluster 1', last: true }));
    await fetchStarted;
    ws.send(
      JSON.stringify({
        type: 'interrupt',
        utteranceUntilInterrupt: 'Hold on',
        durationUntilInterruptMs: 120,
      })
    );
    await waitFor(() => abortedObserved && store.metrics.interruptsTotal === 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(abortedObserved, true);
    assert.equal(messages.some((m) => m.type === 'text'), false);
  } finally {
    ws.close();
    server.close();
  }
});

test('16. Concurrent 10-call WebSocket + HTTP lifecycle burst preserves exact ticket count and cleans wsActive to 0', async () => {
  const { server, store, baseHttp, baseWs } = await startTestServer({ chunkDelayMs: 1, maxConcurrentWs: 32 });
  try {
    const callers = Array.from({ length: 10 }, async (_, idx) => {
      const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
      ws.send(JSON.stringify({ type: 'setup', sessionId: `VX-BURST-${idx}`, callSid: `CA-BURST-${idx}` }));
      ws.send(JSON.stringify({ type: 'prompt', voicePrompt: `Payments API burst timeout ${idx}`, last: true }));
      await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
      ws.close();
    });
    await Promise.all(callers);
    await waitFor(() => store.metrics.wsActive === 0);
    assert.equal(store.metrics.ticketsCreated, 10);

    const openRes = await fetch(`${baseHttp}/api/incidents?status=OPEN`);
    const openData = await openRes.json();
    assert.equal(openData.count, 10);
  } finally {
    server.close();
  }
});

test('17. RFC 6455 rejects unmasked client frames and non-zero RSV bits immediately with 1002', async () => {
  const { server, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { port } = new URL(baseWs);
  async function sendRawFrameAndAwaitClose(frameBytes) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(Number(port), '127.0.0.1');
      let raw = Buffer.alloc(0);
      let upgraded = false;
      sock.on('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /ws/conversation-relay HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
          sock.write(frameBytes);
        }
        if (upgraded && raw.length >= 4 && (raw[0] & 0x0f) === 0x8) {
          resolve(raw.readUInt16BE(2));
          sock.destroy();
        }
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('timeout waiting for WS 1002 close')), 1500);
    });
  }
  try {
    // Unmasked client text frame ("hi") must fail with 1002.
    assert.equal(await sendRawFrameAndAwaitClose(Buffer.from([0x81, 0x02, 0x68, 0x69])), 1002);
    // Masked text frame with RSV1=1 (0xC1) when no extension negotiated must fail with 1002.
    assert.equal(await sendRawFrameAndAwaitClose(Buffer.from([0xc1, 0x80, 0x00, 0x00, 0x00, 0x00])), 1002);
  } finally {
    server.close();
  }
});

test('18. /twiml/status verifies HMAC signature, records call lifecycle, and custom ack/resolve notes sanitize postmortem', async () => {
  const authToken = 'status-secret-token';
  const { server, store, baseHttp } = await startTestServer({ twilioAuthToken: authToken, chunkDelayMs: 1 });
  try {
    const statusUrl = `${baseHttp}/twiml/status`;
    const params = { CallSid: 'CA-STAT-1', CallStatus: 'completed', CallDuration: '42', Direction: 'inbound' };
    const badRes = await fetch(statusUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': 'wrong',
      },
      body: new URLSearchParams(params).toString(),
    });
    assert.equal(badRes.status, 403);

    const sig = computeTwilioSignature(authToken, statusUrl, params);
    const okRes = await fetch(statusUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': sig,
      },
      body: new URLSearchParams(params).toString(),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.event.callStatus, 'completed');
    assert.equal(okJson.event.durationSec, 42);

    const t = store.createTicket({ serviceKey: 'payments', severity: 'SEV-1', summary: 'Bad\n|table <script>', callSid: 'CA-STAT-1' });
    const ackRes = await fetch(`${baseHttp}/api/incidents/${t.id}/acknowledge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Draining stripe queue\nnow' }),
    });
    assert.equal(ackRes.status, 200);
    const resRes = await fetch(`${baseHttp}/api/incidents/${t.id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Rolled back `bad` worker' }),
    });
    assert.equal(resRes.status, 200);

    const md = await (await fetch(`${baseHttp}/api/export/postmortem`)).text();
    assert.match(md, /CA-STAT-1/);
    assert.match(md, /42s/);
    assert.doesNotMatch(md, /<script>/);
    const metricsTxt = await (await fetch(`${baseHttp}/metrics`)).text();
    assert.match(metricsTxt, /relayops_call_status_events_total 1/);
  } finally {
    server.close();
  }
});

test('19. Multilingual offline triage, prompt msg.lang tracking, DTMF 0 repeat, and TwiML hints/sensitivity work', async () => {
  const { server, store, baseHttp, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    const twiml = await (await fetch(`${baseHttp}/twiml/voice?lang=es-ES&sensitivity=high`, { method: 'POST' })).text();
    assert.match(twiml, /interruptSensitivity="high"/);
    assert.match(twiml, /hints="payments-api/);
    assert.match(twiml, /action="https?:\/\/.*\/twiml\/status"/);

    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-ES', callSid: 'CA-ES' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Payments API tiene errores 500', lang: 'es-ES', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const esReply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(esReply, /Ticket SEV-1 INC-101 registrado para payments-api/);
    assert.equal(store.sessions.get('VX-ES').language, 'es-ES');

    messages.length = 0;
    ws.send(JSON.stringify({ type: 'dtmf', digit: '0' }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const repeatReply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(repeatReply, /Ticket SEV-1 INC-101 registrado/);
  } finally {
    ws.close();
    server.close();
  }
});

test('20. RFC 6455 reserved opcodes & 1-byte close fail with 1002, malformed Host returns 400, and X-Forwarded-For does not bypass rate limit', async () => {
  const { server, baseHttp, baseWs } = await startTestServer({
    chunkDelayMs: 1,
    rateLimitWindowMs: 10_000,
    rateLimitMaxRequests: 2,
    trustProxy: false,
  });
  const { port } = new URL(baseWs);
  async function sendRawFrameAndAwaitClose(frameBytes) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(Number(port), '127.0.0.1');
      let raw = Buffer.alloc(0);
      let upgraded = false;
      sock.on('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /ws/conversation-relay HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
          sock.write(frameBytes);
        }
        if (upgraded && raw.length >= 4 && (raw[0] & 0x0f) === 0x8) {
          resolve(raw.readUInt16BE(2));
          sock.destroy();
        }
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('timeout waiting for WS 1002 close')), 1500);
    });
  }
  try {
    // Reserved opcode 0x3 must fail with 1002.
    assert.equal(await sendRawFrameAndAwaitClose(Buffer.from([0x83, 0x80, 0x00, 0x00, 0x00, 0x00])), 1002);
    // 1-byte close frame payload violates RFC 6455 §5.5.1 -> 1002.
    assert.equal(await sendRawFrameAndAwaitClose(Buffer.from([0x88, 0x81, 0x01, 0x02, 0x03, 0x04, 0x00])), 1002);

    // Malformed Host header returns 400 cleanly without throwing.
    const badHostRes = await new Promise((resolve, reject) => {
      const sock = net.createConnection(Number(port), '127.0.0.1');
      let raw = '';
      sock.on('connect', () => {
        sock.write('GET /healthz HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n');
      });
      sock.on('data', (c) => { raw += c.toString('utf8'); });
      sock.on('end', () => resolve(raw));
      sock.on('error', reject);
    });
    assert.match(badHostRes, /^HTTP\/1\.1 400 /);

    // Spoofing X-Forwarded-For must not bypass rate limiter when trustProxy=false.
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${baseHttp}/twiml/voice`, {
        method: 'POST',
        headers: { 'X-Forwarded-For': `198.51.100.${i + 1}` },
      });
      assert.equal(r.status, 200);
    }
    const blocked = await fetch(`${baseHttp}/twiml/voice`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': '198.51.100.99' },
    });
    assert.equal(blocked.status, 429);
  } finally {
    server.close();
  }
});

test('21. Incident webhook dispatchTo, GET /api/incidents/:id detail, execute_runbook remediation, and bounded sessions work', async () => {
  const { server, store, baseHttp, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    const createRes = await fetch(`${baseHttp}/api/incidents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceKey: 'payments',
        severity: 'SEV-1',
        summary: 'Stripe webhook lag',
        dispatchTo: '+15550109999',
        lang: 'fr-FR',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.incident.source, 'webhook');
    assert.equal(created.outboundDispatch.dryRun, true);
    assert.match(created.outboundDispatch.twimlUrl, /lang=fr-FR/);

    const runRes = await fetch(`${baseHttp}/api/incidents/${created.incident.id}/runbook`, { method: 'POST' });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    assert.equal(runJson.remediation.status, 'healthy');
    assert.equal(runJson.incident.status, 'ACKNOWLEDGED');

    const detailRes = await fetch(`${baseHttp}/api/incidents/${created.incident.id}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.incident.timeline.length, 3);

    // Voice runbook trigger on database service
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-RB-1', callSid: 'CA-RB-1' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Run runbook on database', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const reply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(reply, /Executed remediation for orders-postgres-primary/);

    // Verify sessions map stays bounded at <= 100
    for (let i = 0; i < 115; i++) {
      store.registerSession({ sessionId: `S-BOUND-${i}`, ended: true });
    }
    assert.ok(store.sessions.size <= 100);

    const metricsTxt = await (await fetch(`${baseHttp}/metrics`)).text();
    assert.match(metricsTxt, /relayops_runbooks_executed_total 2/);
  } finally {
    ws.close();
    server.close();
  }
});

test('22. Full multilingual parity (es-ES, fr-FR, ja-JP) across DTMF health, backup page, and goodbye handoff', async () => {
  const { server, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-FR', callSid: 'CA-FR', customParameters: { lang: 'fr-FR' } }));
    ws.send(JSON.stringify({ type: 'dtmf', digit: '1' }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const frHealth = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(frHealth, /Sante actuelle du cluster/);

    messages.length = 0;
    ws.send(JSON.stringify({ type: 'dtmf', digit: '2' }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const frBackup = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(frBackup, /Ingenieur de secours alerte/);

    messages.length = 0;
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'au revoir', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'end'));
    const frBye = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(frBye, /Fermeture de la session RelayOps/);
  } finally {
    ws.close();
    server.close();
  }
});

test('23. Missing INC-xxx never mutates open tickets, invalid dispatchTo leaves zero orphan tickets, X-Forwarded-Host cannot spoof TwiML, and outbound network errors return 502', async () => {
  const { server, store, baseHttp } = await startTestServer({
    chunkDelayMs: 1,
    trustProxy: false,
    twilioAccountSid: 'AC123',
    twilioAuthToken: 'tok123',
    twilioFromNumber: '+15550000000',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  try {
    const t1 = store.createTicket({ serviceKey: 'payments-api', severity: 'SEV-1', summary: 'Canonical check' });
    assert.equal(t1.serviceKey, 'payments');
    assert.equal(t1.service, 'payments-api');

    // Non-existent INC-9999 must not mutate open INC-101
    assert.equal(store.acknowledgeIncident('INC-9999'), null);
    assert.equal(store.resolveIncident('INC-9999'), null);
    const missAck = await fetch(`${baseHttp}/api/incidents/INC-9999/acknowledge`, { method: 'POST' });
    assert.equal(missAck.status, 404);
    assert.equal(store.incidents[0].status, 'OPEN');

    // Invalid dispatchTo must fail 400 BEFORE creating an orphan ticket
    const badDispatch = await fetch(`${baseHttp}/api/incidents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serviceKey: 'auth', summary: 'Bad phone', dispatchTo: 'not-a-phone' }),
    });
    assert.equal(badDispatch.status, 400);
    assert.equal(store.incidents.length, 1);

    // JSON array body rejected cleanly with 400
    const arrayBody = await fetch(`${baseHttp}/api/calls/outbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(['+15550109999']),
    });
    assert.equal(arrayBody.status, 400);

    // Spoofed X-Forwarded-Host ignored when trustProxy=false
    const twimlRes = await fetch(`${baseHttp}/twiml/voice`, {
      method: 'GET',
      headers: {
        'X-Forwarded-Host': 'evil.attacker.invalid',
        'X-Twilio-Signature': computeTwilioSignature('tok123', `https://${new URL(baseHttp).host}/twiml/voice`, {}),
      },
    });
    assert.equal(twimlRes.status, 200);
    const xml = await twimlRes.text();
    assert.doesNotMatch(xml, /evil\.attacker\.invalid/);

    // Network failure on live Twilio outbound returns 502 instead of crashing
    const outErr = await fetch(`${baseHttp}/api/calls/outbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+15550109999' }),
    });
    assert.equal(outErr.status, 502);
    const outJson = await outErr.json();
    assert.equal(outJson.error, 'twilio_api_unreachable');

    const svcRes = await fetch(`${baseHttp}/api/services`);
    assert.equal(svcRes.status, 200);
    const svcJson = await svcRes.json();
    assert.equal(svcJson.services.length, 4);
    const health = await (await fetch(`${baseHttp}/healthz`)).json();
    assert.equal(health.version, '0.9.0');
  } finally {
    server.close();
  }
});

test('25. Connect action /twiml/status returns valid TwiML (<Dial>/<Hangup>) with HandoffData, rejects non-object JSON, and closes binary WS frames immediately with 1003', async () => {
  const { server, store, baseHttp, baseWs } = await startTestServer({
    chunkDelayMs: 1,
    escalationNumber: '+15550108888',
  });
  const { port } = new URL(baseWs);
  try {
    // Non-object JSON arrays rejected with 400 on /twiml/voice and /twiml/status
    for (const ep of ['/twiml/voice', '/twiml/status']) {
      const r = await fetch(`${baseHttp}${ep}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '["bad"]',
      });
      assert.equal(r.status, 400);
    }

    // Immediate binary WS frame (opcode 0x2, unfragmented or fragmented start) closes with 1003 before buffering 1 MiB
    const binCloseCode = await new Promise((resolve, reject) => {
      const sock = net.createConnection(Number(port), '127.0.0.1');
      let raw = Buffer.alloc(0);
      let upgraded = false;
      sock.on('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /ws/conversation-relay HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
          // Start of fragmented binary frame claiming 512 KiB (only header sent -> must reject 1003 immediately)
          const hdr = Buffer.alloc(8);
          hdr[0] = 0x02; // FIN=0, opcode=0x2 (binary)
          hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(50000, 2);
          sock.write(hdr);
        }
        if (upgraded && raw.length >= 4 && (raw[0] & 0x0f) === 0x8) {
          resolve(raw.readUInt16BE(2));
          sock.destroy();
        }
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('timeout waiting for WS 1003 close')), 1500);
    });
    assert.equal(binCloseCode, 1003);

    // Connect action callback with SessionStatus + HandoffData returns TwiML <Dial> and updates ticket timeline
    const inc = store.createTicket({ serviceKey: 'database', severity: 'SEV-1', summary: 'Primary down', callSid: 'CA-HO-1' });
    const handoffForm = new URLSearchParams({
      CallSid: 'CA-HO-1',
      SessionStatus: 'ended',
      SessionDuration: '37',
      HandoffData: JSON.stringify({ reason: 'voice_escalation', ticketId: inc.id }),
    }).toString();
    const hoRes = await fetch(`${baseHttp}/twiml/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: handoffForm,
    });
    assert.equal(hoRes.status, 200);
    assert.match(hoRes.headers.get('content-type') || '', /application\/xml/);
    const hoXml = await hoRes.text();
    assert.match(hoXml, /<Dial>\+15550108888<\/Dial>/);
    assert.match(hoXml, /INC-101/);
    assert.equal(inc.timeline.some((e) => e.event === 'HANDOFF_ACTION'), true);

    // Caller-resolved Connect action returns <Hangup />
    const resForm = new URLSearchParams({
      CallSid: 'CA-HO-2',
      SessionStatus: 'ended',
      HandoffData: JSON.stringify({ reason: 'caller_resolved' }),
    }).toString();
    const resTwiml = await (
      await fetch(`${baseHttp}/twiml/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: resForm,
      })
    ).text();
    assert.match(resTwiml, /<Hangup \/>/);

    const md = await (await fetch(`${baseHttp}/api/export/postmortem`)).text();
    assert.match(md, /\[handoff: voice_escalation\]/);
  } finally {
    server.close();
  }
});

test('26. Voice runbook resolves active CallSid incident, cross-call isolation holds, and es-ES ticketStatus/dtmfUnknown localize cleanly', async () => {
  const { server, store, baseWs } = await startTestServer({ chunkDelayMs: 1 });
  const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
  try {
    // Open an unrelated incident on another call first to confirm cross-call isolation
    const other = store.createTicket({ serviceKey: 'auth', severity: 'SEV-2', summary: 'Other call alert', callSid: 'CA-OTHER' });
    assert.equal(store.acknowledgeIncident(''), null);
    assert.equal(store.resolveIncident(''), null);
    assert.equal(store.acknowledgeIncident('CA-MISSING'), null);
    assert.equal(other.status, 'OPEN');

    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-V8', callSid: 'CA-V8', customParameters: { lang: 'es-ES' } }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Payments API tiene errores 500', lang: 'es-ES', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    assert.equal(store.incidents[0].id, 'INC-102');

    // Voice "Run runbook" without naming service/INC-xxx must resolve CA-V8's active INC-102 & remediate payments-api
    messages.length = 0;
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Ejecutar runbook ahora', lang: 'es-ES', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const rbReply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(rbReply, /payments-api/);
    assert.equal(store.services.payments.status, 'healthy');
    assert.equal(store.incidents[0].status, 'ACKNOWLEDGED');
    assert.equal(other.status, 'OPEN');

    // Localized ticketStatus in es-ES
    messages.length = 0;
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Estado INC-102', lang: 'es-ES', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const stReply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(stReply, /El ticket INC-102 es SEV-1 para payments-api/);

    // Localized unknown DTMF digit in es-ES
    messages.length = 0;
    ws.send(JSON.stringify({ type: 'dtmf', digit: '7' }));
    await waitFor(() => messages.some((m) => m.type === 'text' && m.last === true));
    const dtmfReply = messages.filter((m) => m.type === 'text').map((m) => m.token).join('');
    assert.match(dtmfReply, /Tecla 7 recibida/);
  } finally {
    ws.close();
    server.close();
  }
});

test('24. RFC 6455 invalid wire close code returns 1002 and barge-in after trigger_handoff keeps session alive', async () => {
  let llmRound = 0;
  const { server, store, baseWs } = await startTestServer({
    chunkDelayMs: 60,
    openAiKey: 'test-key',
    fetchImpl: async () => {
      llmRound++;
      if (llmRound === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc_h1', type: 'function', function: { name: 'trigger_handoff', arguments: '{"reason":"caller_request"}' } }],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              role: 'assistant',
              content: 'Transferring you to the primary incident commander right now across multiple spoken chunks.',
            },
          }],
        }),
      };
    },
  });
  const { port } = new URL(baseWs);
  try {
    // Wire close frame with reserved code 1005 must close with 1002
    const closePayload = Buffer.from([0x88, 0x82, 0x00, 0x00, 0x00, 0x00, 0x03, 0xed]);
    const closeCode = await new Promise((resolve, reject) => {
      const sock = net.createConnection(Number(port), '127.0.0.1');
      let raw = Buffer.alloc(0);
      let upgraded = false;
      sock.on('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /ws/conversation-relay HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const idx = raw.indexOf('\r\n\r\n');
          if (idx === -1) return;
          upgraded = true;
          raw = raw.subarray(idx + 4);
          sock.write(closePayload);
        }
        if (upgraded && raw.length >= 4 && (raw[0] & 0x0f) === 0x8) {
          resolve(raw.readUInt16BE(2));
          sock.destroy();
        }
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('timeout waiting for close 1002')), 1500);
    });
    assert.equal(closeCode, 1002);

    // Barge-in during handoff speech keeps session alive without premature end frame
    const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-HO', callSid: 'CA-HO' }));
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Escalate me now', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'text'));
    ws.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'Transferring', durationUntilInterruptMs: 120 }));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(store.sessions.get('VX-HO').ended, false);
    assert.equal(messages.some((m) => m.type === 'end'), false);
    ws.close();
  } finally {
    server.close();
  }
});

test('27. Live SSE /api/events stream emits telemetry updates, enforces maxSseClients 503, and HEAD/Connection:close framing guards work', async () => {
  const { server, store, baseHttp } = await startTestServer({ maxSseClients: 1 });
  const ac = new AbortController();
  let reader = null;
  try {
    // HEAD probes on core endpoints succeed with empty body & security headers
    for (const ep of ['/', '/index.html', '/app.js', '/healthz', '/metrics', '/api/services', '/api/twiml-preview']) {
      const hr = await fetch(`${baseHttp}${ep}`, { method: 'HEAD' });
      assert.equal(hr.status, 200, `HEAD ${ep} failed`);
      assert.equal(hr.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await hr.text(), '');
    }

    // Framing 400 sets Connection: close
    const badJsonRes = await fetch(`${baseHttp}/api/incidents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '["not-an-object"]',
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal(badJsonRes.headers.get('connection'), 'close');

    // Subscribe to /api/events and verify live webhook pushes SSE event
    const sseRes = await fetch(`${baseHttp}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    assert.match(decoder.decode(firstChunk.value), /event: ready/);

    // Second SSE client exceeds maxSseClients=1 -> 503
    const capRes = await fetch(`${baseHttp}/api/events`);
    assert.equal(capRes.status, 503);

    const postRes = await fetch(`${baseHttp}/api/incidents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serviceKey: 'payments', severity: 'SEV-1', summary: 'SSE webhook test' }),
    });
    assert.equal(postRes.status, 201);

    let sseLog = '';
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !sseLog.includes('event: incident_opened')) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value) sseLog += decoder.decode(next.value);
    }
    assert.match(sseLog, /event: incident_opened/);
    assert.match(sseLog, /INC-101/);
    const prom = await (await fetch(`${baseHttp}/metrics`)).text();
    assert.match(prom, /relayops_sse_clients_active 1/);
  } finally {
    await reader?.cancel().catch(() => {});
    ac.abort();
    server.close();
    assert.equal(store.metrics.sseClientsActive >= 0, true);
  }
});

test('28. DTMF 1 isolates calls from stealing peer voice tickets, retains closed-call transcripts, and handles LLM handoff w/ null final text', async () => {
  let round = 0;
  const { server, store, baseHttp, baseWs } = await startTestServer({
    chunkDelayMs: 1,
    openAiKey: 'test-key',
    fetchImpl: async () => {
      round++;
      if (round === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc_ho', type: 'function', function: { name: 'trigger_handoff', arguments: '{"reason":"caller_resolved"}' } }],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { role: 'assistant', content: '' } }] }),
      };
    },
  });
  try {
    // Call A opens a voice ticket; Call B pressing DTMF 1 must NOT steal/ack Call A's ticket
    const callAInc = store.createTicket({ serviceKey: 'database', severity: 'SEV-1', summary: 'Call A db alert', callSid: 'CA-A', source: 'voice' });
    assert.equal(store.acknowledgeLatest('CA-B'), null);
    assert.equal(callAInc.status, 'OPEN');

    // Webhook Alertmanager alert CAN be acknowledged via DTMF 1 by an on-call responder
    const hookInc = store.createTicket({ serviceKey: 'inference', severity: 'SEV-2', summary: 'Webhook alert', callSid: 'WEBHOOK-ALERT', source: 'webhook' });
    const ackedHook = store.acknowledgeLatest('CA-B');
    assert.equal(ackedHook?.id, hookInc.id);
    assert.equal(callAInc.status, 'OPEN');

    // LLM invokes trigger_handoff then returns empty text -> finalizes cleanly without fallback ticket
    const { ws, messages } = await connectWs(`${baseWs}/ws/conversation-relay`);
    ws.send(JSON.stringify({ type: 'setup', sessionId: 'VX-HO-NULL', callSid: 'CA-HO-NULL' }));
    const hoTicket = store.createTicket({ serviceKey: 'auth', severity: 'SEV-2', summary: 'Auth check', callSid: 'CA-HO-NULL', source: 'voice' });
    ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'All set thanks', last: true }));
    await waitFor(() => messages.some((m) => m.type === 'end'));
    const endFrame = messages.find((m) => m.type === 'end');
    assert.equal(JSON.parse(endFrame.handoffData).reason, 'caller_resolved');
    assert.equal(store.incidents.length, 3);
    ws.close();
    await waitFor(() => store.metrics.wsActive === 0);

    // Closed session transcript remains accessible via GET /api/incidents/:id
    const detail = await (await fetch(`${baseHttp}/api/incidents/${hoTicket.id}`)).json();
    assert.equal(detail.ok, true);
    assert.equal(detail.transcript.some((t) => t.text.includes('All set thanks')), true);
  } finally {
    server.close();
  }
});

test('29. Twilio canonicalization sorts and de-duplicates repeated form values', () => {
  const token = 'canonical-test-token';
  const url = 'https://relay.example.test/twiml/status';
  const params = { Tag: ['z', 'a', 'z'], CallSid: 'CA-CANONICAL' };
  const expectedPayload = `${url}CallSidCA-CANONICALTagaTagz`;
  const expected = crypto.createHmac('sha1', token).update(expectedPayload, 'utf8').digest('base64');
  assert.equal(computeTwilioSignature(token, url, params), expected);
  assert.equal(verifyTwilioSignature({
    authToken: token,
    signatureHeader: expected,
    fullUrl: url,
    postParams: params,
  }), true);
});

test('30. Twilio signature verification accepts standard proxy port variants', () => {
  const token = 'proxy-port-test-token';
  const signedUrl = 'https://relay.example.test/twiml/voice';
  const requestUrl = 'https://relay.example.test:443/twiml/voice';
  const signature = computeTwilioSignature(token, signedUrl, {});
  assert.equal(verifyTwilioSignature({
    authToken: token,
    signatureHeader: signature,
    fullUrl: requestUrl,
  }), true);
});

test('31. XML escaping removes XML 1.0-invalid controls while preserving valid Unicode', () => {
  const escaped = escapeXml('ok\u0000\u0001\u000b\u000c\u000e\u001f\ufffe\uffff & < > " \' emoji 😀');
  assert.equal(escaped, 'ok &amp; &lt; &gt; &quot; &apos; emoji 😀');
  assert.doesNotMatch(escaped, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/);
});

test('32. Signed form webhooks retain duplicate fields for HMAC validation', async () => {
  const token = 'duplicate-form-test-token';
  const { server, baseHttp } = await startTestServer({ twilioAuthToken: token });
  try {
    const url = `${baseHttp}/twiml/voice`;
    const params = { CallSid: 'CA-DUPLICATE', Tag: ['z', 'a', 'z'] };
    const body = 'CallSid=CA-DUPLICATE&Tag=z&Tag=a&Tag=z';
    const signature = computeTwilioSignature(token, url, params);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': signature,
      },
      body,
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /CA-DUPLICATE/);
  } finally {
    server.close();
  }
});
