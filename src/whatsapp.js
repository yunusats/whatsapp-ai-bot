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
  getOrders,
  updateOrder,
  getChats,
  getChat,
  touchChat,
  getState,
  setState,
  bumpStat,
  dayKey,
  hasExempt,
  isExemptChat,
} from "./store.js";
import { generateReply, generateAdminReply, presentationCommand, comparePrices, translateText } from "./ai.js";
import { detectLang } from "./sales.js";
import { canTranscribe, transcribeAudio, synthesize } from "./voice.js";
import { runAutomation } from "./automation.js";
import { upsertContacts } from "./contacts.js";
import { officeActions } from "./office-actions.js";
import { receiptOwnerText, teamByPhone, supplierByPhone, handleTeamText } from "./office.js";
import { isExternalChat, sendExternal } from "./external.js";
import { emitHook, orderPayload } from "./hooks.js";
import { logPriceGap, tradeInOwnerText, isStopWord, scheduleFeedback } from "./features.js";
import {
  isWithinHours,
  buildDailySummary,
  isAllowedNumber,
  ordersToRemind,
  buildOrderReminder,
  formatPriceComparison,
  pickRelevant,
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
  parseSleepCommand,
  activeSleep,
  noteSleepContact,
  buildWakeReport,
  botLabel,
  ownerTitle,
  SLEEP_MAX_MS,
} from "./extras.js";

const AUTH_DIR = path.join(DATA_DIR, "auth");
// Art arda gelen mesajlar tek cevapta toplanir; bekleme kisa tutulur ki musteri cevabi cabuk alsin
const DEBOUNCE_MS = Number(process.env.REPLY_WAIT_MS) || 1200;
const MAX_AGE_MS = 30 * 60 * 1000; // bundan eski mesajlara cevap verme
const ERROR_NOTIFY_GAP_MS = 30 * 60 * 1000;
const AWAY_MESSAGE_GAP_MS = 6 * 60 * 60 * 1000; // sabit mesai disi mesaji ayni kisiye en fazla 6 saatte bir
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const MAX_REPLIES_PER_HOUR = 40; // tek bir numaranin botu (ve yapay zeka kotasini) mesgul etmesine karsi
const ADMIN_HISTORY_MS = 30 * 60 * 1000; // sahiple konusmanin hatirlandigi sure

/**
 * Sahibin yonetim komutu: kendi kendine yazdigi sohbette ya da bildirim numarasindan "bot ...", "jarvis ..."
 * ya da asistanin adiyla baslayan mesaj. Komut metnini (on ek atilmis) doner; komut degilse null.
 */
