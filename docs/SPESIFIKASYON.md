# LOCAL-FIRST ZERO-TRUST AUTONOMOUS WORKFLOW ENGINE — MASTER SPECIFICATION & PROMPT

Sen kıdemli bir Sistem Mimarı, Dağıtık Sistemler Mühendisi ve Uygulama Güvenliği Uzmanısın. Amacımız; n8n benzeri ancak tamamen local ortamda çalışan, çok katmanlı, sıfır-güven (`zero-trust`) prensipli, dayanıklı (`resilient`) ve otonom karar döngülerine sahip profesyonel bir iş akışı otomasyon platformunu uçtan uca tasarlamak ve üretim kalitesinde (`production-grade`) kodlamaktır.

Aşağıdaki kuralların ve mimari spesifikasyonların tamamını tek bir bütünleşik teknik standart olarak kabul et; hiçbir bölümde `TODO`, `// implement here`, `any` tipi veya içi boş stub bırakmadan tüm kararları, veri yapılarını ve kaynak kodları bu kurallara göre üret.

## 1. KATMANLI MİMARİ VE İZOLASYON SINIRLARI

Sistem kesin sınırlarla ayrılmış 5 bağımsız katmandan oluşur. Katmanlar arası doğrudan iç durum (`internal state`) veya paylaşımlı bellek erişimi yasaktır; iletişim yalnızca tanımlı veri sözleşmeleri, kuyruklar ve izole IPC kanalları üzerinden gerçekleşir:

1. **API & Gateway Katmanı (`apps/api-gateway`):** Webhook tetikleyicileri, yönetim REST uç noktaları ve onay (`approval`) uç noktaları. Zorunlu `HMAC-SHA256` imza doğrulaması, IP/Token tabanlı rate-limiting, RBAC yetkilendirme ve `Idempotency-Key` denetimi.
2. **Orkestrasyon & Durum Makinesi Katmanı (`packages/orchestrator` + `apps/worker`):** İş akışı tanımlarını (JSON/YAML) DAG (Yönlü Çevrimsiz Graf) olarak doğrulama; döngü (`cycle`), yetim düğüm (`orphan node`) ve tip uyumsuzluğu kontrolü. Yürütme durum makinesi: `PENDING` -> `RUNNING` -> (`WAITING_APPROVAL` | `RETRYING` | `COMPENSATING`) -> (`COMPLETED` | `FAILED` | `CANCELLED`). Redis + BullMQ üzerinden asenkron kuyruk, gecikmeli yeniden deneme ve Dead-Letter Queue (`DLQ`) yönetimi.
3. **Güvenlik & İzolasyon (Sandbox) Katmanı (`packages/sandbox-protocol` + `packages/vault` + `apps/sandbox-runner`):** Güvenilmeyen kodların, dinamik ifadelerin ve dış entegrasyon düğümlerinin ana makineden izole çalıştırılması. Sertleştirme: `--network=none` (veya yalnızca kontrollü egress proxy içeren `sandbox_net`), read-only root filesystem, `cap_drop: ["ALL"]`, `no-new-privileges`, `pids_limit`, katı CPU/RAM kotaları ve `timeout_ms` sonunda kesin sonlandırma (`SIGKILL`). Zarf şifreleme (`Envelope Encryption`: Master Key + kayıt başına benzersiz 256-bit DEK + `AES-256-GCM`) kullanan Kimlik Bilgisi Kasası (`Credential Vault`).
4. **Otonom Ajan & Karar Katmanı (`packages/agent-runtime`):** Statik dallanmaların ötesinde local LLM (Ollama veya OpenAI-uyumlu local sunucu) üzerinden durum değerlendirmesi yapan otonom düğümler. Zorunlu JSON Schema (`Structured Outputs`) kısıtı, şema onarım döngüsü (`repair loop`), izinli araç/alt-akış çağrısı (`CALL_TOOL`, `TRIGGER_SUBWORKFLOW`) ve kritik işlemlerde Human-in-the-Loop (`REQUEST_HUMAN_APPROVAL`) duraklatma mekanizması.
5. **Gözlemlenebilirlik & Denetim Katmanı (`packages/shared`):** Tüm katmanlarda taşınan korelasyon kimlikleri (`trace_id`, `workflow_id`, `execution_id`, `node_run_id`). Yapılandırılmış JSON loglar, OpenTelemetry span/metrikleri, değiştirilemez denetim kayıtları (`audit_logs`) ve otomatik secret/PII maskeleme (`redaction`).

