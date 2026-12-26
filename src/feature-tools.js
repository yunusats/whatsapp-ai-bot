// Ek ozelliklerin yapay zeka araclari: musteri tarafi (taksit, doviz, takas, servis, garanti, randevu,
// kampanya izni, memnuniyet) ve sahibin komutlari (servis kaydi, garanti, takas teklifi, rapor, kampanya, yedek).
import { getSettings, getChat, getHistory, touchChat, getAgenda } from "./store.js";
import {
  parseInstallments,
  installmentTable,
  parseAmount,
  money,
  convertToTry,
  addTradeIn,
  getTradeIns,
  offerTradeIn,
  TRADE_STATUS,
  repairsFor,
  repairPublic,
  isRepairOpen,
  getRepairs,
  addRepair,
  changeRepair,
  repairMessage,
  REPAIR_STATUS,
  findWarranties,
  warrantyPublic,
  addWarranty,
  getWarranties,
  appointmentSlots,
  bookAppointment,
  fmtDateTime,
  pendingFeedback,
  answerFeedback,
  buildLostSales,
  promoAudience,
  promoSentToday,
  promoDailyMax,
  isCampaignRunning,
  getCampaign,
  startCampaign,
  cancelCampaign,
  createBackup,
} from "./features.js";

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const json = (value) => JSON.stringify(value);

