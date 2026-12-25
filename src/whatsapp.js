// WhatsApp baglantisi (QR veya telefon numarasi ile, Baileys) ve gelen mesajlarin AI'a yonlendirilmesi.
import fs from "node:fs";
import path from "node:path";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  normalizeMessageContent,
  downloadMediaMessage,
  isJidGroup,
  isJidBroadcast,
  isJidNewsletter,
  isPnUser,
} from "baileys";
import pino from "pino";
import QRCode from "qrcode";
import {
  DATA_DIR,
  MEDIA_DIR,
  getSettings,
  getHistory,
  appendHistory,
  addLearned,
  getAgenda,
  updateAgenda,
  getChats,
  getChat,
  touchChat,
  getState,
  setState,
  bumpStat,
  dayKey,
} from "./store.js";
import { generateReply, generateAdminReply } from "./ai.js";
import {
  isWithinHours,
  transcribe,
  buildDailySummary,
  isSummaryDue,
  statusMessage,
  orderChatId,
  followUpDue,
  learnablePair,
  agendaDue,
  buildMorningBrief,
  isBriefDue,
  splitReply,
  typingDelay,
} from "./extras.js";

const AUTH_DIR = path.join(DATA_DIR, "auth");
const DEBOUNCE_MS = 3000; // art arda gelen mesajlari tek cevapta topla
const MAX_AGE_MS = 30 * 60 * 1000; // bundan eski mesajlara cevap verme
const ERROR_NOTIFY_GAP_MS = 30 * 60 * 1000;
const AWAY_MESSAGE_GAP_MS = 6 * 60 * 60 * 1000; // sabit mesai disi mesaji ayni kisiye en fazla 6 saatte bir
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// Sahibin yonetim komutu: kendi kendine yazdigi sohbette ya da bildirim numarasindan "bot ..." ile baslayan mesaj
const ADMIN_PREFIX = /^\s*\/?bot[\s,:]+/i;

const state = { connection: "baslatiliyor", qr: null, me: null, pairingCode: null };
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

const isBotOff = (jid) => Boolean(getChat(jid)?.botOff);

async function sendContent(jid, content) {
  if (!sock || state.connection !== "bagli") throw new Error("WhatsApp bağlı değil");
  botSending.add(jid);
  try {
    const sent = await sock.sendMessage(jid, content);
    if (sent?.key?.id) {
      sentIds.add(sent.key.id);
      if (sentIds.size > 2000) sentIds.delete(sentIds.values().next().value);
    }
    return sent;
  } finally {
    setTimeout(() => botSending.delete(jid), 1500);
  }
}

const sendText = (jid, text) => sendContent(jid, { text });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Cevabi insan gibi gonderir: "yaziyor..." gosterir, uzunluga gore bekler, uzun cevabi birkac mesaja boler. */
async function sendHuman(jid, text) {
  if (!getSettings().humanTyping) return sendText(jid, text);
  const parts = splitReply(text);
  for (const [index, part] of parts.entries()) {
    sock?.sendPresenceUpdate("composing", jid).catch(() => {});
    // Ilk parca icin cevap uretilirken zaten beklendi: yalnizca kisa bir gecikme
    await sleep(index === 0 ? Math.min(1500, typingDelay(part)) : typingDelay(part));
    await sendText(jid, part);
  }
}

