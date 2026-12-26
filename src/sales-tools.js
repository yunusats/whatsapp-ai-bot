// Satis ozelliklerinin yapay zeka araclari ve istem parcalari (musteri ve sahip tarafi).
import { getSettings, getChat, touchChat } from "./store.js";
import { loyaltyFor, applyDiscount, buildTopAsked, formatTopAsked, LANGS, langName } from "./sales.js";
import { getPriceList, searchPriceList, upsertPriceItem, removePriceItem } from "./pricelist.js";

// ---------- Musteri tarafi ----------
export function customerSalesTools(ctx, betaTool) {
  const s = getSettings();
  const tools = [];
  const loyalty = loyaltyFor({ chatId: ctx.chatId, phone: ctx.customerPhone });

  if (loyalty.eligible) {
    tools.push(
      betaTool({
        name: "indirim_hesapla",
        description: `Bu müşterinin sadık müşteri indirimini (%${loyalty.percent}) bir tutara uygular. İndirimli fiyatı söylemeden önce kullan; kafadan hesaplama.`,
        inputSchema: {
          type: "object",
          properties: { tutar: { type: "string", description: "İndirimsiz tutar, örn. '62.999 TL'" } },
          required: ["tutar"],
          additionalProperties: false,
        },
        run: async ({ tutar }) => {
          const d = applyDiscount(tutar, loyalty.percent);
          if (!d) throw new Error("Tutar okunamadı");
          return JSON.stringify({ indirim_orani: `%${loyalty.percent}`, indirimsiz: d.once, indirimli: d.sonra, kazanc: d.indirim });
        },
      }),
    );
  }

  if (s.multilingual) {
    tools.push(
      betaTool({
        name: "dil_kaydet",
        description:
          "Müşteri Türkçe dışında bir dilde yazıyorsa ve dili henüz kayıtlı değilse bir kez çağır. Kayıt, botun kendiliğinden gönderdiği bildirimlerin (sipariş durumu, tamir, randevu hatırlatması) o dile çevrilmesini sağlar.",
        inputSchema: {
          type: "object",
          properties: { dil: { type: "string", enum: Object.keys(LANGS), description: "Dil kodu: en, ru, ar, de, fr, el…" } },
          required: ["dil"],
          additionalProperties: false,
        },
        run: async ({ dil }) => {
          if (!Object.hasOwn(LANGS, dil)) throw new Error("Bilinmeyen dil kodu");
          if (!ctx.isTest && getChat(ctx.chatId)) touchChat(ctx.chatId, { lang: dil });
          return JSON.stringify({ basarili: true, dil: langName(dil) });
        },
      }),
    );
  }
  return tools;
}

export function salesPrompt(ctx) {
  const s = getSettings();
  const parts = [];
  if (s.multilingual) {
    const lang = getChat(ctx.chatId)?.lang;
    parts.push(
      `- Dil: müşteri hangi dilde yazıyorsa o dilde cevap ver (İngilizce, Rusça, Arapça, Almanca vb.). Ürün adlarını, fiyatları ve linkleri çevirme. Araç sonuçları Türkçe gelir; müşteriye kendi dilinde aktar.${
        lang && lang !== "tr" ? ` Bu müşterinin kayıtlı dili: ${langName(lang)}.` : " Türkçe dışında yazıyorsa dil_kaydet ile dilini bir kez kaydet."
      }`,
    );
  }
  if (s.alternatives) {
    parts.push("- Muadil: urun_ara sonucunda \"muadiller\" varsa aranan ürünün olmadığını açıkça söyle, ardından bu benzer ürünleri fiyat ve linkleriyle seçenek olarak sun. Olmayan ürünü varmış gibi gösterme.");
  }
  if (s.crossSell.enabled) {
    parts.push("- Yanında satış: urun_ara sonucunda \"yaninda_onerilebilir\" varsa müşteri ürünü almaya yaklaştığında ya da sipariş verirken en fazla iki tanesini bir kez, kısa bir cümleyle öner. İstemezse üsteleme. \"uyum\" alanı genel arama diyorsa bu modele uyduğunu kesinmiş gibi söyleme.");
  }
  const loyalty = loyaltyFor({ chatId: ctx.chatId, phone: ctx.customerPhone });
  if (loyalty.eligible) {
    parts.push(
      `- Sadık müşteri: bu müşteri daha önce ${loyalty.count} kez alışveriş yaptı ve %${loyalty.percent} sadık müşteri indirimi hakkı var. Fiyat verirken bunu bir kez, kibarca belirt; indirimli tutarı indirim_hesapla ile hesapla. kayit_olustur'a indirimsiz toplamı yaz: indirim kayda kendiliğinden uygulanır ve sonuçta indirimli toplam döner. Başka bir indirim sözü verme.`,
    );
  }
  return parts.length ? `\n\n# Satış kuralları\n${parts.join("\n")}` : "";
}

