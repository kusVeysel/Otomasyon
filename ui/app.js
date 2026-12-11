// OtonomSistem arayüzü. Tüm metinler textContent ile basılır (LLM çıktısı dahil hiçbir şey HTML olarak yorumlanmaz).
'use strict';

const $ = (id) => document.getElementById(id);
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const STATUS_TR = {
  PENDING: 'Bekliyor', RUNNING: 'Çalışıyor', WAITING_APPROVAL: 'Onay bekliyor', RETRYING: 'Yeniden deneniyor',
  COMPENSATING: 'Geri alınıyor', COMPLETED: 'Tamamlandı', FAILED: 'Başarısız', CANCELLED: 'İptal edildi',
  QUEUED: 'Sırada', SKIPPED: 'Atlandı', WAITING_SUBWORKFLOW: 'Alt akış bekliyor',
};
const TRIGGER_TR = { manual: 'manuel', webhook: 'webhook', schedule: '⏰ zamanlı', subworkflow: 'alt akış' };
const REASON_TR = { requested_by_agent: 'Ajan kendisi onay istedi', low_confidence: 'Ajanın güveni eşiğin altında', critical_tool: 'Kritik araç kullanılacak', approval_gate: 'Onay adımı' };

const state = { workflows: [], selected: null, definition: null, execId: null, pollTimer: null, startedAt: null };

// ---- yardımcılar ------------------------------------------------------------------------------
function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') n.style.cssText = v; // CSSOM: CSP'nin satır içi stil yasağına takılmaz
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) n.append(c instanceof Node ? c : String(c));
  return n;
}

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'x-otonom-ui': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* boş */ }
  if (!res.ok) {
    const e = new Error(data?.error?.message ?? `HTTP ${res.status}`);
    e.data = data;
    e.status = res.status;
    throw e;
  }
  return data;
}

