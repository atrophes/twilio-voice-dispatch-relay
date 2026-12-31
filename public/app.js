const wsStatus = document.getElementById('wsStatus');
const sseStatus = document.getElementById('sseStatus');
const transcriptEl = document.getElementById('transcript');
const promptForm = document.getElementById('promptForm');
const promptInput = document.getElementById('promptInput');
const twimlPreview = document.getElementById('twimlPreview');
const ticketsList = document.getElementById('ticketsList');
const mPrompts = document.getElementById('mPrompts');
const mInterrupts = document.getElementById('mInterrupts');
const mTickets = document.getElementById('mTickets');
const mTools = document.getElementById('mTools');
const serviceGrid = document.getElementById('serviceGrid');
const toolTraceEl = document.getElementById('toolTrace');
const sessionEventsEl = document.getElementById('sessionEvents');
const langSelect = document.getElementById('langSelect');
const sensitivitySelect = document.getElementById('sensitivitySelect');
const outboundResultEl = document.getElementById('outboundResult');

let ws = null;
let sse = null;
let sseRefreshTimer = null;
let streamLineEl = null;
let currentStatusFilter = 'ALL';
let expandedIncidentId = null;
let expandedIncidentDetail = null;

function appendTurn(role, text) {
  const div = document.createElement('div');
  div.className = 'turn';
  const tag = document.createElement('span');
  tag.className = `tag ${role}`;
  tag.textContent = `[${role.toUpperCase()}]`;
  const msg = document.createElement('span');
  msg.textContent = text;
  div.append(tag, msg);
  transcriptEl.appendChild(div);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  return msg;
}

