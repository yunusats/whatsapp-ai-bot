// Satisi artiran mantik: muadil onerisi, yaninda satis, en cok sorulanlar, sadik musteri indirimi, dil algilama.
import { getSettings, getOrders } from "./store.js";
import { getInquiries, parseAmount, money } from "./features.js";

const DAY = 24 * 60 * 60 * 1000;
// Turkce kucultme + "ı" -> "i": "IPHONE" ile "iphone" ayni sayilsin
const lower = (s) => String(s || "").toLocaleLowerCase("tr").replace(/ı/g, "i");
const digits = (s) => String(s || "").replace(/\D/g, "");
const last10 = (s) => digits(s).slice(-10);
const words = (s) => lower(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// ---------- Arama sonucunu okuma ----------
function parseItems(json) {
  try {
    const items = JSON.parse(json).urunler;
    return Array.isArray(items) ? items.filter((p) => p && typeof p.ad === "string") : [];
  } catch {
    return [];
  }
}
const brief = (p) => ({ ad: p.ad, fiyat: p.fiyat ?? undefined, link: p.link || undefined });

// Ayni arama kisa surede tekrar siteye gitmesin
const cache = new Map(); // sorgu -> { ts, items }
const CACHE_MS = 10 * 60 * 1000;
async function cachedSearch(search, query) {
  const key = lower(query);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < CACHE_MS) return hit.items;
  const items = parseItems(await search(query));
  cache.set(key, { ts: Date.now(), items });
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  return items;
}
export const clearSalesCache = () => cache.clear();

// ---------- Muadil onerisi ----------
/** Sorgu daraltilarak (sondan kelime atilarak) stokta olan benzer urunler aranir. */
export async function alternativesFor(query, items, search) {
  const tokens = String(query || "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const minLen = tokens.length >= 3 ? 2 : 1;
  const tried = new Set([lower(tokens.join(" "))]);
  const known = new Set(items.map((p) => lower(p.ad)));
  const refPrice = items.map((p) => parseAmount(p.fiyat)).find((n) => Number.isFinite(n) && n > 0);
  const out = [];
  const queries = [];
  for (let len = tokens.length - 1; len >= minLen && queries.length < 3; len--) {
    const q = tokens.slice(0, len).join(" ");
    if (q.length < 2 || tried.has(lower(q))) continue;
    tried.add(lower(q));
    queries.push(q);
  }
  // Aramalar ayni anda yapilir (musteri beklemesin); sonuclar en dar aramadan genise dogru birlestirilir
  for (const found of await Promise.all(queries.map((q) => cachedSearch(search, q)))) {
    for (const p of found) {
      if (p.stokta === false || known.has(lower(p.ad))) continue;
      known.add(lower(p.ad));
      out.push(p);
    }
  }
  if (refPrice) {
    const gap = (p) => {
      const n = parseAmount(p.fiyat);
      return Number.isFinite(n) ? Math.abs(n - refPrice) : Infinity;
    };
    out.sort((a, b) => gap(a) - gap(b));
  }
  return out.slice(0, 3).map(brief);
}

// ---------- Yaninda satis ----------
/** "telefon, iphone: kılıf, ekran koruyucu" satirlarini kurallara cevirir. */
export function parseCrossRules(text) {
  const rules = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 1) continue;
    const keys = line.slice(0, i).split(",").map((k) => lower(k).trim()).filter((k) => k.length >= 2);
    const items = line.slice(i + 1).split(",").map((k) => k.trim().slice(0, 60)).filter((k) => k.length >= 2);
    if (keys.length && items.length) rules.push({ keys: keys.slice(0, 20), items: items.slice(0, 6) });
    if (rules.length >= 30) break;
  }
  return rules;
}

/** Sorulan urune uyan kuralin aksesuarlari sitede aranir; stokta olanlar doner. */
export async function crossSellFor(query, items, search, rulesText = getSettings().crossSell.rules) {
  const hay = lower(`${query} ${items.map((p) => p.ad).join(" ")}`);
  const rule = parseCrossRules(rulesText).find((r) => r.keys.some((k) => hay.includes(k)));
  if (!rule) return [];
  const main = new Set(items.map((p) => lower(p.ad)));
  // Aksesuarlar ayni anda aranir (musteri beklemesin)
  const picks = await Promise.all(
    rule.items.slice(0, 3).map(async (term) => {
      const termWords = words(term);
      // Aksesuarin adinda aksesuar kelimesi gecmeli (arama motoru telefonun kendisini dondurebilir)
      const fits = (p) => p.stokta !== false && !main.has(lower(p.ad)) && termWords.some((w) => w.length >= 3 && lower(p.ad).includes(w));
      let pick = (await cachedSearch(search, `${term} ${query}`)).find(fits);
      let uyum = "bu ürün için arandı";
      if (!pick) {
        pick = (await cachedSearch(search, term)).find(fits);
        uyum = "genel arama: bu modele uyduğunu teyit etmeden kesin konuşma";
      }
      return pick ? { ...brief(pick), uyum } : null;
    }),
  );
  const out = [];
  for (const pick of picks) if (pick && !out.some((o) => lower(o.ad) === lower(pick.ad))) out.push(pick);
  return out;
}

