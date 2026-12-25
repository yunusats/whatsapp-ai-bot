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
