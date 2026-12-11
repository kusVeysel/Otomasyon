# OtonomSistem — Kurulum ve Kullanım Kılavuzu

[`SPESIFIKASYON.md`](SPESIFIKASYON.md) şartnamesine göre üretilmiş, local-first, zero-trust iş akışı motoru.
Sistemin içeride nasıl çalıştığı (servisler, dosyalar, akışlar, durumlar) için: [`MIMARI.md`](MIMARI.md).

## Monorepo yapısı

```
packages/
  shared/             Zarf (envelope) sözleşmesi, hata kodları, korelasyon bağlamı, JSON log,
                      secret/PII maskeleme, OpenTelemetry yardımcıları, hash zincirli audit
  vault/              Zarf şifreleme (Master Key + kayıt başına 256-bit DEK + AES-256-GCM), anahtar rotasyonu
  expression-engine/  {{ }} ifade motoru: kendi tokenizer/parser'ı, eval yok, prototip erişimi yok
  sandbox-protocol/   uint32be uzunluk önekli JSON çerçeveler, EXECUTE_NODE / NODE_RESULT şemaları, istemci
  agent-runtime/      Structured-output ajan döngüsü, onarım döngüsü, Ollama / OpenAI-uyumlu istemciler
  orchestrator/       DAG doğrulama, tip sistemi, durum makinesi, retry/backoff, Saga, BullMQ, PostgreSQL
apps/
  api-gateway/        Fastify: webhook (HMAC), yönetim API'si, onay API'si, RBAC, rate-limit, idempotency
  worker/             BullMQ worker, DLQ, sweeper (kayıp iş kurtarma), zamanlayıcı (cron tetikleyici)
  sandbox-runner/     UDS sunucusu + izole tek-kullanımlık Node alt süreci (executor.cjs)
ui/                   Web arayüzü: sürükle-bırak editör, kimlik bilgileri, çalıştırma ekranı (Docker "ui" servisi)
migrations/           001_init.sql, 002_schedule_trigger.sql
docker-compose.yml, Dockerfile, .env.example
examples/             Hazır örnek akışlar (zamanlayıcı, Koşul, LLM, Gmail, ajan, Saga)
tests/                Birim + gerçek PostgreSQL e2e + gerçek sandbox testleri
```

## Gereksinimler

| Bileşen | Durum |
|---|---|
| Node.js ≥ 22.12 | Kurulu (v24) |
| pnpm | Kurulu |
| Docker Desktop + WSL2 | Kurulu (2026-12-09) |
| Redis 7 | Docker ile gelir (yerelde ayrı kurulum yok) |
| PostgreSQL 16 | Docker ile gelir (makinede PostgreSQL 18 de var, yerel geliştirmede kullanılabilir) |
| Ollama | Windows'a doğrudan kurulu, model `llama3.1:8b`. Worker ona `LLM_BASE_URL=http://host.docker.internal:11434` ile bağlanır; bu yüzden `--profile llm` gerekmez |

## Docker ile çalıştırma (önerilen)

```bash
cp .env.example .env          # CHANGE_ME değerlerini değiştirin
docker compose up -d --build
docker compose --profile llm up -d          # otonom ajan düğümleri için Ollama
docker compose exec ollama ollama pull llama3.1:8b
```

Gateway yalnızca `127.0.0.1:8080` üzerinde dinler. Migration'lar gateway açılışında otomatik uygulanır.
Vault master key, `vault-keygen` servisi tarafından `vault_keys` hacmine `0400` izinle bir kez üretilir.

## Docker olmadan yerel geliştirme

```bash
pnpm install
pnpm build
pnpm test                                    # birim + sandbox testleri
# Gerçek PostgreSQL ile e2e (boş bir veritabanı verin; şema sıfırlanır!):
E2E_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/otonom_e2e pnpm test:e2e
```

Servisleri elle başlatmak için Redis gerekir. Gerekli ortam değişkenleri:
`DATABASE_URL`, `REDIS_URL`, `VAULT_MASTER_KEY` (base64 256-bit), `BOOTSTRAP_ADMIN_TOKEN`.
Ardından `pnpm start:sandbox`, `pnpm start:gateway` ve `pnpm start:worker` komutlarını çalıştırın.
Windows'ta sandbox soketi `\\.\pipe\otonom-sandbox` named pipe'ıdır.

## Web arayüzü

