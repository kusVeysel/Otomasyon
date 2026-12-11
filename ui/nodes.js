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
    { id: 'web', label: 'Web\'den Veri' },
    { id: 'media', label: 'Belge ve Görsel' },
    { id: 'logic', label: 'Mantık ve Akış' },
    { id: 'core', label: 'Veri ve Kod' },
  ];

  const CONDITION_OPS = [
    { value: 'equals', label: 'eşittir' },
    { value: 'not_equals', label: 'eşit değildir' },
    { value: 'contains', label: 'içerir' },
    { value: 'not_contains', label: 'içermez' },
    { value: 'starts_with', label: 'ile başlar' },
    { value: 'ends_with', label: 'ile biter' },
    { value: 'gt', label: 'büyüktür (>)' },
    { value: 'gte', label: 'büyük veya eşittir (≥)' },
    { value: 'lt', label: 'küçüktür (<)' },
    { value: 'lte', label: 'küçük veya eşittir (≤)' },
    { value: 'is_empty', label: 'boştur' },
    { value: 'is_not_empty', label: 'boş değildir' },
    { value: 'is_true', label: 'doğrudur (evet/true/1)' },
    { value: 'is_false', label: 'yanlıştır' },
  ];
  const UNARY_OPS = new Set(['is_empty', 'is_not_empty', 'is_true', 'is_false']);
  const NUMERIC_OPS = new Set(['gt', 'gte', 'lt', 'lte']);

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
      fields: [credField('gemini'), modelField(['gemini-flash-latest', 'gemini-flash-lite-latest'], 'gemini-flash-latest'), systemField, promptField, temperatureField, maxTokensField, jsonField],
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
        { key: 'to', label: 'Alıcı(lar)', type: 'text', expr: true, required: true, default: '{{ $trigger.alicilar }}', placeholder: 'ali@ornek.com, ayse@ornek.com', help: 'Birden çok adresi virgülle ayırın ya da girdiden alın: {{ $trigger.alicilar }} (metin veya ["a@…", "b@…"] listesi).' },
        { key: 'cc', label: 'Bilgi (CC)', type: 'text', expr: true },
        { key: 'subject', label: 'Konu', type: 'text', expr: true, required: true },
        { key: 'text', label: 'İleti (düz metin)', type: 'textarea', rows: 6, expr: true },
        { key: 'html', label: 'İleti (HTML, isteğe bağlı)', type: 'textarea', rows: 3, expr: true },
        { key: 'from_name', label: 'Gönderen adı', type: 'text', expr: true, default: '{{ $trigger.gonderen }}', placeholder: 'Örn: {{ $trigger.gonderen }}', help: 'Girdi JSON\'undaki "gonderen" alanından gelir. Boşsa Gmail hesabınızdaki adınız görünür.' },
        { key: 'count', label: 'Kaç adet gönderilsin (1–10)', type: 'number', min: 1, max: 10, step: 1, expr: true, default: '{{ $trigger.adet }}', placeholder: '1', help: 'Kopyalar 1 sn arayla gider; konuya (1/3), (2/3)… eklenir. Örn: {{ $trigger.adet }}' },
      ],
      outputs: [{ path: 'message_id', label: 'Mesaj kimliği' }, { path: 'accepted', label: 'Kabul edilen alıcılar' }, { path: 'sent', label: 'Gönderilen adet' }],
      // Düğüm eklenince tetikleyicinin girdi JSON'una (yoksa) eklenen alanlar: alıcılar her zaman JSON'dan gelir.
      sampleInput: { alicilar: ['ornek@gmail.com'], gonderen: '', adet: 1 },
    },
    whatsapp: {
      label: 'WhatsApp', sub: 'Mesaj gönder', category: 'comm', icon: 'WA', color: '#25d366', type: 'whatsapp_send', idBase: 'whatsapp',
      desc: 'Resmî WhatsApp Cloud API ile mesaj gönderir.',
      fields: [
        credField('whatsapp'),
        { key: 'to', label: 'Alıcı numara', type: 'text', expr: true, required: true, default: '{{ $trigger.telefon }}', placeholder: '905321234567', help: 'Ülke koduyla; +, boşluk ve tire otomatik temizlenir.' },
        {
          key: 'message_type', label: 'Mesaj türü', type: 'select', default: 'text',
          options: [{ value: 'text', label: 'Serbest metin (son 24 saatte size yazan kişiye)' }, { value: 'template', label: 'Onaylı şablon' }],
        },
        { key: 'text', label: 'Mesaj', type: 'textarea', rows: 5, expr: true, showIf: (v) => (v.message_type || 'text') === 'text' },
        { key: 'template_name', label: 'Şablon adı', type: 'text', default: 'hello_world', showIf: (v) => v.message_type === 'template' },
        { key: 'template_language', label: 'Şablon dili', type: 'text', default: 'en_US', showIf: (v) => v.message_type === 'template', help: 'hello_world şablonu en_US dilindedir.' },
      ],
      outputs: [{ path: 'message_id', label: 'Mesaj kimliği' }, { path: 'to', label: 'Alıcı' }],
      sampleInput: { telefon: '905321234567' },
    },
    condition: {
      label: 'Koşul (Eğer)', sub: 'Evet / Hayır dalı', category: 'logic', icon: 'IF', color: '#a855f7', type: 'condition', idBase: 'kosul', branches: true,
      desc: 'Bir değeri kontrol eder. Akış, sonuca göre "Evet" ya da "Hayır" çıkışına bağlı düğümlerle devam eder; diğer dal atlanır.',
      fields: [
        { key: 'value', label: 'Kontrol edilecek değer', type: 'text', expr: true, required: true, placeholder: '{{ $nodes.siniflandir.data.payload.json.aciliyet }}', help: 'Genellikle önceki bir adımın verisi: sağdaki listeden seçin.' },
        { key: 'operator', label: 'Koşul', type: 'select', default: 'equals', options: CONDITION_OPS },
        { key: 'compare', label: 'Karşılaştırılacak değer', type: 'text', expr: true, placeholder: 'yüksek', showIf: (v) => !UNARY_OPS.has(v.operator || 'equals'), help: 'Sayılar sayı olarak karşılaştırılır (10 > 9).' },
        { key: 'case_sensitive', label: 'Büyük/küçük harf duyarlı', type: 'checkbox', showIf: (v) => !UNARY_OPS.has(v.operator || 'equals') && !NUMERIC_OPS.has(v.operator || 'equals') },
      ],
      outputs: [{ path: 'passed', label: 'Koşul sağlandı mı' }, { path: 'value', label: 'Kontrol edilen değer' }],
    },
    datetime: {
      label: 'Tarih / Saat', sub: 'Bugün, yarın…', category: 'logic', icon: '📅', color: '#0ea5e9', type: 'datetime', idBase: 'tarih',
      desc: 'Şu anki (ya da ileri/geri kaydırılmış) tarihi Türkçe biçimlerde verir: 10.12.2026, 08:00, Perşembe…',
      fields: [
        { key: 'timezone', label: 'Saat dilimi', type: 'text', suggestions: ['Europe/Istanbul', 'UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York'], placeholder: 'Europe/Istanbul' },
        { key: 'add_days', label: 'Gün ekle (yarın = 1, dün = -1)', type: 'number', step: 1, expr: true, placeholder: '0' },
        { key: 'add_hours', label: 'Saat ekle', type: 'number', step: 1, expr: true, placeholder: '0' },
      ],
      outputs: [
        { path: 'date', label: 'Tarih (10.12.2026)' }, { path: 'time', label: 'Saat (08:00)' }, { path: 'text', label: 'Uzun (10 Aralık 2026 Perşembe, 08:00)' },
        { path: 'weekday', label: 'Gün adı' }, { path: 'month_name', label: 'Ay adı' }, { path: 'hour', label: 'Saat (sayı)' }, { path: 'iso', label: 'ISO zaman' },
      ],
    },
    web_page: {
      label: 'Web Sayfası Oku', sub: 'Sayfanın metni', category: 'web', icon: 'WEB', color: '#14b8a6', type: 'web_page', idBase: 'sayfa',
      desc: 'Bir web sayfasını açar, reklam/menü gibi kısımları atıp okunabilir metnini çıkarır. Özetlemek için arkasına bir LLM düğümü bağlayın.',
      fields: [
        { key: 'url', label: 'Sayfa adresi', type: 'text', expr: true, required: true, placeholder: 'https://tr.wikipedia.org/wiki/İzmir', help: 'Sitenin alan adı .env içindeki HTTP_EGRESS_ALLOWLIST listesinde olmalı.' },
        { key: 'max_chars', label: 'En fazla karakter', type: 'number', min: 100, max: 200000, step: 100, placeholder: '20000', help: 'Yerel modeller için 4000–6000 yeterli; çok uzun metin modeli yavaşlatır.' },
      ],
      outputs: [{ path: 'text', label: 'Sayfa metni' }, { path: 'title', label: 'Sayfa başlığı' }, { path: 'url', label: 'Adres' }, { path: 'length', label: 'Metin uzunluğu' }],
    },
    rss: {
      label: 'RSS / Haber Oku', sub: 'Son haberler', category: 'web', icon: 'RSS', color: '#f59e0b', type: 'rss_read', idBase: 'haberler',
      desc: 'Bir haber sitesinin ya da blogun RSS/Atom akışındaki son yazıları okur.',
      fields: [
        { key: 'url', label: 'RSS adresi', type: 'text', expr: true, required: true, suggestions: ['https://feeds.bbci.co.uk/turkce/rss.xml'], placeholder: 'https://feeds.bbci.co.uk/turkce/rss.xml', help: 'Sitenin alan adı HTTP_EGRESS_ALLOWLIST listesinde olmalı.' },
        { key: 'limit', label: 'Kaç haber', type: 'number', min: 1, max: 50, step: 1, expr: true, placeholder: '10' },
      ],
      outputs: [{ path: 'text', label: 'Haber listesi (metin)' }, { path: 'items', label: 'Haberler (liste)' }, { path: 'count', label: 'Haber sayısı' }, { path: 'title', label: 'Akış adı' }],
    },
    pdf: {
      label: 'PDF\'den Metin', sub: 'Belgeyi oku', category: 'media', icon: 'PDF', color: '#dc2626', type: 'pdf_text', idBase: 'pdf',
      desc: 'Bir PDF\'in metnini çıkarır (fatura, sözleşme, rapor…). Özetlemek ya da bilgi çıkarmak için arkasına bir LLM düğümü bağlayın.',
      fields: [
        { key: 'url', label: 'PDF (dosya ya da adres)', type: 'text', expr: true, default: '{{ $trigger.pdf_adresi }}', placeholder: 'https://ornek.com/belge.pdf', help: 'Bilgisayarınızdaki PDF için: çalıştırırken girdinin üstündeki 📎 Dosya seç düğmesini kullanın; alana dosya://… yazılır. İnternetteki PDF için https:// adresi (alan adı HTTP_EGRESS_ALLOWLIST listesinde olmalı). En fazla 25 MB.' },
        { key: 'data_base64', label: 'ya da PDF içeriği (base64)', type: 'textarea', rows: 2, expr: true, placeholder: '{{ $trigger.pdf_base64 }}', help: 'Adres yerine dosyanın kendisi (örn. webhook ile gelen). "data:application/pdf;base64,…" biçimi de olur.' },
        { key: 'max_pages', label: 'En fazla sayfa', type: 'number', min: 1, max: 500, step: 1, expr: true, placeholder: '50' },
        { key: 'max_chars', label: 'En fazla karakter', type: 'number', min: 100, max: 500000, step: 100, expr: true, placeholder: '50000', help: 'Yerel modeller için 6000–10000 yeterli; uzun metin modeli yavaşlatır.' },
      ],
      outputs: [
        { path: 'text', label: 'PDF metni' }, { path: 'title', label: 'Belge başlığı' }, { path: 'pages', label: 'Okunan sayfa' },
        { path: 'total_pages', label: 'Toplam sayfa' }, { path: 'has_text', label: 'Metin var mı (taranmışsa hayır)' }, { path: 'truncated', label: 'Kısaltıldı mı' },
      ],
      sampleInput: { pdf_adresi: 'https://ornek.com/belge.pdf' },
    },
    vision: {
      label: 'Görsel Anlama', sub: 'Fotoğraf / ekran görüntüsü', category: 'media', icon: '👁', color: '#db2777', type: 'image_analyze', idBase: 'gorsel',
      desc: 'Bir görseli yapay zekâya yorumlatır: içinde ne var, üstündeki yazı, fiş/fatura bilgisi, grafik… (Gemini, ChatGPT, Claude ya da yerel görsel model).',
      fields: [
        {
          key: 'provider', label: 'Yapay zekâ', type: 'select', default: 'gemini',
          options: [
            { value: 'gemini', label: 'Gemini (Google) — ücretsiz katmanı var' },
            { value: 'openai', label: 'ChatGPT (OpenAI)' },
            { value: 'anthropic', label: 'Claude (Anthropic)' },
            { value: 'local', label: 'Yerel model (Ollama, görsel destekli model gerekir)' },
          ],
        },
        { key: 'credential', label: 'Kimlik bilgisi', type: 'credential', credType: (v) => v.provider || 'gemini', required: true, showIf: (v) => (v.provider || 'gemini') !== 'local' },
        { key: 'image_url', label: 'Görsel (dosya ya da adres)', type: 'text', expr: true, default: '{{ $trigger.gorsel_adresi }}', placeholder: 'https://ornek.com/foto.jpg', help: 'Bilgisayarınızdaki fotoğraf için: çalıştırırken girdinin üstündeki 📎 Dosya seç düğmesini kullanın; alana dosya://… yazılır. İnternetteki görsel için https:// adresi (alan adı HTTP_EGRESS_ALLOWLIST listesinde olmalı). PNG, JPEG, WebP ya da GIF; en fazla 5 MB.' },
        { key: 'image_base64', label: 'ya da görsel içeriği (base64)', type: 'textarea', rows: 2, expr: true, placeholder: '{{ $trigger.gorsel_base64 }}', help: '"data:image/png;base64,…" biçimi de olur.' },
        {
          key: 'prompt', label: 'Ne sorulsun?', type: 'textarea', rows: 4, expr: true,
          placeholder: 'Boş bırakılırsa: "Bu görselde ne var? Türkçe ve ayrıntılı anlat. Görselde yazı varsa aynen aktar."',
          help: 'Örn: "Bu fişteki mağaza adını, tarihi ve toplam tutarı JSON olarak ver: {magaza, tarih, toplam}" (+ JSON seçeneğini açın).',
        },
        { key: 'model', label: 'Model', type: 'text', suggestions: ['gemini-flash-latest', 'gemini-flash-lite-latest', 'gpt-5-mini', 'claude-sonnet-5-5', 'gemma3:4b', 'qwen2.5vl:7b', 'llava:7b'], placeholder: 'varsayılan (Gemini: flash-lite, yerelde gemma3:4b)', help: 'Yerel model görsel destekli olmalı: ollama pull gemma3:4b (~3 GB).' },
        systemField,
        { ...temperatureField, showIf: (v) => v.provider !== 'anthropic' },
        maxTokensField,
        jsonField,
      ],
      outputs: [...LLM_OUTPUTS, { path: 'image', label: 'Görsel bilgisi (tür, boyut)' }],
      sampleInput: { gorsel_adresi: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a7/Camponotus_flavomarginatus_ant.jpg/330px-Camponotus_flavomarginatus_ant.jpg' },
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
      label: 'HTTP İsteği', sub: 'Herhangi bir API', category: 'web', icon: 'API', color: '#06b6d4', type: 'http_request', idBase: 'http',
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
      label: 'İnsan Onayı', sub: 'Durdur ve sor', category: 'logic', icon: '✋', color: '#f97316', type: 'human_approval', idBase: 'onay',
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
  const TYPE_KIND = {
    autonomous_agent: 'agent', email_send: 'gmail', whatsapp_send: 'whatsapp', transform: 'transform', code: 'code', http_request: 'http', human_approval: 'approval',
    condition: 'condition', datetime: 'datetime', web_page: 'web_page', rss_read: 'rss', pdf_text: 'pdf', image_analyze: 'vision',
  };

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

  // ---- Zamanlayıcı (cron) yardımcıları -----------------------------------------------------------------
  // Motor 5 alanlı cron kullanır: dakika saat ay-günü ay hafta-günü. Form <-> cron dönüşümü ve
  // sonraki çalışma zamanı (motordaki schedule.ts ile aynı kurallar).

  const WEEKDAY_NAMES = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
  const SCHEDULE_MODES = [
    { value: 'daily', label: 'Her gün' },
    { value: 'weekdays', label: 'Hafta içi her gün (Pzt–Cum)' },
    { value: 'weekly', label: 'Haftada bir' },
    { value: 'monthly', label: 'Ayda bir' },
    { value: 'hourly', label: 'Her saat' },
    { value: 'minutes', label: 'Her birkaç dakikada' },
    { value: 'custom', label: 'Özel (cron ifadesi)' },
  ];
  const pad2 = (n) => String(n).padStart(2, '0');

  function cronToForm(cron) {
    const f = { mode: 'custom', time: '08:00', minute: 0, every: 15, weekday: 1, monthday: 1, cron: cron || '0 8 * * *' };
    const p = (cron || '').trim().split(/\s+/);
    if (p.length !== 5) return f;
    const [mi, h, dom, mon, dow] = p;
    const num = (s, max) => (/^\d{1,2}$/.test(s) && Number(s) <= max ? Number(s) : null);
    const m = num(mi, 59);
    const hr = num(h, 23);
    if (mon !== '*') return f;
    if (m !== null && hr !== null) {
      f.time = `${pad2(hr)}:${pad2(m)}`;
      if (dom === '*' && dow === '*') f.mode = 'daily';
      else if (dom === '*' && dow === '1-5') f.mode = 'weekdays';
      else if (dom === '*' && num(dow, 7) !== null) {
        f.mode = 'weekly';
        f.weekday = num(dow, 7) % 7;
      } else if (dow === '*' && num(dom, 31) !== null) {
        f.mode = 'monthly';
        f.monthday = num(dom, 31);
      }
      return f;
    }
    if (m !== null && h === '*' && dom === '*' && dow === '*') return { ...f, mode: 'hourly', minute: m };
    const step = /^\*\/(\d{1,2})$/.exec(mi);
    if (step && h === '*' && dom === '*' && dow === '*') return { ...f, mode: 'minutes', every: Number(step[1]) };
    return f;
  }

  function formToCron(f) {
    const [hh, mm] = /^(\d{1,2}):(\d{2})$/.test(f.time || '') ? f.time.split(':').map(Number) : [8, 0];
    switch (f.mode) {
      case 'daily': return `${mm} ${hh} * * *`;
      case 'weekdays': return `${mm} ${hh} * * 1-5`;
      case 'weekly': return `${mm} ${hh} * * ${f.weekday}`;
      case 'monthly': return `${mm} ${hh} ${f.monthday} * *`;
      case 'hourly': return `${f.minute} * * * *`;
      case 'minutes': return `*/${f.every} * * * *`;
      default: return (f.cron || '').trim();
    }
  }

  function describeCron(cron) {
    const f = cronToForm(cron);
    switch (f.mode) {
      case 'daily': return `Her gün ${f.time}`;
      case 'weekdays': return `Hafta içi her gün ${f.time}`;
      case 'weekly': return `Her ${WEEKDAY_NAMES[f.weekday]} ${f.time}`;
      case 'monthly': return `Her ayın ${f.monthday}. günü ${f.time}`;
      case 'hourly': return `Her saat :${pad2(f.minute)}`;
      case 'minutes': return `Her ${f.every} dakikada bir`;
      default: return `cron: ${cron}`;
    }
  }

  function parseCronField(text, min, max) {
    const out = new Set();
    for (const part of text.split(',')) {
      const m = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
      if (!m) throw new Error(`geçersiz parça "${part}"`);
      const step = m[2] === undefined ? 1 : Number(m[2]);
      if (step < 1) throw new Error('adım 1 veya daha büyük olmalı');
      let lo = min;
      let hi = max;
      if (m[1] !== '*') {
        const [a, b] = m[1].split('-').map(Number);
        lo = a;
        hi = b ?? (m[2] === undefined ? a : max);
      }
      if (lo < min || hi > max || lo > hi) throw new Error(`"${part}" ${min}–${max} aralığında değil`);
      for (let v = lo; v <= hi; v += step) out.add(v);
    }
    return out;
  }

  /** Cron ifadesini doğrular; geçersizse Türkçe hata mesajı fırlatır. */
  function parseCron(cron) {
    const p = (cron || '').trim().split(/\s+/);
    if (p.length !== 5) throw new Error('5 alan olmalı: dakika saat gün ay haftanın-günü');
    const names = ['dakika', 'saat', 'ayın günü', 'ay', 'haftanın günü'];
    const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
    const sets = p.map((t, i) => {
      try {
        return parseCronField(t, ranges[i][0], ranges[i][1]);
      } catch (e) {
        throw new Error(`${names[i]}: ${e.message}`);
      }
    });
    if (sets[4].has(7)) sets[4].add(0);
    return { minute: sets[0], hour: sets[1], dom: sets[2], month: sets[3], dow: sets[4], domR: p[2] !== '*', dowR: p[4] !== '*' };
  }

  /** Sonraki çalışma zamanı (Date) ya da null. Saat saat ilerler; dakikalar saat içinde hesaplanır. */
  function nextCronRun(cron, timezone, after) {
    let spec;
    try {
      spec = parseCron(cron);
    } catch {
      return null;
    }
    let fmt;
    try {
      fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'Europe/Istanbul', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
    } catch {
      return null;
    }
    const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const MIN = 60000;
    const start = Math.floor((after || new Date()).getTime() / MIN) * MIN + MIN;
    let t = start;
    for (let i = 0; i < 24 * 400; i++) {
      const parts = {};
      for (const x of fmt.formatToParts(new Date(t))) parts[x.type] = x.value;
      const minute = Number(parts.minute);
      const hourStart = t - minute * MIN;
      const hour = Number(parts.hour);
      const day = Number(parts.day);
      const dayOk = spec.domR && spec.dowR ? spec.dom.has(day) || spec.dow.has(WD[parts.weekday]) : spec.dom.has(day) && spec.dow.has(WD[parts.weekday]);
      if (dayOk && spec.month.has(Number(parts.month)) && spec.hour.has(hour)) {
        for (let m = minute; m < 60; m++) if (spec.minute.has(m)) return new Date(hourStart + m * MIN);
      }
      t = hourStart + 60 * MIN;
    }
    return null;
  }

  /** "gpt", "gpt_2", "gpt_3"… */
  function uniqueId(base, taken) {
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
  }

  root.OtonomNodes = {
    CATEGORIES, CRED_TYPES, KINDS, NODE_ID_RE, CRED_NAME_RE, kindOf, defaultValues, toParams, fromParams, outputsOf, uniqueId, isVisible,
    SCHEDULE_MODES, WEEKDAY_NAMES, cronToForm, formToCron, describeCron, parseCron, nextCronRun,
  };
})(typeof window !== 'undefined' ? window : globalThis);
