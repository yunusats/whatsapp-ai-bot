// Ek ozellikler: servis (tamir) takibi, garanti, takas, taksit/doviz, kacan satis raporu,
// randevu, memnuniyet sorusu, kampanya ve yedekleme. Mesaj gondermez; yalnizca veri ve hesap.
import fs from "node:fs";
import path from "node:path";
import {
  DATA_DIR,
  loadData,
  saveData,
  flushSaves,
  freezeWrites,
  getSettings,
  getOrders,
  getAgenda,
  addAgenda,
  updateAgenda,
  getChats,
  getState,
  setState,
  dayKey,
} from "./store.js";
import { fetchText } from "./products.js";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const digits = (v) => String(v ?? "").replace(/\D/g, "");
const last10 = (v) => digits(v).slice(-10);
const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const lower = (v) => String(v ?? "").toLocaleLowerCase("tr");
const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const fmtDate = (ms) => new Date(ms).toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric" });
export const fmtDateTime = (ms) =>
  new Date(ms).toLocaleString("tr-TR", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

/** Telefon numarasindan sohbet kimligi: once kayitli sohbetlerde aranir, yoksa numaradan uretilir. */
export function chatIdForPhone(phone) {
  const key = last10(phone);
  if (key.length < 10) return "";
  for (const [id, chat] of Object.entries(getChats())) if (last10(chat.phone) === key && !id.endsWith("@g.us")) return id;
  let d = digits(phone);
  if (d.length === 11 && d.startsWith("0")) d = `9${d}`;
  else if (d.length === 10) d = `90${d}`;
  return `${d}@s.whatsapp.net`;
}

// ---------- Servis (tamir) takibi ----------
export const REPAIR_STATUS = {
  alindi: "Teslim alındı",
  inceleniyor: "İnceleniyor",
  parca_bekliyor: "Parça bekleniyor",
  hazir: "Hazır, teslim alınabilir",
  teslim_edildi: "Teslim edildi",
  iptal: "İptal edildi",
};
const OPEN_REPAIR = ["alindi", "inceleniyor", "parca_bekliyor", "hazir"];
let repairs = loadData("repairs.json", []);

export const getRepairs = () => repairs;
export const isRepairOpen = (r) => OPEN_REPAIR.includes(r.status);

export function addRepair(input) {
  const device = clean(input.device, 120);
  if (!device) throw new Error("Cihaz adı gerekli");
  const phone = digits(input.phone).slice(0, 15);
  const no = repairs.reduce((max, r) => Math.max(max, r.no || 0), 5000) + 1;
  const saved = {
    no,
    status: "alindi",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    customerName: clean(input.customerName, 80),
    phone,
    chatId: input.chatId || chatIdForPhone(phone),
    device,
    problem: clean(input.problem, 300),
    price: clean(input.price, 40),
    note: clean(input.note, 300),
  };
  repairs.unshift(saved);
  if (repairs.length > 2000) repairs = repairs.slice(0, 2000);
  saveData("repairs.json", repairs);
  return saved;
}

export function updateRepair(no, patch, { touch = true } = {}) {
  const repair = repairs.find((r) => r.no === Number(no));
  if (!repair) return null;
  // Is atama: kime verildigi ve en son ne zaman soruldugu
  if (patch.assignee !== undefined) repair.assignee = clean(patch.assignee, 60);
  if (patch.assignedAt !== undefined) repair.assignedAt = Number(patch.assignedAt) || 0;
  if (patch.askedAt !== undefined) repair.askedAt = Number(patch.askedAt) || 0;
  if (patch.status !== undefined) {
    if (!Object.hasOwn(REPAIR_STATUS, patch.status)) throw new Error("Geçersiz durum");
    repair.status = patch.status;
  }
  if (patch.price !== undefined) repair.price = clean(patch.price, 40);
  if (patch.note !== undefined) repair.note = clean(patch.note, 300);
  if (patch.problem !== undefined) repair.problem = clean(patch.problem, 300);
  if (touch) repair.updatedAt = Date.now();
  saveData("repairs.json", repairs);
  return repair;
}

export function deleteRepair(no) {
  const before = repairs.length;
  repairs = repairs.filter((r) => r.no !== Number(no));
  if (repairs.length !== before) saveData("repairs.json", repairs);
  return repairs.length !== before;
}

/** Bir musterinin (numarasina kayitli) servis kayitlari; fis numarasi verilirse yalnizca o. */
export function repairsFor({ phone, chatId, no }) {
  const key = last10(phone);
  return repairs.filter(
    (r) => ((key.length === 10 && last10(r.phone) === key) || (chatId && r.chatId === chatId)) && (!no || r.no === Number(no)),
  );
}

export const repairPublic = (r) => ({
  fis_no: r.no,
  cihaz: r.device,
  ariza: r.problem || undefined,
  durum: REPAIR_STATUS[r.status],
  ucret: r.price || undefined,
  not: r.note || undefined,
  teslim_alinma: fmtDate(r.createdAt),
  son_guncelleme: fmtDate(r.updatedAt),
});

/** Musteriye gidecek servis mesaji. kind: "acildi" ya da yeni durum. Haber gerektirmeyen durumda null. */
export function repairMessage(r, kind) {
  const fee = r.price ? `\nÜcret: ${r.price}` : "";
  const note = r.note ? `\nNot: ${r.note}` : "";
  switch (kind) {
    case "acildi":
      return `🛠️ *${r.device}* servise alındı.\nFiş numaranız: *${r.no}*\nDurumunu öğrenmek için buraya "servis durumu" yazabilirsiniz.`;
    case "inceleniyor":
      return `🔎 *${r.device}* inceleniyor (fiş no ${r.no}). Sonucu size bildireceğiz.${note}`;
    case "parca_bekliyor":
      return `🛠️ *${r.device}* için parça bekleniyor (fiş no ${r.no}). Gelişme olunca haber vereceğiz.${note}`;
    case "hazir":
      return `✅ *${r.device}* hazır, teslim alabilirsiniz.\nFiş no: ${r.no}${fee}${note}`;
    case "teslim_edildi":
      return `🙏 *${r.device}* teslim edildi. Bizi tercih ettiğiniz için teşekkür ederiz.`;
    case "iptal":
      return `ℹ️ *${r.device}* için servis kaydı (fiş no ${r.no}) kapatıldı.${note}`;
    default:
      return null;
  }
}

/** Servis kaydini gunceller; durum degistiyse musteriye haber verir, teslimde memnuniyet sorusunu kuyruga alir. */
export async function changeRepair(no, patch, send) {
  const current = repairs.find((r) => r.no === Number(no));
  if (!current) return null;
  const old = current.status;
  const repair = updateRepair(no, patch);
  let notified = false;
  if (patch.status !== undefined && repair.status !== old) {
    const text = repairMessage(repair, repair.status);
    if (text && repair.chatId && send) notified = Boolean(await send(repair.chatId, text));
    if (repair.status === "teslim_edildi") scheduleFeedback({ chatId: repair.chatId, ref: repair.device });
  }
  return { ...repair, notified };
}

// ---------- Garanti ----------
let warranties = loadData("warranties.json", []);
const serialKey = (v) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export const getWarranties = () => warranties;

export function addWarranty(input, now = Date.now()) {
  const device = clean(input.device, 120);
  if (!device) throw new Error("Cihaz adı gerekli");
  const months = Math.min(120, Math.max(1, Math.round(Number(input.months) || 24)));
  const soldAt = Number(input.soldAt) > 0 ? Number(input.soldAt) : now;
  const end = new Date(soldAt);
  end.setMonth(end.getMonth() + months);
  const saved = {
    id: uid(),
    customerName: clean(input.customerName, 80),
    phone: digits(input.phone).slice(0, 15),
    device,
    serial: clean(input.serial, 40),
    months,
    soldAt,
    endsAt: end.getTime(),
    note: clean(input.note, 200),
  };
  warranties.unshift(saved);
  if (warranties.length > 5000) warranties = warranties.slice(0, 5000);
  saveData("warranties.json", warranties);
  return saved;
}

export function deleteWarranty(id) {
  const before = warranties.length;
  warranties = warranties.filter((w) => w.id !== id);
  if (warranties.length !== before) saveData("warranties.json", warranties);
  return warranties.length !== before;
}

/** Seri/IMEI numarasi (cihaz elinde olan bilir) ya da musterinin kendi numarasiyla bulunur. */
export function findWarranties({ phone, serial }) {
  const s = serialKey(serial);
  const key = last10(phone);
  return warranties.filter((w) => (s.length >= 5 && serialKey(w.serial) === s) || (key.length === 10 && last10(w.phone) === key));
}

export function warrantyPublic(w, now = Date.now()) {
  const left = Math.ceil((w.endsAt - now) / DAY);
  return {
    cihaz: w.device,
    seri_no: w.serial || undefined,
    satis_tarihi: fmtDate(w.soldAt),
    garanti_bitis: fmtDate(w.endsAt),
    durum: left > 0 ? `devam ediyor (${left} gün kaldı)` : "süresi doldu",
  };
}

// ---------- Takas / ikinci el ----------
let tradeins = loadData("tradeins.json", []);
export const TRADE_STATUS = { bekliyor: "Fiyat bekliyor", teklif_verildi: "Teklif verildi", kabul: "Kabul edildi", red: "Kapatıldı" };

export const getTradeIns = () => tradeins;

export function addTradeIn(input) {
  const device = clean(input.device, 120);
  if (!device) throw new Error("Cihaz adı gerekli");
  if (tradeins.filter((t) => t.chatId === input.chatId && t.status === "bekliyor").length >= 3) {
    throw new Error("Bu müşterinin fiyat bekleyen üç takas talebi var; yenisi açılamaz.");
  }
  const no = tradeins.reduce((max, t) => Math.max(max, t.no || 0), 7000) + 1;
  const saved = {
    no,
    status: "bekliyor",
    createdAt: Date.now(),
    chatId: input.chatId || "",
    phone: digits(input.phone).slice(0, 15),
    name: clean(input.name, 80),
    device,
    condition: clean(input.condition, 400),
    wanted: clean(input.wanted, 150),
    estimate: clean(input.estimate, 150),
    hasPhoto: Boolean(input.hasPhoto),
    offer: "",
    offerNote: "",
  };
  tradeins.unshift(saved);
  if (tradeins.length > 1000) tradeins = tradeins.slice(0, 1000);
  saveData("tradeins.json", tradeins);
  return saved;
}

export function updateTradeIn(no, patch) {
  const item = tradeins.find((t) => t.no === Number(no));
  if (!item) return null;
  if (patch.status !== undefined) {
    if (!Object.hasOwn(TRADE_STATUS, patch.status)) throw new Error("Geçersiz durum");
    item.status = patch.status;
  }
  if (patch.offer !== undefined) item.offer = clean(patch.offer, 60);
  if (patch.offerNote !== undefined) item.offerNote = clean(patch.offerNote, 300);
  item.updatedAt = Date.now();
  saveData("tradeins.json", tradeins);
  return item;
}

export function deleteTradeIn(no) {
  const before = tradeins.length;
  tradeins = tradeins.filter((t) => t.no !== Number(no));
  if (tradeins.length !== before) saveData("tradeins.json", tradeins);
  return tradeins.length !== before;
}

export const tradeInOwnerText = (t) =>
  [
    `♻️ *Takas talebi #${t.no}*`,
    `📞 ${t.phone || "numara yok"}${t.name ? ` (${t.name})` : ""}`,
    `Cihaz: ${t.device}`,
    t.condition && `Durumu: ${t.condition}`,
    t.wanted && `Almak istediği: ${t.wanted}`,
    t.estimate && `Ön fiyat fikri (müşteriye söylenmedi): ${t.estimate}`,
    t.hasPhoto && "Fotoğraf gönderdi (sohbette).",
    `Teklif vermek için: "bot takas ${t.no} için 15.000 TL teklif ver" yaz ya da panelden gir.`,
  ]
    .filter(Boolean)
    .join("\n");

export const tradeInOfferMessage = (t) =>
  `♻️ *${t.device}* için teklifimiz: *${t.offer}*${t.offerNote ? `\n${t.offerNote}` : ""}\nKesin fiyat cihaz mağazada kontrol edildikten sonra netleşir. Uygunsa haber verin, işlemi başlatalım.`;

/** Sahibinin onayladigi teklifi musteriye iletir. */
export async function offerTradeIn(no, { offer, note }, send) {
  const price = clean(offer, 60);
  if (!price) throw new Error("Teklif tutarı gerekli");
  const item = updateTradeIn(no, { offer: price, offerNote: note ?? "", status: "teklif_verildi" });
  if (!item) return null;
  const notified = item.chatId && send ? Boolean(await send(item.chatId, tradeInOfferMessage(item))) : false;
  return { ...item, notified };
}

// ---------- Taksit ----------
/** "3:5, 6:12" ya da "3 ay %5" gibi satirlardan taksit planlari: [{ months, rate }] */
export function parseInstallments(text) {
  const plans = new Map();
  // Girisler virgul, noktali virgul ya da satirla ayrilir; "5,5" gibi ondalik virgul bozulmaz
  const entries = String(text || "").split(/[;\n]+|,(?=\s*\d{1,2}\s*(?:ay|taksit)?\s*(?:[:=\-–]|%))/i);
  for (const entry of entries) {
    const m = /^\s*(\d{1,2})\s*(?:ay|taksit)?\s*(?:[:=\-–]\s*%?|%)\s*(\d{1,3}(?:[.,]\d{1,2})?)/i.exec(entry);
    if (!m) continue;
    const months = Number(m[1]);
    const rate = Number(m[2].replace(",", "."));
    if (months >= 2 && months <= 36 && rate >= 0 && rate <= 200) plans.set(months, rate);
  }
  return [...plans].map(([months, rate]) => ({ months, rate })).sort((a, b) => a.months - b.months);
}

/** "62.999 TL", "62,999.50", "1.250,75" gibi yazilardan sayi. Okunamazsa NaN. */
export function parseAmount(value) {
  if (typeof value === "number") return value;
  let s = String(value ?? "").replace(/[^\d.,]/g, "");
  if (!/\d/.test(s)) return NaN;
  const dot = s.lastIndexOf(".");
  const comma = s.lastIndexOf(",");
  if (dot >= 0 && comma >= 0) {
    const dec = dot > comma ? "." : ",";
    s = s.replace(dec === "." ? /,/g : /\./g, "").replace(",", ".");
  } else if (dot >= 0) {
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  } else if (comma >= 0) {
    s = /^\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, "") : s.replace(",", ".");
  }
  return Number(s);
}

