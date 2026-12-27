// Ofis islerinin yapay zeka araclari: musteri tarafi (odeme linki, borc sorgusu, fatura bilgisi, teklif)
// ve sahibin komutlari (veresiye, dekont, musteri karti, teklif, tedarikci, is atama, kasa, stok esitleme).
import { getSettings, getOrders, getChat } from "./store.js";
import { money, getRepairs, isRepairOpen, REPAIR_STATUS } from "./features.js";
import {
  amountOf,
  addDebt,
  findDebts,
  payDebt,
  updateDebt,
  deleteDebt,
  debtPublic,
  debtLeft,
  openDebts,
  getReceipts,
  RECEIPT_STATUS,
  paymentLink,
  addQuote,
  getQuotes,
  updateQuote,
  QUOTE_STATUS,
  addSupply,
  getSupplies,
  updateSupply,
  SUPPLY_STATUS,
  supplyOwnerText,
  lowStock,
  parseSuppliers,
  parseTeam,
  teamJobs,
  customerCard,
  listCustomers,
  saveCustomerNote,
  customerBrief,
  buildWeeklyCash,
  formatWeeklyCash,
  parseCarriers,
} from "./office.js";

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const json = (value) => JSON.stringify(value);
const last10 = (v) => String(v ?? "").replace(/\D/g, "").slice(-10);
const fail = (err) => json({ basarili: false, hata: err.message });

const ordersOf = (ctx) =>
  getOrders().filter((o) => (ctx.isTest ? o.test : !o.test && (o.chatId === ctx.chatId || (ctx.customerPhone && last10(o.whatsapp) === last10(ctx.customerPhone)))));