export function adminCommand(text, { optional = false } = {}) {
  const raw = String(text || "").trim().replace(/^\//, "");
  const lower = raw.toLocaleLowerCase("tr");
  const names = ["bot", "jarvis", getSettings().assistantName].map((n) => String(n || "").trim().toLocaleLowerCase("tr")).filter(Boolean);
  for (const name of names) {
    if (!lower.startsWith(name)) continue;
    const rest = raw.slice(name.length);
    if (rest && !/^[\s,:.!?]/.test(rest)) continue; // "botanik" gibi kelimeler komut degildir
    const command = rest.replace(/^[\s,:.!?]+/, "");
    return command || (optional ? raw : null);
  }
  return optional ? raw : null;
}

const state = { connection: "baslatiliyor", qr: null, me: null, pairingCode: null };
const logs = [];
let sock = null;
let generation = 0;
let lastErrorNotify = 0;

const chats = new Map(); // jid -> { timer, running, dirty, pausedUntil, meta }
const botSending = new Map(); // sohbet -> botun az once gonderdikleri [{ text, media, ts }] (kendi mesajinin yankisini tanimak icin)
const ECHO_MS = 5000;

/**
 * Telefondan gelen "benden" mesaji botun az once gonderdigi mesajin yankisi mi?
 * Yalnizca ayni metin (ya da botun gonderdigi ses/gorsel) yanki sayilir; sahibinin o sirada yazdigi baska bir mesaj sayilmaz.
 */
function isBotEcho(jid, content, text) {
  const recent = (botSending.get(jid) || []).filter((e) => Date.now() - e.ts < ECHO_MS);
  if (recent.length) botSending.set(jid, recent);
  else botSending.delete(jid);
  const media = Boolean(content?.audioMessage || content?.imageMessage);
  return recent.some((e) => (e.media ? media : !media && e.text === text));
}
const sentIds = new Set(); // botun gonderdigi mesaj kimlikleri

export function log(text, level = "info") {
  logs.unshift({ ts: Date.now(), level, text });
  if (logs.length > 150) logs.length = 150;
  console.log(`[${new Date().toLocaleTimeString("tr-TR")}] ${text}`);
}

export const getStatus = () => ({ ...state, logs: logs.slice(0, 60), lastClose: state.connection === "bagli" ? null : (getState().connections || []).find((c) => c.event === "whatsapp_kapatti" || c.event === "panelden_kesildi") || null });

const digits = (value) => String(value || "").replace(/\D/g, "");
const phoneOf = (jid) => (isPnUser(jid) ? digits(jid.split("@")[0].split(":")[0]) : "");

function chatOf(jid) {
  let c = chats.get(jid);
  if (!c) chats.set(jid, (c = { timer: null, running: false, dirty: false, pausedUntil: 0, meta: {} }));
  return c;
}

const isBotOff = (jid) => Boolean(getChat(jid)?.botOff);
const LOOKUP_NOTICE_GAP_MS = 2 * 60 * 1000;

// ---------- Bottan muaf numaralar ----------
const lidPhones = new Map(); // gizli kimlik (@lid) -> telefon

/** Gizli kimlikle (@lid) gelen kisinin telefonunu WhatsApp'in kendi eslemesinden bulur. */
async function phoneOfLid(lid) {
  if (lidPhones.has(lid)) return lidPhones.get(lid);
  let phone = "";
  try {
    phone = phoneOf(await sock?.signalRepository?.lidMapping?.getPNForLID(lid));
  } catch {
    /* esleme yok */
  }
  if (phone) {
    lidPhones.set(lid, phone);
    if (lidPhones.size > 5000) lidPhones.delete(lidPhones.keys().next().value);
  }
  return phone;
}

/** Sohbet ya da telefon muaf listesinde mi? Botun bagli oldugu numara muaf sayilmaz (komutlar ve bildirimler calisir). */
function isExempt(jid, phone = "") {
  if (!hasExempt()) return false;
  const known = phoneOf(jid) || phone;
  if (known && known === state.me?.number) return false;
  return isExemptChat(jid, phone);
}

/** Verilen kimliklerden (sohbet, alternatif kimlik, arayan) biri muaf bir numaraya mi ait? */
async function isExemptContact(jid, ids) {
  if (!hasExempt()) return false;
  const list = ids.filter((id) => typeof id === "string" && id);
  let phone = list.map(phoneOf).find(Boolean) || "";
  const lid = list.find((id) => id.endsWith("@lid"));
  if (lid && phone) lidPhones.set(lid, phone);
  if (!phone && lid) phone = await phoneOfLid(lid);
  return isExempt(jid, phone);
}

// ---------- Rehber ----------
/** WhatsApp'in gonderdigi rehber kayitlarini (ad + numara) saklar. Mesaj icerigi alinmaz. */
async function rememberContacts(list) {
  const found = [];
  for (const c of Array.isArray(list) ? list : []) {
    const id = typeof c?.id === "string" ? c.id : "";
    const lid = [c?.lid, id].find((v) => typeof v === "string" && v.endsWith("@lid")) || "";
    let phone = phoneOf(c?.phoneNumber) || phoneOf(id);
    if (lid && phone) lidPhones.set(lid, phone);
    if (!phone && lid) phone = await phoneOfLid(lid);
    if (!phone || phone === state.me?.number) continue;
    found.push({ number: `+${phone}`, name: c.name || c.verifiedName || "", notify: c.notify || "" });
  }
  return upsertContacts(found).length;
}

let lastContactSync = 0;
/** Rehberi WhatsApp'tan bastan ister (telefondaki kayitli kisiler). Dakikada en cok bir kez. */
export async function refreshContacts() {
  const socket = sock;
  if (!socket || state.connection !== "bagli") throw new Error("WhatsApp bağlı değil; önce QR kodu okut");
  if (Date.now() - lastContactSync < 60_000) return false;
  lastContactSync = Date.now();
  // Rehber, WhatsApp'in "critical_unblock_low" esitleme paketindedir; surumu sifirlaninca tamami yeniden gelir
  await socket.authState.keys.set({ "app-state-sync-version": { critical_unblock_low: null } });
  await socket.resyncAppState(["critical_unblock_low"], false);
  return true;
}

async function sendContent(jid, content) {
  // Web sitesi sohbeti ve Instagram: yalnizca yazi gider, WhatsApp baglantisi gerekmez
  if (isExternalChat(jid)) return sendExternal(jid, content.text ?? content.caption ?? "");
  if (!sock || state.connection !== "bagli") throw new Error("WhatsApp bağlı değil");
  if (isExempt(jid)) throw new Error("Bu numara bottan muaf; bot ona yazmaz");
  const echo = { text: String(content.text ?? ""), media: Boolean(content.audio || content.image), ts: Date.now() };
  botSending.set(jid, [...(botSending.get(jid) || []).slice(-9), echo]);
  try {
    const sent = await sock.sendMessage(jid, content);
    if (sent?.key?.id) {
      sentIds.add(sent.key.id);
      if (sentIds.size > 2000) sentIds.delete(sentIds.values().next().value);
    }
    return sent;
  } finally {
    echo.ts = Date.now(); // sure, gonderim bittikten sonra baslar
  }
}

const sendText = (jid, text) => sendContent(jid, { text });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Uzun cevabi birkac mesaja boler. Ilk parca beklemeden gider (cevap uretilirken "yaziyor..." zaten gorundu). */
async function sendHuman(jid, text) {
  if (!getSettings().humanTyping) return sendText(jid, text);
  const parts = splitReply(text);
  for (const [index, part] of parts.entries()) {
    if (index > 0) {
      sock?.sendPresenceUpdate("composing", jid).catch(() => {});
      await sleep(Math.min(1200, Math.round(typingDelay(part) / 4))); // parcalar ust uste binmesin diye kisa ara
    }
    await sendText(jid, part);
  }
}

/** Botun kendiliginden gonderdigi hazir mesaji, musteri baska dilde yaziyorsa o dile cevirir. */
async function localize(jid, text) {
  const lang = getChat(jid)?.lang;
  if (!getSettings().multilingual || !lang || lang === "tr") return text;
  return translateText(text, lang);
}

/** Sahibin komutuyla ya da ajandadan bir musteriye mesaj gonderir; gecmise yetkili mesaji olarak yazar. */
export async function sendToCustomer(jid, original) {
  if (!jid || isExempt(jid)) return false; // muaf numaraya hicbir mesaj gitmez
  try {
    const text = await localize(jid, original);
    await sendText(jid, text);
    appendHistory(jid, "assistant", text, { by: "yetkili" });
    if (getChat(jid)) touchChat(jid, { lastTs: Date.now(), lastText: text, lastRole: "assistant" });
    return true;
  } catch (err) {
    log(`Müşteriye mesaj gönderilemedi: ${err.message}`, "error");
    return false;
  }
}

/** Bildirimlerin gidecegi sohbet: ayarlardaki numara; yazilmamissa botun bagli oldugu numara ("Kendine mesaj"). */
function ownerJid() {
  const s = getSettings();
  const number = digits(s.ownerNumber) || state.me?.number;
  return s.notifyOwner && number ? `${number}@s.whatsapp.net` : null;
}

/** Musteri olmayan bir numaraya (tedarikci, calisan) yazar; sohbet gecmisine girmez. Muaf numaraya gitmez. */
export async function sendToNumber(phone, text) {
  const number = digits(phone);
  if (number.length < 10 || number.length > 15) return false;
  try {
    await sendText(`${number}@s.whatsapp.net`, text);
    return true;
  } catch (err) {
    log(`Mesaj gönderilemedi (${number.slice(0, 4)}…): ${err.message}`, "error");
    return false;
  }
}

/** Musteriye belge (PDF) gonderir. */
export async function sendDocument(jid, buffer, fileName, caption = "") {
  if (!jid || isExempt(jid) || isExternalChat(jid)) return false;
  await sendContent(jid, { document: buffer, mimetype: "application/pdf", fileName, caption: caption || undefined });
  appendHistory(jid, "assistant", `[Belge gönderildi: ${fileName}]`, { by: "yetkili" });
  return true;
}

export async function sendToOwner(text) {
  const jid = ownerJid();
  if (!jid) return false;
  try {
    await sendText(jid, text);
    return true;
  } catch (err) {
    log(`Sahibe bildirim gönderilemedi: ${err.message}`, "error");
    return false;
  }
}

/** Siparis durumu degisince musteriye haber verir. kind: onaylandi | tamamlandi | iptal | kargo | odeme */
export async function notifyCustomer(order, kind) {
  // Tamamlanan sipariste birkac gun sonra memnuniyet sorulur (ayar aciksa)
  if (kind === "tamamlandi" && !order.test) scheduleFeedback({ chatId: orderChatId(order), ref: `${order.type} #${order.no}` });
  if (!getSettings().notifyCustomer || order.test) return false;
  const original = statusMessage(order, kind);
  const jid = orderChatId(order);
  if (!original || !jid || isExempt(jid)) return false;
  try {
    const text = await localize(jid, original);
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

/** Metni sesli mesaj olarak gonderir. Ses uretilemiyorsa (anahtar/ffmpeg yok, hak doldu) false doner. */
async function sendVoice(jid, text) {
  try {
    const voice = await synthesize(text);
    if (!voice) return false;
    sock?.sendPresenceUpdate("recording", jid).catch(() => {});
    await sendContent(jid, { audio: voice.audio, mimetype: "audio/ogg; codecs=opus", ptt: true, seconds: voice.seconds, waveform: voice.waveform });
    return true;
  } catch (err) {
    log(`Sesli cevap gönderilemedi: ${err.message}`, "error");
    return false;
  }
}

// ---------- Uyku modu ----------
const SLEEP_GRACE_MS = 10 * 60 * 1000; // "uyuyorum" dedikten sonra sahibinin son yazismalari uyanma sayilmaz

/** Uyku modunu acar ya da kapatir; sahibine gosterilecek metni doner (kapanirken: kimler yazdi, kimler aradi). */
export function setSleep(on, now = Date.now()) {
  const current = getState().sleep;
  if (on) {
    if (activeSleep()) return `🌙 Uyku modu zaten açık efendim. Uyanınca "uyandım" yazmanız yeterli.`;
    setState({ sleep: { since: now, until: now + SLEEP_MAX_MS, contacts: {} } });
    log("Uyku modu açıldı");
    return `🌙 İyi uykular efendim. Yazan ve arayanlara uyuduğunuzu, uyanınca döneceğinizi söyleyeceğim. Uyanınca "uyandım" yazmanız yeterli; kimlerin yazdığını ve aradığını o zaman bildiririm.`;
  }
  if (!current) return "Uyku modu zaten kapalı efendim.";
  setState({ sleep: null });
  log("Uyku modu kapandı");
  return buildWakeReport(current, now);
}

export const isSleeping = () => Boolean(activeSleep());

/** Sahibinin yazdigi metin uyku bildirimi mi? ("gunaydin" yalnizca uyku modu acikken sayilir) */
function sleepIntent(text) {
  const cmd = parseSleepCommand(text);
  return cmd === "uyu" || (cmd === "uyan" && getState().sleep) ? cmd : null;
}

// ---------- Arayana cevap ----------
// WhatsApp, bagli cihazin (botun) aramayi acip konusmasina izin vermez. Bot arayana sesli ve yazili mesajla doner;
// kisi yazarsa ya da sesli mesaj birakirsa normal sekilde cevaplanir.
const CALL_REPLY_GAP_MS = 10 * 60 * 1000; // ayni kisiye 10 dakikada bir
const CALL_TRACK_MS = 3 * 60 * 1000;
const openCalls = new Map(); // arama kimligi -> { jid, phone, ts }
const callReplied = new Map(); // sohbet -> son cevap zamani

export function callReplyText(settings = getSettings()) {
  const custom = String(settings.callReplyText || "").trim();
  if (custom) return custom;
  const name = String(settings.businessName || "").trim();
  return `Merhaba${name ? `, ${name}` : ""}. Şu an aramanızı açamıyoruz. Sormak istediğinizi buraya yazabilir ya da sesli mesaj bırakabilirsiniz; ürünü, stoğu ve fiyatı hemen kontrol edip cevaplayalım.`;
}

/** Bu arayana mesaj yazilabilir mi? (bot acik, sohbet kapali degil, sahip degil, izinli, son 10 dakikada yazilmamis) */
function mayReplyToCall(jid, phone) {
  const settings = getSettings();
  const now = Date.now();
  for (const [key, ts] of callReplied) if (now - ts > CALL_REPLY_GAP_MS) callReplied.delete(key);
  if (callReplied.has(jid) || callReplied.size >= 500) return false;
  if (!settings.botEnabled || isBotOff(jid) || now < chatOf(jid).pausedUntil) return false;
  if (phone && (phone === digits(settings.ownerNumber) || phone === state.me?.number)) return false;
  return settings.replyMode !== "izinli" || isAllowedNumber(phone, settings.allowNumbers);
}

async function replyToCall(jid, phone) {
  if (!mayReplyToCall(jid, phone)) return false;
  const settings = getSettings();
  callReplied.set(jid, Date.now());
  const text = await localize(jid, callReplyText(settings));
  const written = `${botLabel()}\n${text}`;
  const known = getChat(jid);
  if (settings.callVoice) await sendVoice(jid, text); // ses uretilemiyorsa yalnizca yazi gider
  await sendText(jid, written);
  touchChat(jid, { phone: known?.phone || phone, name: known?.name || "", lastTs: Date.now(), lastText: "📞 Aradı, bot mesajla döndü", lastRole: "assistant" });
  appendHistory(jid, "user", "[Sesli arama yaptı; arama açılamadı]");
  appendHistory(jid, "assistant", written);
  log(`Arayana mesajla dönüldü: ${phone || jid}`);
  await sendToOwner(`📞 *Açılmayan arama*\n${phone ? `+${phone}` : "Numara gizli"}${known?.name ? ` (${known.name})` : ""}\nBot arayana mesajla dönüp ne sormak istediğini sordu.`);
  return true;
}

/** Gelen arama: uyku modunda kayda gecer; "arayana cevap" aciksa arayana sesli/yazili mesajla donulur. */
async function handleCall(call) {
  const jid = call?.chatId || call?.from;
  if (!jid || call.isGroup || isJidGroup(jid)) return;
  if (call.status !== "offer") {
    const open = call.id ? openCalls.get(call.id) : null;
    if (!open) return;
    if (!["accept", "terminate", "timeout", "reject"].includes(call.status)) return;
    openCalls.delete(call.id);
    // Calip kendiliginden dusen ya da reddedilen arama acilmamistir. "terminate" acilan aramada da geldigi icin sayilmaz.
    if ((call.status === "timeout" || call.status === "reject") && getSettings().callReply === "cevapsiz" && !activeSleep()) await replyToCall(open.jid, open.phone);
    return;
  }
  if (await isExemptContact(jid, [call.callerPn, jid, call.from])) return; // muaf numaranin aramasi kayda girmez
  const settings = getSettings();
  const phone = phoneOf(call.callerPn) || phoneOf(jid);
  const sleeping = activeSleep();
  if (!sleeping) {
    if (settings.callReply === "kapali" || !call.id) return;
    if (settings.callReply === "hemen") {
      if (!mayReplyToCall(jid, phone)) return; // mesaj yazilmayacaksa arama da reddedilmez, telefon calar
      try {
        await sock.rejectCall(call.id, call.from || jid);
      } catch (err) {
        log(`Arama reddedilemedi: ${err.message}`, "error");
      }
      await replyToCall(jid, phone);
      return;
    }
    const now = Date.now();
    for (const [id, open] of openCalls) if (now - open.ts > CALL_TRACK_MS) openCalls.delete(id);
    if (openCalls.size < 200) openCalls.set(call.id, { jid, phone, ts: now });
    return;
  }
  const first = !sleeping.contacts?.[jid]?.told;
  const mayWrite =
    settings.botEnabled &&
    !isBotOff(jid) &&
    (settings.replyMode !== "izinli" || isAllowedNumber(phone, settings.allowNumbers));
  const next = noteSleepContact(sleeping, { id: jid, name: getChat(jid)?.name || "", phone, call: true });
  const tell = first && mayWrite && Boolean(next.contacts[jid]);
  if (tell) next.contacts[jid].told = true;
  setState({ sleep: next });
  log(`Uyku modunda arama geldi: ${phone || jid}`);
  if (!tell) return;
  const text = `${botLabel()}\n${ownerTitle()} şu anda uyuyor. Aradığınızı kendisine bildireceğim; uyandığında sizi arayacak ya da yazacak.`;
  await sendText(jid, text);
  if (getChat(jid)) {
    appendHistory(jid, "assistant", text);
    touchChat(jid, { lastTs: Date.now(), lastText: text, lastRole: "assistant" });
  }
}

let adminTurns = []; // sahiple son konusma: { role, content, ts }

async function runAdmin(jid, command, { spoken = false } = {}) {
  log(`Yönetim komutu${spoken ? " (sesli)" : ""}: ${command.slice(0, 80)}`);
  // "uyuyorum" / "uyandim": yapay zekaya gitmeden dogrudan islenir
  const sleepCmd = sleepIntent(command);
  if (sleepCmd) {
    await sendText(jid, setSleep(sleepCmd === "uyu"));
    return;
  }
  adminTurns = adminTurns.filter((t) => Date.now() - t.ts < ADMIN_HISTORY_MS).slice(-8);
  const result = await generateAdminReply({
    text: command,
    spoken,
    history: adminTurns.map(({ role, content }) => ({ role, content })),
    office,
    onOrderUpdate: (order, kind) => notifyCustomer(order, kind),
    onSendToCustomer: (target, text) => sendToCustomer(target, text),
    onSleep: (on) => setSleep(on),
  });
  if (result.text) {
    adminTurns.push({ role: "user", content: command.slice(0, 2000), ts: Date.now() }, { role: "assistant", content: result.text.slice(0, 2000), ts: Date.now() });
  }
  if (spoken && result.text && getSettings().voiceAssistant.reply !== "kapali") await sendVoice(jid, result.text);
  const heard = spoken ? `🎙️ _${command.slice(0, 200)}_\n\n` : "";
  await sendText(jid, heard + (result.text || `⚠️ ${result.error}`));
}

/** Sahibin sesli mesaji: yaziya cevrilir ve yonetim komutu olarak calistirilir. */
async function runVoiceCommand(msg, content, jid) {
  let spoken = null;
  try {
    const data = await downloadMediaMessage(msg, "buffer", {});
    spoken = await transcribeAudio(data, content.audioMessage.mimetype);
  } catch (err) {
    log(`Sesli komut anlaşılamadı: ${err.message}`, "error");
    await sendText(jid, `⚠️ Sesli mesajı çözemedim: ${err.message}`);
    return;
  }
  if (!spoken) {
    await sendText(jid, "🎙️ Sesi anlayamadım efendim, tekrar söyler misiniz?");
    return;
  }
  await runAdmin(jid, adminCommand(spoken, { optional: true }), { spoken: true });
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
    // Buyuk dosyalar indirilmeden reddedilir (bellek ve kota korumasi)
    if (content.imageMessage && settings.vision && !(Number(content.imageMessage.fileLength) > MAX_IMAGE_BYTES)) {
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
    if (content.audioMessage && canTranscribe() && !(Number(content.audioMessage.fileLength) > MAX_AUDIO_BYTES)) {
      const data = await downloadMediaMessage(msg, "buffer", {});
      const spoken = await transcribeAudio(data, content.audioMessage.mimetype);
      if (spoken) return { text: `[Sesli mesaj, yazıya çevrildi] ${spoken}`, extra: { voice: true } };
    }
  } catch (err) {
    log(`Medya okunamadı: ${err.message}`, "error");
  }
  return { text: fallbackText, extra: {} };
}

async function runChat(jid) {
  if (isExempt(jid)) return; // cevap beklerken muaf listesine eklendi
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
      c.hits = (c.hits || []).filter((t) => Date.now() - t < 60 * 60 * 1000);
      if (c.hits.length >= MAX_REPLIES_PER_HOUR) {
        if (!c.limitLogged) log(`Saatlik cevap sınırına ulaşıldı, bir süre cevap verilmeyecek: ${label()}`, "error");
        c.limitLogged = true;
        return;
      }
      c.limitLogged = false;
      c.hits.push(Date.now());

      // Mesai disi: ya sabit mesaj (AI'siz) ya da AI'ya not
      let awayNote;
      if (!isWithinHours()) {
        // Ozel yazisma ya da uyku modu varken sabit mesai mesaji yerine yapay zeka cevap verir
        if (settings.hours.mode === "message" && !settings.personalMode && !activeSleep()) {
          const awaySent = getState().awaySent || {};
          if (Date.now() - (awaySent[jid] || 0) > AWAY_MESSAGE_GAP_MS) {
            const away = await localize(jid, settings.hours.message);
            await sendText(jid, away);
            appendHistory(jid, "assistant", away);
            touchChat(jid, { lastTs: Date.now(), lastText: away, lastRole: "assistant" });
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
        office,
        onOrder: async (order) => {
          log(`Yeni ${order.type} #${order.no} — ${order.customerName}`);
          touchChat(jid, { interestTs: 0 }); // siparis verdi: takip mesaji gerekmez
          await sendToOwner(formatOrder(order));
          emitHook("order.created", orderPayload(order)).catch(() => {});
        },
        onInterest: () => touchChat(jid, { interestTs: Date.now() }),
        onLookup: () => {
          // Urun sorulunca cevap hazirlanirken "Hemen bakiyorum" yazilir (ayni sohbette iki dakikada bir)
          if (!getSettings().lookupNotice || Date.now() - (c.lookupTs || 0) < LOOKUP_NOTICE_GAP_MS) return;
          c.lookupTs = Date.now();
          localize(jid, "Hemen bakıyorum, kontrol ediyorum.")
            .then((note) => sendText(jid, note))
            .then(() => sock?.sendPresenceUpdate("composing", jid).catch(() => {}))
            .catch((err) => log(`"Hemen bakıyorum" mesajı gönderilemedi: ${err.message}`, "error"));
        },
        onPriceQuery: (info) => {
          watchPrice(info, [c.meta.name, label()].filter(Boolean).join(" · ")).catch((err) => log(`Rakip fiyatları taranamadı: ${err.message}`, "error"));
        },
        onWaitlist: async (item) => {
          log(`Bekleme listesine eklendi (${label()}): ${item.product}`);
          await sendToOwner(`🔔 *Ürün bekleyen müşteri*\n📞 ${label()}${c.meta.name ? ` (${c.meta.name})` : ""}\nÜrün: ${item.product}\nGeldiğinde bana "bot ${item.product} geldi, bekleyenlere haber ver" yazabilirsin.`);
        },
        onTradeIn: async (item) => {
          log(`Takas talebi #${item.no} (${label()}): ${item.device}`);
          await sendToOwner(tradeInOwnerText(item));
        },
        onAppointment: async (item) => {
          log(`Randevu alındı (${label()}): ${item.label}`);
          await sendToOwner(`📅 *Yeni randevu*\n${item.label}\n📞 ${label()}${c.meta.name ? ` (${c.meta.name})` : ""}\nKonu: ${item.text}`);
        },
        onFeedback: async ({ happy, comment, ref }) => {
          log(`Memnuniyet cevabı (${label()}): ${happy ? "memnun" : "memnun değil"}`);
          if (!happy) await sendToOwner(`⚠️ *Memnun kalmayan müşteri*\n📞 ${label()}${c.meta.name ? ` (${c.meta.name})` : ""}${ref ? `\n${ref}` : ""}${comment ? `\n"${comment}"` : ""}\nKendisine dönüş yapmanı bekliyor.`);
        },
        onPayment: async ({ order, info, receipt: record }) => {
          log(`Ödeme bildirimi (${label()})${order ? ` #${order.no}` : ""}`);
          const text = record ? receiptOwnerText(record) : `💸 *Ödeme bildirimi*${order ? ` — ${order.type} #${order.no}` : ""}\n📞 ${label()}${c.meta.name ? ` (${c.meta.name})` : ""}${info ? `\n${info}` : ""}\nKontrol edip panelden "Ödeme alındı" olarak işaretle.`;
          const receipt = getHistory(jid).filter((m) => m.role === "user" && m.image).at(-1);
          const owner = ownerJid();
          let sent = false;
          if (receipt && owner) {
            try {
              const data = fs.readFileSync(path.join(MEDIA_DIR, path.basename(receipt.image)));
              await sendContent(owner, { image: data, mimetype: receipt.mime || "image/jpeg", caption: text });
              sent = true;
            } catch {
              /* gorsel gonderilemezse yalnizca metin */
            }
          }
          if (!sent) await sendToOwner(text);
        },
        onHandoff: async ({ reason, summary, personal }) => {
          if (personal) {
            log(`Özel mesaj iletildi (${label()})`);
            await sendToOwner(`💬 *Özel mesaj*\n👤 ${c.meta.name ? `${c.meta.name} · ` : ""}${label()}\n${summary || reason}`);
            return;
          }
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
      // Musteri sesli yazdiysa ve ayar aciksa cevap sesli de gonderilir
      if (settings.voiceAssistant.reply === "herkes" && getHistory(jid).filter((m) => m.role === "user").at(-1)?.voice) await sendVoice(jid, result.text);
      // Ozel yazismada mesajin basinda botun yazdigi gorunur
      if (result.personal && !getChat(jid)?.personal) touchChat(jid, { personal: true });
      await sendHuman(jid, result.personal ? `${botLabel()}\n${result.text}` : result.text);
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

// Ayni urun icin rakip taramasi alti saatte bir yapilir (sahibi mesaja bogmamak icin)
const PRICE_WATCH_GAP_MS = 6 * 60 * 60 * 1000;
const priceWatched = new Map(); // arama -> zaman

/** Musteri bir urun/fiyat sordugunda rakip (ve yakindaki) magaza fiyatlarini tarayip sahibine gonderir. */
async function watchPrice({ query, own }, customer) {
  if (!getSettings().priceWatch || !ownerJid()) return;
  const key = String(query || "").toLocaleLowerCase("tr").replace(/\s+/g, " ").trim();
  if (key.length < 3) return;
  const now = Date.now();
  for (const [k, ts] of priceWatched) if (now - ts > PRICE_WATCH_GAP_MS) priceWatched.delete(k);
  if (priceWatched.has(key) || priceWatched.size >= 60) return;
  priceWatched.set(key, now);
  const { rivals, nearby, location } = await comparePrices(query);
  // Rakipte daha ucuzsa haftalik "kacan satis" raporuna yazilir
  try {
    const mine = pickRelevant(JSON.parse(own).urunler, query)[0];
    for (const r of rivals) {
      const theirs = pickRelevant(r.urunler, query)[0];
      if (mine?.fiyat && theirs?.fiyat) logPriceGap({ query, ours: mine.fiyat, rival: theirs.fiyat, site: r.site });
    }
  } catch {
    /* kendi sitenin cevabi okunamadi */
  }
  const text = formatPriceComparison({ query, own, rivals, nearby, customer, location });
  if (text && (await sendToOwner(text))) log(`Rakip fiyatları sahibine gönderildi: ${key}`);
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
  const jid = msg?.key?.remoteJid;
  if (typeof jid !== "string" || !jid || isJidBroadcast(jid) || isJidNewsletter(jid) || jid === "status@broadcast") return;
  const settings = getSettings();
  if (isJidGroup(jid) && !settings.replyInGroups) return;
  // Muaf numara: mesajin icerigi hic acilmaz, kaydedilmez, okundu isaretlenmez, cevap yazilmaz.
  // Sahibin o kisiye telefondan yazdiklari da kayda girmez. (Gruplarda gonderene bakilir.)
  const group = isJidGroup(jid);
  if (!(group && msg.key.fromMe)) {
    const ids = group ? [msg.key.participant, msg.key.participantAlt] : [jid, msg.key.remoteJidAlt];
    if (await isExemptContact(group ? "" : jid, ids)) return;
  }

  const content = normalizeMessageContent(msg.message);
  const plainText = extractText(content);
  if (!plainText) return;
  const ts = Number(msg.messageTimestamp) * 1000;
  if (ts && Date.now() - ts > MAX_AGE_MS) return;

  const c = chatOf(jid);

  if (msg.key.fromMe) {
    // Botun kendi mesaji degilse isletme sahibi telefondan yazmistir: botu bu sohbette beklet.
    if (sentIds.has(msg.key.id) || isBotEcho(jid, content, plainText)) return;
    const user = jid.split("@")[0].split(":")[0];
    const selfChat = (state.me?.number && phoneOf(jid) === state.me.number) || (state.me?.lid && user === state.me.lid);
    if (selfChat) {
      // Kendi kendine yazilan sohbet: sesli mesaj ve "bot ..." ile baslayan yazilar yonetim komutudur
      if (content.audioMessage) {
        if (settings.voiceAssistant.enabled && canTranscribe()) await runVoiceCommand(msg, content, jid);
        return;
      }
      const command = adminCommand(plainText) || (sleepIntent(plainText) ? plainText : null);
      if (command) await runAdmin(jid, command);
      return;
    }
    // Sahibi telefondan birine yazdiysa uyanmistir: uyku modu kapanir, rapor gonderilir
    const asleep = activeSleep();
    if (asleep && Date.now() - asleep.since > SLEEP_GRACE_MS) await sendToOwner(setSleep(false));
    if (!getChat(jid)) return; // musteri sohbeti degil (ornegin sahibin kendi yazismalari)
    pauseForHuman(jid);
    captureLearning(jid, plainText);
    appendHistory(jid, "assistant", plainText, { by: "yetkili" });
    touchChat(jid, { lastTs: Date.now(), lastText: plainText, lastRole: "assistant" });
    return;
  }

  const phone = phoneOf(jid) || phoneOf(msg.key.remoteJidAlt) || phoneOf(msg.key.participantAlt);
  // Calisan ve tedarikci musteri degildir: calisanin yazdigi is durumu islenir, tedarikcinin yazdigi sahibine iletilir
  if (phone && !group && phone !== digits(settings.ownerNumber)) {
    const member = teamByPhone(phone);
    if (member) {
      sock?.readMessages([msg.key]).catch(() => {});
      const reply = await handleTeamText(member, content.audioMessage ? "" : plainText, { send: sendToCustomer, notifyOwner: sendToOwner });
      await sendText(jid, reply).catch((err) => log(`Çalışana cevap gönderilemedi: ${err.message}`, "error"));
      log(`Çalışandan mesaj: ${member.name}`);
      return;
    }
    const supplier = supplierByPhone(phone);
    if (supplier) {
      await sendToOwner(`📦 *${supplier.name} (tedarikçi) yazdı*\n${plainText.slice(0, 1200)}`);
      log(`Tedarikçiden mesaj: ${supplier.name}`);
      return;
    }
  }
  if (phone && phone === digits(settings.ownerNumber) && !isJidGroup(jid)) {
    if (phone === state.me?.number) return; // kendine not
    // Sahibi baska bir numaradan "bot ..." yazarsa ya da sesli mesaj gonderirse yonetim komutu;
    // diger mesajlari musteri gibi islenir (deneme icin)
    if (content.audioMessage && settings.voiceAssistant.enabled && canTranscribe()) {
      sock?.readMessages([msg.key]).catch(() => {});
      await runVoiceCommand(msg, content, jid);
      return;
    }
    const command = content.audioMessage ? null : adminCommand(plainText);
    if (command) {
      sock?.readMessages([msg.key]).catch(() => {});
      await runAdmin(jid, command);
      return;
    }
  } else if (settings.replyMode === "izinli" && !isAllowedNumber(phone, settings.allowNumbers)) {
    return; // yalnizca izin verilen kisilere cevap verilir; digerleri kaydedilmez
  }

  // WhatsApp adi yazanin elindedir: satir sonlari atilir ve kisaltilir (talimat gibi gorunen adlara karsi)
  c.meta = { phone, name: String(msg.pushName || c.meta.name || "").replace(/[\r\n\u2028\u2029]+/g, " ").trim().slice(0, 40) };
  // Bot bu sohbette kapaliysa medya indirilmez / yaziya cevrilmez
  const active = settings.botEnabled && Date.now() >= c.pausedUntil && !isBotOff(jid);
  const { text, extra } = active ? await readMedia(msg, content, plainText) : { text: plainText, extra: {} };
  appendHistory(jid, "user", text.slice(0, 4000), extra);
  touchChat(jid, { phone, name: c.meta.name, lastTs: Date.now(), lastText: text.slice(0, 200), lastRole: "user" });
  bumpStat("customers", jid);
  // Yazilan dil hatirlanir: hazir bildirimler (siparis, tamir, randevu) o dile cevrilir
  if (settings.multilingual) {
    const lang = detectLang(plainText);
    if (lang && lang !== getChat(jid)?.lang) touchChat(jid, { lang });
  }
  sock?.readMessages([msg.key]).catch(() => {});
  // Kampanya mesajindan sonra "DUR" yazan musterinin izni yapay zekaya gitmeden kapatilir
  const chatInfo = getChat(jid);
  if (chatInfo?.promo === true && isStopWord(plainText) && Date.now() - (chatInfo.promoTs || 0) < 7 * 24 * 60 * 60 * 1000) {
    touchChat(jid, { promo: false, promoAt: Date.now() });
    await sendToCustomer(jid, "Kampanya mesajları kapatıldı. Tekrar almak isterseniz yazmanız yeterli.");
    log(`Kampanya izni kapatıldı: ${phone || "müşteri"}`);
    return;
  }
  const sleeping = activeSleep();
  if (sleeping && !isJidGroup(jid)) setState({ sleep: noteSleepContact(sleeping, { id: jid, name: c.meta.name, phone, text }) });

  if (!settings.botEnabled || Date.now() < c.pausedUntil || isBotOff(jid)) return;
  clearTimeout(c.timer);
  c.timer = setTimeout(() => runChat(jid), DEBOUNCE_MS);
  // Musteri mesaji gonderir gondermez "yaziyor..." gorur
  if (!c.running && isWithinHours()) sock?.sendPresenceUpdate("composing", jid).catch(() => {});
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

// Ofis isleri (dekont, teklif, tedarikci, is atama): panel, sahibin komutlari ve musteri sohbeti ayni adimlari kullanir
export const office = officeActions({
  sendToCustomer,
  sendToOwner,
  sendToNumber,
  sendDocument,
  notifyCustomer,
  log,
  botNumber: () => state.me?.number || "",
});

/**
 * Sabit hat / santral bildirimi: cevapsiz aramada arayana WhatsApp'tan donulur; sesli mesajin yazisi varsa
 * musteri mesaji gibi islenir ve bot cevap verir. Doner: { replied, queued }
 */
export async function handleLineCall({ phone, text = "" }) {
  const number = digits(phone);
  if (number.length < 10 || number.length > 15) throw new Error("Arayan numara anlaşılamadı");
  if (!sock || state.connection !== "bagli") throw new Error("WhatsApp bağlı değil");
  const jid = `${number}@s.whatsapp.net`;
  if (await isExemptContact(jid, [jid])) return { replied: false, queued: false, exempt: true };
  const said = String(text || "").replace(/\s+/g, " ").trim().slice(0, 1500);
  if (!said) return { replied: await replyToCall(jid, number), queued: false };
  if (!mayReplyToCall(jid, number)) return { replied: false, queued: false };
  callReplied.set(jid, Date.now());
  const c = chatOf(jid);
  c.meta = { phone: number, name: c.meta.name || getChat(jid)?.name || "" };
  appendHistory(jid, "user", `[Telefonla aradı ve şu mesajı bıraktı] ${said}`);
  touchChat(jid, { phone: number, name: c.meta.name, lastTs: Date.now(), lastText: `📞 ${said.slice(0, 180)}`, lastRole: "user" });
  await sendToOwner(`📞 *Hattan mesaj bırakıldı*\n+${number}\n"${said.slice(0, 600)}"\nBot WhatsApp'tan cevap veriyor.`);
  clearTimeout(c.timer);
  c.timer = setTimeout(() => runChat(jid), DEBOUNCE_MS);
  return { replied: false, queued: true };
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

// WhatsApp "oturum kapandi" derse oturum hemen silinmez: gecici bir hata olabilir, ayni oturumla bir kez daha denenir.
const LOGOUT_RETRY_MS = Number(process.env.LOGOUT_RETRY_MS) || 5000;
const LOGOUT_RETRY_GAP_MS = 10 * 60 * 1000; // bu sure icinde ikinci kez kapanirsa gercekten kapanmistir
let logoutAsked = false; // panelden "baglantiyi kes" denildi
let logoutRetryAt = 0;

/** Kapanma nedeni (kisisel bilgi icermez): "conflict device_removed", "Connection Failure 401" gibi. */
function closeDetail(error) {
  const data = error?.data;
  const attrs = data?.attrs || (data && typeof data === "object" ? data : {});
  const parts = [data?.tag || error?.message, attrs.type, attrs.reason || attrs.code].filter((x) => typeof x === "string" || typeof x === "number");
  return parts.join(" ").replace(/\d{7,}/g, "…").slice(0, 100) || "neden belirtilmedi";
}

/** Baglanti gecmisi diske yazilir: guncelleme ya da yeniden baslatma gunlugu silse de neden kaybolmaz. */
function noteConnection(event, detail = "") {
  setState({ connections: [{ at: Date.now(), event, detail }, ...(getState().connections || [])].slice(0, 20) });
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
      noteConnection("baglandi");
    }
    if (update.connection === "close") {
      const code = update.lastDisconnect?.error?.output?.statusCode;
      state.qr = null;
      state.me = null;
      state.pairingCode = null;
      if (code === DisconnectReason.loggedOut) {
        const detail = closeDetail(update.lastDisconnect?.error);
        const asked = logoutAsked;
        logoutAsked = false;
        if (!asked && authState.creds.account && Date.now() - logoutRetryAt > LOGOUT_RETRY_GAP_MS) {
          logoutRetryAt = Date.now();
          noteConnection("yeniden_deneme", detail);
          log(`WhatsApp oturumu kapattı (${detail}); aynı oturumla bir kez daha deneniyor.`, "error");
          state.connection = "baglaniyor";
          setTimeout(() => startWhatsApp().catch((e) => log(`Başlatılamadı: ${e.message}`, "error")), LOGOUT_RETRY_MS);
          return;
        }
        if (authState.creds.account) noteConnection(asked ? "panelden_kesildi" : "whatsapp_kapatti", detail);
        log(`WhatsApp oturumu ${asked ? "panelden kesildi" : `kapatıldı (${detail})`}; yeni QR hazırlanıyor.`);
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

  const onContacts = (list) => {
    if (myGeneration !== generation) return;
    rememberContacts(list).catch((err) => log(`Rehber işlenemedi: ${err.message}`, "error"));
  };
  socket.ev.on("contacts.upsert", onContacts);
  socket.ev.on("contacts.update", onContacts);
  socket.ev.on("messaging-history.set", ({ contacts }) => onContacts(contacts)); // yalnizca kisi adlari; mesajlar alinmaz

  socket.ev.on("call", (calls) => {
    if (myGeneration !== generation) return;
    for (const call of calls) handleCall(call).catch((err) => log(`Arama işlenemedi: ${err.message}`, "error"));
  });

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    if (myGeneration !== generation || (type !== "notify" && type !== "append")) return;
    for (const msg of messages || []) {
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
  logoutAsked = state.connection === "bagli";
  try {
    await sock?.logout();
  } catch {
    // Baglanti yoksa oturum dosyalarini silip bastan basla
    logoutAsked = false;
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    await startWhatsApp();
  }
}

// ---------- Gunluk ozet zamanlayicisi ----------
let summaryTimer = null;
export function startDailySummary() {
  if (summaryTimer) return;
  let busy = false; // sunum hazirlamak bir dakikadan uzun surebilir: ust uste calismasin
  summaryTimer = setInterval(async () => {
    if (state.connection !== "bagli" || busy) return;
    busy = true;
    try {
      // "Uyandim" denmediyse uyku modu suresi dolunca kendiliginden kapanir
      if (getState().sleep && !activeSleep()) await sendToOwner(setSleep(false));
      await runAgenda().catch((err) => log(`Ajanda işlenemedi: ${err.message}`, "error"));
      await sendFollowUp().catch((err) => log(`Takip mesajı gönderilemedi: ${err.message}`, "error"));
      await remindOrders().catch((err) => log(`Sipariş hatırlatması gönderilemedi: ${err.message}`, "error"));
      await runAutomation({ sendToCustomer, sendToOwner, sendToNumber, log, isBotOff }).catch((err) => log(`Otomatik işler çalıştırılamadı: ${err.message}`, "error"));
      if (isBriefDue() && (await sendToOwner(buildMorningBrief(getAgenda())))) {
        setState({ lastBriefDate: dayKey() });
        log("Sabah ajandası gönderildi");
      }
      if (isSummaryDue() && ownerJid()) {
        setState({ lastSummaryDate: dayKey() }); // once isaretle: hata olursa her dakika yeniden denenmesin
        if (await sendDailyReport().catch(() => false)) log("Günlük özet gönderildi");
      }
    } finally {
      busy = false;
    }
  }, 60 * 1000);
  summaryTimer.unref();
}

/** Gunluk ozeti sahibine gonderir: ayar aciksa yapay zekanin anlattigi sunum (yazili + sesli), degilse duz ozet. */
export async function sendDailyReport() {
  const settings = getSettings();
  const jid = ownerJid();
  if (!jid) return false;
  let text = null;
  if (settings.dailySummary.presentation) {
    // Zamanlanmis sunum yalnizca okur: musteri metinleri hicbir islemi tetikleyemez
    const result = await generateAdminReply({ text: presentationCommand(), spoken: true, readOnly: true });
    if (result.text) text = result.text;
    else log(`Günlük sunum hazırlanamadı, düz özet gönderiliyor: ${result.error}`, "error");
  }
  if (!(await sendToOwner(text ? `📊 *Günlük sunum*\n\n${text}` : buildDailySummary()))) return false;
  if (text && settings.voiceAssistant.reply !== "kapali") await sendVoice(jid, text);
  return true;
}

/** Hala onaylanmamis siparisleri sahibine hatirlatir (gunduz, kayit basina en fazla uc kez). */
async function remindOrders() {
  const hour = new Date().getHours();
  if (hour < 9 || hour >= 21) return;
  const due = ordersToRemind(getOrders());
  if (!due.length || !(await sendToOwner(buildOrderReminder(due)))) return;
  for (const order of due) updateOrder(order.no, { remindedAt: Date.now(), remindCount: (order.remindCount || 0) + 1 });
  log(`Bekleyen ${due.length} kayıt sahibine hatırlatıldı`);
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
  const text = await localize(jid, settings.followUp.message);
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