/** kayit_olustur icin: toplam tutara sadik musteri indirimini uygular. Doner: null ya da { total, note, info } */
export function loyaltyForOrder(ctx, totalText) {
  if (ctx.isTest) return null;
  const loyalty = loyaltyFor({ chatId: ctx.chatId, phone: ctx.customerPhone });
  if (!loyalty.eligible) return null;
  const d = applyDiscount(totalText, loyalty.percent);
  if (!d) {
    return { total: null, note: `Sadık müşteri indirimi %${loyalty.percent} hakkı var (tutar yazılmadığı için hesaplanamadı).`, info: { sadik_musteri_indirimi: `%${loyalty.percent}`, not: "Toplam tutar okunamadı; indirimli tutarı yetkili bildirecek." } };
  }
  return {
    total: d.sonra,
    note: `Sadık müşteri indirimi %${loyalty.percent} uygulandı (indirimsiz ${d.once}).`,
    info: { sadik_musteri_indirimi: `%${loyalty.percent}`, indirimsiz_toplam: d.once, indirimli_toplam: d.sonra },
  };
}

// ---------- Sahip tarafi ----------
export const READ_ONLY_SALES_TOOLS = ["en_cok_sorulanlar", "fiyat_listesi_ara"];

export function adminSalesTools(ctx, betaTool) {
  return [
    betaTool({
      name: "en_cok_sorulanlar",
      description: "Son günlerde müşterilerin en çok sorduğu ürünleri getirir: kaç müşteri sordu, kaçı aldı, sitede/stokta var mı. Stok kararı için kullan.",
      inputSchema: {
        type: "object",
        properties: { gun: { type: "integer", description: "Kaç günlük (varsayılan 7, en çok 30)" } },
        additionalProperties: false,
      },
      run: async ({ gun }) => JSON.stringify(buildTopAsked(Math.min(30, Math.max(1, Math.round(Number(gun) || 7))))),
    }),
    betaTool({
      name: "fiyat_listesi_ara",
      description: "Elle girilen fiyat listesinde (sitede olmayan ürünler) arama yapar.",
      inputSchema: {
        type: "object",
        properties: { sorgu: { type: "string" } },
        required: ["sorgu"],
        additionalProperties: false,
      },
      run: async ({ sorgu }) => JSON.stringify({ toplam_urun: getPriceList().items.length, bulunanlar: searchPriceList(String(sorgu || "").slice(0, 120), 10) }),
    }),
    betaTool({
      name: "fiyat_listesi_duzenle",
      description: "Fiyat listesine ürün ekler, fiyatını ya da stok durumunu günceller veya ürünü siler. Örn. 'iPhone 16 kılıf fiyatını 350 TL yap', 'şarj aleti bitti', 'powerbank listeden sil'.",
      inputSchema: {
        type: "object",
        properties: {
          islem: { type: "string", enum: ["ekle_guncelle", "sil"] },
          urun: { type: "string", description: "Ürün adı" },
          fiyat: { type: "string", description: "Yeni fiyat, örn. '350 TL' (yeni ürün için zorunlu)" },
          stokta: { type: "boolean", description: "Stokta var mı" },
          not: { type: "string", description: "Kısa not (renk, garanti vb.)" },
        },
        required: ["islem", "urun"],
        additionalProperties: false,
      },
      run: async ({ islem, urun, fiyat, stokta, not }) => {
        if (islem === "sil") {
          const removed = removePriceItem(urun);
          if (!removed) throw new Error("Fiyat listesinde bu adla ürün yok");
          return JSON.stringify({ basarili: true, silinen: removed.ad });
        }
        const { item, created } = upsertPriceItem({ name: urun, price: fiyat, stock: typeof stokta === "boolean" ? stokta : undefined, note: not });
        return JSON.stringify({ basarili: true, islem: created ? "eklendi" : "güncellendi", urun: item });
      },
    }),
  ];
}

export const ADMIN_SALES_PROMPT =
  "\nSatış: en_cok_sorulanlar ile müşterilerin en çok sorduğu ürünleri özetle. Sitede olmayan ürünlerin fiyatı fiyat listesinde tutulur: fiyat_listesi_ara ile bak, fiyat_listesi_duzenle ile ekle, güncelle ya da sil." ;

export { formatTopAsked };
