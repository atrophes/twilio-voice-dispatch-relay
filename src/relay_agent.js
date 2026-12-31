/**
 * Twilio ConversationRelay Voice AI Triage & Dispatch Agent.
 * Implements setup, prompt, interrupt (barge-in), dtmf, and error handling,
 * plus tool calling, incident ticket creation, and optional OpenAI-compatible LLM support.
 */

const MAX_PROMPT_BUFFER_CHARS = 16 * 1024;
const MAX_TRANSCRIPT_TURNS = 200;

const SERVICE_CATALOG = {
  payments: {
    name: 'payments-api',
    status: 'degraded',
    p99Ms: 1420,
    errorRatePct: 4.8,
    oncall: 'Primary On-Call (Tier-1 Payments)',
    runbook: 'RB-104: Inspect Stripe/Adyen webhook queue saturation and restart payment-worker pool.',
  },
  auth: {
    name: 'auth-gateway',
    status: 'healthy',
    p99Ms: 42,
    errorRatePct: 0.02,
    oncall: 'Platform Identity Rotation',
    runbook: 'RB-201: Verify Redis token cache hit ratio and JWKS rotation endpoint.',
  },
  inference: {
    name: 'llm-inference-cluster',
    status: 'warning',
    p99Ms: 890,
    errorRatePct: 1.4,
    oncall: 'GPU Infra Rotation',
    runbook: 'RB-309: Drain overloaded vLLM replica and shift overflow traffic to standby pool.',
  },
  database: {
    name: 'orders-postgres-primary',
    status: 'critical',
    p99Ms: 2650,
    errorRatePct: 12.1,
    oncall: 'Database Reliability Engineering',
    runbook: 'RB-402: Check pgBouncer connection exhaustion and promote read replica if WAL lag > 10s.',
  },
};

export function detectServiceFromText(text) {
  const lower = String(text || '').toLowerCase();
  if (/payment|checkout|stripe|billing|card/.test(lower)) return 'payments';
  if (/auth|login|token|jwt|oauth|sso/.test(lower)) return 'auth';
  if (/llm|gpu|inference|model|vllm|latency/.test(lower)) return 'inference';
  if (/db|database|postgres|sql|wal|replica/.test(lower)) return 'database';
  return null;
}

export function detectSeverityFromText(text) {
  const lower = String(text || '').toLowerCase();
  if (/sev1|p0|outage|down|critical|100%|500s|database/.test(lower)) return 'SEV-1';
  if (/sev2|p1|degraded|slow|timeout|spike|elevated/.test(lower)) return 'SEV-2';
  return 'SEV-3';
}

export function detectLanguageSwitch(text) {
  const lower = String(text || '').toLowerCase();
  if (/(switch|change|speak|use).*(spanish|espanol|es-es)|\bespanol\b|\bspanish\b/.test(lower)) return 'es-ES';
  if (/(switch|change|speak|use).*(french|francais|fr-fr)|\bfrench\b|\bfrancais\b/.test(lower)) return 'fr-FR';
  if (/(switch|change|speak|use).*(japanese|nihongo|ja-jp)|\bjapanese\b/.test(lower)) return 'ja-JP';
  if (/(switch|change|speak|use|back).*(english|en-us)|\benglish\b/.test(lower)) return 'en-US';
  return null;
}

export function extractIncidentId(text) {
  const match = String(text || '').toUpperCase().match(/\bINC-\d+\b/);
  return match ? match[0] : null;
}

export function splitSpeechChunks(text, wordsPerChunk = 8) {
  const words = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [];
  const chunks = [];
  for (let i = 0; i < words.length; i += wordsPerChunk) {
    const slice = words.slice(i, i + wordsPerChunk).join(' ');
    const suffix = i + wordsPerChunk < words.length ? ' ' : '';
    chunks.push(slice + suffix);
  }
  return chunks;
}

export class DispatchRelayStore {
  constructor() {
    this.sessions = new Map();
    this.incidents = [];
    this.toolTrace = [];
    this.nextTicketNum = 101;
    this.metrics = {
      sessionsTotal: 0,
      promptsTotal: 0,
      interruptsTotal: 0,
      dtmfTotal: 0,
      ticketsCreated: 0,
      ticketsResolved: 0,
      escalationsTotal: 0,
      textChunksSent: 0,
      toolCallsTotal: 0,
      wsActive: 0,
      wsRejectedTotal: 0,
      rateLimitedTotal: 0,
    };
  }

  recordToolCall({ sessionId, callSid, tool, args = {}, result = {} }) {
    const entry = {
      id: `TOOL-${++this.metrics.toolCallsTotal}`,
      at: new Date().toISOString(),
      sessionId: sessionId || 'sim',
      callSid: callSid || 'sim-call',
      tool,
      args,
      result,
    };
    this.toolTrace.unshift(entry);
    if (this.toolTrace.length > 40) this.toolTrace.pop();
    return entry;
  }