Arayüz Docker yığınının bir parçasıdır (`ui` servisi): `docker compose up -d` ile birlikte açılır,
**http://127.0.0.1:3000** adresinden kullanılır. `ui/` klasörü kapsayıcıya salt okunur bağlıdır; arayüz
dosyalarındaki değişiklikler sayfa yenilenince gelir (yeni bir dosya eklenirse `docker compose restart ui`).
`ui\baslat.cmd` servisleri (`docker compose up -d`) başlatıp arayüzü tarayıcıda açar. Docker olmadan denemek için
`node ui/server.mjs` de çalışır, ama `ui` servisiyle aynı anda çalışamaz (ikisi de 3000 portunu kullanır; port
doluyken `docker compose up` arayüzle birlikte **worker'ı da başlatmaz**, zamanlanmış akışlar çalışmaz).

### Sürekli açık çalıştırma

Tüm servisler `restart: unless-stopped` ile tanımlıdır; ancak Docker her açılışta hepsini geri getirmeyebilir
(2026-12-11'de worker ve arayüz kapalı kaldı). Bu yüzden `scripts\otomatik-baslat.cmd` Docker hazır olunca
`docker compose up -d` çalıştırır (günlük: `%TEMP%\otonomsistem-baslat.log`). Bunun için:

0. Windows Başlangıç klasörüne (`Win+R` → `shell:startup`) `scripts\otomatik-baslat.cmd` için bir kısayol ekleyin.

1. Docker Desktop → Settings → General → **Start Docker Desktop when you sign in** açık olsun.
2. Yerel LLM için Ollama Windows açılışında başlasın (kurulum bunu Başlangıç klasörüne ekler).
3. Bilgisayar uykuya geçmesin (Ayarlar → Sistem → Güç → Uyku: **Hiçbir zaman**; dizüstünde kapak
   kapatma davranışı da "Hiçbir şey yapma" olmalı). Uyuyan ya da kapalı bilgisayarda zamanlanmış akışlar
   çalışmaz; kaçan zamanlar en fazla 2 dakika geriye kadar telafi edilir.
4. Tümünü durdurmak için `docker compose stop`; yeniden başlatmak için `docker compose up -d`.

- Soldan akışı seçin, girdiyi JSON olarak yazın, **Çalıştır**'a basın (Ctrl+Enter da olur).
  Ajanın adımları, düğüm durumları ve sonuç canlı güncellenir.
- Ajan onay isterse kart sarı görünür: **Onayla / Reddet**. Yazdığınız yorum ajana iletilir.
  Üstteki **Bekleyen onaylar** düğmesi tüm bekleyenleri gösterir.
- **Geçmiş** sekmesi eski çalıştırmaları, **JSON** sekmesi akış tanımını gösterir
  (kaydedince yeni sürüm oluşur). Sol alttaki **JSON'dan içe aktar…** ile JSON yapıştırarak akış eklenir.

### Görsel akış editörü (sürükle-bırak)

**+ Yeni akış** boş bir tuval açar, bir akıştaki **✎ Editörde aç** ise o akışı açar.

1. Soldaki listeden bir düğümü (ChatGPT, Gemini, Claude, Yerel LLM, Otonom Ajan, Gmail, WhatsApp,
   HTTP İsteği, Veri Düzenle, Kod, İnsan Onayı) tuvale sürükleyin. Bir düğüme tıklamak onu seçili düğümün
   arkasına ekler ve bağlar.
2. Bağlamak için bir düğümün sağındaki noktadan sürükleyip başka bir düğümün üstüne bırakın.
   Bağlantıya tıklayıp ✕ ile silebilirsiniz. Bir düğüm, kendisine bağlı düğümler bittikten sonra çalışır.
3. Bir düğüme tıklayınca ayarları sağ panelde görünür. **Kullanılabilir veriler** listesi tetikleyicinin
   ve önceki düğümlerin alanlarını gösterir. Tıklanan alan `{{ … }}` ifadesi olarak imlecin yerine eklenir.
4. Tetikleyiciye tıklayıp **test verisini** yazın, ardından **▶ Çalıştır**'a basın. Akış önce kaydedilir.
   Her düğümün durumu (✓ / ✗ / ⏸) üzerinde görünür; düğüme tıklayınca son çıktısını görürsünüz.
5. Kısayollar: `Delete` seçileni siler, `Ctrl+S` kaydeder. Fare tekerleği yakınlaştırır, boş alanı
   sürüklemek tuvali kaydırır.

Düğüm konumları ve test verisi tanımın `ui` alanında saklanır. Motor bu alanı okumaz; JSON ile
yazılmış akışlar da editörde otomatik yerleşimle açılır.

### Kimlik bilgileri (API anahtarları)

Üstteki **🔑 Kimlik bilgileri** düğmesi ya da düğüm panelindeki **+ Yeni** ile eklenir. Değerler kasaya
(vault) şifreli yazılır ve bir daha gösterilmez; düğümde yalnızca adıyla seçilir (`{{ $secrets.ad }}`).

| Tür | Nereden alınır | Alanlar |
|---|---|---|
| OpenAI (ChatGPT) | platform.openai.com → API keys | `api_key`, isteğe bağlı `base_url` (OpenAI uyumlu servisler) |
| Google Gemini | aistudio.google.com → Get API key | `api_key` |
| Anthropic (Claude) | platform.claude.com → API Keys | `api_key` |
| Gmail | myaccount.google.com/apppasswords (2 adımlı doğrulama açık olmalı) | `user`, `password` (uygulama şifresi) |
| WhatsApp | developers.facebook.com → uygulama → WhatsApp → API Setup | `phone_number_id`, `access_token`, isteğe bağlı `api_version` |

Bu servislerin adresleri `.env` içindeki `HTTP_EGRESS_ALLOWLIST` listesinde olmalıdır:
`api.openai.com,generativelanguage.googleapis.com,api.anthropic.com,graph.facebook.com,smtp.gmail.com`.
Web Sayfası Oku ve RSS düğümleri de yalnızca bu listedeki sitelere erişir; her yeni site için alan adını ekleyin
(`*` her genel siteye izin verir ama güvenlik sınırını kaldırır). `.env` değişince: `docker compose up -d orchestrator-worker`.

### Zamanlayıcı (belirli saatlerde kendiliğinden çalışan akışlar)

Editörde tetikleyiciye tıklayıp **Başlatma şekli: Zamanlayıcı** seçin. Sıklık olarak her gün, hafta içi,
haftada bir, ayda bir, her saat ya da her N dakika seçilebilir; ayrıca 5 alanlı cron yazılabilir
(`dakika saat ayın-günü ay haftanın-günü`, ör. `0 8 * * 1-5`). Panel bir sonraki çalışma zamanını gösterir.

- Zamanlanmış her çalıştırma, tetikleyicideki JSON'u `$trigger` olarak alır (`trigger.schedule.payload`).
- Kaydettiğiniz anda zamanlayıcı çalışmaya başlar. **⏸ Durdur** akışı kapatır; kapalı akış zamanında
  çalışmaz. Kapalı bir akışı düzenleyip kaydetmek onu yeniden açmaz.
- Zamanlayıcı worker içinde çalışır ve her dakika dilimini tek bir anahtarla (`schedule:<zaman>`) başlatır.
  Bu yüzden birden çok worker ya da yeniden başlatma aynı dilimi iki kez çalıştıramaz. Kapalı kalınan
  süredeki eski dilimler en fazla 2 dakika geriye kadar telafi edilir.

### Koşul (Eğer) düğümü

Koşul düğümünün sağında iki çıkış vardır: **Evet** (yeşil) ve **Hayır** (kırmızı). Koşul sağlanırsa Evet'e
bağlı düğümler çalışır, Hayır'a bağlı olanlar **Atlandı** olur; sağlanmazsa tersi. Atlanan bir düğümden sonra
gelen ve başka girişi olmayan düğümler de atlanır.

**Bilinen sınır:** düğüm çıktıları kaydedilirken hassas görünen değerler (e-posta adresi, telefon,
anahtar benzeri metinler) `[REDACTED]` olarak maskelenir ve sonraki düğümler bu maskeli hâli okur.
Bir LLM'in ürettiği e-posta adresini sonraki Gmail düğümünde alıcı yapamazsınız. Alıcıyı tetikleyici
verisinden (`{{ $trigger.email }}`) alın; tetikleyici verisi maskelenmez.
- Arayüz sunucusu yalnızca `127.0.0.1:3000`'de dinler ve admin token'ı `.env`'den kendisi okur
  (token tarayıcıya gönderilmez). Başka sitelerden gelen istekleri reddeder.
  Bu yüzden arayüzü açan herkes admin yetkisine sahiptir; sunucuyu dış ağa açmayın.

## Ajanları hızlı deneme (PowerShell betikleri)

```powershell
# Herhangi bir akış dosyasını kaydet + çalıştır + sonucu göster
powershell -ExecutionPolicy Bypass -File scripts\ajan-calistir.ps1 -Akis examples\ajan-hava.json -Girdi "sehir=Izmir"
powershell -ExecutionPolicy Bypass -File scripts\ajan-calistir.ps1 -Akis examples\ajan-musteri.json -Girdi "mesaj=Urunu iade etmek istiyorum"
# JSON dosyasını değiştirdiyseniz yeni sürüm kaydetmek için -Guncelle ekleyin
# Bekleyen onayları listele / karar ver
powershell -ExecutionPolicy Bypass -File scripts\onay-ver.ps1
powershell -ExecutionPolicy Bypass -File scripts\onay-ver.ps1 -OnayId <id> -Karar onayla -Yorum "tamam"
```

| Örnek | Ne yapar | Gereken ayar |
|---|---|---|
| `examples/ajan-musteri.json` | Müşteri mesajını sınıflandırır, aciliyet ve yanıt taslağı üretir | — |
| `examples/ajan-hava.json` | Open-Meteo'dan koordinat + 3 günlük tahmin çeker, öneri yazar | `HTTP_EGRESS_ALLOWLIST` içinde `geocoding-api.open-meteo.com,api.open-meteo.com` |
| `examples/musteri-yonlendirme.json` | Sınıflandırır; **Koşul** ile aciliyet yüksekse destek ekibine mail, değilse yanıt taslağı | `gmail` kimlik bilgisi (yalnızca Evet dalı) |
| `examples/web-sayfasi-ozet.json` | Verilen adresteki sayfanın metnini çıkarıp 5 maddede özetler | Sitenin alan adı allowlist'te (ör. `tr.wikipedia.org`) |
| `examples/gunluk-hava-maili.json` | **Zamanlayıcı**: her sabah 07:30 hava tahmini + yorum maili | `api.open-meteo.com`, `smtp.gmail.com`, `gmail` |
| `examples/haber-ozeti.json` | **Zamanlayıcı**: hafta içi 09:00 BBC Türkçe RSS özet maili | `feeds.bbci.co.uk`, `smtp.gmail.com`, `gmail` |
| `examples/pdf-ozet.json` | PDF metnini çıkarır; metin varsa yerel LLM ile özetler, taranmışsa uyarır (Koşul) | PDF'in alan adı allowlist'te (örnekte `tr.wikipedia.org`) |
| `examples/gorsel-anlat.json` | Görseli Gemini'ye yorumlatır (açıklama, yazı, başlık, etiketler) | `gemini` kimlik bilgisi; `generativelanguage.googleapis.com`, `upload.wikimedia.org` |
| `examples/sabah-brifingi.json` | **Zamanlayıcı + 2 Koşul + paralel kollar**: hafta içi 07:45 tarih, hava ve haberleri paralel toplar; yağış eşiğine göre şemsiye notu seçer, LLM haberleri JSON olarak analiz eder, birleşik brifing maili atar; önemli gelişme varsa ayrıca uyarı maili | `api.open-meteo.com`, `feeds.bbci.co.uk`, `smtp.gmail.com`, `gmail` |

`.env` değiştirildikten sonra: `docker compose up -d orchestrator-worker`.

## API hızlı tur

```bash
TOKEN=<BOOTSTRAP_ADMIN_TOKEN>
# 1) İş akışı oluştur (webhook tetikleyicili ise secret ve URL yalnızca bir kez döner)
curl -s -X POST localhost:8080/v1/workflows -H "authorization: Bearer $TOKEN" \
     -H 'content-type: application/json' --data @examples/order-saga.json
# 2) Secret'ları kasaya koy
curl -s -X PUT localhost:8080/v1/credentials/inventory_api_token -H "authorization: Bearer $TOKEN" \
     -H 'content-type: application/json' -d '{"type":"api_key","value":"..."}'
# 3) İmzalı webhook gönder
node scripts/send-webhook.mjs http://localhost:8080/v1/webhooks/<id> <secret> \
     '{"order_id":"A1","amount":1500,"items":[{"qty":1,"price":1500}]}' order-A1
# 4) Yürütmeyi izle
curl -s localhost:8080/v1/executions/<execution_id> -H "authorization: Bearer $TOKEN"
# 5) Onay: token al, karar ver (token tek kullanımlık)
curl -s -X POST localhost:8080/v1/approvals/<approval_id>/token -H "authorization: Bearer $TOKEN"
curl -s -X POST localhost:8080/v1/approvals/<approval_id>/decision -H "authorization: Bearer $TOKEN" \
     -H 'content-type: application/json' -d '{"token":"...","decision":"approve","comment":"ok"}'
```

Tüm uç noktalar:

| Uç nokta | Yetki |
|---|---|
| `POST /v1/webhooks/:workflowId` | HMAC imzası (`X-Signature: sha256=…`, `X-Timestamp`) |
| `POST /v1/workflows`, `PUT /v1/workflows/:id`, `POST /v1/workflows/validate`, `…/enable`, `…/disable` | `workflows:write` |
| `GET /v1/workflows[/:id]` | `workflows:read` |
| `POST /v1/workflows/:id/executions`, `POST /v1/executions/:id/cancel`, `POST /v1/files` | `executions:write` |
| `GET /v1/executions[/:id]` | `executions:read` |
| `GET /v1/approvals[/:id]`, `POST /v1/approvals/:id/token`, `POST /v1/approvals/:id/decision` | `approvals:*` |
| `GET/PUT/DELETE /v1/credentials[/:name]`, `POST /v1/credentials/rotate`, `POST /v1/workflows/:id/webhook-secret` | `credentials:manage` |
| `GET/POST/DELETE /v1/tokens` | `tokens:manage` |
| `GET /v1/dlq`, `POST /v1/dlq/:jobId/retry` | `dlq:manage` |
| `GET /v1/audit`, `GET /v1/audit/verify` | `audit:read` |

Roller: `admin`, `editor`, `operator`, `approver`, `viewer`.

## Düğüm tipleri

| Tip | Çalıştığı yer | `$secrets` izinli parametre | Not |
|---|---|---|---|
| `transform` | worker (saf ifade motoru) | — | n8n'deki "Set" düğümü |
| `code` | **sandbox-runner** | `secrets` | `code` asla şablonlanmaz (kod enjeksiyonu yok) |
| `http_request` | worker (egress korumalı) | `headers` | allowlist, özel IP engeli, DNS rebinding koruması, `Idempotency-Key` başlığı |
| `human_approval` | worker | — | `WAITING_APPROVAL`, tek kullanımlık token |
| `autonomous_agent` | worker + yerel LLM | `tool_credentials` | Araçlar: `current_time`, `http_get`, `http_request` (kritik, her zaman onay ister), `run_code` (sandbox) |
| `llm_chat` | worker | `credential` | `provider`: `local` (Ollama), `openai`, `gemini`, `anthropic`. `json: true` yanıtı ayrıştırıp `json` alanına koyar. Claude API `temperature` kabul etmez |
| `email_send` | worker (SMTP, TLS 465) | `credential` | Gmail uygulama şifresiyle gönderir; 587/25 (STARTTLS) desteklenmez |
| `whatsapp_send` | worker | `credential` | WhatsApp Cloud API; `message_type`: `text` (son 24 saatte yazan kişiye) ya da `template` |
| `condition` | worker | — | `value` `operator` `compare` → `{ passed, failed, value }`. Operatörler: `equals`, `not_equals`, `contains`, `not_contains`, `starts_with`, `ends_with`, `gt`, `gte`, `lt`, `lte`, `is_empty`, `is_not_empty`, `is_true`, `is_false`. Sayılar sayı olarak, metinler büyük/küçük harf duyarsız karşılaştırılır. Dallar `run_if: "{{ $nodes.k.data.payload.passed }}"` / `failed` ile kurulur (editör bunu Evet/Hayır çıkışlarıyla kendisi yazar) |
| `web_page` | worker (egress korumalı) | — | Sayfayı indirir (en çok 5 yönlendirme, her biri allowlist'e tabi), menü/dil listesi/dipnot gibi kısımları atıp `{ title, text, url, length, truncated }` verir. `max_chars` varsayılan 20000 |
| `rss_read` | worker (egress korumalı) | — | RSS 2.0 / Atom okur → `{ title, count, items: [{ title, link, date, summary }], text }`; `text` LLM'e verilmeye hazır numaralı listedir |
| `pdf_text` | worker (egress korumalı) | — | `url` (https adresi, `dosya://…` başvurusu ya da `data:` URL) ya da `data_base64` (en fazla 25 MB) → `{ text, title, pages, total_pages, length, truncated, has_text, source }`. pdf.js'in `eval` içermeyen sürümüyle (unpdf) yalnızca metin katmanını okur; taranmış PDF'te `has_text: false`. `max_pages` (50), `max_chars` (50000). Belge çalıştırma kaydına yazılmaz |
| `image_analyze` | worker (egress korumalı) | `credential` (yerel hariç) | `provider` (`gemini`, `openai`, `anthropic`, `local`), `image_url` (https, `dosya://…` ya da `data:` URL) ya da `image_base64` (PNG/JPEG/WebP/GIF, en fazla 5 MB), `prompt` (boşsa görseli anlatır ve yazısını aktarır), `json` → `{ text, json, model, provider, usage, image: { mime, bytes, source } }`. Varsayılan model Gemini'de `gemini-flash-lite-latest` (hızlı), yerelde `gemma3:4b` (`ollama pull gemma3:4b`). Model seçilmemişse Gemini yoğunken (503/429) otomatik olarak diğer Gemini modeline geçilir; 503/429'da tekrar deneme en az `Retry-After` (yoksa 15 sn) bekler |
| `datetime` | worker | — | Şimdiki zaman (`add_days`, `add_hours` ile kaydırılabilir) → `date` (10.12.2026), `time`, `text` (10 Aralık 2026 Perşembe, 08:00), `weekday`, `month_name`, `iso`, `unix`… |

Ortak alanlar: `depends_on` (giriş düğümleri için `"$trigger"`), `run_if`, `retry`, `on_error`
(`stop` / `continue` / `fallback_node`), `fallback_node_id`, `compensation_node_id`,
`compensation_input_map`, `timeout_ms`, `output_schema`.

### Yüklenen dosyalar (`POST /v1/files`)

Arayüzdeki **📎 Dosya seç**, dosyayı `{ "name": "…", "data_base64": "…" }` olarak `POST /v1/files`'a gönderir
(en fazla 25 MB). Tür, dosya adına değil ilk baytlara bakılarak belirlenir; yalnızca PDF, PNG, JPEG, GIF ve WebP kabul
edilir. Yanıttaki `ref` (`dosya://<id>/<ad>`) girdi JSON'una yazılır. Çalıştırma kayıtlarında, kuyrukta ve
tetikleyici verisinde yalnızca bu kısa başvuru bulunur; dosyanın kendisini yalnızca worker'daki `pdf_text` ve
`image_analyze` düğümleri okur. Dosyalar `uploaded_files` tablosunda `FILE_RETENTION_DAYS` (varsayılan 7) gün tutulur;
süresi dolanlar bir sonraki yüklemede silinir. Bilgisayar yolları (`C:\…`, `~/…`, `file:`) açık bir hata mesajıyla
reddedilir.

## Bilinçli tasarım kararları

- **`http_request` düğümü** sandbox'ta değil worker'da çalışır. Sandbox ağı (`sandbox_net`)
  `internal: true` olduğundan dış dünyaya çıkamaz. Dış çağrılar egress allowlist, özel IP engeli
  ve bağlantı anında doğrulanan DNS çözümlemesiyle sınırlandırılır.
- **Sandbox katmanları:** konteyner (read-only, `cap_drop: ALL`, `no-new-privileges`, pids/CPU/RAM),
  süreç (`--permission`, `--disallow-code-generation-from-strings`, `--disable-proto=throw`, boş env),
  realm (`vm` context, `require`/`process`/zamanlayıcı yok) ve dışarıdan `SIGKILL`.
- **Onay token'ları** yalnızca SHA-256 olarak saklanır. Token'ın iletimi iki yoldan biriyle olur:
  `APPROVAL_NOTIFY_URL`'e HMAC imzalı POST, ya da `approver` rolündeki bir kişinin
  `POST /v1/approvals/:id/token` ile yeni bir token üretmesi (önceki token geçersizleşir).
- **Fallback semantiği:** fallback düğümünün çıktısı başarısız düğümün çıktısının yerine geçer ve
  akış normal şekilde devam eder (`recovered_by_fallback = true`).
- **Spesifikasyona uygun olarak** `max_duration_ms` aşımı da `AGENT_MAX_STEPS_EXCEEDED` koduyla
  sonlanır (`details.reason = "max_duration"`).
- **Webhook replay koruması:** aynı imza yalnızca ilk kullanıldığı idempotency anahtarıyla tekrar
  kabul edilir.