/**
 * urun_ara sonucuna muadilleri ve yaninda onerilebilecek urunleri ekler.
 * Ek aramalar cevabi geciktirmesin diye sureyle sinirlidir; hata olursa sonuc oldugu gibi doner.
 */
export async function enrichSearch(query, resultJson, search, { timeoutMs = 3000 } = {}) {
  const s = getSettings();
  let data;
  try {
    data = JSON.parse(resultJson);
  } catch {
    return resultJson;
  }
  if (!data || typeof data !== "object" || !("urunler" in data || "arama" in data)) return resultJson;
  const items = parseItems(resultJson);
  const inStock = items.filter((p) => p.stokta !== false);
  const work = (async () => {
    if (s.alternatives && inStock.length === 0) {
      const alt = await alternativesFor(query, items, search);
      if (alt.length) {
        data.muadiller = alt;
        data.muadil_notu = "Aranan ürün stokta yok ya da bulunamadı. Bunu açıkça söyle, sonra bu benzer ürünleri seçenek olarak sun; aynı ürünmüş gibi sunma.";
      }
    }
    if (s.crossSell.enabled && inStock.length > 0) {
      const extra = await crossSellFor(query, inStock, search);
      if (extra.length) {
        data.yaninda_onerilebilir = extra;
        data.yaninda_notu = "Müşteri ürünü almaya yaklaşınca bunlardan en fazla ikisini bir kez, kısa bir cümleyle öner; istemezse üsteleme.";
      }
    }
  })();
  let timer;
  try {
    await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
  } catch {
    // ek aramalar basarisiz: asil sonuc yeterli
  } finally {
    clearTimeout(timer);
  }
  work.catch(() => {});
  return JSON.stringify(data);
}

// ---------- En cok sorulanlar ----------
export function buildTopAsked(days = 7, now = Date.now(), limit = 15) {
  const since = now - days * DAY;
  const groups = new Map();
  for (const i of getInquiries()) {
    if (i.ts < since || i.ts > now) continue;
    const key = words(i.query).join(" ");
    if (!key) continue;
    const g = groups.get(key) || { urun: i.query, kez: 0, chats: new Map(), found: false, inStock: undefined, last: 0 };
    g.kez++;
    if (!g.chats.has(i.chatId)) g.chats.set(i.chatId, i.ts);
    if (i.ts >= g.last) {
      g.last = i.ts;
      g.found = i.found;
      g.inStock = i.inStock;
      g.urun = i.query;
    }
    groups.set(key, g);
  }
  const orders = getOrders().filter((o) => !o.test && o.status !== "iptal");
  const rows = [...groups.values()].map((g) => {
    // Sorduktan sonra kayit actiran musteriler
    let bought = 0;
    for (const [chatId, ts] of g.chats) if (orders.some((o) => o.chatId === chatId && new Date(o.createdAt).getTime() >= ts)) bought++;
    return {
      urun: g.urun,
      musteri: g.chats.size,
      kez: g.kez,
      durum: !g.found ? "sitede yok" : g.inStock === false ? "stokta yok" : "stokta var",
      alan: bought,
    };
  });
  rows.sort((a, b) => b.musteri - a.musteri || b.kez - a.kez);
  return { gun: days, toplam_soru: rows.reduce((n, r) => n + r.kez, 0), urunler: rows.slice(0, limit) };
}

export function formatTopAsked(d) {
  if (!d.urunler.length) return "";
  const lines = [`🔥 *En çok sorulanlar — son ${d.gun} gün*`, ""];
  for (const r of d.urunler.slice(0, 10)) {
    lines.push(`• ${r.urun}: ${r.musteri} müşteri sordu${r.alan ? `, ${r.alan} kişi aldı` : ""}${r.durum !== "stokta var" ? ` — ⚠️ ${r.durum}` : ""}`);
  }
  const missing = d.urunler.filter((r) => r.durum !== "stokta var" && r.musteri >= 2);
  if (missing.length) lines.push("", `💡 Stoklamayı düşün: ${missing.slice(0, 5).map((r) => r.urun).join(", ")}`);
  return lines.join("\n");
}

