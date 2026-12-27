// Ek ozellikler: calisma saatleri, sesli mesaji yaziya cevirme, gunluk ozet, Excel (CSV) aktarimi.
import { getSettings, getOrders, getState, getChats, getAgenda, dayKey } from "./store.js";
import { cargoText } from "./office.js";

// ---------- Calisma saatleri ----------
const toMinutes = (time) => {
  const [h, m] = String(time || "").split(":").map((n) => parseInt(n, 10) || 0);
  return h * 60 + m;
};

/** Mesai kontrolu kapaliysa her zaman true. Gece yarisini asan araliklar (22:00-06:00) desteklenir. */
export function isWithinHours(date = new Date()) {
  const h = getSettings().hours;
  if (!h.enabled) return true;
  if (!Array.isArray(h.days) || !h.days.includes(date.getDay())) return false;
  const now = date.getHours() * 60 + date.getMinutes();
  const start = toMinutes(h.start);
  const end = toMinutes(h.end);
  return start <= end ? now >= start && now < end : now >= start || now < end;
}

// ---------- Sesli mesaji yaziya cevirme (OpenAI uyumlu ses API'si) ----------
export const VOICE_PROVIDERS = {
  groq: { label: "Groq (Whisper)", url: "https://api.groq.com/openai/v1/audio/transcriptions", model: "whisper-large-v3-turbo" },
  openai: { label: "OpenAI (Whisper)", url: "https://api.openai.com/v1/audio/transcriptions", model: "whisper-1" },
};
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

/** Ayar kapaliysa veya anahtar yoksa null doner. */
export async function transcribe(buffer, mime) {
  const voice = getSettings().voice;
  if (!voice.enabled || !voice.apiKey) return null;
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error("Ses dosyası çok büyük");
  const provider = VOICE_PROVIDERS[voice.provider] || VOICE_PROVIDERS.groq;
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: (mime || "audio/ogg").split(";")[0] }), "sesli-mesaj.ogg");
  form.append("model", provider.model);
  const res = await fetch(process.env.VOICE_API_URL || provider.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${voice.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`Ses servisi HTTP ${res.status}`);
  const data = await res.json();
  return String(data.text || "").trim() || null;
}

// ---------- Gunluk ozet ----------
export function buildDailySummary(date = new Date()) {
  const day = dayKey(date);
  const orders = getOrders().filter((o) => !o.test && dayKey(new Date(o.createdAt)) === day);
  const stats = { replies: 0, handoffs: 0, customers: [], ...getState().stats[day] };
  const lines = [
    `📊 *Günlük özet — ${date.toLocaleDateString("tr-TR")}*`,
    `💬 Yazan müşteri: ${stats.customers.length}`,
    `🤖 Botun verdiği cevap: ${stats.replies}`,
    `🙋 Yetkiliye aktarılan: ${stats.handoffs}`,
    `🛎️ Yeni kayıt: ${orders.length}`,
  ];
  for (const o of orders.slice(0, 15)) {
    lines.push(`• #${o.no} ${o.customerName || "-"} — ${o.items.map((i) => `${i.qty} x ${i.name}`).join(", ")}${o.total ? ` (${o.total})` : ""}`);
  }
  if (orders.length > 15) lines.push(`… ve ${orders.length - 15} kayıt daha (panelde).`);
  const waiting = getOrders().filter((o) => !o.test && o.status === "yeni").length;
  if (waiting) lines.push(`⏳ Onay bekleyen toplam kayıt: ${waiting}`);
  return lines.join("\n");
}

/** Bugunku ozetin gonderilme saati geldi mi (ve henuz gonderilmedi mi)? */
export function isSummaryDue(date = new Date()) {
  const s = getSettings().dailySummary;
  if (!s.enabled || getState().lastSummaryDate === dayKey(date)) return false;
  return date.getHours() * 60 + date.getMinutes() >= toMinutes(s.time);
}

// ---------- Excel icin CSV ----------
const STATUS_LABEL = { yeni: "Yeni", onaylandi: "Onaylandı", tamamlandi: "Tamamlandı", iptal: "İptal" };