export const money = (n, code = "TL") => `${new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 2 }).format(Math.round(n * 100) / 100)} ${code}`;

export function installmentTable(amount, plans = parseInstallments(getSettings().installments)) {
  const total = parseAmount(amount);
  if (!(total > 0) || total > 1e9) throw new Error("Tutar okunamadı");
  return plans.map(({ months, rate }) => {
    const sum = total * (1 + rate / 100);
    return { taksit: months, aylik: money(sum / months), toplam: money(sum), vade_farki: `%${rate}` };
  });
}

// ---------- Doviz ----------
const rateUrl = () => process.env.KUR_API_URL || "https://www.tcmb.gov.tr/kurlar/today.xml";
let rateCache = { ts: 0, rates: {} };

/** TCMB gunluk kurlari (doviz satis). Bir saat onbellekte tutulur. */
export async function getRates(now = Date.now()) {
  if (now - rateCache.ts < HOUR && Object.keys(rateCache.rates).length) return rateCache.rates;
  const xml = await fetchText(rateUrl());
  const rates = {};
  for (const m of xml.matchAll(/<Currency\b[^>]*CurrencyCode="([A-Z]{3})"[^>]*>([\s\S]*?)<\/Currency>/g)) {
    const unit = Number(/<Unit>(\d+)<\/Unit>/.exec(m[2])?.[1] || 1);
    const selling = Number(/<ForexSelling>([\d.]+)<\/ForexSelling>/.exec(m[2])?.[1]);
    if (selling > 0 && unit > 0) rates[m[1]] = selling / unit;
  }
  if (!Object.keys(rates).length) throw new Error("Kur bilgisi okunamadı");
  rateCache = { ts: now, rates };
  return rates;
}

