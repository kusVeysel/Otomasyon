// Düğüm kataloğu: paletteki her düğüm türünün görünüşü, form alanları ve motor parametrelerine
// iki yönlü dönüşümü. DOM kullanmaz (Node'da da test edilebilir). Tarayıcıda window.OtonomNodes olur.
'use strict';
(function (root) {
  const CRED_TEMPLATE_RE = /^\s*\{\{\s*\$secrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$/;
  const NODE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
  const CRED_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

  const CATEGORIES = [
    { id: 'ai', label: 'Yapay Zekâ' },
    { id: 'comm', label: 'İletişim' },
    { id: 'core', label: 'Veri ve Mantık' },
  ];

  // ---- Kimlik bilgisi türleri (kasadaki değerin biçimi) --------------------------------------------
  const CRED_TYPES = {
    openai: {
      label: 'OpenAI (ChatGPT)',
      suggestedName: 'openai',
      help: 'platform.openai.com → API keys → "Create new secret key". Taban URL yalnızca OpenAI uyumlu başka bir servis (Groq, OpenRouter…) için; o alan adını .env içindeki HTTP_EGRESS_ALLOWLIST listesine de eklemelisiniz.',
      fields: [
        { key: 'api_key', label: 'API anahtarı', secret: true, required: true, placeholder: 'sk-…' },
        { key: 'base_url', label: 'Taban URL (isteğe bağlı)', placeholder: 'https://api.openai.com/v1' },
      ],
    },
    gemini: {
      label: 'Google Gemini',
      suggestedName: 'gemini',
      help: 'aistudio.google.com → "Get API key" → anahtar oluşturun.',
      fields: [{ key: 'api_key', label: 'API anahtarı', secret: true, required: true, placeholder: 'AIza…' }],
    },
    anthropic: {
      label: 'Anthropic (Claude)',
      suggestedName: 'claude',
      help: 'platform.claude.com (Claude Console) → API Keys → anahtar oluşturun.',
      fields: [{ key: 'api_key', label: 'API anahtarı', secret: true, required: true, placeholder: 'sk-ant-…' }],
    },
    gmail: {
      label: 'Gmail (SMTP)',
      suggestedName: 'gmail',
      help: 'Google hesabınızda 2 Adımlı Doğrulama açık olmalı. myaccount.google.com/apppasswords adresinden bir "uygulama şifresi" oluşturup buraya yazın; normal Gmail şifreniz çalışmaz.',
      fields: [
        { key: 'user', label: 'Gmail adresi', required: true, placeholder: 'siz@gmail.com' },
        { key: 'password', label: 'Uygulama şifresi (16 karakter)', secret: true, required: true, placeholder: 'abcd efgh ijkl mnop' },
      ],
    },
    whatsapp: {
      label: 'WhatsApp (Cloud API)',
      suggestedName: 'whatsapp',
      help: 'developers.facebook.com → uygulamanız → WhatsApp → API Setup: "Phone number ID" ve erişim anahtarı. Kişi size son 24 saatte yazmadıysa yalnızca onaylı şablon (ör. hello_world) gönderilebilir.',
      fields: [
        { key: 'phone_number_id', label: 'Phone number ID', required: true, placeholder: '1234567890' },
        { key: 'access_token', label: 'Erişim anahtarı (access token)', secret: true, required: true, placeholder: 'EAA…' },
        { key: 'api_version', label: 'Graph API sürümü (isteğe bağlı)', placeholder: 'v23.0' },
      ],
    },
    generic: {
      label: 'Genel (tek değer)',
      suggestedName: 'anahtar',
      help: 'HTTP İsteği düğümünde başlıklara {{ $secrets.AD }} olarak yazacağınız tek bir değer (ör. bir API anahtarı).',
      scalar: true,
      fields: [{ key: 'value', label: 'Değer', secret: true, required: true }],
    },
  };

  // ---- Ortak alan tanımları -------------------------------------------------------------------------
  const credField = (credType) => ({ key: 'credential', label: 'Kimlik bilgisi', type: 'credential', credType, required: true });
  const systemField = { key: 'system', label: 'Sistem talimatı', type: 'textarea', rows: 3, expr: true, placeholder: 'Örn: Sen kibar bir müşteri temsilcisisin. Kısa ve Türkçe yanıt ver.' };
  const promptField = {
    key: 'prompt',
    label: 'Mesaj (prompt)',
    type: 'textarea',
    rows: 6,
    expr: true,
    required: true,
    placeholder: 'Örn: Şu müşteri mesajına yanıt yaz:\n{{ $trigger.mesaj }}',
    help: 'Sağdaki "Kullanılabilir veriler" listesinden önceki adımların verisini ekleyebilirsiniz.',
  };
  const temperatureField = { key: 'temperature', label: 'Sıcaklık (0–2)', type: 'number', min: 0, max: 2, step: 0.1, placeholder: 'varsayılan', help: 'Düşük = tutarlı, yüksek = yaratıcı.' };
  const maxTokensField = { key: 'max_tokens', label: 'En fazla çıktı uzunluğu (token)', type: 'number', min: 1, step: 1, placeholder: 'varsayılan' };
  const jsonField = { key: 'json', label: 'Yanıtı JSON olarak ayrıştır (çıktıda "json" alanı)', type: 'checkbox' };
  const modelField = (suggestions, def, placeholder) => ({ key: 'model', label: 'Model', type: 'text', suggestions, default: def, placeholder: placeholder || def });

  const LLM_OUTPUTS = [
    { path: 'text', label: 'Yanıt metni' },
    { path: 'json', label: 'JSON yanıt (JSON modunda)' },
    { path: 'model', label: 'Kullanılan model' },
    { path: 'usage', label: 'Token kullanımı' },
  ];

  // ---- Düğüm türleri ------------------------------------------------------------------------------------
  const KINDS = {
    openai: {
      label: 'ChatGPT', sub: 'OpenAI', category: 'ai', icon: 'GPT', color: '#10a37f', type: 'llm_chat', fixed: { provider: 'openai' }, idBase: 'gpt',
      desc: 'OpenAI modelleriyle metin üretir, özetler, sınıflandırır.',
      fields: [credField('openai'), modelField(['gpt-5-mini', 'gpt-5', 'gpt-5-nano', 'gpt-4.1-mini'], 'gpt-5-mini'), systemField, promptField, temperatureField, maxTokensField, jsonField],
      outputs: LLM_OUTPUTS,
    },
    gemini: {
      label: 'Gemini', sub: 'Google', category: 'ai', icon: 'GEM', color: '#4f7cff', type: 'llm_chat', fixed: { provider: 'gemini' }, idBase: 'gemini',
      desc: 'Google Gemini modelleriyle metin üretir.',
      fields: [credField('gemini'), modelField(['gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash', 'gemini-2.5-pro'], 'gemini-flash-latest'), systemField, promptField, temperatureField, maxTokensField, jsonField],
      outputs: LLM_OUTPUTS,
    },
    anthropic: {
      label: 'Claude', sub: 'Anthropic', category: 'ai', icon: 'CL', color: '#d97757', type: 'llm_chat', fixed: { provider: 'anthropic' }, idBase: 'claude',
      desc: 'Anthropic Claude modelleriyle metin üretir. (Claude API sıcaklık ayarını kabul etmez.)',
      fields: [credField('anthropic'), modelField(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], 'claude-opus-5-5'), systemField, promptField, { ...maxTokensField, placeholder: '2048' }, jsonField],
      outputs: LLM_OUTPUTS,
    },
    local: {
      label: 'Yerel LLM', sub: 'Ollama', category: 'ai', icon: 'LLM', color: '#8b5cf6', type: 'llm_chat', fixed: { provider: 'local' }, idBase: 'yerel_llm',
      desc: 'Bilgisayarınızdaki modelle çalışır; anahtar gerekmez, veri dışarı çıkmaz.',
      fields: [
        modelField(['llama3.1:8b', 'qwen2.5:7b'], '', 'varsayılan (.env LLM_MODEL)'),
        systemField, promptField, temperatureField, jsonField,
      ],
      outputs: LLM_OUTPUTS,
    },
    agent: {
      label: 'Otonom Ajan', sub: 'Araç kullanan ajan', category: 'ai', icon: 'AJ', color: '#e0a526', type: 'autonomous_agent', idBase: 'ajan',
      desc: 'Hedefe ulaşmak için adım adım düşünür, araç çağırır; emin olmadığında onay ister. Yerel LLM ile çalışır.',
      fields: [
        { key: 'goal', label: 'Hedef', type: 'textarea', rows: 6, required: true, placeholder: 'Ajanın ne yapmasını istiyorsunuz? Adımları ve beklenen sonucu yazın.' },
        { key: 'context', label: 'Bağlam (ajanın gördüğü veri)', type: 'value', rows: 2, expr: true, default: '{{ $trigger }}' },
        {
          key: 'allowed_tools', label: 'İzin verilen araçlar', type: 'multi',
          options: [
            { value: 'current_time', label: 'Saat (current_time)' },
            { value: 'http_get', label: 'Web\'den veri oku (http_get)' },
            { value: 'http_request', label: 'Web\'e veri gönder (http_request, her seferinde onay)' },
            { value: 'run_code', label: 'Kod çalıştır (run_code)' },
          ],
        },
        { key: 'max_steps', label: 'En fazla adım', type: 'number', min: 1, max: 50, step: 1, default: '8' },
        { key: 'min_confidence_threshold', label: 'Güven eşiği (altındaysa onay ister)', type: 'number', min: 0, max: 1, step: 0.05, default: '0.6' },
        { key: 'model', label: 'Model', type: 'text', suggestions: ['llama3.1:8b', 'qwen2.5:7b'], placeholder: 'varsayılan (.env LLM_MODEL)' },
        { key: 'llm_timeout_ms', label: 'Model zaman aşımı (ms)', type: 'number', min: 1000, step: 1000, default: '180000', help: 'Yerel model ilk açılışta yavaş olabilir.' },
      ],
      outputs: [{ path: 'result', label: 'Sonuç' }, { path: 'steps', label: 'Adım sayısı' }],
    },
    gmail: {
      label: 'Gmail', sub: 'E-posta gönder', category: 'comm', icon: '✉', color: '#ea4335', type: 'email_send', idBase: 'gmail',
      desc: 'Gmail hesabınızdan e-posta gönderir (uygulama şifresiyle, SMTP).',
      fields: [
        credField('gmail'),
        { key: 'to', label: 'Alıcı(lar)', type: 'text', expr: true, required: true, placeholder: 'ali@ornek.com, ayse@ornek.com', help: 'Birden çok adresi virgülle ayırın ya da girdiden alın: {{ $trigger.alicilar }} (metin veya ["a@…", "b@…"] listesi).' },
        { key: 'cc', label: 'Bilgi (CC)', type: 'text', expr: true },
        { key: 'subject', label: 'Konu', type: 'text', expr: true, required: true },
        { key: 'text', label: 'İleti (düz metin)', type: 'textarea', rows: 6, expr: true },
        { key: 'html', label: 'İleti (HTML, isteğe bağlı)', type: 'textarea', rows: 3, expr: true },
        { key: 'from_name', label: 'Gönderen adı', type: 'text', placeholder: 'Örn: OtonomSistem' },
        { key: 'count', label: 'Kaç adet gönderilsin (1–10)', type: 'number', min: 1, max: 10, step: 1, expr: true, placeholder: '1', help: 'Kopyalar 1 sn arayla gider; konuya (1/3), (2/3)… eklenir. Örn: {{ $trigger.adet }}' },
      ],
      outputs: [{ path: 'message_id', label: 'Mesaj kimliği' }, { path: 'accepted', label: 'Kabul edilen alıcılar' }, { path: 'sent', label: 'Gönderilen adet' }],
    },
    whatsapp: {
      label: 'WhatsApp', sub: 'Mesaj gönder', category: 'comm', icon: 'WA', color: '#25d366', type: 'whatsapp_send', idBase: 'whatsapp',
      desc: 'Resmî WhatsApp Cloud API ile mesaj gönderir.',
      fields: [
        credField('whatsapp'),
        { key: 'to', label: 'Alıcı numara', type: 'text', expr: true, required: true, placeholder: '905321234567', help: 'Ülke koduyla; +, boşluk ve tire otomatik temizlenir.' },
        {
          key: 'message_type', label: 'Mesaj türü', type: 'select', default: 'text',
          options: [{ value: 'text', label: 'Serbest metin (son 24 saatte size yazan kişiye)' }, { value: 'template', label: 'Onaylı şablon' }],
        },
        { key: 'text', label: 'Mesaj', type: 'textarea', rows: 5, expr: true, showIf: (v) => (v.message_type || 'text') === 'text' },
        { key: 'template_name', label: 'Şablon adı', type: 'text', default: 'hello_world', showIf: (v) => v.message_type === 'template' },
        { key: 'template_language', label: 'Şablon dili', type: 'text', default: 'en_US', showIf: (v) => v.message_type === 'template', help: 'hello_world şablonu en_US dilindedir.' },
      ],
      outputs: [{ path: 'message_id', label: 'Mesaj kimliği' }, { path: 'to', label: 'Alıcı' }],
    },
    transform: {
      label: 'Veri Düzenle', sub: 'Alanları birleştir', category: 'core', icon: '{ }', color: '#3b82f6', type: 'transform', idBase: 'veri',
      desc: 'Önceki adımların verisinden yeni bir çıktı nesnesi oluşturur.',
      fields: [
        {
          key: 'output', label: 'Çıktı (JSON)', type: 'json', rows: 8, expr: true, required: true,
          default: '{\n  "sonuc": "{{ $trigger }}"\n}',
          help: 'Metin değerlerinin içinde {{ … }} ifadeleri kullanabilirsiniz.',
        },
      ],
      outputs: null, // çıktı alanları "output" anahtarlarından türetilir
    },
    code: {
      label: 'Kod', sub: 'JavaScript', category: 'core', icon: 'JS', color: '#eab308', type: 'code', idBase: 'kod',
      desc: 'Yalıtılmış sandbox içinde JavaScript çalıştırır. Girdi "input" değişkenindedir; bir değer döndürün.',
      fields: [
        { key: 'code', label: 'Kod (fonksiyon gövdesi)', type: 'code', rows: 10, required: true, default: 'return { uzunluk: JSON.stringify(input).length, girdi: input };' },
        { key: 'input', label: 'Girdi (input)', type: 'value', rows: 2, expr: true, default: '{{ $trigger }}' },
        { key: 'allow_network', label: 'Ağ erişimine izin ver', type: 'checkbox' },
      ],
      outputs: [],
    },
    http: {
      label: 'HTTP İsteği', sub: 'Herhangi bir API', category: 'core', icon: 'API', color: '#06b6d4', type: 'http_request', idBase: 'http',
      desc: 'İzin listesindeki bir adrese HTTP isteği yapar.',
      fields: [
        { key: 'method', label: 'Yöntem', type: 'select', default: 'GET', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({ value: m, label: m })) },
        { key: 'url', label: 'Adres (URL)', type: 'text', expr: true, required: true, placeholder: 'https://api.ornek.com/v1/…' },
        { key: 'headers', label: 'Başlıklar (JSON)', type: 'json', rows: 3, expr: true, placeholder: '{ "Authorization": "Bearer {{ $secrets.anahtar }}" }', help: 'Gizli değerler yalnızca burada {{ $secrets.AD }} olarak kullanılabilir.' },
        { key: 'query', label: 'Sorgu parametreleri (JSON)', type: 'json', rows: 2, expr: true },
        { key: 'body', label: 'Gövde', type: 'value', rows: 4, expr: true, showIf: (v) => !['GET', ''].includes(v.method || 'GET') },
        { key: 'response_type', label: 'Yanıt biçimi', type: 'select', default: 'auto', options: [{ value: 'auto', label: 'Otomatik' }, { value: 'json', label: 'JSON' }, { value: 'text', label: 'Metin' }] },
      ],
      outputs: [{ path: 'status', label: 'HTTP durum kodu' }, { path: 'body', label: 'Yanıt gövdesi' }, { path: 'headers', label: 'Yanıt başlıkları' }],
    },
    approval: {
      label: 'İnsan Onayı', sub: 'Durdur ve sor', category: 'core', icon: '✋', color: '#f97316', type: 'human_approval', idBase: 'onay',
      desc: 'Akışı durdurur; "Bekleyen onaylar" ekranından onay verilince devam eder.',
      fields: [
        { key: 'message', label: 'Onaylayana gösterilecek mesaj', type: 'textarea', rows: 3, expr: true, required: true, default: 'Devam edilsin mi?' },
        { key: 'details', label: 'Ayrıntılar (isteğe bağlı)', type: 'value', rows: 3, expr: true },
        { key: 'timeout_s', label: 'Bekleme süresi (saniye)', type: 'number', min: 60, step: 60, default: '86400' },
      ],
      outputs: [{ path: 'approved', label: 'Onaylandı mı' }, { path: 'comment', label: 'Yorum' }],
    },
  };

  const LLM_PROVIDER_KIND = { openai: 'openai', gemini: 'gemini', anthropic: 'anthropic', local: 'local' };
  const TYPE_KIND = { autonomous_agent: 'agent', email_send: 'gmail', whatsapp_send: 'whatsapp', transform: 'transform', code: 'code', http_request: 'http', human_approval: 'approval' };

  /** Motor düğüm tanımından katalog türünü bulur. */
  function kindOf(node) {
    if (node.type === 'llm_chat') return LLM_PROVIDER_KIND[node.params && node.params.provider] || 'local';
    return TYPE_KIND[node.type] || null;
  }

  function defaultValues(kind) {
    const values = {};
    for (const f of KINDS[kind].fields) {
      if (f.type === 'checkbox') values[f.key] = Boolean(f.default);
      else if (f.type === 'multi') values[f.key] = Array.isArray(f.default) ? [...f.default] : [];
      else values[f.key] = f.default !== undefined ? String(f.default) : '';
    }
    return values;
  }

  const isVisible = (f, values) => !f.showIf || f.showIf(values);
  const hasTemplate = (s) => /\{\{[\s\S]*\}\}/.test(s);

  /** Form değerlerini motor parametrelerine çevirir. Hataları { key, message } olarak döndürür. */
  function toParams(kind, values, extraParams) {
    const def = KINDS[kind];
    const params = { ...(extraParams || {}) };
    const errors = [];
    for (const f of def.fields) {
      delete params[f.key];
      if (!isVisible(f, values)) continue;
      const v = values[f.key];
      const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
      if (f.type === 'checkbox') {
        if (v) params[f.key] = true;
        continue;
      }
      if (empty) {
        if (f.required) errors.push({ key: f.key, message: `"${f.label}" boş bırakılamaz.` });
        continue;
      }
      switch (f.type) {
        case 'credential':
          if (!CRED_NAME_RE.test(v)) errors.push({ key: f.key, message: 'Geçersiz kimlik bilgisi adı.' });
          else params[f.key] = `{{ $secrets.${v} }}`;
          break;
        case 'number': {
          const s = String(v).trim();
          if (hasTemplate(s)) params[f.key] = s;
          else if (Number.isFinite(Number(s.replace(',', '.')))) params[f.key] = Number(s.replace(',', '.'));
          else errors.push({ key: f.key, message: `"${f.label}" bir sayı olmalı.` });
          break;
        }
        case 'json':
          try {
            params[f.key] = JSON.parse(v);
          } catch (e) {
            errors.push({ key: f.key, message: `"${f.label}" geçerli JSON değil: ${e.message}` });
          }
          break;
        case 'value': {
          // JSON olarak okunabiliyorsa değer, değilse metin/ifade.
          const s = v.trim();
          try {
            params[f.key] = /^[[{"\d-]|^(true|false|null)$/.test(s) ? JSON.parse(s) : s;
          } catch {
            params[f.key] = s;
          }
          break;
        }
        case 'multi':
          params[f.key] = [...v];
          break;
        default:
          params[f.key] = v;
      }
    }
    Object.assign(params, def.fixed || {});
    return { params, errors };
  }

  /** Motor parametrelerini form değerlerine çevirir; bilinmeyen parametreler extraParams'ta korunur. */
  function fromParams(kind, params) {
    const def = KINDS[kind];
    const values = defaultValues(kind);
    const extraParams = { ...(params || {}) };
    for (const k of Object.keys(def.fixed || {})) delete extraParams[k];
    for (const f of def.fields) {
      const p = params ? params[f.key] : undefined;
      delete extraParams[f.key];
      if (p === undefined) {
        // Kayıtlı bir tanımda olmayan alan boş kalmalı (varsayılan yalnızca yeni düğüme uygulanır).
        if (f.type === 'checkbox') values[f.key] = false;
        else if (f.type === 'multi') values[f.key] = [];
        else if (f.type !== 'select') values[f.key] = '';
        continue;
      }
      switch (f.type) {
        case 'credential': {
          const m = typeof p === 'string' ? CRED_TEMPLATE_RE.exec(p) : null;
          values[f.key] = m ? m[1] : '';
          break;
        }
        case 'checkbox':
          values[f.key] = Boolean(p);
          break;
        case 'multi':
          values[f.key] = Array.isArray(p) ? p.map(String) : [];
          break;
        case 'json':
          values[f.key] = JSON.stringify(p, null, 2);
          break;
        default:
          values[f.key] = typeof p === 'string' ? p : JSON.stringify(p, null, 2);
      }
    }
    return { values, extraParams };
  }

  /** "Kullanılabilir veriler" listesi için bir düğümün çıktı alanları. */
  function outputsOf(kind, values) {
    const def = KINDS[kind];
    if (kind === 'transform') {
      try {
        const out = JSON.parse(values.output || '{}');
        if (out && typeof out === 'object' && !Array.isArray(out)) return Object.keys(out).map((k) => ({ path: k, label: k }));
      } catch {
        /* geçersiz JSON: alan listesi yok */
      }
      return [];
    }
    return def.outputs || [];
  }

  /** "gpt", "gpt_2", "gpt_3"… */
  function uniqueId(base, taken) {
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
  }

  root.OtonomNodes = { CATEGORIES, CRED_TYPES, KINDS, NODE_ID_RE, CRED_NAME_RE, kindOf, defaultValues, toParams, fromParams, outputsOf, uniqueId, isVisible };
})(typeof window !== 'undefined' ? window : globalThis);
