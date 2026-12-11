# OtonomSistem

**Kendi bilgisayarınızda çalışan, sürükle-bırak iş akışı otomasyon sistemi.** n8n'e benzer: düğümleri tuvale
sürükleyip birbirine bağlarsınız, akış belirlediğiniz saatte ya da bir olay geldiğinde kendiliğinden çalışır.
Farkı, her şeyin yerelde (local-first) ve sıfır güven (zero-trust) ilkesiyle çalışmasıdır:
- Şifreler kasada şifreli durur.
- Kod yalıtılmış bir ortamda çalışır.
- Dış dünyaya yalnızca izin verdiğiniz adreslere çıkılır.
- Yapay zekâ isterseniz tamamen bilgisayarınızda çalışır.

![Görsel editör: Akıllı sabah brifingi akışı](docs/img/editor.png)
<sub>Görsel editör. Solda düğüm paleti, ortada tuval, sağda seçili düğümün ayarları. Akış: `examples/sabah-brifingi.json`.</sub>

---

## İçindekiler

- [Neler yapabilir?](#neler-yapabilir)
- [Hızlı başlangıç](#hızlı-başlangıç)
- [Arayüz turu](#arayüz-turu)
- [İlk akışınız](#ilk-akis)
- [PDF okuma ve görsel anlama](#pdf-okuma-ve-görsel-anlama)
- [Düğümler](#düğümler)
- [İfadeler: düğümler arasında veri taşıma](#ifadeler)
- [Hazır örnek akışlar](#hazır-örnek-akışlar)
- [Ayarlar (`.env`)](#ayarlar-env)
- [Güvenlik](#güvenlik)
- [Sürekli açık çalıştırma](#sürekli-açık-çalıştırma)
- [Sorun giderme](#sorun-giderme)
- [Proje yapısı ve geliştirme](#proje-yapısı)

---

## Neler yapabilir?

| | |
|---|---|
| 🧩 **Görsel editör** | Düğümleri sürükleyip bağlayın. Paletteki bir düğüme tıklayınca ne işe yaradığını, nasıl kullanıldığını ve örneklerini anlatan bir bilgi penceresi açılır. |
| ⏰ **Zamanlayıcı** | Her gün 08:00, hafta içi, haftada bir, her N dakika ya da özel cron ifadesi. Saat dilimi: `Europe/Istanbul`. |
| 🤖 **Yapay zekâ** | ChatGPT, Gemini, Claude ya da bilgisayarınızdaki yerel model (Ollama). Yerel modelde veri dışarı çıkmaz. Araç kullanabilen **otonom ajan** düğümü de var. |
| 📄 **Belge ve görsel** | PDF'ten metin çıkarma (fatura, sözleşme, rapor) ve görsel anlama (fotoğraf, fiş, ekran görüntüsü; üzerindeki yazıyı da okur). Dosyayı bilgisayarınızdan **📎 Dosya seç** ile verirsiniz. |
| ✉ **İletişim** | Gmail ile e-posta, resmî WhatsApp Cloud API ile mesaj. |
| 🌐 **Web'den veri** | Web sayfası metni, RSS/haber akışı, herhangi bir JSON API'si. |
| 🔀 **Mantık** | Koşul (Evet/Hayır dalları), insan onayı, tarih/saat, veri düzenleme, JavaScript kodu (yalıtılmış ortamda). |
| 🛡 **Dayanıklılık** | Hata olursa bekleyerek yeniden deneme, Saga telafisi, her çalıştırmanın adım adım kaydı. Aynı istek ikinci kez gelirse yeniden çalıştırılmaz (idempotency). |

## Hızlı başlangıç

**Gerekenler:**
- [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- İsteğe bağlı, yerel yapay zekâ için: [Ollama](https://ollama.com) (`ollama pull llama3.1:8b`, ~5 GB)

```bash
# 1) Ayar dosyası: şablonu kopyalayın ve CHANGE_ME değerlerini rastgele değerlerle değiştirin
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"   # her biri için ayrı çalıştırın

# 2) Başlatın (ilk seferde imajlar derlenir, birkaç dakika sürer)
docker compose up -d --build

# 3) Tarayıcıda açın
#    http://127.0.0.1:3000
```

Windows'ta `ui\baslat.cmd` dosyasına çift tıklamak servisleri başlatıp arayüzü açar.

> **Ollama:**
> - Windows'a doğrudan kurduysanız `.env` içinde `LLM_BASE_URL=http://host.docker.internal:11434` yapın.
> - Docker içinde çalıştırmak isterseniz `docker compose --profile llm up -d` kullanın.

## Arayüz turu

### Akışlar ekranı: çalıştırma ve sonuçlar

![PDF belgesini özetle akışı: dosya seçildi, çalıştırıldı, adım adım sonuçlar](docs/img/pdf-ozet.png)

**Sol sütun:** kayıtlı akışlar. Her birinin altında nasıl başladığı (manuel / ⏰ zamanlı / webhook), düğüm
sayısı ve sürümü yazar.

**Girdi (JSON), sol kutu:** akışa vereceğiniz veri. Akış bu veriyi `$trigger` olarak görür. Kutu, akışın
kullandığı alanlarla boş bir şablon olarak gelir; değerleri siz doldurursunuz.

**Örnek veri, sağ kutu:** akışla kaydedilmiş örnek kullanım.
- **← Sola kopyala** örneği girdi kutusuna alır.
- İki kutuda alanlar aynı sırada durur.

**📎 Dosya seç:** bilgisayarınızdaki bir PDF'i ya da fotoğrafı yükler ve girdideki ilgili alana
(`pdf_adresi`, `gorsel_adresi`…) `dosya://…` olarak yazar.

**▶ Çalıştır:**
- Her düğüm sırayla çalışır; durumu (Tamamlandı / Atlandı / Hata), süresi ve **girdi / çıktı** ayrıntısı görünür.
- En altta akışın **Sonuç** çıktısı yer alır.
- Akış bir kimlik bilgisine (örneğin `gemini`) ihtiyaç duyuyorsa ve bu kimlik bilgisi kayıtlı değilse, çalıştırmadan önce uyarır.

**Diğer düğmeler:**
- **Geçmiş:** önceki çalıştırmalar.
- **JSON:** akış tanımını doğrudan düzenleme.
- **⏸ Durdur / ▶ Etkinleştir:** zamanlayıcıyı ve webhook'u kapatır ya da açar.

### Görsel editör

**✎ Editörde aç** ya da **+ Yeni akış** ile açılır (en üstteki ekran görüntüsü).

| İşlem | Nasıl |
|---|---|
| Düğüm eklemek | Soldaki paletten tuvale **sürükleyin** |
| Düğüm hakkında bilgi | Paletteki düğüme **tıklayın**: amaç, kullanım adımları, ayarlar, ipuçları |
| Bağlamak | Bir düğümün sağındaki noktadan sürükleyip diğer düğümün üstüne bırakın |
| Ayarlar | Düğüme tıklayın; sağ panelde alanlar ve **Kullanılabilir veriler** (önceki adımların çıktıları) görünür |
| Tetikleyici | Paletteki *Tetikleyici* bölümünden Manuel / ⏰ Zamanlayıcı / Webhook seçin |
| Test etmek | **▶ Çalıştır**: tetikleyicideki *Test verisi* ile çalışır, her düğümün sonucu üzerinde görünür. *Test verisi*nin altında da **📎 Dosya seç** vardır |
| Kısayollar | `Delete` sil · `Ctrl+S` kaydet · fare tekerleği yakınlaştır · boş alanı sürükle kaydır · `Esc` seçimi bırak |

Kaydederken akış doğrulanır. Hatalı alanlar ilgili düğümün üzerinde işaretlenir.

![Düğüm bilgi penceresi: PDF'den Metin](docs/img/dugum-bilgisi.png)
<sub>Paletteki bir düğüme tıklayınca açılan bilgi penceresi. **+ Tuvale ekle** ile düğümü doğrudan da ekleyebilirsiniz.</sub>

### Kimlik bilgileri (🔑)

![Kimlik bilgileri penceresi](docs/img/kimlik-bilgileri.png)

API anahtarları ve şifreler burada eklenir.
- Kaydedilen değer **bir daha gösterilmez**; şifreli kasada durur ve akışlarda yalnızca **adıyla** seçilir
  (`{{ $secrets.gemini }}`).
- Her tür için anahtarın nereden alınacağı pencerede yazar. Türler: OpenAI (ChatGPT), Google Gemini, Anthropic
  (Claude), Gmail (SMTP), WhatsApp (Cloud API), Genel (tek değer).

<a id="ilk-akis"></a>

## İlk akışınız (2 dakika)

1. **🔑 Kimlik bilgileri** → *Gmail (SMTP)* türünde ekleyin. Gmail adresinizi ve Google'dan alacağınız 16 haneli
   *uygulama şifresini* girin (normal şifre çalışmaz).
2. **+ Yeni akış** → soldan **Gmail** düğümünü tuvale sürükleyin. Alıcı, gönderen ve adet alanları otomatik olarak
   tetikleyicinin girdi JSON'una bağlanır (`{{ $trigger.alicilar }}`, `{{ $trigger.gonderen }}`…).
3. Tetikleyiciye tıklayın ve *Test verisi*nde `alicilar`, `konu`, `mesaj` alanlarını doldurun. Önce kendi
   adresinizi yazın. Ardından **▶ Çalıştır**.
4. Her gün çalışsın istiyorsanız tetikleyiciyi **⏰ Zamanlayıcı** yapın ve saati seçin.

Hazır örnekleri yüklemek için **JSON'dan içe aktar…** → `examples/` klasöründeki bir dosyanın içeriğini
yapıştırın.

## PDF okuma ve görsel anlama

### Bilgisayarınızdaki bir dosyayı okutmak

1. **PDF belgesini özetle** ya da **Görseli yapay zekâya anlat** akışını seçin (veya kendi akışınızı).
2. Girdi kutusunun üstündeki **📎 Dosya seç** düğmesine basıp dosyayı seçin. Dosya yüklenir ve girdiye
   `"pdf_adresi": "dosya://…/Fatura.pdf"` gibi bir başvuru yazılır.
3. **▶ Çalıştır**.

> `C:\Users\…` gibi bir yol yazmak işe yaramaz: sistem Docker içinde çalışır ve diskinizi göremez. Yol
> yazarsanız sistem sizi **📎 Dosya seç**'e yönlendirir. İnternetteki dosyalar için `https://…` adresi de
> yazabilirsiniz; o sitenin alan adı `HTTP_EGRESS_ALLOWLIST` listesinde olmalı.

| | PDF'den Metin | Görsel Anlama |
|---|---|---|
| Ne yapar | PDF'in metin katmanını çıkarır (başlık, sayfa sayısı ile) | Görseli yapay zekâya yorumlatır, üzerindeki yazıyı okur, istenirse JSON döndürür |
| Kabul edilen | PDF, en fazla 25 MB | PNG, JPEG, WebP, GIF; en fazla 5 MB (iPhone HEIC → önce JPEG'e çevirin) |
| Gereken | Hiçbir şey (tamamen yerel) | Gemini / ChatGPT / Claude anahtarı ya da yerel görsel model |
| Taranmış belge | Metin yoksa `has_text: false` döner; Koşul ile ayırıp Görsel Anlama'ya verin | Yazıyı okuyabilir |

![Görseli yapay zekâya anlat: sonuç](docs/img/gorsel-anlama.png)
<sub>Görsel Anlama sonucu: başlık, açıklama, görseldeki yazı ve etiketler JSON olarak.</sub>

**Görsel anlama için yapay zekâ seçenekleri:**
- **Gemini (önerilen):** Google AI Studio'dan ücretsiz API anahtarı alın. 🔑 Kimlik bilgileri'nden *Google Gemini*
  türünde, adı `gemini` olarak ekleyin.
  - Model boş bırakılırsa hızlı olan `gemini-flash-lite-latest` kullanılır.
  - Gemini yoğunsa (503) sistem kendiliğinden diğer Gemini modeline geçer ve bekleyip yeniden dener.
- **Yerel model:** `ollama pull gemma3:4b` (~3 GB). Düğümde sağlayıcıyı *Yerel* yapın. Fotoğraflar
  bilgisayarınızdan çıkmaz.
- **ChatGPT / Claude:** ilgili anahtarı ekleyip sağlayıcıyı seçin.

**Gizlilik:**
- Yüklenen dosyalar `FILE_RETENTION_DAYS` (varsayılan 7) gün saklanır, sonra silinir.
- Çalıştırma kayıtlarına dosyanın kendisi değil, yalnızca adı ve kısa başvurusu yazılır.
- Dosyanın türüne adından değil içeriğinden karar verilir.

## Düğümler

| Kategori | Düğüm | Ne işe yarar |
|---|---|---|
| **Tetikleyici** | ▶ Manuel | **▶ Çalıştır** ile, verdiğiniz JSON girdisiyle başlar |
| | ⏰ Zamanlayıcı | Her gün / hafta içi / haftalık / her N dakika / cron; her çalıştırmada aynı JSON verisini verir |
| | ⇢ Webhook | Dış bir sistem HMAC imzalı HTTP isteğiyle başlatır |
| **Yapay Zekâ** | ChatGPT · Gemini · Claude | Bulut modelleri; metin ya da JSON yanıt |
| | Yerel LLM | Ollama ile bilgisayarınızda; anahtar gerekmez, veri dışarı çıkmaz |
| | Otonom Ajan | Hedefe ulaşmak için araçları (diğer akışları) kendisi seçip kullanan ajan |
| **İletişim** | Gmail | E-posta gönderir (alıcılar, gönderen adı, adet girdi JSON'undan) |
| | WhatsApp | Resmî Cloud API ile mesaj gönderir |
| **Web'den Veri** | Web Sayfası Oku | Sayfanın okunur metnini ve başlığını çıkarır |
| | RSS / Haber Oku | Haber akışından son başlıkları alır |
| | HTTP İsteği | Herhangi bir JSON API'sini çağırır |
| **Belge ve Görsel** | PDF'den Metin | PDF metnini çıkarır (yerel dosya ya da adres) |
| | Görsel Anlama | Fotoğraf / ekran görüntüsünü yapay zekâya yorumlatır |
| **Mantık ve Akış** | Koşul (Eğer) | Değeri karşılaştırır; **Evet** / **Hayır** dalına göre devam eder |
| | Tarih / Saat | Bugün, yarın, gün adı, biçimlenmiş tarih |
| | İnsan Onayı | Akışı durdurur, **Bekleyen onaylar**'dan onay ya da red bekler |
| **Veri ve Kod** | Veri Düzenle | Kod yazmadan yeni bir JSON oluşturur, alanları birleştirir |
| | Kod | JavaScript; internete kapalı, yalıtılmış bir ortamda çalışır |

Her düğümün tüm ayarları için paletteki düğüme tıklayın ya da [`docs/KULLANIM.md`](docs/KULLANIM.md) dosyasına bakın.

<a id="ifadeler"></a>

## İfadeler: düğümler arasında veri taşıma

Bir alana `{{ … }}` yazarak başka bir yerdeki veriyi kullanırsınız. Editördeki **Kullanılabilir veriler**
listesine tıklamak ifadeyi kendiliğinden ekler.

| İfade | Anlamı |
|---|---|
| `{{ $trigger.sehir }}` | Akışın girdi JSON'undaki `sehir` alanı |
| `{{ $nodes.pdf.data.payload.text }}` | `pdf` kimlikli düğümün çıktısındaki `text` |
| `{{ $nodes.gorsel.data.payload.json.baslik }}` | Yapay zekânın JSON yanıtındaki `baslik` |
| `{{ $trigger.adet ?? 1 }}` | Değer yoksa varsayılan |
| `{{ $secrets.gemini }}` | Kimlik bilgisi; **yalnızca** kimlik bilgisi alanında çözülür |

Gizli değerler çıktılara, kayıtlara ve LLM'e hiçbir zaman düz metin olarak geçmez.

Bir düğümü yalnızca belli bir durumda çalıştırmak için *Koşul (yalnızca şu doğruysa çalış)* alanına
`{{ $nodes.kosul.data.payload.passed }}` yazın. Koşul tutmadığında düğüm *Atlandı* olur.

## Hazır örnek akışlar

`examples/` klasöründe, **JSON'dan içe aktar…** ile yüklenir.

| Dosya | Ne yapar |
|---|---|
| `sabah-brifingi.json` | Hafta içi her sabah: hava + haber + tarih → LLM brifingi → mail. Yağmur ihtimaline göre şemsiye notu ekler; önemli haber varsa ayrıca uyarır |
| `gunluk-hava-maili.json` | Her sabah hava tahmini ve yorumu maili |
| `haber-ozeti.json` | Hafta içi 09:00 BBC Türkçe haber özeti maili |
| `musteri-yonlendirme.json` | Müşteri mesajını sınıflandırır; acilse ekibe mail, değilse yanıt taslağı |
| `web-sayfasi-ozet.json` | Verilen web sayfasını okuyup 5 maddede özetler |
| `pdf-ozet.json` | PDF'in metnini çıkarır, yerel LLM ile 5 maddede özetler; taranmış PDF'i Koşul ile ayırır |
| `gorsel-anlat.json` | Görseli Gemini'ye yorumlatır: açıklama, görseldeki yazı, başlık ve etiketler (JSON) |
| `ajan-hava.json` · `ajan-musteri.json` | Otonom ajan örnekleri (araç kullanan yerel model) |
| `order-saga.json` | Webhook + insan onayı + Saga telafisi (API kullanımını gösteren teknik örnek) |

Mail atan örneklerde alıcılar (`alicilar`) ve gönderen adı (`gonderen`) girdi JSON'unda durur.
- Önce kendi adresinizle deneyin.
- Zamanlanmış akışlar kaydedildiği anda çalışmaya başlar; **⏸ Durdur** ile kapatılır.

## Ayarlar (`.env`)

En sık değiştirilenler (tamamı açıklamalarıyla `.env.example` içinde):

| Ayar | Ne işe yarar |
|---|---|
| `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `BOOTSTRAP_ADMIN_TOKEN` | **Mutlaka** rastgele değerlerle değiştirin. `CHANGE_ME` kalırsa sistem açılmaz |
| `HTTP_EGRESS_ALLOWLIST` | Düğümlerin bağlanabileceği siteler (virgülle). Yeni bir site/API kullanacaksanız buraya ekleyin |
| `LLM_BASE_URL`, `LLM_MODEL` | Yerel model sunucusu ve varsayılan model (örn. `http://host.docker.internal:11434`, `llama3.1:8b`) |
| `FILE_RETENTION_DAYS` | 📎 ile yüklenen dosyaların saklanma süresi (gün, varsayılan 7) |
| `WORKER_CONCURRENCY` | Aynı anda çalışabilecek düğüm sayısı |
| `LOG_LEVEL` | Kayıt ayrıntısı (`info`, `debug`…) |

`.env` değiştirdikten sonra: `docker compose up -d`.

## Güvenlik

| Önlem | Ayrıntı |
|---|---|
| Yalnızca bu bilgisayar | Arayüz (`3000`) ve API (`8080`) yalnızca `127.0.0.1` üzerinde açılır |
| Şifreli kasa | Kimlik bilgileri zarf şifrelemeyle saklanır (kayıt başına anahtar + AES-256-GCM). Kaydedilen değer bir daha gösterilmez |
| Dışarı çıkış izni | Düğümler yalnızca `HTTP_EGRESS_ALLOWLIST` içindeki sitelere bağlanır. Yönlendirmeler de denetlenir. Özel/iç ağ adresleri (SSRF) engellenir |
| Yalıtılmış kod | Kod düğümü internete kapalı, salt okunur, kaynakları sınırlı ayrı bir kapsayıcıda çalışır |
| Güvenli ifadeler | `{{ }}` motoru kendi ayrıştırıcısını kullanır: `eval` yok, prototip erişimi yok |
| Dosya yükleme | Yalnızca PDF/PNG/JPEG/GIF/WebP. Tür, içeriğe bakılarak belirlenir. Boyut sınırları uygulanır ve dosyalar süreli saklanır. PDF okuyucu `eval` içermeyen pdf.js sürümüdür, belgedeki kod çalışmaz |
| Webhook | Akış başına HMAC-SHA256 imzası, zaman damgası ve tekrar oynatma (replay) koruması |
| Kayıt ve maskeleme | Değiştirilemez (hash zincirli) denetim kaydı. Çıktılardaki e-posta, telefon, token gibi veriler maskelenir |
| Sertleştirilmiş kapsayıcılar | Salt okunur dosya sistemi, tüm yetkiler kapalı, `no-new-privileges`. Arayüz yalnızca API'yi görür, veritabanını göremez |

**Yapmanız gerekenler:**
- `.env` dosyasını asla paylaşmayın ya da commit etmeyin (`.gitignore` içinde).
- `CHANGE_ME` değerlerini değiştirin.
- Gerçek kullanımda isimli API anahtarları (`POST /v1/tokens`) oluşturup `BOOTSTRAP_ADMIN_TOKEN` değerini kaldırın.
- İzin listesine yalnızca gerçekten kullandığınız siteleri ekleyin. `*` her siteye izin verir.
- Kişisel belge ve fotoğraflar için yerel modeli tercih edin. Bulut sağlayıcısı seçerseniz görsel o sağlayıcıya gönderilir.

## Sürekli açık çalıştırma

Tüm servisler `restart: unless-stopped` ile tanımlıdır; Docker Desktop açıldığında kendiliğinden kalkarlar.
Bunun için yapmanız gerekenler:
- Docker Desktop'ta *Start when you sign in* ayarını açın.
- Bilgisayarın uykuya geçmesini engelleyin.

`scripts/otomatik-baslat.cmd`, Windows açılışında Docker'ın hazır olmasını bekleyip servisleri kaldırır. Kısayolunu
Başlangıç klasörüne koyun (`Win+R` → `shell:startup`).

Bilgisayar kapalıyken de çalışması için sistemi küçük bir sunucuya (VPS ya da mini PC) taşımanız gerekir.
Ayrıntılar [`docs/KULLANIM.md`](docs/KULLANIM.md) içinde.

## Sorun giderme

| Mesaj / durum | Çözüm |
|---|---|
| `… is not in the egress allowlist` | Sitenin alan adını `.env` → `HTTP_EGRESS_ALLOWLIST`'e ekleyip `docker compose up -d` |
| "Bu akış şu kimlik bilgilerine ihtiyaç duyuyor…" / `Secret "x" does not exist` | 🔑 Kimlik bilgileri'nden **o adla** ekleyin |
| `… is a path on your computer` | Yol yazmayın; **📎 Dosya seç** kullanın |
| `the uploaded file was not found or has expired` | Yüklenen dosyanın süresi dolmuş; dosyayı yeniden seçin |
| `The local vision model "gemma3:4b" is not installed` | `ollama pull gemma3:4b` ya da bulut sağlayıcısı seçin |
| `Gemini responded with HTTP 503 … high demand` | Gemini geçici olarak yoğun; sistem bekleyip yeniden dener. Sürerse biraz sonra tekrar çalıştırın |
| `api-gateway erişilemiyor` | Docker Desktop açık mı? `docker compose up -d` |
| Mail gitmiyor | Gmail'de 2 adımlı doğrulama açık olmalı ve *uygulama şifresi* kullanılmalı |
| Yerel model çok yavaş | Daha küçük model seçin ya da "En fazla karakter" ile metni kısaltın |

Ayrıntılı kayıtlar için `docker compose logs -f orchestrator-worker` komutunu kullanın.

## Proje yapısı

```
apps/
  api-gateway/       REST API, webhook, onaylar, dosya yükleme, yetkilendirme, hız sınırı
  worker/            Akışları çalıştıran işçi + zamanlayıcı
  sandbox-runner/    Kod düğümü için yalıtılmış çalışma ortamı
packages/
  orchestrator/      Akış doğrulama, durum makinesi, düğümler (LLM, Gmail, Web, PDF, Görsel, Koşul…)
  agent-runtime/     Otonom ajan döngüsü ve LLM istemcileri
  expression-engine/ {{ }} ifade motoru
  vault/             Şifreli kimlik bilgisi kasası
  sandbox-protocol/  Worker ↔ sandbox iletişim protokolü
  shared/            Ortak tipler, loglama, maskeleme, denetim kaydı
ui/                  Web arayüzü (editör, kimlik bilgileri, çalıştırma ekranı, dosya yükleme)
migrations/          PostgreSQL şeması
examples/            Hazır akışlar
scripts/             Yardımcı betikler (otomatik başlatma, ajan çalıştırma, onay verme, webhook gönderme)
tests/               Birim ve uçtan uca testler
docs/                Kılavuzlar ve ekran görüntüleri (docs/img)
```

## Geliştirme

```bash
pnpm install
pnpm build
pnpm test          # birim + sandbox testleri
pnpm typecheck
```

Uçtan uca testler bir PostgreSQL veritabanı ister:

```bash
E2E_DATABASE_URL=postgres://postgres@127.0.0.1:55432/otonom_e2e pnpm test
```

- Kaynak değişikliğinden sonra Docker imajlarını yenilemek için: `docker compose up -d --build`.
- Arayüz dosyaları (`ui/`) kapsayıcıya doğrudan bağlıdır; değişiklikler sayfa yenilenince gelir.

## Belgeler

- [`docs/KULLANIM.md`](docs/KULLANIM.md): kurulum, arayüz, düğümlerin tüm ayarları, API, zamanlayıcı, sürekli açık çalıştırma
- [`docs/MIMARI.md`](docs/MIMARI.md): sistemin içeride nasıl çalıştığı (servisler, durum makinesi, hata yönetimi)
- [`docs/SPESIFIKASYON.md`](docs/SPESIFIKASYON.md): projenin temel aldığı teknik şartname

**Teknoloji:** TypeScript (Node.js 22), pnpm monorepo, PostgreSQL 16, Redis 7 + BullMQ, Fastify, Zod, unpdf (pdf.js),
Docker Compose.