/** Bir para biriminin TL karsiligi: sahibi kendi kurunu yazdiysa o, yoksa gunun kuru. */
export async function getRate(code) {
  const cur = String(code || "").toUpperCase().replace("$", "USD").replace("€", "EUR").replace("£", "GBP").slice(0, 3);
  if (!/^[A-Z]{3}$/.test(cur)) throw new Error("Para birimi USD, EUR, GBP gibi üç harfli olmalı");
  const s = getSettings().currency;
  if (s.code === cur && Number(s.rate) > 0) return { code: cur, rate: Number(s.rate), source: "işletmenin kuru" };
  const rates = await getRates();
  if (!rates[cur]) throw new Error(`${cur} için kur bulunamadı`);
  return { code: cur, rate: rates[cur], source: "günün kuru (TCMB döviz satış)" };
}

export async function convertToTry(amount, code) {
  const value = parseAmount(amount);
  if (!(value > 0) || value > 1e9) throw new Error("Tutar okunamadı");
  const { code: cur, rate, source } = await getRate(code);
  return { tutar: money(value, cur), kur: `1 ${cur} = ${money(rate)}`, tl_karsiligi: money(value * rate), kaynak: source };
}

// ---------- Kacan satis ----------
export const getInquiries = () => inquiries;
let inquiries = loadData("inquiries.json", []); // { ts, chatId, name, phone, query, found, inStock }
let priceGaps = loadData("pricegaps.json", []); // { ts, query, ours, rival, site }