/** Musteri sohbetine eklenen araclar. */
export function customerFeatureTools(ctx, betaTool) {
  const s = getSettings();
  const who = { chatId: ctx.chatId, name: ctx.customerName || getChat(ctx.chatId)?.name || "", phone: ctx.customerPhone || "" };
  const tools = [];
  const plans = parseInstallments(s.installments);

  if (plans.length) {
    tools.push(
      betaTool({
        name: "taksit_hesapla",
        description: "Bir tutarın taksit seçeneklerini (aylık ödeme ve toplam) işletmenin oranlarıyla hesaplar. Taksit sorulduğunda kendin hesaplama, bunu kullan.",
        inputSchema: obj({ tutar: str("TL tutarı, örn. '62999' ya da '62.999 TL'") }, ["tutar"]),
        run: async ({ tutar }) => json({ pesin: money(parseAmount(tutar)), secenekler: installmentTable(tutar, plans) }),
      }),
    );
  }

  tools.push(
    betaTool({
      name: "doviz_cevir",
      description: "Döviz cinsinden bir tutarın TL karşılığını güncel kurla hesaplar. Fiyat dolar/euro ise ya da müşteri TL karşılığını sorarsa kullan; kuru kendin tahmin etme.",
      inputSchema: obj({ tutar: str("Tutar, örn. '999'"), para_birimi: str("USD, EUR, GBP gibi üç harfli kod") }, ["tutar", "para_birimi"]),
      run: async ({ tutar, para_birimi }) => json(await convertToTry(tutar, para_birimi)),
    }),
  );

  if (s.tradeIn.enabled) {
    tools.push(
      betaTool({
        name: "takas_talebi",
        description:
          "Müşteri elindeki cihazı satmak ya da takas etmek isterse değerleme talebi açar ve yetkiliye iletir. Önce cihazın modelini, hafızasını ve durumunu (ekran, kasa, pil, kutu/fatura, arıza) öğren; mümkünse fotoğraf iste. Müşteriye fiyat söyleme: teklifi yetkili verir.",
        inputSchema: obj(
          {
            cihaz: str("Marka, model, hafıza, renk. Örn. 'iPhone 13 128 GB mavi'"),
            durum: str("Cihazın durumu: çizik, kırık, pil sağlığı, kutu/fatura, arıza"),
            istenen_urun: str("İsteğe bağlı: karşılığında almak istediği ürün"),
            on_fiyat: str("İsteğe bağlı, müşteriye söylenmez: takas koşullarında bu cihaz için yazan aralık ya da internette_ara ile bulduğun ikinci el piyasa aralığı"),
          },
          ["cihaz", "durum"],
        ),
        run: async ({ cihaz, durum, istenen_urun, on_fiyat }) => {
          if (ctx.isTest) return json({ basarili: true, bilgi: "Test sohbeti: talep kaydedilmedi." });
          const hasPhoto = getHistory(ctx.chatId).slice(-12).some((m) => m.role === "user" && m.image);
          const item = addTradeIn({ ...who, device: cihaz, condition: durum, wanted: istenen_urun, estimate: on_fiyat, hasPhoto });
          await ctx.onTradeIn?.(item);
          return json({ basarili: true, talep_no: item.no, bilgi: "Talep yetkiliye iletildi. Müşteriye fiyat söyleme; yetkilinin değerlendirip teklifini buradan ileteceğini söyle." });
        },
      }),
    );
  }

  if (s.service.enabled) {
    tools.push(
      betaTool({
        name: "servis_durumu",
        description: "Müşterinin servise (tamire) bıraktığı cihazın durumunu getirir. Yalnızca bu müşterinin numarasına kayıtlı cihazları gösterir.",
        inputSchema: obj({ fis_no: str("İsteğe bağlı: müşteri söylediyse servis fiş numarası") }),
        run: async ({ fis_no }) => {
          const no = Number(String(fis_no || "").replace(/\D/g, "")) || undefined;
          const list = repairsFor({ phone: who.phone, chatId: ctx.chatId, no });
          if (!list.length) {
            return json({
              sonuc: no
                ? "Bu fiş numarası bu müşterinin numarasına kayıtlı değil. Başkasının cihazı hakkında bilgi verme; cihazı başka numarayla bıraktıysa yetkiliye aktar."
                : "Bu numaraya kayıtlı servis kaydı yok. Cihazı başka bir numarayla bıraktıysa yetkiliye aktar.",
            });
          }
          const sorted = [...list].sort((a, b) => Number(isRepairOpen(b)) - Number(isRepairOpen(a)) || b.updatedAt - a.updatedAt);
          return json({ kayitlar: sorted.slice(0, 5).map(repairPublic) });
        },
      }),
      betaTool({
        name: "garanti_sorgula",
        description: "Bir cihazın garanti durumunu ve bitiş tarihini getirir: müşterinin numarasına kayıtlı cihazlar ya da verdiği seri/IMEI numarası.",
        inputSchema: obj({ seri_no: str("İsteğe bağlı: cihazın seri ya da IMEI numarası") }),
        run: async ({ seri_no }) => {
          const list = findWarranties({ phone: who.phone, serial: seri_no });
          if (!list.length) return json({ sonuc: "Garanti kaydı bulunamadı. Seri/IMEI numarasını isteyip yeniden dene; yine yoksa yetkiliye aktar." });
          return json({ kayitlar: list.slice(0, 5).map((w) => warrantyPublic(w)) });
        },
      }),
    );
  }

  if (s.appointments.enabled) {
    tools.push(
      betaTool({
        name: "randevu_saatleri",
        description: "Bir günün boş randevu saatlerini getirir. Randevu vermeden önce mutlaka buna bak.",
        inputSchema: obj({ tarih: str("Gün, YYYY-AA-GG biçiminde") }, ["tarih"]),
        run: async ({ tarih }) => {
          const { slots, ...rest } = appointmentSlots(tarih);
          return json(rest.kapali ? { ...rest, bilgi: "O gün kapalı." } : rest.saatler.length ? rest : { ...rest, bilgi: "O gün boş saat yok." });
        },
      }),
      betaTool({
        name: "randevu_al",
        description: "Müşteri için randevu oluşturur ve yetkiliye bildirir. Yalnızca randevu_saatleri'nin döndürdüğü bir saat verilebilir; müşteri saati onayladıktan sonra çağır.",
        inputSchema: obj({ tarih: str("YYYY-AA-GG"), saat: str("SS:DD"), konu: str("Ne için: cihaz ve sorun, kısa") }, ["tarih", "saat", "konu"]),
        run: async ({ tarih, saat, konu }) => {
          if (ctx.isTest) return json({ basarili: true, bilgi: "Test sohbeti: randevu kaydedilmedi." });
          const item = bookAppointment({ date: tarih, time: saat, topic: konu, ...who });
          await ctx.onAppointment?.(item);
          return json({ basarili: true, randevu: item.label });
        },
      }),
    );
  }

  tools.push(
    betaTool({
      name: "kampanya_izni",
      description: "Müşterinin kampanya/indirim duyurusu almak isteyip istemediğini kaydeder. Müşteri açıkça 'evet/isterim' ya da 'istemiyorum/dur' dediğinde çağır; kendiliğinden izin verme.",
      inputSchema: obj({ izin: { type: "boolean", description: "true: duyuru almak istiyor, false: istemiyor" } }, ["izin"]),
      run: async ({ izin }) => {
        if (!ctx.isTest && getChat(ctx.chatId)) touchChat(ctx.chatId, { promo: izin === true, promoAt: Date.now() });
        return json({ basarili: true });
      },
    }),
  );

  const asked = ctx.isTest ? null : pendingFeedback(ctx.chatId);
  if (asked) {
    tools.push(
      betaTool({
        name: "memnuniyet_kaydet",
        description: "Memnuniyet sorusuna müşterinin verdiği cevabı kaydeder. Memnun değilse yetkiliye haber gider.",
        inputSchema: obj({ memnun: { type: "boolean" }, yorum: str("Müşterinin söylediği, kısaca") }, ["memnun"]),
        run: async ({ memnun, yorum }) => {
          const item = answerFeedback(asked.id, { happy: memnun === true, comment: yorum });
          await ctx.onFeedback?.({ happy: memnun === true, comment: item?.comment || "", ref: asked.ref });
          const link = s.feedback.reviewLink.trim();
          return json(
            memnun === true
              ? { basarili: true, bilgi: link ? `Teşekkür et ve şu yorum linkini paylaş: ${link}` : "Teşekkür et." }
              : { basarili: true, bilgi: "Özür dile; yetkilinin kendisiyle ilgileneceğini söyle." },
          );
        },
      }),
    );
  }
  return tools;
}

