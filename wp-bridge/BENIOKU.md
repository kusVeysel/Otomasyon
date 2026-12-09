# WhatsApp ajanı (wp-bridge)

Bu köprü, WhatsApp hesabınıza **bağlı cihaz** olarak eklenir; WhatsApp Masaüstü de aynı yöntemle
bağlanır. `kisiler.json` dosyasındaki kişilerden gelen bireysel mesajları OtonomSistem'deki
`whatsapp-ajan` akışına verir. Cevap ajan tarafından yazılır, sizin onayınızla (ya da ayara göre
onaysız) gönderilir.

```
Kişi yazar ──► köprü (8 sn bekler, art arda mesajları toplar)
            ──► whatsapp-ajan akışı: ajan taslak yazar ──► [onay] ──► sonuç
            ──► köprü cevabı WhatsApp'tan gönderir
```

## Kurulum
1. `kisiler.json` dosyasını doldurun:
   - `ben`: adınız, yazış üslubunuz ve ajanın bilmesini istediğiniz genel notlar.
   - `kisiler`: ajanın konuşacağı kişiler. `numara` ülke koduyla yazılır (`905321234567`).
     Listede olmayan sohbetlere ve gruplara **asla** cevap verilmez.
2. Docker yığını açık olmalı (`docker compose up -d`). Onaylar için arayüzü de açın: `ui\baslat.cmd`.
3. `wp-bridge\baslat.cmd` dosyasını çalıştırın. İlk seferde çıkan QR kodunu telefonda şu menüden
   okutun: **WhatsApp → Ayarlar → Bağlı cihazlar → Cihaz bağla**.

## Ayarlar (`kisiler.json` → `ayarlar`, kaydettiğiniz an geçerli olur)
| Ayar | Varsayılan | Anlamı |
|---|---|---|
| `her_cevabi_onayla` | `true` | Her cevap gönderilmeden önce arayüzde onay ister. `false` yapınca ajan yalnızca emin olmadığında sorar |
| `bekleme_sn` | 8 | Son mesajdan sonra bu kadar bekler; art arda gelen mesajlar tek seferde cevaplanır |
| `elle_yazinca_sus_dk` | 10 | O sohbete telefondan ya da masaüstünden siz yazdıysanız ajan bu süre boyunca susar |
| `gecmis_mesaj_sayisi` | 20 | Ajana verilen önceki mesaj sayısı |
| `cevap_sonu_eki` | `""` | Her cevabın sonuna eklenir; ör. `"(otomatik)"` ya da `"🤖"` |

## Onay verirken
Arayüzde (**Bekleyen onaylar**) gelen mesajı ve taslağı görürsünüz:
- **Onayla**: taslak gönderilir.
- **Reddet**: hiçbir şey gönderilmez.
- **Kendi metniniz**: Onayla'ya basın ve yoruma `GÖNDER: metniniz` yazın; bu metin aynen gönderilir.
- 30 dakika içinde karar verilmezse hiçbir şey gönderilmez.

## Bilmeniz gerekenler
- **Resmî değil:** Baileys, WhatsApp'ın resmî API'si değildir ve WhatsApp kurallarına aykırıdır.
  Numaranızın kısıtlanma ya da engellenme riski vardır. Az sayıda kişiyle ve düşük hacimle kullanın.
- **`auth/` klasörü** WhatsApp hesabınıza tam erişim sağlar. Kimseyle paylaşmayın. Bağlantıyı
  kesmek için telefonda Bağlı cihazlar listesinden "OtonomSistem" cihazını kaldırın ve bu klasörü
  silin.
- **Gizlilik:** mesajlar yalnızca bu bilgisayarda işlenir. LLM yerel olarak çalışır (Ollama);
  hiçbir mesaj bir bulut servisine gitmez. Sohbet geçmişi `data/gecmis/` klasöründe ve
  PostgreSQL'de durur.
- **Model kalitesi:** `llama3.1:8b` Türkçe sohbette zayıftır ve bazen uydurur (ör. "maçı izledim").
  `her_cevabi_onayla: true` modunu bu yüzden açık bırakmanız önerilir.
- Köprü kapalıyken gelen mesajlar cevaplanmaz; açıldığında eski mesajlara dönüp bakmaz.
