#!/usr/bin/env node
// WhatsApp <-> OtonomSistem köprüsü.
//
// Hesabınıza QR ile "bağlı cihaz" olarak eklenir (WhatsApp Masaüstü gibi). kisiler.json'daki
// kişilerden gelen bireysel mesajları toplar, "whatsapp-ajan" iş akışını çalıştırır, ajan cevabı
// bitirince gönderir. Ajan emin değilse çalıştırma WAITING_APPROVAL'da bekler; kararı web
// arayüzünden (http://127.0.0.1:3000) verirsiniz.
//
// Çalıştırma (wp-bridge klasöründe):  node bridge.mjs
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, { Browsers, DisconnectReason, getContentType, isJidGroup, normalizeMessageContent, useMultiFileAuthState } from 'baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

const ROOT = dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = join(ROOT, 'auth'); // WhatsApp oturum anahtarları — KİMSEYLE PAYLAŞMAYIN
const DATA_DIR = join(ROOT, 'data');
const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const WORKFLOW_NAME = 'whatsapp-ajan';
const MAX_WAIT_MS = 40 * 60 * 1000; // onay süresi (30 dk) + pay

const log = (...a) => console.log(new Date().toLocaleTimeString('tr-TR'), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- ayarlar ----------------------------------------------------------------------------------
async function readToken() {
  if (process.env.OTONOM_TOKEN) return process.env.OTONOM_TOKEN;
  const text = await readFile(join(ROOT, '..', '.env'), 'utf8');
  const m = /^BOOTSTRAP_ADMIN_TOKEN=(.*)$/m.exec(text);
  const t = m?.[1]?.trim().replace(/^"|"$/g, '');
  if (!t) throw new Error('.env içinde BOOTSTRAP_ADMIN_TOKEN yok');
  return t;
}
const TOKEN = await readToken();

/** kisiler.json her mesajda yeniden okunur: düzenlemeler yeniden başlatmadan geçerli olur. */
async function loadConfig() {
  const file = join(ROOT, 'kisiler.json');
  if (!existsSync(file)) {
    console.error('kisiler.json yok. kisiler.ornek.json dosyasını kisiler.json adıyla kopyalayıp doldurun.');
    process.exit(1);
  }
  const cfg = JSON.parse(await readFile(file, 'utf8'));
  const ayarlar = { her_cevabi_onayla: true, bekleme_sn: 8, elle_yazinca_sus_dk: 10, gecmis_mesaj_sayisi: 20, cevap_sonu_eki: '', ...(cfg.ayarlar ?? {}) };
  const kisiler = (cfg.kisiler ?? [])
    .map((k) => ({ ...k, numara: String(k.numara ?? '').replace(/\D/g, ''), lid: k.lid ? String(k.lid).replace(/\D/g, '') : undefined }))
    .filter((k) => k.numara && !/X/i.test(String(k.numara)) && k.numara.length >= 10);
  return { ben: cfg.ben ?? {}, kisiler, ayarlar };
}

// ---- gateway API ----------------------------------------------------------------------------
async function api(method, path, body, extraHeaders = {}) {
  const res = await fetch(`${GATEWAY}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}: ${data?.error?.message ?? text.slice(0, 200)}`);
  return data;
}

/** whatsapp-ajan akışını bulur; yoksa oluşturur; akis.json değiştiyse yeni sürüm kaydeder. */
async function ensureWorkflow() {
  const defText = await readFile(join(ROOT, 'akis.json'), 'utf8');
  const hash = createHash('sha256').update(defText).digest('hex');
  const hashFile = join(DATA_DIR, 'akis.sha256');
  const known = existsSync(hashFile) ? (await readFile(hashFile, 'utf8')).trim() : null;
  const list = await api('GET', '/v1/workflows?limit=200');
  const wf = list.items.find((w) => w.name === WORKFLOW_NAME);
  let id;
  if (!wf) {
    id = (await api('POST', '/v1/workflows', defText)).workflow.id;
    log(`İş akışı oluşturuldu: ${WORKFLOW_NAME}`);
  } else if (known !== hash) {
    id = wf.id;
    const v = (await api('PUT', `/v1/workflows/${id}`, defText)).workflow.version;
    log(`akis.json değişmiş → yeni sürüm kaydedildi (v${v})`);
  } else {
    id = wf.id;
  }
  await writeFile(hashFile, hash);
  return id;
}

// ---- sohbet geçmişi (yerel, data/gecmis/*.json) ----------------------------------------------
const histories = new Map();
const histFile = (key) => join(DATA_DIR, 'gecmis', `${key}.json`);
async function getHistory(key) {
  if (histories.has(key)) return histories.get(key);
  const h = existsSync(histFile(key)) ? JSON.parse(await readFile(histFile(key), 'utf8')) : [];
  histories.set(key, h);
  return h;
}
async function pushHistory(key, entry) {
  const h = await getHistory(key);
  h.push(entry);
  if (h.length > 100) h.splice(0, h.length - 100);
  await writeFile(histFile(key), JSON.stringify(h, null, 1));
}

// ---- mesaj yardımcıları ----------------------------------------------------------------------
function textOf(msg) {
  const c = normalizeMessageContent(msg.message);
  if (!c) return null;
  const type = getContentType(c);
  if (!type || type === 'protocolMessage' || type === 'senderKeyDistributionMessage' || type === 'reactionMessage') return null;
  if (c.conversation) return c.conversation;
  if (c.extendedTextMessage?.text) return c.extendedTextMessage.text;
  const cap = c.imageMessage?.caption ?? c.videoMessage?.caption ?? c.documentMessage?.caption;
  const kind = { imageMessage: 'fotoğraf', videoMessage: 'video', audioMessage: 'sesli mesaj', stickerMessage: 'çıkartma', documentMessage: 'belge', locationMessage: 'konum', contactMessage: 'kişi kartı' }[type] ?? type;
  return cap ? `[${kind}] ${cap}` : `[${kind}]`;
}

const digits = (jid) => (jid ? String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') : '');

/** Mesajın sohbetini kisiler.json'daki bir kişiyle eşleştirir (telefon numarası ya da LID). */
function matchContact(key, kisiler) {
  const ids = [key.remoteJid, key.remoteJidAlt].map(digits).filter(Boolean);
  return kisiler.find((k) => ids.includes(k.numara) || (k.lid && ids.includes(k.lid))) ?? null;
}

// ---- sohbet başına iş durumu ------------------------------------------------------------------
/** chatKey -> { jid, kisi, pending: [], timer, busy, lastManualAt } */
const chats = new Map();
const sentByBridge = new Set();

function chatState(chatKey) {
  if (!chats.has(chatKey)) chats.set(chatKey, { pending: [], timer: null, busy: false, lastManualAt: 0 });
  return chats.get(chatKey);
}

let sock = null;
let workflowId = null;

async function processChat(chatKey) {
  const st = chatState(chatKey);
  if (st.busy || st.pending.length === 0) return;
  const { ben, ayarlar } = await loadConfig();
  if (Date.now() - st.lastManualAt < ayarlar.elle_yazinca_sus_dk * 60_000) {
    log(`[${st.kisi.ad}] son ${ayarlar.elle_yazinca_sus_dk} dk içinde siz yazmışsınız → ajan susuyor`);
    st.pending = [];
    return;
  }
  st.busy = true;
  const batch = st.pending.splice(0);
  try {
    const hist = await getHistory(chatKey);
    const lastIds = new Set(batch.map((b) => b.id));
    const gecmis = hist.filter((h) => !lastIds.has(h.id)).slice(-ayarlar.gecmis_mesaj_sayisi).map(({ kim, metin, zaman }) => ({ kim, metin, zaman }));
    const payload = {
      ben: { ad: ben.ad ?? '', uslup: ben.uslup ?? '', notlar: ben.notlar ?? '' },
      kisi: { ad: st.kisi.ad ?? '', hakkinda: st.kisi.hakkinda ?? '' },
      gecmis,
      yeni_mesajlar: batch.map((b) => b.metin),
      // Her cevap onaylanacaksa ajanın kendi "emin değilim" duraklamalarına gerek yok (çift onay olmasın).
      onay_zorunlu: ayarlar.her_cevabi_onayla === true,
      guven_esigi: ayarlar.her_cevabi_onayla === true ? 0 : 0.75,
    };
    const idem = `wp-${batch[batch.length - 1].id}`.slice(0, 200);
    const ack = await api('POST', `/v1/workflows/${workflowId}/executions`, { payload }, { 'x-idempotency-key': idem });
    const eid = ack.execution_id;
    log(`[${st.kisi.ad}] ${batch.length} mesaj → ajan çalışıyor (${eid.slice(0, 8)})`);

    let result = null;
    let announcedApproval = false;
    const deadline = Date.now() + MAX_WAIT_MS;
    while (Date.now() < deadline) {
      await sleep(3000);
      const r = await api('GET', `/v1/executions/${eid}`);
      const s = r.execution.status;
      if (s === 'WAITING_APPROVAL' && !announcedApproval) {
        announcedApproval = true;
        log(`[${st.kisi.ad}] ⏸ AJAN ONAY İSTİYOR → http://127.0.0.1:3000 (Bekleyen onaylar)`);
      }
      if (s === 'COMPLETED' || s === 'FAILED' || s === 'CANCELLED') {
        result = r;
        break;
      }
    }
    if (!result) {
      log(`[${st.kisi.ad}] ajan ${MAX_WAIT_MS / 60000} dk içinde bitmedi → cevap gönderilmedi`);
      return;
    }
    if (result.execution.status !== 'COMPLETED') {
      log(`[${st.kisi.ad}] ajan ${result.execution.status}: ${result.execution.error?.code ?? ''} ${result.execution.error?.message ?? ''} → cevap gönderilmedi`);
      return;
    }

    let yanit = String(result.execution.result?.outputs?.sonuc?.yanit ?? '').trim();
    // Onay yorumu "GÖNDER:" ile başlıyorsa o metin aynen gönderilir (ajanın yeniden yazmasına bırakılmaz).
    const override = (result.approvals ?? [])
      .filter((a) => a.decision_comment && /^\s*G[ÖO]NDER\s*:/i.test(a.decision_comment))
      .sort((a, b) => new Date(b.decided_at) - new Date(a.decided_at))[0];
    if (override) yanit = override.decision_comment.replace(/^\s*G[ÖO]NDER\s*:\s*/i, '').trim();

    if (!yanit) {
      log(`[${st.kisi.ad}] ajan cevap gerekmediğine karar verdi`);
      return;
    }
    // Ajan çalışırken siz telefondan yazdıysanız gönderme.
    if (Date.now() - st.lastManualAt < ayarlar.elle_yazinca_sus_dk * 60_000) {
      log(`[${st.kisi.ad}] siz bu arada yazdığınız için ajanın cevabı gönderilmedi`);
      return;
    }
    const text = ayarlar.cevap_sonu_eki ? `${yanit} ${ayarlar.cevap_sonu_eki}` : yanit;
    // Gönderdiğimiz mesaj olay olarak geri gelebilir (id henüz bilinmeden); metinle de tanırız.
    st.sendingText = text;
    const sent = await sock.sendMessage(st.jid, { text });
    if (sent?.key?.id) sentByBridge.add(sent.key.id);
    await pushHistory(chatKey, { id: sent?.key?.id ?? `bridge-${Date.now()}`, kim: 'ben', metin: text, zaman: new Date().toISOString(), ajan: true });
    log(`[${st.kisi.ad}] → gönderildi: ${text.length > 80 ? text.slice(0, 80) + '…' : text}`);
  } catch (err) {
    log(`[${st.kisi?.ad ?? chatKey}] HATA: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    st.busy = false;
    if (st.pending.length > 0) schedule(chatKey); // ajan çalışırken yeni mesaj geldiyse
  }
}

async function schedule(chatKey) {
  const st = chatState(chatKey);
  const { ayarlar } = await loadConfig();
  clearTimeout(st.timer);
  st.timer = setTimeout(() => void processChat(chatKey), ayarlar.bekleme_sn * 1000);
}

async function onMessages({ messages, type }) {
  if (type !== 'notify') return; // geçmiş senkronizasyonu (append) yok sayılır
  const { kisiler } = await loadConfig();
  for (const m of messages) {
    const key = m.key;
    if (!key?.remoteJid || isJidGroup(key.remoteJid) || key.remoteJid === 'status@broadcast' || key.remoteJid.endsWith('@newsletter')) continue;
    const ts = Number(m.messageTimestamp ?? 0) * 1000;
    if (ts && ts < startedAt - 60_000) continue; // köprü açılmadan önceki mesajlar
    const kisi = matchContact(key, kisiler);
    if (!kisi) {
      if (!key.fromMe) log(`(listede olmayan sohbet, yok sayıldı: ${digits(key.remoteJidAlt) || digits(key.remoteJid)}${key.remoteJid.endsWith('@lid') ? ' [LID]' : ''})`);
      continue;
    }
    const metin = textOf(m);
    if (metin === null) continue;
    const chatKey = kisi.numara;
    const st = chatState(chatKey);
    st.kisi = kisi;
    st.jid = key.remoteJid;

    if (key.fromMe) {
      if (sentByBridge.has(key.id) || (st.sendingText && metin === st.sendingText)) {
        st.sendingText = null;
        continue;
      }
      st.lastManualAt = Date.now(); // telefondan/masaüstünden siz yazdınız
      st.pending = [];
      clearTimeout(st.timer);
      await pushHistory(chatKey, { id: key.id, kim: 'ben', metin, zaman: new Date(ts || Date.now()).toISOString() });
      continue;
    }
    await pushHistory(chatKey, { id: key.id, kim: 'o', metin, zaman: new Date(ts || Date.now()).toISOString() });
    st.pending.push({ id: key.id, metin });
    log(`[${kisi.ad}] ← ${metin.length > 80 ? metin.slice(0, 80) + '…' : metin}`);
    await schedule(chatKey);
  }
}

// ---- WhatsApp bağlantısı -------------------------------------------------------------------------
const startedAt = Date.now();

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.windows('OtonomSistem'),
    markOnlineOnConnect: false, // telefonunuz bildirim almaya devam etsin
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false, // eski sohbetleri indirme (veri tasarrufu)
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messages.upsert', (u) => void onMessages(u).catch((e) => log('mesaj işleme hatası:', e.message)));
  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nTelefonda: WhatsApp → Ayarlar → Bağlı cihazlar → Cihaz bağla, sonra bu kodu okutun:\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') log('✓ WhatsApp bağlandı. Mesajlar dinleniyor (Ctrl+C ile durdurun).');
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log('Oturum kapatıldı (telefondan bağlantı kaldırılmış). Yeniden bağlamak için wp-bridge\\auth klasörünü silip tekrar başlatın.');
        process.exit(1);
      }
      if (code === DisconnectReason.connectionReplaced) {
        log('Aynı oturum başka bir yerde açıldı; bu köprü kapanıyor.');
        process.exit(1);
      }
      log(`Bağlantı koptu (${code ?? 'bilinmiyor'}), 3 sn sonra yeniden bağlanılıyor…`);
      setTimeout(() => void connect().catch((e) => log('yeniden bağlanma hatası:', e.message)), 3000);
    }
  });
}

// ---- başlat ---------------------------------------------------------------------------------------
await mkdir(join(DATA_DIR, 'gecmis'), { recursive: true });
const cfg = await loadConfig();
if (cfg.kisiler.length === 0) {
  console.error('kisiler.json içinde geçerli bir kişi yok. "numara" alanına ülke koduyla numara yazın (ör. 905321234567).');
  process.exit(1);
}
try {
  workflowId = await ensureWorkflow();
} catch (err) {
  console.error(`OtonomSistem'e bağlanılamadı (${err.message}). Docker yığını açık mı?  docker compose up -d`);
  process.exit(1);
}
log(`Ajan akışı hazır. İzinli kişiler: ${cfg.kisiler.map((k) => k.ad).join(', ')}`);
await connect();