  createTicket({ serviceKey, severity, summary, callSid }) {
    const svc = SERVICE_CATALOG[serviceKey] || {
      name: serviceKey || 'general-platform',
      status: 'investigating',
      p99Ms: 320,
      errorRatePct: 0.9,
      oncall: 'General SRE Rotation',
      runbook: 'RB-001: Capture service logs and verify recent deployment diff.',
    };
    const ticket = {
      id: `INC-${this.nextTicketNum++}`,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      service: svc.name,
      severity,
      status: 'OPEN',
      summary,
      callSid: callSid || 'sim-call',
      oncall: svc.oncall,
      runbook: svc.runbook,
    };
    this.incidents.unshift(ticket);
    if (this.incidents.length > 50) this.incidents.pop();
    this.metrics.ticketsCreated++;
    return ticket;
  }

  findIncident(ticketId) {
    if (!ticketId) return null;
    const norm = String(ticketId).trim().toUpperCase();
    return this.incidents.find((t) => t.id === norm) || null;
  }

  acknowledgeLatest(callSid) {
    const match = this.incidents.find((t) => t.callSid === callSid && t.status === 'OPEN') ||
      this.incidents.find((t) => t.status === 'OPEN') ||
      this.incidents[0];
    if (!match) return null;
    match.status = 'ACKNOWLEDGED';
    match.acknowledgedAt = new Date().toISOString();
    return match;
  }

  acknowledgeIncident(ticketIdOrCallSid, ackNote = 'Acknowledged via RelayOps dispatch') {
    let match = this.findIncident(ticketIdOrCallSid);
    if (!match) {
      match = this.incidents.find((t) => t.callSid === ticketIdOrCallSid && t.status === 'OPEN') ||
        this.incidents.find((t) => t.status === 'OPEN');
    }
    if (!match) return null;
    if (match.status === 'OPEN') {
      match.status = 'ACKNOWLEDGED';
      match.acknowledgedAt = new Date().toISOString();
      match.ackNote = ackNote;
    }
    return match;
  }

  filterIncidents({ status = '', severity = '' } = {}) {
    const st = String(status || '').trim().toUpperCase();
    const sev = String(severity || '').trim().toUpperCase();
    return this.incidents.filter((t) => {
      if (st && st !== 'ALL' && t.status !== st) return false;
      if (sev && sev !== 'ALL' && t.severity !== sev) return false;
      return true;
    });
  }

  resolveIncident(ticketIdOrCallSid, resolutionNote = 'Resolved via RelayOps dispatch') {
    let match = this.findIncident(ticketIdOrCallSid);
    if (!match) {
      match = this.incidents.find((t) => t.callSid === ticketIdOrCallSid && t.status !== 'RESOLVED') ||
        this.incidents.find((t) => t.status !== 'RESOLVED');
    }
    if (!match) return null;
    if (match.status !== 'RESOLVED') {
      match.status = 'RESOLVED';
      match.resolvedAt = new Date().toISOString();
      match.resolutionNote = resolutionNote;
      this.metrics.ticketsResolved++;
    }
    return match;
  }

  snapshot() {
    return {
      metrics: { ...this.metrics },
      services: Object.values(SERVICE_CATALOG),
      incidents: this.incidents.slice(0, 20),
      toolTrace: this.toolTrace.slice(0, 20),
      activeSessions: Array.from(this.sessions.values()).map((s) => ({
        sessionId: s.sessionId,
        callSid: s.callSid,
        from: s.from,
        to: s.to,
        language: s.language,
        ended: s.ended,
        interruptedCount: s.interruptedCount,
        lastInterruptedUtterance: s.lastInterruptedUtterance || '',
        turns: s.transcript.length,
        lastUpdatedAt: s.lastUpdatedAt,
      })),
    };
  }