async function refreshState() {
  try {
    const res = await fetch('/api/state');
    if (!res.ok) return;
    const data = await res.json();
    mPrompts.textContent = String(data.metrics.promptsTotal);
    mInterrupts.textContent = String(data.metrics.interruptsTotal);
    mTickets.textContent = String(data.metrics.ticketsCreated);
    mTools.textContent = String(data.metrics.toolCallsTotal || 0);

    serviceGrid.innerHTML = '';
    for (const svc of data.services || []) {
      const chip = document.createElement('div');
      chip.className = 'svc-chip';
      const title = document.createElement('div');
      title.style.fontWeight = '600';
      title.textContent = `${svc.name} (${svc.status})`;
      const meta = document.createElement('div');
      meta.className = 'muted';
      meta.textContent = `p99 ${svc.p99Ms}ms | err ${svc.errorRatePct}%`;
      chip.append(title, meta);
      serviceGrid.appendChild(chip);
    }

    const filteredIncidents = (data.incidents || []).filter(
      (inc) => currentStatusFilter === 'ALL' || inc.status === currentStatusFilter
    );

    if (!filteredIncidents.length) {
      ticketsList.textContent =
        currentStatusFilter === 'ALL'
          ? 'No incidents opened yet.'
          : `No ${currentStatusFilter} incidents.`;
    } else {
      ticketsList.innerHTML = '';
      for (const inc of filteredIncidents.slice(0, 6)) {
        const card = document.createElement('div');
        card.className = inc.status === 'RESOLVED' ? 'ticket resolved' : 'ticket';
        const info = document.createElement('span');
        const srcTag = inc.source ? `[${inc.source}] ` : '';
        info.textContent = `${inc.id} [${inc.severity}] ${srcTag}${inc.service} (${inc.status}) — ${inc.summary}`;
        card.appendChild(info);
        const actions = document.createElement('div');
        actions.className = 'ticket-actions';
        const tlBtn = document.createElement('button');
        tlBtn.type = 'button';
        tlBtn.textContent = expandedIncidentId === inc.id ? 'Hide Timeline' : 'Timeline';
        tlBtn.addEventListener('click', async () => {
          if (expandedIncidentId === inc.id) {
            expandedIncidentId = null;
            expandedIncidentDetail = null;
          } else {
            expandedIncidentId = inc.id;
            expandedIncidentDetail = null;
            try {
              const detailRes = await fetch(`/api/incidents/${encodeURIComponent(inc.id)}`);
              if (detailRes.ok) expandedIncidentDetail = await detailRes.json();
            } catch {
              expandedIncidentDetail = null;
            }
          }
          refreshState();
        });
        actions.appendChild(tlBtn);
        if (inc.status !== 'RESOLVED') {
          const runBtn = document.createElement('button');
          runBtn.type = 'button';
          runBtn.textContent = 'Runbook';
          runBtn.addEventListener('click', async () => {
            await fetch(`/api/incidents/${encodeURIComponent(inc.id)}/runbook`, { method: 'POST' });
            refreshState();
          });
          actions.appendChild(runBtn);
          if (inc.status === 'OPEN') {
            const ackBtn = document.createElement('button');
            ackBtn.type = 'button';
            ackBtn.textContent = 'Ack';
            ackBtn.addEventListener('click', async () => {
              await fetch(`/api/incidents/${encodeURIComponent(inc.id)}/acknowledge`, { method: 'POST' });
              refreshState();
            });
            actions.appendChild(ackBtn);
          }
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = 'Resolve';
          btn.addEventListener('click', async () => {
            await fetch(`/api/incidents/${encodeURIComponent(inc.id)}/resolve`, { method: 'POST' });
            refreshState();
          });
          actions.appendChild(btn);
        }
        card.appendChild(actions);
        if (expandedIncidentId === inc.id && Array.isArray(inc.timeline)) {
          const tlBox = document.createElement('div');
          tlBox.className = 'trace-list';
          tlBox.style.width = '100%';
          for (const step of inc.timeline) {
            const row = document.createElement('div');
            row.className = 'trace-row';
            row.textContent = `${step.at} [${step.event}] ${step.detail}`;
            tlBox.appendChild(row);
          }
          const detail = expandedIncidentDetail?.incident?.id === inc.id ? expandedIncidentDetail : null;
          if (detail && Array.isArray(detail.callEvents) && detail.callEvents.length) {
            for (const ce of detail.callEvents.slice(0, 4)) {
              const row = document.createElement('div');
              row.className = 'trace-row';
              row.textContent = `CALL ${ce.callSid} -> ${ce.callStatus}${ce.handoffReason ? ` (${ce.handoffReason})` : ''}`;
              tlBox.appendChild(row);
            }
          }
          if (detail && Array.isArray(detail.transcript) && detail.transcript.length) {
            for (const tr of detail.transcript.slice(-4)) {
              const row = document.createElement('div');
              row.className = 'trace-row';
              row.textContent = `[${String(tr.role || 'log').toUpperCase()}] ${tr.text}`;
              tlBox.appendChild(row);
            }
          }
          card.appendChild(tlBox);
        }
        ticketsList.appendChild(card);
      }
    }

    if (!data.toolTrace || !data.toolTrace.length) {
      toolTraceEl.textContent = 'Waiting for voice or DTMF tool calls...';
    } else {
      toolTraceEl.innerHTML = '';
      for (const tr of data.toolTrace.slice(0, 8)) {
        const row = document.createElement('div');
        row.className = 'trace-row';
        row.textContent = `${tr.id} ${tr.tool}(${JSON.stringify(tr.args)}) -> ${JSON.stringify(tr.result)}`;
        toolTraceEl.appendChild(row);
      }
    }

    const sessionRows = (data.activeSessions || []).slice(0, 4).map(
      (s) => `SESSION ${s.sessionId} [${s.language}] turns=${s.turns} interrupts=${s.interruptedCount}${s.ended ? ' (ENDED)' : ''}`
    );
    const callRows = (data.callEvents || []).slice(0, 4).map(
      (c) => `${c.id} ${c.callSid} -> ${c.callStatus}${c.durationSec !== null ? ` (${c.durationSec}s)` : ''}${c.handoffReason ? ` [${c.handoffReason}]` : ''}`
    );
    const combinedEvents = [...sessionRows, ...callRows];
    if (!combinedEvents.length) {
      sessionEventsEl.textContent = 'No active WebSocket sessions or StatusCallback events yet.';
    } else {
      sessionEventsEl.innerHTML = '';
      for (const text of combinedEvents) {
        const row = document.createElement('div');
        row.className = 'trace-row';
        row.textContent = text;
        sessionEventsEl.appendChild(row);
      }
    }
  } catch {
    // ignore transient poll errors
  }
}

async function loadTwiml(lang = langSelect.value || 'en-US', sensitivity = sensitivitySelect.value || 'medium') {
  try {
    const res = await fetch(
      `/api/twiml-preview?lang=${encodeURIComponent(lang)}&sensitivity=${encodeURIComponent(sensitivity)}`
    );
    twimlPreview.textContent = await res.text();
  } catch {
    twimlPreview.textContent = 'Unable to load TwiML preview.';
  }
}