/** Musteri sohbetine eklenen ofis araclari. */
export function customerOfficeTools(ctx, betaTool) {
  const s = getSettings();
  const who = { chatId: ctx.chatId, name: ctx.customerName || getChat(ctx.chatId)?.name || "", phone: ctx.customerPhone || "" };
  const tools = [];

  if (paymentLink()) {
    tools.push(
      betaTool({
        name: "odeme_linki",
        description: "Müşteri kartla ya da online ödemek isterse işletmenin ödeme sayfasının linkini verir. Ödemeyi almaz, onaylamaz; yalnızca linki döndürür.",
        inputSchema: obj({ siparis_no: str("İlgili sipariş numarası (biliniyorsa)"), tutar: str("Ödenecek tutar (biliniyorsa)") }),
        run: async ({ siparis_no, tutar }) => {
          const wanted = String(siparis_no || "").replace(/\D/g, "");
          const order = ordersOf(ctx).find((o) => (wanted ? String(o.no) === wanted : o.status !== "iptal" && !o.paid));
          return json({ link: paymentLink({ amount: tutar || order?.total, orderNo: order?.no }), bilgi: "Linki müşteriye aynen ilet. Ödeme yapınca dekont/ekran görüntüsü göndermesini iste; ödemeyi işletme kontrol edip onaylar." });
        },
      }),
    );
  }

  if (!ctx.isTest && openDebts().some((d) => d.chatId === who.chatId || (last10(who.phone).length === 10 && last10(d.phone) === last10(who.phone)))) {
    tools.push(
      betaTool({
        name: "borc_sorgula",
        description: "Bu müşterinin işletmedeki açık hesabını (kalan borç ve vade) getirir. Yalnızca müşteri kendi borcunu sorarsa kullan.",
        inputSchema: obj({}),
        run: async () =>
          json({
            borclar: openDebts()
              .filter((d) => d.chatId === who.chatId || (last10(who.phone).length === 10 && last10(d.phone) === last10(who.phone)))
              .map((d) => ({ kalan: money(debtLeft(d)), vade: debtPublic(d).vade, not: d.note || undefined })),
          }),
      }),
    );
  }

  if (s.office.invoice) {
    tools.push(
      betaTool({
        name: "fatura_bilgisi_kaydet",
        description:
          "Müşterinin fatura bilgisini siparişine kaydeder. Bireysel: ad soyad (TC kimlik numarası isteğe bağlı; müşteri vermek istemezse boş bırak). Kurumsal: firma ünvanı, vergi numarası ve vergi dairesi. Fatura kesmez; bilgiyi işletmeye iletir.",
        inputSchema: obj(
          {
            siparis_no: str("Sipariş numarası (boşsa müşterinin son siparişi)"),
            tur: { type: "string", enum: ["bireysel", "kurumsal"] },
            ad_unvan: str("Ad soyad ya da firma ünvanı"),
            vergi_no: str("Vergi numarası (10 hane) ya da TC kimlik numarası (11 hane)"),
            vergi_dairesi: str("Vergi dairesi (kurumsal)"),
            adres: str("Fatura adresi (teslimat adresinden farklıysa)"),
            eposta: str("E-fatura/e-arşiv için e-posta (isteğe bağlı)"),
          },
          ["tur", "ad_unvan"],
        ),
        run: async (input) => {
          try {
            const wanted = String(input.siparis_no || "").replace(/\D/g, "");
            const order = ordersOf(ctx).find((o) => (wanted ? String(o.no) === wanted : o.status !== "iptal"));
            if (!order) return json({ basarili: false, hata: "Bu müşteriye ait sipariş bulunamadı; önce siparişi oluştur." });
            if (!ctx.office) return json({ basarili: false, hata: "Şu an kaydedilemiyor" });
            ctx.office.setInvoice(order.no, { type: input.tur, name: input.ad_unvan, taxNo: input.vergi_no, taxOffice: input.vergi_dairesi, address: input.adres, email: input.eposta });
            return json({ basarili: true, siparis_no: order.no, bilgi: "Fatura bilgisi kaydedildi; faturayı işletme düzenleyecek." });
          } catch (err) {
            return fail(err);
          }
        },
      }),
    );
  }

  if (s.office.quotes) {
    let made = 0;
    tools.push(
      betaTool({
        name: "teklif_hazirla",
        description:
          "Müşteri yazılı fiyat teklifi / proforma isterse teklifi hazırlar. Birim fiyat olarak yalnızca urun_ara ya da fiyat listesinden bulduğun satış fiyatını yaz; fiyat uydurma, indirim ekleme. Fiyatını bulamadığın ürün için teklif hazırlama, yetkiliye aktar.",
        inputSchema: obj(
          {
            musteri_adi: str("Teklifin düzenleneceği kişi ya da firma"),
            kalemler: {
              type: "array",
              items: obj({ ad: str("Ürün adı"), adet: { type: "integer" }, birim_fiyat: str("Satış fiyatı, örn. '62.999 TL'") }, ["ad", "adet", "birim_fiyat"]),
            },
            not: str("Teklife yazılacak kısa not (isteğe bağlı)"),
          },
          ["kalemler"],
        ),
        run: async ({ musteri_adi, kalemler, not }) => {
          try {
            if (made >= 2) return json({ basarili: false, hata: "Bu konuşmada zaten teklif hazırlandı" });
            const quote = addQuote({
              customerName: musteri_adi || who.name,
              phone: who.phone,
              chatId: who.chatId,
              items: (kalemler || []).map((k) => ({ name: k.ad, qty: k.adet, unitPrice: k.birim_fiyat })),
              note: not,
              by: "musteri",
              test: ctx.isTest,
            });
            made++;
            const result = ctx.isTest ? { sent: false } : (await ctx.office?.quoteRequested(quote, { who: [who.name, who.phone && `+${who.phone}`].filter(Boolean).join(" ") })) || { sent: false };
            return json({
              basarili: true,
              teklif_no: quote.no,
              toplam: money(quote.total),
              bilgi: result.sent ? "Teklif müşteriye PDF olarak gönderildi." : "Teklif hazırlandı; işletme onaylayınca PDF olarak gönderilecek. Müşteriye kısa süre içinde ileteceğimizi söyle.",
            });
          } catch (err) {
            return fail(err);
          }
        },
      }),
    );
  }
  return tools;
}

