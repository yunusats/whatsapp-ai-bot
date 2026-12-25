// WhatsApp baglantisi (QR ile, Baileys) ve gelen mesajlarin AI'a yonlendirilmesi.
import fs from "node:fs";
import path from "node:path";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  normalizeMessageContent,
  isJidGroup,
  isJidBroadcast,
  isJidNewsletter,
  isPnUser,
} from "baileys";
import pino from "pino";
import QRCode from "qrcode";
import { DATA_DIR, getSettings, appendHistory } from "./store.js";
import { generateReply } from "./ai.js";

const AUTH_DIR = path.join(DATA_DIR, "auth");
const DEBOUNCE_MS = 3000; // art arda gelen mesajlari tek cevapta topla
const MAX_AGE_MS = 30 * 60 * 1000; // bundan eski mesajlara cevap verme
const ERROR_NOTIFY_GAP_MS = 30 * 60 * 1000;

const state = { connection: "baslatiliyor", qr: null, me: null };
const logs = [];
let sock = null;
let generation = 0;
let lastErrorNotify = 0;

const chats = new Map(); // jid -> { timer, running, dirty, pausedUntil, meta }
const botSending = new Set(); // su an bot tarafindan mesaj gonderilen sohbetler
const sentIds = new Set(); // botun gonderdigi mesaj kimlikleri

export function log(text, level = "info") {
  logs.unshift({ ts: Date.now(), level, text });
  if (logs.length > 150) logs.length = 150;
  console.log(`[${new Date().toLocaleTimeString("tr-TR")}] ${text}`);
}

export const getStatus = () => ({ ...state, logs: logs.slice(0, 60) });

const digits = (value) => String(value || "").replace(/\D/g, "");
const phoneOf = (jid) => (isPnUser(jid) ? digits(jid.split("@")[0].split(":")[0]) : "");

function chatOf(jid) {
  let c = chats.get(jid);
  if (!c) chats.set(jid, (c = { timer: null, running: false, dirty: false, pausedUntil: 0, meta: {} }));
  return c;
}

async function sendText(jid, text) {
  if (!sock || state.connection !== "bagli") throw new Error("WhatsApp bağlı değil");
  botSending.add(jid);
  try {
    const sent = await sock.sendMessage(jid, { text });
    if (sent?.key?.id) {
      sentIds.add(sent.key.id);
      if (sentIds.size > 2000) sentIds.delete(sentIds.values().next().value);
    }
    return sent;
  } finally {
    setTimeout(() => botSending.delete(jid), 1500);
  }
}

export async function sendToOwner(text) {
  const s = getSettings();
  const number = digits(s.ownerNumber);
  if (!s.notifyOwner || !number) return false;
  try {
    await sendText(`${number}@s.whatsapp.net`, text);
    return true;
  } catch (err) {
    log(`Sahibe bildirim gönderilemedi: ${err.message}`, "error");
    return false;
  }
}

export function formatOrder(order) {
  const lines = [
    `🛎️ *Yeni ${order.type || "kayıt"} #${order.no}*${order.test ? " (TEST)" : ""}`,
    `👤 ${order.customerName || "-"}`,
    `📞 ${order.phone || order.whatsapp || "-"}`,
  ];
  if (order.address) lines.push(`📍 ${order.address}`);
  lines.push("", ...order.items.map((i) => `• ${i.qty} x ${i.name}${i.unitPrice ? ` (${i.unitPrice})` : ""}`));
  if (order.total) lines.push("", `💰 Toplam: ${order.total}`);
  if (order.payment) lines.push(`💳 Ödeme: ${order.payment}`);
  if (order.note) lines.push(`📝 ${order.note}`);
  return lines.join("\n");
}

function extractText(message) {
  const m = normalizeMessageContent(message);
  if (!m) return null;
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return m.imageMessage.caption || "[Müşteri bir fotoğraf gönderdi; fotoğraf görüntülenemiyor]";
  if (m.videoMessage) return m.videoMessage.caption || "[Müşteri bir video gönderdi; video görüntülenemiyor]";
  if (m.audioMessage) return "[Müşteri sesli mesaj gönderdi; ses dinlenemiyor, yazılı mesaj istenmeli]";
  if (m.documentMessage) return `[Müşteri bir belge gönderdi: ${m.documentMessage.fileName || "dosya"}; içerik okunamıyor]`;
  if (m.locationMessage) {
    const { degreesLatitude: lat, degreesLongitude: lng } = m.locationMessage;
    return `[Müşteri konum gönderdi: https://maps.google.com/?q=${lat},${lng}]`;
  }
  if (m.contactMessage) return `[Müşteri bir kişi kartı gönderdi: ${m.contactMessage.displayName || ""}]`;
  if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText;
  if (m.listResponseMessage?.title) return m.listResponseMessage.title;
  return null; // tepki, sistem mesaji vb.
}