/** Musterinin urun aramasini kaydeder (haftalik rapor icin). result: urun_ara aracinin JSON cevabi. */
export function logInquiry({ chatId, name, phone, query, result }, now = Date.now()) {
  const q = clean(query, 80);
  if (!chatId || q.length < 2) return;
  let found = false;
  let inStock;
  try {
    const items = JSON.parse(result).urunler || [];
    found = items.length > 0;
    if (found) inStock = items.some((p) => p.stokta !== false);
  } catch {
    return; // site baglantisi yok ya da cevap okunamadi: rapora girmez
  }
  if (inquiries.some((i) => i.chatId === chatId && lower(i.query) === lower(q) && now - i.ts < HOUR)) return;
  inquiries.push({ ts: now, chatId, name: clean(name, 60), phone: digits(phone).slice(0, 15), query: q, found, inStock });
  inquiries = inquiries.filter((i) => now - i.ts < 35 * DAY).slice(-3000);
  saveData("inquiries.json", inquiries);
}

/** Rakipte daha ucuz bulunan urunu kaydeder. */
export function logPriceGap({ query, ours, rival, site }, now = Date.now()) {
  const a = parseAmount(ours);
  const b = parseAmount(rival);
  if (!(a > 0) || !(b > 0) || b >= a) return;
  priceGaps.push({ ts: now, query: clean(query, 80), ours: a, rival: b, site: clean(site, 60) });
  priceGaps = priceGaps.filter((g) => now - g.ts < 35 * DAY).slice(-500);
  saveData("pricegaps.json", priceGaps);
}

