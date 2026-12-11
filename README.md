# OtonomSistem

**Kendi bilgisayarınızda çalışan, sürükle-bırak iş akışı otomasyon sistemi.** n8n'e benzer: düğümleri tuvale
sürükleyip birbirine bağlarsınız, akış belirlediğiniz saatte ya da bir olay geldiğinde kendiliğinden çalışır.
Farkı, her şeyin yerelde (local-first) ve sıfır güven (zero-trust) ilkesiyle çalışmasıdır. Şifreler kasada
şifreli durur, kod yalıtılmış bir ortamda çalışır, dış dünyaya yalnızca izin verdiğiniz adreslere çıkılır.

```
⏰ Zamanlayıcı ─┬─ 📅 Tarih ──────────────────────────────────────┐
  (07:45)      ├─ 🌦 Hava (API) ─ ❓ Yağış ≥ %50? ─ Evet ☔ / Hayır ☀️ ┼─ 🤖 LLM: brifing yaz ─ ✉ Gmail
               └─ 📰 RSS haberler ─ 🤖 LLM: analiz ─ ❓ Önemli mi? ─ Evet ─ ✉ Uyarı maili
```
<sub>Örnek: `examples/sabah-brifingi.json`</sub>

---

## Neler yapabilir?

- **Görsel editör:** düğümleri sürükleyip bağlayın. Bir düğüme tıklayınca ne işe yaradığını, nasıl kullanıldığını
  ve örneklerini anlatan bir bilgi penceresi açılır.
- **Zamanlayıcı:** her gün 08:00, hafta içi, haftada bir, her N dakika ya da özel cron ifadesiyle kendiliğinden çalışma.
- **Yapay zekâ:** ChatGPT, Gemini, Claude ya da bilgisayarınızdaki yerel model (Ollama). Yerel modelde veri
  dışarı çıkmaz. Araç kullanabilen **otonom ajan** düğümü de var.
- **İletişim:** Gmail ile e-posta, resmî WhatsApp Cloud API ile mesaj.
- **Web'den veri:** web sayfası metni, RSS/haber akışı, herhangi bir JSON API'si.
- **Belge ve görsel:** PDF'ten metin çıkarma (fatura, rapor, sözleşme) ve görsel anlama (fotoğraf, fiş, ekran
  görüntüsü; üstündeki yazıyı da okur).
- **Mantık:** Koşul (Evet/Hayır dalları), insan onayı, tarih/saat, veri düzenleme, JavaScript kodu (yalıtılmış ortamda).
- **Dayanıklılık:** hata olursa yeniden deneme, Saga telafisi, her çalıştırmanın adım adım kaydı, tekrar
  gönderilen isteklerin ikinci kez çalışmaması (idempotency).

## Hızlı başlangıç