  renderPrometheusMetrics() {
    const openCount = this.incidents.filter((t) => t.status !== 'RESOLVED').length;
    const lines = [
      '# HELP relayops_sessions_total Total ConversationRelay WebSocket sessions established',
      '# TYPE relayops_sessions_total counter',
      `relayops_sessions_total ${this.metrics.sessionsTotal}`,
      '# HELP relayops_prompts_total Total voice prompts processed',
      '# TYPE relayops_prompts_total counter',
      `relayops_prompts_total ${this.metrics.promptsTotal}`,
      '# HELP relayops_interrupts_total Total caller barge-in interrupts handled',
      '# TYPE relayops_interrupts_total counter',
      `relayops_interrupts_total ${this.metrics.interruptsTotal}`,
      '# HELP relayops_dtmf_total Total DTMF keypad events processed',
      '# TYPE relayops_dtmf_total counter',
      `relayops_dtmf_total ${this.metrics.dtmfTotal}`,
      '# HELP relayops_tickets_created_total Total incident tickets created',
      '# TYPE relayops_tickets_created_total counter',
      `relayops_tickets_created_total ${this.metrics.ticketsCreated}`,
      '# HELP relayops_tickets_resolved_total Total incident tickets resolved',
      '# TYPE relayops_tickets_resolved_total counter',
      `relayops_tickets_resolved_total ${this.metrics.ticketsResolved}`,
      '# HELP relayops_tickets_open Current unresolved incident tickets',
      '# TYPE relayops_tickets_open gauge',
      `relayops_tickets_open ${openCount}`,
      '# HELP relayops_escalations_total Total live call escalations',
      '# TYPE relayops_escalations_total counter',
      `relayops_escalations_total ${this.metrics.escalationsTotal}`,
      '# HELP relayops_text_chunks_sent_total Total outbound ConversationRelay TTS chunks',
      '# TYPE relayops_text_chunks_sent_total counter',
      `relayops_text_chunks_sent_total ${this.metrics.textChunksSent}`,
      '# HELP relayops_tool_calls_total Total agentic triage tool executions',
      '# TYPE relayops_tool_calls_total counter',
      `relayops_tool_calls_total ${this.metrics.toolCallsTotal}`,
      '# HELP relayops_ws_active Current active ConversationRelay WebSocket connections',
      '# TYPE relayops_ws_active gauge',
      `relayops_ws_active ${this.metrics.wsActive}`,
      '# HELP relayops_ws_rejected_total Total WebSocket upgrades rejected due to concurrency cap',
      '# TYPE relayops_ws_rejected_total counter',
      `relayops_ws_rejected_total ${this.metrics.wsRejectedTotal}`,
      '# HELP relayops_rate_limited_total Total HTTP API requests rejected with 429',
      '# TYPE relayops_rate_limited_total counter',
      `relayops_rate_limited_total ${this.metrics.rateLimitedTotal}`,
    ];
    return lines.join('\n') + '\n';
  }

  exportPostmortemMarkdown() {
    const now = new Date().toISOString();
    const lines = [
      '# RelayOps Voice Incident Post-Mortem Brief',
      '',
      `- **Generated At:** ${now}`,
      `- **Sessions:** ${this.metrics.sessionsTotal} | **Voice Prompts:** ${this.metrics.promptsTotal} | **Barge-Ins:** ${this.metrics.interruptsTotal}`,
      `- **Tickets Created:** ${this.metrics.ticketsCreated} | **Resolved:** ${this.metrics.ticketsResolved} | **Escalations:** ${this.metrics.escalationsTotal}`,
      '',
      '## Incident Ledger',
    ];
    if (this.incidents.length === 0) {
      lines.push('- No incidents recorded in this session.');
    } else {
      for (const inc of this.incidents.slice(0, 20)) {
        lines.push(
          `- **${inc.id}** [${inc.severity}] \`${inc.service}\` (${inc.status}) — ${inc.summary} _(On-call: ${inc.oncall}; Runbook: ${inc.runbook})_`
        );
      }
    }
    lines.push('', '## Recent Agentic Tool Trace');
    if (this.toolTrace.length === 0) {
      lines.push('- No tool invocations recorded yet.');
    } else {
      for (const tr of this.toolTrace.slice(0, 15)) {
        lines.push(`- \`${tr.at}\` **${tr.tool}** (${tr.callSid}) -> \`${JSON.stringify(tr.result)}\``);
      }
    }
    return lines.join('\n') + '\n';
  }
}

