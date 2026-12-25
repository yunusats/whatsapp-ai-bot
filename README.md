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

## Sunucuda 7/24 çalıştırma (Android'den yönetim)

Docker kurulu bir Linux sunucuda:

1. Depoyu indir: `git clone https://github.com/yunusats/whatsapp-ai-bot.git && cd whatsapp-ai-bot`
2. `.env.example` dosyasını `.env` olarak kopyala; `DOMAIN` ve `PANEL_PASSWORD` değerlerini doldur.
3. `docker compose up -d --build`
4. Telefonda Chrome ile `https://ALAN-ADIN` adresini aç, şifreyle gir; menüden **Ana ekrana ekle** ile uygulama gibi kullan.

Sunucu modunda panel şifreyle korunur ve HTTPS üzerinden açılır. Veriler `bot-data` biriminde saklanır.

## Zorunlu güncelleme

Bot açılışta ve saatte bir GitHub'daki `package.json` sürümüne bakar. Sürüm daha yeniyse bot durur, yeni dosyaları indirip kurar ve yeniden başlar. Yeni sürüm yayınlamak için `package.json` içindeki `version` değerini artırıp `main` dalına gönder. Bağımlılık (dependencies) değişen sürümler otomatik kurulamaz: masaüstünde yeni uygulamayı indir, sunucuda `git pull && docker compose up -d --build` çalıştır.
