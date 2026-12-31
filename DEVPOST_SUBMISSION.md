# Devpost Submission Kit — Twilio Voice AI Hackathon ($30,000, Ends Jan 25, 2027)

- **Target Event:** *Twilio Voice AI Hackathon* (`https://twilio.devpost.com/`)
- **Target Track:** Track 1: The Voice AI Agent
- **Project Name:** `RelayOps v0.9.0` (`twilio-voice-dispatch-relay`)
- **Tagline:** Zero-dependency Twilio ConversationRelay voice AI incident triage agent with canonical HMAC/bodySHA256 verification, XML 1.0-safe TwiML escaping, OpenAI-compatible tool calling + automated SRE runbook remediation, instant LLM barge-in cancellation, DoS-hardened 1 MiB RFC 6455 WebSocket server, webhook auto-dispatch, and Markdown post-mortem export.

## Copy-Paste Project Story

### Inspiration
When production alerts wake an on-call engineer at 3 AM, typing Slack commands on a phone screen is slow and error-prone. Existing voice bots often break when callers interrupt mid-sentence or fail to verify `X-Twilio-Signature` on WebSocket upgrades. We built **RelayOps** to give SRE and platform teams a sub-millisecond **Twilio ConversationRelay** voice dispatch hotline with deterministic barge-in cancellation, DTMF fallbacks, and structured incident handoff.

### What It Does
1. **TwiML & `X-Twilio-Signature` Webhooks (`POST /twiml/voice`, `POST /twiml/status`):** Issues valid `<Connect action=".../twiml/status"><ConversationRelay hints="..." interruptSensitivity="..."/></Connect>` TwiML, responds to `<Connect action>` `HandoffData` callbacks with valid `<Say>` + `<Dial>`/`<Hangup />` TwiML (zero Twilio 12100 parse errors), and enforces constant-time HMAC-SHA1 (plus JSON `?bodySHA256=...`) verification across HTTP voice/status webhooks and WebSocket handshakes with strict `413` `Content-Length` + streaming payload limits.
2. **Real-Time ConversationRelay Turn-Taking, Tool Calling & Barge-In Continuity (`src/relay_agent.js`):** Buffers multi-chunk prompts (`last: false`/`true`) with `msg.lang` propagation, executes multi-turn OpenAI-compatible `tools` (`open_incident`, `acknowledge_incident`, `resolve_incident`, `lookup_telemetry`, `switch_language`, `trigger_handoff`) or multilingual offline SRE triage (`en-US`, `es-ES`, `fr-FR`, `ja-JP`), aborts in-flight generation immediately on `interrupt` while preserving `utteranceUntilInterrupt` context, supports `DTMF 0` repeat/help, and emits live `{ type: "language" }` control frames.
3. **Full Voice/Webhook/DTMF Incident Lifecycle & Observability:** Supports webhook alert ingestion (`POST /api/incidents`), status/severity filtering (`GET /api/incidents`), outbound call dispatch (`POST /api/calls/outbound` with `StatusCallback` & dry-run preview), voice/UI acknowledge & resolve with custom notes, auditable `toolTrace` + `callEvents` logging, Prometheus `GET /metrics`, and sanitized `GET /api/export/postmortem` Markdown briefs.
4. **Built-In Browser Phone Studio (`http://127.0.0.1:8790`):** Subscribes to live `GET /api/events` SSE telemetry and lets anyone test WebSocket `setup`, `prompt`, `interrupt`, `dtmf` (`0/1/2/9`), `interruptSensitivity`, outbound dispatch dry-run, webhook alert simulation, active sessions, status filters, expandable timelines with linked call events/transcripts, language switching, and ticket lifecycle locally alongside a real Twilio phone number.

### How We Built It
Zero-dependency **Node.js 22+ ESM** featuring a pure-stdlib RFC 6455 WebSocket server (`node:crypto`, immediate binary `1003` rejection, immediate single-frame & fragmented `1 MiB` DoS guard, RFC 6455 control/reserved-opcode/invalid-close-code/unmasked/RSV frame validation), Twilio HMAC-SHA1/`bodySHA256` verifier with sorted, de-duplicated repeated form-field canonicalization, reverse-proxy port candidates, XML 1.0-safe TwiML escaping, and `<Connect action>` `HandoffData` TwiML handoff handler, serialized OpenAI-compatible tool-calling (`execute_runbook` w/ active `CallSid` incident resolution, `open_incident`, clean `trigger_handoff` fallback) & interruptible session manager (`AbortController` preemption on barge-in + deferred `ended` until handoff speech completes + cross-call DTMF isolation + full `en-US`/`es-ES`/`fr-FR`/`ja-JP` offline parity), live `GET /api/events` SSE telemetry (`maxSseClients` `503` guard), `HEAD` probes, `X-Content-Type-Options: nosniff` + `trustProxy`-gated `X-Forwarded-Host` & `429` rate-limit anti-spoofing + `maxConcurrentWs` `503` guard, webhook `dispatchTo` auto-outbound dispatch, Prometheus metrics, and interactive browser console with expandable incident timelines and retained closed-call transcripts. Verified locally on December 31, 2026 with `node --test` (`32/32` passing) and a benchmark harness with lifecycle invariants (`verified=true`, Node `v24.4.1`, 12 concurrent calls, 300 turns, 300 tickets, 1,200 text chunks, 47.74 ms elapsed, 6,284.4 turns/sec, 0.159 ms average per turn).

## Setup & <3-Minute Demo Checklist for Final Submission
1. Publish this directory as a public MIT-licensed GitHub repo.
2. Start `TWILIO_AUTH_TOKEN=... PUBLIC_RELAY_HOST=... node src/server.js --port 8790` behind `ngrok` / Cloudflare Tunnel and wire a Twilio Voice phone number webhook to `https://<host>/twiml/voice` so judges can call the live number.
3. Record a `<3 min` demo showing:
   - Calling the Twilio number (or triggering the live WebSocket simulator) to report a `Payments API` outage (`INC-101` created).
   - Interrupting mid-sentence (barge-in `interrupt` halting token stream) and pressing `DTMF 1` to acknowledge, then `DTMF 9` to trigger `handoffData` escalation.
   - Running `npm test` and `npm run bench` in the terminal.