/** Turkce Excel'in dogrudan actigi bicim: UTF-8 BOM + noktali virgul ayirici. */
export function ordersToCsv(orders) {
  const cell = (value) => {
    let text = String(value ?? "");
    // Excel formul enjeksiyonuna karsi; telefon numarasi gibi yalnizca rakamdan olusanlar oldugu gibi kalir
    if (/^[=+\-@\t\r]/.test(text) && !/^\+?\d[\d\s()-]*$/.test(text)) text = "'" + text;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const header = ["No", "Tarih", "Tür", "Durum", "Müşteri", "Telefon", "Adres", "Kalemler", "Toplam", "Ödeme", "Not", "Kargo takip", "Site sipariş no", "Test"];
  const rows = orders.map((o) => [
    o.no,
    new Date(o.createdAt).toLocaleString("tr-TR"),
    o.type,
    STATUS_LABEL[o.status] || o.status,
    o.customerName,
    o.phone || o.whatsapp,
    o.address,
    (o.items || []).map((i) => `${i.qty} x ${i.name}${i.unitPrice ? ` (${i.unitPrice})` : ""}`).join(" | "),
    o.total,
    o.payment,
    o.note,
    o.tracking,
    o.siteOrderNumber,
    o.test ? "Evet" : "",
  ]);
  return "\uFEFF" + [header, ...rows].map((r) => r.map(cell).join(";")).join("\r\n") + "\r\n";
}

// ---------- Musteriye siparis durumu mesaji ----------
/** kind: onaylandi | tamamlandi | iptal | kargo | odeme. Haber verilmeyecek durumlarda null. */
export function statusMessage(order, kind) {
  const title = `${order.type || "Kayıt"} #${order.no}`;
  switch (kind) {
    case "onaylandi":
      return `✅ ${title} onaylandı.`;
    case "tamamlandi":
      return `🎉 ${title} tamamlandı. Bizi tercih ettiğiniz için teşekkür ederiz!`;
    case "iptal":
      return `${title} iptal edildi. Bir sorunuz varsa buradan yazabilirsiniz.`;
    case "kargo":
      // Kargo firmasi biliniyorsa firma, takip numarasi ve (varsa) takip linki birlikte gider
      if (!order.tracking) return null;
      return order.carrier ? `🚚 ${title} kargoya verildi: ${cargoText(order)}` : `🚚 ${title} için kargo/teslimat bilgisi: ${order.tracking}`;
    case "odeme":
      return `💳 ${title} için ödemeniz alındı. Teşekkür ederiz!`;
    default:
      return null;
  }
}

/** Siparisin ait oldugu WhatsApp sohbeti (yoksa null). */
export function orderChatId(order) {
  if (/@(s\.whatsapp\.net|lid)$/.test(order.chatId || "")) return order.chatId;
  const digits = String(order.whatsapp || "").replace(/\D/g, "");
  return digits.length >= 10 ? `${digits}@s.whatsapp.net` : null;
}

// ---------- Takip mesaji: urun sorup siparis vermeyen musteriye bir kez donulur ----------
const FOLLOW_UP_MAX_AGE_MS = 72 * 60 * 60 * 1000;

/** Takip mesaji zamani gelen sohbetlerin kimlikleri (en eski once). chats: { id: { interestTs, lastTs, botOff } } */
export function followUpDue(chats, now = Date.now()) {
  const f = getSettings().followUp;
  if (!f.enabled) return [];
  const wait = Math.min(72, Math.max(1, Number(f.hours) || 24)) * 60 * 60 * 1000;
  return Object.entries(chats)
    .filter(([, c]) => c.interestTs && !c.botOff && now - (c.lastTs || 0) >= wait && now - c.interestTs <= FOLLOW_UP_MAX_AGE_MS)
    .sort((a, b) => a[1].interestTs - b[1].interestTs)
    .map(([id]) => id);
}

// ---------- Senden ogrenme: sahibin elle verdigi cevap, onceki musteri sorusuyla eslestirilir ----------
/** Kaydetmeye deger bir soru-cevap ciftiyse { q, a } doner, degilse null. */
export function learnablePair(previous, reply) {
  if (!previous || previous.role !== "user") return null;
  const q = String(previous.text || "").trim();
  const a = String(reply || "").trim();
  if (q.length < 6 || a.length < 3 || q.length > 500 || a.length > 800) return null;
  if (q.startsWith("[") || a.startsWith("[")) return null; // fotograf, ses vb. yer tutuculari
  return { q, a };
}

// ---------- Ajanda ----------
const MAX_AHEAD_MS = 90 * 24 * 60 * 60 * 1000;

export const DEFAULT_REMIND_MS = 60 * 60 * 1000;

/**
 * "2026-12-26T15:00" bicimindeki yerel zamani milisaniyeye cevirir; gecersiz, gecmis ya da 90 gunden uzaksa hata firlatir.
 * Bos deger: bir saat sonra. Yalnizca "15:00": bugun o saat.
 */
export function parseWhen(value, now = Date.now()) {
  const text = String(value ?? "").trim();
  // Zaman verilmediyse is gun icindedir: bir saat sonra hatirlatilir
  if (!text) return now + DEFAULT_REMIND_MS;
  // Yalnizca saat verildiyse bugunun o saati (gecmisse yarin)
  const timeOnly = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/.exec(text);
  if (timeOnly) {
    const date = new Date(now);
    date.setHours(Number(timeOnly[1]), Number(timeOnly[2]), 0, 0);
    return date.getTime() > now ? date.getTime() : date.getTime() + 24 * 60 * 60 * 1000;
  }
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(text)) throw new Error("Zaman YYYY-AA-GGTSS:DD biçiminde olmalı, örn. 2026-12-26T15:00");
  const ms = new Date(text.replace(" ", "T")).getTime();
  if (Number.isNaN(ms)) throw new Error("Geçersiz tarih/saat");
  if (ms <= now) throw new Error("Zaman geçmişte; ileri bir tarih/saat ver");
  if (ms - now > MAX_AHEAD_MS) throw new Error("En fazla 90 gün sonrasına hatırlatma kurulabilir");
  return ms;
}

