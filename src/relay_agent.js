/**
 * Twilio ConversationRelay Voice AI Triage & Dispatch Agent.
 * Implements setup, prompt, interrupt (barge-in), dtmf, and error handling,
 * plus tool calling, incident ticket creation, and optional OpenAI-compatible LLM support.
 */

const MAX_PROMPT_BUFFER_CHARS = 16 * 1024;
const MAX_TRANSCRIPT_TURNS = 200;
const MAX_STORED_SESSIONS = 100;
const ALLOWED_LANGUAGES = new Set(['en-US', 'es-ES', 'fr-FR', 'ja-JP']);

const LOCALIZED_TEMPLATES = {
  'en-US': {
    ackPrefix: 'Got it, pivoting now. ',
    ticketCreated: ({ id, severity, service, status, p99Ms, runbook }) =>
      `Logged ${severity} ticket ${id} for ${service}, currently ${status} at ${p99Ms} milliseconds p99. ${runbook} Press 1 to acknowledge or 9 to escalate.`,
    ticketResolved: ({ id, service }) =>
      `Ticket ${id} for ${service} is now marked resolved. Anything else before we close the bridge?`,
    ticketStatus: ({ id, severity, service, status, oncall }) =>
      `Ticket ${id} is ${severity} for ${service}, status ${status}. Assigned to ${oncall}.`,
    ticketNotFound: ({ id }) => `Ticket ${id} was not found in the active incident ledger.`,
    dtmfUnknown: ({ digit }) =>
      `Received keypad ${digit}. RelayOps menu: press 1 for cluster health or acknowledgment, 2 to page backup, 9 to escalate, or 0 to repeat.`,
    dtmfAck: ({ id, service, runbook }) =>
      `Ticket ${id} for ${service} is now marked acknowledged. Follow runbook ${runbook}`,
    dtmfHelp: () =>
      'RelayOps menu: press 1 for cluster health or acknowledgment, 2 to page backup, 9 to escalate, or 0 to repeat.',
    dtmfEscalate: () => 'Escalating call to the primary incident commander now. Goodbye.',
    clusterHealth: ({ summary }) =>
      `Current cluster health: ${summary}. Describe any alert to open a ticket.`,
    dtmfBackupPaged: ({ id, oncall }) =>
      `Backup engineer paged and ticket ${id} logged for ${oncall}. Press 9 to warm transfer now.`,
    goodbye: () => 'Closing the RelayOps triage session. Stay safe on call.',
    escalated: ({ severity, id, service, oncall }) =>
      `Created ${severity} ticket ${id} for ${service} and transferring to ${oncall}.`,
    serviceHealth: ({ service, status, p99Ms, errorRatePct, runbook }) =>
      `${service} is ${status} with p99 latency ${p99Ms} milliseconds and ${errorRatePct} percent errors. ${runbook}`,
    degradedOverview: ({ degraded }) =>
      `Active alerts on ${degraded}. Name a service like payments or database to open a ticket.`,
    generalCaptured: ({ severity, id }) =>
      `Captured ${severity} incident ${id}. Specify payments, database, auth, or inference for targeted telemetry and runbooks.`,
    runbookExecuted: ({ service, status, p99Ms, action }) =>
      `Executed remediation for ${service}: ${action}. Status is now ${status} at ${p99Ms} milliseconds p99.`,
  },
  'es-ES': {
    ackPrefix: 'Entendido, cambiando ahora. ',
    ticketCreated: ({ id, severity, service, status, p99Ms, runbook }) =>
      `Ticket ${severity} ${id} registrado para ${service}, estado ${status} con ${p99Ms} milisegundos p99. ${runbook} Pulsa 1 para confirmar o 9 para escalar.`,
    ticketResolved: ({ id, service }) =>
      `El ticket ${id} para ${service} ha sido marcado como resuelto. Algo mas antes de cerrar la llamada?`,
    ticketStatus: ({ id, severity, service, status, oncall }) =>
      `El ticket ${id} es ${severity} para ${service}, estado ${status}. Asignado a ${oncall}.`,
    ticketNotFound: ({ id }) => `El ticket ${id} no fue encontrado en el registro activo.`,
    dtmfUnknown: ({ digit }) =>
      `Tecla ${digit} recibida. Menu RelayOps: pulsa 1 para salud o confirmar, 2 para alertar respaldo, 9 para escalar o 0 para repetir.`,
    dtmfAck: ({ id, service, runbook }) =>
      `El ticket ${id} para ${service} fue confirmado. Sigue el runbook ${runbook}`,
    dtmfHelp: () =>
      'Menu RelayOps: pulsa 1 para salud o confirmar, 2 para alertar respaldo, 9 para escalar o 0 para repetir.',
    dtmfEscalate: () => 'Escalando la llamada al comandante de incidentes principal ahora. Adios.',
    clusterHealth: ({ summary }) =>
      `Salud actual del cluster: ${summary}. Describe cualquier alerta para abrir un ticket.`,
    dtmfBackupPaged: ({ id, oncall }) =>
      `Ingeniero de respaldo alertado y ticket ${id} registrado para ${oncall}. Pulsa 9 para transferir.`,
    goodbye: () => 'Cerrando la sesion de triaje RelayOps. Buena guardia.',
    escalated: ({ severity, id, service, oncall }) =>
      `Ticket ${severity} ${id} creado para ${service} y transfiriendo a ${oncall}.`,
    serviceHealth: ({ service, status, p99Ms, errorRatePct, runbook }) =>
      `${service} esta ${status} con latencia p99 de ${p99Ms} milisegundos y ${errorRatePct} por ciento de errores. ${runbook}`,
    degradedOverview: ({ degraded }) =>
      `Alertas activas en ${degraded}. Nombra un servicio como payments o database para abrir un ticket.`,
    generalCaptured: ({ severity, id }) =>
      `Incidente ${severity} ${id} registrado. Especifica payments, database, auth o inference para telemetria detallada.`,
    runbookExecuted: ({ service, status, p99Ms, action }) =>
      `Remediacion ejecutada para ${service}: ${action}. Estado actual ${status} con ${p99Ms} milisegundos p99.`,
  },
  'fr-FR': {
    ackPrefix: 'Compris, je change maintenant. ',
    ticketCreated: ({ id, severity, service, status, p99Ms, runbook }) =>
      `Ticket ${severity} ${id} cree pour ${service}, etat ${status} a ${p99Ms} millisecondes p99. ${runbook} Appuyez sur 1 pour acquitter ou 9 pour escalader.`,
    ticketResolved: ({ id, service }) =>
      `Le ticket ${id} pour ${service} est marque comme resolu. Autre chose avant de fermer le pont?`,
    ticketStatus: ({ id, severity, service, status, oncall }) =>
      `Le ticket ${id} est ${severity} pour ${service}, statut ${status}. Assigne a ${oncall}.`,
    ticketNotFound: ({ id }) => `Le ticket ${id} est introuvable dans le registre actif.`,
    dtmfUnknown: ({ digit }) =>
      `Touche ${digit} recue. Menu RelayOps: appuyez sur 1 pour sante ou acquitter, 2 pour renfort, 9 pour escalader ou 0 pour repeter.`,
    dtmfAck: ({ id, service, runbook }) =>
      `Le ticket ${id} pour ${service} est acquitte. Suivez le runbook ${runbook}`,
    dtmfHelp: () =>
      'Menu RelayOps: appuyez sur 1 pour sante ou acquitter, 2 pour renfort, 9 pour escalader ou 0 pour repeter.',
    dtmfEscalate: () => 'Escalade de l appel vers le responsable d incident principal. Au revoir.',
    clusterHealth: ({ summary }) =>
      `Sante actuelle du cluster: ${summary}. Decrivez une alerte pour ouvrir un ticket.`,
    dtmfBackupPaged: ({ id, oncall }) =>
      `Ingenieur de secours alerte et ticket ${id} enregistre pour ${oncall}. Appuyez sur 9 pour transferer.`,
    goodbye: () => 'Fermeture de la session RelayOps. Bonne astreinte.',
    escalated: ({ severity, id, service, oncall }) =>
      `Ticket ${severity} ${id} cree pour ${service}, transfert vers ${oncall}.`,
    serviceHealth: ({ service, status, p99Ms, errorRatePct, runbook }) =>
      `${service} est ${status} avec latence p99 de ${p99Ms} millisecondes et ${errorRatePct} pour cent d erreurs. ${runbook}`,
    degradedOverview: ({ degraded }) =>
      `Alertes actives sur ${degraded}. Nommez un service comme payments ou database pour ouvrir un ticket.`,
    generalCaptured: ({ severity, id }) =>
      `Incident ${severity} ${id} capture. Precisez payments, database, auth ou inference pour la telemetrie ciblee.`,
    runbookExecuted: ({ service, status, p99Ms, action }) =>
      `Remediation executee pour ${service}: ${action}. Etat desormais ${status} a ${p99Ms} millisecondes p99.`,
  },
  'ja-JP': {
    ackPrefix: 'Ryokai shimashita, kirikaemasu. ',
    ticketCreated: ({ id, severity, service, status, p99Ms, runbook }) =>
      `${service} no ${severity} chiketto ${id} o sakusei shimashita. Jotai ${status}, p99 ${p99Ms} miri byo desu. ${runbook} 1 de kakunin, 9 de esukaresyon shimasu.`,
    ticketResolved: ({ id, service }) =>
      `${service} no chiketto ${id} o kaiketsu zumi ni shimashita. Hoka ni gozaimasu ka?`,
    ticketStatus: ({ id, severity, service, status, oncall }) =>
      `Chiketto ${id} wa ${service} no ${severity}, jotai ${status}, tanto ${oncall} desu.`,
    ticketNotFound: ({ id }) => `Chiketto ${id} ga mitsukarimasen deshita.`,
    dtmfUnknown: ({ digit }) =>
      `Kipaddo ${digit} o uketsukemashita. 1 de kakunin, 2 de backup tsuchi, 9 de esukaresyon, 0 de kurikaeshi desu.`,
    dtmfAck: ({ id, service, runbook }) =>
      `${service} no chiketto ${id} o kakunin shimashita. Runbook ${runbook}`,
    dtmfHelp: () =>
      'RelayOps menyu: 1 de kakunin, 2 de backup tsuchi, 9 de esukaresyon, 0 de kurikaeshi desu.',
    dtmfEscalate: () => 'Shuseki tantousha e esukaresyon shimasu. Shitsurei shimasu.',
    clusterHealth: ({ summary }) =>
      `Genzai no kurasuta jotai: ${summary}. Arato o ohanashi kudasai.`,
    dtmfBackupPaged: ({ id, oncall }) =>
      `${oncall} ni backup tsuchi shi, chiketto ${id} o sakusei shimashita. 9 de tenso shimasu.`,
    goodbye: () => 'RelayOps sesshon o shuryo shimasu. Otsukaresama deshita.',
    escalated: ({ severity, id, service, oncall }) =>
      `${service} no ${severity} chiketto ${id} o sakusei shi, ${oncall} ni tenso shimasu.`,
    serviceHealth: ({ service, status, p99Ms, errorRatePct, runbook }) =>
      `${service} wa ${status}, p99 ${p99Ms} miri byo, era ritsu ${errorRatePct} pasento desu. ${runbook}`,
    degradedOverview: ({ degraded }) =>
      `Kenshutsu chu no arato: ${degraded}. Sabisu mei o shitei shite kudasai.`,
    generalCaptured: ({ severity, id }) =>
      `${severity} chiketto ${id} o kiroku shimashita. payments, database, auth, matawa inference o shitei shite kudasai.`,
    runbookExecuted: ({ service, status, p99Ms, action }) =>
      `${service} no fukkyu shochi o jikko shimashita: ${action}. Jotai wa ${status}, p99 ${p99Ms} miri byo desu.`,
  },
};

