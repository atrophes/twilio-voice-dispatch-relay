import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildConnectHandoffTwiml,
  buildConversationRelayTwiml,
  resolveExternalRequestUrl,
  resolveInterruptSensitivity,
  resolveLanguageProfile,
  SRE_RECOGNITION_HINTS,
  verifyTwilioSignature,
} from './twilio_security.js';
import { acceptWebSocketUpgrade } from './ws_server.js';
import {
  ConversationRelaySession,
  DispatchRelayStore,
  detectServiceFromText,
  detectSeverityFromText,
} from './relay_agent.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const MAX_BODY_BYTES = 256 * 1024;
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

class SlidingWindowRateLimiter {
  constructor({ windowMs = 10_000, maxRequests = 120 } = {}) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.buckets = new Map();
  }

  check(key, now = Date.now()) {
    if (this.maxRequests <= 0) return { allowed: true, retryAfterSec: 0 };
    if (this.buckets.size > 1000) {
      for (const [k, ts] of this.buckets.entries()) {
        if (!ts.length || ts[ts.length - 1] <= now - this.windowMs) {
          this.buckets.delete(k);
        }
      }
    }
    const cutoff = now - this.windowMs;
    const recent = (this.buckets.get(key) || []).filter((t) => t > cutoff);
    if (recent.length >= this.maxRequests) {
      const oldest = recent[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.buckets.set(key, recent);
      return { allowed: false, retryAfterSec };
    }
    recent.push(now);
    this.buckets.set(key, recent);
    return { allowed: true, retryAfterSec: 0 };
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'PayloadTooLargeError';
  }
}

function readRequestBody(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > limitBytes) {
      req.resume();
      reject(new PayloadTooLargeError());
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    let ended = false;
    const onAbort = () => {
      if (!settled && !ended) {
        settled = true;
        reject(new Error('Request aborted before body completed'));
      }
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        settled = true;
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      ended = true;
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('aborted', onAbort);
    req.on('close', onAbort);
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function parseFormParamsForSignature(rawBody) {
  const params = {};
  for (const [key, value] of new URLSearchParams(rawBody)) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) {
      params[key] = value;
    } else if (Array.isArray(params[key])) {
      params[key].push(value);
    } else {
      params[key] = [params[key], value];
    }
  }
  return params;
}

async function readOptionalJsonBody(req, res) {
  let rawBody = '';
  try {
    rawBody = await readRequestBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: 'payload_too_large' }, { Connection: 'close' });
      return null;
    }
    sendJson(res, 400, { error: 'request_aborted' }, { Connection: 'close' });
    return null;
  }
  if (!rawBody.trim()) return {};
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { error: 'json_object_required' }, { Connection: 'close' });
      return null;
    }
    return parsed;
  } catch {
    sendJson(res, 400, { error: 'invalid_json' }, { Connection: 'close' });
    return null;
  }
}

function cleanNote(value, fallback) {
  const cleaned = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 280) : fallback;
}

function sanitizeHostHeader(raw) {
  const host = String(raw || '').split(',')[0].trim();
  return /^[a-zA-Z0-9._:-]+$/.test(host) ? host : '';
}

function parseSafeUrl(req) {
  try {
    const rawHost = String(req.headers.host || '127.0.0.1');
    if (!/^[a-zA-Z0-9._:-]+$/.test(rawHost)) return null;
    return new URL(req.url || '/', `http://${rawHost}`);
  } catch {
    return null;
  }
}

function sendJson(res, status, data, extraHeaders = {}, headOnly = false) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

