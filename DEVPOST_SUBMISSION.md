# Devpost Submission Kit — Twilio Voice AI Hackathon ($30,000, Ends Jan 25, 2027)

- **Target Event:** *Twilio Voice AI Hackathon* (`https://twilio.devpost.com/`)
- **Target Track:** Track 1: The Voice AI Agent
- **Project Name:** `RelayOps v0.4.0` (`twilio-voice-dispatch-relay`)
- **Tagline:** Zero-dependency Twilio ConversationRelay voice AI incident triage agent with HMAC/bodySHA256 verification, OpenAI-compatible tool calling with instant LLM barge-in cancellation, DoS-hardened 1 MiB WebSocket server, sliding-window rate limiting, and Markdown post-mortem export.

## Copy-Paste Project Story

### Inspiration
When production alerts wake an on-call engineer at 3 AM, typing Slack commands on a phone screen is slow and error-prone. Existing voice bots often break when callers interrupt mid-sentence or fail to verify `X-Twilio-Signature` on WebSocket upgrades. We built **RelayOps** to give SRE and platform teams a sub-millisecond **Twilio ConversationRelay** voice dispatch hotline with deterministic barge-in cancellation, DTMF fallbacks, and structured incident handoff.

### What It Does
1. **TwiML & `X-Twilio-Signature` Webhook (`POST /twiml/voice`):** Issues valid `<Connect><ConversationRelay>` TwiML and enforces constant-time HMAC-SHA1 (plus JSON `?bodySHA256=...`) verification across both HTTP webhooks and WebSocket handshakes with strict `413` payload limits.
2. **Real-Time ConversationRelay Turn-Taking, Tool Calling & Barge-In Continuity (`src/relay_agent.js`):** Buffers multi-chunk prompts (`last: false`/`true`), executes multi-turn OpenAI-compatible `tools` (`open_incident`, `acknowledge_incident`, `resolve_incident`, `lookup_telemetry`, `switch_language`, `trigger_handoff`) or zero-latency offline SRE triage, aborts in-flight generation immediately on `interrupt` while preserving `utteranceUntilInterrupt` context, and emits live `{ type: "language" }` control frames (`en-US`, `es-ES`, `fr-FR`, `ja-JP`).
3. **Full Voice/Webhook/DTMF Incident Lifecycle & Observability:** Supports webhook alert ingestion (`POST /api/incidents`), status/severity filtering (`GET /api/incidents`), outbound call dispatch (`POST /api/calls/outbound` with dry-run preview), voice/UI acknowledge & resolve, auditable `toolTrace` logging, Prometheus `GET /metrics`, and one-click `GET /api/export/postmortem` Markdown briefs.
4. **Built-In Browser Phone Studio (`http://127.0.0.1:8790`):** Lets anyone test live WebSocket `setup`, `prompt`, `interrupt`, `dtmf`, webhook alert simulation, status filters, language switching, and ticket lifecycle locally alongside a real Twilio phone number.

### How We Built It
Zero-dependency **Node.js 22+ ESM** featuring a pure-stdlib RFC 6455 WebSocket server (`node:crypto`, immediate single-frame & fragmented `1 MiB` DoS guard, RFC 6455 control-frame validation), Twilio HMAC-SHA1/`bodySHA256` verifier, serialized OpenAI-compatible tool-calling & interruptible streaming session manager (`AbortController` preemption on barge-in), `X-Content-Type-Options: nosniff` + sliding-window `429` rate limiter + `maxConcurrentWs` `503` guard, Prometheus metrics, and interactive browser console. Verified locally with `node --test` (`16/16` passing), a 12-concurrent-call / 300-turn WebSocket benchmark, and headless Chrome Playwright E2E checks (`0` console/page/external errors, `0` horizontal overflow on desktop & mobile).

## Setup & <3-Minute Demo Checklist for Final Submission
1. Publish this directory as a public MIT-licensed GitHub repo.
2. Start `TWILIO_AUTH_TOKEN=... PUBLIC_RELAY_HOST=... node src/server.js --port 8790` behind `ngrok` / Cloudflare Tunnel and wire a Twilio Voice phone number webhook to `https://<host>/twiml/voice` so judges can call the live number.
3. Record a `<3 min` demo showing:
   - Calling the Twilio number (or triggering the live WebSocket simulator) to report a `Payments API` outage (`INC-101` created).
   - Interrupting mid-sentence (barge-in `interrupt` halting token stream) and pressing `DTMF 1` to acknowledge, then `DTMF 9` to trigger `handoffData` escalation.
   - Running `npm test` and `npm run bench` in the terminal.