/** Musteri sistem istemine eklenen bolum. */
export function featurePrompt(ctx) {
  const s = getSettings();
  const lines = [];
  if (parseInstallments(s.installments).length) lines.push("Taksit sorulursa taksit_hesapla aracını kullan; oran ya da aylık tutarı kendin uydurma.");
  lines.push("Fiyat döviz cinsindense ya da TL karşılığı sorulursa doviz_cevir aracını kullan.");
  if (s.tradeIn.enabled) {
    lines.push(
      `Müşteri elindeki cihazı satmak ya da takas etmek isterse modelini ve durumunu öğrenip takas_talebi aracını çağır. Fiyatı kendin söyleme; teklifi yetkili verir.${s.tradeIn.info.trim() ? ` Takas koşulları: ${s.tradeIn.info.trim().slice(0, 1500)}` : ""}`,
    );
  }
  if (s.service.enabled) lines.push("Müşteri tamire bıraktığı cihazı sorarsa servis_durumu, garantisini sorarsa garanti_sorgula aracını kullan. Araçta olmayan bir bilgi uydurma.");
  if (s.appointments.enabled) lines.push("Müşteri servis ya da görüşme için randevu isterse önce randevu_saatleri ile boş saatlere bak, müşterinin seçtiği saati randevu_al ile kaydet.");
  lines.push("Müşteri kampanya ve indirimlerden haberdar olmak isterse kampanya_izni(izin=true), istemediğini söylerse kampanya_izni(izin=false) çağır. Bir sipariş tamamlandıktan sonra bir kez, kısaca sorabilirsin; ısrar etme.");
  const asked = ctx.isTest ? null : pendingFeedback(ctx.chatId);
  if (asked) {
    lines.push(
      `Bu müşteriye kısa süre önce memnun kalıp kalmadığı soruldu${asked.ref ? ` (${asked.ref})` : ""}. Mesajı bu soruya cevapsa memnuniyet_kaydet aracını çağır ve aracın söylediğini yap.`,
    );
  }
  return `\n\n# Ek hizmetler\n${lines.join("\n")}`;
}

export const READ_ONLY_FEATURE_TOOLS = ["servis_listele", "garanti_ara", "takas_listele", "kacan_satis_raporu", "randevu_listele"];

