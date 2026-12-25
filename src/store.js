// Basit JSON dosya deposu: ayarlar, siparisler, sohbet gecmisi, sohbet bilgileri, sayaclar.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Masaustu uygulamasi ve sunucu kurulumu veri klasorunu BOT_DATA_DIR ile belirler.
export const DATA_DIR = process.env.BOT_DATA_DIR || path.join(here, "..", "data");
export const MEDIA_DIR = path.join(DATA_DIR, "media");
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const file = (name) => path.join(DATA_DIR, name);

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file(name), "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(name, value) {
  const tmp = file(name) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file(name));
}

// Sik degisen dosyalar icin gecikmeli yazma
const pendingSaves = new Map();
function saveSoon(name, getValue) {
  if (pendingSaves.has(name)) return;
  pendingSaves.set(
    name,
    setTimeout(() => {
      pendingSaves.delete(name);
      writeJson(name, getValue());
    }, 1500),
  );
}

// ---------- Ayarlar ----------
export const DEFAULT_SETTINGS = {
  botEnabled: true,
  businessType: "eticaret",
  businessName: "",
  businessInfo: "",
  extraInstructions: "",
  site: { type: "none", url: "", searchUrl: "", wcKey: "", wcSecret: "", createOrders: false },
  ownerNumber: "",
  notifyOwner: true,
  replyInGroups: false,
  ignoreNumbers: "",
  pauseAfterHumanMinutes: 30,
  historyLimit: 20,
  vision: true, // musterinin gonderdigi fotograflari anla
  sendImages: true, // sorulan urunun gorselini gonder
  hours: {
    enabled: false,
    start: "09:00",
    end: "18:00",
    days: [1, 2, 3, 4, 5, 6], // 0 = Pazar
    mode: "note", // note: bot cevaplar ama mesai disi oldugunu belirtir | message: yalnizca sabit mesaj
    message: "Şu an mesai saatleri dışındayız. Mesajınızı aldık, mesai başladığında size döneceğiz.",
  },
  dailySummary: { enabled: false, time: "21:00" },
  voice: { enabled: false, provider: "groq", apiKey: "" },
  ai: { apiKey: "", model: "claude-opus-5-6", effort: "low" },
};

const isPlainObject = (v) => v && typeof v === "object" && !Array.isArray(v);

// Varsayilanlarin ustune kayitli degerleri bindirir (ic ice nesneler bir seviye birlestirilir).
function mergeSettings(saved = {}) {
  const out = {};
  for (const [key, def] of Object.entries(DEFAULT_SETTINGS)) {
    const value = saved[key];
    if (isPlainObject(def)) out[key] = { ...def, ...(isPlainObject(value) ? value : {}) };
    else out[key] = value === undefined ? def : value;
  }
  return out;
}

let settings = mergeSettings(readJson("settings.json", {}));

export const getSettings = () => settings;

export function saveSettings(patch) {
  const next = { ...settings };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    next[key] = isPlainObject(DEFAULT_SETTINGS[key]) ? { ...settings[key], ...(isPlainObject(value) ? value : {}) } : value;
  }
  settings = mergeSettings(next);
  writeJson("settings.json", settings);
  return settings;
}

// ---------- Siparisler ----------
let orders = readJson("orders.json", []);

export const getOrders = () => orders;

export function addOrder(order) {
  const no = orders.reduce((max, o) => Math.max(max, o.no || 0), 1000) + 1;
  const saved = { no, status: "yeni", createdAt: new Date().toISOString(), ...order };
  orders.unshift(saved);
  writeJson("orders.json", orders);
  return saved;
}

export function updateOrder(no, patch) {
  const order = orders.find((o) => o.no === no);
  if (!order) return null;
  Object.assign(order, patch);
  writeJson("orders.json", orders);
  return order;
}

export function deleteOrder(no) {
  const before = orders.length;
  orders = orders.filter((o) => o.no !== no);
  if (orders.length !== before) writeJson("orders.json", orders);
  return orders.length !== before;
}

// ---------- Sohbet gecmisi ----------
// { [chatId]: [{ role: "user" | "assistant", text, ts, image?, mime?, by? }] }
let conversations = readJson("conversations.json", {});

export function getHistory(chatId) {
  return conversations[chatId] || [];
}

/** extra: { image: "dosya.jpg", mime } (musteri fotografi) veya { by: "yetkili" } */
export function appendHistory(chatId, role, text, extra = {}) {
  const list = (conversations[chatId] ||= []);
  list.push({ role, text, ts: Date.now(), ...extra });
  const limit = Math.max(4, Number(settings.historyLimit) || 20);
  if (list.length > limit) {
    for (const old of list.splice(0, list.length - limit)) {
      if (old.image) fs.rm(path.join(MEDIA_DIR, path.basename(old.image)), { force: true }, () => {});
    }
  }
  saveSoon("conversations.json", () => conversations);
}

export function clearHistory(chatId) {
  delete conversations[chatId];
  saveSoon("conversations.json", () => conversations);
}

// ---------- Sohbet bilgileri (panelin Sohbetler sekmesi) ----------
// { [chatId]: { phone, name, botOff, lastTs, lastText, lastRole } }
let chats = readJson("chats.json", {});

export const getChats = () => chats;
export const getChat = (chatId) => chats[chatId] || null;

export function touchChat(chatId, patch) {
  chats[chatId] = { phone: "", name: "", botOff: false, ...chats[chatId], ...patch };
  saveSoon("chats.json", () => chats);
  return chats[chatId];
}

// ---------- Kalici kucuk durum: gunluk sayaclar, son ozet tarihi, mesai disi bildirimleri ----------
let state = { stats: {}, lastSummaryDate: "", awaySent: {}, ...readJson("state.json", {}) };

export const getState = () => state;

export function setState(patch) {
  state = { ...state, ...patch };
  saveSoon("state.json", () => state);
}

export const dayKey = (date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** Gunluk sayac: replies, handoffs, customers (benzersiz) */
export function bumpStat(key, uniqueId) {
  const day = dayKey();
  const stats = { ...state.stats };
  const today = { replies: 0, handoffs: 0, customers: [], ...stats[day] };
  if (uniqueId !== undefined) {
    if (!today.customers.includes(uniqueId)) today.customers = [...today.customers, uniqueId].slice(-2000);
  } else {
    today[key] = (today[key] || 0) + 1;
  }
  stats[day] = today;
  for (const old of Object.keys(stats).sort().slice(0, -14)) delete stats[old]; // son 14 gun
  setState({ stats });
}