const fmtTime = (s) => (s ? new Date(s).toLocaleString('tr-TR') : '—');
function fmtDur(a, b) {
  if (!a) return '—';
  const ms = (b ? new Date(b) : new Date()) - new Date(a);
  return ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} sn` : `${Math.floor(ms / 60000)} dk ${Math.round((ms % 60000) / 1000)} sn`;
}
const statusEl = (s) => el('span', { class: `status s-${s}` }, STATUS_TR[s] ?? s);
const pretty = (v) => el('pre', { class: 'json' }, JSON.stringify(v, null, 2));
function issuesText(err) {
  const d = err.data?.error?.details;
  const list = d?.issues ?? [];
  return [err.message, ...list.map((i) => `• ${i.path}: ${i.message}`)].join('\n');
}

// ---- sağlık + onay sayacı ---------------------------------------------------------------------
async function refreshHealth() {
  const h = $('health');
  try {
    const r = await fetch('/api/v1/approvals?status=PENDING&limit=50', { headers: { 'x-otonom-ui': '1' } });
    if (!r.ok) throw new Error();
    const data = await r.json();
    h.textContent = 'bağlı';
    h.className = 'pill ok';
    const n = data.items.length;
    $('approvalCount').textContent = String(n);
    $('approvalCount').className = n > 0 ? 'count hot' : 'count';
    return data.items;
  } catch {
    h.textContent = 'gateway erişilemiyor';
    h.className = 'pill err';
    return [];
  }
}

// ---- iş akışları ------------------------------------------------------------------------------
async function loadWorkflows() {
  const data = await api('GET', '/v1/workflows?limit=200');
  state.workflows = data.items;
  const ul = $('workflows');
  ul.replaceChildren(
    ...data.items.map((w) =>
      el('li', { class: state.selected === w.id ? 'active' : '', onclick: () => selectWorkflow(w.id) },
        el('div', {}, w.name, w.enabled ? '' : el('span', { class: 'warnmsg small' }, ' ⏸ durduruldu')),
        el('div', { class: 'sub' }, `${TRIGGER_TR[w.trigger] ?? w.trigger} · ${w.node_count} düğüm · v${w.version}`)),
    ),
  );
  if (data.items.length === 0) ul.append(el('li', { class: 'sub' }, 'Henüz akış yok. "+ Yeni akış" ile görsel editörde oluşturun.'));
}

// Akışta kullanılan $trigger.<alan> adlarını topla.
function triggerKeys(def) {
  // Sıra: alanların akışta ilk kullanıldığı sıra (veritabanı JSON anahtarlarını kendi sıralar, ona güvenilmez),
  // sonra kayıtlı örnekte olup akışta geçmeyenler. Sol ve sağ kutu bu tek sırayı kullanır.
  const keys = new Set();
  const saved = savedInput(def);
  for (const m of JSON.stringify(def.nodes ?? []).matchAll(/\$trigger\.([A-Za-z_][A-Za-z0-9_]*)/g)) keys.add(m[1]);
  if (saved) Object.keys(saved).forEach((k) => keys.add(k));
  if (def.trigger?.payload_schema?.properties) Object.keys(def.trigger.payload_schema.properties).forEach((k) => keys.add(k));
  return [...keys];
}

/** Kayıtlı örneği triggerKeys sırasıyla yeniden dizer. */
function orderedSaved(def) {
  const saved = savedInput(def);
  if (!saved) return null;
  const out = {};
  for (const k of triggerKeys(def)) if (k in saved) out[k] = saved[k];
  return out;
}

// Akışın kendi kayıtlı girdisi: zamanlayıcının JSON'u ya da editördeki test girdisi (alıcılar, gönderen…).
function savedInput(def) {
  const t = def.trigger || {};
  const saved = t.type === 'schedule' && t.schedule?.payload ? t.schedule.payload : def.ui?.sample_input;
  return saved && typeof saved === 'object' ? saved : null;
}

function guessInput(def) {
  // Soldaki alan: boş girdi şablonu (kullanıcı doldurur).
  const obj = {};
  for (const k of triggerKeys(def)) obj[k] = '';
  return JSON.stringify(obj, null, 2);
}

// Sağdaki alan: yaygın alan adları için örnek değerlerle dolu bir örnek.
const ORNEK_DEGER = {
  sehir: 'İzmir', city: 'İzmir', mesaj: 'Ürünü iade etmek istiyorum', message: 'Ürünü iade etmek istiyorum',
  ad: 'Ahmet Yılmaz', name: 'Ahmet Yılmaz', email: 'ornek@site.com', konu: 'Teslimat gecikmesi',
  urun: 'Kablosuz kulaklık', siparis_no: 'SP-10234', tutar: 499.9, adet: 1,
  alicilar: ['ornek@gmail.com'], gonderen: 'Adınız Soyadınız', telefon: '905321234567', adres: 'https://tr.wikipedia.org/wiki/İzmir',
};
function exampleInput(def) {
  const keys = triggerKeys(def);
  if (keys.length === 0) return '{}';
  const obj = {};
  for (const k of keys) obj[k] = ORNEK_DEGER[k] ?? 'örnek değer';
  return JSON.stringify(obj, null, 2);
}

async function selectWorkflow(id) {
  state.selected = id;
  const { workflow } = await api('GET', `/v1/workflows/${id}`);
  state.definition = workflow.definition;
  $('empty').hidden = true;
  $('wfView').hidden = false;
  $('wfName').textContent = workflow.name;
  $('wfDesc').textContent = workflow.description ?? '';
  const types = workflow.definition.nodes.map((n) => `${n.id} (${n.type})`).join(' → ');
  const trig = workflow.definition.trigger;
  const N = window.OtonomNodes;
  const when = trig.type === 'schedule' && trig.schedule
    ? `⏰ ${N.describeCron(trig.schedule.cron)}${workflow.enabled ? ` (sonraki: ${N.nextCronRun(trig.schedule.cron, trig.schedule.timezone, new Date())?.toLocaleString('tr-TR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) ?? '—'})` : ''}`
    : `tetik: ${TRIGGER_TR[trig.type] ?? trig.type}`;
  $('wfMeta').textContent = `Sürüm ${workflow.version} · ${when} · ${types}`;
  state.enabled = workflow.enabled;
  $('toggleBtn').textContent = workflow.enabled ? '⏸ Durdur' : '▶ Etkinleştir';
  $('toggleBtn').className = workflow.enabled ? 'ghost' : 'ok';
  $('disabledNote').hidden = workflow.enabled;
  // Sol: boş şablon (her alan ""), kullanıcı doldurur. Sağ: akışın kayıtlı örnek verisi (alıcılar dâhil);
  // "Sola kopyala" ile sola alınır.
  const saved = orderedSaved(workflow.definition);
  $('input').value = guessInput(workflow.definition);
  $('inputExample').value = saved ? JSON.stringify(saved, null, 2) : exampleInput(workflow.definition);
  $('editor').value = JSON.stringify(workflow.definition, null, 2);
  $('editMsg').textContent = '';
  $('editIssues').hidden = true;
  $('runMsg').textContent = '';
  showTab('run');
  await loadWorkflows();
}

function showTab(name) {
  for (const b of document.querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.tab === name);
  for (const t of ['run', 'history', 'edit']) $(`tab-${t}`).hidden = t !== name;
  if (name === 'history') loadHistory();
}

async function loadHistory() {
  const data = await api('GET', `/v1/executions?workflow_id=${state.selected}&limit=30`);
  $('history').replaceChildren(
    ...data.items.map((e) =>
      el('tr', {},
        el('td', {}, fmtTime(e.created_at)),
        el('td', {}, statusEl(e.status)),
        el('td', {}, fmtDur(e.started_at, e.finished_at)),
        el('td', {}, e.trigger_type),
        el('td', {}, el('button', { class: 'ghost', onclick: () => openExecution(e.id) }, 'Aç'))),
    ),
  );
  if (data.items.length === 0) $('history').append(el('tr', {}, el('td', { colspan: 5, class: 'muted' }, 'Henüz çalıştırma yok.')));
}

// ---- çalıştırma ---------------------------------------------------------------------------------
// Akışın {{ $secrets.X }} ile istediği ama kayıtlı olmayan kimlik bilgileri (değerler okunmaz, yalnızca adlar).
async function missingCredentials(def) {
  const wanted = new Set([...JSON.stringify(def?.nodes ?? []).matchAll(/\$secrets\.([A-Za-z0-9_.:-]+)/g)].map((m) => m[1]));
  if (wanted.size === 0) return [];
  try {
    const { items } = await api('GET', '/v1/credentials');
    const have = new Set(items.map((c) => c.name));
    return [...wanted].filter((n) => !have.has(n));
  } catch {
    return []; // listelenemezse çalıştırmayı engelleme; sunucu zaten hata verir
  }
}

async function run() {
  let payload;
  try {
    payload = JSON.parse($('input').value || '{}');
  } catch {
    $('runMsg').textContent = 'Girdi geçerli JSON değil.';
    $('runMsg').className = 'errmsg';
    return;
  }
  const missing = await missingCredentials(state.definition);
  if (missing.length) {
    $('runMsg').className = 'errmsg';
    $('runMsg').textContent = `Bu akış şu kimlik bilgilerine ihtiyaç duyuyor ama kayıtlı değil: ${missing.join(', ')}. Üstteki 🔑 Kimlik bilgileri'nden bu adla ekleyin (ya da düzenleyicide düğümün sağlayıcısını değiştirin).`;
    return;
  }
  $('runBtn').disabled = true;
  $('runMsg').className = 'muted';
  $('runMsg').textContent = 'Gönderiliyor…';
  try {
    // Her tıklama yeni çalıştırma olsun: aynı girdiyle tekrar denemek mümkün olmalı.
    const key = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const res = await fetch(`/api/v1/workflows/${state.selected}/executions`, {
      method: 'POST',
      headers: { 'x-otonom-ui': '1', 'content-type': 'application/json', 'x-idempotency-key': key },
      body: JSON.stringify({ payload }),
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${res.status}`), { data });
    $('runMsg').textContent = '';
    openExecution(data.execution_id);
  } catch (err) {
    $('runMsg').textContent = issuesText(err);
    $('runMsg').className = 'errmsg';
  } finally {
    $('runBtn').disabled = false;
  }
}

function openExecution(id) {
  state.execId = id;
  clearTimeout(state.pollTimer);
  $('execView').hidden = false;
  $('execId').textContent = id.slice(0, 8);
  $('execId').title = id;
  $('execSteps').replaceChildren(el('p', { class: 'muted' }, el('span', { class: 'spinner' }), ' yükleniyor…'));
  $('execApprovals').replaceChildren();
  $('execResult').replaceChildren();
  poll();
  $('execView').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function poll() {
  const id = state.execId;
  let data;
  try {
    data = await api('GET', `/v1/executions/${id}`);
  } catch (err) {
    $('execSteps').replaceChildren(el('p', { class: 'errmsg' }, err.message));
    state.pollTimer = setTimeout(poll, 4000);
    return;
  }
  if (id !== state.execId) return;
  renderExecution(data);
  const s = data.execution.status;
  if (!TERMINAL.has(s)) state.pollTimer = setTimeout(poll, s === 'WAITING_APPROVAL' ? 4000 : 1500);
  else refreshHealth();
}

function confBar(c) {
  const pct = Math.round((Number(c) || 0) * 100);
  return el('span', { class: `conf${pct < 60 ? ' low' : ''}`, title: `güven ${pct}%` }, el('i', { style: `width:${pct}%` }));
}

function renderExecution({ execution: e, node_runs: runs, approvals }) {
  $('execStatus').replaceChildren(statusEl(e.status));
  $('execStatus').className = '';
  $('execTime').textContent = `${fmtTime(e.created_at)} · süre ${fmtDur(e.started_at ?? e.created_at, e.finished_at)}`;
  const cancel = $('cancelBtn');
  cancel.hidden = TERMINAL.has(e.status) || e.status === 'COMPENSATING';
  cancel.onclick = async () => {
    if (!confirm('Bu çalıştırma iptal edilsin mi?')) return;
    try { await api('POST', `/v1/executions/${e.id}/cancel`, { compensate: false }); poll(); } catch (err) { alert(err.message); }
  };

  // Onaylar
  const pending = approvals.filter((a) => a.status === 'PENDING');
  $('execApprovals').replaceChildren(...pending.map((a) => approvalCard(a, () => poll())));

  // Düğümler
  const cards = runs.map((r) => {
    const head = el('h4', {}, `${r.node_id}`, el('span', { class: 'muted small' }, `${r.node_type}${r.phase !== 'main' ? ' · ' + r.phase : ''}`), statusEl(r.status),
      r.attempt > 1 ? el('span', { class: 'muted small' }, `deneme ${r.attempt}`) : null,
      el('span', { class: 'muted small' }, fmtDur(r.started_at, r.finished_at)));
    const body = [];
    if (r.node_type === 'autonomous_agent') {
      const hist = r.agent?.history ?? [];
      if (hist.length === 0 && !TERMINAL.has(r.status)) body.push(el('p', { class: 'muted' }, el('span', { class: 'spinner' }), ' Ajan düşünüyor… (adımlar ajan durunca ya da bitince görünür)'));
      if (hist.length > 0) {
        body.push(el('ol', { class: 'steps' }, ...hist.map((h) =>
          el('li', {},
            el('span', { class: 'n' }, `${h.step}.`),
            el('div', {},
              el('div', {}, el('span', { class: 'act' }, h.action), h.target ? ` ${h.target}` : '', ' → ', el('span', { class: 'muted' }, h.outcome), confBar(h.confidence)),
              el('div', { class: 'thought' }, h.thought_summary))))));
      }
    } else if (r.status === 'RUNNING' || r.status === 'QUEUED') {
      body.push(el('p', { class: 'muted' }, el('span', { class: 'spinner' }), ' çalışıyor…'));
    }
    if (r.error) body.push(el('p', { class: 'errmsg' }, `${r.error.code}: ${r.error.message}`));
    const det = el('details', {}, el('summary', {}, 'girdi / çıktı'), el('div', { class: 'small muted' }, 'Girdi'), pretty(r.input), el('div', { class: 'small muted' }, 'Çıktı'), pretty(r.output?.data?.payload ?? r.output));
    return el('div', { class: 'card' }, head, ...body, det);
  });
  if (runs.length === 0) cards.push(el('p', { class: 'muted' }, el('span', { class: 'spinner' }), ' Başlatılıyor…'));
  $('execSteps').replaceChildren(...cards);

  // Sonuç
  const res = [];
  if (e.status === 'COMPLETED') res.push(el('div', { class: 'card' }, el('h4', {}, 'Sonuç'), pretty(e.result?.outputs ?? e.result)));
  if (e.error) res.push(el('div', { class: 'card' }, el('h4', { class: 'errmsg' }, 'Hata'), pretty(e.error)));
  $('execResult').replaceChildren(...res);
}

// ---- onaylar ------------------------------------------------------------------------------------
function approvalCard(a, after) {
  const req = a.request ?? {};
  const comment = el('input', { type: 'text', placeholder: 'Yorum (ajana iletilir, isteğe bağlı)' });
  const msg = el('span', { class: 'muted small' });
  const decide = async (decision) => {
    for (const b of buttons) b.disabled = true;
    msg.textContent = 'gönderiliyor…';
    try {
      const { token } = await api('POST', `/v1/approvals/${a.id}/token`);
      await api('POST', `/v1/approvals/${a.id}/decision`, { token, decision, comment: comment.value.trim() || null });
      msg.textContent = decision === 'approve' ? 'Onaylandı.' : 'Reddedildi.';
      refreshHealth();
      after?.();
    } catch (err) {
      msg.textContent = err.message;
      for (const b of buttons) b.disabled = false;
    }
  };
  const buttons = [
    el('button', { class: 'ok', onclick: () => decide('approve') }, '✓ Onayla'),
    el('button', { class: 'bad', onclick: () => decide('reject') }, '✗ Reddet'),
  ];
  const lines = [];
  if (req.message) lines.push(el('p', {}, req.message));
  if (req.thought_summary) lines.push(el('p', {}, el('b', {}, 'Ajanın düşüncesi: '), req.thought_summary));
  if (req.action) lines.push(el('p', {}, el('b', {}, 'İstenen eylem: '), `${req.action}${req.target ? ' ' + req.target : ''}`, req.confidence !== undefined ? el('span', { class: 'muted' }, `  (güven ${Math.round(req.confidence * 100)}%, eşik ${Math.round((req.min_confidence_threshold ?? 0) * 100)}%)`) : ''));
  if (req.arguments && Object.keys(req.arguments).length) lines.push(pretty(req.arguments));
  if (req.details) lines.push(pretty(req.details));
  return el('div', { class: 'card approval' },
    el('h4', {}, '⏸ Onay gerekiyor', el('span', { class: 'muted small' }, REASON_TR[a.reason] ?? a.reason), el('span', { class: 'muted small' }, `son: ${fmtTime(a.expires_at)}`)),
    ...lines,
    comment,
    el('div', { class: 'row' }, ...buttons, msg));
}

async function openApprovals() {
  const items = await refreshHealth();
  const list = $('apList');
  list.replaceChildren(...items.map((a) => {
    const card = approvalCard(a, () => { openApprovals(); if (state.execId === a.execution_id) poll(); });
    card.prepend(el('div', { class: 'small muted' }, 'Çalıştırma: ', el('a', { href: '#', onclick: (ev) => { ev.preventDefault(); $('apDlg').close(); openExecution(a.execution_id); } }, a.execution_id.slice(0, 8))));
    return card;
  }));
  if (items.length === 0) list.append(el('p', { class: 'muted' }, 'Bekleyen onay yok.'));
  if (!$('apDlg').open) $('apDlg').showModal();
}

// ---- düzenleme / yeni akış -------------------------------------------------------------------------
async function validateJson(text, issuesEl, msgEl) {
  issuesEl.hidden = true;
  let def;
  try { def = JSON.parse(text); } catch (e) { issuesEl.textContent = `JSON hatası: ${e.message}`; issuesEl.hidden = false; return null; }
  try {
    const r = await api('POST', '/v1/workflows/validate', def);
    if (!r.ok) {
      issuesEl.textContent = r.issues.map((i) => `• ${i.path}: ${i.message}`).join('\n');
      issuesEl.hidden = false;
      return null;
    }
    if (msgEl) { msgEl.textContent = `Geçerli ✓  sıra: ${r.order.join(' → ')}`; msgEl.className = 'okmsg'; }
    return def;
  } catch (err) {
    issuesEl.textContent = issuesText(err);
    issuesEl.hidden = false;
    return null;
  }
}

async function saveVersion() {
  $('editMsg').textContent = '';
  const def = await validateJson($('editor').value, $('editIssues'), $('editMsg'));
  if (!def) return;
  try {
    const r = await api('PUT', `/v1/workflows/${state.selected}`, def);
    $('editMsg').textContent = `Kaydedildi: sürüm ${r.workflow.version}`;
    $('editMsg').className = 'okmsg';
    await selectWorkflow(state.selected);
    showTab('edit');
    $('editMsg').textContent = `Kaydedildi: sürüm ${r.workflow.version}`;
    $('editMsg').className = 'okmsg';
  } catch (err) {
    $('editIssues').textContent = issuesText(err);
    $('editIssues').hidden = false;
  }
}

async function saveNew() {
  const def = await validateJson($('newJson').value, $('newIssues'), null);
  if (!def) return;
  try {
    const r = await api('POST', '/v1/workflows', def);
    const box = $('newIssues');
    if (r.webhook) {
      box.hidden = false;
      box.className = 'secret';
      box.textContent = `Akış kaydedildi.\n\nWebhook adresi: ${r.webhook.url}\nWebhook secret (YALNIZCA BİR KEZ gösterilir, şimdi kaydedin):\n${r.webhook.secret}`;
    } else {
      $('newDlg').close();
    }
    await loadWorkflows();
    await selectWorkflow(r.workflow.id);
  } catch (err) {
    $('newIssues').className = 'issues';
    $('newIssues').textContent = issuesText(err);
    $('newIssues').hidden = false;
  }
}

// ---- görsel editör ----------------------------------------------------------------------------------
function showEditor(on) {
  $('view-editor').hidden = !on;
  $('view-main').hidden = on;
  $('newBtn').hidden = on;
}

async function openEditor(id) {
  clearTimeout(state.pollTimer);
  showEditor(true);
  try {
    await window.OtonomEditor.open(id ?? null);
  } catch (err) {
    showEditor(false);
    alert(`Editör açılamadı: ${err.message}`);
  }
}

// ---- başlat ---------------------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', async () => {
  window.OtonomCredentials.init({ api, el });
  window.OtonomEditor.init({
    api,
    el,
    onSaved: () => loadWorkflows().catch(() => {}),
    onClose: async (id) => {
      showEditor(false);
      await loadWorkflows().catch(() => {});
      if (id) await selectWorkflow(id).catch(() => {});
    },
    openApprovals,
  });
  $('newBtn').addEventListener('click', () => {
    if (!$('view-editor').hidden && !window.OtonomEditor.close()) return;
    openEditor(null);
  });
  $('openEditorBtn').addEventListener('click', () => openEditor(state.selected));
  $('toggleBtn').addEventListener('click', async () => {
    try {
      await api('POST', `/v1/workflows/${state.selected}/${state.enabled ? 'disable' : 'enable'}`);
      await selectWorkflow(state.selected);
    } catch (err) {
      alert(err.message);
    }
  });
  $('credsBtn').addEventListener('click', () => window.OtonomCredentials.open());
  $('newJsonBtn').addEventListener('click', () => { $('newIssues').hidden = true; $('newIssues').className = 'issues'; $('newDlg').showModal(); });
  for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => showTab(b.dataset.tab));
  $('runBtn').addEventListener('click', run);
  $('useExample').addEventListener('click', () => { $('input').value = $('inputExample').value; $('input').focus(); });
  $('pickFile').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', async () => {
    const file = $('fileInput').files?.[0];
    $('fileInput').value = '';
    if (!file) return;
    const msg = (t, cls = 'muted') => { $('runMsg').className = cls; $('runMsg').textContent = t; };
    try {
      let payload;
      try { payload = JSON.parse($('input').value || '{}'); } catch { throw new Error('Önce girdi kutusundaki JSON\'u düzeltin.'); }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
      const { ref, key } = await window.OtonomFiles.upload(file, state.definition, payload, msg);
      payload[key] = ref;
      $('input').value = JSON.stringify(payload, null, 2);
      msg(`📎 "${file.name}" yüklendi ve "${key}" alanına eklendi. Şimdi ▶ Çalıştır'a basın.`, 'okmsg');
    } catch (e) {
      msg(`Dosya yüklenemedi: ${e.message}`, 'errmsg');
    }
  });
  $('validateBtn').addEventListener('click', () => validateJson($('editor').value, $('editIssues'), $('editMsg')));
  $('saveBtn').addEventListener('click', saveVersion);
  $('approvalsBtn').addEventListener('click', openApprovals);
  $('apClose').addEventListener('click', () => $('apDlg').close());
  $('newClose').addEventListener('click', () => $('newDlg').close());
  $('newValidate').addEventListener('click', async () => {
    const ok = await validateJson($('newJson').value, $('newIssues'), null);
    if (ok) { $('newIssues').hidden = false; $('newIssues').className = 'secret'; $('newIssues').textContent = 'Geçerli ✓'; }
  });
  $('newSave').addEventListener('click', saveNew);
  $('input').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) run(); });

  await refreshHealth();
  try { await loadWorkflows(); } catch (err) { $('workflows').replaceChildren(el('li', { class: 'sub errmsg' }, err.message)); }
  setInterval(refreshHealth, 10000);
});