## 2. VERİ SÖZLEŞMESİ (DATA CONTRACT) VE GÜVENLİ İFADE MOTORU

Sistemdeki her tetikleyici ve her düğüm çıktısı istisnasız aşağıdaki JSON zarfına (`Node Execution Envelope`) uymak zorundadır:

- Başarılı yürütme zarfı: `contract_version` (`"1.0"`), `trace_id`, `workflow_id`, `workflow_version`, `execution_id`, `node_id`, `node_run_id`, `timestamp` (ISO-8601), `status` (`"ok"`), `data` (`{ "payload": {} }`), `meta` (`{ "duration_ms": 0, "attempt": 1, "sandboxed": true, "idempotency_key": "..." }`), `error` (`null`).
- Hatalı yürütme zarfı: `status` (`"error"`), `data` (`null`), `error` (`{ "code": "UPSTREAM_TIMEOUT", "message": "...", "retryable": true, "details": {} }`).

İfade motoru (`packages/expression-engine`) kuralları:
- Dinamik parametreler yalnızca `{{ $trigger.* }}`, `{{ $nodes.<id>.data.* }}`, `{{ $vars.* }}` ve `{{ $secrets.* }}` yollarıyla tanımlanır.
- `eval`, `new Function`, AST dışında keyfi kod çalıştırma, prototip zinciri erişimi (`__proto__`, `constructor`, `prototype`), dosya sistemi ve `process.env` okuma derleme/doğrulama aşamasında kesinlikle engellenir. Yalnızca whitelist edilmiş saf (`pure`) dönüştürücülere (`jsonParse`, `toUpper`, `formatDate`, `coalesce`, `math`) izin verilir.
- `$secrets.*` referansları düğüm çıktısına, veritabanı loglarına veya LLM bağlamına asla düz metin olarak yazılmaz; yalnızca yürütme anında yetkili bağlantı/header enjeksiyon noktasında çözümlenir.

## 3. İDEMPOTENCY, HATA YÖNETİMİ VE SAGA TELAFİSİ

- **İdempotency:** Her yürütme isteği bir `idempotency_key` taşır (`X-Idempotency-Key` başlığı veya `sha256(workflow_id + trigger_id + canonical_json(payload))`). Veritabanında `(workflow_id, idempotency_key)` üzerinde `UNIQUE` kısıtı bulunur. Mükerrer isteklerde yeni yürütme başlatılmaz; mevcut yürütme `RUNNING` ise `202 Accepted` + `execution_id`, `COMPLETED` ise önbelleğe alınmış sonuç döndürülür.
- **Retry & Jittered Exponential Backoff:** Geçici hatalar (`retryable: true`, HTTP `408/429/502/503/504`, ağ kesintisi) için `delay = min(max_delay, base_delay * 2^(attempt - 1)) + random_jitter` uygulanır. `max_attempts` aşılınca `on_error` politikasına göre `stop` (Saga telafisi başlat), `continue` (hata zarfını sonraki düğüme aktar) veya `fallback_node` (hata işleme düğümüne dallan) çalışır.
- **Saga Telafisi:** Dış sistemlerde yan etki bırakan düğümler `compensation_node_id` ve `compensation_input_map` tanımlayabilir. Kalıcı hata oluştuğunda orkestratör `COMPENSATING` durumuna geçer ve o ana kadar `COMPLETED` olmuş telafi edilebilir düğümleri ters kronolojik sırada çalıştırır.

## 4. SANDBOX IPC PROTOKOLÜ VE CREDENTIAL VAULT