/** Sistem istemine eklenen ofis notlari. */
export function officePrompt(ctx) {
  const s = getSettings();
  const parts = [];
  const brief = ctx.isTest ? "" : customerBrief({ phone: ctx.customerPhone, chatId: ctx.chatId });
  if (brief) parts.push(`# Müşteri kartı\n${brief}\nBu bilgileri müşteriyi tanımak için kullan (örneğin servisteki cihazını bildiğini belli et); gereksiz yere sayıp dökme.`);
  const notes = [];
  if (paymentLink()) notes.push("Müşteri kartla ya da online ödemek isterse odeme_linki aracıyla ödeme linkini ver. Ödemeyi sen almazsın ve onaylamazsın.");
  if (s.office.receipts) notes.push("Müşteri dekont ya da ödeme ekran görüntüsü gönderirse görseldeki tutarı, gönderen adını, bankayı ve tarihi okuyup odeme_bildir aracına yaz. Okuyamadığın alanı boş bırak, tahmin etme. Ödemenin işletme tarafından bankadan kontrol edilip onaylanacağını söyle.");
  if (s.office.invoice) notes.push("Sipariş kesinleşince fatura bilgisini sor (bireysel mi kurumsal mı; kurumsalsa ünvan, vergi numarası, vergi dairesi) ve fatura_bilgisi_kaydet ile kaydet. Müşteri TC kimlik numarası vermek istemezse ısrar etme.");
  if (s.office.quotes) notes.push("Müşteri yazılı teklif / proforma isterse teklif_hazirla aracını kullan; fiyatları yalnızca bulduğun satış fiyatlarından al.");
  if (notes.length) parts.push(`# Ödeme, fatura ve teklif\n${notes.map((n) => `- ${n}`).join("\n")}`);
  return parts.length ? `\n\n${parts.join("\n\n")}` : "";
}

export const READ_ONLY_OFFICE_TOOLS = ["veresiye_listele", "dekont_listele", "musteri_karti", "teklif_listele", "tedarik_listele", "azalan_stok", "is_listele", "kasa_ozeti"];

