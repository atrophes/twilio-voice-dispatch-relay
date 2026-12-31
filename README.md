# RelayOps v0.4.0 — Twilio ConversationRelay Voice AI Triage & Dispatch

Clean-room, zero-dependency **Node.js 22+ ESM** voice AI incident triage agent built for **Twilio ConversationRelay** (`Track 1: The Voice AI Agent` — Twilio Voice AI Hackathon).

## Features
- **Protocol-Faithful & DoS-Hardened Twilio ConversationRelay Server (`src/ws_server.js` + `src/relay_agent.js`):**
  - Pure-stdlib RFC 6455 WebSocket upgrade/framing server (zero npm dependencies) with immediate single-frame & fragmented `1 MiB` `MAX_MESSAGE_BYTES` DoS guards (`1009`), RFC 6455 control-frame & continuation-frame validation (`1002`), and `Sec-WebSocket-Version: 13` enforcement (`426`).
  - Handles inbound `setup` (including `customParameters.lang` seeding), bounded multi-chunk `prompt` buffering (`last: false`/`true`, `16 KiB` cap), serialized per-session turn dispatch with immediate `interrupt` preemption (aborting both in-flight TTS streaming and pending LLM `fetch` calls + preserving `utteranceUntilInterrupt` continuity context), `dtmf` (`1` = acknowledge/health, `2` = page backup, `9` = warm-transfer/end), `control_language`, and `error` events.
  - Streams outbound `{ type: "text", token, last }` speech chunks, `{ type: "language", ttsLanguage, transcriptionLanguage }` dynamic locale switches (`en-US`, `es-ES`, `fr-FR`, `ja-JP`), and `{ type: "end", handoffData }` call-handoff payloads.
- **OpenAI-Compatible Function Calling + Deterministic Offline Brain:**
  - Executes multi-turn OpenAI-compatible `tools` (`lookup_telemetry`, `open_incident`, `acknowledge_incident`, `resolve_incident`, `switch_language`, `trigger_handoff`) with full `toolTrace` auditing and barge-in `AbortController` cancellation when `OPENAI_API_KEY` is configured, and falls back seamlessly to a zero-latency deterministic SRE runbook + ticket engine offline.
- **Webhook Ingestion, Concurrency/Rate Limits & Security Headers (`src/server.js`):**
  - `POST /api/incidents` (Datadog/Alertmanager webhook ingestion), `GET /api/incidents?status=...&severity=...` filtering, `POST /api/incidents/:id/acknowledge` & `resolve`, `POST /api/calls/outbound` (live Twilio Calls API w/ `5s` timeout or structured `dryRun` TwiML preview), `GET /api/export/postmortem` Markdown export, Prometheus `GET /metrics` (incl. `relayops_ws_active`, `relayops_ws_rejected_total`, `relayops_rate_limited_total`), sliding-window `429 Retry-After` rate limiting, `maxConcurrentWs` `503` guard, `X-Content-Type-Options: nosniff` / `X-Frame-Options: DENY` headers, and strict `413` payload bounds.
- **Cryptographic `X-Twilio-Signature` Verification (`src/twilio_security.js`):**
  - Generates XML-escaped `<Response><Connect><ConversationRelay .../></Connect></Response>` TwiML at `POST /twiml/voice`.
  - Validates Twilio's HMAC-SHA1 canonical URL + sorted POST parameters (plus JSON `?bodySHA256=...` verification) using `crypto.timingSafeEqual` on both `/twiml/voice` and `/ws/conversation-relay` when `TWILIO_AUTH_TOKEN` is set.
- **Interactive Browser Phone & ConversationRelay Studio (`public/`):**
  - Real browser `WebSocket` caller simulator, live transcript, barge-in test button, DTMF keypad, live language switcher, webhook alert simulator, status filter tabs (`ALL/OPEN/ACKNOWLEDGED/RESOLVED`), `Ack`/`Resolve` actions, agentic tool trace, and live TwiML preview.

## Quick Start

```bash
npm test
npm run bench
npm start
# Open http://127.0.0.1:8790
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
