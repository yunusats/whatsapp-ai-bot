# WhatsApp AI Bot

Gelen WhatsApp mesajlarına Claude ile cevap verir, sorulan ürünleri web sitesinden kontrol eder, sipariş/randevu/talep alır ve sahibine bildirir.

## Çalıştırma

1. `baslat.bat` dosyasına çift tıkla (panel `http://localhost:3400` adresinde açılır).
2. **Ayarlar**: iş türünü seç, işletme bilgilerini yaz, web siteni ve Claude API anahtarını gir, kaydet.
3. **Test sohbeti**: botu müşteri gibi yazarak dene.
4. **Durum**: QR kodu telefondaki WhatsApp ile okut (Ayarlar → Bağlı cihazlar → Cihaz bağla).

Bot, bu pencere açık olduğu sürece çalışır.

## Özellikler

- **Fotoğraf anlama**: müşterinin gönderdiği ürün fotoğrafını/dekontu görür.
- **Ürün görseli gönderme**: sorulan ürünün fotoğrafını WhatsApp'tan yollar.
- **Sitede sipariş** (WooCommerce, yazma yetkili API anahtarıyla): alınan sipariş sitede de açılır.
- **Sipariş sorgulama**: müşteri "siparişim nerede" dediğinde durumunu ve panelde girilen kargo takip bilgisini söyler (yalnızca kendi numarasına ait kayıtlar).
- **Sohbetler sekmesi**: tüm yazışmalar, sohbet bazında botu kapatma, panelden müşteriye yazma.
- **Çalışma saatleri**: mesai dışında not düşer ya da sabit mesaj gönderir.
- **Excel'e aktarma** ve **günlük özet** (WhatsApp'tan sahibine).
- **Sesli mesaj**: Groq/OpenAI Whisper anahtarı girilirse yazıya çevrilip cevaplanır.
- **Claude, Gemini ya da NVIDIA**: Ayarlar → Yapay zekâ bölümünden seçilir. Gemini için Google AI Studio'dan, NVIDIA için build.nvidia.com'dan alınan anahtar yapıştırılır (ücretsiz kullanımın istek sınırı vardır). NVIDIA'da "Anahtarı dene" düğmesi çalışan modeli kendiliğinden seçer.
- **Sipariş durumu bildirimi**: durum değişince ya da kargo bilgisi girilince müşteriye WhatsApp mesajı gider.
- **Ödeme**: IBAN/ödeme bilgisini paylaşır; müşteri dekont gönderince sahibine haber verir, ödemeyi sahibi onaylar.
- **Müşteri kartı**: müşterinin önceki kayıtlarını ve sahibin notunu hatırlar.
- **Takip mesajı**: ürün sorup sipariş vermeyene bir kez hatırlatma (isteğe bağlı).
- **Öğrendikleri**: sahibin elle verdiği cevaplar onaylanınca bota öğretilir.
- **WhatsApp'tan yönetim**: "Kendine mesaj" sohbetine `bot bugünkü siparişler`, `bot 1005'i onayla` gibi komutlar yazılır.
- **Telefon / bilgisayar mağazası** iş türü: sitede bulunan ürünün linkini gönderir; renk, hafıza ve teknik özellik sorularında internette arar (Gemini: Google Arama, Claude: web araması; olmazsa Wikipedia). Fiyat ve stok yalnızca ayarlı siteden alınır.
- **Sesli asistan (Jarvis)**: kendi numarana sesli mesaj gönder; asistan dinler, isteneni yapar, sesli cevap verir (Gemini anahtarı ve ffmpeg gerekir).
- **Günlük sunum**: her gün işlerin durumunu (sipariş, ciro, bekleyen işler, öneriler) yazılı ve sesli anlatır; "bot sunum yap" ile istenince de hazırlar.
- **Rakip araştırması**: ayarlara yazılan rakip sitelerde ürün arar, fiyatı kendi sitenle karşılaştırır ("bot rakipte iPhone 16 kaç para").
- **İzinli kişiler**: istersen bot yalnızca izin verdiğin numaralara cevap verir.
- **Sipariş hatırlatma**: onaylanmayan siparişi belirlediğin süre sonra sahibine yeniden hatırlatır.
- **Özel yazışmalar ve uyku modu**: aynı numara özel işler için de kullanılıyorsa arkadaşça yazana arkadaşça, "Bot yazıyor" etiketiyle cevap verir. Sahibi "uyuyorum" yazınca yazan ve arayanlara uyuduğunu söyler; "uyandım" yazınca kimlerin yazdığını ve aradığını bildirir.
- **Güvenlik**: panel girişinde deneme sınırı, kalıcı oturum, güvenlik başlıkları; bot yalnızca herkese açık sitelere bağlanır (iç ağ adresleri engellenir); tek numaradan saatte en çok 40 cevap; zamanlanmış sunum yalnızca okur, müşteri metinleri işlem tetikleyemez.
- **Fiyat takibi**: müşteri bir ürünün fiyatını sorduğunda rakip sitelerdeki fiyatları tarayıp sahibine "bizde şu kadar, rakipte şu kadar" diye bildirir.
- **Sade panel**: Apple tarzı arayüz; ana sayfadan tek dokunuşla yönetim, ayarlar kendiliğinden kaydedilir, koyu mod desteği.
- **Sekreter gibi**: asistana ad ve üslup verilir; "yazıyor…" gösterip uzun cevabı birkaç mesaja böler; müşteri hakkında öğrendiklerini kartına not eder.
- **Ajanda**: müşteri "yarın arayın" derse hatırlatma kurar, zamanı gelince sahibine (ya da söz verilen müşteriye) yazar; "gelince haber verin" diyenleri bekleme listesine alır; isteğe bağlı sabah ajandası.
- **Sahip komutları**: `bot yarın 10'da Ahmet'i aramamı hatırlat`, `bot Ali'ye siparişin hazır yaz`, `bot iPhone 16 geldi, bekleyenlere haber ver`.
- **Stok gelince haber**: bekleme listesindeki ürün siteye düşünce bot müşteriye kendiliğinden yazar.
- **Takas / ikinci el**: müşteriden cihaz bilgisini ve fotoğrafını toplar; fiyatı müşteriye söylemez, teklifi sahibi verir (`bot 7001 takasına 13.000 TL teklif ver`).
- **Taksit ve döviz**: ayarlardaki oranlarla taksit tablosu çıkarır; dövizi günün TCMB kuruyla (ya da sahibin kuruyla) TL'ye çevirir.
- **Kaçan satış raporu**: sorup almayanlar, sitede bulunmayan ve stokta olmayan ürünler, rakipte ucuz olanlar; haftada bir sahibine gider.
- **Servis takibi**: tamire bırakılan cihaza fiş numarası verir; müşteri durumunu sorar, durum değişince haber gider (`bot 5001 hazır ücret 900 TL`).
- **Garanti kaydı**: seri/IMEI ile kayıt; müşteri garantisinin ne zaman bittiğini sorabilir.
- **Randevu**: çalışma saatlerindeki boş saatlerden randevu verir, ajandaya yazar, iki tarafa da hatırlatır.
- **Memnuniyet sorusu**: teslimden birkaç gün sonra sorar; memnunsa yorum linkini gönderir, değilse sahibine haber verir.
- **Kampanya duyurusu**: yalnızca kabul eden müşterilere, dakikada bir kişiye ve günlük sınırla gider; müşteri DUR yazınca listeden çıkar.
- **Otomatik yedek**: her gece veriler yedeklenir; panelden indirilebilir ve geri yüklenebilir.
- **Çalışan hesapları**: çalışan kendi şifresiyle girer; yalnızca sohbetleri, siparişleri ve servis kayıtlarını görür.
- **Muadil önerisi**: sorulan ürün stokta yoksa stokta olan benzerlerini fiyatıyla önerir.
- **Yanında satış**: telefon soran müşteriye kılıf, ekran koruyucu gibi ürünleri önerir (kurallar ayarlardan yazılır).
- **Stok ve fiyat listesi**: sitede olmayan ürünler panele yazılır ya da Excel'den yapıştırılır; bot bu listeden de cevap verir. Sahibi WhatsApp'tan "fiyat listesine ekle…" diyerek de günceller.
- **Yalnızca satış fiyatı**: stok programından ya da Excel'den başlık satırıyla yapıştırılan listede alış/maliyet/toptan sütunu hiç alınmaz ve kaydedilmez; bot müşteriye yalnızca satış fiyatını ve stokta var/yok bilgisini söyler.
- **"Hemen bakıyorum"**: müşteri ürün sorduğunda bot önce "Hemen bakıyorum, kontrol ediyorum." yazar, sonra stoğu ve fiyatı kontrol edip cevaplar (Ayarlar › İşletme'den kapatılır).
- **Arayana cevap**: WhatsApp botun aramayı açıp konuşmasına izin vermez; bot açılmayan aramada (ya da istenirse aramayı reddedip) arayana sesli ve yazılı mesajla döner, sahibine haber verir. Ayarlar › Sesli asistan › Arayanlar (varsayılan kapalı).
- **Bottan muaf numaralar**: listedeki numaraların mesajları bota hiç girmez, kaydedilmez, okundu işaretlenmez; bot onlara hiçbir mesaj göndermez. Sohbet ekranındaki "Bottan muaf tut" düğmesiyle ya da "bot 905… numarasını muaf tut" komutuyla eklenir.
- **Rehberden toplu seçim**: Ayarlar › Kimlere cevap verilsin? › "Rehberden seç" ile WhatsApp rehberindeki kişiler listelenir; arayıp işaretleyerek ya da "Hepsini seç" ile toplu halde muaf tutulur, işaret kaldırılınca muafiyet kalkar. Android uygulamasında "Telefon rehberinden al" telefonun rehberini doğrudan okur (rehber yalnızca ekranda gösterilir; sunucuya yalnızca işaretlenen kişiler kaydedilir). Telefonun dışa aktardığı .vcf dosyasından da kişi alınır. En çok 5000 kişi.
- **En çok sorulanlar**: hangi ürünü kaç müşterinin sorduğu, kaçının aldığı; haftalık raporda ve panelde.
- **Müşterinin dilinde cevap**: İngilizce, Rusça, Arapça… yazan müşteriye kendi dilinde cevap verir; hazır bildirimler de çevrilir.
- **Sadık müşteri indirimi**: alışverişi tamamlanmış müşteriye ayarlanan yüzde kadar indirim (varsayılan kapalı).
- **Telefon numarasıyla bağlama**: QR okutulamıyorsa (panel WhatsApp'ın olduğu telefonda açıksa) Durum sekmesinden kod alınır.
- **Bağlantı kopması (1.13.2)**: WhatsApp oturumu kapatırsa bot oturumu silmeden bir kez daha dener; yine kapanırsa saatini ve nedenini ana sayfada gösterir. Deneme: `node test/baglanti.test.mjs`
- **Üslup (1.13.1)**: arkadaşça yazana arkadaşça, resmî yazana resmî cevap. Hakaret edene sözünü iade eden net bir karşılık verir; kendisi küfretmez, sürerse sahibine aktarır (Ayarlar'dan kapatılabilir).
- **Ofis (1.13.0)**: Ana sayfa › Ofis. Hepsi WhatsApp'tan "bot …" yazarak da yaptırılır.
  - **Dekont kontrolü**: müşteri dekont gönderince tutar siparişle (ya da açık veresiyeyle) karşılaştırılır; onay/ret kararını sahibi verir ("bot dekont 3 onayla"). Bot ödemeyi kendi onaylamaz.
  - **Ödeme linki**: Ayarlar › Ofis işleri'ne yazılan sanal POS / ödeme sayfası adresi müşteriye iletilir (`{tutar}`, `{no}` yer tutucuları). Bot ödeme almaz.
  - **Veresiye**: "bot Ahmet 5.000 TL borçlu, ayın 15'i"; vade günü sahibine, izin verilirse müşteriye kibar hatırlatma (en çok üç kez).
  - **Kargo**: firma + takip no ("Aras 1234567890"); müşteriye takip linkiyle haber gider. Takip linki için firmayı `Ad | https://…{no}` biçiminde yaz.
  - **Fatura bilgisi**: bot siparişte bireysel/kurumsal bilgiyi sorar; Siparişler › "Fatura bilgileri" ile Excel'e aktarılır. Fatura kesmez.
  - **Teklif / proforma**: satış fiyatlarından PDF teklif; müşteri isterse taslak olur, sahibi onaylayınca gider.
  - **Tedarikçi siparişi**: azalan stok listesi ve sipariş taslağı; sahibi onaylamadan tedarikçiye yazılmaz. Tedarikçinin cevabı sahibine iletilir.
  - **Çalışana iş atama**: tamir kaydı çalışana WhatsApp'tan gider; çalışan "5001 hazır 900 TL" yazınca kayıt güncellenir, müşteriye haber verilir.
  - **Müşteri kartı** ve **kasa özeti** (haftalık rapora da eklenir).
- **Bağlantılar (1.13.0)**: Ayarlar › Bağlantılar.
  - **Stok programı**: CSV ya da JSON veren bir adresten (stok programı, Google Sheets) liste kendiliğinden yenilenir; alış fiyatı sütunu alınmaz, adetler yalnızca sahibine gösterilir.
  - **Takvim**: randevu, hatırlatma ve alacak vadeleri için abone olunabilir takvim adresi (iCal).
  - **Web sitesi sohbet kutusu**: siteye tek satır kod; ziyaretçiye aynı bot cevap verir ("otomatik asistan" olarak tanıtılır).
  - **Instagram mesajları**: Meta'nın mesajlaşma webhook'u; Meta'da uygulama ve izin gerekir.
  - **Sabit hat / santral**: santral "cevapsız arama" bildirimini gönderirse bot arayana WhatsApp'tan döner.
  - **Başka programa bildirim**: sipariş, ödeme, kargo, fatura bilgisi olayları e-fatura/muhasebe programına imzalı webhook ile bildirilir.
  - Takvim, sohbet kutusu, Instagram ve santral adresleri dışarıdan yalnızca sunucu kurulumunda açılır.

## Claude kimlik bilgisi

`ant auth login` (ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart) ya da paneldeki "Claude API anahtarı" alanı / `ANTHROPIC_API_KEY` ortam değişkeni.

## Dosyalar

- `src/whatsapp.js` — WhatsApp bağlantısı (QR), mesaj akışı, sahibine bildirim
- `src/ai.js` — Claude çağrısı ve araçlar (ürün arama, kayıt oluşturma, yetkiliye aktarma)
- `src/products.js` — WooCommerce / Shopify / genel site okuma
- `src/extras.js` — çalışma saatleri, sesli mesaj, günlük özet, Excel (CSV)
- `src/presets.js` — iş türü şablonları
- `android/` — panel için Android uygulaması (APK: Releases → "Android uygulaması")
- `src/index.js`, `public/index.html` — yönetim paneli
- `data/` — ayarlar, siparişler, sohbet geçmişi ve WhatsApp oturumu (bu klasörü paylaşma)

## Sunucuda 7/24 çalıştırma (Android'den yönetim)

Docker kurulu bir Linux sunucuda:

1. Depoyu indir: `git clone https://github.com/yunusats/whatsapp-ai-bot.git && cd whatsapp-ai-bot`
2. `.env.example` dosyasını `.env` olarak kopyala; `DOMAIN` ve `PANEL_PASSWORD` değerlerini doldur.
3. `docker compose up -d --build`
4. Telefona [Android uygulamasını](https://github.com/yunusats/whatsapp-ai-bot/releases/tag/android) kur ve ilk açılışta sunucu adresini yaz; ya da Chrome ile `https://ALAN-ADIN` adresini açıp **Ana ekrana ekle**.

Sunucu modunda panel şifreyle korunur ve HTTPS üzerinden açılır. Veriler `bot-data` biriminde saklanır.

## Zorunlu güncelleme

Bot açılışta ve saatte bir GitHub'daki `package.json` sürümüne bakar. Sürüm daha yeniyse bot durur, yeni dosyaları indirip kurar ve yeniden başlar. Yeni sürüm yayınlamak için `package.json` içindeki `version` değerini artırıp `main` dalına gönder. Bağımlılık (dependencies) değişen sürümler otomatik kurulamaz: masaüstünde yeni uygulamayı indir, sunucuda `git pull && docker compose up -d --build` çalıştır.