async function runChat(jid) {
  const c = chatOf(jid);
  if (c.running) {
    c.dirty = true;
    return;
  }
  c.running = true;
  try {
    do {
      c.dirty = false;
      if (!getSettings().botEnabled || Date.now() < c.pausedUntil) return;
      sock?.sendPresenceUpdate("composing", jid).catch(() => {});

      const result = await generateReply({
        chatId: jid,
        customerPhone: c.meta.phone,
        customerName: c.meta.name,
        onOrder: async (order) => {
          log(`Yeni ${order.type} #${order.no} — ${order.customerName}`);
          await sendToOwner(formatOrder(order));
        },
        onHandoff: async ({ reason, summary }) => {
          log(`Yetkiliye aktarıldı (${c.meta.phone || jid}): ${reason}`);
          await sendToOwner(
            `🙋 *Müşteri yetkili bekliyor*\n📞 ${c.meta.phone || jid}${c.meta.name ? ` (${c.meta.name})` : ""}\nSebep: ${reason}${summary ? `\nÖzet: ${summary}` : ""}`,
          );
        },
      });

      if (result.error) {
        log(`Cevap üretilemedi (${c.meta.phone || jid}): ${result.error}`, "error");
        if (Date.now() - lastErrorNotify > ERROR_NOTIFY_GAP_MS) {
          lastErrorNotify = Date.now();
          await sendToOwner(`⚠️ Bot bir müşteriye cevap veremedi (${c.meta.phone || jid}).\nHata: ${result.error}`);
        }
        continue;
      }
      // Uretim sirasinda yetkili devreye girdiyse veya bot kapatildiysa gonderme
      if (!getSettings().botEnabled || Date.now() < c.pausedUntil) return;
      await sendText(jid, result.text);
      appendHistory(jid, "assistant", result.text);
      log(`Cevaplandı: ${c.meta.phone || jid}`);
    } while (c.dirty);
  } catch (err) {
    log(`Sohbet işlenemedi (${jid}): ${err.message}`, "error");
  } finally {
    c.running = false;
    sock?.sendPresenceUpdate("paused", jid).catch(() => {});
  }
}

function handleIncoming(msg) {
  const jid = msg.key?.remoteJid;
  if (!jid || isJidBroadcast(jid) || isJidNewsletter(jid) || jid === "status@broadcast") return;
  const settings = getSettings();
  if (isJidGroup(jid) && !settings.replyInGroups) return;

  const text = extractText(msg.message);
  if (!text) return;
  const ts = Number(msg.messageTimestamp) * 1000;
  if (ts && Date.now() - ts > MAX_AGE_MS) return;

  const c = chatOf(jid);

  if (msg.key.fromMe) {
    // Botun kendi mesaji degilse isletme sahibi telefondan yazmistir: botu bu sohbette beklet.
    if (botSending.has(jid) || sentIds.has(msg.key.id)) return;
    const minutes = Number(settings.pauseAfterHumanMinutes) || 0;
    if (minutes > 0) {
      c.pausedUntil = Date.now() + minutes * 60 * 1000;
      clearTimeout(c.timer);
      log(`Yetkili sohbete girdi, bot ${minutes} dk bekleyecek: ${phoneOf(jid) || jid}`);
    }
    appendHistory(jid, "assistant", text);
    return;
  }

  const phone = phoneOf(jid) || phoneOf(msg.key.remoteJidAlt) || phoneOf(msg.key.participantAlt);
  const ignored = String(settings.ignoreNumbers || "").split(/[\s,;]+/).map(digits).filter(Boolean);
  if (phone && ignored.includes(phone)) return;
  c.meta = { phone, name: msg.pushName || c.meta.name || "" };
  appendHistory(jid, "user", text.slice(0, 4000));
  sock?.readMessages([msg.key]).catch(() => {});

  if (!settings.botEnabled || Date.now() < c.pausedUntil) return;
  clearTimeout(c.timer);
  c.timer = setTimeout(() => runChat(jid), DEBOUNCE_MS);
}

export async function startWhatsApp() {
  const myGeneration = ++generation;
  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const socket = makeWASocket({
    auth: authState,
    logger: pino({ level: "silent" }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  sock = socket;
  state.connection = "baglaniyor";

  socket.ev.on("creds.update", saveCreds);

  socket.ev.on("connection.update", async (update) => {
    if (myGeneration !== generation) return;
    if (update.qr) {
      state.qr = await QRCode.toDataURL(update.qr, { width: 320, margin: 1 });
      state.connection = "qr";
    }
    if (update.connection === "open") {
      state.connection = "bagli";
      state.qr = null;
      state.me = { number: digits(socket.user?.id?.split("@")[0].split(":")[0]), name: socket.user?.name || "" };
      log(`WhatsApp bağlandı: ${state.me.number}`);
    }
    if (update.connection === "close") {
      const code = update.lastDisconnect?.error?.output?.statusCode;
      state.qr = null;
      state.me = null;
      if (code === DisconnectReason.loggedOut) {
        log("WhatsApp oturumu kapatıldı; yeni QR hazırlanıyor.");
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        state.connection = "baglaniyor";
        setTimeout(() => startWhatsApp().catch((e) => log(`Başlatılamadı: ${e.message}`, "error")), 1000);
      } else if (code === DisconnectReason.connectionReplaced) {
        state.connection = "baska_oturum";
        log("Bu oturum başka bir yerde açıldı; bot durdu. Yeniden başlatmak için programı tekrar çalıştır.", "error");
      } else {
        state.connection = "baglaniyor";
        setTimeout(() => startWhatsApp().catch((e) => log(`Başlatılamadı: ${e.message}`, "error")), 3000);
      }
    }
  });

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    if (myGeneration !== generation || (type !== "notify" && type !== "append")) return;
    for (const msg of messages) {
      try {
        handleIncoming(msg);
      } catch (err) {
        log(`Mesaj işlenemedi: ${err.message}`, "error");
      }
    }
  });
}

/** Baglantiyi kapatir ve yeniden baglanmaz (zorunlu guncelleme beklenirken). */
export function stopWhatsApp() {
  generation++;
  try {
    sock?.end(new Error("durduruldu"));
  } catch {
    /* zaten kapali */
  }
  sock = null;
  state.connection = "durduruldu";
  state.qr = null;
  state.me = null;
}

export async function logoutWhatsApp() {
  try {
    await sock?.logout();
  } catch {
    // Baglanti yoksa oturum dosyalarini silip bastan basla
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    await startWhatsApp();
  }
}