// ---------- Sadik musteri indirimi ----------
/** Musterinin tamamlanmis alisveris sayisi ve indirim hakki. */
export function loyaltyFor({ chatId, phone }) {
  const s = getSettings().loyalty;
  if (!s.enabled || !chatId || String(chatId).endsWith("@g.us")) return { eligible: false, count: 0, percent: 0 };
  const count = getOrders().filter(
    (o) => !o.test && o.status === "tamamlandi" && (o.chatId === chatId || (phone && last10(phone).length === 10 && last10(o.whatsapp) === last10(phone))),
  ).length;
  const min = Math.min(50, Math.max(1, Number(s.minOrders) || 1));
  const percent = Math.min(50, Math.max(1, Number(s.percent) || 0));
  return { eligible: count >= min && percent > 0, count, percent };
}

const currencyOf = (text) => (/\$|usd/i.test(text) ? "USD" : /€|eur/i.test(text) ? "EUR" : /£|gbp/i.test(text) ? "GBP" : "TL");

/** Tutara yuzde indirimi uygular. Tutar okunamazsa null doner. */
export function applyDiscount(amount, percent) {
  const n = parseAmount(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  const code = currencyOf(String(amount));
  const after = Math.round(n * (100 - percent)) / 100;
  return { once: money(n, code), sonra: money(after, code), indirim: money(n - after, code) };
}

// ---------- Dil ----------
export const LANGS = {
  tr: { tr: "Türkçe", en: "Turkish" },
  en: { tr: "İngilizce", en: "English" },
  ru: { tr: "Rusça", en: "Russian" },
  ar: { tr: "Arapça", en: "Arabic" },
  el: { tr: "Yunanca", en: "Greek" },
  de: { tr: "Almanca", en: "German" },
  fr: { tr: "Fransızca", en: "French" },
  fa: { tr: "Farsça", en: "Persian" },
  uk: { tr: "Ukraynaca", en: "Ukrainian" },
  es: { tr: "İspanyolca", en: "Spanish" },
  it: { tr: "İtalyanca", en: "Italian" },
  nl: { tr: "Felemenkçe", en: "Dutch" },
  az: { tr: "Azerbaycanca", en: "Azerbaijani" },
  bg: { tr: "Bulgarca", en: "Bulgarian" },
  zh: { tr: "Çince", en: "Chinese" },
};
export const langName = (code) => LANGS[code]?.tr || "";

const TR_WORDS = new Set("merhaba selam selamlar fiyat fiyatı kaç ne kadar var mı mi yok evet hayır lütfen teşekkür teşekkürler istiyorum nasıl için bir bu ve ben siz sipariş kargo ürün stok günaydın iyi akşamlar tamam olur acaba hangi nerede zaman bana alabilir miyim".split(" "));
const EN_WORDS = new Set("the hello hi hey price how much many do does you your have has is are please thanks thank what can could i we want need available stock buy order when where this that and for with it there any yes no good morning shipping delivery cost".split(" "));
const DE_WORDS = new Set("hallo guten tag wie viel preis haben sie danke bitte ich und der die das ist nicht kostet möchte kaufen verfügbar".split(" "));

/** Mesajin dilini kaba ama guvenli sekilde tahmin eder; emin degilse "" doner. */
export function detectLang(text) {
  const t = String(text || "").replace(/https?:\/\/\S+/g, " ");
  const letters = (t.match(/\p{L}/gu) || []).length;
  if (letters < 2) return "";
  const share = (re) => (t.match(re) || []).length / letters;
  if (share(/[\u0400-\u04FF]/g) > 0.5) return "ru";
  if (share(/[\u0600-\u06FF]/g) > 0.5) return "ar";
  if (share(/[\u0370-\u03FF]/g) > 0.5) return "el";
  const list = t.toLocaleLowerCase("tr").split(/[^\p{L}]+/u).filter(Boolean);
  const count = (set) => list.filter((w) => set.has(w)).length;
  const tr = count(TR_WORDS) + (/[ğşıİ]/.test(t) ? 2 : 0);
  // Ingilizce kelimeler icin Turkce kucultme "I" harfini "ı" yapar: ayrica duz kucultmeyle de bakilir
  const plain = t.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  const en = plain.filter((w) => EN_WORDS.has(w)).length;
  const de = plain.filter((w) => DE_WORDS.has(w)).length;
  if (tr >= 1 && tr >= en && tr >= de) return "tr";
  if (en >= 2 && en > de) return "en";
  if (de >= 2) return "de";
  return "";
}
