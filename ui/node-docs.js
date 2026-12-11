// Düğüm yardım metinleri: editörün sol listesinde bir düğüme tıklanınca açılan bilgi penceresinde gösterilir.
// Anahtarlar nodes.js içindeki KINDS anahtarlarıdır; tetikleyiciler "trigger:<tür>" ile yazılır.
// Alanlar: purpose (ne işe yarar), uses (ne zaman kullanılır), steps (nasıl kullanılır), example (örnek akış),
// tips (ipuçları / dikkat), needs (ön koşullar). Hepsi düz metindir; ekrana textContent ile basılır.
(function (root) {
  'use strict';

  const DOCS = {
    'trigger:manual': {
      purpose: 'Akışı siz istediğinizde, editördeki ▶ Çalıştır düğmesiyle (ya da API\'den) başlatır. Denemeler ve elle tetiklenen işler için en basit başlangıç noktasıdır.',
      uses: ['Yeni bir akışı kurarken denemek', 'Bir metni, adresi ya da müşteri mesajını elle verip işletmek', 'Zamanlayıcıya geçirmeden önce akışı test etmek'],
      steps: [
        'Tetikleyici kartına tıklayın ve sağ panelde "Manuel" seçili olsun.',
        '"Örnek girdi (JSON)" kutusuna akışın alacağı veriyi yazın, ör. {"ad": "Ayşe", "mesaj": "…"}.',
        'Düğümlerde bu veriye {{ $trigger.ad }} biçiminde erişin.',
        '▶ Çalıştır\'a basın; her düğümün sonucu tuvalde ve alttaki panelde görünür.',
      ],
      example: 'Manuel {adres} → Web Sayfası Oku → Yerel LLM (özetle)',
      tips: ['Aynı girdiyle iki kez çalıştırmak yeni bir çalıştırma oluşturur; editör her seferinde benzersiz bir anahtar gönderir.'],
    },
    'trigger:schedule': {
      purpose: 'Akışı belirlediğiniz saatlerde kendiliğinden başlatır: her gün 08:00, hafta içi, haftada bir, ayda bir, her saat, her N dakika ya da özel bir cron ifadesiyle.',
      uses: ['Her sabah hava durumu / haber / brifing maili', 'Hafta içi belirli saatte rapor hazırlamak', 'Bir web sayfasını ya da RSS\'i düzenli kontrol etmek', 'Periyodik hatırlatmalar'],
      steps: [
        'Bu öğeyi tuvale sürükleyin (ya da aşağıdaki "Tetikleyici yap" düğmesine basın); tetikleyici kartı ⏰ Zamanlayıcı olur.',
        'Sağ panelde "Ne sıklıkla?" ve saati seçin. Panel bir sonraki çalışma zamanını gösterir.',
        '"Örnek girdi (JSON)" kutusuna her çalıştırmada kullanılacak sabit veriyi yazın (alıcılar, şehir…). Düğümlerde {{ $trigger.alan }} ile kullanılır.',
        'Kaydet\'e bastığınız anda zamanlayıcı devreye girer. Durdurmak için üstteki ⏸ Durdur düğmesini kullanın.',
      ],
      example: 'Zamanlayıcı (hafta içi 07:45) → Tarih + Hava + RSS → Yerel LLM → Gmail',
      tips: [
        'Saat dilimi varsayılan olarak Europe/Istanbul\'dur.',
        'Özel cron 5 alanlıdır: dakika saat ayın-günü ay haftanın-günü. Ör. "0 9 * * 1-5" = hafta içi 09:00, "*/15 * * * *" = 15 dakikada bir.',
        'Mail atan zamanlı akışları önce elle (▶ Çalıştır) deneyin; sık aralık seçerseniz çok sayıda mail gidebilir.',
        'Durdurulmuş bir akışı düzenleyip kaydetmek onu yeniden açmaz.',
      ],
    },
    'trigger:webhook': {
      purpose: 'Başka bir sistem (site formu, ödeme sistemi, başka bir uygulama) imzalı bir HTTP isteği gönderdiğinde akışı başlatır. İsteğin gövdesi $trigger olur.',
      uses: ['Web sitenizdeki iletişim formundan gelen mesajı işlemek', 'Başka bir servisin olay bildirimini (sipariş, ödeme) karşılamak'],
      steps: [
        'Tetikleyiciyi Webhook yapın ve akışı kaydedin. İlk kayıtta editör, webhook adresini ve bu akışa özel imza anahtarını bir kez gösterir; anahtarı saklayın. Kaybederseniz tetikleyici panelinden yenisini üretebilirsiniz (eskisi geçersiz olur).',
        'Dış sistem POST /v1/webhooks/<akış-id> adresine JSON göndersin; istek x-timestamp ve x-signature (gövdenin bu anahtarla HMAC-SHA256 imzası) başlıklarını taşımalıdır. Örnek istemci: scripts/send-webhook.mjs.',
        'Gelen alanlara {{ $trigger.alan }} ile erişin.',
      ],
      example: 'Webhook (form) → Yerel LLM (sınıflandır) → Koşul (acil mi?) → Gmail',
      tips: ['İmzasız ya da süresi geçmiş istekler reddedilir. Ayrıntı: docs/KULLANIM.md "Webhook" bölümü.'],
    },

    openai: {
      purpose: 'OpenAI\'ın ChatGPT modelleriyle (gpt-4o-mini vb.) metin üretir: özetleme, çeviri, sınıflandırma, yanıt yazma, metinden bilgi çıkarma.',
      uses: ['Yerel modelden daha kaliteli Türkçe metin gerektiğinde', 'Uzun metinleri özetlemek', 'Metinden yapılandırılmış veri (JSON) çıkarmak'],
      steps: [
        'Önce 🔑 Kimlik bilgileri\'nden OpenAI API anahtarınızı ekleyin (tür: OpenAI).',
        'Düğümde kimlik bilgisini seçin, modeli belirleyin.',
        '"Mesaj (prompt)" kutusuna ne istediğinizi yazın; önceki düğümlerin çıktısını {{ $nodes.kaynak.data.payload.text }} gibi ekleyin.',
        'Sonucu almak için "JSON olarak ayrıştır" açıksa {{ $nodes.<id>.data.payload.json.alan }}, değilse .text kullanın.',
      ],
      example: 'RSS Oku → ChatGPT ("3 maddede özetle") → Gmail',
      needs: 'OpenAI API anahtarı (ücretli kullanım) ve .env allowlist\'te api.openai.com.',
      tips: ['Sıcaklık düşük (0–0.3) = tutarlı, yüksek = yaratıcı.', 'Gönderdiğiniz metin OpenAI\'a gider; gizli veri için Yerel LLM\'i tercih edin.'],
    },
    gemini: {
      purpose: 'Google Gemini modelleriyle metin üretir. Özetleme, çeviri, sınıflandırma ve yaratıcı yazım için kullanılır.',
      uses: ['Ücretsiz katmanla hızlı denemeler', 'Uzun belgeleri özetlemek', 'Çok dilli içerik'],
      steps: [
        'Google AI Studio\'dan API anahtarı alıp 🔑 Kimlik bilgileri\'ne ekleyin (tür: Gemini).',
        'Düğümde kimlik bilgisini ve modeli seçin, prompt\'u yazın.',
        'Çıktı: {{ $nodes.<id>.data.payload.text }} (JSON modunda .json).',
      ],
      example: 'Web Sayfası Oku → Gemini ("Türkçe özetle") → Gmail',
      needs: 'Gemini API anahtarı ve allowlist\'te generativelanguage.googleapis.com.',
      tips: ['Metin Google\'a gönderilir; gizli veriler için Yerel LLM kullanın.'],
    },
    anthropic: {
      purpose: 'Anthropic Claude modelleriyle metin üretir. Uzun ve dikkatli akıl yürütme, iyi Türkçe yazım ve talimatlara sadık kalma gerektiren işler içindir.',
      uses: ['Müşteriye gidecek yanıt taslakları', 'Uzun belge analizi', 'Karmaşık sınıflandırma ve bilgi çıkarma'],
      steps: [
        'Anthropic Console\'dan API anahtarı alıp 🔑 Kimlik bilgileri\'ne ekleyin (tür: Anthropic).',
        'Düğümde kimlik bilgisini ve modeli seçin, sistem talimatını ve prompt\'u yazın.',
        'Çıktı: {{ $nodes.<id>.data.payload.text }} (JSON modunda .json).',
      ],
      example: 'Webhook (müşteri mesajı) → Claude (yanıt taslağı) → İnsan Onayı → Gmail',
      needs: 'Anthropic API anahtarı ve allowlist\'te api.anthropic.com.',
      tips: ['Claude API sıcaklık ayarını yeni modellerde kabul etmez; boş bırakın.', 'Metin Anthropic\'e gönderilir.'],
    },
    local: {
      purpose: 'Bilgisayarınızda çalışan modelle (Ollama, ör. llama3.1:8b) metin üretir. API anahtarı gerekmez, ücretsizdir, veri bilgisayarınızdan çıkmaz.',
      uses: ['Gizli/kişisel verilerle çalışmak', 'Ücretsiz özetleme ve sınıflandırma', 'İnternet bağlantısı olmadan LLM adımı'],
      steps: [
        'Ollama\'nın açık olduğundan emin olun (model: .env LLM_MODEL).',
        'Prompt\'u yazın; önceki düğüm çıktılarını {{ … }} ile ekleyin.',
        'Yapılandırılmış sonuç istiyorsanız "JSON olarak ayrıştır"ı açın ve prompt\'ta istediğiniz JSON biçimini örnekleyin; sonra {{ $nodes.<id>.data.payload.json.alan }}.',
      ],
      example: 'Manuel (müşteri mesajı) → Yerel LLM (JSON: konu, aciliyet) → Koşul (aciliyet = yüksek?)',
      tips: [
        'İlk çalıştırma modeli belleğe yüklediği için yavaş olabilir.',
        '8B model bazen tekrara düşer ya da uydurur; sistem talimatına "yalnızca verilen bilgiye dayan" yazın, sıcaklığı düşük tutun.',
        'Kaliteli sonuç gereken yerde ChatGPT / Gemini / Claude düğümüyle değiştirebilirsiniz.',
      ],
    },
    agent: {
      purpose: 'Verdiğiniz hedefe ulaşmak için adım adım düşünen, gerektiğinde araç (saat, web\'den okuma, kod çalıştırma) kullanan otonom bir ajandır. Emin olmadığında ya da riskli bir işlem yapacağında insan onayı ister.',
      uses: ['Adımları önceden bilinmeyen araştırma işleri', 'Birden çok kaynaktan veri toplayıp sonuç çıkarma', 'Hesaplama gerektiren görevler (kod aracıyla)'],
      steps: [
        '"Hedef" kutusuna ne istediğinizi, adımları ve beklenen sonucu açıkça yazın.',
        '"İzin verilen araçlar"dan yalnızca gerekenleri seçin (en az yetki).',
        '"Bağlam" alanında ajanın göreceği veriyi verin (varsayılan: {{ $trigger }}).',
        'Sonuç: {{ $nodes.<id>.data.payload.result }}.',
      ],
      example: 'Manuel {soru} → Otonom Ajan (http_get + run_code) → Gmail',
      tips: [
        'http_request (veri gönderme) her kullanımda onay ister.',
        'Güven eşiğinin altında kalırsa akış "Onay bekliyor" durumuna geçer; üstteki Onaylar düğmesinden karar verirsiniz.',
        'Ajan yerel modelle çalışır; basit ve net hedefler daha iyi sonuç verir.',
      ],
    },
    gmail: {
      purpose: 'Gmail hesabınızdan e-posta gönderir (SMTP + uygulama şifresi). Bir veya birden çok alıcıya, düz metin ya da HTML olarak, istenirse birkaç kopya hâlinde.',
      uses: ['Akış sonuçlarını (özet, rapor, brifing) mail olarak almak', 'Acil durumlarda ekibe bildirim', 'Müşteriye otomatik yanıt'],
      steps: [
        'Google hesabınızda 2 adımlı doğrulamayı açın, "Uygulama şifreleri"nden 16 haneli şifre oluşturun.',
        '🔑 Kimlik bilgileri\'nden Gmail türünde ekleyin (adres + uygulama şifresi). Normal Gmail şifreniz çalışmaz.',
        'Alıcıları virgülle yazın ya da girdiden alın: {{ $trigger.alicilar }} (metin veya ["a@…","b@…"] listesi).',
        'Konu ve iletiye önceki düğümlerin çıktısını ekleyin: {{ $nodes.ozet.data.payload.text }}.',
      ],
      example: 'Zamanlayıcı → RSS Oku → Yerel LLM (özet) → Gmail',
      needs: 'gmail kimlik bilgisi ve allowlist\'te smtp.gmail.com.',
      tips: [
        '"Kaç adet" en fazla 10; kopyalar 1 sn arayla gider, konuya (1/3) eklenir.',
        'Gerçek adreslere mail atan akışları önce kendi adresinizle deneyin.',
        'Çıktı: message_id, accepted (kabul eden alıcılar), sent (gönderilen adet).',
      ],
    },
    whatsapp: {
      purpose: 'Resmî WhatsApp Cloud API (Meta) üzerinden mesaj gönderir: serbest metin ya da Meta\'nın onayladığı şablon mesaj.',
      uses: ['Sipariş/randevu bildirimi', 'Acil durum uyarısı', 'Günlük özetleri telefona almak'],
      steps: [
        'Meta for Developers\'ta bir uygulama oluşturup WhatsApp ürününü ekleyin; test numarası ve erişim anahtarı alın.',
        '🔑 Kimlik bilgileri\'ne WhatsApp türünde ekleyin (Phone number ID + access token).',
        'Alıcıyı uluslararası biçimde yazın (ör. 905xxxxxxxxx).',
        'Serbest metin yalnızca son 24 saatte size yazmış kişiye gider; diğerleri için "template" seçip onaylı şablon adını verin.',
      ],
      example: 'Koşul (acil mi?) → Evet: WhatsApp (ekibe uyarı)',
      needs: 'WhatsApp Cloud API kimlik bilgisi ve allowlist\'te graph.facebook.com.',
      tips: ['Test numarasıyla yalnızca Meta panelinde doğruladığınız numaralara mesaj gönderebilirsiniz.', 'Resmî olmayan kütüphaneler (WhatsApp Web otomasyonu) hesabın kapatılmasına yol açabileceği için kullanılmaz.'],
    },
    condition: {
      purpose: 'Bir değeri kontrol edip akışı ikiye ayırır: koşul sağlanırsa yeşil "Evet" çıkışına, sağlanmazsa kırmızı "Hayır" çıkışına bağlı düğümler çalışır; diğer daldakiler "Atlandı" olur.',
      uses: ['"Aciliyet yüksekse ekibe mail at, değilse taslak yaz"', '"Yağış ihtimali %50\'den büyükse şemsiye notu ekle"', '"Liste boşsa mail atma"', 'LLM\'in verdiği evet/hayır kararına göre yol seçmek'],
      steps: [
        '"Kontrol edilecek değer"e bir ifade yazın: {{ $nodes.siniflandir.data.payload.json.aciliyet }}.',
        'Operatörü seçin (eşittir, içerir, büyüktür, boştur, doğrudur…) ve gerekiyorsa karşılaştırılacak değeri girin.',
        'Kartın sağındaki Evet noktasından bir düğüme, Hayır noktasından başka bir düğüme bağlantı çekin.',
        'Sonraki düğümlerde {{ $nodes.<id>.data.payload.passed }} (true/false) ve .value kullanılabilir.',
      ],
      example: 'Yerel LLM (aciliyet) → Koşul (= "yüksek") → Evet: Gmail (ekibe) / Hayır: Yerel LLM (yanıt taslağı)',
      tips: [
        '"2,5" gibi sayı metinleri sayı olarak karşılaştırılır; metinler büyük/küçük harf duyarsızdır (Türkçe İ/ı doğru işlenir).',
        '"doğrudur" evet, true, 1, yes, doğru, açık değerlerini kabul eder.',
        'İki dalı tekrar birleştiren düğümde atlanan dalın çıktısı boş gelir; {{ a ?? b }} ile hangisi varsa onu alın.',
      ],
    },
    datetime: {
      purpose: 'Şimdiki tarih ve saati Türkçe ve sayısal biçimlerde verir; gün veya saat ekleyip çıkararak "yarın", "dün" gibi tarihler de üretir.',
      uses: ['Mail konusuna "10 Aralık 2026 Perşembe" yazmak', 'LLM\'e bugünün tarihini söylemek', 'Yarının tarihiyle bir API sorgusu yapmak'],
      steps: [
        'Saat dilimini bırakın (Europe/Istanbul) ya da değiştirin.',
        'İsterseniz "gün ekle" (ör. 1 = yarın, -1 = dün) ya da "saat ekle" girin.',
        'Çıktıları kullanın: .text ("10 Aralık 2026 Perşembe, 08:00"), .date ("10.12.2026"), .time, .weekday, .month_name, .iso, .unix.',
      ],
      example: 'Zamanlayıcı → Tarih/Saat → Gmail (konu: "Rapor — {{ $nodes.tarih.data.payload.text }}")',
      tips: ['Akıştaki başka düğümlere bağlı olmadan tetikleyiciden doğrudan beslenebilir; paralel çalışır.'],
    },
    web_page: {
      purpose: 'Bir web sayfasını indirip okunabilir metnini çıkarır. Menüler, dil listeleri, dipnot işaretleri, script ve stil gibi gereksiz kısımları atar; sonucu LLM\'e vermeye hazırdır.',
      uses: ['Bir makaleyi/haberi özetlemek', 'Bir sayfadaki fiyat, duyuru veya bilgiyi takip etmek', 'Ajan ya da LLM\'e kaynak metin sağlamak'],
      steps: [
        'Adresi yazın ya da girdiden alın: {{ $trigger.adres }} (https:// ile başlamalı).',
        'Gerekirse "en fazla karakter" değerini ayarlayın (varsayılan 20000; yerel LLM için 5000 civarı iyidir).',
        'Çıktılar: .text, .title, .url (son yönlendirmeden sonraki adres), .length, .truncated.',
      ],
      example: 'Manuel {adres} → Web Sayfası Oku → Yerel LLM ("5 maddede özetle") → Dönüştür',
      needs: 'Sitenin alan adı .env HTTP_EGRESS_ALLOWLIST içinde olmalı (ör. tr.wikipedia.org).',
      tips: [
        'En fazla 5 yönlendirme izlenir; her yönlendirme adresi de allowlist kontrolünden geçer.',
        'JavaScript ile sonradan yüklenen içerik görünmez; yalnızca sunucunun gönderdiği HTML okunur.',
        'PDF ve resim gibi HTML olmayan adresler hata verir; JSON API\'ler için HTTP İsteği düğümünü kullanın.',
      ],
    },
    rss: {
      purpose: 'Bir haber sitesinin ya da blogun RSS/Atom beslemesini okuyup son yazıları (başlık, bağlantı, tarih, özet) listeler. Ayrıca LLM\'e verilmeye hazır numaralı bir metin üretir.',
      uses: ['Günlük haber özeti maili', 'Bir blogdaki yeni yazıları takip', 'Belirli bir konudaki haberleri LLM ile süzmek'],
      steps: [
        'Besleme adresini yazın (ör. https://feeds.bbci.co.uk/turkce/rss.xml).',
        'Kaç haber alınacağını seçin (1–50).',
        'LLM\'e .text verin ("1. Başlık — özet\\n   bağlantı" biçiminde); tek tek erişim için .items[0].title, .items[0].link.',
      ],
      example: 'Zamanlayıcı (09:00) → RSS Oku → Yerel LLM (özet) → Gmail',
      needs: 'Besleme alan adı allowlist\'te olmalı (ör. feeds.bbci.co.uk).',
      tips: ['Sitelerin çoğunda adres /rss, /feed ya da /rss.xml ile biter.', 'Özetler HTML\'den arındırılır ve kısaltılır.'],
    },
    pdf: {
      purpose: 'Bir PDF dosyasının içindeki metni çıkarır: fatura, sözleşme, dekont, rapor, makale… Çıkan metni bir LLM düğümüne verip özetletebilir, içinden bilgi (tutar, tarih, ad) çıkartabilir ya da maille gönderebilirsiniz.',
      uses: ['Bir faturadaki tutarı ve son ödeme tarihini çıkarmak', 'Uzun bir raporu 5 maddede özetlemek', 'Sözleşmedeki önemli maddeleri listelemek', 'Bir sitede yayımlanan PDF duyuruyu düzenli okuyup özetlemek'],
      steps: [
        'Bilgisayarınızdaki PDF: akışı çalıştırırken Girdi kutusunun üstündeki 📎 Dosya seç düğmesine basıp dosyayı seçin. Dosya yüklenir ve girdideki "pdf_adresi" alanına dosya://… yazılır; sonra ▶ Çalıştır.',
        'İnternetteki PDF: "pdf_adresi" alanına https://… adresini yazın.',
        'Dosyanın kendisini base64 olarak da verebilirsiniz (örn. bir webhook ile gelen dosya).',
        'Arkasına bir LLM düğümü bağlayın; prompt\'a {{ $nodes.pdf.data.payload.text }} ekleyin.',
        'Taranmış (fotoğraf gibi) PDF\'lerde metin katmanı yoktur: o zaman has_text = false olur. Bunu Koşul düğümüyle kontrol edebilirsiniz.',
      ],
      example: 'Manuel {pdf_adresi} → PDF\'den Metin → Yerel LLM ("tutarı ve son ödeme tarihini JSON ver") → Gmail',
      needs: 'Adresle okumak için sitenin alan adı .env HTTP_EGRESS_ALLOWLIST listesinde olmalı. Dosya en fazla 25 MB. 📎 ile yüklenen dosyalar 7 gün saklanır, sonra silinir.',
      tips: [
        'C:\\Users\\… gibi bir bilgisayar yolu yazmayın: sistem Docker içinde çalıştığı için dosyalarınızı göremez. 📎 Dosya seç kullanın.',
        'Şifreli (parola korumalı) PDF\'ler okunamaz.',
        'Çok sayfalı belgelerde "En fazla sayfa" ve "En fazla karakter" ile sınırlayın; yerel model uzun metinde yavaşlar.',
        'Taranmış belgeler için sayfayı görsel olarak Görsel Anlama düğümüne verin.',
        'PDF yalnızca okunur, hiçbir kodu çalıştırılmaz (pdf.js\'in eval içermeyen sürümü).',
      ],
    },
    vision: {
      purpose: 'Bir görseli (fotoğraf, ekran görüntüsü, fiş, grafik, belge fotoğrafı) yapay zekâya yorumlatır. İçinde ne olduğunu anlatır, üstündeki yazıyı okur ya da istediğiniz bilgiyi JSON olarak çıkarır.',
      uses: ['Fiş/faturadan mağaza, tarih ve toplam tutarı çıkarmak', 'Ekran görüntüsündeki hata mesajını okuyup açıklamak', 'Bir ürün fotoğrafının açıklamasını yazmak', 'Taranmış belgedeki yazıyı metne çevirmek', 'Grafikteki eğilimi yorumlamak'],
      steps: [
        'Yapay zekâyı seçin: Gemini\'nin ücretsiz katmanı vardır; yerel model için önce "ollama pull gemma3:4b" (~3 GB) gerekir.',
        'Bulut sağlayıcılarında 🔑 Kimlik bilgileri\'nden API anahtarını ekleyip seçin.',
        'Bilgisayarınızdaki fotoğraf: akışı çalıştırırken Girdi kutusunun üstündeki 📎 Dosya seç ile seçin; "gorsel_adresi" alanına dosya://… yazılır. İnternetteki görsel için https:// adresi yazın.',
        '"Ne sorulsun?" kısmına sorunuzu yazın. Boş bırakırsanız görseli ayrıntılı anlatır ve üstündeki yazıyı aktarır.',
        'Yapılandırılmış sonuç için JSON seçeneğini açın ve prompt\'ta biçimi verin; sonra {{ $nodes.gorsel.data.payload.json.alan }}.',
      ],
      example: 'Webhook {gorsel_base64} → Görsel Anlama ("fişteki toplam tutarı ver", JSON) → Koşul (tutar > 1000) → Gmail',
      needs: 'Bir yapay zekâ: bulut sağlayıcısı için API anahtarı (🔑 Kimlik bilgileri, örnek akışta adı "gemini") ya da yerelde "ollama pull gemma3:4b". Görsel adresle verilirse alan adı allowlist\'te olmalı. Görsel en fazla 5 MB; 📎 ile yüklenenler 7 gün saklanır.',
      tips: [
        'Desteklenen biçimler: PNG, JPEG, WebP, GIF. iPhone HEIC fotoğraflarını önce JPEG\'e çevirin.',
        'Gemini\'de model boş bırakılırsa hızlı olan flash-lite kullanılır; Gemini yoğunsa sistem kendiliğinden diğer Gemini modeline geçer ve biraz bekleyip yeniden dener.',
        'Görsel seçtiğiniz sağlayıcıya gönderilir; kişisel görseller için yerel modeli tercih edin.',
        'Yazı okuma (OCR) için qwen2.5vl gibi modeller daha başarılıdır; Gemini ve GPT de iyi sonuç verir.',
        'Çıktıda image alanı görselin türünü ve boyutunu verir; görselin kendisi kayıtlara yazılmaz.',
      ],
    },
    transform: {
      purpose: 'Kod yazmadan yeni bir JSON nesnesi oluşturur: önceki düğümlerin çıktılarını seçer, yeniden adlandırır, metinleri birleştirir. Sabit metin ya da şablon üretmek için de kullanılır.',
      uses: ['Akışın sonunda düzenli bir sonuç nesnesi oluşturmak', 'Birden çok düğümün çıktısını tek yerde toplamak', 'Bir dala özel sabit not/mesaj üretmek'],
      steps: [
        '"Çıktı" alanına bir JSON yazın; değerlerde ifadeler kullanın: {"baslik": "{{ $nodes.sayfa.data.payload.title }}", "ozet": "{{ $nodes.ozet.data.payload.text }}"}.',
        'Sonraki düğümlerde {{ $nodes.<id>.data.payload.baslik }} ile erişin.',
      ],
      example: 'Koşul → Evet: Dönüştür ({"not": "☔ Şemsiye al"}) / Hayır: Dönüştür ({"not": "☀️ Güneşli"})',
      tips: ['Hesaplama veya döngü gerekiyorsa Kod düğümünü kullanın.', 'Tek bir ifade ("{{ $trigger.liste }}") yazılırsa değer türü (liste, sayı) korunur.'],
    },
    code: {
      purpose: 'JavaScript kodu çalıştırır. Kod, internet ve dosya erişimi olmayan, süre ve bellek sınırlı yalıtılmış bir ortamda (sandbox) çalışır.',
      uses: ['Hesaplama (toplam, ortalama, yüzde)', 'Listeleri süzmek, sıralamak, gruplamak', 'Metin ayrıştırma ve biçimlendirme'],
      steps: [
        'İhtiyacınız olan veriyi "Girdi (input)" alanında verin (ör. {{ $nodes.haberler.data.payload.items }}).',
        'Kodda input değişkenini kullanın ve sonucu return edin: return { liste: input.filter(x => x.title.includes("ekonomi")) }.',
        'Döndürdüğünüz değer düğümün çıktısıdır: {{ $nodes.<id>.data.payload.liste }}.',
      ],
      example: 'RSS Oku → Kod (başlıkta "deprem" geçenleri süz) → Koşul (boş değil mi?) → Gmail',
      tips: ['Ağ erişimi varsayılan olarak kapalıdır; veri almak için Web / HTTP düğümlerini kullanın.', 'Zaman aşımı ve bellek sınırını aşan kod durdurulur.', 'Fonksiyon gövdesi yazarsınız: en sonda mutlaka return ile bir değer döndürün.'],
    },
    http: {
      purpose: 'Herhangi bir REST/JSON API\'ye HTTP isteği (GET, POST, PUT, DELETE…) gönderir; yanıtı JSON ya da metin olarak verir.',
      uses: ['Hava durumu, döviz kuru gibi açık API\'lerden veri çekmek', 'Kendi sistemlerinize veri göndermek', 'Başka servislerin webhook\'larını tetiklemek'],
      steps: [
        'Yöntemi ve adresi girin; sorgu parametrelerini "query" alanına ayrı ayrı yazın.',
        'Gerekirse başlıkları ve gövdeyi (JSON) ekleyin; API anahtarı için {{ $secrets.ad }} yalnızca credential alanında kullanılabilir.',
        'Yanıt: {{ $nodes.<id>.data.payload.body.alan }}, durum kodu .status.',
      ],
      example: 'Zamanlayıcı → HTTP (api.open-meteo.com/v1/forecast) → Koşul (yağış ≥ %50) → Gmail',
      needs: 'Hedef alan adı allowlist\'te olmalı.',
      tips: ['Yönlendirmeler güvenlik nedeniyle izlenmez.', '4xx/5xx yanıtlar hata sayılır ve akışı durdurur.', 'Web sayfası metni için Web Sayfası Oku düğümü daha uygundur.'],
    },
    approval: {
      purpose: 'Akışı durdurup bir insanın onayını bekler. Onaylanırsa devam eder, reddedilirse akış durur. Mail göndermek, para harcamak gibi geri alınamaz adımlardan önce kullanılır.',
      uses: ['LLM\'in yazdığı müşteri yanıtını göndermeden önce kontrol etmek', 'Toplu mail ya da harici sisteme yazmadan önce son kontrol', 'Belirli bir tutarın üzerindeki işlemleri onaya bağlamak'],
      steps: [
        'Onaylanacak adımdan önce ekleyin ve bağlayın (ör. Yerel LLM → İnsan Onayı → Gmail).',
        '"Mesaj" alanında onaylayan kişiye neyi onayladığını gösterin: {{ $nodes.taslak.data.payload.text }}.',
        'Akış çalışınca üstteki "Onaylar" düğmesinde bekleyen istek görünür; Onayla ya da Reddet.',
      ],
      example: 'Webhook (müşteri) → Claude (yanıt taslağı) → İnsan Onayı → Gmail (müşteriye)',
      tips: ['"Bekleme süresi" (varsayılan 86400 sn = 1 gün) içinde karar verilmezse akış durur.', 'Sonraki düğümlerde .approved ve .comment kullanılabilir.'],
    },
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = DOCS;
  else root.OtonomNodeDocs = DOCS;
})(typeof window !== 'undefined' ? window : globalThis);