export const formatWhen = (ms) => new Date(ms).toLocaleString("tr-TR", { weekday: "short", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

/** Zamani gelmis, tamamlanmamis hatirlatmalar (en eski once). */
export function agendaDue(items, now = Date.now()) {
  return items.filter((a) => a.kind === "hatirlatma" && !a.done && a.when <= now).sort((a, b) => a.when - b.when);
}

/** Sahibe sabah ajandasi: bugunun hatirlatmalari ve bekleyen isler. */
export function buildMorningBrief(agenda, date = new Date()) {
  const day = dayKey(date);
  const today = agenda.filter((a) => a.kind === "hatirlatma" && !a.done && dayKey(new Date(a.when)) === day).sort((a, b) => a.when - b.when);
  const waiting = agenda.filter((a) => a.kind === "bekleme" && !a.done);
  const orders = getOrders().filter((o) => !o.test);
  const fresh = orders.filter((o) => o.status === "yeni");
  const payments = orders.filter((o) => o.paymentReported && !o.paid && o.status !== "iptal");
  const lines = [`☀️ *Günaydın — ${date.toLocaleDateString("tr-TR", { weekday: "long", day: "numeric", month: "long" })}*`];
  lines.push(today.length ? `⏰ Bugünkü hatırlatmalar:\n${today.map((a) => `• ${new Date(a.when).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })} ${a.text}${a.name ? ` (${a.name})` : ""}`).join("\n")}` : "⏰ Bugün için hatırlatma yok.");
  if (fresh.length) lines.push(`🧾 Onay bekleyen kayıt: ${fresh.length} (${fresh.slice(0, 5).map((o) => `#${o.no}`).join(", ")})`);
  if (payments.length) lines.push(`💸 Kontrol bekleyen ödeme bildirimi: ${payments.length} (${payments.slice(0, 5).map((o) => `#${o.no}`).join(", ")})`);
  if (waiting.length) lines.push(`🔔 Ürün bekleyen müşteri: ${waiting.length} (${[...new Set(waiting.map((a) => a.product))].slice(0, 5).join(", ")})`);
  return lines.join("\n");
}

export function isBriefDue(date = new Date()) {
  const b = getSettings().morningBrief;
  if (!b.enabled || getState().lastBriefDate === dayKey(date)) return false;
  const minutes = date.getHours() * 60 + date.getMinutes();
  return minutes >= toMinutes(b.time) && minutes < toMinutes(b.time) + 180; // bot gec acildiysa ogleden sonra gonderme
}

// ---------- Insan gibi yazma ----------
/** Uzun cevabi en fazla uc WhatsApp mesajina boler (bos satirlardan); kisa cevap tek parca kalir. */
export function splitReply(text, maxParts = 3) {
  const clean = String(text || "").trim();
  const blocks = clean.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  if (blocks.length < 2 || clean.length < 160) return [clean];
  const parts = [];
  for (const block of blocks) {
    const last = parts.at(-1);
    // Cok kisa parcalar ve liste devamlari bir oncekine eklenir
    if (last !== undefined && (last.length < 60 || block.length < 40 || /^[-•*\d]/.test(block))) parts[parts.length - 1] = `${last}\n\n${block}`;
    else parts.push(block);
  }
  while (parts.length > maxParts) {
    const tail = parts.pop();
    parts[parts.length - 1] += `\n\n${tail}`;
  }
  return parts;
}

/** Mesaj uzunluguna gore "yaziyor..." suresi (ms). */
export const typingDelay = (text) => Math.min(6500, Math.max(1200, 500 + String(text || "").length * 30));

// ---------- Izinli kisiler: bot yalnizca izin verilen numaralara cevap verir ----------
const tail10 = (value) => String(value || "").replace(/\D/g, "").slice(-10);

/** "905331234567 Ahmet" satirlarini (virgul/noktali virgul de ayirir) [{ number, name }] listesine cevirir. */
export function parseAllowList(text) {
  const seen = new Set();
  const out = [];
  for (const entry of String(text || "").split(/[\n,;]+/)) {
    const match = /\+?\d[\d\s().-]{5,}\d/.exec(entry);
    if (!match) continue;
    const number = match[0].replace(/\D/g, "");
    if (number.length < 7 || seen.has(tail10(number))) continue;
    seen.add(tail10(number));
    out.push({ number, name: entry.replace(match[0], " ").replace(/\s+/g, " ").trim().slice(0, 40) });
  }
  return out;
}

export const formatAllowList = (list) => list.map((p) => (p.name ? `${p.number} ${p.name}` : p.number)).join("\n");

export function isAllowedNumber(phone, text = getSettings().allowNumbers) {
  const tail = tail10(phone);
  return tail.length >= 7 && parseAllowList(text).some((p) => tail10(p.number) === tail);
}

// ---------- Bekleyen siparisi sahibine hatirlatma ----------
const ORDER_REMIND_MAX = 3; // bir kayit en fazla uc kez hatirlatilir
const ORDER_REMIND_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Hala "yeni" durumunda bekleyen ve hatirlatma zamani gelen kayitlar. */
export function ordersToRemind(orders, now = Date.now()) {
  const r = getSettings().orderReminder;
  if (!r.enabled) return [];
  const wait = Math.min(48, Math.max(1, Number(r.hours) || 3)) * 60 * 60 * 1000;
  return orders.filter((o) => {
    if (o.test || o.status !== "yeni" || (o.remindCount || 0) >= ORDER_REMIND_MAX) return false;
    const created = new Date(o.createdAt).getTime();
    return now - created <= ORDER_REMIND_MAX_AGE_MS && now - (o.remindedAt || created) >= wait;
  });
}

const ageText = (ms) => {
  const hours = Math.floor(ms / 3600000);
  return hours >= 24 ? `${Math.floor(hours / 24)} gün ${hours % 24} saat` : hours >= 1 ? `${hours} saat` : `${Math.max(1, Math.floor(ms / 60000))} dk`;
};

export function buildOrderReminder(list, now = Date.now()) {
  const lines = [`⏳ *Onay bekleyen ${list.length} kayıt var*`];
  for (const o of list.slice(0, 10)) {
    lines.push(`• #${o.no} ${o.customerName || "-"} — ${o.items.map((i) => `${i.qty} x ${i.name}`).join(", ")}${o.total ? ` (${o.total})` : ""} · ${ageText(now - new Date(o.createdAt).getTime())} önce`);
  }
  if (list.length > 10) lines.push(`… ve ${list.length - 10} kayıt daha.`);
  lines.push('Onaylamak için: "bot 1005\'i onayla" yaz ya da panelden işaretle.');
  return lines.join("\n");
}

// ---------- Gunluk sunum icin is raporu ----------
/** "45.000 TL", "1.250,50 ₺", "999.90" gibi tutarlari sayiya cevirir; okunamazsa null. */
export function parseMoney(value) {
  const match = /\d[\d.,]*/.exec(String(value ?? ""));
  if (!match) return null;
  let text = match[0].replace(/[.,]+$/, "");
  const comma = text.lastIndexOf(",");
  const dot = text.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) {
    text = comma > dot ? text.replace(/\./g, "").replace(",", ".") : text.replace(/,/g, "");
  } else if (comma >= 0) {
    text = /,\d{3}$/.test(text) && !/,\d{1,2}$/.test(text) ? text.replace(/,/g, "") : text.replace(",", ".");
  } else if (dot >= 0 && (/^\d{1,3}(\.\d{3})+$/.test(text))) {
    text = text.replace(/\./g, "");
  }
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

/** Yapay zekanin sunum olarak anlatacagi veriler: bugun, son 7 gun, bekleyen isler, ajanda. */
export function buildBusinessReport(date = new Date()) {
  const now = date.getTime();
  const day = dayKey(date);
  const DAY = 24 * 60 * 60 * 1000;
  const all = getOrders().filter((o) => !o.test);
  const live = all.filter((o) => o.status !== "iptal");
  const created = (o) => new Date(o.createdAt).getTime();
  const revenue = (list) => Math.round(list.reduce((sum, o) => sum + (parseMoney(o.total) || 0), 0) * 100) / 100;
  const today = live.filter((o) => dayKey(new Date(o.createdAt)) === day);
  const week = live.filter((o) => now - created(o) < 7 * DAY);
  const prevWeek = live.filter((o) => now - created(o) >= 7 * DAY && now - created(o) < 14 * DAY);
  const stats = { replies: 0, handoffs: 0, customers: [], queries: {}, ...getState().stats[day] };
  const chats = Object.values(getChats());
  const agenda = getAgenda().filter((a) => !a.done);
  const waitCounts = {};
  for (const a of agenda.filter((x) => x.kind === "bekleme")) waitCounts[a.product] = (waitCounts[a.product] || 0) + 1;
  const brief = (o) => ({
    no: o.no,
    musteri: o.customerName || undefined,
    kalemler: o.items.map((i) => `${i.qty} x ${i.name}`).join(", "),
    toplam: o.total || undefined,
  });
  return {
    tarih: date.toLocaleDateString("tr-TR", { weekday: "long", day: "numeric", month: "long", year: "numeric" }),
    bugun: {
      yazan_musteri: stats.customers.length,
      botun_cevabi: stats.replies,
      yetkiliye_aktarilan: stats.handoffs,
      yeni_kayit: today.length,
      ciro_yaklasik: revenue(today),
      kayitlar: today.slice(0, 15).map(brief),
      en_cok_sorulanlar: Object.entries(stats.queries || {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([urun, kez]) => ({ urun, kez })),
    },
    son_7_gun: { kayit: week.length, ciro_yaklasik: revenue(week), onceki_7_gun_kayit: prevWeek.length, onceki_7_gun_ciro: revenue(prevWeek) },
    bekleyen_isler: {
      onay_bekleyen_kayitlar: all.filter((o) => o.status === "yeni").slice(0, 15).map((o) => ({ ...brief(o), bekleme: ageText(now - created(o)) })),
      kontrol_bekleyen_odemeler: live.filter((o) => o.paymentReported && !o.paid).slice(0, 10).map(brief),
      odenmemis_onayli_kayit: live.filter((o) => o.status === "onaylandi" && !o.paid).length,
      cevap_bekleyen_musteriler: chats
        .filter((c) => c.lastRole === "user" && now - (c.lastTs || 0) > 30 * 60 * 1000 && now - (c.lastTs || 0) < 2 * DAY)
        .slice(0, 10)
        .map((c) => ({ musteri: c.name || c.phone, son_mesaj: String(c.lastText || "").slice(0, 80), bekleme: ageText(now - c.lastTs) })),
    },
    ajanda_gelecek_24_saat: agenda
      .filter((a) => a.kind === "hatirlatma" && a.when - now < DAY)
      .sort((a, b) => a.when - b.when)
      .slice(0, 10)
      .map((a) => ({ zaman: formatWhen(a.when), konu: a.text, musteri: a.name || undefined })),
    urun_bekleyen_musteriler: Object.entries(waitCounts).map(([urun, kisi]) => ({ urun, kisi })).slice(0, 10),
  };
}

// ---------- Fiyat sorusunda rakip karsilastirmasi (sahibe gonderilir) ----------
/** Aramayla en ilgili urunler: adinda arama kelimelerinden en cok gecenler. */
export function pickRelevant(items, query, max = 3) {
  const words = String(query || "").toLocaleLowerCase("tr").split(/\s+/).filter((w) => w.length >= 2);
  return (items || [])
    .map((item, index) => {
      const name = String(item?.ad || "").toLocaleLowerCase("tr");
      return { item, index, score: words.filter((w) => name.includes(w)).length };
    })
    .filter((x) => x.item?.ad && (x.score > 0 || !words.length))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, max)
    .map((x) => x.item);
}

const priceLine = (p) => {
  const price = p.fiyat === null || p.fiyat === undefined || p.fiyat === "" ? "fiyat yok" : `${p.fiyat}${p.para_birimi ? ` ${p.para_birimi}` : ""}`;
  return `• ${String(p.ad).slice(0, 70)} — ${price}${p.stokta === false ? " (stok yok)" : ""}`;
};

/**
 * Sahibe gidecek "burada bu kadar, surada bu kadar" mesaji. Rakiplerde hicbir sey bulunamadiysa null.
 * own: urun_ara sonucu (JSON metni), rivals: searchCompetitors sonucu, nearby: internet aramasi ozeti (varsa)
 */
export function formatPriceComparison({ query, own, rivals = [], nearby = "", customer = "", location = "" }) {
  const rivalBlocks = [];
  let anyRival = false;
  for (const r of rivals) {
    const picked = pickRelevant(r.urunler, query);
    if (picked.length) {
      anyRival = true;
      rivalBlocks.push(`🏷️ *${r.site}*\n${picked.map(priceLine).join("\n")}${picked[0].link ? `\n${picked[0].link}` : ""}`);
    } else if (r.hata) rivalBlocks.push(`🏷️ *${r.site}*: siteye ulaşılamadı`);
    else rivalBlocks.push(`🏷️ *${r.site}*: eşleşen ürün bulunamadı`);
  }
  const near = String(nearby || "").trim();
  if (!anyRival && !near) return null;
  let ownData = {};
  try {
    ownData = JSON.parse(own);
  } catch {
    /* kendi site sonucu okunamadi */
  }
  const mine = pickRelevant(ownData.urunler, query);
  const lines = [`🔎 *Fiyat sorusu: ${String(query).slice(0, 80)}*`];
  if (customer) lines.push(`👤 ${customer}`);
  lines.push(`🏪 *Bizde*\n${mine.length ? mine.map(priceLine).join("\n") : "• Sitemizde eşleşen ürün bulunamadı"}`);
  lines.push(...rivalBlocks);
  if (near) lines.push(`📍 *Yakındaki mağazalar${location ? ` (${location})` : ""} — internet araması*\n${near.slice(0, 900)}`);
  lines.push("_Ürünlerin aynı model olduğunu linkten kontrol et._");
  return lines.join("\n\n");
}

// ---------- Ozel yazismalar ve uyku modu ----------
export const SLEEP_MAX_MS = 10 * 60 * 60 * 1000; // "uyandim" denmezse uyku modu on saat sonra kendiliginden biter

/** Sahibinden nasil soz edilecegi: ayardaki ad ("Mustafa Bey"); yazilmamissa genel bir ifade. */
export const ownerTitle = (settings = getSettings()) => String(settings.ownerName || "").trim() || "İşletme sahibi";

/** Ozel yazismalarda mesajin basina eklenen, botun yazdigini gosteren satir. */
export function botLabel(settings = getSettings()) {
  const name = String(settings.ownerName || "").trim();
  return `🤖 _Bot yazıyor${name ? ` (${name} adına)` : ""}_`;
}

/** Modelin ozel yazisma isareti ([ÖZEL]) ve kendi yazdigi bot etiketi ayiklanir. */
export function stripPersonalMark(text) {
  const raw = String(text || "");
  const personal = /\[\s*[ÖO]ZEL\s*\]/iu.test(raw);
  const clean = raw
    .replace(/\[\s*[ÖO]ZEL\s*\]/giu, "")
    .replace(/^\s*🤖\s*_?Bot yazıyor[^\n]*\n+/iu, "")
    .trim();
  return { text: clean, personal };
}

/** Sahibinin "uyuyorum" / "uyandim" bildirimi: "uyu" | "uyan" | null. Uzun cumleler yapay zekaya birakilir. */
export function parseSleepCommand(text) {
  const t = String(text || "").toLocaleLowerCase("tr").replace(/[.!…,?]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.length > 60) return null;
  if (/^(ben |şimdi |artık )*(uyuyorum|uyuyacağım|uyucam|yatıyorum|yatacağım|uyumaya gidiyorum|yatmaya gidiyorum|iyi geceler)( |$)/u.test(t)) return "uyu";
  if (/^(ben |şimdi )*(uyandım|kalktım|günaydın|uyanığım)( |$)/u.test(t)) return "uyan";
  return null;
}

/** Uyku modu aciksa kaydini, degilse (ya da suresi dolduysa) null doner. */
export function activeSleep(state = getState(), now = Date.now()) {
  const s = state.sleep;
  return s && s.since && now < (s.until || 0) ? s : null;
}

/** Uyku sirasinda yazan ya da arayan kisiyi kayda ekler; yeni uyku kaydini doner. */
export function noteSleepContact(sleep, { id, name = "", phone = "", text = "", call = false }, now = Date.now()) {
  const contacts = { ...(sleep.contacts || {}) };
  if (!contacts[id] && Object.keys(contacts).length >= 100) return sleep;
  const prev = contacts[id] || { name: "", phone: "", messages: 0, calls: 0, last: "", told: false };
  contacts[id] = {
    ...prev,
    name: name || prev.name,
    phone: phone || prev.phone,
    messages: prev.messages + (call ? 0 : 1),
    calls: prev.calls + (call ? 1 : 0),
    last: call ? prev.last : String(text).replace(/\s+/g, " ").trim().slice(0, 120),
    ts: now,
  };
  return { ...sleep, contacts };
}

/** Sahibi uyaninca gonderilen rapor: uyurken kimler yazdi, kimler aradi. */
export function buildWakeReport(sleep, now = Date.now()) {
  const hm = (ts) => new Date(ts).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
  const list = Object.values(sleep?.contacts || {}).sort((a, b) => a.ts - b.ts);
  const head = `☀️ *Günaydın efendim.* Uyku modu kapandı (${hm(sleep.since)} – ${hm(now)}).`;
  if (!list.length) return `${head}\nSiz uyurken yazan ya da arayan olmadı.`;
  const writers = list.filter((c) => c.messages).length;
  const callers = list.filter((c) => c.calls).length;
  const counts = [writers && `${writers} kişi yazdı`, callers && `${callers} kişi aradı`].filter(Boolean).join(", ");
  const lines = list.map((c) => {
    const who = [c.name, c.phone && `+${c.phone}`].filter(Boolean).join(" · ") || "Bilinmeyen numara";
    const what = [c.calls && `📞 ${c.calls} arama`, c.messages && `💬 ${c.messages} mesaj`].filter(Boolean).join(", ");
    return `• *${who}*: ${what}${c.last ? `\n  "${c.last}"` : ""}`;
  });
  return `${head}\nSiz uyurken ${counts}:\n\n${lines.join("\n")}`;
}
