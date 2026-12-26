// Sitesiz fiyat listesi: sitede olmayan urunlerin fiyati elle (ya da Excel'den yapistirilarak) girilir.
// Her satir bir urun: "ad ; fiyat ; stok ya da not ; link" (ayirici sekme, noktali virgul ya da dik cizgi).
import { loadData, saveData } from "./store.js";

const MAX_ITEMS = 2000;
const MAX_TEXT = 150000;
// Turkce kucultme + "ı" -> "i": "IPHONE KILIF" ile "iphone kılıf" ayni sayilsin
const lower = (s) => String(s || "").toLocaleLowerCase("tr").replace(/ı/g, "i");
const clean = (s, max) => String(s ?? "").replace(/[\r\n\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const OUT_OF_STOCK = /^(yok|stokta yok|stok yok|tükendi|tukendi|bitti|kalmadı|kalmadi|0)$/i;
const IN_STOCK = /^(var|stokta|stokta var|mevcut)$/i;
const CURRENCY = /tl|₺|try|usd|\$|eur|€|gbp|£/i;

let list = loadData("pricelist.json", { text: "", items: [], updatedAt: 0 });
if (!Array.isArray(list.items)) list = { text: "", items: [], updatedAt: 0 };

/** Satiri sutunlara ayirir; ayirici yoksa "ad - fiyat" ya da sonda fiyat olan satiri tanir. */
function splitLine(line) {
  for (const sep of ["\t", ";", "|"]) {
    if (line.includes(sep)) return line.split(sep).map((c) => c.trim());
  }
  let m = /^(.+?)\s*[:=–]\s*([\d.,]+\s*(?:tl|₺|try|usd|\$|eur|€|gbp|£)?)\s*$/i.exec(line);
  if (m) return [m[1], m[2]];
  m = /^(.+?)\s+-\s+([\d.,]+\s*(?:tl|₺|try|usd|\$|eur|€|gbp|£)?)\s*$/i.exec(line);
  if (m) return [m[1], m[2]];
  m = /^(.+?)\s+([\d.,]+\s*(?:tl|₺|try|usd|\$|eur|€|gbp|£))\s*$/i.exec(line);
  if (m) return [m[1], m[2]];
  // Virgullu CSV: ikinci sutun yalin bir sayiysa ("Kılıf,350,var")
  const byComma = line.split(",").map((c) => c.trim());
  if (byComma.length >= 2 && /^[\d.]+\s*(?:tl|₺|try|usd|\$|eur|€|gbp|£)?$/i.test(byComma[1])) return byComma;
  return [line];
}

/** Metni urunlere cevirir. Doner: { items, skipped } */
export function parsePriceList(text) {
  const items = [];
  const seen = new Set();
  let skipped = 0;
  const lines = String(text || "").slice(0, MAX_TEXT).split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line) continue;
    const cols = splitLine(line);
    const name = clean(cols[0], 150);
    let price = clean(cols[1], 40);
    if (index === 0 && !/\d/.test(price) && /ürün|urun|ad|fiyat|isim/i.test(line)) continue; // baslik satiri
    if (name.length < 2 || !/\d/.test(price)) {
      skipped++;
      continue;
    }
    if (!CURRENCY.test(price)) price += " TL";
    const item = { ad: name, fiyat: price, stokta: true };
    for (const col of cols.slice(2)) {
      const value = clean(col, 200);
      if (!value) continue;
      if (/^https?:\/\//i.test(value)) item.link = value.slice(0, 300);
      else if (OUT_OF_STOCK.test(value)) item.stokta = false;
      else if (IN_STOCK.test(value) || /^\d+$/.test(value)) item.stokta = true;
      else item.not = item.not ? `${item.not}; ${value}`.slice(0, 200) : value;
    }
    const key = lower(name);
    if (seen.has(key)) {
      items[items.findIndex((i) => lower(i.ad) === key)] = item; // ayni ad: son satir gecerli
      continue;
    }
    seen.add(key);
    if (items.length >= MAX_ITEMS) {
      skipped++;
      continue;
    }
    items.push(item);
  }
  return { items, skipped };
}

const toLine = (i) => [i.ad, i.fiyat, i.stokta === false ? "yok" : "", i.not || "", i.link || ""].join(" ; ").replace(/( ; )+$/, "");

export const getPriceList = () => list;

export function savePriceList(text) {
  const { items, skipped } = parsePriceList(text);
  list = { text: String(text || "").slice(0, MAX_TEXT), items, updatedAt: Date.now() };
  saveData("pricelist.json", list);
  return { count: items.length, skipped };
}

function saveItems(items) {
  list = { text: items.map(toLine).join("\n"), items, updatedAt: Date.now() };
  saveData("pricelist.json", list);
}

/** Tek urunu ekler ya da gunceller (ada gore). Doner: { item, created } */
export function upsertPriceItem({ name, price, stock, note }) {
  const ad = clean(name, 150);
  if (ad.length < 2) throw new Error("Ürün adı gerekli");
  const items = [...list.items];
  const index = items.findIndex((i) => lower(i.ad) === lower(ad));
  const current = index >= 0 ? items[index] : null;
  let fiyat = clean(price, 40);
  if (fiyat && !/\d/.test(fiyat)) throw new Error("Fiyat rakam içermeli");
  if (fiyat && !CURRENCY.test(fiyat)) fiyat += " TL";
  if (!current && !fiyat) throw new Error("Yeni ürün için fiyat gerekli");
  if (!current && items.length >= MAX_ITEMS) throw new Error("Fiyat listesi dolu");
  const item = { ...(current || { ad, stokta: true }), ...(fiyat ? { fiyat } : {}) };
  if (typeof stock === "boolean") item.stokta = stock;
  if (note !== undefined) {
    const text = clean(note, 200);
    if (text) item.not = text;
    else delete item.not;
  }
  if (current) items[index] = item;
  else items.push(item);
  saveItems(items);
  return { item, created: !current };
}

/** Adi tam uyan, yoksa tek bir urunle eslesen kaydi siler. */
export function removePriceItem(name) {
  const needle = lower(clean(name, 150));
  if (needle.length < 2) throw new Error("Ürün adı gerekli");
  let hits = list.items.filter((i) => lower(i.ad) === needle);
  if (!hits.length) hits = list.items.filter((i) => lower(i.ad).includes(needle));
  if (!hits.length) return null;
  if (hits.length > 1) throw new Error(`Bu adla ${hits.length} ürün eşleşiyor: ${hits.slice(0, 5).map((i) => i.ad).join(", ")}. Tam adını yaz.`);
  saveItems(list.items.filter((i) => i !== hits[0]));
  return hits[0];
}

// "256 GB" ile "256gb" ayni sayilir
const normalize = (s) => lower(s).replace(/(\d)\s+(gb|tb|mb|mah|hz|w|inç|inc|mm|cm)\b/g, "$1$2");
const tokens = (s) => normalize(s).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2 || /^\d$/.test(t));

/** Listede arama: sorgudaki kelimelerin cogu urun adinda gecmeli. */
export function searchPriceList(query, limit = 6) {
  const words = tokens(query);
  if (!words.length || !list.items.length) return [];
  const need = Math.max(1, Math.ceil(words.length * 0.6));
  const scored = [];
  for (const item of list.items) {
    const hay = normalize(item.ad);
    const hayTokens = tokens(item.ad);
    let hit = 0;
    let strong = false;
    for (const w of words) {
      // Rakam ve cok kisa kelimeler tam kelime olarak aranir ("16", "s" gibi): "160" icinde "16" sayilmaz
      const ok = /^\d+$/.test(w) || w.length < 3 ? hayTokens.includes(w) : hay.includes(w);
      if (ok) {
        hit++;
        if (w.length >= 3 && !/^\d+$/.test(w)) strong = true;
      }
    }
    if (hit >= need && strong) scored.push({ item, score: hit / words.length, len: item.ad.length });
  }
  scored.sort((a, b) => b.score - a.score || a.len - b.len);
  return scored.slice(0, limit).map(({ item }) => ({ ...item, kaynak: "fiyat listesi" }));
}