export function createRelayServer(options = {}) {
  const store = options.store || new DispatchRelayStore();
  const authToken = options.twilioAuthToken ?? process.env.TWILIO_AUTH_TOKEN ?? '';
  const publicHost = options.publicHost ?? process.env.PUBLIC_RELAY_HOST ?? '';
  const chunkDelayMs = options.chunkDelayMs ?? 12;
  const openAiKey = options.openAiKey ?? process.env.OPENAI_API_KEY ?? '';
  const openAiBaseUrl = options.openAiBaseUrl ?? process.env.OPENAI_BASE_URL ?? '';
  const openAiModel = options.openAiModel ?? process.env.OPENAI_MODEL ?? '';
  const fetchImpl = options.fetchImpl ?? fetch;
  const twilioAccountSid = options.twilioAccountSid ?? process.env.TWILIO_ACCOUNT_SID ?? '';
  const twilioFromNumber = options.twilioFromNumber ?? process.env.TWILIO_FROM_NUMBER ?? '';
  const escalationNumber = options.escalationNumber ?? process.env.ESCALATION_NUMBER ?? '';
  const trustProxy = Boolean(options.trustProxy);
  const maxConcurrentWs = options.maxConcurrentWs ?? 64;
  const maxSseClients = options.maxSseClients ?? 32;
  const sseClients = new Set();
  const rateLimiter = new SlidingWindowRateLimiter({
    windowMs: options.rateLimitWindowMs ?? 10_000,
    maxRequests: options.rateLimitMaxRequests ?? 120,
  });

  async function dispatchOutboundCall({ req, toNumber, lang = 'en-US', interruptSensitivity = 'medium' }) {
    const langProfile = resolveLanguageProfile(lang);
    const sensitivity = resolveInterruptSensitivity(interruptSensitivity);
    const forwardedHost = trustProxy ? sanitizeHostHeader(req.headers['x-forwarded-host']) : '';
    const host = sanitizeHostHeader(publicHost) || forwardedHost || sanitizeHostHeader(req.headers.host) || '127.0.0.1:8790';
    const twimlUrl = `https://${host}/twiml/voice?lang=${encodeURIComponent(langProfile.language)}&sensitivity=${encodeURIComponent(sensitivity)}`;
    const statusCallbackUrl = `https://${host}/twiml/status`;
    if (!twilioAccountSid || !authToken || !twilioFromNumber) {
      store.recordToolCall({
        sessionId: 'outbound-dispatch',
        callSid: 'DRY-RUN',
        tool: 'dispatch_outbound_call',
        args: { to: toNumber, lang: langProfile.language, sensitivity, dryRun: true },
        result: { twimlUrl, statusCallbackUrl },
      });
      return {
        status: 200,
        payload: {
          ok: true,
          dryRun: true,
          to: toNumber,
          twimlUrl,
          statusCallbackUrl,
          note: 'Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER to place live calls.',
        },
      };
    }
    const form = new URLSearchParams({
      To: toNumber,
      From: twilioFromNumber,
      Url: twimlUrl,
      StatusCallback: statusCallbackUrl,
      StatusCallbackMethod: 'POST',
    });
    const auth = Buffer.from(`${twilioAccountSid}:${authToken}`, 'utf8').toString('base64');
    try {
      const twilioRes = await fetchImpl(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioAccountSid)}/Calls.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: AbortSignal.timeout(5000),
        }
      );
      const twilioData = await twilioRes.json().catch(() => ({}));
      return {
        status: twilioRes.ok ? 201 : 502,
        payload: {
          ok: twilioRes.ok,
          dryRun: false,
          callSid: twilioData.sid || null,
          status: twilioData.status || twilioRes.status,
        },
      };
    } catch {
      return {
        status: 502,
        payload: {
          ok: false,
          dryRun: false,
          error: 'twilio_api_unreachable',
        },
      };
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = parseSafeUrl(req);
    if (!reqUrl) {
      sendJson(res, 400, { error: 'invalid_request_url' }, { Connection: 'close' });
      return;
    }
    const pathname = reqUrl.pathname;
    const isHead = req.method === 'HEAD';
    const isGetOrHead = req.method === 'GET' || isHead;

    if (
      (req.method === 'POST' && pathname.startsWith('/api/')) ||
      pathname === '/twiml/voice' ||
      pathname === '/twiml/status'
    ) {
      const forwarded = trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
      const clientKey = forwarded || req.socket?.remoteAddress || 'local';
      const limitResult = rateLimiter.check(clientKey);
      if (!limitResult.allowed) {
        store.metrics.rateLimitedTotal++;
        sendJson(
          res,
          429,
          { error: 'rate_limit_exceeded', retryAfterSec: limitResult.retryAfterSec },
          { 'Retry-After': String(limitResult.retryAfterSec) }
        );
        return;
      }
    }

    if (pathname === '/favicon.ico' && isGetOrHead) {
      res.writeHead(204, SECURITY_HEADERS);
      res.end();
      return;
    }

    if (pathname === '/healthz' && isGetOrHead) {
      sendJson(res, 200, {
        ok: true,
        service: 'twilio-voice-dispatch-relay',
        version: '0.9.0',
        signatureRequired: Boolean(authToken),
        llmEnabled: Boolean(openAiKey),
        wsActive: store.metrics.wsActive,
        maxConcurrentWs,
        sseClientsActive: store.metrics.sseClientsActive,
        callStatusEvents: store.metrics.callStatusEventsTotal,
      }, {}, isHead);
      return;
    }

    if (pathname === '/metrics' && isGetOrHead) {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(isHead ? undefined : store.renderPrometheusMetrics());
      return;
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      if (sseClients.size >= maxSseClients) {
        sendJson(res, 503, { error: 'sse_capacity_reached' }, { 'Retry-After': '5' });
        return;
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, version: '0.9.0' })}\n\n`);
      let closed = false;
      const client = { res, close: null };
      const unsub = store.subscribe((ev) => {
        if (closed || res.writableEnded || res.destroyed) return;
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev)}\n\n`);
      });
      const heartbeat = setInterval(() => {
        if (!closed && !res.writableEnded && !res.destroyed) {
          res.write(': keepalive\n\n');
        }
      }, 15_000);
      heartbeat.unref?.();
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsub();
        sseClients.delete(client);
        store.metrics.sseClientsActive = sseClients.size;
      };
      client.close = () => {
        cleanup();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      };
      sseClients.add(client);
      store.metrics.sseClientsActive = sseClients.size;
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    if (pathname === '/api/state' && isGetOrHead) {
      sendJson(res, 200, store.snapshot(), {}, isHead);
      return;
    }

    if (pathname === '/api/services' && isGetOrHead) {
      sendJson(res, 200, { ok: true, services: Object.values(store.services) }, {}, isHead);
      return;
    }

    if (pathname === '/api/incidents' && req.method === 'GET') {
      const status = reqUrl.searchParams.get('status') || 'ALL';
      const severity = reqUrl.searchParams.get('severity') || 'ALL';
      const items = store.filterIncidents({ status, severity });
      sendJson(res, 200, { ok: true, count: items.length, incidents: items });
      return;
    }

    if (pathname === '/api/incidents' && req.method === 'POST') {
      const body = await readOptionalJsonBody(req, res);
      if (body === null) return;
      const summary = String(body.summary || body.message || '').trim();
      if (!summary) {
        sendJson(res, 400, { error: 'summary_required' });
        return;
      }
      const dispatchTo = String(body.dispatchTo || '').trim();
      if (dispatchTo && !/^\+[1-9]\d{6,14}$/.test(dispatchTo)) {
        sendJson(res, 400, { error: 'valid_e164_dispatchTo_required' });
        return;
      }
      const serviceKey = body.serviceKey || detectServiceFromText(summary) || 'general';
      const severity = ['SEV-1', 'SEV-2', 'SEV-3'].includes(String(body.severity || '').toUpperCase())
        ? String(body.severity).toUpperCase()
        : detectSeverityFromText(summary);
      const ticket = store.createTicket({
        serviceKey,
        severity,
        summary,
        callSid: String(body.callSid || 'WEBHOOK-ALERT'),
        source: 'webhook',
      });
      store.recordToolCall({
        sessionId: 'webhook-ingest',
        callSid: ticket.callSid,
        tool: 'ingest_alert_webhook',
        args: { serviceKey: ticket.serviceKey, severity },
        result: { id: ticket.id, status: ticket.status },
      });
      let outboundDispatch = null;
      if (dispatchTo) {
        const dispatched = await dispatchOutboundCall({
          req,
          toNumber: dispatchTo,
          lang: body.lang || 'en-US',
          interruptSensitivity: body.interruptSensitivity || 'medium',
        });
        outboundDispatch = dispatched.payload;
        ticket.timeline.push({
          at: new Date().toISOString(),
          event: 'OUTBOUND_DISPATCH',
          detail: `${dispatchTo} (dryRun=${Boolean(outboundDispatch.dryRun)})`,
        });
      }
      sendJson(res, 201, { ok: true, incident: ticket, outboundDispatch });
      return;
    }

    if (pathname === '/api/calls/outbound' && req.method === 'POST') {
      const body = await readOptionalJsonBody(req, res);
      if (body === null) return;
      const toNumber = String(body.to || '').trim();
      if (!/^\+[1-9]\d{6,14}$/.test(toNumber)) {
        sendJson(res, 400, { error: 'valid_e164_to_required' });
        return;
      }
      const { status, payload } = await dispatchOutboundCall({
        req,
        toNumber,
        lang: body.lang || 'en-US',
        interruptSensitivity: body.interruptSensitivity || 'medium',
      });
      sendJson(res, status, payload);
      return;
    }

    if (pathname === '/api/export/postmortem' && req.method === 'GET') {
      const md = store.exportPostmortemMarkdown();
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="relayops-postmortem.md"',
        'Cache-Control': 'no-store',
      });
      res.end(md);
      return;
    }

    const detailMatch = pathname.match(/^\/api\/incidents\/(INC-\d+)$/i);
    if (detailMatch && req.method === 'GET') {
      const detail = store.getIncidentDetail(detailMatch[1]);
      if (!detail) {
        sendJson(res, 404, { error: 'incident_not_found' });
        return;
      }
      sendJson(res, 200, { ok: true, ...detail });
      return;
    }

    const runbookMatch = pathname.match(/^\/api\/incidents\/(INC-\d+)\/runbook$/i);
    if (runbookMatch && req.method === 'POST') {
      const existing = store.findIncident(runbookMatch[1]);
      if (!existing) {
        sendJson(res, 404, { error: 'incident_not_found' });
        return;
      }
      const result = store.executeRunbook(existing.id, 'studio-http');
      store.recordToolCall({
        sessionId: 'studio-http',
        callSid: existing.callSid,
        tool: 'execute_runbook',
        args: { id: existing.id },
        result,
      });
      sendJson(res, 200, { ok: true, remediation: result, incident: existing });
      return;
    }

    const ackMatch = pathname.match(/^\/api\/incidents\/(INC-\d+)\/acknowledge$/i);
    if (ackMatch && req.method === 'POST') {
      const body = await readOptionalJsonBody(req, res);
      if (body === null) return;
      const note = cleanNote(body.note, 'Acknowledged from RelayOps Studio');
      const updated = store.acknowledgeIncident(ackMatch[1], note);
      if (!updated) {
        sendJson(res, 404, { error: 'incident_not_found' });
        return;
      }
      store.recordToolCall({
        sessionId: 'studio-http',
        callSid: updated.callSid,
        tool: 'acknowledge_incident',
        args: { id: updated.id, note },
        result: { status: updated.status },
      });
      sendJson(res, 200, { ok: true, incident: updated });
      return;
    }

    const resolveMatch = pathname.match(/^\/api\/incidents\/(INC-\d+)\/resolve$/i);
    if (resolveMatch && req.method === 'POST') {
      const body = await readOptionalJsonBody(req, res);
      if (body === null) return;
      const note = cleanNote(body.note, 'Resolved from RelayOps Studio');
      const updated = store.resolveIncident(resolveMatch[1], note);
      if (!updated) {
        sendJson(res, 404, { error: 'incident_not_found' });
        return;
      }
      store.recordToolCall({
        sessionId: 'studio-http',
        callSid: updated.callSid,
        tool: 'resolve_incident',
        args: { id: updated.id, note },
        result: { status: updated.status },
      });
      sendJson(res, 200, { ok: true, incident: updated });
      return;
    }

    if (pathname === '/twiml/status' && req.method === 'POST') {
      let rawBody = '';
      try {
        rawBody = await readRequestBody(req);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: 'payload_too_large' }, { Connection: 'close' });
          return;
        }
        sendJson(res, 400, { error: 'request_aborted' }, { Connection: 'close' });
        return;
      }
      let postParams = {};
      let signatureParams = postParams;
      const contentType = req.headers['content-type'] || '';
      if (contentType.includes('application/x-www-form-urlencoded')) {
        postParams = Object.fromEntries(new URLSearchParams(rawBody).entries());
        signatureParams = parseFormParamsForSignature(rawBody);
      } else if (rawBody.trim()) {
        try {
          const parsed = JSON.parse(rawBody);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendJson(res, 400, { error: 'json_object_required' }, { Connection: 'close' });
            return;
          }
          postParams = parsed;
          signatureParams = postParams;
        } catch {
          sendJson(res, 400, { error: 'invalid_json' }, { Connection: 'close' });
          return;
        }
      }
      if (authToken) {
        const sig = req.headers['x-twilio-signature'];
        const extUrl = resolveExternalRequestUrl(req, { trustProxy });
        if (!verifyTwilioSignature({ authToken, signatureHeader: sig, fullUrl: extUrl, postParams: signatureParams, rawBody })) {
          sendJson(res, 403, { error: 'invalid_twilio_signature' });
          return;
        }
      }
      const rawHandoff = postParams.HandoffData ?? postParams.handoffData ?? '';
      const sessionStatus = postParams.SessionStatus ?? postParams.sessionStatus ?? '';
      const isConnectAction = rawHandoff !== '' || sessionStatus !== '';
      let parsedHandoff = null;
      if (typeof rawHandoff === 'string' && rawHandoff.trim()) {
        try {
          const obj = JSON.parse(rawHandoff);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedHandoff = obj;
        } catch {
          parsedHandoff = null;
        }
      } else if (rawHandoff && typeof rawHandoff === 'object' && !Array.isArray(rawHandoff)) {
        parsedHandoff = rawHandoff;
      }
      const handoffReason = parsedHandoff?.reason ? String(parsedHandoff.reason) : '';
      const callSidVal = postParams.CallSid || postParams.callSid || 'CA-STATUS';
      const callStatusVal = postParams.CallStatus || postParams.callStatus || sessionStatus || 'completed';
      const event = store.recordCallStatus({
        callSid: callSidVal,
        callStatus: callStatusVal,
        direction: postParams.Direction || postParams.direction || 'inbound',
        durationSec: postParams.CallDuration ?? postParams.SessionDuration ?? postParams.durationSec ?? null,
        from: postParams.From || postParams.from || '',
        to: postParams.To || postParams.to || '',
        handoffReason,
      });
      if (isConnectAction) {
        const ticketIds = [];
        if (parsedHandoff?.ticketId) ticketIds.push(parsedHandoff.ticketId);
        if (Array.isArray(parsedHandoff?.openTickets)) ticketIds.push(...parsedHandoff.openTickets);
        store.recordHandoffTimeline({
          callSid: event.callSid,
          ticketIds,
          summary: `Connect action (${event.callStatus})${handoffReason ? ` reason=${handoffReason}` : ''}`,
        });
      }
      store.recordToolCall({
        sessionId: 'twilio-status-webhook',
        callSid: event.callSid,
        tool: isConnectAction ? 'connect_handoff_callback' : 'call_status_callback',
        args: { callStatus: event.callStatus, durationSec: event.durationSec, handoffReason: handoffReason || undefined },
        result: { id: event.id },
      });
      if (isConnectAction) {
        const xml = buildConnectHandoffTwiml({
          handoffData: rawHandoff,
          sessionStatus: String(sessionStatus || callStatusVal),
          escalationNumber,
        });
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/xml; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(xml);
        return;
      }
      sendJson(res, 200, { ok: true, event });
      return;
    }

    if (pathname === '/twiml/voice' && (req.method === 'POST' || isGetOrHead)) {
      let rawBody = '';
      let postParams = {};
      let signatureParams = postParams;
      if (req.method === 'POST') {
        try {
          rawBody = await readRequestBody(req);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: 'payload_too_large' }, { Connection: 'close' });
            return;
          }
          sendJson(res, 400, { error: 'request_aborted' }, { Connection: 'close' });
          return;
        }
        const contentType = req.headers['content-type'] || '';
        if (contentType.includes('application/x-www-form-urlencoded')) {
          postParams = Object.fromEntries(new URLSearchParams(rawBody).entries());
          signatureParams = parseFormParamsForSignature(rawBody);
        } else if (contentType.includes('application/json') && rawBody.trim()) {
          try {
            const parsed = JSON.parse(rawBody);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(res, 400, { error: 'json_object_required' }, { Connection: 'close' });
              return;
            }
            postParams = parsed;
            signatureParams = postParams;
          } catch {
            sendJson(res, 400, { error: 'invalid_json' }, { Connection: 'close' });
            return;
          }
        }
      }

      if (authToken) {
        const sig = req.headers['x-twilio-signature'];
        const extUrl = resolveExternalRequestUrl(req, { trustProxy });
        if (!verifyTwilioSignature({ authToken, signatureHeader: sig, fullUrl: extUrl, postParams: signatureParams, rawBody })) {
          sendJson(res, 403, { error: 'invalid_twilio_signature' });
          return;
        }
      }

      const langProfile = resolveLanguageProfile(reqUrl.searchParams.get('lang') || 'en-US');
      const sensitivity = resolveInterruptSensitivity(reqUrl.searchParams.get('sensitivity') || 'medium');
      const forwardedHost = trustProxy ? sanitizeHostHeader(req.headers['x-forwarded-host']) : '';
      const host = sanitizeHostHeader(publicHost) || forwardedHost || sanitizeHostHeader(req.headers.host) || '127.0.0.1:8790';
      const fwdProto = trustProxy ? String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() : '';
      const proto = fwdProto === 'http' && !publicHost ? 'ws' : 'wss';
      const httpProto = proto === 'ws' ? 'http' : 'https';
      const wsUrl = `${proto}://${host}/ws/conversation-relay`;
      const xml = buildConversationRelayTwiml({
        websocketUrl: wsUrl,
        welcomeGreeting: langProfile.greeting,
        voice: langProfile.voice,
        ttsProvider: langProfile.ttsProvider,
        transcriptionProvider: langProfile.transcriptionProvider,
        language: langProfile.language,
        interruptSensitivity: sensitivity,
        hints: SRE_RECOGNITION_HINTS,
        actionUrl: `${httpProto}://${host}/twiml/status`,
        customParameters: {
          callerFrom: postParams.From || 'simulator',
          callSid: postParams.CallSid || 'CA-SIM',
        },
      });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(isHead ? undefined : xml);
      return;
    }

    if (pathname === '/api/twiml-preview' && isGetOrHead) {
      const langProfile = resolveLanguageProfile(reqUrl.searchParams.get('lang') || 'en-US');
      const sensitivity = resolveInterruptSensitivity(reqUrl.searchParams.get('sensitivity') || 'medium');
      const host = publicHost || req.headers.host || '127.0.0.1:8790';
      const xml = buildConversationRelayTwiml({
        websocketUrl: `wss://${host}/ws/conversation-relay`,
        welcomeGreeting: langProfile.greeting,
        voice: langProfile.voice,
        ttsProvider: langProfile.ttsProvider,
        transcriptionProvider: langProfile.transcriptionProvider,
        language: langProfile.language,
        interruptSensitivity: sensitivity,
        hints: SRE_RECOGNITION_HINTS,
        actionUrl: `https://${host}/twiml/status`,
        customParameters: { environment: 'production-triage', dtmfMenu: '0=help,1=ack,2=page,9=escalate' },
      });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(isHead ? undefined : xml);
      return;
    }

    if (isGetOrHead && (pathname === '/' || pathname === '/index.html' || pathname === '/app.js')) {
      const fileName = pathname === '/' ? 'index.html' : pathname.slice(1);
      const filePath = path.join(PUBLIC_DIR, fileName);
      try {
        const content = await fs.readFile(filePath);
        const contentType = fileName.endsWith('.js')
          ? 'application/javascript; charset=utf-8'
          : 'text/html; charset=utf-8';
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': contentType,
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:;",
        });
        res.end(isHead ? undefined : content);
        return;
      } catch {
        res.writeHead(404, SECURITY_HEADERS);
        res.end(isHead ? undefined : 'Not Found');
        return;
      }
    }

    res.writeHead(404, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end('Not Found');
  });

  server.on('upgrade', (req, socket) => {
    const reqUrl = parseSafeUrl(req);
    if (!reqUrl || reqUrl.pathname !== '/ws/conversation-relay') {
      socket.write(!reqUrl ? 'HTTP/1.1 400 Bad Request\r\n\r\n' : 'HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    if (authToken) {
      const sig = req.headers['x-twilio-signature'];
      const extUrl = resolveExternalRequestUrl(req, { forceProtocol: 'wss', trustProxy });
      const extHttps = resolveExternalRequestUrl(req, { forceProtocol: 'https', trustProxy });
      const valid =
        verifyTwilioSignature({ authToken, signatureHeader: sig, fullUrl: extUrl }) ||
        verifyTwilioSignature({ authToken, signatureHeader: sig, fullUrl: extHttps });
      if (!valid) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    if (store.metrics.wsActive >= maxConcurrentWs) {
      store.metrics.wsRejectedTotal++;
      socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = acceptWebSocketUpgrade(req, socket);
    if (!ws) return;

    store.metrics.wsActive++;
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      store.metrics.wsActive = Math.max(0, store.metrics.wsActive - 1);
      session.dispose();
    };

    const session = new ConversationRelaySession(ws, store, {
      chunkDelayMs,
      openAiKey,
      openAiBaseUrl,
      openAiModel,
      fetchImpl,
    });

    ws.on('message', (text) => {
      session.handleRawMessage(text).catch(() => {});
    });
    ws.on('close', cleanup);
    socket.on('close', cleanup);
  });

  const origClose = server.close.bind(server);
  server.close = (cb) => {
    for (const client of Array.from(sseClients)) {
      client.close?.();
    }
    const ret = origClose(cb);
    server.closeAllConnections?.();
    return ret;
  };

  return { server, store };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const portIdx = process.argv.indexOf('--port');
  const port = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : Number(process.env.PORT || 8790);
  const { server } = createRelayServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(JSON.stringify({ listening: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws/conversation-relay` }));
  });
}