export function buildLostSales(days = 7, now = Date.now()) {
  const span = Math.min(30, Math.max(1, Math.round(Number(days) || 7)));
  const since = now - span * DAY;
  const recent = inquiries.filter((i) => i.ts >= since);
  const orders = getOrders().filter((o) => !o.test);
  const byChat = new Map();
  for (const i of recent) {
    const e = byChat.get(i.chatId) || { name: i.name, phone: i.phone, first: i.ts, last: i.ts, queries: new Set() };
    e.first = Math.min(e.first, i.ts);
    e.last = Math.max(e.last, i.ts);
    if (i.found) e.queries.add(i.query);
    byChat.set(i.chatId, e);
  }
  const lost = [];
  for (const [chatId, e] of byChat) {
    if (!e.queries.size) continue;
    const bought = orders.some(
      (o) => (o.chatId === chatId || (e.phone && last10(o.whatsapp) === last10(e.phone))) && new Date(o.createdAt).getTime() >= e.first - HOUR,
    );
    if (!bought) lost.push({ musteri: e.name, telefon: e.phone, urunler: [...e.queries].slice(0, 4), son: e.last });
  }
  lost.sort((a, b) => b.son - a.son);
  const top = (list) => {
    const counts = new Map();
    for (const i of list) counts.set(lower(i.query), { urun: i.query, kez: (counts.get(lower(i.query))?.kez || 0) + 1 });
    return [...counts.values()].sort((a, b) => b.kez - a.kez).slice(0, 8);
  };
  const gaps = new Map();
  for (const g of priceGaps.filter((p) => p.ts >= since)) gaps.set(lower(g.query), g);
  return {
    gun: span,
    soruldu_alinmadi: lost.slice(0, 15),
    soruldu_alinmadi_toplam: lost.length,
    sitede_yok: top(recent.filter((i) => !i.found)),
    stokta_yok: top(recent.filter((i) => i.found && i.inStock === false)),
    rakipte_ucuz: [...gaps.values()]
      .sort((a, b) => b.ours - b.rival - (a.ours - a.rival))
      .slice(0, 8)
      .map((g) => ({ urun: g.query, bizde: money(g.ours), rakipte: money(g.rival), site: g.site, fark: money(g.ours - g.rival) })),
  };
}

/** Raporun WhatsApp metni. Gosterilecek bir sey yoksa bos doner. */
export function formatLostSales(d) {
  const parts = [];
  if (d.soruldu_alinmadi.length) {
    parts.push(
      `🧾 *Sorup almayanlar (${d.soruldu_alinmadi_toplam})*\n${d.soruldu_alinmadi
        .slice(0, 10)
        .map((l) => `• ${[l.musteri, l.telefon].filter(Boolean).join(" · ") || "müşteri"}: ${l.urunler.join(", ")}`)
        .join("\n")}`,
    );
  }
  if (d.sitede_yok.length) parts.push(`🔍 *Sorulup sitede bulunamayanlar*\n${d.sitede_yok.map((x) => `• ${x.urun} (${x.kez} kez)`).join("\n")}`);
  if (d.stokta_yok.length) parts.push(`📦 *Sorulup stokta olmayanlar*\n${d.stokta_yok.map((x) => `• ${x.urun} (${x.kez} kez)`).join("\n")}`);
  if (d.rakipte_ucuz.length) {
    parts.push(`🏷️ *Rakipte daha ucuz*\n${d.rakipte_ucuz.map((x) => `• ${x.urun}: bizde ${x.bizde}, ${x.site} ${x.rakipte} (fark ${x.fark})`).join("\n")}`);
  }
  return parts.length ? `📉 *Kaçan satış raporu — son ${d.gun} gün*\n\n${parts.join("\n\n")}` : "";
}