function formatSpeech(lang, key, vars = {}) {
  const table = LOCALIZED_TEMPLATES[lang] || LOCALIZED_TEMPLATES['en-US'];
  const fn = table[key] ?? LOCALIZED_TEMPLATES['en-US'][key];
  return typeof fn === 'function' ? fn(vars) : String(fn ?? '');
}

function sanitizeMdText(value, maxLen = 280) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[`|<>]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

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
  if (/payment|pagos|paiement|checkout|stripe|billing|card/.test(lower)) return 'payments';
  if (/auth|login|token|jwt|oauth|sso|sesion/.test(lower)) return 'auth';
  if (/llm|gpu|inference|model|vllm|latency|latencia/.test(lower)) return 'inference';
  if (/db|database|base de datos|postgres|sql|wal|replica/.test(lower)) return 'database';
  return null;
}

export function detectSeverityFromText(text) {
  const lower = String(text || '').toLowerCase();
  if (/sev1|p0|outage|down|critical|critico|caida|panne|100%|\b50[0234]s?\b|5xx|database|errores 500/.test(lower)) return 'SEV-1';
  if (/sev2|p1|degraded|degradado|slow|lento|timeout|spike|elevated|error/.test(lower)) return 'SEV-2';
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
    this.callTranscripts = new Map();
    this.listeners = new Set();
    this.services = Object.fromEntries(
      Object.entries(SERVICE_CATALOG).map(([k, v]) => [k, { ...v }])
    );
    this.incidents = [];
    this.toolTrace = [];
    this.callEvents = [];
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
      callStatusEventsTotal: 0,
      runbooksExecutedTotal: 0,
      wsActive: 0,
      wsRejectedTotal: 0,
      rateLimitedTotal: 0,
      sseClientsActive: 0,
    };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  #emitChange(event, payload = {}) {
    const envelope = {
      event,
      at: new Date().toISOString(),
      ...payload,
    };
    for (const listener of this.listeners) {
      try {
        listener(envelope);
      } catch {
        // isolate subscriber errors from state mutations
      }
    }
  }

  recordTranscriptTurn(callSid, entry) {
    if (!callSid) return;
    let list = this.callTranscripts.get(callSid);
    if (!list) {
      list = [];
      this.callTranscripts.set(callSid, list);
      if (this.callTranscripts.size > MAX_STORED_SESSIONS) {
        const oldest = this.callTranscripts.keys().next().value;
        if (oldest && oldest !== callSid) this.callTranscripts.delete(oldest);
      }
    }
    list.push(entry);
    if (list.length > MAX_TRANSCRIPT_TURNS) list.shift();
  }

  registerSession(session) {
    this.sessions.set(session.sessionId, session);
    if (this.sessions.size > MAX_STORED_SESSIONS) {
      for (const [sid, sess] of this.sessions.entries()) {
        if (sid !== session.sessionId && sess.ended) {
          this.sessions.delete(sid);
          if (this.sessions.size <= MAX_STORED_SESSIONS) break;
        }
      }
      while (this.sessions.size > MAX_STORED_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (!oldestKey || oldestKey === session.sessionId) break;
        this.sessions.delete(oldestKey);
      }
    }
    this.#emitChange('session_registered', { sessionId: session.sessionId, callSid: session.callSid });
  }

  getServiceByKeyOrName(keyOrName) {
    if (!keyOrName) return null;
    if (this.services[keyOrName]) return { key: keyOrName, service: this.services[keyOrName] };
    const norm = String(keyOrName).trim().toLowerCase();
    for (const [k, svc] of Object.entries(this.services)) {
      if (k === norm || svc.name.toLowerCase() === norm) {
        return { key: k, service: svc };
      }
    }
    return null;
  }

  executeRunbook(serviceKeyOrTicketId, actor = 'relayops') {
    const rawKey = String(serviceKeyOrTicketId || '').trim();
    let targetIncident = this.findIncident(rawKey);
    let resolvedKey = targetIncident ? targetIncident.serviceKey : rawKey;
    let found = this.getServiceByKeyOrName(resolvedKey);
    if (!targetIncident && !found && rawKey && !/^INC-\d+$/i.test(rawKey)) {
      targetIncident =
        this.incidents.find((t) => t.callSid === rawKey && t.status !== 'RESOLVED') ||
        this.incidents.find((t) => t.callSid === rawKey) ||
        null;
      if (targetIncident) {
        resolvedKey = targetIncident.serviceKey;
        found = this.getServiceByKeyOrName(resolvedKey);
      }
    }
    const svcKey = found ? found.key : null;
    const svc = found ? found.service : null;
    const now = new Date().toISOString();
    this.metrics.runbooksExecutedTotal++;

    if (svc) {
      svc.status = 'healthy';
      svc.p99Ms = Math.min(svc.p99Ms, 110);
      svc.errorRatePct = Number(Math.min(svc.errorRatePct, 0.08).toFixed(2));
      svc.lastMitigatedAt = now;
    }

    const actionText = svc ? svc.runbook : 'Applied standard service restart & log capture';
    if (targetIncident) {
      if (targetIncident.status === 'OPEN') {
        targetIncident.status = 'ACKNOWLEDGED';
        targetIncident.acknowledgedAt = now;
      }
      targetIncident.lastRunbookAt = now;
      targetIncident.timeline.push({
        at: now,
        event: 'RUNBOOK_EXECUTED',
        detail: `${actor}: ${actionText}`,
      });
    }

    const result = {
      serviceKey: svcKey || 'general',
      service: svc ? svc.name : targetIncident?.service || 'general-platform',
      status: svc ? svc.status : 'mitigating',
      p99Ms: svc ? svc.p99Ms : 120,
      errorRatePct: svc ? svc.errorRatePct : 0.1,
      action: actionText,
      incidentId: targetIncident ? targetIncident.id : null,
    };
    this.#emitChange('runbook_executed', { serviceKey: result.serviceKey, incidentId: result.incidentId });
    return result;
  }

  getIncidentDetail(ticketId) {
    const incident = this.findIncident(ticketId);
    if (!incident) return null;
    const callEvents = this.callEvents.filter((e) => e.callSid === incident.callSid);
    const session = Array.from(this.sessions.values()).find((s) => s.callSid === incident.callSid);
    const transcriptSource = session ? session.transcript : (this.callTranscripts.get(incident.callSid) || []);
    return {
      incident,
      callEvents,
      transcript: transcriptSource.slice(-20),
    };
  }

  recordCallStatus({ callSid, callStatus, direction = 'inbound', durationSec = null, from = '', to = '', handoffReason = '' }) {
    const entry = {
      id: `CALL-${++this.metrics.callStatusEventsTotal}`,
      at: new Date().toISOString(),
      callSid: String(callSid || 'CA-UNKNOWN').slice(0, 64),
      callStatus: String(callStatus || 'unknown').slice(0, 32),
      direction: String(direction || 'inbound').slice(0, 24),
      durationSec: durationSec !== null && Number.isFinite(Number(durationSec)) ? Number(durationSec) : null,
      from: String(from || '').slice(0, 32),
      to: String(to || '').slice(0, 32),
      handoffReason: String(handoffReason || '').slice(0, 64),
    };
    this.callEvents.unshift(entry);
    if (this.callEvents.length > 50) this.callEvents.pop();
    this.#emitChange('call_status', { id: entry.id, callSid: entry.callSid, callStatus: entry.callStatus });
    return entry;
  }

  recordHandoffTimeline({ callSid, ticketIds = [], summary = 'Connect handoff completed' }) {
    const now = new Date().toISOString();
    const idSet = new Set(ticketIds.map((id) => String(id || '').trim().toUpperCase()).filter(Boolean));
    for (const inc of this.incidents) {
      if (idSet.has(inc.id) || (callSid && inc.callSid === callSid && inc.status !== 'RESOLVED')) {
        inc.timeline.push({
          at: now,
          event: 'HANDOFF_ACTION',
          detail: String(summary || 'Connect handoff completed').slice(0, 180),
        });
      }
    }
    this.#emitChange('handoff_action', { callSid });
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
    this.#emitChange('tool_call', { id: entry.id, tool, callSid: entry.callSid });
    return entry;
  }

  createTicket({ serviceKey, severity, summary, callSid, source = 'voice' }) {
    const resolved = this.getServiceByKeyOrName(serviceKey);
    const canonicalKey = resolved ? resolved.key : (serviceKey || 'general');
    const svc = resolved
      ? resolved.service
      : {
          name: canonicalKey || 'general-platform',
          status: 'investigating',
          p99Ms: 320,
          errorRatePct: 0.9,
          oncall: 'General SRE Rotation',
          runbook: 'RB-001: Capture service logs and verify recent deployment diff.',
        };
    const now = new Date().toISOString();
    const ticket = {
      id: `INC-${this.nextTicketNum++}`,
      createdAt: now,
      resolvedAt: null,
      serviceKey: canonicalKey,
      service: svc.name,
      severity,
      status: 'OPEN',
      source: String(source || 'voice').slice(0, 24),
      summary,
      callSid: callSid || 'sim-call',
      oncall: svc.oncall,
      runbook: svc.runbook,
      timeline: [{ at: now, event: 'OPENED', detail: `[${source}] ${severity}: ${String(summary || '').slice(0, 140)}` }],
    };
    this.incidents.unshift(ticket);
    if (this.incidents.length > 50) this.incidents.pop();
    this.metrics.ticketsCreated++;
    this.#emitChange('incident_opened', { id: ticket.id, severity: ticket.severity, service: ticket.service });
    return ticket;
  }

  findIncident(ticketId) {
    if (!ticketId) return null;
    const norm = String(ticketId).trim().toUpperCase();
    return this.incidents.find((t) => t.id === norm) || null;
  }

  acknowledgeLatest(callSid) {
    const match =
      (callSid && this.incidents.find((t) => t.callSid === callSid && t.status === 'OPEN')) ||
      this.incidents.find((t) => t.source === 'webhook' && t.status === 'OPEN');
    if (!match) return null;
    if (match.status === 'OPEN') {
      const now = new Date().toISOString();
      match.status = 'ACKNOWLEDGED';
      match.acknowledgedAt = now;
      match.timeline.push({ at: now, event: 'ACKNOWLEDGED', detail: 'Acknowledged via DTMF 1' });
      this.#emitChange('incident_acknowledged', { id: match.id });
    }
    return match;
  }

  acknowledgeIncident(ticketIdOrCallSid, ackNote = 'Acknowledged via RelayOps dispatch') {
    const rawKey = String(ticketIdOrCallSid || '').trim();
    if (!rawKey) return null;
    let match = this.findIncident(rawKey);
    if (!match && !/^INC-\d+$/i.test(rawKey)) {
      match = this.incidents.find((t) => t.callSid === rawKey && t.status === 'OPEN');
    }
    if (!match) return null;
    if (match.status === 'OPEN') {
      const now = new Date().toISOString();
      match.status = 'ACKNOWLEDGED';
      match.acknowledgedAt = now;
      match.ackNote = ackNote;
      match.timeline.push({ at: now, event: 'ACKNOWLEDGED', detail: ackNote });
      this.#emitChange('incident_acknowledged', { id: match.id });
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
    const rawKey = String(ticketIdOrCallSid || '').trim();
    if (!rawKey) return null;
    let match = this.findIncident(rawKey);
    if (!match && !/^INC-\d+$/i.test(rawKey)) {
      match = this.incidents.find((t) => t.callSid === rawKey && t.status !== 'RESOLVED');
    }
    if (!match) return null;
    if (match.status !== 'RESOLVED') {
      const now = new Date().toISOString();
      match.status = 'RESOLVED';
      match.resolvedAt = now;
      match.resolutionNote = resolutionNote;
      match.timeline.push({ at: now, event: 'RESOLVED', detail: resolutionNote });
      this.metrics.ticketsResolved++;
      this.#emitChange('incident_resolved', { id: match.id });
    }
    return match;
  }

  snapshot() {
    return {
      metrics: { ...this.metrics },
      services: Object.values(this.services),
      incidents: this.incidents.slice(0, 20),
      toolTrace: this.toolTrace.slice(0, 20),
      callEvents: this.callEvents.slice(0, 20),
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
      '# HELP relayops_call_status_events_total Total Twilio call status webhook events recorded',
      '# TYPE relayops_call_status_events_total counter',
      `relayops_call_status_events_total ${this.metrics.callStatusEventsTotal}`,
      '# HELP relayops_runbooks_executed_total Total automated SRE runbook mitigations triggered',
      '# TYPE relayops_runbooks_executed_total counter',
      `relayops_runbooks_executed_total ${this.metrics.runbooksExecutedTotal}`,
      '# HELP relayops_ws_active Current active ConversationRelay WebSocket connections',
      '# TYPE relayops_ws_active gauge',
      `relayops_ws_active ${this.metrics.wsActive}`,
      '# HELP relayops_ws_rejected_total Total WebSocket upgrades rejected due to concurrency cap',
      '# TYPE relayops_ws_rejected_total counter',
      `relayops_ws_rejected_total ${this.metrics.wsRejectedTotal}`,
      '# HELP relayops_rate_limited_total Total HTTP API requests rejected with 429',
      '# TYPE relayops_rate_limited_total counter',
      `relayops_rate_limited_total ${this.metrics.rateLimitedTotal}`,
      '# HELP relayops_sse_clients_active Current active live telemetry SSE subscribers',
      '# TYPE relayops_sse_clients_active gauge',
      `relayops_sse_clients_active ${this.metrics.sseClientsActive}`,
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
      `- **Tickets Created:** ${this.metrics.ticketsCreated} | **Resolved:** ${this.metrics.ticketsResolved} | **Runbooks:** ${this.metrics.runbooksExecutedTotal} | **Escalations:** ${this.metrics.escalationsTotal} | **Call Status Events:** ${this.metrics.callStatusEventsTotal}`,
      '',
      '## Incident Ledger',
    ];
    if (this.incidents.length === 0) {
      lines.push('- No incidents recorded in this session.');
    } else {
      for (const inc of this.incidents.slice(0, 20)) {
        const extra = inc.resolutionNote
          ? `; Resolution: ${sanitizeMdText(inc.resolutionNote, 120)}`
          : inc.ackNote
            ? `; Ack: ${sanitizeMdText(inc.ackNote, 120)}`
            : '';
        lines.push(
          `- **${sanitizeMdText(inc.id, 32)}** [${sanitizeMdText(inc.severity, 16)}] \`${sanitizeMdText(inc.service, 64)}\` (${sanitizeMdText(inc.status, 24)}) — ${sanitizeMdText(inc.summary, 220)} _(On-call: ${sanitizeMdText(inc.oncall, 80)}; Runbook: ${sanitizeMdText(inc.runbook, 180)}${extra})_`
        );
      }
    }
    lines.push('', '## Call Lifecycle Events');
    if (this.callEvents.length === 0) {
      lines.push('- No Twilio StatusCallback events recorded yet.');
    } else {
      for (const ev of this.callEvents.slice(0, 15)) {
        const dur = ev.durationSec !== null ? ` (${ev.durationSec}s)` : '';
        const ho = ev.handoffReason ? ` [handoff: ${sanitizeMdText(ev.handoffReason, 48)}]` : '';
        lines.push(`- \`${ev.at}\` **${sanitizeMdText(ev.callSid, 48)}** -> \`${sanitizeMdText(ev.callStatus, 24)}\`${dur}${ho}`);
      }
    }
    lines.push('', '## Recent Agentic Tool Trace');
    if (this.toolTrace.length === 0) {
      lines.push('- No tool invocations recorded yet.');
    } else {
      for (const tr of this.toolTrace.slice(0, 15)) {
        lines.push(`- \`${tr.at}\` **${sanitizeMdText(tr.tool, 48)}** (${sanitizeMdText(tr.callSid, 48)}) -> \`${sanitizeMdText(JSON.stringify(tr.result), 200)}\``);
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
      name: 'execute_runbook',
      description: 'Execute automated remediation runbook for a degraded service or INC-xxx ticket.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Service key (payments, auth, inference, database) or INC-xxx ID.' },
        },
        required: ['target'],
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
    const result = key && session.store.services[key] ? session.store.services[key] : session.store.services;
    session.store.recordToolCall({
      sessionId: session.sessionId,
      callSid: session.callSid,
      tool: 'lookup_telemetry',
      args: { serviceKey: key || 'all' },
      result,
    });
    return result;
  }
  if (name === 'execute_runbook') {
    const target = String(safeArgs.target || safeArgs.serviceKey || safeArgs.ticketId || session.callSid);
    const res = session.store.executeRunbook(target, 'llm_voice_tool');
    session.store.recordToolCall({
      sessionId: session.sessionId,
      callSid: session.callSid,
      tool: 'execute_runbook',
      args: { target },
      result: res,
    });
    return res;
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
    'Call the provided SRE tools whenever opening, acknowledging, resolving, executing runbooks, switching language, or escalating incidents.',
    `Known live telemetry: ${JSON.stringify(session.store.services)}.${interruptHint}`,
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
            const rawArgs = tc.function?.arguments;
            const decoded = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : rawArgs;
            if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
              parsedArgs = decoded;
            }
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
    this.lastSpokenText = '';
    this.useLocalizedReplies = false;
  }

  #replyLang() {
    return this.useLocalizedReplies ? this.language : 'en-US';
  }

  #pushTranscript(entry) {
    this.transcript.push(entry);
    if (this.transcript.length > MAX_TRANSCRIPT_TURNS) {
      this.transcript.shift();
    }
    this.store.recordTranscriptTurn(this.callSid, entry);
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
      if (initialLang !== 'en-US') {
        this.useLocalizedReplies = true;
      }
    }
    this.store.registerSession(this);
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
    this.pendingEndHandoff = null;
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

    if (digit === '0') {
      this.#recordTool('repeat_menu', { digit: '0' }, { language: this.language });
      await this.#streamSpeech(this.lastSpokenText || formatSpeech(this.#replyLang(), 'dtmfHelp'));
      return;
    }

    if (digit === '1') {
      const ack = this.store.acknowledgeLatest(this.callSid);
      if (ack) {
        this.#recordTool('acknowledge_incident', { digit: '1' }, { id: ack.id, status: ack.status });
        await this.#streamSpeech(
          formatSpeech(this.#replyLang(), 'dtmfAck', { id: ack.id, service: ack.service, runbook: ack.runbook })
        );
      } else {
        this.#recordTool('lookup_telemetry', { digit: '1' }, { services: Object.keys(this.store.services) });
        const summary = Object.values(this.store.services)
          .map((s) => `${s.name} is ${s.status}`)
          .join(', ');
        await this.#streamSpeech(formatSpeech(this.#replyLang(), 'clusterHealth', { summary }));
      }
      return;
    }

    if (digit === '2') {
      const ticket = this.store.createTicket({
        serviceKey: 'payments',
        severity: 'SEV-2',
        summary: 'Caller pressed DTMF 2 to page backup on-call engineer',
        callSid: this.callSid,
        source: 'dtmf',
      });
      this.#recordTool('page_backup', { digit: '2' }, { ticketId: ticket.id, oncall: ticket.oncall });
      await this.#streamSpeech(
        formatSpeech(this.#replyLang(), 'dtmfBackupPaged', { id: ticket.id, oncall: ticket.oncall })
      );
      return;
    }

    if (digit === '9') {
      this.store.metrics.escalationsTotal++;
      this.ended = true;
      const openTickets = this.store.incidents.filter((i) => i.callSid === this.callSid && i.status !== 'RESOLVED').map((i) => i.id);
      this.#recordTool('trigger_handoff', { reason: 'dtmf_escalation' }, { openTickets });
      await this.#streamSpeech(formatSpeech(this.#replyLang(), 'dtmfEscalate'));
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

    await this.#streamSpeech(formatSpeech(this.#replyLang(), 'dtmfUnknown', { digit }));
  }

  async #switchLanguage(targetLang) {
    const allowed = new Set(['en-US', 'es-ES', 'fr-FR', 'ja-JP']);
    const lang = allowed.has(targetLang) ? targetLang : 'en-US';
    this.language = lang;
    this.useLocalizedReplies = true;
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

    const detectedSwitch = detectLanguageSwitch(fullPrompt);
    if (!detectedSwitch && ALLOWED_LANGUAGES.has(msg.lang)) {
      this.language = msg.lang;
      if (msg.lang !== 'en-US') {
        this.useLocalizedReplies = true;
      }
    }

    this.store.metrics.promptsTotal++;
    this.#pushTranscript({ role: 'caller', text: fullPrompt, at: this.lastUpdatedAt });
    this.pendingEndHandoff = null;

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
      this.pendingEndHandoff = null;
      return;
    }
    if (llmReply) {
      this.lastInterruptedUtterance = '';
      this.#recordTool('llm_brain_reply', { model: this.openAiModel || 'gpt-4o-mini' }, { chars: llmReply.length });
      const completed = await this.#streamSpeech(llmReply);
      if (completed && this.pendingEndHandoff && !this.ws.closed && !this.ended) {
        const handoff = this.pendingEndHandoff;
        this.pendingEndHandoff = null;
        this.store.metrics.escalationsTotal++;
        this.ended = true;
        this.ws.sendJson({ type: 'end', handoffData: JSON.stringify(handoff) });
      }
      return;
    }

    if (this.pendingEndHandoff) {
      const handoff = this.pendingEndHandoff;
      this.pendingEndHandoff = null;
      const isResolved = handoff.reason === 'caller_resolved';
      const completed = await this.#streamSpeech(
        formatSpeech(this.#replyLang(), isResolved ? 'goodbye' : 'dtmfEscalate')
      );
      if (completed && !this.ws.closed && !this.ended) {
        this.store.metrics.escalationsTotal++;
        this.ended = true;
        this.ws.sendJson({ type: 'end', handoffData: JSON.stringify(handoff) });
      }
      return;
    }

    const interruptedContext = this.lastInterruptedUtterance;
    this.lastInterruptedUtterance = '';
    const replyLang = this.#replyLang();
    const ackPrefix = interruptedContext ? formatSpeech(replyLang, 'ackPrefix') : '';

    const lower = fullPrompt.toLowerCase();
    const langTarget = detectedSwitch;
    if (langTarget) {
      await this.#switchLanguage(langTarget);
      return;
    }

    const targetId = extractIncidentId(fullPrompt);
    if (targetId && /(resolve|close|mitigate|fix|mark.*done|resolv|resuelv|kaiketsu)/.test(lower)) {
      const resolved = this.store.resolveIncident(targetId, `Voice resolution by caller: ${fullPrompt}`);
      if (resolved) {
        this.#recordTool('resolve_incident', { id: resolved.id }, { status: resolved.status, service: resolved.service });
        await this.#streamSpeech(
          `${ackPrefix}${formatSpeech(replyLang, 'ticketResolved', { id: resolved.id, service: resolved.service })}`
        );
      } else {
        await this.#streamSpeech(formatSpeech(replyLang, 'ticketNotFound', { id: targetId }));
      }
      return;
    }

    if (targetId && /(status|check|detail|update|estado|statut|kakunin)/.test(lower)) {
      const inc = this.store.findIncident(targetId);
      if (inc) {
        this.#recordTool('lookup_incident', { id: inc.id }, { status: inc.status, severity: inc.severity });
        await this.#streamSpeech(
          `${ackPrefix}${formatSpeech(replyLang, 'ticketStatus', {
            id: inc.id,
            severity: inc.severity,
            service: inc.service,
            status: inc.status,
            oncall: inc.oncall,
          })}`
        );
      } else {
        await this.#streamSpeech(formatSpeech(replyLang, 'ticketNotFound', { id: targetId }));
      }
      return;
    }

    if (/goodbye|hang up|end call|all set|adios|au revoir|sayonara/.test(lower)) {
      this.ended = true;
      this.#recordTool('trigger_handoff', { reason: 'caller_resolved' }, { ended: true });
      await this.#streamSpeech(formatSpeech(replyLang, 'goodbye'));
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

    if (/(runbook|remediate|mitigate|remediar|mitigar|resoudre|drain|restart worker)/.test(lower)) {
      const target = targetId || detectServiceFromText(fullPrompt) || this.callSid;
      const runResult = this.store.executeRunbook(target, 'voice_triage');
      this.#recordTool('execute_runbook', { target }, runResult);
      await this.#streamSpeech(
        `${ackPrefix}${formatSpeech(replyLang, 'runbookExecuted', runResult)}`
      );
      return;
    }

    if (/escalate|transfer|human|commander/.test(lower)) {
      const svcKey = detectServiceFromText(fullPrompt) || 'database';
      const ticket = this.store.createTicket({
        serviceKey: svcKey,
        severity: 'SEV-1',
        summary: fullPrompt,
        callSid: this.callSid,
        source: 'voice',
      });
      this.store.metrics.escalationsTotal++;
      this.ended = true;
      this.#recordTool('trigger_handoff', { reason: 'voice_escalation', service: ticket.service }, { ticketId: ticket.id });
      await this.#streamSpeech(
        `${ackPrefix}${formatSpeech(replyLang, 'escalated', {
          severity: ticket.severity,
          id: ticket.id,
          service: ticket.service,
          oncall: ticket.oncall,
        })}`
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
      const svc = this.store.services[svcKey];
      if (/check|status|health|how is/.test(lower) && severity === 'SEV-3') {
        this.#recordTool('lookup_telemetry', { service: svc.name }, { status: svc.status, p99Ms: svc.p99Ms });
        await this.#streamSpeech(
          `${ackPrefix}${formatSpeech(replyLang, 'serviceHealth', {
            service: svc.name,
            status: svc.status,
            p99Ms: svc.p99Ms,
            errorRatePct: svc.errorRatePct,
            runbook: svc.runbook,
          })}`
        );
        return;
      }
      const ticket = this.store.createTicket({
        serviceKey: svcKey,
        severity,
        summary: fullPrompt,
        callSid: this.callSid,
        source: 'voice',
      });
      this.#recordTool('open_incident', { service: svc.name, severity }, { id: ticket.id });
      await this.#streamSpeech(
        `${ackPrefix}${formatSpeech(replyLang, 'ticketCreated', {
          id: ticket.id,
          severity: ticket.severity,
          service: svc.name,
          status: svc.status,
          p99Ms: svc.p99Ms,
          runbook: svc.runbook,
        })}`
      );
      return;
    }

    if (/status|health|overview|report/.test(lower)) {
      const degraded = Object.values(this.store.services)
        .filter((s) => s.status !== 'healthy')
        .map((s) => `${s.name} ${s.status}`);
      this.#recordTool('lookup_telemetry', { scope: 'cluster' }, { degraded });
      await this.#streamSpeech(
        formatSpeech(replyLang, 'degradedOverview', { degraded: degraded.join(', ') || 'none' })
      );
      return;
    }

    const ticket = this.store.createTicket({
      serviceKey: 'general',
      severity,
      summary: fullPrompt,
      callSid: this.callSid,
      source: 'voice',
    });
    this.#recordTool('open_incident', { service: 'general-platform', severity }, { id: ticket.id });
    await this.#streamSpeech(
      formatSpeech(replyLang, 'generalCaptured', { severity: ticket.severity, id: ticket.id })
    );
  }

  async #streamSpeech(fullText) {
    const gen = ++this.activeStreamGen;
    const chunks = splitSpeechChunks(fullText, 8);
    if (chunks.length === 0) return true;

    const spokenParts = [];
    for (let i = 0; i < chunks.length; i++) {
      if (gen !== this.activeStreamGen || this.ws.closed) {
        return false;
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
    if (gen === this.activeStreamGen && !this.ws.closed) {
      const spoken = spokenParts.join('').trim();
      this.lastSpokenText = spoken;
      this.#pushTranscript({
        role: 'agent',
        text: spoken,
        at: new Date().toISOString(),
      });
      return true;
    }
    return false;
  }
}
