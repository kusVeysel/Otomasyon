# OtonomSistem — Kurulum ve Kullanım Kılavuzu

`README.md` spesifikasyonuna göre üretilmiş, local-first, zero-trust iş akışı motoru.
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
  worker/             BullMQ worker, DLQ, sweeper (kayıp iş kurtarma)
  sandbox-runner/     UDS sunucusu + izole tek-kullanımlık Node alt süreci (executor.cjs)
migrations/001_init.sql
docker-compose.yml, Dockerfile, .env.example
examples/             Örnek iş akışları (Saga + onay, otonom ajan)
tests/                84 test (birim + gerçek PostgreSQL e2e + gerçek sandbox)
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

`ui\baslat.cmd` dosyasına çift tıklayın ya da proje klasöründe `node ui/server.mjs` (veya `pnpm ui`)
çalıştırıp **http://127.0.0.1:3000** adresini açın. Docker yığını açık olmalıdır.

- Soldan akışı seçin, girdiyi JSON olarak yazın, **Çalıştır**'a basın (Ctrl+Enter da olur).
  Ajanın adımları, düğüm durumları ve sonuç canlı güncellenir.
- Ajan onay isterse kart sarı görünür: **Onayla / Reddet**. Yazdığınız yorum ajana iletilir.
  Üstteki **Bekleyen onaylar** düğmesi tüm bekleyenleri gösterir.
- **Geçmiş** sekmesi eski çalıştırmaları, **Düzenle** sekmesi akış JSON'unu gösterir
  (kaydedince yeni sürüm oluşur). **+ Yeni akış** ile JSON yapıştırarak akış eklenir.
- Arayüz sunucusu yalnızca `127.0.0.1:3000`'de dinler ve admin token'ı `.env`'den kendisi okur
  (token tarayıcıya gönderilmez). Başka sitelerden gelen istekleri reddeder.
  Bu yüzden arayüzü açan herkes admin yetkisine sahiptir; sunucuyu dış ağa açmayın.

## WhatsApp ajanı

`wp-bridge/` klasöründedir. Kurulum, ayarlar ve riskler için: [`../wp-bridge/BENIOKU.md`](../wp-bridge/BENIOKU.md).
Özetle: `wp-bridge\kisiler.json` doldurulur → `ui\baslat.cmd` → `wp-bridge\baslat.cmd` → QR okutulur.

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
| `POST /v1/workflows/:id/executions`, `POST /v1/executions/:id/cancel` | `executions:write` |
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

Ortak alanlar: `depends_on` (giriş düğümleri için `"$trigger"`), `run_if`, `retry`, `on_error`
(`stop` / `continue` / `fallback_node`), `fallback_node_id`, `compensation_node_id`,
`compensation_input_map`, `timeout_ms`, `output_schema`.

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