export function isLostSalesDue(now = new Date()) {
  const s = getSettings().lostSales;
  const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  return s.enabled && now.getDay() === Number(s.day) && hhmm >= s.time && getState().lastLostSalesDate !== dayKey(now);
}

// ---------- Randevu ----------
const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Bir gunun bos randevu saatleri (calisma saatleri "hours" ayarindan). */
export function appointmentSlots(dateStr, now = Date.now()) {
  const s = getSettings();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || "").trim());
  if (!m) throw new Error("Tarih YYYY-AA-GG biçiminde olmalı");
  const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(day.getTime()) || day.getMonth() !== Number(m[2]) - 1) throw new Error("Geçersiz tarih");
  if (day.getTime() > now + 60 * DAY) throw new Error("En fazla 60 gün sonrasına randevu verilebilir");
  if (!s.hours.days.includes(day.getDay())) return { tarih: m[0], kapali: true, saatler: [], slots: [] };
  const [sh, sm] = s.hours.start.split(":").map(Number);
  const [eh, em] = s.hours.end.split(":").map(Number);
  const step = Math.min(240, Math.max(10, Number(s.appointments.slotMinutes) || 30));
  const perSlot = Math.min(20, Math.max(1, Number(s.appointments.perSlot) || 1));
  const taken = new Map();
  for (const a of getAgenda()) if (a.kind === "randevu" && !a.done) taken.set(a.when, (taken.get(a.when) || 0) + 1);
  const slots = [];
  for (let t = sh * 60 + sm; t + step <= eh * 60 + em; t += step) {
    const when = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(t / 60), t % 60).getTime();
    if (when < now + 30 * MIN || (taken.get(when) || 0) >= perSlot) continue;
    slots.push({ saat: hhmm(t), when });
  }
  return { tarih: m[0], saatler: slots.map((x) => x.saat), slots };
}

/** Randevuyu ajandaya yazar; sahibe 30 dk, musteriye 2 saat once hatirlatma kurar. */
export function bookAppointment({ date, time, topic, chatId, name, phone }, now = Date.now()) {
  const slot = appointmentSlots(date, now).slots.find((x) => x.saat === String(time || "").trim());
  if (!slot) throw new Error("Bu saat dolu ya da çalışma saatleri dışında. Boş saatlere randevu_saatleri ile bak.");
  if (chatId && getAgenda().filter((a) => a.kind === "randevu" && !a.done && a.chatId === chatId).length >= 3) {
    throw new Error("Bu müşterinin zaten üç randevusu var");
  }
  const who = { chatId: chatId || "", name: clean(name, 60), phone: digits(phone).slice(0, 15) };
  const item = addAgenda({ kind: "randevu", when: slot.when, text: clean(topic, 200) || "Servis randevusu", target: "sahip", by: "musteri", ...who });
  const label = fmtDateTime(slot.when);
  if (slot.when - now > 45 * MIN) {
    addAgenda({ kind: "hatirlatma", when: slot.when - 30 * MIN, text: `Randevu 30 dk sonra: ${item.text}`, target: "sahip", by: "sahip", ref: item.id, ...who });
  }
  if (slot.when - now > 3 * HOUR && chatId) {
    addAgenda({
      kind: "hatirlatma",
      when: slot.when - 2 * HOUR,
      text: `Randevu hatırlatması (${label})`,
      target: "musteri",
      message: `Randevunuzu hatırlatırız: ${label}. Görüşmek üzere.`,
      by: "sahip",
      ref: item.id,
      ...who,
    });
  }
  return { ...item, label };
}

/** Saati gecmis randevulari kapatir. */
export function closePastAppointments(now = Date.now()) {
  for (const a of getAgenda()) if (a.kind === "randevu" && !a.done && a.when < now - HOUR) updateAgenda(a.id, { done: true, doneAt: now });
}

