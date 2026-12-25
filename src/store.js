// Basit JSON dosya deposu: ayarlar, siparisler, sohbet gecmisi.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Masaustu uygulamasi veri klasorunu BOT_DATA_DIR ile belirler.
export const DATA_DIR = process.env.BOT_DATA_DIR || path.join(here, "..", "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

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

// ---------- Ayarlar ----------
export const DEFAULT_SETTINGS = {
  botEnabled: true,
  businessType: "eticaret",
  businessName: "",
  businessInfo: "",
  extraInstructions: "",
  site: { type: "none", url: "", searchUrl: "", wcKey: "", wcSecret: "" },
  ownerNumber: "",
  notifyOwner: true,
  replyInGroups: false,
  ignoreNumbers: "",
  pauseAfterHumanMinutes: 30,
  historyLimit: 20,
  ai: { apiKey: "", model: "claude-opus-5-6", effort: "low" },
};

function mergeSettings(saved) {
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    site: { ...DEFAULT_SETTINGS.site, ...(saved?.site || {}) },
    ai: { ...DEFAULT_SETTINGS.ai, ...(saved?.ai || {}) },
  };
}

let settings = mergeSettings(readJson("settings.json", {}));

export const getSettings = () => settings;

export function saveSettings(patch) {
  const next = mergeSettings({
    ...settings,
    ...patch,
    site: { ...settings.site, ...(patch.site || {}) },
    ai: { ...settings.ai, ...(patch.ai || {}) },
  });
  settings = next;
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

export function setOrderStatus(no, status) {
  const order = orders.find((o) => o.no === no);
  if (!order) return null;
  order.status = status;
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
// { [chatId]: [{ role: "user" | "assistant", text, ts }] }
let conversations = readJson("conversations.json", {});
let saveTimer = null;

function scheduleConversationSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeJson("conversations.json", conversations);
  }, 1500);
}

export function getHistory(chatId) {
  return conversations[chatId] || [];
}

export function appendHistory(chatId, role, text) {
  const list = (conversations[chatId] ||= []);
  list.push({ role, text, ts: Date.now() });
  const limit = Math.max(4, Number(settings.historyLimit) || 20);
  if (list.length > limit) list.splice(0, list.length - limit);
  scheduleConversationSave();
}

export function clearHistory(chatId) {
  delete conversations[chatId];
  scheduleConversationSave();
}