const RELAYOPS_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'lookup_telemetry',
      description: 'Inspect live service telemetry and runbook for payments, auth, inference, or database.',
      parameters: {
        type: 'object',
        properties: {
          serviceKey: { type: 'string', enum: ['payments', 'auth', 'inference', 'database', 'all'] },
        },
        required: ['serviceKey'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_incident',
      description: 'Create an incident ticket for a service alert.',
      parameters: {
        type: 'object',
        properties: {
          serviceKey: { type: 'string' },
          severity: { type: 'string', enum: ['SEV-1', 'SEV-2', 'SEV-3'] },
          summary: { type: 'string' },
        },
        required: ['serviceKey', 'severity', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'acknowledge_incident',
      description: 'Acknowledge an open incident ticket.',
      parameters: {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'resolve_incident',
      description: 'Resolve an incident ticket by INC-xxx ID.',
      parameters: {
        type: 'object',
        properties: {
          ticketId: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ticketId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'switch_language',
      description: 'Switch Twilio ConversationRelay TTS and STT language mid-call.',
      parameters: {
        type: 'object',
        properties: {
          language: { type: 'string', enum: ['en-US', 'es-ES', 'fr-FR', 'ja-JP'] },
        },
        required: ['language'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'trigger_handoff',
      description: 'End the voice session and warm-transfer to human incident commander with handoffData.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string' },
        },
        required: ['reason'],
      },
    },
  },
];

function executeToolCall(name, args, session) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  if (name === 'lookup_telemetry') {
    const key = safeArgs.serviceKey;
    const result = key && SERVICE_CATALOG[key] ? SERVICE_CATALOG[key] : SERVICE_CATALOG;
    session.store.recordToolCall({
      sessionId: session.sessionId,
      callSid: session.callSid,
      tool: 'lookup_telemetry',
      args: { serviceKey: key || 'all' },
      result,
    });
    return result;
  }
  if (name === 'open_incident') {
    const ticket = session.store.createTicket({
      serviceKey: safeArgs.serviceKey || 'general',
      severity: ['SEV-1', 'SEV-2', 'SEV-3'].includes(safeArgs.severity) ? safeArgs.severity : 'SEV-2',
      summary: String(safeArgs.summary || 'Voice triage alert'),
      callSid: session.callSid,
    });
    const res = { id: ticket.id, service: ticket.service, severity: ticket.severity, runbook: ticket.runbook };
    session.store.recordToolCall({
      sessionId: session.sessionId,
      callSid: session.callSid,
      tool: 'open_incident',
      args: { serviceKey: safeArgs.serviceKey, severity: ticket.severity },
      result: res,
    });
    return res;
  }
  if (name === 'acknowledge_incident') {
    const ack = session.store.acknowledgeIncident(safeArgs.ticketId || session.callSid);
    const res = ack ? { id: ack.id, status: ack.status } : { error: 'not_found' };
    session.store.recordToolCall({
      sessionId: session.sessionId,
      callSid: session.callSid,
      tool: 'acknowledge_incident',
      args: safeArgs,
      result: res,
    });
    return res;
  }
  if (name === 'resolve_incident') {
    const resolved = session.store.resolveIncident(
      safeArgs.ticketId || session.callSid,
      safeArgs.note || 'Resolved via LLM voice tool call'
    );
    const res = resolved ? { id: resolved.id, status: resolved.status } : { error: 'not_found' };
    session.store.recordToolCall({
      sessionId: session.sessionId,
      callSid: session.callSid,
      tool: 'resolve_incident',
      args: safeArgs,
      result: res,
    });
    return res;
  }
  if (name === 'switch_language') {
    const allowed = new Set(['en-US', 'es-ES', 'fr-FR', 'ja-JP']);
    const lang = allowed.has(safeArgs.language) ? safeArgs.language : 'en-US';
    session.language = lang;
    session.ws.sendJson({ type: 'language', ttsLanguage: lang, transcriptionLanguage: lang });
    const res = { ttsLanguage: lang, transcriptionLanguage: lang };
    session.store.recordToolCall({
      sessionId: session.sessionId,
      callSid: session.callSid,
      tool: 'switch_language',
      args: { language: lang },
      result: res,
    });
    return res;
  }
  if (name === 'trigger_handoff') {
    session.store.metrics.escalationsTotal++;
    session.ended = true;
    const openTickets = session.store.incidents
      .filter((i) => i.callSid === session.callSid && i.status !== 'RESOLVED')
      .map((i) => i.id);
    const res = { reason: safeArgs.reason || 'llm_handoff', openTickets };
    session.store.recordToolCall({
      sessionId: session.sessionId,
      callSid: session.callSid,
      tool: 'trigger_handoff',
      args: { reason: res.reason },
      result: res,
    });
    session.pendingEndHandoff = {
      reason: res.reason,
      callSid: session.callSid,
      sessionId: session.sessionId,
      openTickets,
      language: session.language,
      interruptedCount: session.interruptedCount,
    };
    return res;
  }
  return { error: `unknown_tool_${name}` };
}

export async function maybeCallOpenAiBrain({
  prompt,
  session,
  openAiKey,
  openAiBaseUrl,
  openAiModel,
  fetchImpl = fetch,
  abortSignal = null,
}) {
  if (!openAiKey) return null;
  if (abortSignal?.aborted) return null;
  const endpoint = `${(openAiBaseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`;
  const interruptHint = session.lastInterruptedUtterance
    ? ` Caller just interrupted your previous reply after hearing: "${session.lastInterruptedUtterance}".`
    : '';
  const systemPrompt = [
    'You are RelayOps, a concise real-time voice incident triage agent over Twilio ConversationRelay.',
    'Keep spoken answers under 45 words, clear for Text-to-Speech, with zero markdown or bullet symbols.',
    'Call the provided SRE tools whenever opening, acknowledging, resolving, switching language, or escalating incidents.',
    `Known live telemetry: ${JSON.stringify(SERVICE_CATALOG)}.${interruptHint}`,
  ].join(' ');

  const messages = [
    { role: 'system', content: systemPrompt },
    ...session.transcript.slice(-6).map((t) => ({
      role: t.role === 'caller' ? 'user' : 'assistant',
      content: t.text,
    })),
    { role: 'user', content: prompt },
  ];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  const onExternalAbort = () => controller.abort();
  if (abortSignal) {
    abortSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    for (let round = 0; round < 3; round++) {
      if (controller.signal.aborted) return null;
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openAiKey}`,
        },
        body: JSON.stringify({
          model: openAiModel || 'gpt-4o-mini',
          temperature: 0.2,
          max_tokens: 140,
          tools: RELAYOPS_TOOLS,
          tool_choice: 'auto',
          messages,
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || !res.ok) return null;
      const data = await res.json();
      if (controller.signal.aborted) return null;
      const message = data?.choices?.[0]?.message;
      if (!message) return null;

      if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        messages.push({
          role: 'assistant',
          content: message.content || '',
          tool_calls: message.tool_calls,
        });
        for (const tc of message.tool_calls) {
          let parsedArgs = {};
          try {
            parsedArgs = JSON.parse(tc.function?.arguments || '{}');
          } catch {
            parsedArgs = {};
          }
          const result = executeToolCall(tc.function?.name, parsedArgs, session);
          messages.push({
            role: 'tool',
            tool_call_id: tc.id || `call_${round}`,
            content: JSON.stringify(result),
          });
        }
        continue;
      }

      const content = message.content;
      return typeof content === 'string' && content.trim() ? content.trim() : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (abortSignal) {
      abortSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Handles a single ConversationRelay WebSocket session.
 */
export class ConversationRelaySession {
  #pendingChain = Promise.resolve();

  constructor(ws, store, options = {}) {
    this.ws = ws;
    this.store = store;
    this.chunkDelayMs = options.chunkDelayMs ?? 12;
    this.openAiKey = options.openAiKey || '';
    this.openAiBaseUrl = options.openAiBaseUrl || '';
    this.openAiModel = options.openAiModel || '';
    this.fetchImpl = options.fetchImpl || fetch;

    this.sessionId = `sim-${Date.now()}`;
    this.callSid = 'CA-LOCAL-SIM';
    this.from = '+10005550100';
    this.to = '+10005550199';
    this.language = 'en-US';
    this.customParameters = {};
    this.transcript = [];
    this.promptBuffer = '';
    this.activeStreamGen = 0;
    this.interruptedCount = 0;
    this.lastInterruptedUtterance = '';
    this.pendingEndHandoff = null;
    this.ended = false;
    this.lastUpdatedAt = new Date().toISOString();
    this.activeTimer = null;
    this.activeTimerResolve = null;
    this.activeLlmAbort = null;
  }

  #pushTranscript(entry) {
    this.transcript.push(entry);
    if (this.transcript.length > MAX_TRANSCRIPT_TURNS) {
      this.transcript.shift();
    }
  }

  #recordTool(tool, args, result) {
    return this.store.recordToolCall({
      sessionId: this.sessionId,
      callSid: this.callSid,
      tool,
      args,
      result,
    });
  }

  async handleRawMessage(rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      this.ws.sendJson({
        type: 'text',
        token: 'Invalid JSON event received. Please repeat your request.',
        last: true,
      });
      return;
    }

    if (!msg || typeof msg !== 'object') {
      return;
    }

    this.lastUpdatedAt = new Date().toISOString();

    // Preempt in-flight speech & LLM generation immediately on barge-in.
    if (msg.type === 'interrupt') {
      this.#onInterrupt(msg);
      return;
    }

    this.#pendingChain = this.#pendingChain
      .then(() => this.#dispatchMessage(msg))
      .catch(() => {});
    await this.#pendingChain;
  }

  async #dispatchMessage(msg) {
    if (this.ended && msg.type !== 'setup') {
      return;
    }
    switch (msg.type) {
      case 'setup':
        this.#onSetup(msg);
        break;
      case 'prompt':
        await this.#onPrompt(msg);
        break;
      case 'dtmf':
        await this.#onDtmf(msg);
        break;
      case 'control_language':
        await this.#switchLanguage(msg.language || 'en-US');
        break;
      case 'error':
        this.#pushTranscript({
          role: 'system',
          text: `Twilio error: ${msg.description || 'unknown'}`,
          at: this.lastUpdatedAt,
        });
        break;
      default:
        this.#pushTranscript({
          role: 'system',
          text: `Ignored unknown message type: ${String(msg.type || 'missing')}`,
          at: this.lastUpdatedAt,
        });
    }
  }

  dispose() {
    this.activeStreamGen++;
    if (this.activeLlmAbort) {
      this.activeLlmAbort.abort();
      this.activeLlmAbort = null;
    }
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    if (this.activeTimerResolve) {
      const res = this.activeTimerResolve;
      this.activeTimerResolve = null;
      res();
    }
  }

  #onSetup(msg) {
    this.sessionId = msg.sessionId || this.sessionId;
    this.callSid = msg.callSid || this.callSid;
    this.from = msg.from || this.from;
    this.to = msg.to || this.to;
    this.customParameters = msg.customParameters || {};
    const initialLang = this.customParameters.lang || msg.lang;
    if (new Set(['en-US', 'es-ES', 'fr-FR', 'ja-JP']).has(initialLang)) {
      this.language = initialLang;
    }
    this.store.sessions.set(this.sessionId, this);
    this.store.metrics.sessionsTotal++;
    this.#pushTranscript({
      role: 'system',
      text: `Session ${this.sessionId} established (${this.from} -> ${this.to}, ${this.language})`,
      at: this.lastUpdatedAt,
    });
  }

  #onInterrupt(msg) {
    this.activeStreamGen++;
    if (this.activeLlmAbort) {
      this.activeLlmAbort.abort();
      this.activeLlmAbort = null;
    }
    if (this.activeTimer) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    if (this.activeTimerResolve) {
      const res = this.activeTimerResolve;
      this.activeTimerResolve = null;
      res();
    }
    this.interruptedCount++;
    this.lastInterruptedUtterance = String(msg.utteranceUntilInterrupt || '').trim();
    this.store.metrics.interruptsTotal++;
    this.#pushTranscript({
      role: 'interrupt',
      text: `Caller interrupted after ${msg.durationUntilInterruptMs ?? 0}ms ("${this.lastInterruptedUtterance}")`,
      at: this.lastUpdatedAt,
    });
  }

  async #onDtmf(msg) {
    const digit = String(msg.digit || '').trim();
    this.store.metrics.dtmfTotal++;
    this.#pushTranscript({ role: 'caller', text: `[DTMF ${digit}]`, at: this.lastUpdatedAt });

    if (digit === '1') {
      const ack = this.store.acknowledgeLatest(this.callSid);
      if (ack) {
        this.#recordTool('acknowledge_incident', { digit: '1' }, { id: ack.id, status: ack.status });
        await this.#streamSpeech(
          `Ticket ${ack.id} for ${ack.service} is now marked acknowledged. Follow runbook ${ack.runbook}`
        );
      } else {
        this.#recordTool('lookup_telemetry', { digit: '1' }, { services: Object.keys(SERVICE_CATALOG) });
        const summary = Object.values(SERVICE_CATALOG)
          .map((s) => `${s.name} is ${s.status}`)
          .join(', ');
        await this.#streamSpeech(`Current cluster health: ${summary}. Describe any alert to open a ticket.`);
      }
      return;
    }

    if (digit === '2') {
      const ticket = this.store.createTicket({
        serviceKey: 'payments',
        severity: 'SEV-2',
        summary: 'Caller pressed DTMF 2 to page backup on-call engineer',
        callSid: this.callSid,
      });
      this.#recordTool('page_backup', { digit: '2' }, { ticketId: ticket.id, oncall: ticket.oncall });
      await this.#streamSpeech(
        `Backup engineer paged and ticket ${ticket.id} logged for ${ticket.oncall}. Press 9 to warm transfer now.`
      );
      return;
    }

    if (digit === '9') {
      this.store.metrics.escalationsTotal++;
      this.ended = true;
      const openTickets = this.store.incidents.filter((i) => i.callSid === this.callSid && i.status !== 'RESOLVED').map((i) => i.id);
      this.#recordTool('trigger_handoff', { reason: 'dtmf_escalation' }, { openTickets });
      await this.#streamSpeech('Escalating call to the primary incident commander now. Goodbye.');
      this.ws.sendJson({
        type: 'end',
        handoffData: JSON.stringify({
          reason: 'dtmf_escalation',
          callSid: this.callSid,
          sessionId: this.sessionId,
          openTickets,
        }),
      });
      return;
    }

    await this.#streamSpeech(`Received keypad ${digit}. Press 1 for health or acknowledgment, 2 to page backup, or 9 to escalate.`);
  }

  async #switchLanguage(targetLang) {
    const allowed = new Set(['en-US', 'es-ES', 'fr-FR', 'ja-JP']);
    const lang = allowed.has(targetLang) ? targetLang : 'en-US';
    this.language = lang;
    this.ws.sendJson({
      type: 'language',
      ttsLanguage: lang,
      transcriptionLanguage: lang,
    });
    this.#recordTool('switch_language', { language: lang }, { ttsLanguage: lang, transcriptionLanguage: lang });
    const phrases = {
      'en-US': 'Switched voice relay language to English. Describe the alert to continue.',
      'es-ES': 'Idioma cambiado a espanol. Describe el incidente para continuar.',
      'fr-FR': 'Langue basculee vers le francais. Decrivez l incident pour continuer.',
      'ja-JP': 'Gengo o nihongo ni kirikaemashita. Shogai no joho o ohanashi kudasai.',
    };
    await this.#streamSpeech(phrases[lang]);
  }

  async #onPrompt(msg) {
    const chunk = String(msg.voicePrompt || '');
    if (this.promptBuffer.length + chunk.length > MAX_PROMPT_BUFFER_CHARS) {
      this.promptBuffer = '';
      await this.#streamSpeech('Voice prompt exceeded buffer limit. Please summarize your alert concisely.');
      return;
    }
    this.promptBuffer = `${this.promptBuffer} ${chunk}`.trim();
    if (msg.last === false) {
      return;
    }
    const fullPrompt = this.promptBuffer;
    this.promptBuffer = '';
    if (!fullPrompt) return;

    this.store.metrics.promptsTotal++;
    this.#pushTranscript({ role: 'caller', text: fullPrompt, at: this.lastUpdatedAt });

    const turnGen = this.activeStreamGen;
    const llmAbort = new AbortController();
    this.activeLlmAbort = llmAbort;
    let llmReply = null;
    try {
      llmReply = await maybeCallOpenAiBrain({
        prompt: fullPrompt,
        session: this,
        openAiKey: this.openAiKey,
        openAiBaseUrl: this.openAiBaseUrl,
        openAiModel: this.openAiModel,
        fetchImpl: this.fetchImpl,
        abortSignal: llmAbort.signal,
      });
    } finally {
      if (this.activeLlmAbort === llmAbort) {
        this.activeLlmAbort = null;
      }
    }
    if (turnGen !== this.activeStreamGen || this.ws.closed || this.ended) {
      return;
    }
    if (llmReply) {
      this.lastInterruptedUtterance = '';
      this.#recordTool('llm_brain_reply', { model: this.openAiModel || 'gpt-4o-mini' }, { chars: llmReply.length });
      await this.#streamSpeech(llmReply);
      if (this.pendingEndHandoff && turnGen === this.activeStreamGen && !this.ws.closed) {
        const handoff = this.pendingEndHandoff;
        this.pendingEndHandoff = null;
        this.ws.sendJson({ type: 'end', handoffData: JSON.stringify(handoff) });
      }
      return;
    }

    const interruptedContext = this.lastInterruptedUtterance;
    this.lastInterruptedUtterance = '';
    const ackPrefix = interruptedContext ? 'Got it, pivoting now. ' : '';

    const lower = fullPrompt.toLowerCase();
    const langTarget = detectLanguageSwitch(fullPrompt);
    if (langTarget) {
      await this.#switchLanguage(langTarget);
      return;
    }

    const targetId = extractIncidentId(fullPrompt);
    if (targetId && /(resolve|close|mitigate|fix|mark.*done)/.test(lower)) {
      const resolved = this.store.resolveIncident(targetId, `Voice resolution by caller: ${fullPrompt}`);
      if (resolved) {
        this.#recordTool('resolve_incident', { id: resolved.id }, { status: resolved.status, service: resolved.service });
        await this.#streamSpeech(
          `${ackPrefix}Ticket ${resolved.id} for ${resolved.service} is now marked resolved. Anything else before we close the bridge?`
        );
      } else {
        await this.#streamSpeech(`Ticket ${targetId} was not found in the active incident ledger.`);
      }
      return;
    }

    if (targetId && /(status|check|detail|update)/.test(lower)) {
      const inc = this.store.findIncident(targetId);
      if (inc) {
        this.#recordTool('lookup_incident', { id: inc.id }, { status: inc.status, severity: inc.severity });
        await this.#streamSpeech(
          `${ackPrefix}Ticket ${inc.id} is ${inc.severity} for ${inc.service}, status ${inc.status}. Assigned to ${inc.oncall}.`
        );
      } else {
        await this.#streamSpeech(`Ticket ${targetId} was not found.`);
      }
      return;
    }

    if (/goodbye|hang up|end call|all set/.test(lower)) {
      this.ended = true;
      this.#recordTool('trigger_handoff', { reason: 'caller_resolved' }, { ended: true });
      await this.#streamSpeech('Closing the RelayOps triage session. Stay safe on call.');
      this.ws.sendJson({
        type: 'end',
        handoffData: JSON.stringify({
          reason: 'caller_resolved',
          callSid: this.callSid,
          sessionId: this.sessionId,
        }),
      });
      return;
    }

    if (/escalate|transfer|human|commander/.test(lower)) {
      const svcKey = detectServiceFromText(fullPrompt) || 'database';
      const ticket = this.store.createTicket({
        serviceKey: svcKey,
        severity: 'SEV-1',
        summary: fullPrompt,
        callSid: this.callSid,
      });
      this.store.metrics.escalationsTotal++;
      this.ended = true;
      this.#recordTool('trigger_handoff', { reason: 'voice_escalation', service: ticket.service }, { ticketId: ticket.id });
      await this.#streamSpeech(
        `${ackPrefix}Created ${ticket.severity} ticket ${ticket.id} for ${ticket.service} and transferring to ${ticket.oncall}.`
      );
      this.ws.sendJson({
        type: 'end',
        handoffData: JSON.stringify({
          reason: 'voice_escalation',
          ticketId: ticket.id,
          service: ticket.service,
          severity: ticket.severity,
          language: this.language,
          interruptedCount: this.interruptedCount,
          turns: this.transcript.length,
        }),
      });
      return;
    }

    const svcKey = detectServiceFromText(fullPrompt);
    const severity = detectSeverityFromText(fullPrompt);
    if (svcKey) {
      const svc = SERVICE_CATALOG[svcKey];
      if (/check|status|health|how is/.test(lower) && severity === 'SEV-3') {
        this.#recordTool('lookup_telemetry', { service: svc.name }, { status: svc.status, p99Ms: svc.p99Ms });
        await this.#streamSpeech(
          `${ackPrefix}${svc.name} is ${svc.status} with p99 latency ${svc.p99Ms} milliseconds and ${svc.errorRatePct} percent errors. ${svc.runbook}`
        );
        return;
      }
      const ticket = this.store.createTicket({
        serviceKey: svcKey,
        severity,
        summary: fullPrompt,
        callSid: this.callSid,
      });
      this.#recordTool('open_incident', { service: svc.name, severity }, { id: ticket.id });
      await this.#streamSpeech(
        `${ackPrefix}Logged ${ticket.severity} ticket ${ticket.id} for ${svc.name}, currently ${svc.status} at ${svc.p99Ms} milliseconds p99. ${svc.runbook} Press 1 to acknowledge or 9 to escalate.`
      );
      return;
    }

    if (/status|health|overview|report/.test(lower)) {
      const degraded = Object.values(SERVICE_CATALOG)
        .filter((s) => s.status !== 'healthy')
        .map((s) => `${s.name} ${s.status}`);
      this.#recordTool('lookup_telemetry', { scope: 'cluster' }, { degraded });
      await this.#streamSpeech(
        `Active alerts on ${degraded.join(' and ')}. Name a service like payments or database to open a ticket.`
      );
      return;
    }

    const ticket = this.store.createTicket({
      serviceKey: 'general',
      severity,
      summary: fullPrompt,
      callSid: this.callSid,
    });
    this.#recordTool('open_incident', { service: 'general-platform', severity }, { id: ticket.id });
    await this.#streamSpeech(
      `Captured ${ticket.severity} incident ${ticket.id}. Specify payments, database, auth, or inference for targeted telemetry and runbooks.`
    );
  }

  async #streamSpeech(fullText) {
    const gen = ++this.activeStreamGen;
    const chunks = splitSpeechChunks(fullText, 8);
    if (chunks.length === 0) return;

    const spokenParts = [];
    for (let i = 0; i < chunks.length; i++) {
      if (gen !== this.activeStreamGen || this.ws.closed) {
        return;
      }
      const isLast = i === chunks.length - 1;
      this.ws.sendJson({
        type: 'text',
        token: chunks[i],
        last: isLast,
      });
      this.store.metrics.textChunksSent++;
      spokenParts.push(chunks[i]);
      if (!isLast && this.chunkDelayMs > 0) {
        await new Promise((resolve) => {
          this.activeTimerResolve = resolve;
          this.activeTimer = setTimeout(() => {
            this.activeTimer = null;
            if (this.activeTimerResolve === resolve) {
              this.activeTimerResolve = null;
            }
            resolve();
          }, this.chunkDelayMs);
        });
      }
    }
    if (gen === this.activeStreamGen) {
      this.#pushTranscript({
        role: 'agent',
        text: spokenParts.join('').trim(),
        at: new Date().toISOString(),
      });
    }
  }
}