// ---------- Memnuniyet sorusu ----------
let feedbacks = loadData("feedback.json", []); // { id, chatId, ref, dueAt, sentAt, answer, comment }

export const getFeedbacks = () => feedbacks;

/** Teslimden birkac gun sonra sorulmak uzere kuyruga alir. Ayni kisiye 30 gunde bir kez sorulur. */
export function scheduleFeedback({ chatId, ref }, now = Date.now()) {
  const s = getSettings().feedback;
  if (!s.enabled || !chatId || chatId.endsWith("@g.us")) return null;
  if (feedbacks.some((f) => f.chatId === chatId && (!f.sentAt || now - f.sentAt < 30 * DAY))) return null;
  const days = Math.min(30, Math.max(0, Number(s.days) || 0));
  const item = { id: uid(), chatId, ref: clean(ref, 80), dueAt: now + days * DAY, sentAt: 0, answer: "", comment: "" };
  feedbacks.push(item);
  feedbacks = feedbacks.slice(-1000);
  saveData("feedback.json", feedbacks);
  return item;
}

export const feedbackDue = (now = Date.now()) => feedbacks.filter((f) => !f.sentAt && f.dueAt <= now);

export function markFeedbackSent(id, now = Date.now(), answer = "") {
  const item = feedbacks.find((f) => f.id === id);
  if (item) {
    item.sentAt = now;
    if (answer) item.answer = answer; // "atlandi": soru gonderilemedi, cevap beklenmez
    saveData("feedback.json", feedbacks);
  }
}

/** Soru gonderilmis ve henuz cevaplanmamis mi? (son 7 gun) */
export const pendingFeedback = (chatId, now = Date.now()) => feedbacks.find((f) => f.chatId === chatId && f.sentAt && !f.answer && now - f.sentAt < 7 * DAY) || null;

export function answerFeedback(id, { happy, comment }) {
  const item = feedbacks.find((f) => f.id === id);
  if (!item) return null;
  item.answer = happy ? "memnun" : "memnun_degil";
  item.comment = clean(comment, 400);
  item.answeredAt = Date.now();
  saveData("feedback.json", feedbacks);
  return item;
}

export const feedbackQuestion = (ref) => `Merhaba 👋 ${ref ? `${ref} ile ilgili ` : ""}memnun kaldınız mı? Görüşünüz bizim için değerli.`;

// ---------- Kampanya ----------
export const PROMO_FOOTER = "\n\n_Kampanya mesajı almak istemezseniz DUR yazın._";
let campaign = loadData("campaign.json", null); // { id, text, queue, sent, failed, startedAt, finishedAt }

export const getCampaign = () => campaign;
export const isCampaignRunning = () => Boolean(campaign && !campaign.finishedAt && campaign.queue.length);
/** Kampanya mesaji almayi kabul eden musteriler. */
export const promoAudience = () =>
  Object.entries(getChats())
    .filter(([id, c]) => c.promo === true && !id.endsWith("@g.us"))
    .map(([id]) => id);
export const promoSentToday = (now = new Date()) => (getState().promoDay?.date === dayKey(now) ? getState().promoDay.count : 0);
export const promoDailyMax = () => Math.min(200, Math.max(1, Number(getSettings().promo.dailyMax) || 30));

export function startCampaign(text) {
  const body = String(text || "").trim().slice(0, 800);
  if (body.length < 5) throw new Error("Kampanya mesajı çok kısa");
  if (isCampaignRunning()) throw new Error("Devam eden bir kampanya var; önce onu durdur.");
  const queue = promoAudience();
  if (!queue.length) throw new Error("Kampanya mesajı almayı kabul eden müşteri yok.");
  campaign = { id: uid(), text: body, queue, total: queue.length, sent: 0, failed: 0, startedAt: Date.now(), finishedAt: 0 };
  saveData("campaign.json", campaign);
  return campaign;
}

export function cancelCampaign() {
  if (!isCampaignRunning()) return false;
  campaign.queue = [];
  campaign.finishedAt = Date.now();
  campaign.cancelled = true;
  saveData("campaign.json", campaign);
  return true;
}

/** Siradaki alici: gunluk sinir dolduysa ya da saat 10-20 disindaysa null. */
export function nextCampaignTarget(now = new Date()) {
  if (!isCampaignRunning()) return null;
  const hour = now.getHours();
  if (hour < 10 || hour >= 20 || promoSentToday(now) >= promoDailyMax()) return null;
  // Izni sonradan kapatanlar atlanir
  while (campaign.queue.length && getChats()[campaign.queue[0]]?.promo !== true) campaign.queue.shift();
  if (!campaign.queue.length) {
    campaign.finishedAt = now.getTime();
    saveData("campaign.json", campaign);
    return null;
  }
  return { chatId: campaign.queue[0], text: campaign.text + PROMO_FOOTER };
}

