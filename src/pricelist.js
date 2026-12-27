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
// Stok adetleri ayri dosyada durur: yalnizca sahibine (azalan stok, tedarikci siparisi) gosterilir, musteriye verilen urun kaydina hic girmez
let stockQty = loadData("stockqty.json", {});
if (!stockQty || typeof stockQty !== "object" || Array.isArray(stockQty)) stockQty = {};
export const getStockQty = () => stockQty;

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

// Stok programindan / Excel'den gelen basliklar. Sira onemli: "Alış Fiyatı" maliyet, "Stok Kodu" kod, "Stok Adı" ad sayilir.
const COLUMN_KINDS = [
  ["cost", /al[ıi][sş]|maliyet|geli[sş]|toptan|bayi|cost|purchase/],
  ["code", /kod|barkod|sku|s[ıi]ra|\bno\b|\bid\b/],
  ["name", /ürün|urun|\bad\b|\bad[ıi]\b|isim|model|tan[ıi]m|malzeme|cins|name|title/],
  ["price", /sat[ıi][sş]|perakende|fiyat|tutar|ücret|ucret|price/],
  ["stock", /stok|adet|miktar|mevcut|kalan|bakiye|qty|quantity/],
  ["link", /link|url|adres/],
  ["note", /\bnot\b|a[cç][ıi]klama|renk|garanti|[oö]zellik/],
];
const columnKind = (cell) => COLUMN_KINDS.find(([, re]) => re.test(lower(cell)))?.[0] || "";

/** Ilk satir baslik mi? Baslikta ad ve satis fiyati sutunu varsa sutunlar basliga gore okunur; alis/maliyet sutunu hic alinmaz. */
function headerMap(cols) {
  if (cols.length < 2 || cols.some((c) => /\d/.test(c))) return null;
  const kinds = cols.map(columnKind);
  const name = kinds.indexOf("name");
  const price = kinds.indexOf("price");
  const special = kinds.includes("cost") || kinds.includes("code");
  if (name < 0 || (price < 0 && !special)) return null;
  // Yalin "Ürün ; Fiyat ; Stok/Not" basligi eski sirayla okunur (ucuncu sutun serbest: stok, not ya da link)
  if (!special && name === 0 && price === 1) return null;
  return {
    name,
    price,
    stock: kinds.indexOf("stock"),
    link: kinds.indexOf("link"),
    notes: kinds.map((k, i) => (k === "note" ? i : -1)).filter((i) => i >= 0),
    dropped: cols.filter((c, i) => kinds[i] === "cost").map((c) => clean(c, 40)),
  };
}

/** Stok hucresi: "yok", "0", "0,00" stokta degil; bos ya da baska deger stokta sayilir. */
const stockOf = (value) => !(OUT_OF_STOCK.test(value) || (/^-?[\d.,]+$/.test(value) && !(Number(value.replace(/\./g, "").replace(",", ".")) > 0)));

/** Metni urunlere cevirir. Doner: { items, skipped, mapped, dropped } */
export function parsePriceList(text) {
  const items = [];
  const qty = {};
  const seen = new Set();
  let skipped = 0;
  let map = null;
  let first = true;
  const lines = String(text || "").slice(0, MAX_TEXT).split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line) continue;
    const cols = splitLine(line);
    if (first) {
      first = false;
      map = headerMap(cols);
      if (map) continue;
    }
    const name = clean(cols[map ? map.name : 0], 150);
    let price = clean(map && map.price < 0 ? "" : cols[map ? map.price : 1], 40); // satis fiyati sutunu yoksa alis fiyati fiyat sayilmaz
    if (index === 0 && !/\d/.test(price) && /ürün|urun|ad|fiyat|isim/i.test(line)) continue; // baslik satiri
    if (name.length < 2 || !/\d/.test(price)) {
      skipped++;
      continue;
    }
    if (!CURRENCY.test(price)) price += " TL";
    const item = { ad: name, fiyat: price, stokta: true };
    if (map) {
      // Basliga gore: yalnizca ad, satis fiyati, stok, link ve not sutunlari alinir
      const stock = map.stock >= 0 ? clean(cols[map.stock], 40) : "";
      if (stock) item.stokta = stockOf(stock);
      if (/^-?[\d.,]+$/.test(stock)) {
        const n = Number(stock.replace(/\./g, "").replace(",", "."));
        if (Number.isFinite(n)) qty[name] = Math.max(0, Math.round(n));
      }
      const link = map.link >= 0 ? clean(cols[map.link], 300) : "";
      if (/^https?:\/\//i.test(link)) item.link = link;
      const note = map.notes.map((i) => clean(cols[i], 200)).filter(Boolean).join("; ").slice(0, 200);
      if (note) item.not = note;
    }
    for (const col of map ? [] : cols.slice(2)) {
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
  return { items, skipped, mapped: Boolean(map), dropped: map ? map.dropped : [], qty };
}

const toLine = (i) => [i.ad, i.fiyat, i.stokta === false ? "yok" : "", i.not || "", i.link || ""].join(" ; ").replace(/( ; )+$/, "");

export const getPriceList = () => list;

export function savePriceList(text) {
  const { items, skipped, mapped, dropped, qty } = parsePriceList(text);
  stockQty = Object.fromEntries(items.filter((i) => Object.hasOwn(qty, i.ad)).map((i) => [i.ad, qty[i.ad]]));
  saveData("stockqty.json", stockQty);
  // Baslikli liste (stok programi / Excel) duzenli bicimde saklanir: alis fiyati gibi alinmayan sutunlar diske de yazilmaz
  list = { text: mapped ? items.map(toLine).join("\n") : String(text || "").slice(0, MAX_TEXT), items, updatedAt: Date.now() };
  saveData("pricelist.json", list);
  return { count: items.length, skipped, mapped, dropped };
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