**Gerekenler:** [Docker Desktop](https://www.docker.com/products/docker-desktop/). Yerel yapay zekâ için
isteğe bağlı olarak [Ollama](https://ollama.com) (`ollama pull llama3.1:8b`).

```bash
# 1) Ayar dosyası: şablonu kopyalayın ve üç CHANGE_ME değerini rastgele değerlerle değiştirin
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"   # her biri için ayrı çalıştırın

# 2) Başlatın (ilk seferde imajlar derlenir)
docker compose up -d --build

# 3) Tarayıcıda açın
#    http://127.0.0.1:3000
```

Windows'ta `ui\baslat.cmd` dosyasına çift tıklamak servisleri başlatıp arayüzü açar.

> Ollama'yı Windows'a doğrudan kurduysanız `.env` içinde `LLM_BASE_URL=http://host.docker.internal:11434` yapın.
> Ollama'yı Docker içinde çalıştırmak isterseniz `docker compose --profile llm up -d` kullanın.

### İlk akışınız (2 dakika)

1. Arayüzde **🔑 Kimlik bilgileri** → Gmail türünde ekleyin: Gmail adresiniz ve Google'dan alacağınız
   16 haneli *uygulama şifresi* (normal şifre çalışmaz).
2. **+ Yeni akış** → soldan **Gmail** düğümünü tuvale sürükleyin. Alıcı, gönderen ve adet alanları otomatik olarak
   tetikleyicinin girdi JSON'una bağlanır (`{{ $trigger.alicilar }}` …).
3. Tetikleyiciye tıklayıp girdi JSON'unda `alicilar`, `konu` ve `mesaj` alanlarını doldurun, sonra **▶ Çalıştır**'a basın.
4. Her gün çalışsın istiyorsanız tetikleyiciyi **⏰ Zamanlayıcı** yapın ve saati seçin.

Hazır örnekleri yüklemek için: **JSON'dan içe aktar…** → `examples/` klasöründeki bir dosyanın içeriğini yapıştırın.

## Düğümler

| Kategori | Düğümler |
|---|---|
| Tetikleyici | ▶ Manuel · ⏰ Zamanlayıcı (cron) · ⇢ Webhook (HMAC imzalı) |
| Yapay Zekâ | ChatGPT · Gemini · Claude · Yerel LLM (Ollama) · Otonom Ajan |
| İletişim | Gmail · WhatsApp (Cloud API) |
| Web'den Veri | Web Sayfası Oku · RSS / Haber Oku · HTTP İsteği |
| Belge ve Görsel | PDF'den Metin · Görsel Anlama (Gemini / ChatGPT / Claude / yerel görsel model) |
| Mantık ve Akış | Koşul (Evet/Hayır) · Tarih / Saat · İnsan Onayı |
| Veri ve Kod | Veri Düzenle · Kod (JavaScript, yalıtılmış ortam) |

Düğümler birbirinin çıktısını ifadelerle kullanır: `{{ $nodes.haberler.data.payload.text }}`,
`{{ $trigger.alicilar }}`. Gizli değerler (`{{ $secrets.gmail }}`) yalnızca kimlik bilgisi alanında çözülür.
Çıktılara, kayıtlara ve LLM'e asla düz metin olarak geçmez.

## Hazır örnek akışlar (`examples/`)

| Dosya | Ne yapar |
|---|---|
| `sabah-brifingi.json` | Hafta içi 07:45: hava + haber + tarih → LLM brifingi → mail; önemli haber varsa ayrıca uyarı |
| `gunluk-hava-maili.json` | Her sabah hava tahmini ve yorum maili |
| `haber-ozeti.json` | Hafta içi 09:00 BBC Türkçe haber özeti maili |
| `musteri-yonlendirme.json` | Müşteri mesajını sınıflandırır; acilse ekibe mail, değilse yanıt taslağı |
| `web-sayfasi-ozet.json` | Verilen web sayfasını okuyup 5 maddede özetler |
| `pdf-ozet.json` | PDF'in metnini çıkarır, yerel LLM ile 5 maddede özetler; taranmış PDF'i Koşul ile ayırır |
| `gorsel-anlat.json` | Görseli Gemini'ye yorumlatır: açıklama, görseldeki yazı, başlık ve etiketler (JSON) |
| `ajan-hava.json` / `ajan-musteri.json` | Otonom ajan örnekleri (araç kullanan yerel model) |
| `order-saga.json` | Webhook + insan onayı + Saga telafisi (API kullanımını gösteren teknik örnek) |

Mail atan örneklerde alıcılar (`alicilar`) ve gönderen adı (`gonderen`) girdi JSON'unda durur. Önce kendi
adresinizle deneyin. Zamanlanmış akışlar kaydedildiği anda çalışmaya başlar; **⏸ Durdur** ile kapatılır.

## Güvenlik

| Önlem | Ayrıntı |
|---|---|
| Yalnızca bu bilgisayar | Arayüz (`3000`) ve API (`8080`) yalnızca `127.0.0.1` üzerinde açılır |
| Şifreli kasa | Kimlik bilgileri zarf şifrelemeyle saklanır (kayıt başına anahtar + AES-256-GCM). Kaydedilen değer bir daha gösterilmez |
| Dışarı çıkış izni | Düğümler yalnızca `.env` → `HTTP_EGRESS_ALLOWLIST` içindeki sitelere bağlanır. Özel/iç ağ adresleri (SSRF) engellenir |
| Yalıtılmış kod | Kod düğümü internete kapalı, salt okunur, kaynakları sınırlı ayrı bir kapsayıcıda çalışır |
| Güvenli ifadeler | `{{ }}` motoru kendi ayrıştırıcısını kullanır: `eval` yok, prototip erişimi yok |
| Webhook | Akış başına HMAC-SHA256 imzası, zaman damgası ve tekrar oynatma (replay) koruması |
| Kayıt ve maskeleme | Değiştirilemez (hash zincirli) denetim kaydı. Çıktılardaki e-posta, telefon, token gibi veriler maskelenir |
| Sertleştirilmiş kapsayıcılar | Salt okunur dosya sistemi, tüm yetkiler kapalı, `no-new-privileges`. Arayüz veritabanını göremez |

**Yapmanız gerekenler:**
- `.env` dosyasını asla paylaşmayın ya da commit etmeyin (`.gitignore` içinde).
- `CHANGE_ME` değerlerini değiştirin. Sistem bu değerlerle açılmayı reddeder.
- Gerçek kullanımda isimli API anahtarları (`POST /v1/tokens`) oluşturup `BOOTSTRAP_ADMIN_TOKEN` değerini kaldırın.
- İzin listesine yalnızca gerçekten kullandığınız siteleri ekleyin. `*` her siteye izin verir.

## Sürekli açık çalıştırma

Tüm servisler `restart: unless-stopped` ile tanımlıdır: Docker Desktop açıldığında kendiliğinden kalkarlar.
Docker Desktop'ta *Start when you sign in* ayarını açmanız ve bilgisayarın uykuya geçmemesi yeterlidir.
Windows açılışında Docker'ın hazır olmasını bekleyip servisleri kaldıran betik: `scripts/otomatik-baslat.cmd`
(Başlangıç klasörüne kısayolunu koyun). Bilgisayar kapalıyken çalışması için sistemi küçük bir sunucuya
(VPS ya da mini PC) taşımanız gerekir. Ayrıntılar [`docs/KULLANIM.md`](docs/KULLANIM.md) içinde.

## Proje yapısı

```
apps/
  api-gateway/      REST API, webhook, onaylar, yetkilendirme, hız sınırı
  worker/           Akışları çalıştıran işçi + zamanlayıcı
  sandbox-runner/   Kod düğümü için yalıtılmış çalışma ortamı
packages/
  orchestrator/     Akış doğrulama, durum makinesi, düğümler (LLM, Gmail, Web, RSS, Koşul…)
  agent-runtime/    Otonom ajan döngüsü
  expression-engine/ {{ }} ifade motoru
  vault/            Şifreli kimlik bilgisi kasası
  sandbox-protocol/ Worker ↔ sandbox iletişim protokolü
  shared/           Ortak tipler, loglama, maskeleme, denetim kaydı
ui/                 Web arayüzü (editör, kimlik bilgileri, çalıştırma ekranı)
migrations/         PostgreSQL şeması
examples/           Hazır akışlar
scripts/            Yardımcı betikler (otomatik başlatma, ajan deneme, onay verme, webhook gönderme)
tests/              Birim ve uçtan uca testler
docs/               Kılavuzlar
```

## Geliştirme

```bash
pnpm install
pnpm build
pnpm test          # birim + sandbox testleri
pnpm typecheck
```

Docker imajlarını kaynak değişikliğinden sonra yenilemek için: `docker compose up -d --build`.
Arayüz dosyaları (`ui/`) kapsayıcıya doğrudan bağlıdır; değişiklikler sayfa yenilenince gelir.

## Belgeler

- [`docs/KULLANIM.md`](docs/KULLANIM.md): kurulum, arayüz, düğümlerin tüm ayarları, API, zamanlayıcı, sürekli açık çalıştırma
- [`docs/MIMARI.md`](docs/MIMARI.md): sistemin içeride nasıl çalıştığı (servisler, durum makinesi, hata yönetimi)
- [`docs/SPESIFIKASYON.md`](docs/SPESIFIKASYON.md): projenin temel aldığı teknik şartname

**Teknoloji:** TypeScript (Node.js 22), pnpm monorepo, PostgreSQL 16, Redis 7 + BullMQ, Fastify, Zod, Docker Compose.