/** Isletme sahibinin komutlarina eklenen araclar. */
export function adminOfficeTools(ctx, betaTool) {
  const office = ctx.office;
  const need = () => {
    if (!office) throw new Error("Bu işlem şu an yapılamıyor");
    return office;
  };
  const oneDebt = (kim) => {
    const list = findDebts(kim);
    if (!list.length) throw new Error("Açık borç kaydı bulunamadı");
    if (list.length > 1) throw new Error(`Birden fazla kayıt var, numarasıyla söyle: ${list.slice(0, 8).map((d) => `#${d.no} ${d.name} (${money(debtLeft(d))})`).join(", ")}`);
    return list[0];
  };
  return [
    betaTool({
      name: "veresiye_ekle",
      description: "Veresiye / alacak kaydı açar. Vade gününde sahibine hatırlatılır. Vade: 'YYYY-AA-GG', 'ayın 15'i', '10 gün' gibi; verilmezse vadesiz.",
      inputSchema: obj(
        { ad: str("Borçlunun adı"), tutar: str("Tutar, örn. '5.000 TL'"), telefon: str("Telefonu (biliniyorsa)"), vade: str("Vade"), not: str("Not, örn. ne için"), musteriye_hatirlat: { type: "boolean", description: "Vade gelince müşteriye de kibar bir hatırlatma gitsin mi (varsayılan hayır)" } },
        ["ad", "tutar"],
      ),
      run: async ({ ad, tutar, telefon, vade, not, musteriye_hatirlat }) => {
        try {
          const debt = addDebt({ name: ad, amount: tutar, phone: telefon, due: vade, note: not, remindCustomer: musteriye_hatirlat === true });
          return json({ basarili: true, kayit: debtPublic(debt) });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "veresiye_odeme",
      description: "Bir borçlunun ödemesini kaydeder. Tutar verilmezse kalan borcun tamamı ödenmiş sayılır.",
      inputSchema: obj({ kim: str("Borç numarası (#8001), ad ya da telefon"), tutar: str("Ödenen tutar (boşsa tamamı)") }, ["kim"]),
      run: async ({ kim, tutar }) => {
        try {
          const debt = payDebt(oneDebt(kim).no, tutar);
          return json({ basarili: true, kayit: debtPublic(debt) });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "veresiye_listele",
      description: "Açık alacakları (ya da bir kişinin borcunu) listeler.",
      inputSchema: obj({ kim: str("Ad, telefon ya da numara (boşsa hepsi)"), kapananlar: { type: "boolean" } }),
      run: async ({ kim, kapananlar }) => {
        const list = findDebts(kim, { open: !kapananlar });
        return json({ toplam_alacak: money(list.filter((d) => !d.closedAt).reduce((sum, d) => sum + debtLeft(d), 0)), kayit_sayisi: list.length, kayitlar: list.slice(0, 40).map((d) => debtPublic(d)) });
      },
    }),
    betaTool({
      name: "veresiye_guncelle",
      description: "Borç kaydının vadesini, notunu ya da müşteriye hatırlatma ayarını değiştirir; müşteriye şimdi hatırlatma gönderir ya da kaydı siler.",
      inputSchema: obj(
        { kim: str("Borç numarası, ad ya da telefon"), vade: str("Yeni vade"), not: str("Yeni not"), musteriye_hatirlat: { type: "boolean" }, simdi_hatirlat: { type: "boolean", description: "Müşteriye şimdi kibar bir hatırlatma mesajı gönder" }, sil: { type: "boolean" } },
        ["kim"],
      ),
      run: async ({ kim, vade, not, musteriye_hatirlat, simdi_hatirlat, sil }) => {
        try {
          const debt = oneDebt(kim);
          if (sil) return json({ basarili: deleteDebt(debt.no), silindi: debt.no });
          const patch = {};
          if (vade !== undefined) patch.due = vade;
          if (not !== undefined) patch.note = not;
          if (typeof musteriye_hatirlat === "boolean") patch.remindCustomer = musteriye_hatirlat;
          const saved = updateDebt(debt.no, patch);
          if (simdi_hatirlat) await need().remindDebt(debt.no);
          return json({ basarili: true, hatirlatma_gonderildi: simdi_hatirlat ? true : undefined, kayit: debtPublic(saved) });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "dekont_listele",
      description: "Müşterilerin gönderdiği dekontları listeler (varsayılan: kontrol bekleyenler).",
      inputSchema: obj({ hepsi: { type: "boolean" } }),
      run: async ({ hepsi }) =>
        json({
          dekontlar: getReceipts()
            .filter((r) => !r.test && (hepsi || r.status === "bekliyor"))
            .slice(0, 30)
            .map((r) => ({ no: r.no, durum: RECEIPT_STATUS[r.status], tutar: r.amount !== null ? money(r.amount) : "okunamadı", beklenen: r.expected !== null ? money(r.expected) : undefined, uyum: r.match, siparis_no: r.orderNo || undefined, veresiye_no: r.debtNo || undefined, musteri: [r.name, r.phone].filter(Boolean).join(" "), gonderen: r.sender || undefined, banka: r.bank || undefined })),
        }),
    }),
    betaTool({
      name: "dekont_karar",
      description: "Bir dekontu onaylar ya da reddeder. Onayda sipariş ödendi olur (ya da veresiye düşülür) ve müşteriye haber gider. Yalnızca sahibi açıkça onayla/reddet dediğinde kullan.",
      inputSchema: obj({ no: { type: "integer" }, onay: { type: "boolean", description: "true: onayla, false: reddet" } }, ["no", "onay"]),
      run: async ({ no, onay }) => {
        try {
          const r = await need().decide(no, onay === true);
          return json({ basarili: true, durum: RECEIPT_STATUS[r.receipt.status], siparis_no: r.order?.no, veresiye_no: r.debt?.no, musteriye_haber_verildi: r.notified });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "musteri_karti",
      description: "Bir müşterinin kartını getirir: siparişleri, servisteki cihazları, garantileri, borcu, dekontları, teklifleri ve notu. Ad ya da telefonla aranır.",
      inputSchema: obj({ kim: str("Müşterinin adı ya da telefonu") }, ["kim"]),
      run: async ({ kim }) => {
        const found = listCustomers(kim, 6);
        if (!found.length) return json({ bulunamadi: true });
        if (found.length > 1 && last10(kim).length < 10) return json({ birden_fazla: found.map((c) => ({ ad: c.name, telefon: c.phone })) });
        return json({ kart: customerCard({ phone: found[0].phone, chatId: found[0].chatId }) });
      },
    }),
    betaTool({
      name: "musteri_notu",
      description: "Müşteri kartına not, ad ya da kullandığı cihazı yazar. Bot o müşteriyle konuşurken bu notu görür.",
      inputSchema: obj({ telefon: str("Müşterinin telefonu"), ad: str("Adı"), cihaz: str("Kullandığı cihaz"), not: str("Not") }, ["telefon"]),
      run: async ({ telefon, ad, cihaz, not }) => {
        try {
          const patch = {};
          if (ad !== undefined) patch.name = ad;
          if (cihaz !== undefined) patch.device = cihaz;
          if (not !== undefined) patch.note = not;
          return json({ basarili: true, kart: saveCustomerNote(telefon, patch) });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "teklif_olustur",
      description: "Fiyat teklifi / proforma hazırlar. gonder true ise müşteriye WhatsApp'tan yazı ve PDF olarak gönderir.",
      inputSchema: obj(
        {
          musteri_adi: str("Kişi ya da firma"),
          telefon: str("Müşterinin telefonu (gönderilecekse gerekli)"),
          kalemler: { type: "array", items: obj({ ad: str("Ürün"), adet: { type: "integer" }, birim_fiyat: str("Birim satış fiyatı") }, ["ad", "adet", "birim_fiyat"]) },
          not: str("Not"),
          gecerlilik_gun: { type: "integer" },
          gonder: { type: "boolean" },
        },
        ["kalemler"],
      ),
      run: async ({ musteri_adi, telefon, kalemler, not, gecerlilik_gun, gonder }) => {
        try {
          const quote = addQuote({ customerName: musteri_adi, phone: telefon, items: (kalemler || []).map((k) => ({ name: k.ad, qty: k.adet, unitPrice: k.birim_fiyat })), note: not, validDays: gecerlilik_gun });
          let sent = false;
          let hata;
          if (gonder) {
            try {
              await need().sendQuote(quote.no);
              sent = true;
            } catch (err) {
              hata = err.message;
            }
          }
          return json({ basarili: true, teklif_no: quote.no, toplam: money(quote.total), gonderildi: sent, gonderim_hatasi: hata, bilgi: sent ? undefined : "PDF panelde Ofis > Teklifler bölümünden indirilebilir." });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "teklif_listele",
      description: "Hazırlanan teklifleri listeler.",
      inputSchema: obj({}),
      run: async () =>
        json({ teklifler: getQuotes().filter((q) => !q.test).slice(0, 25).map((q) => ({ no: q.no, durum: QUOTE_STATUS[q.status], musteri: q.customerName || q.phone, toplam: money(q.total), kalemler: q.items.map((i) => `${i.qty} x ${i.name}`).join(", "), isteyen: q.by === "musteri" ? "müşteri" : "sahip" })) }),
    }),
    betaTool({
      name: "teklif_karar",
      description: "Bekleyen bir teklifi müşteriye gönderir ya da iptal eder.",
      inputSchema: obj({ no: { type: "integer" }, gonder: { type: "boolean", description: "true: gönder, false: iptal et" } }, ["no", "gonder"]),
      run: async ({ no, gonder }) => {
        try {
          if (gonder) {
            const r = await need().sendQuote(no);
            return json({ basarili: true, gonderildi: true, pdf: r.pdf });
          }
          const quote = updateQuote(no, { status: "iptal" });
          return quote ? json({ basarili: true, iptal: quote.no }) : json({ basarili: false, hata: "Teklif bulunamadı" });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "azalan_stok",
      description: "Stoğu biten ya da azalan ürünleri (adetleriyle) listeler. Adetler yalnızca sahibine söylenir.",
      inputSchema: obj({}),
      run: async () => json({ esik: Number(getSettings().supply.threshold) || 0, urunler: lowStock().slice(0, 60), tedarikciler: parseSuppliers().map((s) => s.name) }),
    }),
    betaTool({
      name: "tedarik_siparisi",
      description: "Tedarikçiye verilecek siparişin taslağını hazırlar. Tedarikçiye yazmaz; sahibi onaylayınca tedarik_karar ile gönderilir.",
      inputSchema: obj(
        { tedarikci: str("Tedarikçinin adı (tek tedarikçi varsa boş bırakılabilir)"), kalemler: { type: "array", items: obj({ ad: str("Ürün"), adet: { type: "integer" } }, ["ad", "adet"]) }, not: str("Not") },
        ["kalemler"],
      ),
      run: async ({ tedarikci, kalemler, not }) => {
        try {
          const item = addSupply({ supplier: tedarikci, items: (kalemler || []).map((k) => ({ name: k.ad, qty: k.adet })), note: not });
          return json({ basarili: true, taslak_no: item.no, ozet: supplyOwnerText(item) });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "tedarik_listele",
      description: "Tedarikçi siparişlerini (taslak ve gönderilen) listeler.",
      inputSchema: obj({}),
      run: async () => json({ siparisler: getSupplies().slice(0, 25).map((x) => ({ no: x.no, durum: SUPPLY_STATUS[x.status], tedarikci: x.supplier, kalemler: x.items.map((i) => `${i.qty} x ${i.name}`).join(", "), otomatik: x.auto || undefined })) }),
    }),
    betaTool({
      name: "tedarik_karar",
      description: "Tedarikçi siparişi taslağını tedarikçiye WhatsApp'tan gönderir ya da iptal eder. Yalnızca sahibi açıkça gönder/iptal dediğinde kullan.",
      inputSchema: obj({ no: { type: "integer" }, gonder: { type: "boolean" } }, ["no", "gonder"]),
      run: async ({ no, gonder }) => {
        try {
          if (gonder) {
            const item = await need().sendSupply(no);
            return json({ basarili: true, gonderildi: item.supplier });
          }
          const item = updateSupply(no, { status: "iptal" });
          return item ? json({ basarili: true, iptal: item.no }) : json({ basarili: false, hata: "Sipariş bulunamadı" });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "is_ata",
      description: "Bir servis (tamir) kaydını çalışana atar; çalışana WhatsApp'tan haber gider. Çalışan boş verilirse atama kaldırılır.",
      inputSchema: obj({ fis_no: { type: "integer" }, calisan: str("Çalışanın adı") }, ["fis_no"]),
      run: async ({ fis_no, calisan }) => {
        try {
          const r = await need().assign(fis_no, calisan);
          return json({ basarili: true, fis_no: r.repair.no, calisan: r.member?.name || "atama kaldırıldı", calisana_haber_verildi: r.notified });
        } catch (err) {
          return fail(err);
        }
      },
    }),
    betaTool({
      name: "is_listele",
      description: "Çalışanların üzerindeki açık işleri ve kimseye atanmamış tamirleri listeler.",
      inputSchema: obj({}),
      run: async () => {
        const line = (r) => ({ fis_no: r.no, cihaz: r.device, durum: REPAIR_STATUS[r.status], musteri: r.customerName || undefined });
        return json({
          calisanlar: parseTeam().map((m) => ({ ad: m.name, isler: teamJobs(m).map(line) })),
          atanmamis: getRepairs().filter((r) => isRepairOpen(r) && !r.assignee).slice(0, 30).map(line),
        });
      },
    }),
    betaTool({
      name: "kasa_ozeti",
      description: "Son günlerin kasa özetini verir: ödenen siparişler, teslim edilen tamirler, tahsil edilen veresiye, toplam alacak, en çok satanlar.",
      inputSchema: obj({ gun: { type: "integer", description: "Kaç günlük (varsayılan 7)" } }),
      run: async ({ gun }) => {
        const d = buildWeeklyCash(gun || 7);
        return json({ ...d, metin: formatWeeklyCash(d) });
      },
    }),
    betaTool({
      name: "stok_esitle",
      description: "Stok ve fiyat listesini ayarlardaki stok kaynağından (stok programı / Excel adresi) şimdi yeniler.",
      inputSchema: obj({}),
      run: async () => {
        try {
          const r = await need().runStockSync();
          return json({ basarili: true, urun_sayisi: r.count, onceki: r.before });
        } catch (err) {
          return fail(err);
        }
      },
    }),
  ];
}

export const ADMIN_OFFICE_PROMPT = `# Ofis işleri
- Veresiye: "Ahmet 5.000 TL borçlu, ayın 15'i" gibi cümlelerde veresiye_ekle; "Ahmet ödedi" / "Ahmet 2000 verdi" için veresiye_odeme; "kim ne kadar borçlu" için veresiye_listele.
- Dekont: "dekont 12 onayla/reddet" için dekont_karar. Dekontu kendiliğinden onaylama; sahibi açıkça söylemeden ödeme onayı verme.
- Müşteri: "Ayşe'nin kartı", "0533... kim" için musteri_karti; not düşmek için musteri_notu.
- Kargo: siparis_guncelle ile kargo_takip alanına firma ve takip numarasını birlikte yaz (örn. "Aras 1234567890"). Kayıtlı firmalar: ${"{firmalar}"}.
- Teklif: "teklif hazırla" için teklif_olustur; "teklif 3001 gönder/iptal" için teklif_karar.
- Tedarikçi: azalan stok için azalan_stok; "X'ten 10 kılıf iste" için tedarik_siparisi (taslak); "tedarik 9001 gönder/iptal" için tedarik_karar.
- İş atama: "5001'i Mehmet'e ver" için is_ata; "kimde ne iş var" için is_listele.
- Kasa: "bu hafta ne kazandık", "kasa özeti" için kasa_ozeti.
- Stok: "stoğu yenile / eşitle" için stok_esitle.`;

export const adminOfficePrompt = () => ADMIN_OFFICE_PROMPT.replace("{firmalar}", parseCarriers().map((c) => c.name).join(", ") || "yok");

export { amountOf };
