// Ek ozellikler: calisma saatleri, sesli mesaji yaziya cevirme, gunluk ozet, Excel (CSV) aktarimi.
import { getSettings, getOrders, getState, dayKey } from "./store.js";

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
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text; // Excel formul enjeksiyonuna karsi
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
      return order.tracking ? `🚚 ${title} için kargo/teslimat bilgisi: ${order.tracking}` : null;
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

/** "2026-12-26T15:00" bicimindeki yerel zamani milisaniyeye cevirir; gecersiz, gecmis ya da 90 gunden uzaksa hata firlatir. */
export function parseWhen(value, now = Date.now()) {
  const text = String(value || "").trim();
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
