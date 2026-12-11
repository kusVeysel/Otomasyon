// "📎 Dosya seç": bilgisayardaki bir PDF'i ya da fotoğrafı sisteme yükler.
// Dosya bir kez gateway'e gönderilir (/v1/files) ve karşılığında kısa bir başvuru alınır:
//   dosya://<kimlik>/<dosya adı>
// Bu başvuru girdi JSON'una yazılır; PDF'den Metin ve Görsel Anlama düğümleri dosyayı buradan okur.
// Yüklenen dosyalar varsayılan olarak 7 gün saklanır (FILE_RETENTION_DAYS).
(() => {
  const LIMITS = { pdf: 25, image: 5 }; // MB, sunucudaki sınırlarla aynı
  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

  function kindOf(file) {
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) return 'pdf';
    if (IMAGE_TYPES.includes(file.type) || /\.(png|jpe?g|gif|webp)$/i.test(file.name)) return 'image';
    if (/\.(heic|heif)$/i.test(file.name) || /heic|heif/i.test(file.type)) {
      throw new Error('iPhone HEIC fotoğrafları desteklenmiyor; fotoğrafı JPEG olarak kaydedip tekrar seçin.');
    }
    throw new Error('Yalnızca PDF, PNG, JPEG, GIF ve WebP dosyaları seçilebilir.');
  }

  // Dosyanın hangi girdi alanına yazılacağı: akışta PDF düğümünün `url` / görsel düğümünün `image_url`
  // alanında kullanılan {{ $trigger.X }} → X. Bulunamazsa ada göre tahmin, en son "dosya".
  function targetKey(kind, def, payload) {
    const want = kind === 'pdf' ? { type: 'pdf_text', params: ['url', 'data_base64'] } : { type: 'image_analyze', params: ['image_url', 'image_base64'] };
    for (const n of def?.nodes ?? []) {
      if (n.type !== want.type) continue;
      for (const p of want.params) {
        const m = /\{\{\s*\$trigger\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/.exec(String(n.params?.[p] ?? ''));
        if (m) return m[1];
      }
    }
    const re = kind === 'pdf' ? /pdf|belge|dosya|fatura/i : /gorsel|görsel|resim|foto|image|fis|fiş/i;
    return Object.keys(payload ?? {}).find((k) => re.test(k)) ?? (kind === 'pdf' ? 'pdf_adresi' : 'gorsel_adresi');
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => reject(new Error('Dosya okunamadı.'));
      r.readAsDataURL(file);
    });
  }

  async function upload(file, def, payload, progress = () => {}) {
    const kind = kindOf(file);
    if (file.size > LIMITS[kind] * 1024 * 1024) {
      throw new Error(`${kind === 'pdf' ? 'PDF' : 'Görsel'} en fazla ${LIMITS[kind]} MB olabilir (seçilen: ${(file.size / 1024 / 1024).toFixed(1)} MB).`);
    }
    progress(`📎 "${file.name}" yükleniyor…`);
    const data_base64 = await readAsBase64(file);
    const res = await fetch('/api/v1/files', {
      method: 'POST',
      headers: { 'x-otonom-ui': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ name: file.name, data_base64 }),
    });
    let data = null;
    try { data = await res.json(); } catch { /* boş */ }
    if (!res.ok) throw new Error(data?.error?.message ?? `HTTP ${res.status}`);
    return { ref: data.file.ref, key: targetKey(kind, def, payload), file: data.file };
  }

  window.OtonomFiles = { upload, targetKey };
})();