function connectRelay() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.close();
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws/conversation-relay`);
  wsStatus.textContent = 'WebSocket: Connecting...';

  ws.addEventListener('open', () => {
    wsStatus.textContent = 'WebSocket: Connected (ConversationRelay)';
    const setupMsg = {
      type: 'setup',
      sessionId: `VX-${Date.now()}`,
      callSid: `CA-${Date.now()}`,
      from: '+15550101234',
      to: '+15550199999',
      direction: 'inbound',
      customParameters: { environment: 'browser-studio' },
    };
    ws.send(JSON.stringify(setupMsg));
    appendTurn('system', `Sent ConversationRelay setup (${setupMsg.sessionId})`);
    refreshState();
  });

  ws.addEventListener('message', (ev) => {
    const data = JSON.parse(ev.data);
    if (data.type === 'text') {
      if (!streamLineEl) {
        streamLineEl = appendTurn('agent', '');
      }
      streamLineEl.textContent += data.token;
      if (data.last) {
        streamLineEl = null;
        refreshState();
      }
    } else if (data.type === 'language') {
      appendTurn('system', `Switched ConversationRelay language -> ${data.ttsLanguage}`);
      refreshState();
    } else if (data.type === 'end') {
      appendTurn('system', `Session ended -> handoffData: ${data.handoffData}`);
      refreshState();
    }
  });

  ws.addEventListener('close', () => {
    wsStatus.textContent = 'WebSocket: Disconnected';
    streamLineEl = null;
  });
}

function sendPrompt(text) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    appendTurn('system', 'Connect call first.');
    return;
  }
  streamLineEl = null;
  appendTurn('caller', text);
  ws.send(
    JSON.stringify({
      type: 'prompt',
      voicePrompt: text,
      lang: langSelect.value || 'en-US',
      last: true,
    })
  );
}

document.getElementById('btnConnect').addEventListener('click', connectRelay);
document.getElementById('btnInterrupt').addEventListener('click', () => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  streamLineEl = null;
  ws.send(
    JSON.stringify({
      type: 'interrupt',
      utteranceUntilInterrupt: 'Hold on—',
      durationUntilInterruptMs: 310,
    })
  );
  appendTurn('interrupt', 'Sent barge-in interrupt frame (310ms)');
  setTimeout(refreshState, 50);
});

for (const btn of document.querySelectorAll('.preset')) {
  btn.addEventListener('click', () => sendPrompt(btn.dataset.prompt));
}
for (const btn of document.querySelectorAll('.dtmf')) {
  btn.addEventListener('click', () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    appendTurn('caller', `[DTMF ${btn.dataset.digit}]`);
    ws.send(JSON.stringify({ type: 'dtmf', digit: btn.dataset.digit }));
  });
}

document.getElementById('btnInjectAlert').addEventListener('click', async () => {
  await fetch('/api/incidents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      serviceKey: 'inference',
      severity: 'SEV-2',
      summary: 'Alertmanager webhook: vLLM queue latency > 850ms',
    }),
  });
  refreshState();
});

for (const btn of document.querySelectorAll('.filter-btn')) {
  btn.addEventListener('click', () => {
    currentStatusFilter = btn.dataset.status || 'ALL';
    for (const b of document.querySelectorAll('.filter-btn')) {
      b.classList.toggle('active', b === btn);
    }
    refreshState();
  });
}

document.getElementById('btnOutboundDryRun').addEventListener('click', async () => {
  const res = await fetch('/api/calls/outbound', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: '+15550109999',
      lang: langSelect.value || 'en-US',
      interruptSensitivity: sensitivitySelect.value || 'medium',
    }),
  });
  const data = await res.json();
  outboundResultEl.textContent = data.ok
    ? `Dry-Run OK -> TwiML: ${data.twimlUrl} | StatusCallback: ${data.statusCallbackUrl}`
    : `Outbound error: ${data.error || res.status}`;
  refreshState();
});

langSelect.addEventListener('change', () => {
  const lang = langSelect.value;
  loadTwiml(lang, sensitivitySelect.value);
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'control_language', language: lang }));
  }
});

sensitivitySelect.addEventListener('change', () => {
  loadTwiml(langSelect.value, sensitivitySelect.value);
});

promptForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const val = promptInput.value.trim();
  if (!val) return;
  promptInput.value = '';
  sendPrompt(val);
});

function connectTelemetrySse() {
  if (typeof EventSource !== 'function' || sse) return;
  sse = new EventSource('/api/events');
  const scheduleRefresh = () => {
    if (sseRefreshTimer) return;
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null;
      refreshState();
    }, 60);
  };
  sse.addEventListener('ready', () => {
    if (sseStatus) sseStatus.textContent = 'Telemetry SSE: Live';
  });
  for (const evt of [
    'session_registered',
    'call_status',
    'handoff_action',
    'tool_call',
    'incident_opened',
    'incident_acknowledged',
    'incident_resolved',
    'runbook_executed',
  ]) {
    sse.addEventListener(evt, scheduleRefresh);
  }
  sse.addEventListener('error', () => {
    if (sseStatus) sseStatus.textContent = 'Telemetry SSE: Reconnecting...';
  });
}

loadTwiml();
refreshState();
connectTelemetrySse();
connectRelay();