export function markCampaignSent(chatId, ok, now = new Date()) {
  if (!campaign) return;
  campaign.queue = campaign.queue.filter((id) => id !== chatId);
  if (ok) campaign.sent++;
  else campaign.failed++;
  if (!campaign.queue.length) campaign.finishedAt = now.getTime();
  saveData("campaign.json", campaign);
  if (ok) setState({ promoDay: { date: dayKey(now), count: promoSentToday(now) + 1 } });
}

/** Musterinin "DUR" yazmasi: kampanya iznini kapatma istegi mi? */
export const isStopWord = (text) => /^(dur|stop|durdur|iptal|çık|cik|istemiyorum)[.! ]*$/i.test(String(text || "").trim());

// ---------- Yedek ----------
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}_\d{4}(-[a-z-]{1,24})?$/;
const SKIP_FILES = new Set(["sessions.json"]); // oturumlar yedege girmez
const dataFiles = (dir) => fs.readdirSync(dir).filter((f) => /^[a-z-]+\.json$/.test(f) && !SKIP_FILES.has(f));

export function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs
    .readdirSync(BACKUP_DIR)
    .filter((name) => BACKUP_NAME.test(name))
    .map((name) => {
      const dir = path.join(BACKUP_DIR, name);
      const files = dataFiles(dir);
      return { name, files: files.length, bytes: files.reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0) };
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1));
}

/** Butun veri dosyalarini (ayarlar, siparisler, sohbetler...) tarihli bir klasore kopyalar; eskileri siler. */
export function createBackup(label = "", now = new Date(), { protect = "" } = {}) {
  flushSaves();
  const pad = (n) => String(n).padStart(2, "0");
  const tag = String(label || "").toLowerCase().replace(/[^a-z-]/g, "").slice(0, 24);
  const name = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${tag ? `-${tag}` : ""}`;
  const dir = path.join(BACKUP_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  const files = dataFiles(DATA_DIR);
  for (const f of files) fs.copyFileSync(path.join(DATA_DIR, f), path.join(dir, f));
  const keep = Math.min(60, Math.max(1, Number(getSettings().backup.keep) || 7));
  // Yeni alinan ve (geri yuklenmek uzere olan) korunan yedek silinmez; kalanlardan en yenileri saklanir
  const others = listBackups().filter((b) => b.name !== name && b.name !== protect);
  for (const old of others.slice(Math.max(0, keep - 1))) fs.rmSync(path.join(BACKUP_DIR, old.name), { recursive: true, force: true });
  return { name, files: files.length };
}

export function isBackupDue(now = new Date()) {
  return getSettings().backup.enabled && now.getHours() >= 3 && getState().lastBackupDate !== dayKey(now);
}

/** Yedegi geri yukler. Once o anki durumun yedegi alinir; cagiran programi yeniden baslatmalidir. */
export function restoreBackup(name) {
  if (!BACKUP_NAME.test(String(name))) throw new Error("Geçersiz yedek adı");
  const dir = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(dir)) throw new Error("Yedek bulunamadı");
  const files = dataFiles(dir);
  if (!files.includes("settings.json")) throw new Error("Yedek eksik görünüyor");
  createBackup("geri-yukleme-oncesi", new Date(), { protect: name });
  flushSaves();
  freezeWrites();
  for (const f of files) fs.copyFileSync(path.join(dir, f), path.join(DATA_DIR, f));
  return { name, files: files.length };
}

/** Yedegin indirilebilir dokumu: gizli anahtarlar ve calisan sifreleri cikarilir. */
export function exportBackup(name) {
  if (!BACKUP_NAME.test(String(name))) throw new Error("Geçersiz yedek adı");
  const dir = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(dir)) throw new Error("Yedek bulunamadı");
  const out = {};
  for (const f of dataFiles(dir)) {
    try {
      out[f] = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    } catch {
      /* bozuk dosya atlanir */
    }
  }
  const s = out["settings.json"];
  if (s) {
    if (s.ai) s.ai = { ...s.ai, apiKey: "", geminiKey: "" };
    if (s.site) s.site = { ...s.site, wcSecret: "" };
    if (s.voice) s.voice = { ...s.voice, apiKey: "" };
    s.staff = [];
  }
  return out;
}
