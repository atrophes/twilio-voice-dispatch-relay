# RelayOps v0.9.0 — Twilio ConversationRelay Voice AI Triage & Dispatch

Clean-room, zero-dependency **Node.js 22+ ESM** voice AI incident triage agent built for **Twilio ConversationRelay** (`Track 1: The Voice AI Agent` — Twilio Voice AI Hackathon).

## Features
- **Protocol-Faithful & DoS-Hardened Twilio ConversationRelay Server (`src/ws_server.js` + `src/relay_agent.js`):**
  - Pure-stdlib RFC 6455 WebSocket upgrade/framing server (zero npm dependencies) with immediate binary rejection (`1003`), immediate single-frame & fragmented `1 MiB` `MAX_MESSAGE_BYTES` DoS guards (`1009`), RFC 6455 control-frame, reserved-opcode, invalid-wire-close-code, 1-byte close payload, continuation-frame, unmasked-client-frame, and RSV-bit validation (`1002`), bounded 123-byte close reasons, `Sec-WebSocket-Version: 13` enforcement (`426`), and bounded session store (`<= 100` active/recent sessions).
  - Handles inbound `setup` (including `customParameters.lang` seeding), bounded multi-chunk `prompt` buffering (`last: false`/`true`, `16 KiB` cap) with `msg.lang` propagation, serialized per-session turn dispatch with immediate `interrupt` preemption (aborting both in-flight TTS streaming and pending LLM `fetch` calls + preserving `utteranceUntilInterrupt` continuity context), `dtmf` (`0` = repeat/help, `1` = acknowledge/health, `2` = page backup, `9` = warm-transfer/end), `control_language`, and `error` events.
  - Streams outbound `{ type: "text", token, last }` speech chunks, `{ type: "language", ttsLanguage, transcriptionLanguage }` dynamic locale switches with full multilingual voice/DTMF/runbook parity across `en-US`, `es-ES`, `fr-FR`, and `ja-JP`, and `{ type: "end", handoffData }` call-handoff payloads.
- **OpenAI-Compatible Function Calling + Deterministic Offline Brain + Automated Runbooks:**
  - Executes multi-turn OpenAI-compatible `tools` (`lookup_telemetry`, `open_incident`, `acknowledge_incident`, `resolve_incident`, `execute_runbook`, `switch_language`, `trigger_handoff`) with full `toolTrace` auditing, clean `trigger_handoff` fallback finalization, and barge-in `AbortController` cancellation when `OPENAI_API_KEY` is configured, and falls back seamlessly to a zero-latency multilingual deterministic SRE runbook + ticket engine offline.
- **Live SSE Telemetry, Webhook Ingestion, Auto-Outbound Dispatch, Call Lifecycle Callbacks, Concurrency/Rate Limits & Security Headers (`src/server.js`):**
  - `GET /api/events` bounded Server-Sent Events stream (`maxSseClients` `503` guard + `relayops_sse_clients_active`) pushing real-time call/incident/tool updates to the browser Studio, `POST /api/incidents` (Datadog/Alertmanager webhook ingestion with pre-create E.164 `dispatchTo` validation & auto-outbound call trigger), `GET /api/services`, `GET /api/incidents?status=...&severity=...` filtering, `GET /api/incidents/:id` full timeline + call events + closed-call transcript detail, `POST /api/incidents/:id/{runbook,acknowledge,resolve}` (strictly scoped to matching `INC-xxx` IDs with cross-call DTMF isolation), `POST /api/calls/outbound` (live Twilio Calls API w/ `StatusCallback`, `5s` timeout & `502` error isolation, or structured `dryRun` TwiML preview), `POST /twiml/status` (HMAC-verified call lifecycle callback **plus** `<Connect action>` `HandoffData` TwiML warm-transfer `<Dial>`/`<Hangup />` response & timeline recording), `GET /api/export/postmortem` sanitized Markdown export, Prometheus `GET /metrics`, `HEAD` probes on read endpoints, anti-spoof `trustProxy`-gated `X-Forwarded-Host` & `429 Retry-After` rate-limiter guards, malformed-`Host` / non-object JSON `400` (`Connection: close`) guards, `maxConcurrentWs` `503` guard, `X-Content-Type-Options: nosniff` / `X-Frame-Options: DENY` headers, and strict `413` `Content-Length` + streaming payload bounds (`Connection: close`).
- **Cryptographic `X-Twilio-Signature` Verification (`src/twilio_security.js`):**
  - Generates XML-escaped `<Response><Connect action=".../twiml/status"><ConversationRelay .../></Connect></Response>` TwiML with SRE speech `hints` and `interruptSensitivity` (`low|medium|high`) at `POST /twiml/voice`.
  - Validates Twilio's HMAC-SHA1 canonical URL + sorted, de-duplicated repeated POST parameters (plus JSON `?bodySHA256=...` verification) using `crypto.timingSafeEqual`, including standard reverse-proxy port variants, on `/twiml/voice`, `/twiml/status`, and `/ws/conversation-relay` when `TWILIO_AUTH_TOKEN` is set.
  - Removes XML 1.0-invalid control code points before escaping TwiML attributes and text, preventing malformed webhook-derived XML from reaching Twilio.
- **Interactive Browser Phone & ConversationRelay Studio (`public/`):**
  - Real browser `WebSocket` caller simulator, live `EventSource('/api/events')` auto-sync, live transcript, barge-in test button, `interruptSensitivity` selector, DTMF keypad (`0/1/2/9`), live language switcher (propagated on prompts), outbound dispatch dry-run preview, live active sessions & call status feed, webhook alert simulator, status filter tabs (`ALL/OPEN/ACKNOWLEDGED/RESOLVED`), inline expandable incident `Timeline` + linked `Call Events` + `Voice Transcript`, `Runbook`/`Ack`/`Resolve` actions, agentic tool trace, and live TwiML preview.

## Quick Start

```bash
npm test
npm run bench
npm start
# Open http://127.0.0.1:8790
```

## Verified Local Checks (December 31, 2026)

```text
node --test test/*.test.js: 32 passed, 0 failed
npm run bench: verified=true, Node v24.4.1, 12 concurrent calls, 300 turns,
  300 tickets, 1,200 text chunks, 47.74 ms elapsed, 6,284.4 turns/sec,
  0.159 ms average per turn
```

## Connecting a Real Twilio Phone Number (2 Minutes)
1. Expose local port `8790` via a TLS tunnel (`ngrok http 8790` or Cloudflare Tunnel).
2. Set environment variables before starting:
   ```bash
   export TWILIO_AUTH_TOKEN="<your-twilio-auth-token>"
   export PUBLIC_RELAY_HOST="<your-tunnel-hostname>"
   # Optional: export OPENAI_API_KEY="<your-key>"
   node src/server.js --port 8790
   ```
3. In the Twilio Console -> Phone Numbers -> Voice Configuration -> **A call comes in** -> Webhook (`HTTP POST`):
   `https://<your-tunnel-hostname>/twiml/voice`

## License
MIT (see `LICENSE`).