/** Sahibin komutlarina eklenen araclar. */
export function adminFeatureTools(ctx, betaTool) {
  const send = (chatId, text) => ctx.onSendToCustomer?.(chatId, text);
  const brief = (r) => ({ fis_no: r.no, musteri: r.customerName || undefined, telefon: r.phone || undefined, ...repairPublic(r) });
  return [
    betaTool({
      name: "servis_kaydi_ac",
      description: "Tamire/servise bırakılan cihaz için kayıt açar, fiş numarası üretir ve müşteriye fiş numarasını WhatsApp'tan bildirir.",
      inputSchema: obj(
        { musteri: str("Müşterinin adı"), telefon: str("Müşterinin telefon numarası"), cihaz: str("Marka ve model"), ariza: str("Şikâyet/arıza"), ucret: str("İsteğe bağlı: tahmini ücret") },
        ["cihaz"],
      ),
      run: async ({ musteri, telefon, cihaz, ariza, ucret }) => {
        const r = addRepair({ customerName: musteri, phone: telefon, device: cihaz, problem: ariza, price: ucret });
        const notified = r.chatId ? Boolean(await send(r.chatId, repairMessage(r, "acildi"))) : false;
        return json({ basarili: true, fis_no: r.no, musteriye_bildirildi: notified });
      },
    }),
    betaTool({
      name: "servis_guncelle",
      description: `Servis kaydının durumunu, ücretini ya da notunu günceller; durum değişince müşteriye haber verir. Durumlar: ${Object.entries(REPAIR_STATUS)
        .map(([k, v]) => `${k} (${v})`)
        .join(", ")}.`,
      inputSchema: obj({ fis_no: { type: "number" }, durum: { type: "string", enum: Object.keys(REPAIR_STATUS) }, ucret: str("Ücret"), not: str("Müşteriye de iletilecek not") }, ["fis_no"]),
      run: async ({ fis_no, durum, ucret, not }) => {
        const patch = {};
        if (durum) patch.status = durum;
        if (ucret !== undefined) patch.price = ucret;
        if (not !== undefined) patch.note = not;
        const r = await changeRepair(fis_no, patch, send);
        if (!r) throw new Error("Bu fiş numarasıyla servis kaydı yok");
        return json({ basarili: true, kayit: brief(r), musteriye_bildirildi: r.notified });
      },
    }),
    betaTool({
      name: "servis_listele",
      description: "Servis kayıtlarını listeler. Varsayılan: açık olanlar (teslim edilmemiş).",
      inputSchema: obj({ hepsi: { type: "boolean", description: "true: kapananlar dahil son kayıtlar" }, arama: str("İsteğe bağlı: ad, telefon, cihaz ya da fiş no") }),
      run: async ({ hepsi, arama }) => {
        const needle = String(arama || "").toLocaleLowerCase("tr").trim();
        const list = getRepairs()
          .filter((r) => hepsi || isRepairOpen(r))
          .filter((r) => !needle || `${r.no} ${r.customerName} ${r.phone} ${r.device}`.toLocaleLowerCase("tr").includes(needle));
        return json({ toplam: list.length, kayitlar: list.slice(0, 25).map(brief) });
      },
    }),
    betaTool({
      name: "garanti_kaydet",
      description: "Satılan cihaz için garanti kaydı oluşturur (seri/IMEI numarası ve süre).",
      inputSchema: obj(
        { musteri: str("Müşterinin adı"), telefon: str("Telefon numarası"), cihaz: str("Marka ve model"), seri_no: str("Seri ya da IMEI numarası"), ay: { type: "number", description: "Garanti süresi (ay); verilmezse 24" } },
        ["cihaz"],
      ),
      run: async ({ musteri, telefon, cihaz, seri_no, ay }) => {
        const w = addWarranty({ customerName: musteri, phone: telefon, device: cihaz, serial: seri_no, months: ay });
        return json({ basarili: true, kayit: warrantyPublic(w) });
      },
    }),
    betaTool({
      name: "garanti_ara",
      description: "Garanti kayıtlarında ad, telefon, cihaz ya da seri numarasıyla arar.",
      inputSchema: obj({ arama: str("Ad, telefon, cihaz ya da seri no") }, ["arama"]),
      run: async ({ arama }) => {
        const needle = String(arama || "").toLocaleLowerCase("tr").trim();
        const list = getWarranties().filter((w) => `${w.customerName} ${w.phone} ${w.device} ${w.serial}`.toLocaleLowerCase("tr").includes(needle));
        return json({ toplam: list.length, kayitlar: list.slice(0, 20).map((w) => ({ musteri: w.customerName || undefined, telefon: w.phone || undefined, ...warrantyPublic(w) })) });
      },
    }),
    betaTool({
      name: "takas_listele",
      description: "Takas / ikinci el değerleme taleplerini listeler. Varsayılan: fiyat bekleyenler.",
      inputSchema: obj({ hepsi: { type: "boolean" } }),
      run: async ({ hepsi }) => {
        const list = getTradeIns().filter((t) => hepsi || t.status === "bekliyor");
        return json({
          toplam: list.length,
          talepler: list.slice(0, 20).map((t) => ({ no: t.no, musteri: t.name || undefined, telefon: t.phone || undefined, cihaz: t.device, durumu: t.condition, istedigi: t.wanted || undefined, on_fiyat: t.estimate || undefined, asama: TRADE_STATUS[t.status], teklif: t.offer || undefined })),
        });
      },
    }),
    betaTool({
      name: "takas_teklif",
      description: "Bir takas talebine sahibinin belirlediği teklifi kaydeder ve müşteriye WhatsApp'tan iletir. Tutarı yalnızca sahibi söylediyse kullan.",
      inputSchema: obj({ no: { type: "number", description: "Takas talep numarası" }, teklif: str("Teklif tutarı, örn. '15.000 TL'"), not: str("İsteğe bağlı: müşteriye iletilecek not") }, ["no", "teklif"]),
      run: async ({ no, teklif, not }) => {
        const t = await offerTradeIn(no, { offer: teklif, note: not }, send);
        if (!t) throw new Error("Bu numarayla takas talebi yok");
        return json({ basarili: true, musteriye_iletildi: t.notified });
      },
    }),
    betaTool({
      name: "kacan_satis_raporu",
      description: "Son günlerde ürün sorup almayanları, sorulup sitede bulunamayan ya da stokta olmayan ürünleri ve rakipte daha ucuz olanları getirir.",
      inputSchema: obj({ gun: { type: "number", description: "Kaç günlük (varsayılan 7)" } }),
      run: async ({ gun }) => json(buildLostSales(gun || 7)),
    }),
    betaTool({
      name: "randevu_listele",
      description: "Yaklaşan randevuları listeler.",
      inputSchema: obj({}),
      run: async () => {
        const list = getAgenda().filter((a) => a.kind === "randevu" && !a.done).sort((a, b) => a.when - b.when);
        return json({ toplam: list.length, randevular: list.slice(0, 25).map((a) => ({ zaman: fmtDateTime(a.when), konu: a.text, musteri: a.name || undefined, telefon: a.phone || undefined })) });
      },
    }),
    betaTool({
      name: "kampanya_gonder",
      description:
        "Kampanya duyurusunu yalnızca izin veren müşterilere, günlük sınır içinde ve yavaşça gönderir. 'mesaj' boşsa durumu gösterir. Önce onay=false ile çağırıp kaç kişiye gideceğini sahibine söyle; sahibi açıkça onaylayınca onay=true ile çağır. durdur=true devam eden gönderimi durdurur.",
      inputSchema: obj({ mesaj: str("Duyuru metni"), onay: { type: "boolean" }, durdur: { type: "boolean" } }),
      run: async ({ mesaj, onay, durdur }) => {
        if (durdur) return json({ durduruldu: cancelCampaign() });
        const status = { izin_veren_musteri: promoAudience().length, bugun_gonderilen: promoSentToday(), gunluk_sinir: promoDailyMax(), devam_eden: isCampaignRunning() ? { kalan: getCampaign().queue.length, gonderilen: getCampaign().sent } : undefined };
        const text = String(mesaj || "").trim();
        if (!text) return json(status);
        if (onay !== true) return json({ ...status, bilgi: "Henüz gönderilmedi. Mesajı ve kaç kişiye gideceğini sahibine söyle, onayını al." });
        const c = startCampaign(text);
        return json({ basarili: true, kuyrukta: c.total, bilgi: `Dakikada bir kişiye, 10:00-20:00 arasında ve günde en çok ${promoDailyMax()} kişiye gönderilir.` });
      },
    }),
    betaTool({
      name: "yedek_al",
      description: "Bütün verilerin (ayarlar, siparişler, sohbetler, servis kayıtları) yedeğini hemen alır.",
      inputSchema: obj({}),
      run: async () => json({ basarili: true, ...createBackup("elle") }),
    }),
  ];
}

export const ADMIN_FEATURE_PROMPT =
  "Servis/tamir için servis_kaydi_ac, servis_guncelle, servis_listele; garanti için garanti_kaydet, garanti_ara; takas için takas_listele ve takas_teklif; kaçan satışlar için kacan_satis_raporu; randevular için randevu_listele; duyuru için kampanya_gonder; yedek için yedek_al araçlarını kullan. Kampanyayı sahibi açıkça onaylamadan başlatma; takas teklifinde tutarı yalnızca sahibi belirler.";
