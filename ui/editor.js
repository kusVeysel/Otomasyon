// Görsel akış editörü: sürükle-bırak tuval, bağlantılar, özellik paneli, veri seçici ve canlı
// çalıştırma. Akış, motorun anladığı JSON tanımına derlenir (bağlantılar = depends_on); düğüm
// konumları tanımın "ui" alanında saklanır. Tüm metinler textContent ile basılır.
'use strict';
(function () {
  const N = window.OtonomNodes;
  const TRIG = '$trigger'; // tetikleyicinin editördeki kimliği (düğüm kimlikleri "$" ile başlayamaz)
  const NODE_W = 220; // .ed-node genişliği/yüksekliği ile aynı olmalı (style.css)
  const NODE_H = 72;
  const GRID = 10;
  const DND_TYPE = 'application/x-otonom-kind';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SVG_OFF = 50000; // .ed-edges konumu/boyutu ile aynı olmalı (style.css)
  const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
  const NEW_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
  const STATUS_TR = {
    PENDING: 'Bekliyor', QUEUED: 'Sırada', RUNNING: 'Çalışıyor', RETRYING: 'Yeniden deneniyor', WAITING_APPROVAL: 'Onay bekliyor',
    WAITING_SUBWORKFLOW: 'Alt akış bekliyor', COMPENSATING: 'Geri alınıyor', COMPLETED: 'Tamamlandı', FAILED: 'Başarısız',
    CANCELLED: 'İptal edildi', SKIPPED: 'Atlandı',
  };
  const BADGE = { COMPLETED: '✓', FAILED: '✗', SKIPPED: '–', WAITING_APPROVAL: '⏸', RETRYING: '↻', RUNNING: '…', QUEUED: '…', PENDING: '…', CANCELLED: '✗' };

  const $ = (id) => document.getElementById(id);
  let H = null; // app.js yardımcıları: { api, el, onSaved, onClose, openApprovals }
  let ed = null; // açık belge
  let gesture = null; // süren fare/dokunma hareketi
  let pollTimer = null;
  let lastField = null; // veri eklemek için son odaklanılan ifade alanı
  let lastCompiledIds = []; // doğrulama hatalarındaki "nodes.<sıra>" yollarını kimliğe çevirmek için

  // ---- belge modeli -----------------------------------------------------------------------------------

  function blankDoc() {
    return {
      wfId: null,
      version: null,
      name: '',
      description: '',
      enabled: true,
      trigger: { type: 'manual', id: undefined, payload_schema: undefined, cron: '0 8 * * *', timezone: 'Europe/Istanbul', x: 40, y: 200, sample:'{\n  "mesaj": "Merhaba! Siparişim ne zaman gelir?"\n}' },
      vars: {},
      agent_description: undefined,
      nodes: new Map(),
      edges: [], // { from: TRIG | düğüm kimliği, to: düğüm kimliği, branch?: 'yes' | 'no' (Koşul düğümünden) }
      view: { x: 0, y: 0, z: 1 },
      sel: null, // { type: 'node', id } | { type: 'edge', index } | { type: 'trigger' }
      dirty: false,
      issues: [], // { nodeId, key, message }
      run: null, // { execId, status, nodes: { id: { status, output, input, error } }, error }
    };
  }

  const posOf = (id) => (id === TRIG ? ed.trigger : ed.nodes.get(id));
  const exists = (id) => id === TRIG || ed.nodes.has(id);
  const snap = (v) => Math.round(v / GRID) * GRID;
  const nodeRef = (id) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(id) ? `$nodes.${id}` : `$nodes["${id}"]`);

  function newNodeState(id, kind, x, y) {
    return { id, kind, x: snap(x), y: snap(y), values: N.defaultValues(kind), extraParams: {}, extra: {}, settings: { run_if: '', on_error: 'stop', max_attempts: '', timeout_s: '' } };
  }

  function guessSample(def) {
    const keys = new Set();
    for (const m of JSON.stringify(def.nodes).matchAll(/\$trigger\.([A-Za-z_][A-Za-z0-9_]*)/g)) keys.add(m[1]);
    const o = {};
    for (const k of keys) o[k] = '';
    return JSON.stringify(o, null, 2);
  }

  /** Motor tanımını editör belgesine yükler. */
  function load(def) {
    ed.name = def.name || '';
    ed.description = def.description || '';
    ed.vars = def.vars || {};
    ed.agent_description = def.agent_description;
    const ui = def.ui || {};
    ed.trigger.type = def.trigger.type;
    ed.trigger.id = def.trigger.id;
    ed.trigger.payload_schema = def.trigger.payload_schema;
    const sched = def.trigger.schedule;
    if (sched) {
      ed.trigger.cron = sched.cron;
      ed.trigger.timezone = sched.timezone || 'Europe/Istanbul';
    }
    const sample = (sched && sched.payload) || ui.sample_input;
    ed.trigger.sample = sample ? JSON.stringify(sample, null, 2) : guessSample(def);
    ed.nodes = new Map();
    ed.edges = [];
    for (const n of def.nodes) {
      const kind = N.kindOf(n);
      if (!kind) throw new Error(`Editör bu düğüm türünü tanımıyor: ${n.type}`);
      const { values, extraParams } = N.fromParams(kind, n.params || {});
      const { id, type: _type, depends_on: deps, params: _params, run_if: runIf, on_error: onError, timeout_ms: timeoutMs, ...extra } = n;
      const st = newNodeState(id, kind, 0, 0);
      st.values = values;
      st.extraParams = extraParams;
      st.extra = extra; // retry, fallback/compensation, output_schema, name… olduğu gibi korunur
      st.settings = {
        run_if: runIf || '',
        on_error: onError || 'stop',
        max_attempts: extra.retry && extra.retry.max_attempts !== undefined ? String(extra.retry.max_attempts) : '',
        timeout_s: timeoutMs ? String(timeoutMs / 1000) : '',
      };
      ed.nodes.set(id, st);
      for (const d of deps || []) ed.edges.push({ from: d, to: id });
    }
    // Koşul dallarını run_if içinden geri çıkar (compile() ile simetrik).
    const condIds = new Set(def.nodes.filter((n) => n.type === 'condition').map((n) => n.id));
    for (const n of ed.nodes.values()) {
      const condDeps = ed.edges.filter((e) => e.to === n.id && condIds.has(e.from)).map((e) => e.from);
      if (!condDeps.length || !n.settings.run_if) continue;
      const split = splitBranches(n.settings.run_if, condDeps);
      if (!split) continue;
      for (const e of ed.edges) if (e.to === n.id && split.branches[e.from]) e.branch = split.branches[e.from];
      n.settings.run_if = split.user;
    }
    const placed = ui.nodes && [...ed.nodes.keys()].every((id) => ui.nodes[id]);
    if (placed) {
      for (const [id, p] of Object.entries(ui.nodes)) if (ed.nodes.has(id)) Object.assign(ed.nodes.get(id), { x: p.x, y: p.y });
      if (ui.trigger) Object.assign(ed.trigger, ui.trigger);
    } else {
      autoLayout();
    }
  }

  const BRANCH_REF_RE = /^\$nodes(?:\.([A-Za-z_][A-Za-z0-9_]*)|\["([^"]+)"\])\.data\.payload\.(passed|failed)\s*(?:&&\s*|$)/;

  /** "{{ $nodes.k.data.payload.passed && (kullanıcı) }}" → { branches: { k: 'yes' }, user: '{{ kullanıcı }}' } */
  function splitBranches(runIf, condDeps) {
    const m = /^\s*\{\{([\s\S]*)\}\}\s*$/.exec(runIf);
    if (!m) return null;
    let rest = m[1].trim();
    const branches = {};
    let mm;
    while ((mm = BRANCH_REF_RE.exec(rest))) {
      const id = mm[1] || mm[2];
      if (!condDeps.includes(id) || branches[id]) break;
      branches[id] = mm[3] === 'passed' ? 'yes' : 'no';
      rest = rest.slice(mm[0].length).trim();
    }
    if (!Object.keys(branches).length) return null;
    if (rest === '') return { branches, user: '' };
    const p = /^\(([\s\S]*)\)$/.exec(rest);
    return p ? { branches, user: `{{ ${p[1].trim()} }}` } : null;
  }

  /** Konum bilgisi olmayan tanımlar için soldan sağa katmanlı yerleşim. */
  function autoLayout() {
    const depth = new Map();
    const visiting = new Set();
    const depthOf = (id) => {
      if (id === TRIG) return 0;
      if (depth.has(id)) return depth.get(id);
      if (visiting.has(id)) return 1;
      visiting.add(id);
      const deps = ed.edges.filter((e) => e.to === id).map((e) => e.from).filter(exists);
      const d = deps.length ? 1 + Math.max(...deps.map(depthOf)) : 1;
      depth.set(id, d);
      return d;
    };
    const cols = new Map();
    for (const id of ed.nodes.keys()) {
      const d = depthOf(id);
      if (!cols.has(d)) cols.set(d, []);
      cols.get(d).push(id);
    }
    const rows = Math.max(1, ...[...cols.values()].map((c) => c.length));
    const GX = 290;
    const GY = 120;
    ed.trigger.x = 40;
    ed.trigger.y = 40 + ((rows - 1) * GY) / 2;
    for (const [d, ids] of cols) {
      ids.forEach((id, i) => {
        const n = ed.nodes.get(id);
        n.x = 40 + d * GX;
        n.y = snap(40 + i * GY + ((rows - ids.length) * GY) / 2);
      });
    }
  }

  function topoOrder() {
    const ids = [...ed.nodes.keys()];
    const indeg = new Map(ids.map((id) => [id, 0]));
    for (const e of ed.edges) if (e.from !== TRIG && indeg.has(e.to) && ed.nodes.has(e.from)) indeg.set(e.to, indeg.get(e.to) + 1);
    const queue = ids.filter((id) => indeg.get(id) === 0).sort((a, b) => ed.nodes.get(a).y - ed.nodes.get(b).y);
    const out = [];
    while (queue.length) {
      const id = queue.shift();
      out.push(id);
      for (const e of ed.edges) {
        if (e.from !== id || !indeg.has(e.to)) continue;
        indeg.set(e.to, indeg.get(e.to) - 1);
        if (indeg.get(e.to) === 0) queue.push(e.to);
      }
    }
    for (const id of ids) if (!out.includes(id)) out.push(id); // döngü varsa da hepsi yazılsın; motor uyarır
    return out;
  }

  /** Editör belgesini motor tanımına derler. */
  function compile() {
    const errors = [];
    const nodes = [];
    const order = topoOrder();
    for (const id of order) {
      const n = ed.nodes.get(id);
      const { params, errors: fe } = N.toParams(n.kind, n.values, n.extraParams);
      for (const e of fe) errors.push({ nodeId: id, key: e.key, message: e.message });
      const out = { ...n.extra, id, type: N.KINDS[n.kind].type, depends_on: ed.edges.filter((e) => e.to === id).map((e) => e.from), params };
      const s = n.settings;
      const branchConds = ed.edges
        .filter((e) => e.to === id && e.branch && ed.nodes.has(e.from))
        .map((e) => `${nodeRef(e.from)}.data.payload.${e.branch === 'yes' ? 'passed' : 'failed'}`);
      let runIf = s.run_if.trim();
      if (branchConds.length) {
        const m = /^\{\{([\s\S]*)\}\}$/.exec(runIf);
        if (runIf && (!m || m[1].includes('}}') || m[1].includes('{{'))) {
          errors.push({ nodeId: id, key: 'run_if', message: 'Koşul dalına bağlı düğümde ek koşul tek bir {{ … }} ifadesi olmalı.' });
        } else runIf = m ? `{{ ${branchConds.join(' && ')} && (${m[1].trim()}) }}` : `{{ ${branchConds.join(' && ')} }}`;
      }
      if (runIf) out.run_if = runIf;
      out.on_error = s.on_error;
      if (s.on_error !== 'fallback_node') delete out.fallback_node_id;
      if (String(s.max_attempts).trim() !== '') {
        const v = Number(s.max_attempts);
        if (!Number.isInteger(v) || v < 1 || v > 20) errors.push({ nodeId: id, key: '$max_attempts', message: 'Deneme sayısı 1–20 arası bir tam sayı olmalı.' });
        else out.retry = { ...(n.extra.retry || {}), max_attempts: v };
      } else if (n.extra.retry) {
        const { max_attempts: _m, ...rest } = n.extra.retry;
        if (Object.keys(rest).length) out.retry = rest;
        else delete out.retry;
      }
      if (String(s.timeout_s).trim() !== '') {
        const v = Number(String(s.timeout_s).replace(',', '.'));
        if (!Number.isFinite(v) || v < 0.1 || v > 3600) errors.push({ nodeId: id, key: '$timeout_s', message: 'Zaman aşımı 0,1–3600 saniye olmalı.' });
        else out.timeout_ms = Math.round(v * 1000);
      }
      nodes.push(out);
    }
    lastCompiledIds = order;
    if (!ed.name.trim()) errors.push({ nodeId: null, key: null, message: 'Akışa bir ad verin (üstteki kutu).' });
    if (nodes.length === 0) errors.push({ nodeId: null, key: null, message: 'En az bir düğüm ekleyin.' });

    let sample;
    try {
      sample = JSON.parse(ed.trigger.sample.trim() || '{}');
      if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw new Error('bir JSON nesnesi ({ … }) olmalı');
    } catch (e) {
      errors.push({ nodeId: TRIG, key: 'sample', message: `Test verisi geçersiz: ${e.message}` });
      sample = undefined;
    }
    const positions = {};
    for (const n of ed.nodes.values()) positions[n.id] = { x: Math.round(n.x), y: Math.round(n.y) };
    const trigger = { type: ed.trigger.type };
    if (ed.trigger.type === 'schedule') {
      try {
        N.parseCron(ed.trigger.cron);
      } catch (e) {
        errors.push({ nodeId: TRIG, key: 'cron', message: `Zamanlama geçersiz: ${e.message}` });
      }
      trigger.schedule = { cron: ed.trigger.cron.trim(), timezone: ed.trigger.timezone || 'Europe/Istanbul', ...(sample && Object.keys(sample).length ? { payload: sample } : {}) };
    }
    if (ed.trigger.id) trigger.id = ed.trigger.id;
    if (ed.trigger.payload_schema) trigger.payload_schema = ed.trigger.payload_schema;
    const def = {
      name: ed.name.trim(),
      ...(ed.description.trim() ? { description: ed.description.trim() } : {}),
      trigger,
      vars: ed.vars,
      nodes,
      ...(ed.agent_description ? { agent_description: ed.agent_description } : {}),
      ui: {
        trigger: { x: Math.round(ed.trigger.x), y: Math.round(ed.trigger.y) },
        nodes: positions,
        ...(sample && Object.keys(sample).length ? { sample_input: sample } : {}),
      },
    };
    return { def, errors };
  }

  // ---- düzenleme işlemleri ------------------------------------------------------------------------------

  function markDirty() {
    if (!ed.dirty) {
      ed.dirty = true;
      setStatus('Kaydedilmemiş değişiklikler var', 'warnmsg');
    }
  }

  const isBranching = (id) => id !== TRIG && ed.nodes.has(id) && Boolean(N.KINDS[ed.nodes.get(id).kind].branches);

  /** Koşul düğümünden yeni bağlantı: önce boş olan dal (Evet, sonra Hayır). */
  function freeBranch(from) {
    if (!isBranching(from)) return undefined;
    return ed.edges.some((e) => e.from === from && e.branch === 'yes') && !ed.edges.some((e) => e.from === from && e.branch === 'no') ? 'no' : 'yes';
  }

  function addNode(kind, x, y, from) {
    const taken = new Set(ed.nodes.keys());
    const id = N.uniqueId(N.KINDS[kind].idBase, taken);
    ed.nodes.set(id, newNodeState(id, kind, x, y));
    ensureSampleInput(kind);
    if (from && exists(from)) {
      const branch = freeBranch(from);
      ed.edges.push(branch ? { from, to: id, branch } : { from, to: id });
    }
    else if (ed.nodes.size === 1) ed.edges.push({ from: TRIG, to: id }); // ilk düğüm tetikleyiciye bağlanır
    markDirty();
    select({ type: 'node', id });
    renderEdges();
    updateEmptyHint();
  }

  /**
   * Alıcı gibi alanlar varsayılan olarak {{ $trigger.… }} kullanır; karşılıkları tetikleyicinin girdi JSON'unda
   * yoksa eklenir (mevcut değerlere dokunulmaz). JSON bozuksa bir şey yapmaz, kullanıcıyı uyarır.
   */
  function ensureSampleInput(kind) {
    const wanted = N.KINDS[kind].sampleInput;
    if (!wanted) return;
    let sample;
    try {
      sample = JSON.parse(ed.trigger.sample.trim() || '{}');
    } catch {
      flash(`Girdi JSON'u hatalı; şu alanları elle ekleyin: ${Object.keys(wanted).join(', ')}`);
      return;
    }
    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) return;
    const added = Object.keys(wanted).filter((k) => !(k in sample));
    if (!added.length) return;
    for (const k of added) sample[k] = wanted[k];
    ed.trigger.sample = JSON.stringify(sample, null, 2);
    flash(`Tetikleyicinin girdi JSON'una eklendi: ${added.join(', ')}. Değerleri tetikleyiciye tıklayıp düzenleyin.`);
  }

  /** Paletten tıklayınca: seçili düğümün (yoksa son düğümün) arkasına ekle ve bağla. */
  function addNodeAfterSelection(kind) {
    let from = TRIG;
    if (ed.sel && ed.sel.type === 'node') from = ed.sel.id;
    else if (!(ed.sel && ed.sel.type === 'trigger')) {
      const leaves = [...ed.nodes.values()].filter((n) => !ed.edges.some((e) => e.from === n.id));
      if (leaves.length) from = leaves.sort((a, b) => b.x - a.x)[0].id;
    }
    const p = posOf(from);
    const x = p.x + 290;
    let y = p.y + (freeBranch(from) === 'no' ? 110 : 0);
    while ([...ed.nodes.values()].some((n) => Math.abs(n.x - x) < NODE_W && Math.abs(n.y - y) < NODE_H + 20)) y += 110;
    addNode(kind, x, y, from);
    ensureVisible(x, y);
  }

  function reaches(start, goal) {
    const seen = new Set();
    const stack = [start];
    while (stack.length) {
      const id = stack.pop();
      if (id === goal) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const e of ed.edges) if (e.from === id) stack.push(e.to);
    }
    return false;
  }

  function connect(from, to, branch) {
    if (from === to) return flash('Bir düğüm kendisine bağlanamaz.');
    const existing = ed.edges.find((e) => e.from === from && e.to === to);
    if (existing) {
      if (branch && existing.branch !== branch) {
        // Aynı düğümü diğer dala taşımak: Evet ↔ Hayır
        existing.branch = branch;
        markDirty();
        renderEdges();
      }
      return;
    }
    if (reaches(to, from)) return flash('Bu bağlantı bir döngü oluşturur.');
    ed.edges.push(branch ? { from, to, branch } : { from, to });
    markDirty();
    renderEdges();
  }

  function deleteSelection() {
    if (!ed.sel) return;
    if (ed.sel.type === 'edge') ed.edges.splice(ed.sel.index, 1);
    else if (ed.sel.type === 'node') {
      const id = ed.sel.id;
      ed.nodes.delete(id);
      ed.edges = ed.edges.filter((e) => e.from !== id && e.to !== id);
    } else return; // tetikleyici silinemez
    ed.sel = null;
    markDirty();
    renderAll();
  }

  function renameNode(oldId, newId) {
    if (newId === oldId) return null;
    if (!NEW_ID_RE.test(newId)) return 'Kimlik harfle başlamalı; yalnızca İngilizce harf, rakam ve _ içerebilir.';
    if (ed.nodes.has(newId)) return 'Bu kimlik başka bir düğümde kullanılıyor.';
    const rebuilt = new Map();
    for (const [id, n] of ed.nodes) {
      if (id === oldId) {
        n.id = newId;
        rebuilt.set(newId, n);
      } else rebuilt.set(id, n);
    }
    ed.nodes = rebuilt;
    for (const e of ed.edges) {
      if (e.from === oldId) e.from = newId;
      if (e.to === oldId) e.to = newId;
    }
    // Diğer düğümlerdeki {{ $nodes.eski… }} başvurularını da güncelle.
    const esc = oldId.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
    const re = new RegExp(`\\$nodes(?:\\.${esc}(?![A-Za-z0-9_-])|\\["${esc}"\\])`, 'g');
    const swap = (s) => s.replace(re, () => nodeRef(newId));
    for (const n of ed.nodes.values()) {
      for (const k of Object.keys(n.values)) if (typeof n.values[k] === 'string') n.values[k] = swap(n.values[k]);
      n.settings.run_if = swap(n.settings.run_if);
      if (n.extra.fallback_node_id === oldId) n.extra.fallback_node_id = newId;
      if (n.extra.compensation_node_id === oldId) n.extra.compensation_node_id = newId;
    }
    if (ed.run && ed.run.nodes[oldId]) {
      ed.run.nodes[newId] = ed.run.nodes[oldId];
      delete ed.run.nodes[oldId];
    }
    ed.sel = { type: 'node', id: newId };
    markDirty();
    renderAll();
    return null;
  }

  /** Seçili düğüme veri sağlayan (yukarı akıştaki) düğümler, yakından uzağa. */
  function ancestors(id) {
    const out = [];
    const seen = new Set();
    let frontier = [id];
    while (frontier.length) {
      const next = [];
      for (const cur of frontier) {
        for (const e of ed.edges) {
          if (e.to !== cur || e.from === TRIG || seen.has(e.from) || !ed.nodes.has(e.from)) continue;
          seen.add(e.from);
          out.push(e.from);
          next.push(e.from);
        }
      }
      frontier = next;
    }
    return out;
  }

  // ---- görünüm ----------------------------------------------------------------------------------------

  function applyView() {
    const v = ed.view;
    $('edWorld').style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.z})`;
    const c = $('edCanvas');
    c.style.backgroundPosition = `${v.x}px ${v.y}px`;
    c.style.backgroundSize = `${20 * v.z}px ${20 * v.z}px`;
    $('edZoomLabel').textContent = `${Math.round(v.z * 100)}%`;
  }

  function toWorld(clientX, clientY) {
    const r = $('edCanvas').getBoundingClientRect();
    return { x: (clientX - r.left - ed.view.x) / ed.view.z, y: (clientY - r.top - ed.view.y) / ed.view.z };
  }

  function zoomAt(factor, clientX, clientY) {
    const r = $('edCanvas').getBoundingClientRect();
    const px = clientX - r.left;
    const py = clientY - r.top;
    const z = Math.min(2, Math.max(0.25, ed.view.z * factor));
    const wx = (px - ed.view.x) / ed.view.z;
    const wy = (py - ed.view.y) / ed.view.z;
    ed.view = { x: px - wx * z, y: py - wy * z, z };
    applyView();
  }

  function fit() {
    const r = $('edCanvas').getBoundingClientRect();
    if (r.width === 0) return;
    const pts = [ed.trigger, ...ed.nodes.values()];
    const minX = Math.min(...pts.map((p) => p.x));
    const minY = Math.min(...pts.map((p) => p.y));
    const maxX = Math.max(...pts.map((p) => p.x + NODE_W));
    const maxY = Math.max(...pts.map((p) => p.y + NODE_H));
    const pad = 60;
    const z = Math.min(1.1, Math.max(0.3, Math.min((r.width - pad * 2) / (maxX - minX), (r.height - pad * 2) / (maxY - minY))));
    ed.view = { z, x: (r.width - (maxX - minX) * z) / 2 - minX * z, y: (r.height - (maxY - minY) * z) / 2 - minY * z };
    applyView();
  }

  function ensureVisible(x, y) {
    const r = $('edCanvas').getBoundingClientRect();
    const sx = x * ed.view.z + ed.view.x;
    const sy = y * ed.view.z + ed.view.y;
    if (sx < 20 || sy < 20 || sx + NODE_W * ed.view.z > r.width - 20 || sy + NODE_H * ed.view.z > r.height - 20) fit();
  }

  // ---- çizim ------------------------------------------------------------------------------------------

  function svgEl(tag, attrs) {
    const n = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  }

  function portPos(id, side, branch) {
    const p = posOf(id);
    const frac = side === 'out' && branch && isBranching(id) ? (branch === 'yes' ? 0.3 : 0.7) : 0.5;
    return { x: p.x + (side === 'out' ? NODE_W : 0), y: p.y + NODE_H * frac };
  }

  function curve(a, b) {
    const dx = Math.max(50, Math.abs(b.x - a.x) / 2);
    return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
  }

  function runStatus(id) {
    if (!ed.run) return null;
    if (id === TRIG) return ed.run.status ? 'COMPLETED' : null;
    return ed.run.nodes[id] ? ed.run.nodes[id].status : null;
  }

  function cardFor(id) {
    const isTrig = id === TRIG;
    let icon;
    let color;
    let title;
    let sub;
    if (isTrig) {
      const t = ed.trigger.type;
      icon = t === 'webhook' ? '⇢' : t === 'schedule' ? '⏰' : '▶';
      color = t === 'schedule' ? '#0d9488' : '#64748b';
      title = t === 'webhook' ? 'Webhook' : t === 'schedule' ? 'Zamanlayıcı' : 'Manuel başlatma';
      sub = t === 'schedule' ? `${N.describeCron(ed.trigger.cron)}${ed.enabled ? '' : ' · durduruldu'}` : 'Tetikleyici';
    } else {
      const n = ed.nodes.get(id);
      const k = N.KINDS[n.kind];
      icon = k.icon;
      color = k.color;
      title = k.label;
      const model = n.values.model ? ` · ${n.values.model}` : '';
      sub = `${id}${model}`;
    }
    const st = runStatus(id);
    const issue = ed.issues.some((i) => i.nodeId === id);
    const selected = ed.sel && ((isTrig && ed.sel.type === 'trigger') || (ed.sel.type === 'node' && ed.sel.id === id));
    const iconEl = H.el('div', { class: 'ed-icon' }, icon);
    iconEl.style.background = color;
    const card = H.el(
      'div',
      { class: `ed-node${isTrig ? ' trigger' : ''}${selected ? ' sel' : ''}${issue ? ' has-issue' : ''}${st ? ` st-${st}` : ''}`, 'data-id': id },
      isTrig ? null : H.el('div', { class: 'ed-port in', title: 'Giriş' }),
      iconEl,
      H.el('div', { class: 'ed-node-text' }, H.el('div', { class: 'ed-node-title' }, title), H.el('div', { class: 'ed-node-sub' }, sub)),
      ...(isBranching(id)
        ? [
            H.el('div', { class: 'ed-port out yes', 'data-branch': 'yes', title: 'Evet: koşul sağlanınca çalışacak düğüme sürükleyin' }),
            H.el('div', { class: 'ed-port-label yes' }, 'Evet'),
            H.el('div', { class: 'ed-port out no', 'data-branch': 'no', title: 'Hayır: koşul sağlanmayınca çalışacak düğüme sürükleyin' }),
            H.el('div', { class: 'ed-port-label no' }, 'Hayır'),
          ]
        : [H.el('div', { class: 'ed-port out', title: 'Bağlamak için sürükleyip başka bir düğüme bırakın' })]),
      st ? H.el('div', { class: `ed-badge st-${st}`, title: STATUS_TR[st] || st }, BADGE[st] || '•') : null,
    );
    const p = posOf(id);
    card.style.left = `${p.x}px`;
    card.style.top = `${p.y}px`;
    return card;
  }

  function renderNodes() {
    $('edNodes').replaceChildren(cardFor(TRIG), ...[...ed.nodes.keys()].map(cardFor));
  }

  function moveCard(id) {
    const card = $('edNodes').querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!card) return;
    const p = posOf(id);
    card.style.left = `${p.x}px`;
    card.style.top = `${p.y}px`;
  }

  function renderEdges() {
    const els = [];
    ed.edges.forEach((e, i) => {
      if (!exists(e.from) || !exists(e.to)) return;
      const d = curve(portPos(e.from, 'out', e.branch), portPos(e.to, 'in'));
      const sel = ed.sel && ed.sel.type === 'edge' && ed.sel.index === i;
      const flowed = runStatus(e.from) === 'COMPLETED' && runStatus(e.to) && runStatus(e.to) !== 'SKIPPED';
      els.push(svgEl('path', { d, class: `ed-edge${e.branch ? ` br-${e.branch}` : ''}${sel ? ' sel' : ''}${flowed ? ' flow' : ''}` }));
      els.push(svgEl('path', { d, class: 'ed-edge-hit', 'data-edge': i }));
    });
    if (gesture && gesture.kind === 'link' && gesture.to) els.push(svgEl('path', { d: curve(portPos(gesture.from, 'out', gesture.branch), gesture.to), class: 'ed-edge temp' }));
    // SVG büyük bir alan kaplar ve dünyayı ortasına taşır: taşan çizimlerin tıklanabilirliğine güvenmeyiz.
    const g = svgEl('g', { transform: `translate(${SVG_OFF} ${SVG_OFF})` });
    g.append(...els);
    $('edEdges').replaceChildren(g);
    // Seçili bağlantının ortasında "sil" düğmesi
    const del = $('edEdgeDel');
    const e = ed.sel && ed.sel.type === 'edge' ? ed.edges[ed.sel.index] : null;
    if (e && exists(e.from) && exists(e.to)) {
      const a = portPos(e.from, 'out', e.branch);
      const b = portPos(e.to, 'in');
      del.style.left = `${(a.x + b.x) / 2}px`;
      del.style.top = `${(a.y + b.y) / 2}px`;
      del.hidden = false;
    } else del.hidden = true;
  }

  function updateEmptyHint() {
    $('edHint').hidden = ed.nodes.size > 0;
  }

  function renderAll() {
    renderNodes();
    renderEdges();
    renderProps();
    renderIssues();
    applyView();
    updateEmptyHint();
  }

  function select(sel) {
    ed.sel = sel;
    renderNodes();
    renderEdges();
    renderProps();
  }

  // ---- durum / uyarı -------------------------------------------------------------------------------------

  function setStatus(text, cls = 'muted') {
    $('edStatus').textContent = text;
    $('edStatus').className = `ed-status ${cls}`;
  }

  let flashTimer = null;
  function flash(text) {
    const box = $('edFlash');
    box.textContent = text;
    box.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      box.hidden = true;
    }, 2600);
  }

  const ISSUE_TR = [
    [/orphan node: "[^"]+" has no inbound edge/, 'Bu düğüme hiçbir bağlantı gelmiyor. Tetikleyiciden ya da başka bir düğümden buna bağlantı çizin.'],
    [/orphan node: "[^"]+" is not reachable/, 'Bu düğüme tetikleyiciden ulaşılamıyor.'],
    [/cycle detected/, 'Döngü var: düğümler dairesel bağlanmış.'],
    [/references "([^"]+)" which is not an upstream dependency/, 'Bu düğüm "$1" düğümünün verisini kullanıyor ama ondan sonra gelmiyor. Önce $1 → bu düğüm bağlantısını çizin.'],
    [/a credential is required/, 'Kimlik bilgisi seçilmedi.'],
    [/reference to unknown node "([^"]+)"/, 'Var olmayan bir düğüme başvuru: $1'],
    [/temperature is not supported by the Claude API/, 'Claude API sıcaklık ayarını kabul etmiyor.'],
    [/text or html is required/, 'İleti metni boş.'],
    [/\$secrets may only be used in/, 'Gizli değerler ({{ $secrets… }}) bu alanda kullanılamaz.'],
    [/Unknown identifier/, 'İfade hatası: yalnızca $trigger, $nodes, $vars kullanılabilir.'],
  ];
  function trIssue(message) {
    for (const [re, tr] of ISSUE_TR) {
      const m = re.exec(message);
      if (m) return tr.replace(/\$(\d)/g, (_, i) => m[Number(i)] || '');
    }
    return message;
  }

  /** Motor doğrulama yolunu ("nodes.<id|sıra>.params.<alan>…") düğüme ve alana çevirir. */
  function mapIssue(issue) {
    const path = issue.path || '';
    const m = /^nodes\.([^.]+)(?:\.(?:params\.([^.]+)|(run_if)))?/.exec(path);
    let nodeId = null;
    if (m) nodeId = /^\d+$/.test(m[1]) ? lastCompiledIds[Number(m[1])] || null : m[1];
    if (/^ui\.sample_input/.test(path)) nodeId = TRIG;
    const key = m ? m[2] || m[3] || null : null;
    return { nodeId, key, message: trIssue(issue.message), raw: `${path}: ${issue.message}` };
  }

  function renderIssues() {
    const box = $('edIssues');
    if (!ed.issues.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.replaceChildren(
      H.el('div', { class: 'ed-issues-head' }, `${ed.issues.length} sorun`, H.el('button', { class: 'ghost small', onclick: () => { ed.issues = []; renderAll(); } }, 'Gizle')),
      ...ed.issues.map((i) =>
        H.el('div', {
          class: 'ed-issue',
          title: i.raw || '',
          onclick: () => {
            if (i.nodeId === TRIG) select({ type: 'trigger' });
            else if (i.nodeId && ed.nodes.has(i.nodeId)) select({ type: 'node', id: i.nodeId });
          },
        }, i.nodeId ? H.el('b', {}, i.nodeId === TRIG ? 'Tetikleyici: ' : `${i.nodeId}: `) : null, i.message)),
    );
  }

  // ---- özellik paneli ---------------------------------------------------------------------------------

  function section(title, ...children) {
    return H.el('div', { class: 'ed-section' }, H.el('div', { class: 'ed-section-title' }, title), ...children);
  }

  function fieldIssue(nodeId, key) {
    const list = ed.issues.filter((i) => i.nodeId === nodeId && i.key === key);
    return list.length ? H.el('div', { class: 'ed-field-err' }, list.map((i) => i.message).join(' ')) : null;
  }

  function trackExpr(ctrl) {
    ctrl.classList.add('expr');
    ctrl.addEventListener('focus', () => {
      lastField = ctrl;
    });
  }

  function textControl(type, value, opts, onInput) {
    const multi = type === 'textarea' || type === 'code' || type === 'json' || type === 'value';
    const ctrl = multi
      ? H.el('textarea', { rows: opts.rows || 3, spellcheck: 'false', placeholder: opts.placeholder || '', class: type === 'code' || type === 'json' ? 'mono' : '' })
      : H.el('input', { type: 'text', spellcheck: 'false', placeholder: opts.placeholder || '', autocomplete: 'off' });
    ctrl.value = value == null ? '' : String(value);
    ctrl.addEventListener('input', () => onInput(ctrl.value));
    if (opts.expr) trackExpr(ctrl);
    return ctrl;
  }

  function credentialControl(n, f, set) {
    const sel = H.el('select', {}, H.el('option', { value: '' }, '— seçin —'));
    const current = n.values[f.key];
    // Kimlik bilgisi türü sabit ya da diğer alanlara bağlı olabilir (örn. Görsel Anlama'da seçilen sağlayıcı).
    const credType = typeof f.credType === 'function' ? f.credType(n.values) : f.credType;
    const fill = (items) => {
      const opts = items.filter((c) => c.type === credType || c.name === current).map((c) => H.el('option', { value: c.name }, c.type === credType ? c.name : `${c.name} (${c.type})`));
      if (current && !items.some((c) => c.name === current)) opts.push(H.el('option', { value: current }, `${current} (bulunamadı)`));
      sel.replaceChildren(H.el('option', { value: '' }, opts.length ? '— seçin —' : '— önce "+ Yeni" ile ekleyin —'), ...opts);
      sel.value = current || '';
    };
    window.OtonomCredentials.list().then(fill, () => fill([]));
    sel.addEventListener('change', () => set(sel.value));
    const add = H.el('button', {
      class: 'ghost small',
      onclick: () =>
        window.OtonomCredentials.open(credType, (saved) => {
          if (saved) {
            n.values[f.key] = saved;
            markDirty();
          }
          renderProps();
        }),
    }, '+ Yeni');
    return H.el('div', { class: 'ed-inline' }, sel, add);
  }

  function fieldControl(n, f) {
    const v = n.values[f.key];
    const set = (val, rerender) => {
      n.values[f.key] = val;
      markDirty();
      if (f.key === 'model') renderNodes();
      if (rerender) renderProps();
    };
    let ctrl;
    switch (f.type) {
      case 'checkbox': {
        const box = H.el('input', { type: 'checkbox' });
        box.checked = Boolean(v);
        box.addEventListener('change', () => set(box.checked, true));
        return H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-check' }, box, ` ${f.label}`), f.help ? H.el('div', { class: 'ed-help' }, f.help) : null, fieldIssue(n.id, f.key));
      }
      case 'select': {
        ctrl = H.el('select', {}, ...f.options.map((o) => H.el('option', { value: o.value }, o.label)));
        ctrl.value = v || (f.default ?? '');
        ctrl.addEventListener('change', () => set(ctrl.value, true));
        break;
      }
      case 'multi': {
        const chosen = new Set(Array.isArray(v) ? v : []);
        ctrl = H.el('div', { class: 'ed-multi' }, ...f.options.map((o) => {
          const box = H.el('input', { type: 'checkbox' });
          box.checked = chosen.has(o.value);
          box.addEventListener('change', () => {
            if (box.checked) chosen.add(o.value);
            else chosen.delete(o.value);
            set([...chosen]);
          });
          return H.el('label', { class: 'ed-check' }, box, ` ${o.label}`);
        }));
        break;
      }
      case 'credential':
        ctrl = credentialControl(n, f, (val) => set(val));
        break;
      default: {
        ctrl = textControl(f.type, v, f, (val) => set(val));
        if (f.suggestions && f.suggestions.length) {
          const listId = `dl-${n.id}-${f.key}`;
          ctrl.setAttribute('list', listId);
          return H.el('div', { class: 'ed-field' },
            H.el('label', { class: 'ed-label' }, f.label, f.required ? H.el('span', { class: 'req' }, ' *') : null),
            ctrl, H.el('datalist', { id: listId }, ...f.suggestions.map((s) => H.el('option', { value: s }))),
            f.help ? H.el('div', { class: 'ed-help' }, f.help) : null, fieldIssue(n.id, f.key));
        }
      }
    }
    return H.el('div', { class: 'ed-field' },
      H.el('label', { class: 'ed-label' }, f.label, f.required ? H.el('span', { class: 'req' }, ' *') : null),
      ctrl, f.help ? H.el('div', { class: 'ed-help' }, f.help) : null, fieldIssue(n.id, f.key));
  }

  function insertAtCursor(text) {
    if (lastField && document.body.contains(lastField)) {
      const f = lastField;
      const start = f.selectionStart ?? f.value.length;
      const end = f.selectionEnd ?? f.value.length;
      f.value = f.value.slice(0, start) + text + f.value.slice(end);
      f.selectionStart = f.selectionEnd = start + text.length;
      f.dispatchEvent(new Event('input'));
      f.focus();
      return;
    }
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => flash('Panoya kopyalandı; bir alana yapıştırın.'), () => flash(text));
    else flash(text);
  }

  function preview(v) {
    if (v === undefined) return '';
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return s.length > 160 ? `${s.slice(0, 160)}…` : s;
  }

  function chip(expr, label, value) {
    const text = `{{ ${expr} }}`;
    const pv = preview(value);
    return H.el('button', { class: 'ed-chip', title: pv ? `${text}\nSon değer: ${pv}` : text, onclick: () => insertAtCursor(text) }, label);
  }

  function variablesSection(n) {
    let sample = {};
    try {
      sample = JSON.parse(ed.trigger.sample || '{}') || {};
    } catch {
      /* geçersiz örnek: yalnızca $trigger */
    }
    const groups = [];
    const trig = [chip('$trigger', 'tüm veri', sample)];
    if (sample && typeof sample === 'object' && !Array.isArray(sample)) for (const k of Object.keys(sample)) trig.push(chip(`$trigger.${k}`, k, sample[k]));
    groups.push(H.el('div', { class: 'ed-var-group' }, H.el('div', { class: 'ed-var-title' }, 'Tetikleyici'), ...trig));
    for (const aid of ancestors(n.id)) {
      const a = ed.nodes.get(aid);
      const base = `${nodeRef(aid)}.data.payload`;
      const last = ed.run && ed.run.nodes[aid] ? ed.run.nodes[aid].output : undefined;
      const list = [chip(base, 'tüm çıktı', last)];
      for (const o of N.outputsOf(a.kind, a.values)) list.push(chip(`${base}.${o.path}`, o.label, last && typeof last === 'object' ? last[o.path] : undefined));
      groups.push(H.el('div', { class: 'ed-var-group' }, H.el('div', { class: 'ed-var-title' }, `${N.KINDS[a.kind].label} · ${aid}`), ...list));
    }
    return section(
      'Kullanılabilir veriler',
      H.el('div', { class: 'ed-help' }, 'Bir metin alanına tıklayın, sonra buradan seçin: {{ … }} ifadesi imlecin olduğu yere eklenir. Bir düğümün verisini kullanmak için o düğümden buraya bağlantı olmalı.'),
      ...groups,
    );
  }

  function pretty(v) {
    let s = JSON.stringify(v, null, 2);
    if (s === undefined) s = String(v);
    return H.el('pre', { class: 'json ed-json' }, s.length > 6000 ? `${s.slice(0, 6000)}\n…` : s);
  }

  function lastRunSection(id) {
    const r = ed.run && ed.run.nodes[id];
    if (!r) return null;
    return section(
      'Son çalıştırma',
      H.el('div', { class: 'ed-inline' }, H.el('span', { class: `status s-${r.status}` }, STATUS_TR[r.status] || r.status), r.attempt > 1 ? H.el('span', { class: 'muted small' }, `deneme ${r.attempt}`) : null),
      r.error ? H.el('p', { class: 'errmsg' }, `${r.error.code}: ${r.error.message}`) : null,
      r.output !== null && r.output !== undefined ? H.el('div', {}, H.el('div', { class: 'ed-help' }, 'Çıktı'), pretty(r.output)) : null,
      r.input ? H.el('details', {}, H.el('summary', {}, 'Girdi'), pretty(r.input)) : null,
    );
  }

  function workflowProps() {
    const desc = textControl('textarea', ed.description, { rows: 2, placeholder: 'Bu akış ne yapar? (isteğe bağlı)' }, (v) => {
      ed.description = v;
      markDirty();
    });
    return [
      H.el('h3', {}, 'Akış'),
      H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Açıklama'), desc),
      section(
        'Nasıl kullanılır?',
        H.el('ol', { class: 'ed-howto' },
          H.el('li', {}, 'Soldaki listeden bir düğümü tuvale sürükleyin. Tıklarsanız seçili düğümün arkasına eklenir ve bağlanır.'),
          H.el('li', {}, 'Bağlamak için bir düğümün sağındaki noktadan sürükleyip diğer düğümün üstüne bırakın.'),
          H.el('li', {}, 'Bir düğüme tıklayın; ayarları burada görünür. Önceki adımların verisini "Kullanılabilir veriler" listesinden ekleyin.'),
          H.el('li', {}, 'Tetikleyiciye tıklayıp test verisini yazın, sonra ▶ Çalıştır. Her düğümün sonucu üzerinde görünür.'),
        ),
        H.el('div', { class: 'ed-help' }, 'Kısayollar: Delete = seçileni sil · Ctrl+S = kaydet · fare tekerleği = yakınlaştır · boş alanı sürükle = kaydır · Esc = seçimi bırak'),
      ),
      section('Kimlik bilgileri', H.el('div', { class: 'ed-help' }, 'ChatGPT, Gemini, Claude, Gmail ve WhatsApp düğümleri için API anahtarlarınızı buradan ekleyin. Değerler kasada şifreli saklanır.'),
        H.el('button', { onclick: () => window.OtonomCredentials.open() }, '🔑 Kimlik bilgilerini yönet')),
    ];
  }

  function triggerProps() {
    const type = H.el('select', {},
      H.el('option', { value: 'manual' }, 'Manuel — ▶ Çalıştır düğmesiyle'),
      H.el('option', { value: 'schedule' }, 'Zamanlayıcı — belirli saatlerde kendiliğinden'),
      H.el('option', { value: 'webhook' }, 'Webhook — dış sistemler HTTP POST ile başlatır'));
    type.value = ed.trigger.type;
    type.addEventListener('change', () => {
      ed.trigger.type = type.value;
      markDirty();
      renderNodes();
      renderProps();
      renderPalette();
    });
    const sample = textControl('json', ed.trigger.sample, { rows: 8 }, (v) => {
      ed.trigger.sample = v;
      markDirty();
    });
    const webhook = ed.trigger.type === 'webhook'
      ? section('Webhook',
          H.el('div', { class: 'ed-help' }, ed.wfId
            ? 'Adres ve imza anahtarı yalnızca oluşturulurken bir kez gösterilir. Yenisini oluşturursanız eskisi geçersiz olur.'
            : 'Akışı kaydettiğinizde webhook adresi ve imza anahtarı bir kez gösterilecek.'),
          ed.wfId ? H.el('button', {
            onclick: async () => {
              if (ed.dirty && !(await save())) return;
              if (!confirm('Yeni bir webhook imza anahtarı oluşturulsun mu? Varsa eskisi geçersiz olur.')) return;
              try {
                const r = await H.api('POST', `/v1/workflows/${ed.wfId}/webhook-secret`);
                showWebhook(r.webhook);
              } catch (err) {
                flash(err.message);
              }
            },
          }, 'Webhook adresi ve anahtar oluştur') : null)
      : null;
    const isSched = ed.trigger.type === 'schedule';
    // 📎 Dosya seç: PDF / fotoğrafı yükler, dönen dosya://… başvurusunu test verisindeki alana yazar.
    const fileInput = H.el('input', { type: 'file', accept: '.pdf,application/pdf,image/png,image/jpeg,image/gif,image/webp', hidden: true });
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      try {
        let payload;
        try { payload = JSON.parse(ed.trigger.sample.trim() || '{}'); } catch { throw new Error('önce test verisindeki JSON hatasını düzeltin'); }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
        const def = { nodes: [...ed.nodes.values()].map((n) => ({ type: N.KINDS[n.kind]?.type, params: n.values })) };
        const { ref, key } = await window.OtonomFiles.upload(file, def, payload, (t) => setStatus(t));
        payload[key] = ref;
        ed.trigger.sample = JSON.stringify(payload, null, 2);
        markDirty();
        renderProps();
        setStatus(`📎 "${file.name}" yüklendi ve "${key}" alanına eklendi.`, 'okmsg');
      } catch (err) {
        setStatus(`Dosya yüklenemedi: ${err.message}`, 'errmsg');
      }
    });
    return [
      H.el('div', { class: 'ed-props-head' }, H.el('div', { class: 'ed-icon' }, isSched ? '⏰' : '▶'), H.el('div', {}, H.el('h3', {}, 'Tetikleyici'), H.el('div', { class: 'muted small' }, 'Akış buradan başlar.'))),
      H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Başlatma şekli'), type),
      isSched ? scheduleSection() : null,
      H.el('div', { class: 'ed-field' },
        H.el('label', { class: 'ed-label' }, isSched ? 'Her çalıştırmada verilecek veri (JSON)' : 'Test verisi (JSON)'),
        sample,
        H.el('div', {}, H.el('button', { class: 'ghost small', title: 'Bilgisayarınızdan bir PDF ya da fotoğraf seçin; test verisindeki ilgili alana eklenir', onclick: () => fileInput.click() }, '📎 Dosya seç'), fileInput),
        H.el('div', { class: 'ed-help' }, isSched
          ? 'Zamanlanmış her çalıştırma ve ▶ Çalıştır bu veriyle başlar. Düğümler alanları {{ $trigger.alan }} olarak okur.'
          : '▶ Çalıştır bu veriyle başlatır. Düğümler bu alanları {{ $trigger.alan }} olarak okur.'),
        fieldIssue(TRIG, 'sample')),
      webhook,
    ];
  }

  function fmtWhen(d) {
    return d ? d.toLocaleString('tr-TR', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : 'hesaplanamadı';
  }

  /** Zamanlayıcı ayarları: sıklık + saat/gün, ya da özel cron. */
  function scheduleSection() {
    const f = N.cronToForm(ed.trigger.cron);
    const update = (patch, rerender = true) => {
      const next = { ...N.cronToForm(ed.trigger.cron), ...patch };
      ed.trigger.cron = N.formToCron(next);
      markDirty();
      renderNodes();
      if (rerender) renderProps();
    };
    const mode = H.el('select', {}, ...N.SCHEDULE_MODES.map((m) => H.el('option', { value: m.value }, m.label)));
    mode.value = f.mode;
    mode.addEventListener('change', () => {
      // Özel moda geçerken mevcut ifade korunur; diğerlerinde varsayılanlar kullanılır.
      if (mode.value === 'custom') update({ mode: 'custom', cron: ed.trigger.cron });
      else update({ mode: mode.value });
    });
    const rows = [H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Ne sıklıkla?'), mode)];
    const timeInput = () => {
      const t = H.el('input', { type: 'time', step: 60 });
      t.value = f.time;
      t.addEventListener('change', () => t.value && update({ time: t.value }, false));
      t.addEventListener('blur', () => renderProps());
      return H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Saat'), t);
    };
    if (f.mode === 'weekly') {
      const wd = H.el('select', {}, ...N.WEEKDAY_NAMES.map((n, i) => H.el('option', { value: String(i) }, n)));
      wd.value = String(f.weekday);
      wd.addEventListener('change', () => update({ weekday: Number(wd.value) }));
      rows.push(H.el('div', { class: 'ed-grid2' }, H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Gün'), wd), timeInput()));
    } else if (f.mode === 'monthly') {
      const md = H.el('select', {}, ...Array.from({ length: 28 }, (_, i) => H.el('option', { value: String(i + 1) }, `${i + 1}.`)));
      md.value = String(Math.min(f.monthday, 28));
      md.addEventListener('change', () => update({ monthday: Number(md.value) }));
      rows.push(H.el('div', { class: 'ed-grid2' }, H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Ayın günü'), md), timeInput()));
    } else if (f.mode === 'hourly') {
      const mi = H.el('select', {}, ...[0, 5, 10, 15, 20, 30, 45].map((m) => H.el('option', { value: String(m) }, `:${String(m).padStart(2, '0')}`)));
      mi.value = String(f.minute);
      mi.addEventListener('change', () => update({ minute: Number(mi.value) }));
      rows.push(H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Saatin kaçıncı dakikası'), mi));
    } else if (f.mode === 'minutes') {
      const ev = H.el('select', {}, ...[5, 10, 15, 20, 30].map((m) => H.el('option', { value: String(m) }, `${m} dakikada bir`)));
      ev.value = String([5, 10, 15, 20, 30].includes(f.every) ? f.every : 15);
      ev.addEventListener('change', () => update({ every: Number(ev.value) }));
      rows.push(H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Aralık'), ev));
    } else if (f.mode === 'custom') {
      const c = textControl('text', ed.trigger.cron, { placeholder: '0 8 * * 1-5' }, (v) => {
        ed.trigger.cron = v;
        markDirty();
        renderNodes();
      });
      c.classList.add('mono');
      c.addEventListener('change', () => renderProps());
      rows.push(H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Cron ifadesi'), c,
        H.el('div', { class: 'ed-help' }, 'dakika saat ayın-günü ay haftanın-günü. Örn: "0 8 * * 1-5" = hafta içi 08:00, "*/30 9-18 * * *" = 09–18 arası yarım saatte bir.')));
    } else {
      rows.push(timeInput());
    }
    const tz = textControl('text', ed.trigger.timezone, { placeholder: 'Europe/Istanbul' }, (v) => {
      ed.trigger.timezone = v.trim();
      markDirty();
    });
    tz.addEventListener('change', () => renderProps());
    rows.push(H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Saat dilimi'), tz));
    let next = null;
    let err = null;
    try {
      N.parseCron(ed.trigger.cron);
      next = N.nextCronRun(ed.trigger.cron, ed.trigger.timezone, new Date());
    } catch (e) {
      err = e.message;
    }
    rows.push(H.el('div', { class: 'ed-sched-info' },
      err ? H.el('div', { class: 'ed-field-err' }, `Zamanlama geçersiz: ${err}`) : H.el('div', {}, H.el('b', {}, N.describeCron(ed.trigger.cron)), ' · sonraki: ', fmtWhen(next)),
      H.el('div', { class: ed.enabled ? 'okmsg small' : 'warnmsg small' }, !ed.wfId
        ? 'Kaydettiğiniz anda zamanlayıcı çalışmaya başlar. Durdurmak için üstteki ⏸ düğmesini kullanın.'
        : ed.enabled ? 'Zamanlayıcı açık.' : 'Akış durduruldu: zamanında çalışmaz. Üstteki ▶ Etkinleştir ile açın.'),
      fieldIssue(TRIG, 'cron')));
    return section('Zamanlama', ...rows);
  }

  function nodeProps(n) {
    const k = N.KINDS[n.kind];
    const iconEl = H.el('div', { class: 'ed-icon' }, k.icon);
    iconEl.style.background = k.color;
    const s = n.settings;

    const idInput = H.el('input', { type: 'text', spellcheck: 'false' });
    idInput.value = n.id;
    const idMsg = H.el('div', { class: 'ed-field-err' });
    idInput.addEventListener('change', () => {
      const err = renameNode(n.id, idInput.value.trim());
      if (err) {
        idMsg.textContent = err;
        idInput.value = n.id;
      }
    });
    const runIf = textControl('text', s.run_if, { expr: true, placeholder: 'boş = her zaman çalışır' }, (v) => {
      s.run_if = v;
      markDirty();
    });
    const onError = H.el('select', {},
      H.el('option', { value: 'stop' }, 'Akışı durdur'),
      H.el('option', { value: 'continue' }, 'Devam et (hata çıktı olur)'),
      s.on_error === 'fallback_node' ? H.el('option', { value: 'fallback_node' }, `Yedek düğüm: ${n.extra.fallback_node_id || '?'}`) : null);
    onError.value = s.on_error;
    onError.addEventListener('change', () => {
      s.on_error = onError.value;
      markDirty();
    });
    const attempts = textControl('text', s.max_attempts, { placeholder: '3' }, (v) => {
      s.max_attempts = v;
      markDirty();
    });
    const timeout = textControl('text', s.timeout_s, { placeholder: 'varsayılan' }, (v) => {
      s.timeout_s = v;
      markDirty();
    });

    return [
      H.el('div', { class: 'ed-props-head' }, iconEl, H.el('div', {}, H.el('h3', {}, k.label), H.el('div', { class: 'muted small' }, k.desc))),
      ...k.fields.filter((f) => N.isVisible(f, n.values)).map((f) => fieldControl(n, f)),
      section('Ayarlar',
        H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Düğüm kimliği'), idInput, H.el('div', { class: 'ed-help' }, 'Diğer düğümler bu adla başvurur; değiştirirseniz başvurular da güncellenir.'), idMsg),
        H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Koşul (yalnızca şu doğruysa çalış)'), runIf, H.el('div', { class: 'ed-help' }, 'Örn: {{ $nodes.onay.data.payload.approved }} — yanlışsa düğüm atlanır.'), fieldIssue(n.id, 'run_if')),
        H.el('div', { class: 'ed-grid2' },
          H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Hata olursa'), onError),
          H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Deneme sayısı'), attempts, fieldIssue(n.id, '$max_attempts'))),
        H.el('div', { class: 'ed-field' }, H.el('label', { class: 'ed-label' }, 'Zaman aşımı (saniye)'), timeout, fieldIssue(n.id, '$timeout_s'))),
      variablesSection(n),
      lastRunSection(n.id),
      H.el('div', { class: 'row' }, H.el('button', { class: 'ghost danger', onclick: deleteSelection }, 'Düğümü sil')),
    ];
  }

  function edgeProps() {
    const e = ed.edges[ed.sel.index];
    if (!e) return workflowProps();
    const name = (id) => (id === TRIG ? 'Tetikleyici' : `${N.KINDS[ed.nodes.get(id).kind].label} (${id})`);
    return [
      H.el('h3', {}, 'Bağlantı'),
      H.el('p', {}, `${name(e.from)} → ${name(e.to)}`),
      e.branch
        ? H.el('div', { class: 'ed-field' },
            H.el('label', { class: 'ed-label' }, 'Hangi dal?'),
            (() => {
              const sel = H.el('select', {}, H.el('option', { value: 'yes' }, 'Evet — koşul sağlanınca'), H.el('option', { value: 'no' }, 'Hayır — koşul sağlanmayınca'));
              sel.value = e.branch;
              sel.addEventListener('change', () => {
                e.branch = sel.value;
                markDirty();
                renderEdges();
              });
              return sel;
            })(),
            H.el('div', { class: 'ed-help' }, 'Diğer daldaki düğümler bu çalıştırmada atlanır (Atlandı).'))
        : null,
      H.el('p', { class: 'muted small' }, 'Sağdaki düğüm, soldaki bittikten sonra çalışır ve onun verisini kullanabilir.'),
      H.el('button', { class: 'ghost danger', onclick: deleteSelection }, 'Bağlantıyı sil'),
    ];
  }

  function renderProps() {
    const box = $('edProps');
    const scroll = box.scrollTop;
    lastField = null;
    let content;
    if (!ed.sel) content = workflowProps();
    else if (ed.sel.type === 'trigger') content = triggerProps();
    else if (ed.sel.type === 'node' && ed.nodes.has(ed.sel.id)) content = nodeProps(ed.nodes.get(ed.sel.id));
    else if (ed.sel.type === 'edge') content = edgeProps();
    else content = workflowProps();
    box.replaceChildren(...content.filter(Boolean));
    box.scrollTop = scroll;
  }

  // ---- fare / dokunma -------------------------------------------------------------------------------

  function onPointerDown(e) {
    if (e.button !== 0) return;
    const t = e.target;
    if (t.closest('.ed-zoom, .ed-edge-del, .ed-issues, .ed-flash')) return;
    const canvas = $('edCanvas');
    const nodeEl = t.closest('.ed-node');
    const port = t.closest('.ed-port.out');
    if (port && nodeEl) {
      gesture = { kind: 'link', from: nodeEl.dataset.id, branch: port.dataset.branch, to: toWorld(e.clientX, e.clientY) };
      renderEdges();
    } else if (nodeEl) {
      const id = nodeEl.dataset.id;
      select(id === TRIG ? { type: 'trigger' } : { type: 'node', id });
      const p = posOf(id);
      const w = toWorld(e.clientX, e.clientY);
      gesture = { kind: 'move', id, dx: w.x - p.x, dy: w.y - p.y, sx: e.clientX, sy: e.clientY, moved: false };
    } else if (t.classList && t.classList.contains('ed-edge-hit')) {
      select({ type: 'edge', index: Number(t.getAttribute('data-edge')) });
      return;
    } else {
      gesture = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: ed.view.x, vy: ed.view.y, moved: false };
      canvas.classList.add('panning');
    }
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  function onPointerMove(e) {
    if (!gesture) return;
    if (gesture.kind === 'pan') {
      const dx = e.clientX - gesture.sx;
      const dy = e.clientY - gesture.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) gesture.moved = true;
      ed.view.x = gesture.vx + dx;
      ed.view.y = gesture.vy + dy;
      applyView();
    } else if (gesture.kind === 'move') {
      if (Math.abs(e.clientX - gesture.sx) + Math.abs(e.clientY - gesture.sy) > 3) gesture.moved = true;
      if (!gesture.moved) return;
      const w = toWorld(e.clientX, e.clientY);
      const p = posOf(gesture.id);
      p.x = snap(w.x - gesture.dx);
      p.y = snap(w.y - gesture.dy);
      moveCard(gesture.id);
      renderEdges();
    } else if (gesture.kind === 'link') {
      gesture.to = toWorld(e.clientX, e.clientY);
      renderEdges();
      const under = document.elementFromPoint(e.clientX, e.clientY);
      const target = under && under.closest('.ed-node');
      for (const c of $('edNodes').querySelectorAll('.drop-target')) c.classList.remove('drop-target');
      if (target && target.dataset.id !== TRIG && target.dataset.id !== gesture.from) target.classList.add('drop-target');
    }
  }

  function onPointerUp(e) {
    if (!gesture) return;
    const g = gesture;
    gesture = null;
    $('edCanvas').classList.remove('panning');
    if (g.kind === 'link') {
      const under = document.elementFromPoint(e.clientX, e.clientY);
      const target = under && under.closest('.ed-node');
      if (target && target.dataset.id !== TRIG) connect(g.from, target.dataset.id, g.branch);
      renderNodes();
      renderEdges();
    } else if (g.kind === 'move' && g.moved) {
      markDirty();
    } else if (g.kind === 'pan' && !g.moved) {
      select(null);
    }
  }

  function onKeyDown(e) {
    if ($('view-editor').hidden || !ed) return;
    if (document.querySelector('dialog[open]')) return;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save();
    } else if (!typing && (e.key === 'Delete' || e.key === 'Backspace')) {
      e.preventDefault();
      deleteSelection();
    } else if (e.key === 'Escape' && !typing) {
      select(null);
    }
  }

  // ---- palet ------------------------------------------------------------------------------------------

  // Tetikleyici türleri: akışta tek tetikleyici olduğu için bunlar yeni düğüm eklemez, onun türünü değiştirir.
  const TRIGGER_ITEMS = [
    { type: 'manual', label: 'Manuel', sub: '▶ Çalıştır ile', icon: '▶', color: '#64748b', desc: 'Akışı siz ▶ Çalıştır düğmesiyle başlatırsınız.' },
    { type: 'schedule', label: 'Zamanlayıcı', sub: 'Her gün 08:00, her saat…', icon: '⏰', color: '#0d9488', desc: 'Akış belirlediğiniz saatlerde kendiliğinden çalışır (zamanlama, cron).' },
    { type: 'webhook', label: 'Webhook', sub: 'Dış sistemden HTTP', icon: '⇢', color: '#64748b', desc: 'Başka bir sistem imzalı HTTP isteğiyle akışı başlatır.' },
  ];

  function setTriggerType(type) {
    if (ed.trigger.type !== type) {
      ed.trigger.type = type;
      markDirty();
    }
    select({ type: 'trigger' });
    const p = ed.trigger;
    ensureVisible(p.x, p.y);
    flash(type === 'schedule' ? 'Tetikleyici Zamanlayıcı oldu: sağdan saat ve sıklığı seçin.' : `Tetikleyici: ${TRIGGER_ITEMS.find((t) => t.type === type).label}`);
  }

  // ---- düğüm bilgi penceresi (sol listede tıklama) -------------------------------------------------

  let infoKey = null;

  function infoSection(title, ...content) {
    const body = content.flat().filter(Boolean);
    if (!body.length) return null;
    return H.el('section', { class: 'nd-sec' }, H.el('h4', {}, title), ...body);
  }

  const infoList = (items, ordered) => (items && items.length ? H.el(ordered ? 'ol' : 'ul', { class: 'nd-list' }, ...items.map((x) => H.el('li', {}, x))) : null);

  function openNodeInfo(key) {
    const docs = (window.OtonomNodeDocs || {})[key] || {};
    const isTrigger = key.startsWith('trigger:');
    const t = isTrigger ? TRIGGER_ITEMS.find((x) => x.type === key.slice('trigger:'.length)) : null;
    const d = isTrigger ? t : N.KINDS[key];
    if (!d) return;
    infoKey = key;
    const cat = isTrigger ? 'Tetikleyici (başlangıç)' : (N.CATEGORIES.find((c) => c.id === d.category) || {}).label;
    const iconEl = H.el('div', { class: 'ed-icon' }, d.icon);
    iconEl.style.background = d.color;
    $('edNodeHead').replaceChildren(iconEl,
      H.el('div', {}, H.el('h3', {}, d.label), H.el('div', { class: 'muted small' }, [d.sub, cat].filter(Boolean).join(' · '))));

    const fields = isTrigger ? [] : d.fields || [];
    const fieldRows = fields.map((f) => H.el('li', {}, H.el('b', {}, f.label), f.required ? H.el('span', { class: 'nd-req' }, ' zorunlu') : null, f.help ? H.el('div', { class: 'muted small' }, f.help) : null));
    const idBase = isTrigger ? null : d.idBase || key;
    const outs = isTrigger ? [] : d.outputs === null ? [{ path: '<anahtar>', label: 'Çıktı JSON\'unda yazdığınız her anahtar' }] : d.outputs || [];
    const outRows = outs.map((o) => H.el('li', {}, H.el('code', {}, `{{ $nodes.${idBase}.data.payload.${o.path} }}`), H.el('span', { class: 'muted small' }, ` — ${o.label}`)));

    const body = [
      H.el('p', { class: 'nd-lead' }, docs.purpose || d.desc),
      infoSection('Ne zaman kullanılır?', infoList(docs.uses)),
      infoSection('Nasıl kullanılır?', infoList(docs.steps, true)),
      infoSection('Ayarlar', fieldRows.length ? H.el('ul', { class: 'nd-list nd-fields' }, ...fieldRows) : null),
      infoSection('Çıktısı (sonraki düğümlerde)', outRows.length ? H.el('ul', { class: 'nd-list' }, ...outRows) : null,
        outRows.length ? H.el('p', { class: 'muted small' }, `"${idBase}" yerine tuvaldeki düğümün kimliğini yazın; sağ paneldeki veri listesinden tıklayarak da ekleyebilirsiniz.`) : null),
      infoSection('Örnek akış', docs.example ? H.el('div', { class: 'nd-example' }, docs.example) : null),
      infoSection('Gerekenler', docs.needs ? H.el('p', {}, docs.needs) : null),
      infoSection('İpuçları ve dikkat', infoList(docs.tips)),
    ].filter(Boolean);
    $('edNodeBody').replaceChildren(...body);
    $('edNodeBody').scrollTop = 0;
    $('edNodeAdd').textContent = isTrigger
      ? (ed && ed.trigger.type === t.type ? '✓ Şu anki tetikleyici' : '⏵ Tetikleyici yap')
      : '＋ Tuvale ekle';
    $('edNodeAdd').disabled = Boolean(isTrigger && ed && ed.trigger.type === t.type);
    $('edNodeHint').textContent = isTrigger
      ? 'İpucu: bu öğeyi tuvale sürükleyerek de tetikleyiciyi değiştirebilirsiniz.'
      : 'İpucu: düğümü sol listeden tuvalde istediğiniz yere sürükleyerek ekleyin.';
    $('edNodeDlg').showModal();
  }

  function addFromInfo() {
    const key = infoKey;
    $('edNodeDlg').close();
    if (!key) return;
    if (key.startsWith('trigger:')) {
      setTriggerType(key.slice('trigger:'.length));
      renderPalette();
    } else addNodeAfterSelection(key);
  }

  function renderPalette() {
    const q = $('edSearch').value.trim().toLocaleLowerCase('tr');
    const trig = TRIGGER_ITEMS.filter((t) => !q || `${t.label} ${t.sub} ${t.desc} tetikleyici zaman`.toLocaleLowerCase('tr').includes(q));
    const trigGroup = trig.length
      ? H.el('div', { class: 'ed-pal-group' },
          H.el('div', { class: 'ed-pal-cat' }, 'Tetikleyici (başlangıç)'),
          ...trig.map((t) => {
            const iconEl = H.el('div', { class: 'ed-icon sm' }, t.icon);
            iconEl.style.background = t.color;
            const active = ed && ed.trigger.type === t.type;
            const item = H.el('div', { class: `ed-pal-item${active ? ' active' : ''}`, draggable: 'true', title: `${t.desc}\n\nTuvale sürükleyin: akışın tetikleyicisi bu olur. Tıklayın: ayrıntılı bilgi.` },
              iconEl, H.el('div', {}, H.el('div', { class: 'ed-pal-label' }, t.label, active ? H.el('span', { class: 'okmsg small' }, ' ✓') : null), H.el('div', { class: 'ed-pal-sub' }, t.sub)));
            item.addEventListener('dragstart', (ev) => {
              ev.dataTransfer.setData(DND_TYPE, `trigger:${t.type}`);
              ev.dataTransfer.effectAllowed = 'copy';
            });
            item.addEventListener('click', () => openNodeInfo(`trigger:${t.type}`));
            return item;
          }))
      : null;
    const groups = [trigGroup, ...N.CATEGORIES.map((cat) => {
      const items = Object.entries(N.KINDS).filter(([, d]) => d.category === cat.id && (!q || `${d.label} ${d.sub} ${d.desc}`.toLocaleLowerCase('tr').includes(q)));
      if (!items.length) return null;
      return H.el('div', { class: 'ed-pal-group' },
        H.el('div', { class: 'ed-pal-cat' }, cat.label),
        ...items.map(([kind, d]) => {
          const iconEl = H.el('div', { class: 'ed-icon sm' }, d.icon);
          iconEl.style.background = d.color;
          const item = H.el('div', { class: 'ed-pal-item', draggable: 'true', title: `${d.desc}\n\nTuvale sürükleyin: eklenir. Tıklayın: ayrıntılı bilgi.` },
            iconEl, H.el('div', {}, H.el('div', { class: 'ed-pal-label' }, d.label), H.el('div', { class: 'ed-pal-sub' }, d.sub)));
          item.addEventListener('dragstart', (ev) => {
            ev.dataTransfer.setData(DND_TYPE, kind);
            ev.dataTransfer.effectAllowed = 'copy';
          });
          item.addEventListener('click', () => openNodeInfo(kind));
          return item;
        }));
    })].filter(Boolean);
    $('edPalList').replaceChildren(...(groups.length ? groups : [H.el('p', { class: 'muted small' }, 'Eşleşen düğüm yok.')]));
  }

  // ---- kaydet / doğrula / çalıştır -------------------------------------------------------------------

  async function validate(quiet) {
    const { def, errors } = compile();
    if (errors.length) {
      ed.issues = errors.map((e) => ({ ...e, raw: e.message }));
      renderAll();
      setStatus('Kaydetmeden önce düzeltilmesi gerekenler var', 'errmsg');
      return null;
    }
    try {
      const r = await H.api('POST', '/v1/workflows/validate', def);
      if (!r.ok) {
        ed.issues = r.issues.map(mapIssue);
        renderAll();
        setStatus(`${r.issues.length} sorun bulundu`, 'errmsg');
        return null;
      }
    } catch (err) {
      setStatus(err.message, 'errmsg');
      return null;
    }
    ed.issues = [];
    renderAll();
    if (!quiet) setStatus('Geçerli ✓', 'okmsg');
    return def;
  }

  async function save() {
    const def = await validate(true);
    if (!def) return null;
    setStatus('kaydediliyor…');
    try {
      const r = ed.wfId ? await H.api('PUT', `/v1/workflows/${ed.wfId}`, def) : await H.api('POST', '/v1/workflows', def);
      ed.wfId = r.workflow.id;
      ed.version = r.workflow.version;
      ed.dirty = false;
      ed.enabled = r.workflow.enabled !== false;
      updateToggle();
      const sched = ed.trigger.type === 'schedule'
        ? (ed.enabled ? ` · ⏰ sonraki: ${fmtWhen(N.nextCronRun(ed.trigger.cron, ed.trigger.timezone, new Date()))}` : ' · ⏸ durduruldu')
        : '';
      setStatus(`Kaydedildi · sürüm ${ed.version}${sched}`, 'okmsg');
      renderNodes();
      if (ed.sel && ed.sel.type === 'trigger') renderProps();
      if (r.webhook) showWebhook(r.webhook);
      if (H.onSaved) H.onSaved(ed.wfId);
      return r.workflow;
    } catch (err) {
      const issues = err.data && err.data.error && err.data.error.details && err.data.error.details.issues;
      if (issues) {
        ed.issues = issues.map(mapIssue);
        renderAll();
      }
      setStatus(err.message, 'errmsg');
      return null;
    }
  }

  function stopPoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  async function run() {
    if (ed.dirty || !ed.wfId) {
      if (!(await save())) return;
    }
    let payload;
    try {
      payload = JSON.parse(ed.trigger.sample.trim() || '{}');
    } catch (e) {
      select({ type: 'trigger' });
      setStatus(`Test verisi geçerli JSON değil: ${e.message}`, 'errmsg');
      return;
    }
    $('edRun').disabled = true;
    try {
      const res = await fetch(`/api/v1/workflows/${ed.wfId}/executions`, {
        method: 'POST',
        headers: { 'x-otonom-ui': '1', 'content-type': 'application/json', 'x-idempotency-key': `ed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` },
        body: JSON.stringify({ payload }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error((data && data.error && data.error.message) || `HTTP ${res.status}`);
      stopPoll();
      ed.run = { execId: data.execution_id, status: 'PENDING', nodes: {}, error: null, startedAt: Date.now() };
      setRunStatus();
      renderNodes();
      renderEdges();
      poll(data.execution_id);
    } catch (err) {
      setStatus(err.message, 'errmsg');
    } finally {
      $('edRun').disabled = false;
    }
  }

  async function poll(execId) {
    let data;
    try {
      data = await H.api('GET', `/v1/executions/${execId}`);
    } catch (err) {
      setStatus(err.message, 'errmsg');
      pollTimer = setTimeout(() => poll(execId), 3000);
      return;
    }
    if (!ed || !ed.run || ed.run.execId !== execId) return;
    const nodes = {};
    for (const r of data.node_runs) {
      if (r.phase !== 'main') continue;
      const prev = nodes[r.node_id];
      if (prev && prev.attempt > r.attempt) continue;
      const out = r.output && r.output.data ? r.output.data.payload : r.output;
      nodes[r.node_id] = { status: r.status, output: out, input: r.input, error: r.error, attempt: r.attempt };
    }
    ed.run.status = data.execution.status;
    ed.run.nodes = nodes;
    ed.run.error = data.execution.error;
    renderNodes();
    renderEdges();
    if (ed.sel && ed.sel.type === 'node' && !$('edProps').contains(document.activeElement)) renderProps();
    setRunStatus();
    if (!TERMINAL.has(data.execution.status)) pollTimer = setTimeout(() => poll(execId), data.execution.status === 'WAITING_APPROVAL' ? 3000 : 1200);
  }

  function setRunStatus() {
    const box = $('edRunStatus');
    const r = ed.run;
    if (!r) {
      box.replaceChildren();
      return;
    }
    const secs = ((Date.now() - r.startedAt) / 1000).toFixed(1);
    const parts = [H.el('span', { class: `status s-${r.status}` }, STATUS_TR[r.status] || r.status)];
    if (r.status === 'WAITING_APPROVAL') parts.push(H.el('button', { class: 'ok small', onclick: () => H.openApprovals() }, 'Onayları aç'));
    if (r.status === 'FAILED' && r.error) parts.push(H.el('span', { class: 'errmsg small', title: JSON.stringify(r.error) }, r.error.message || r.error.code));
    if (TERMINAL.has(r.status)) parts.push(H.el('span', { class: 'muted small' }, `${secs} sn`));
    else parts.push(H.el('span', { class: 'spinner' }));
    box.replaceChildren(...parts);
  }

  // ---- JSON / webhook diyalogları -------------------------------------------------------------------

  function showWebhook(webhook) {
    $('edInfoTitle').textContent = 'Webhook';
    $('edInfoBody').textContent = `Adres:\n${webhook.url}\n\nİmza anahtarı (YALNIZCA BİR KEZ gösterilir, şimdi kaydedin):\n${webhook.secret}\n\nİstek gövdesi HMAC-SHA256 ile imzalanmalıdır (bkz. scripts/send-webhook.mjs).`;
    $('edInfoDlg').showModal();
  }

  function openJson() {
    const { def } = compile();
    $('edJsonText').value = JSON.stringify(def, null, 2);
    $('edJsonMsg').textContent = '';
    $('edJsonDlg').showModal();
  }

  function importJson() {
    let def;
    try {
      def = JSON.parse($('edJsonText').value);
      if (!def || !Array.isArray(def.nodes) || !def.trigger) throw new Error('"trigger" ve "nodes" alanları olan bir akış tanımı bekleniyor');
    } catch (e) {
      $('edJsonMsg').textContent = `Okunamadı: ${e.message}`;
      $('edJsonMsg').className = 'errmsg';
      return;
    }
    const keep = { wfId: ed.wfId, version: ed.version, view: ed.view };
    const prev = ed;
    try {
      ed = Object.assign(blankDoc(), keep);
      load(def);
    } catch (e) {
      ed = prev;
      $('edJsonMsg').textContent = e.message;
      $('edJsonMsg').className = 'errmsg';
      return;
    }
    ed.dirty = true;
    $('edName').value = ed.name;
    $('edJsonDlg').close();
    renderAll();
    renderPalette();
    fit();
    setStatus('JSON içe aktarıldı — kaydetmeyi unutmayın', 'warnmsg');
  }

  // ---- dış arayüz ---------------------------------------------------------------------------------------

  async function open(id) {
    stopPoll();
    ed = blankDoc();
    if (id) {
      const { workflow } = await H.api('GET', `/v1/workflows/${id}`);
      load(workflow.definition);
      ed.wfId = workflow.id;
      ed.version = workflow.version;
      ed.enabled = workflow.enabled !== false;
    }
    updateToggle();
    $('edName').value = ed.name;
    $('edSearch').value = '';
    renderPalette();
    renderAll();
    requestAnimationFrame(() => {
      if (ed.nodes.size) fit();
      else {
        ed.view = { x: 40, y: 40, z: 1 };
        applyView();
      }
    });
    setStatus(id ? `Sürüm ${ed.version}` : 'Yeni akış · henüz kaydedilmedi', 'muted');
    setRunStatus();
  }

  function updateToggle() {
    const b = $('edToggle');
    b.hidden = !ed || !ed.wfId;
    if (!ed) return;
    b.textContent = ed.enabled ? '⏸ Durdur' : '▶ Etkinleştir';
    b.title = ed.enabled
      ? 'Akışı durdurur: zamanlayıcı ve webhook onu başlatmaz, ▶ Çalıştır da çalışmaz.'
      : 'Akışı yeniden açar (zamanlayıcı varsa zamanında çalışmaya başlar).';
    b.className = ed.enabled ? 'ghost' : 'ok';
  }

  async function toggleEnabled() {
    if (!ed || !ed.wfId) return;
    const action = ed.enabled ? 'disable' : 'enable';
    try {
      const r = await H.api('POST', `/v1/workflows/${ed.wfId}/${action}`);
      ed.enabled = r.enabled;
      updateToggle();
      renderNodes();
      renderProps();
      setStatus(ed.enabled ? 'Akış etkin' : 'Akış durduruldu', ed.enabled ? 'okmsg' : 'warnmsg');
      if (H.onSaved) H.onSaved(ed.wfId);
    } catch (err) {
      setStatus(err.message, 'errmsg');
    }
  }

  function isDirty() {
    return Boolean(ed && ed.dirty);
  }

  function close() {
    if (isDirty() && !confirm('Kaydedilmemiş değişiklikler kaybolacak. Editörden çıkılsın mı?')) return false;
    stopPoll();
    const id = ed ? ed.wfId : null;
    ed = null;
    if (H.onClose) H.onClose(id);
    return true;
  }

  function init(helpers) {
    H = helpers;
    const canvas = $('edCanvas');
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
    }, { passive: false });
    canvas.addEventListener('dragover', (e) => {
      if ([...e.dataTransfer.types].includes(DND_TYPE)) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });
    canvas.addEventListener('drop', (e) => {
      const kind = e.dataTransfer.getData(DND_TYPE);
      if (kind.startsWith('trigger:')) {
        e.preventDefault();
        setTriggerType(kind.slice('trigger:'.length));
        renderPalette();
        return;
      }
      if (!N.KINDS[kind]) return;
      e.preventDefault();
      const w = toWorld(e.clientX, e.clientY);
      addNode(kind, w.x - NODE_W / 2, w.y - NODE_H / 2);
    });
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('beforeunload', (e) => {
      if (isDirty()) e.preventDefault();
    });

    $('edEdgeDel').addEventListener('click', deleteSelection);
    $('edSearch').addEventListener('input', renderPalette);
    $('edName').addEventListener('input', () => {
      ed.name = $('edName').value;
      markDirty();
    });
    $('edBack').addEventListener('click', close);
    $('edValidate').addEventListener('click', () => validate(false));
    $('edSave').addEventListener('click', save);
    $('edRun').addEventListener('click', run);
    $('edJson').addEventListener('click', openJson);
    $('edToggle').addEventListener('click', toggleEnabled);
    $('edCreds').addEventListener('click', () => window.OtonomCredentials.open(null, () => { if (ed) renderProps(); }));
    $('edZoomIn').addEventListener('click', () => { const r = canvas.getBoundingClientRect(); zoomAt(1.2, r.left + r.width / 2, r.top + r.height / 2); });
    $('edZoomOut').addEventListener('click', () => { const r = canvas.getBoundingClientRect(); zoomAt(1 / 1.2, r.left + r.width / 2, r.top + r.height / 2); });
    $('edFit').addEventListener('click', fit);
    $('edJsonImport').addEventListener('click', importJson);
    $('edJsonCopy').addEventListener('click', () => {
      if (navigator.clipboard) navigator.clipboard.writeText($('edJsonText').value).then(() => { $('edJsonMsg').textContent = 'Kopyalandı.'; $('edJsonMsg').className = 'okmsg'; });
    });
    $('edJsonClose').addEventListener('click', () => $('edJsonDlg').close());
    $('edInfoClose').addEventListener('click', () => $('edInfoDlg').close());
    $('edNodeClose').addEventListener('click', () => $('edNodeDlg').close());
    $('edNodeAdd').addEventListener('click', addFromInfo);
    $('edNodeDlg').addEventListener('click', (e) => { if (e.target === $('edNodeDlg')) $('edNodeDlg').close(); });
  }

  window.OtonomEditor = { init, open, close, isDirty };
})();
