# WhatsApp AI Bot

Gelen WhatsApp mesajlarına Claude ile cevap verir, sorulan ürünleri web sitesinden kontrol eder, sipariş/randevu/talep alır ve sahibine bildirir.

## Çalıştırma

1. `baslat.bat` dosyasına çift tıkla (panel `http://localhost:3400` adresinde açılır).
2. **Ayarlar**: iş türünü seç, işletme bilgilerini yaz, web siteni ve Claude API anahtarını gir, kaydet.
3. **Test sohbeti**: botu müşteri gibi yazarak dene.
4. **Durum**: QR kodu telefondaki WhatsApp ile okut (Ayarlar → Bağlı cihazlar → Cihaz bağla).

Bot, bu pencere açık olduğu sürece çalışır.

## Claude kimlik bilgisi

`ant auth login` (ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart) ya da paneldeki "Claude API anahtarı" alanı / `ANTHROPIC_API_KEY` ortam değişkeni.

## Dosyalar

- `src/whatsapp.js` — WhatsApp bağlantısı (QR), mesaj akışı, sahibine bildirim
- `src/ai.js` — Claude çağrısı ve araçlar (ürün arama, kayıt oluşturma, yetkiliye aktarma)
- `src/products.js` — WooCommerce / Shopify / genel site okuma
- `src/presets.js` — iş türü şablonları
- `src/index.js`, `public/index.html` — yönetim paneli
- `data/` — ayarlar, siparişler, sohbet geçmişi ve WhatsApp oturumu (bu klasörü paylaşma)