/** Sahibin komutuyla ya da ajandadan bir musteriye mesaj gonderir; gecmise yetkili mesaji olarak yazar. */
async function sendToCustomer(jid, text) {
  if (!jid) return false;
  try {
    await sendText(jid, text);
    appendHistory(jid, "assistant", text, { by: "yetkili" });
    if (getChat(jid)) touchChat(jid, { lastTs: Date.now(), lastText: text, lastRole: "assistant" });
    return true;
  } catch (err) {
    log(`Müşteriye mesaj gönderilemedi: ${err.message}`, "error");
    return false;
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

/** Siparis durumu degisince musteriye haber verir. kind: onaylandi | tamamlandi | iptal | kargo | odeme */
export async function notifyCustomer(order, kind) {
  if (!getSettings().notifyCustomer || order.test) return false;
  const text = statusMessage(order, kind);
  const jid = orderChatId(order);
  if (!text || !jid) return false;
  try {
    await sendText(jid, text);
    appendHistory(jid, "assistant", text);
    if (getChat(jid)) touchChat(jid, { lastTs: Date.now(), lastText: text, lastRole: "assistant" });
    log(`Müşteriye bildirildi (#${order.no}): ${kind}`);
    return true;
  } catch (err) {
    log(`Müşteriye bildirim gönderilemedi (#${order.no}): ${err.message}`, "error");
    return false;
  }
}

/** Sahibin elle verdigi cevabi, onceki musteri sorusuyla birlikte "ogrenilecekler" listesine (onay bekler) ekler. */
function captureLearning(jid, reply) {
  const pair = learnablePair(getHistory(jid).at(-1), reply);
  if (pair) addLearned({ ...pair, approved: false, source: getChat(jid)?.name || getChat(jid)?.phone || "" });
}

async function runAdmin(jid, command) {
  log(`Yönetim komutu: ${command.slice(0, 80)}`);
  const result = await generateAdminReply({
    text: command,
    onOrderUpdate: (order, kind) => notifyCustomer(order, kind),
    onSendToCustomer: (target, text) => sendToCustomer(target, text),
  });
  await sendText(jid, result.text || `⚠️ ${result.error}`);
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
  if (order.siteOrderNumber) lines.push(`🌐 Sitede sipariş no: ${order.siteOrderNumber}`);
  if (order.siteError) lines.push(`⚠️ Sitede oluşturulamadı: ${order.siteError}`);
  return lines.join("\n");
}

function extractText(m) {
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

/** Fotografi indirip saklar (model gorebilsin) veya sesli mesaji yaziya cevirir. Doner: { text, extra } */
async function readMedia(msg, content, fallbackText) {
  const settings = getSettings();
  try {
    if (content.imageMessage && settings.vision) {
      const data = await downloadMediaMessage(msg, "buffer", {});
      if (data.length <= MAX_IMAGE_BYTES) {
        const mime = (content.imageMessage.mimetype || "image/jpeg").split(";")[0];
        if (["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mime)) {
          const name = `${Date.now()}-${String(msg.key.id).replace(/[^\w-]/g, "")}.${mime.split("/")[1]}`;
          fs.writeFileSync(path.join(MEDIA_DIR, name), data);
          return {
            text: content.imageMessage.caption || "[Müşteri bir fotoğraf gönderdi]",
            extra: { image: name, mime },
          };
        }
      }
    }
    if (content.audioMessage && settings.voice.enabled && settings.voice.apiKey) {
      const data = await downloadMediaMessage(msg, "buffer", {});
      const spoken = await transcribe(data, content.audioMessage.mimetype);
      if (spoken) return { text: `[Sesli mesaj, yazıya çevrildi] ${spoken}`, extra: { voice: true } };
    }
  } catch (err) {
    log(`Medya okunamadı: ${err.message}`, "error");
  }
  return { text: fallbackText, extra: {} };
}

async function runChat(jid) {
  const c = chatOf(jid);
  if (c.running) {
    c.dirty = true;
    return;
  }
  c.running = true;
  const label = () => c.meta.phone || jid;
  try {
    do {
      c.dirty = false;
      const settings = getSettings();
      if (!settings.botEnabled || Date.now() < c.pausedUntil || isBotOff(jid)) return;

      // Mesai disi: ya sabit mesaj (AI'siz) ya da AI'ya not
      let awayNote;
      if (!isWithinHours()) {
        if (settings.hours.mode === "message") {
          const awaySent = getState().awaySent || {};
          if (Date.now() - (awaySent[jid] || 0) > AWAY_MESSAGE_GAP_MS) {
            await sendText(jid, settings.hours.message);
            appendHistory(jid, "assistant", settings.hours.message);
            touchChat(jid, { lastTs: Date.now(), lastText: settings.hours.message, lastRole: "assistant" });
            const fresh = Object.fromEntries(
              Object.entries(awaySent).filter(([, ts]) => Date.now() - ts < AWAY_MESSAGE_GAP_MS),
            );
            setState({ awaySent: { ...fresh, [jid]: Date.now() } });
            log(`Mesai dışı mesajı gönderildi: ${label()}`);
          }
          return;
        }
        awayNote = `Müşteriye uygun bir yerde kısaca şunu belirt: "${settings.hours.message}" Sorularını yine de yanıtla ve sipariş/talep alabilirsin; işlemlerin mesai başlayınca yapılacağını söyle.`;
      }

      sock?.sendPresenceUpdate("composing", jid).catch(() => {});

      const result = await generateReply({
        chatId: jid,
        customerPhone: c.meta.phone,
        customerName: c.meta.name,
        awayNote,
        onOrder: async (order) => {
          log(`Yeni ${order.type} #${order.no} — ${order.customerName}`);
          touchChat(jid, { interestTs: 0 }); // siparis verdi: takip mesaji gerekmez
          await sendToOwner(formatOrder(order));
        },
        onInterest: () => touchChat(jid, { interestTs: Date.now() }),
        onWaitlist: async (item) => {
          log(`Bekleme listesine eklendi (${label()}): ${item.product}`);
          await sendToOwner(`🔔 *Ürün bekleyen müşteri*\n📞 ${label()}${c.meta.name ? ` (${c.meta.name})` : ""}\nÜrün: ${item.product}\nGeldiğinde bana "bot ${item.product} geldi, bekleyenlere haber ver" yazabilirsin.`);
        },
        onPayment: async ({ order, info }) => {
          log(`Ödeme bildirimi (${label()})${order ? ` #${order.no}` : ""}`);
          const text = `💸 *Ödeme bildirimi*${order ? ` — ${order.type} #${order.no}` : ""}\n📞 ${label()}${c.meta.name ? ` (${c.meta.name})` : ""}${info ? `\n${info}` : ""}\nKontrol edip panelden "Ödeme alındı" olarak işaretle.`;
          const receipt = getHistory(jid).filter((m) => m.role === "user" && m.image).at(-1);
          const owner = digits(getSettings().ownerNumber);
          let sent = false;
          if (receipt && owner && getSettings().notifyOwner) {
            try {
              const data = fs.readFileSync(path.join(MEDIA_DIR, path.basename(receipt.image)));
              await sendContent(`${owner}@s.whatsapp.net`, { image: data, mimetype: receipt.mime || "image/jpeg", caption: text });
              sent = true;
            } catch {
              /* gorsel gonderilemezse yalnizca metin */
            }
          }
          if (!sent) await sendToOwner(text);
        },
        onHandoff: async ({ reason, summary }) => {
          bumpStat("handoffs");
          log(`Yetkiliye aktarıldı (${label()}): ${reason}`);
          await sendToOwner(
            `🙋 *Müşteri yetkili bekliyor*\n📞 ${label()}${c.meta.name ? ` (${c.meta.name})` : ""}\nSebep: ${reason}${summary ? `\nÖzet: ${summary}` : ""}`,
          );
        },
        onSendImage: async ({ data, mime, caption }) => {
          await sendContent(jid, { image: data, mimetype: mime, caption: caption || undefined });
          appendHistory(jid, "assistant", `[Ürün görseli gönderildi${caption ? `: ${caption}` : ""}]`);
        },
        onNotice: (text) => log(text, "error"),
      });

      if (result.error) {
        log(`Cevap üretilemedi (${label()}): ${result.error}`, "error");
        if (Date.now() - lastErrorNotify > ERROR_NOTIFY_GAP_MS) {
          lastErrorNotify = Date.now();
          await sendToOwner(`⚠️ Bot bir müşteriye cevap veremedi (${label()}).\nHata: ${result.error}`);
        }
        continue;
      }
      // Uretim sirasinda yetkili devreye girdiyse veya bot kapatildiysa gonderme
      if (!getSettings().botEnabled || Date.now() < c.pausedUntil || isBotOff(jid)) return;
      await sendHuman(jid, result.text);
      appendHistory(jid, "assistant", result.text);
      touchChat(jid, { lastTs: Date.now(), lastText: result.text, lastRole: "assistant" });
      bumpStat("replies");
      log(`Cevaplandı: ${label()}`);
    } while (c.dirty);
  } catch (err) {
    log(`Sohbet işlenemedi (${jid}): ${err.message}`, "error");
  } finally {
    c.running = false;
    sock?.sendPresenceUpdate("paused", jid).catch(() => {});
  }
}

/** Yetkili bir sohbete yazdiginda (telefondan ya da panelden) bot o sohbette bir sure susar. */
function pauseForHuman(jid) {
  const minutes = Number(getSettings().pauseAfterHumanMinutes) || 0;
  if (minutes <= 0) return;
  const c = chatOf(jid);
  c.pausedUntil = Date.now() + minutes * 60 * 1000;
  clearTimeout(c.timer);
  log(`Yetkili sohbete girdi, bot ${minutes} dk bekleyecek: ${phoneOf(jid) || getChat(jid)?.phone || jid}`);
}

async function handleIncoming(msg) {
  const jid = msg.key?.remoteJid;
  if (!jid || isJidBroadcast(jid) || isJidNewsletter(jid) || jid === "status@broadcast") return;
  const settings = getSettings();
  if (isJidGroup(jid) && !settings.replyInGroups) return;

  const content = normalizeMessageContent(msg.message);
  const plainText = extractText(content);
  if (!plainText) return;
  const ts = Number(msg.messageTimestamp) * 1000;
  if (ts && Date.now() - ts > MAX_AGE_MS) return;

  const c = chatOf(jid);

  if (msg.key.fromMe) {
    // Botun kendi mesaji degilse isletme sahibi telefondan yazmistir: botu bu sohbette beklet.
    if (botSending.has(jid) || sentIds.has(msg.key.id)) return;
    const user = jid.split("@")[0].split(":")[0];
    const selfChat = (state.me?.number && phoneOf(jid) === state.me.number) || (state.me?.lid && user === state.me.lid);
    if (selfChat) {
      // Kendi kendine yazilan sohbet: yalnizca "bot ..." ile baslayan mesajlar yonetim komutudur
      if (ADMIN_PREFIX.test(plainText)) await runAdmin(jid, plainText.replace(ADMIN_PREFIX, ""));
      return;
    }
    if (!getChat(jid)) return; // musteri sohbeti degil (ornegin sahibin kendi yazismalari)
    pauseForHuman(jid);
    captureLearning(jid, plainText);
    appendHistory(jid, "assistant", plainText, { by: "yetkili" });
    touchChat(jid, { lastTs: Date.now(), lastText: plainText, lastRole: "assistant" });
    return;
  }

  const phone = phoneOf(jid) || phoneOf(msg.key.remoteJidAlt) || phoneOf(msg.key.participantAlt);
  const ignored = String(settings.ignoreNumbers || "").split(/[\s,;]+/).map(digits).filter(Boolean);
  if (phone && ignored.includes(phone)) return;
  if (phone && phone === digits(settings.ownerNumber)) {
    if (phone === state.me?.number) return; // kendine not
    // Sahibi baska bir numaradan "bot ..." yazarsa yonetim komutu; diger mesajlari musteri gibi islenir (deneme icin)
    if (ADMIN_PREFIX.test(plainText)) {
      sock?.readMessages([msg.key]).catch(() => {});
      await runAdmin(jid, plainText.replace(ADMIN_PREFIX, ""));
      return;
    }
  }

  c.meta = { phone, name: msg.pushName || c.meta.name || "" };
  const { text, extra } = await readMedia(msg, content, plainText);
  appendHistory(jid, "user", text.slice(0, 4000), extra);
  touchChat(jid, { phone, name: c.meta.name, lastTs: Date.now(), lastText: text.slice(0, 200), lastRole: "user" });
  bumpStat("customers", jid);
  sock?.readMessages([msg.key]).catch(() => {});

  if (!settings.botEnabled || Date.now() < c.pausedUntil || isBotOff(jid)) return;
  clearTimeout(c.timer);
  c.timer = setTimeout(() => runChat(jid), DEBOUNCE_MS);
}

// ---------- Panelin Sohbetler sekmesi ----------
export function listChats() {
  return Object.entries(getChats())
    .map(([id, chat]) => ({ id, ...chat, pausedUntil: chats.get(id)?.pausedUntil > Date.now() ? chats.get(id).pausedUntil : 0 }))
    .sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
}

/** Botu tek bir sohbette kalici olarak kapatir/acar. */
export function setChatBot(jid, on) {
  if (!getChat(jid)) return null;
  const chat = touchChat(jid, { botOff: !on });
  const c = chatOf(jid);
  if (on) c.pausedUntil = 0;
  else clearTimeout(c.timer);
  return chat;
}

/** Panelden yetkili olarak mesaj gonderir. */
export async function sendManual(jid, text) {
  if (!getChat(jid)) throw new Error("Sohbet bulunamadı");
  await sendText(jid, text);
  captureLearning(jid, text);
  appendHistory(jid, "assistant", text, { by: "yetkili" });
  touchChat(jid, { lastTs: Date.now(), lastText: text.slice(0, 200), lastRole: "assistant" });
  pauseForHuman(jid);
}

// ---------- Baglanti ----------
/** QR yerine telefon numarasiyla baglama kodu uretir (WhatsApp > Bagli cihazlar > Telefon numarasiyla bagla). */
export async function requestPairing(number) {
  const phone = digits(number);
  if (phone.length < 10) throw new Error("Numarayı ülke koduyla yaz (örnek: 905xxxxxxxxx)");
  if (!sock || state.connection === "bagli") throw new Error("WhatsApp zaten bağlı ya da bağlantı henüz hazır değil");
  const code = await sock.requestPairingCode(phone);
  state.pairingCode = String(code).replace(/(.{4})(?=.)/g, "$1-");
  log("Telefon numarasıyla bağlama kodu oluşturuldu");
  return state.pairingCode;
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
  state.pairingCode = null;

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
      state.pairingCode = null;
      state.me = {
        number: digits(socket.user?.id?.split("@")[0].split(":")[0]),
        lid: (socket.user?.lid || "").split("@")[0].split(":")[0],
        name: socket.user?.name || "",
      };
      log(`WhatsApp bağlandı: ${state.me.number}`);
    }
    if (update.connection === "close") {
      const code = update.lastDisconnect?.error?.output?.statusCode;
      state.qr = null;
      state.me = null;
      state.pairingCode = null;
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
      handleIncoming(msg).catch((err) => log(`Mesaj işlenemedi: ${err.message}`, "error"));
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
  state.pairingCode = null;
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

// ---------- Gunluk ozet zamanlayicisi ----------
let summaryTimer = null;
export function startDailySummary() {
  if (summaryTimer) return;
  summaryTimer = setInterval(async () => {
    if (state.connection !== "bagli") return;
    await runAgenda().catch((err) => log(`Ajanda işlenemedi: ${err.message}`, "error"));
    await sendFollowUp().catch((err) => log(`Takip mesajı gönderilemedi: ${err.message}`, "error"));
    if (isBriefDue() && (await sendToOwner(buildMorningBrief(getAgenda())))) {
      setState({ lastBriefDate: dayKey() });
      log("Sabah ajandası gönderildi");
    }
    if (!isSummaryDue()) return;
    if (await sendToOwner(buildDailySummary())) {
      setState({ lastSummaryDate: dayKey() });
      log("Günlük özet gönderildi");
    }
  }, 60 * 1000);
  summaryTimer.unref();
}

/** Urun sorup siparis vermeyen musterilere takip mesaji: dakikada en fazla bir kisi, yalnizca gunduz ve mesai icinde. */
async function sendFollowUp() {
  const settings = getSettings();
  const hour = new Date().getHours();
  if (!settings.followUp.enabled || !settings.botEnabled || !isWithinHours() || hour < 9 || hour >= 21) return;
  const jid = followUpDue(getChats())[0];
  if (!jid) return;
  touchChat(jid, { interestTs: 0 }); // her ilgi icin yalnizca bir kez
  if (Date.now() < (chats.get(jid)?.pausedUntil || 0)) return; // yetkili sohbette
  const text = settings.followUp.message;
  await sendText(jid, text);
  appendHistory(jid, "assistant", text);
  touchChat(jid, { lastTs: Date.now(), lastText: text, lastRole: "assistant" });
  log(`Takip mesajı gönderildi: ${getChat(jid)?.phone || jid}`);
}

/** Zamani gelen hatirlatmalari gonderir: sahibe bildirim ya da musteriye sozu verilen mesaj. */
async function runAgenda() {
  for (const item of agendaDue(getAgenda()).slice(0, 5)) {
    const who = [item.name, item.phone && `📞 ${item.phone}`].filter(Boolean).join(" ");
    let sent;
    if (item.target === "musteri" && item.chatId && !isBotOff(item.chatId)) {
      sent = await sendToCustomer(item.chatId, item.message || item.text);
    } else {
      // Bot o sohbette kapatildiysa musteriye yazilmaz; is sahibine dusurulur
      const note = item.target === "musteri" ? "\n(Bu sohbette bot kapalı olduğu için müşteriye gönderilmedi.)" : "";
      sent = await sendToOwner(`⏰ *Hatırlatma*\n${item.text}${who ? `\n${who}` : ""}${note}`);
    }
    // Gonderilemezse (ornegin sahip numarasi yoksa) bir saat sonra birakilir ki sonsuza dek denenmesin
    if (sent || Date.now() - item.when > 60 * 60 * 1000) updateAgenda(item.id, { done: true, doneAt: Date.now(), failed: !sent || undefined });
    if (sent) log(`Hatırlatma gönderildi: ${item.text.slice(0, 60)}`);
  }
}