- **IPC Protokolü:** Ana `orchestrator-worker` ile izole `sandbox-runner` arasındaki iletişim `stdin/stdout` veya Unix Domain Socket üzerinden 4-byte Big-Endian uzunluk önekli (`uint32be`) UTF-8 JSON çerçevelerle yapılır.
- **İstek (`EXECUTE_NODE`):** `protocol_version`, `type: "EXECUTE_NODE"`, `request_id`, `timeout_ms`, `limits` (`max_output_bytes`, `allow_network`), `node` (`type`, `code`, `input`, `injected_secrets`).
- **Yanıt (`NODE_RESULT`):** `protocol_version`, `type: "NODE_RESULT"`, `request_id`, `status`, `output`, `metrics` (`duration_ms`, `peak_memory_kb`), `error`.
- `max_output_bytes` sınırını aşan çıktılar protokol seviyesinde kesilir ve `OUTPUT_LIMIT_EXCEEDED` hatası üretilir; `timeout_ms` dolduğunda süreç `SIGKILL` ile öldürülür.
- **Credential Vault:** Master Key (`VAULT_MASTER_KEY`) ortam değişkeninden veya `0400` izinli local key dosyasından okunur. Her secret için rastgele 256-bit DEK ve 96-bit IV üretilir; veri DEK ile `AES-256-GCM` şifrelenir, DEK ise Master Key ile sarmalanır (`wrapped_dek`). Veritabanında yalnızca `ciphertext`, `wrapped_dek`, `iv`, `auth_tag` ve `key_version` saklanır.

## 5. STRUCTURED OUTPUT AJAN DÖNGÜSÜ (AGENTIC LOOP)

Otonom karar düğümü (`type: "autonomous_agent"`) serbest metin üretemez; LLM çağrıları zorunlu JSON Schema kısıtı altında çalışır ve yalnızca `thought_summary` (max 500 karakter), `action` (`"CALL_TOOL" | "TRIGGER_SUBWORKFLOW" | "REQUEST_HUMAN_APPROVAL" | "FINISH"`), `target` (`string | null`), `arguments` (`object`) ve `confidence` (`0..1` arası sayı) alanlarını döndürür.

- Her ajan düğümü `max_steps` ve `max_duration_ms` sınırına tabidir; aşılırsa `AGENT_MAX_STEPS_EXCEEDED` ile sonlanır.
- Modelin döndürdüğü `target`, yalnızca düğüm tanımındaki `allowed_tools` veya `allowed_subworkflows` listesinde varsa çalıştırılır.
- Geçersiz JSON veya şema dışı alan üretilirse doğrulama hatası modele geri beslenir (`repair loop`) ve en fazla 2 onarım denemesi yapılır.
- `action === "REQUEST_HUMAN_APPROVAL"` olduğunda veya `confidence < min_confidence_threshold` gerçekleştiğinde yürütme `WAITING_APPROVAL` durumuna geçer, tek kullanımlık kriptografik `approval_token` üretilir ve onay API'sine istek gelene kadar worker kaynağı serbest bırakılır.

## 6. VERİTABANI ŞEMASI, DOCKER COMPOSE VE TESLİMAT PLANI

- **Teknoloji Yığını:** TypeScript (`Node.js 22 LTS`, `strict: true`), `pnpm` monorepo (`packages/shared`, `packages/vault`, `packages/expression-engine`, `packages/sandbox-protocol`, `packages/orchestrator`, `packages/agent-runtime`, `apps/api-gateway`, `apps/worker`, `apps/sandbox-runner`), PostgreSQL (`pg` + SQL migrations), Redis (`ioredis` + `bullmq`), şema doğrulama için `zod`.
- **PostgreSQL Tabloları (`001_init.sql`):** `workflows`, `workflow_executions` (`UNIQUE(workflow_id, idempotency_key)`), `node_runs`, `approval_requests`, `encrypted_credentials`, `audit_logs`.
- **Docker Compose (`docker-compose.yml` + `.env.example`):** `postgres` (`16-alpine`, healthcheck), `redis` (`7-alpine`, `--appendonly yes`, healthcheck), `api-gateway`, `orchestrator-worker`, `sandbox-runner` ve `ollama` (`profiles: ["llm"]`). Ağlar: `control_net` ve dış internete kapalı `sandbox_net` (`internal: true`). Hacimler: `pgdata`, `redisdata`, `vault_keys`, `ollama_data`.
- **Teslim Sırası:** Önce monorepo klasör ağacı ve `package.json` / `pnpm-workspace.yaml` dosyalarını, ardından PostgreSQL `001_init.sql` şemasını, çekirdek paketlerin (`shared`, `vault`, `expression-engine`, `sandbox-protocol`, `orchestrator`, `agent-runtime`) tam kaynak kodlarını, uygulama giriş noktalarını (`api-gateway`, `worker`, `sandbox-runner`) ve en sonda `docker-compose.yml` ile `.env.example` dosyalarını üret.