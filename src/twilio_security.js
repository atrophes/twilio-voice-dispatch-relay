import crypto from 'node:crypto';

export const LANGUAGE_PROFILES = {
  'en-US': {
    language: 'en-US',
    voice: 'Google.en-US-Chirp3-HD-Aoede',
    ttsProvider: 'Google',
    transcriptionProvider: 'Deepgram',
    greeting:
      'RelayOps On-Call Triage connected. Describe the service or alert, or press 1 to check cluster health, 2 to page backup, or 9 to escalate.',
  },
  'es-ES': {
    language: 'es-ES',
    voice: 'Google.es-ES-Chirp3-HD-Aoede',
    ttsProvider: 'Google',
    transcriptionProvider: 'Deepgram',
    greeting:
      'RelayOps conectado. Describe la incidencia o pulsa 1 para revisar salud, 2 para alertar respaldo o 9 para escalar.',
  },
  'fr-FR': {
    language: 'fr-FR',
    voice: 'Google.fr-FR-Chirp3-HD-Aoede',
    ttsProvider: 'Google',
    transcriptionProvider: 'Deepgram',
    greeting:
      'RelayOps connecte. Decrivez l incident ou appuyez sur 1 pour verifier les services, 2 pour appeler le renfort ou 9 pour escalader.',
  },
  'ja-JP': {
    language: 'ja-JP',
    voice: 'Google.ja-JP-Chirp3-HD-Aoede',
    ttsProvider: 'Google',
    transcriptionProvider: 'Deepgram',
    greeting:
      'RelayOps ni setsuzoku shimashita. Shogai naiyo o ohanashi kudasai. 1 de kakunin, 2 de backup tsuchi, 9 de esukaresyon shimasu.',
  },
};

export const SRE_RECOGNITION_HINTS =
  'payments-api,auth-gateway,llm-inference-cluster,orders-postgres-primary,vLLM,pgBouncer,SEV-1,SEV-2,SEV-3,INC-101,INC-102,acknowledge,resolve,escalate';

const ALLOWED_INTERRUPT_SENSITIVITY = new Set(['low', 'medium', 'high']);

/**
 * Resolves a requested locale code against allowlisted ConversationRelay voice profiles.
 */
export function resolveLanguageProfile(lang = 'en-US') {
  return LANGUAGE_PROFILES[lang] || LANGUAGE_PROFILES['en-US'];
}

export function resolveInterruptSensitivity(value = 'medium') {
  const norm = String(value || 'medium').trim().toLowerCase();
  return ALLOWED_INTERRUPT_SENSITIVITY.has(norm) ? norm : 'medium';
}

/**
 * Escapes XML special characters for safe TwiML attribute and text interpolation.
 */
export function escapeXml(value) {
  let xmlSafe = '';
  for (const char of String(value ?? '')) {
    const codePoint = char.codePointAt(0);
    // XML 1.0 permits tab, LF, CR, and the ranges below only. Removing other
    // code points prevents a validly escaped attribute from becoming invalid
    // TwiML (for example, when a webhook field contains a NUL byte).
    if (
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      codePoint === 0x0d ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff)
    ) {
      xmlSafe += char;
    }
  }
  return xmlSafe
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Builds a Twilio ConversationRelay TwiML response.
 */
export function buildConversationRelayTwiml({
  websocketUrl,
  welcomeGreeting = 'RelayOps On-Call Triage connected. Describe the service or alert, or press 1 to check cluster health, 2 to page backup, or 9 to escalate.',
  voice = 'Google.en-US-Chirp3-HD-Aoede',
  ttsProvider = 'Google',
  transcriptionProvider = 'Deepgram',
  language = 'en-US',
  dtmfDetection = true,
  interruptible = true,
  interruptSensitivity = 'medium',
  hints = SRE_RECOGNITION_HINTS,
  actionUrl = '',
  customParameters = {},
}) {
  const paramLines = Object.entries(customParameters)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(
      ([k, v]) =>
        `      <Parameter name="${escapeXml(k)}" value="${escapeXml(v)}" />`
    )
    .join('\n');

  const attrs = [
    `url="${escapeXml(websocketUrl)}"`,
    `welcomeGreeting="${escapeXml(welcomeGreeting)}"`,
    `ttsProvider="${escapeXml(ttsProvider)}"`,
    `voice="${escapeXml(voice)}"`,
    `transcriptionProvider="${escapeXml(transcriptionProvider)}"`,
    `language="${escapeXml(language)}"`,
    `dtmfDetection="${dtmfDetection ? 'true' : 'false'}"`,
    `interruptible="${interruptible ? 'true' : 'false'}"`,
    `interruptSensitivity="${escapeXml(resolveInterruptSensitivity(interruptSensitivity))}"`,
  ];
  if (hints) {
    attrs.push(`hints="${escapeXml(hints)}"`);
  }

  const connectOpen = actionUrl
    ? `<Connect action="${escapeXml(actionUrl)}">`
    : '<Connect>';

  if (!paramLines) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  ${connectOpen}\n    <ConversationRelay ${attrs.join(' ')} />\n  </Connect>\n</Response>\n`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  ${connectOpen}\n    <ConversationRelay ${attrs.join(' ')}>\n${paramLines}\n    </ConversationRelay>\n  </Connect>\n</Response>\n`;
}

/**
 * Builds valid TwiML for Twilio's <Connect action="..."> callback after ConversationRelay ends.
 */
