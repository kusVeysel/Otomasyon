// Kimlik bilgisi yöneticisi: API anahtarları ve şifreler gateway üzerinden kasaya (vault) şifreli
// yazılır. Kaydedilen değer bir daha okunamaz; arayüz yalnızca ad ve türü görür.
'use strict';
(function () {
  const N = window.OtonomNodes;
  let H = null; // { api, el }
  let cache = null;
  let cacheAt = 0;
  let onCloseCb = null;

  const $ = (id) => document.getElementById(id);

  async function list(force = false) {
    if (!force && cache && Date.now() - cacheAt < 30_000) return cache;
    const data = await H.api('GET', '/v1/credentials');
    cache = data.items.filter((c) => !/^(webhook|system):/.test(c.name)); // sistemin kendi kayıtları
    cacheAt = Date.now();
    return cache;
  }

  function invalidate() {
    cache = null;
  }

  function msg(text, cls = 'muted') {
    $('credMsg').textContent = text;
    $('credMsg').className = cls;
  }

  async function renderList() {
    const box = $('credList');
    let items;
    try {
      items = await list(true);
    } catch (err) {
      box.replaceChildren(H.el('p', { class: 'errmsg' }, err.message));
      return;
    }
    if (items.length === 0) {
      box.replaceChildren(H.el('p', { class: 'muted small' }, 'Henüz kimlik bilgisi yok.'));
      return;
    }
    box.replaceChildren(
      H.el('table', { class: 'tbl' },
        H.el('thead', {}, H.el('tr', {}, H.el('th', {}, 'Ad'), H.el('th', {}, 'Tür'), H.el('th', {}, 'Güncellendi'), H.el('th', {}, ''))),
        H.el('tbody', {}, ...items.map((c) =>
          H.el('tr', {},
            H.el('td', {}, H.el('code', {}, c.name)),
            H.el('td', {}, (N.CRED_TYPES[c.type] && N.CRED_TYPES[c.type].label) || c.type),
            H.el('td', { class: 'muted small' }, new Date(c.updated_at).toLocaleString('tr-TR')),
            H.el('td', {}, H.el('button', {
              class: 'ghost danger',
              onclick: async () => {
                if (!confirm(`"${c.name}" silinsin mi? Bunu kullanan akışlar çalışmaz hale gelir.`)) return;
                try {
                  await H.api('DELETE', `/v1/credentials/${encodeURIComponent(c.name)}`);
                  invalidate();
                  msg(`"${c.name}" silindi.`, 'okmsg');
                  renderList();
                } catch (err) {
                  msg(err.message, 'errmsg');
                }
              },
            }, 'Sil')))))));
  }

  function renderForm(type) {
    const t = N.CRED_TYPES[type];
    $('credType').value = type;
    $('credHelp').textContent = t.help;
    if (!$('credName').dataset.touched) $('credName').value = t.suggestedName;
    $('credFields').replaceChildren(
      ...t.fields.map((f) =>
        H.el('label', { class: 'lbl small' }, f.label + (f.required ? ' *' : ''),
          H.el('input', { type: f.secret ? 'password' : 'text', 'data-key': f.key, placeholder: f.placeholder || '', autocomplete: 'off', spellcheck: 'false' }))),
    );
  }

  async function save() {
    const type = $('credType').value;
    const t = N.CRED_TYPES[type];
    const name = $('credName').value.trim();
    if (!N.CRED_NAME_RE.test(name)) {
      msg('Ad harfle başlamalı; yalnızca harf, rakam ve _ içerebilir (ör. openai_is).', 'errmsg');
      return;
    }
    const value = {};
    for (const input of $('credFields').querySelectorAll('input')) {
      const f = t.fields.find((x) => x.key === input.dataset.key);
      const v = input.value.trim();
      if (!v) {
        if (f.required) {
          msg(`"${f.label}" boş bırakılamaz.`, 'errmsg');
          return;
        }
        continue;
      }
      value[f.key] = v;
    }
    const existing = (cache || []).some((c) => c.name === name);
    if (existing && !confirm(`"${name}" zaten var. Üzerine yazılsın mı?`)) return;
    msg('kaydediliyor…');
    try {
      await H.api('PUT', `/v1/credentials/${encodeURIComponent(name)}`, { type, value: t.scalar ? value.value : value });
      for (const input of $('credFields').querySelectorAll('input')) input.value = '';
      invalidate();
      msg(`"${name}" kaydedildi. Değer kasada şifreli; bir daha gösterilmez.`, 'okmsg');
      $('credLastSaved').value = name;
      renderList();
    } catch (err) {
      msg(err.message, 'errmsg');
    }
  }

  /** Diyaloğu açar. presetType verilirse form o türle açılır; kapanınca onClose(sonKaydedilenAd) çağrılır. */
  function open(presetType, onClose) {
    onCloseCb = onClose || null;
    $('credLastSaved').value = '';
    $('credName').dataset.touched = '';
    renderForm(presetType && N.CRED_TYPES[presetType] ? presetType : 'openai');
    msg('');
    renderList();
    $('credDlg').showModal();
  }

  function init(helpers) {
    H = helpers;
    $('credType').replaceChildren(...Object.entries(N.CRED_TYPES).map(([k, t]) => H.el('option', { value: k }, t.label)));
    $('credType').addEventListener('change', () => {
      $('credName').dataset.touched = '';
      renderForm($('credType').value);
    });
    $('credName').addEventListener('input', () => {
      $('credName').dataset.touched = '1';
    });
    $('credSave').addEventListener('click', save);
    $('credClose').addEventListener('click', () => $('credDlg').close());
    $('credDlg').addEventListener('close', () => {
      const cb = onCloseCb;
      onCloseCb = null;
      if (cb) cb($('credLastSaved').value || null);
    });
  }

  window.OtonomCredentials = { init, open, list, invalidate };
})();