export function buildConnectHandoffTwiml({
  handoffData = '',
  sessionStatus = 'ended',
  escalationNumber = '',
} = {}) {
  let parsed = null;
  if (handoffData && typeof handoffData === 'string') {
    try {
      const obj = JSON.parse(handoffData);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj;
      }
    } catch {
      parsed = null;
    }
  } else if (handoffData && typeof handoffData === 'object' && !Array.isArray(handoffData)) {
    parsed = handoffData;
  }

  const reason = String(parsed?.reason || '').trim();
  const ticketRef = parsed?.ticketId || (Array.isArray(parsed?.openTickets) ? parsed.openTickets.join(', ') : '');
  const cleanEscalation = /^\+[1-9]\d{6,14}$/.test(String(escalationNumber || '').trim())
    ? String(escalationNumber).trim()
    : '';

  if (reason === 'caller_resolved' || String(sessionStatus).toLowerCase() === 'failed') {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Hangup />\n</Response>\n';
  }

  const refSuffix = ticketRef ? ` Reference ${escapeXml(ticketRef)}.` : '';
  if (cleanEscalation) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Say>Connecting you to the on-call incident commander now.${refSuffix}</Say>\n  <Dial>${escapeXml(cleanEscalation)}</Dial>\n</Response>\n`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Say>Escalation logged for the on-call incident commander.${refSuffix} Goodbye.</Say>\n  <Hangup />\n</Response>\n`;
}

/**
 * Computes Twilio's canonical HMAC-SHA1 signature over URL + sorted POST params.
 * See Twilio webhook & WebSocket handshake security specification.
 */
export function computeTwilioSignature(authToken, fullUrl, postParams = {}) {
  if (!authToken) {
    throw new Error('authToken is required to compute Twilio signature');
  }
  const keys = Object.keys(postParams).sort();
  let payload = String(fullUrl);
  for (const key of keys) {
    const raw = postParams[key];
    const values = Array.isArray(raw) ? raw : [raw];
    // Twilio canonicalizes repeated form values as sorted, de-duplicated
    // strings. Scalar values retain the usual one-value behavior.
    for (const val of [...new Set(values.map((item) => String(item ?? '')))].sort()) {
      payload += `${key}${val}`;
    }
  }
  return crypto.createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

function withAuthorityPort(fullUrl, port) {
  const match = String(fullUrl).match(/^([a-z][a-z\d+.-]*:\/\/)([^/?#]*)(.*)$/i);
  if (!match) return null;
  const authority = match[2];
  if (authority.includes('@')) return null;
  let host = authority;
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close === -1) return null;
    host = host.slice(0, close + 1);
  } else {
    const colon = host.lastIndexOf(':');
    if (colon !== -1 && /^\d+$/.test(host.slice(colon + 1))) {
      host = host.slice(0, colon);
    }
  }
  return `${match[1]}${host}${port ? `:${port}` : ''}${match[3]}`;
}

function signatureUrlCandidates(fullUrl) {
  const candidates = [String(fullUrl)];
  let parsed;
  try {
    parsed = new URL(fullUrl);
  } catch {
    return candidates;
  }
  const defaultPort = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? '443' : '80';
  const withoutPort = withAuthorityPort(fullUrl, '');
  const hasExplicitPort = withoutPort !== String(fullUrl);
  const withDefaultPort = hasExplicitPort ? null : withAuthorityPort(fullUrl, defaultPort);
  for (const candidate of [withoutPort, withDefaultPort]) {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  }
  return candidates;
}

/**
 * Constant-time verification of the X-Twilio-Signature header.
 * Supports both form-urlencoded sorted params and JSON webhooks with ?bodySHA256=...
 */
export function verifyTwilioSignature({
  authToken,
  signatureHeader,
  fullUrl,
  postParams = {},
  rawBody = null,
}) {
  if (!authToken || !signatureHeader || !fullUrl) {
    return false;
  }
  let paramsForSig = postParams;
  try {
    const parsedUrl = new URL(fullUrl);
    const bodyShaParam = parsedUrl.searchParams.get('bodySHA256');
    if (bodyShaParam !== null && rawBody !== null) {
      const actualHex = crypto.createHash('sha256').update(String(rawBody), 'utf8').digest('hex');
      const provided = String(bodyShaParam).trim();
      const matchesHex =
        provided.length === actualHex.length &&
        crypto.timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(actualHex, 'utf8'));
      if (!matchesHex) {
        return false;
      }
      paramsForSig = {};
    }
  } catch {
    return false;
  }

  const a = Buffer.from(String(signatureHeader).trim(), 'utf8');
  for (const candidateUrl of signatureUrlCandidates(fullUrl)) {
    const expected = computeTwilioSignature(authToken, candidateUrl, paramsForSig);
    const b = Buffer.from(expected, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }
  return false;
}

/**
 * Reconstructs the external request URL (respecting reverse-proxy headers) for signature checks.
 */
export function resolveExternalRequestUrl(req, { forceProtocol = null, trustProxy = false } = {}) {
  const protoHeader = req.headers['x-forwarded-proto'];
  const rawProto = typeof protoHeader === 'string' ? protoHeader.split(',')[0].trim().toLowerCase() : '';
  const safeProto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const rawForwardedHost = trustProxy && typeof req.headers['x-forwarded-host'] === 'string'
    ? req.headers['x-forwarded-host'].split(',')[0].trim()
    : '';
  const safeForwardedHost = /^[a-zA-Z0-9._:-]+$/.test(rawForwardedHost) ? rawForwardedHost : '';
  const rawHost = String(req.headers.host || '127.0.0.1').trim();
  const safeHost = /^[a-zA-Z0-9._:-]+$/.test(rawHost) ? rawHost : '127.0.0.1';
  const hostHeader = safeForwardedHost || safeHost;
  const proto = forceProtocol || safeProto;
  return `${proto}://${hostHeader}${req.url || '/'}`;
}
