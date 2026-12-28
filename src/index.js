// Giris noktasi: yonetim paneli (yalnizca bu bilgisayardan erisilir) + WhatsApp botu.
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  MEDIA_DIR,
  getSettings,
  saveSettings,
  getOrders,
  updateOrder,
  deleteOrder,
  getHistory,
  appendHistory,
  clearHistory,
  getChat,
  touchChat,
  getAgenda,
  addAgenda,
  updateAgenda,
  deleteAgenda,
  getLearned,
  addLearned,
  updateLearned,
  deleteLearned,
} from "./store.js";
import { PRESETS } from "./presets.js";
import { searchProducts, clearSearchCache } from "./products.js";
import { generateReply } from "./ai.js";
import {
  startWhatsApp,
  stopWhatsApp,
  logoutWhatsApp,
  getStatus,
  log,
  sendToOwner,
  formatOrder,
  requestPairing,
  listChats,
  setChatBot,
  sendManual,
  startDailySummary,
  setSleep,
  isSleeping,
  notifyCustomer,
  office,
  sendDailyReport,
  refreshContacts,
} from "./whatsapp.js";
import { listContacts, upsertContacts, bulkExempt, parseVcf, contactCount, MAX_EXEMPT } from "./contacts.js";
import { VOICES, hasFfmpeg } from "./voice.js";
import { listGeminiModels } from "./gemini.js";
import { testNvidia, NVIDIA_MODEL_RE } from "./nvidia.js";
import { parseWhen, botLabel } from "./extras.js";
import { flushSaves, parseExemptList, formatExemptList } from "./store.js";

const TIMEZONES = ["Europe/Istanbul", "Asia/Nicosia", "Europe/Berlin", "Europe/London", "Europe/Amsterdam", "Asia/Baku", "Asia/Dubai"];
import { ordersToCsv, isWithinHours, VOICE_PROVIDERS, parseAllowList, formatAllowList } from "./extras.js";
import { checkForUpdate, applyUpdate, getUpdateState } from "./updater.js";
import { installAuth, authEnabled, isLocalOnly, PANEL_HOST, isOwner } from "./auth.js";
import { installFeatureRoutes, sanitizeFeatureSettings } from "./feature-routes.js";
import { getRepairs, isRepairOpen, getTradeIns } from "./features.js";
import { installOfficeRoutes, sanitizeOfficeSettings, maskOfficeSettings } from "./office-routes.js";
import { installChannels } from "./channels.js";
import { getReceipts, debtsDueForOwner, getQuotes, getSupplies } from "./office.js";

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

// Zorunlu guncelleme: yeni surum varsa bot calismaz; once kurulmaya calisilir.
async function enforceUpdate() {
  const update = await checkForUpdate();
  if (!update.required) return false;
  log(`Zorunlu güncelleme: sürüm ${update.latest} (kurulu: ${update.version})`);
  stopWhatsApp();
  if (!(await applyUpdate())) log(getUpdateState().message, "error");
  return true;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3400;
const TEST_CHAT = "panel-test";
const ORDER_STATUSES = ["yeni", "onaylandi", "tamamlandi", "iptal"];

const app = express();

// Yerel modda panel yalnizca bu bilgisayardan kullanilir (DNS rebinding'e karsi Host kontrolu).
// Sunucu modunda (PANEL_HOST disariya acik) erisim sifreli girisle korunur.
if (isLocalOnly) {
  app.use((req, res, next) => {
    const host = (req.headers.host || "").replace(/:\d+$/, "");
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]") return res.status(403).send("Forbidden");
    next();
  });
}
app.disable("x-powered-by");
// Guvenlik basliklari: panel baska bir sitenin icinde gosterilemez, yalnizca kendi kaynaklarini yukler.
app.use((req, res, next) => {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  next();
});
// Disariya acik kapilar (web sitesi sohbeti, Instagram, santral, takvim): kendi anahtarlari ve sinirlari vardir,
// panel oturumu kullanmazlar; bu yuzden giris kontrolunden ve JSON zorunlulugundan once kurulur.
installChannels(app);
// Degisiklik yapan istekler JSON olmali: baska bir sitenin gizlice (form/no-cors ile) istek gondermesini onler.
app.use((req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method) || /^application\/json\b/i.test(req.headers["content-type"] || "")) return next();
  res.status(415).json({ error: "JSON gerekli" });
});
// Rehber ve uzun muaf listesi buyuk govde tasir: bunlar ancak giris kontrolunden sonra okunur.
const BIG_BODY_PATHS = new Set(["/api/contacts/import", "/api/exempt/bulk", "/api/settings"]);
const smallJson = express.json({ limit: "200kb" });
app.use((req, res, next) => (BIG_BODY_PATHS.has(req.path) ? next() : smallJson(req, res, next)));
installAuth(app, { log });
app.use((req, res, next) => (BIG_BODY_PATHS.has(req.path) ? express.json({ limit: "6mb" })(req, res, next) : next()));
app.use(express.static(path.join(here, "..", "public")));

// Guncelleme bekleniyorken panel kilitlidir: yalnizca durum ve guncelleme uclari calisir.
app.use("/api", (req, res, next) => {
  if (getUpdateState().required && req.path !== "/status" && req.path !== "/update") {
    return res.status(423).json({ error: "Güncelleme gerekli" });
  }
  next();
});

app.post("/api/update", async (req, res) => {
  await checkForUpdate();
  const ok = await applyUpdate();
  res.json({ ok, update: getUpdateState() });
});

function publicSettings() {
  const s = structuredClone(getSettings());
  s.ai.apiKeySet = Boolean(s.ai.apiKey);
  s.ai.apiKey = "";
  s.ai.geminiKeySet = Boolean(s.ai.geminiKey);
  s.ai.geminiKey = "";
  s.ai.nvidiaKeySet = Boolean(s.ai.nvidiaKey);
  s.ai.nvidiaKey = "";
  s.site.wcSecretSet = Boolean(s.site.wcSecret);
  s.site.wcSecret = "";
  s.voice.apiKeySet = Boolean(s.voice.apiKey);
  s.voice.apiKey = "";
  s.staff = s.staff.map(({ id, name }) => ({ id, name })); // sifre ozetleri panele gitmez
  return maskOfficeSettings(s);
}

app.get("/api/status", (req, res) => {
  const s = getSettings();
  // Calisan yalnizca baglanti durumunu gorur (QR kodu, kayitlar ve ayarlar gitmez)
  if (!isOwner(req)) {
    return res.json({ role: "personel", user: req.user?.name || "", connection: getStatus().connection, botEnabled: s.botEnabled, authEnabled, newOrders: getOrders().filter((o) => o.status === "yeni").length });
  }
  res.json({
    role: "sahip",
    openRepairs: getRepairs().filter(isRepairOpen).length,
    pendingTrades: getTradeIns().filter((t) => t.status === "bekliyor").length,
    officeTodo:
      getReceipts().filter((r) => r.status === "bekliyor" && !r.test).length +
      debtsDueForOwner().length +
      getQuotes().filter((q) => q.status === "taslak" && !q.test).length +
      getSupplies().filter((x) => x.status === "taslak").length,
    ...getStatus(),
    botEnabled: s.botEnabled,
    newOrders: getOrders().filter((o) => o.status === "yeni").length,
    update: getUpdateState(),
    authEnabled,
    withinHours: isWithinHours(),
    botTime: new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" }),
    agendaCount: getAgenda().filter((a) => !a.done).length,
    sleeping: isSleeping(),
  });
});

// Uyku modu: acikken yazan ve arayanlara sahibinin uyudugu soylenir, kapaninca rapor WhatsApp'tan gonderilir
app.post("/api/sleep", async (req, res) => {
  const on = req.body?.on === true;
  const was = isSleeping();
  const message = setSleep(on);
  if (!on && was) await sendToOwner(message);
  res.json({ sleeping: isSleeping(), message });
});

app.get("/api/presets", (req, res) => {
  res.json(Object.entries(PRESETS).map(([key, p]) => ({ key, label: p.label, recordLabel: p.recordLabel })));
});

app.get("/api/settings", (req, res) => res.json(publicSettings()));

app.post("/api/settings", (req, res) => {
  const body = req.body || {};
  const patch = {};
  for (const key of ["botEnabled", "notifyOwner", "replyInGroups", "vision", "sendImages", "notifyCustomer", "webSearch", "humanTyping", "priceWatch", "personalMode", "lookupNotice", "callVoice"]) {
    if (typeof body[key] === "boolean") patch[key] = body[key];
  }
  if (typeof body.ignoreNumbers === "string") patch.ignoreNumbers = formatExemptList(parseExemptList(body.ignoreNumbers.slice(0, 400000)).slice(0, MAX_EXEMPT));
  for (const key of ["businessName", "businessInfo", "extraInstructions", "ownerNumber", "paymentInfo"]) {
    if (typeof body[key] === "string") patch[key] = body[key].slice(0, 20000);
  }
  if (["kapali", "cevapsiz", "hemen"].includes(body.callReply)) patch.callReply = body.callReply;
  if (typeof body.callReplyText === "string") patch.callReplyText = body.callReplyText.replace(/\s+/g, " ").trim().slice(0, 500);
  if (typeof body.ownerName === "string") patch.ownerName = body.ownerName.replace(/[\n\r"*_]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  if (typeof body.location === "string") patch.location = body.location.replace(/[\n\r"]/g, " ").trim().slice(0, 80);
  if (["herkes", "izinli"].includes(body.replyMode)) patch.replyMode = body.replyMode;
  if (typeof body.allowNumbers === "string") patch.allowNumbers = formatAllowList(parseAllowList(body.allowNumbers.slice(0, 20000)).slice(0, 500));
  if (typeof body.competitors === "string") {
    patch.competitors = body.competitors.split(/[\s,;]+/).map((v) => v.trim().slice(0, 200)).filter((v) => /^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(v)).slice(0, 5).join("\n");
  }
  if (typeof body.competitorWatch === "string") {
    patch.competitorWatch = body.competitorWatch.split(/[,;\n]+/).map((v) => v.replace(/\s+/g, " ").trim().slice(0, 60)).filter(Boolean).slice(0, 3).join(", ");
  }
  if (body.orderReminder && typeof body.orderReminder === "object") {
    const reminder = {};
    if (typeof body.orderReminder.enabled === "boolean") reminder.enabled = body.orderReminder.enabled;
    if (body.orderReminder.hours !== undefined) reminder.hours = Math.min(48, Math.max(1, Math.round(Number(body.orderReminder.hours) || 3)));
    patch.orderReminder = reminder;
  }
  if (body.voiceAssistant && typeof body.voiceAssistant === "object") {
    const assistant = {};
    if (typeof body.voiceAssistant.enabled === "boolean") assistant.enabled = body.voiceAssistant.enabled;
    if (["kapali", "sahip", "herkes"].includes(body.voiceAssistant.reply)) assistant.reply = body.voiceAssistant.reply;
    if (Object.hasOwn(VOICES, body.voiceAssistant.voice)) assistant.voice = body.voiceAssistant.voice;
    patch.voiceAssistant = assistant;
  }
  if (typeof body.businessType === "string" && PRESETS[body.businessType]) patch.businessType = body.businessType;
  if (body.pauseAfterHumanMinutes !== undefined) {
    patch.pauseAfterHumanMinutes = Math.min(1440, Math.max(0, Number(body.pauseAfterHumanMinutes) || 0));
  }
  if (body.site && typeof body.site === "object") {
    const site = {};
    if (["none", "woocommerce", "shopify", "generic"].includes(body.site.type)) site.type = body.site.type;
    for (const key of ["url", "searchUrl", "wcKey"]) {
      if (typeof body.site[key] === "string") site[key] = body.site[key].trim().slice(0, 500);
    }
    // Bos birakilan gizli alanlar mevcut degeri korur
    if (typeof body.site.wcSecret === "string" && body.site.wcSecret.trim()) site.wcSecret = body.site.wcSecret.trim();
    if (typeof body.site.createOrders === "boolean") site.createOrders = body.site.createOrders;
    patch.site = site;
  }
  const isTime = (v) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  if (body.hours && typeof body.hours === "object") {
    const hours = {};
    if (typeof body.hours.enabled === "boolean") hours.enabled = body.hours.enabled;
    if (isTime(body.hours.start)) hours.start = body.hours.start;
    if (isTime(body.hours.end)) hours.end = body.hours.end;
    if (Array.isArray(body.hours.days)) {
      hours.days = [...new Set(body.hours.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))];
    }
    if (["note", "message"].includes(body.hours.mode)) hours.mode = body.hours.mode;
    if (typeof body.hours.message === "string" && body.hours.message.trim()) {
      hours.message = body.hours.message.trim().slice(0, 1000);
    }
    patch.hours = hours;
  }
  if (typeof body.assistantName === "string") patch.assistantName = body.assistantName.replace(/[\n\r"]/g, " ").trim().slice(0, 40);
  if (["samimi", "resmi"].includes(body.tone)) patch.tone = body.tone;
  if (["iade", "kibar"].includes(body.rudeReply)) patch.rudeReply = body.rudeReply;
  if (typeof body.timezone === "string" && (body.timezone === "" || TIMEZONES.includes(body.timezone))) patch.timezone = body.timezone;
  if (body.morningBrief && typeof body.morningBrief === "object") {
    const brief = {};
    if (typeof body.morningBrief.enabled === "boolean") brief.enabled = body.morningBrief.enabled;
    if (isTime(body.morningBrief.time)) brief.time = body.morningBrief.time;
    patch.morningBrief = brief;
  }
  if (body.dailySummary && typeof body.dailySummary === "object") {
    const summary = {};
    if (typeof body.dailySummary.enabled === "boolean") summary.enabled = body.dailySummary.enabled;
    if (isTime(body.dailySummary.time)) summary.time = body.dailySummary.time;
    if (typeof body.dailySummary.presentation === "boolean") summary.presentation = body.dailySummary.presentation;
    patch.dailySummary = summary;
  }
  if (body.followUp && typeof body.followUp === "object") {
    const followUp = {};
    if (typeof body.followUp.enabled === "boolean") followUp.enabled = body.followUp.enabled;
    if (body.followUp.hours !== undefined) followUp.hours = Math.min(72, Math.max(1, Math.round(Number(body.followUp.hours) || 24)));
    if (typeof body.followUp.message === "string" && body.followUp.message.trim()) {
      followUp.message = body.followUp.message.trim().slice(0, 1000);
    }
    patch.followUp = followUp;
  }
  if (body.voice && typeof body.voice === "object") {
    const voice = {};
    if (typeof body.voice.enabled === "boolean") voice.enabled = body.voice.enabled;
    if (VOICE_PROVIDERS[body.voice.provider]) voice.provider = body.voice.provider;
    if (typeof body.voice.apiKey === "string" && body.voice.apiKey.trim()) voice.apiKey = body.voice.apiKey.trim();
    if (body.voice.clearApiKey === true) voice.apiKey = "";
    patch.voice = voice;
  }
  if (body.ai && typeof body.ai === "object") {
    const ai = {};
    if (typeof body.ai.model === "string" && /^claude-[a-z0-9-]+$/.test(body.ai.model)) ai.model = body.ai.model;
    if (["low", "medium", "high"].includes(body.ai.effort)) ai.effort = body.ai.effort;
    if (typeof body.ai.apiKey === "string" && body.ai.apiKey.trim()) ai.apiKey = body.ai.apiKey.trim();
    if (body.ai.clearApiKey === true) ai.apiKey = "";
    if (["claude", "gemini", "nvidia"].includes(body.ai.provider)) ai.provider = body.ai.provider;
    if (typeof body.ai.nvidiaModel === "string" && NVIDIA_MODEL_RE.test(body.ai.nvidiaModel)) ai.nvidiaModel = body.ai.nvidiaModel;
    if (typeof body.ai.nvidiaKey === "string" && body.ai.nvidiaKey.trim()) ai.nvidiaKey = body.ai.nvidiaKey.trim().slice(0, 200);
    if (body.ai.clearNvidiaKey === true) ai.nvidiaKey = "";
    if (typeof body.ai.geminiModel === "string" && /^gemini-[a-z0-9.-]{1,60}$/.test(body.ai.geminiModel)) ai.geminiModel = body.ai.geminiModel;
    if (typeof body.ai.geminiKey === "string" && body.ai.geminiKey.trim()) ai.geminiKey = body.ai.geminiKey.trim().slice(0, 200);
    if (body.ai.clearGeminiKey === true) ai.geminiKey = "";
    patch.ai = ai;
  }
  Object.assign(patch, sanitizeFeatureSettings(body), sanitizeOfficeSettings(body));
  saveSettings(patch);
  if (patch.site) clearSearchCache(); // site ya da anahtar degistiyse eski sonuclar gecersiz
  log("Ayarlar kaydedildi");
  res.json(publicSettings());
});

app.get("/api/orders", (req, res) => res.json(getOrders()));

// Excel'de acilan siparis listesi
app.get("/api/orders.csv", (req, res) => {
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="siparisler-${stamp}.csv"`);
  res.send(ordersToCsv(getOrders()));
});

// Kargo takip bilgisi: musteri siparisini sordugunda bot bunu soyler.
app.post("/api/orders/:no/tracking", async (req, res) => {
  const before = getOrders().find((o) => o.no === Number(req.params.no));
  if (!before) return res.status(404).json({ error: "Kayıt bulunamadı" });
  const tracking = String(req.body?.tracking || "").trim().slice(0, 300);
  const changed = tracking !== (before.tracking || "");
  const order = updateOrder(before.no, { tracking });
  const notified = changed && tracking ? await notifyCustomer(order, "kargo") : false;
  res.json({ ...order, notified });
});

// Odeme alindi isareti: musteriye "odemeniz alindi" mesaji gider.
app.post("/api/orders/:no/paid", async (req, res) => {
  const before = getOrders().find((o) => o.no === Number(req.params.no));
  if (!before) return res.status(404).json({ error: "Kayıt bulunamadı" });
  const paid = req.body?.paid === true;
  const order = updateOrder(before.no, { paid, paidAt: paid ? before.paidAt || Date.now() : 0 });
  const notified = paid && !before.paid ? await notifyCustomer(order, "odeme") : false;
  res.json({ ...order, notified });
});

app.post("/api/orders/:no/status", async (req, res) => {
  const status = req.body?.status;
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: "Geçersiz durum" });
  const before = getOrders().find((o) => o.no === Number(req.params.no));
  if (!before) return res.status(404).json({ error: "Kayıt bulunamadı" });
  const changed = before.status !== status;
  const order = updateOrder(before.no, { status });
  const notified = changed ? await notifyCustomer(order, status) : false;
  res.json({ ...order, notified });
});

app.delete("/api/orders/:no", (req, res) => {
  res.json({ deleted: deleteOrder(Number(req.params.no)) });
});

// Ayarlardaki site baglantisini dener: ham arama sonucunu dondurur.
app.post("/api/test-product", async (req, res) => {
  const query = String(req.body?.query || "").trim().slice(0, 120);
  if (!query) return res.status(400).json({ error: "Arama kelimesi gerekli" });
  try {
    res.json({ result: JSON.parse(await searchProducts(query, { fresh: true })) });
  } catch (err) {
    res.json({ error: err.message });
  }
});

// WhatsApp'a baglanmadan botu denemek icin panel icindeki test sohbeti.
app.post("/api/test-chat", async (req, res) => {
  if (req.body?.reset) {
    clearHistory(TEST_CHAT);
    return res.json({ ok: true });
  }
  const message = String(req.body?.message || "").trim().slice(0, 4000);
  if (!message) return res.status(400).json({ error: "Mesaj gerekli" });
  appendHistory(TEST_CHAT, "user", message);
  const events = [];
  const result = await generateReply({
    chatId: TEST_CHAT,
    customerPhone: "905550000000",
    customerName: "Test Müşteri",
    isTest: true,
    office,
    onOrder: async (order) => {
      events.push(`Kayıt oluşturuldu: #${order.no} (Siparişler sekmesinde TEST olarak görünür)`);
      log(`Test ${order.type} #${order.no}`);
      if (req.body?.notify) await sendToOwner(formatOrder(order));
    },
    onHandoff: async ({ reason }) => {
      events.push(`Yetkiliye aktarıldı: ${reason}`);
    },
    onSendImage: async ({ url, caption }) => {
      events.push(`Ürün görseli gönderildi: ${url}${caption ? ` — ${caption}` : ""}`);
    },
    onNotice: (text) => events.push(text),
    onPayment: async ({ order, info }) => {
      events.push(`Ödeme bildirimi sahibine iletildi${order ? ` (#${order.no})` : ""}${info ? `: ${info}` : ""}`);
    },
  });
  if (result.text) appendHistory(TEST_CHAT, "assistant", result.text);
  res.json({ ...result, text: result.personal ? `${botLabel()}\n${result.text}` : result.text, events });
});

// QR yerine telefon numarasiyla baglama (bot ile WhatsApp ayni telefondaysa QR okutulamaz).
app.post("/api/pair", async (req, res) => {
  try {
    res.json({ code: await requestPairing(req.body?.number) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- Sohbetler ----------
app.get("/api/chats", (req, res) => res.json(listChats()));

app.get("/api/chats/:id/messages", (req, res) => res.json(getHistory(req.params.id)));

app.post("/api/chats/:id/bot", (req, res) => {
  const chat = setChatBot(req.params.id, req.body?.on === true);
  if (!chat) return res.status(404).json({ error: "Sohbet bulunamadı" });
  res.json(chat);
});

/** Sohbeti tek dokunusla bottan muaf tutar: numara listeye eklenir, sohbet panelden kalkar. */
app.post("/api/chats/:id/exempt", (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Bu işlem için yetkin yok" });
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: "Sohbet bulunamadı" });
  const id = req.params.id;
  const number = String(chat.phone || (id.endsWith("@s.whatsapp.net") ? id.split("@")[0].split(":")[0] : "")).replace(/\D/g, "");
  if (id.endsWith("@g.us") || number.length < 7) return res.status(400).json({ error: "Bu sohbetin telefon numarası bilinmiyor; numarayı Ayarlar'dan elle ekle" });
  const list = parseExemptList(getSettings().ignoreNumbers);
  list.push({ number, name: String(chat.name || "").replace(/[\n,;\d]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) });
  saveSettings({ ignoreNumbers: formatExemptList(parseExemptList(formatExemptList(list))) });
  log(`Numara bottan muaf tutuldu: …${number.slice(-4)}`);
  res.json({ ok: true, exempt: getChat(id) === null, ignoreNumbers: getSettings().ignoreNumbers });
});

// ---------- Rehber ve toplu muafiyet (yalnizca isletme sahibi) ----------
const ownerOnly = (req, res) => {
  if (isOwner(req)) return true;
  res.status(403).json({ error: "Bu işlem için yetkin yok" });
  return false;
};

app.get("/api/contacts", (req, res) => {
  if (!ownerOnly(req, res)) return;
  res.json({ contacts: listContacts(), saved: contactCount(), connected: getStatus().connection === "bagli", limit: MAX_EXEMPT });
});

/** Rehberi WhatsApp'tan yeniden ister. */
app.post("/api/contacts/refresh", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  try {
    const before = contactCount();
    const started = await refreshContacts();
    if (started) await new Promise((resolve) => setTimeout(resolve, 600)); // gelen kayitlar islensin
    res.json({ ok: true, started, saved: contactCount(), added: Math.max(0, contactCount() - before) });
  } catch (err) {
    log(`Rehber yenilenemedi: ${err.message}`, "error");
    res.status(400).json({ error: /bağlı değil/.test(err.message) ? err.message : "Rehber WhatsApp'tan alınamadı; biraz sonra yeniden dene" });
  }
});

/** Telefon rehberinden secilen kisileri ya da .vcf dosyasini rehbere ekler. */
app.post("/api/contacts/import", (req, res) => {
  if (!ownerOnly(req, res)) return;
  const body = req.body || {};
  let list = [];
  if (typeof body.vcf === "string") list = parseVcf(body.vcf.slice(0, 6_000_000));
  else if (Array.isArray(body.contacts)) list = body.contacts.slice(0, 20000).map((c) => ({ number: String(c?.number ?? "").slice(0, 40), name: String(c?.name ?? "").slice(0, 80) }));
  const numbers = upsertContacts(list);
  if (!numbers.length) return res.status(400).json({ error: "Telefon numarası bulunamadı" });
  res.json({ ok: true, count: numbers.length, numbers });
});

/** Secilen kisileri toplu halde muaf tutar / muafiyetten cikarir. */
app.post("/api/exempt/bulk", (req, res) => {
  if (!ownerOnly(req, res)) return;
  const body = req.body || {};
  const add = (Array.isArray(body.add) ? body.add : []).slice(0, 20000).map((c) => ({ number: String(c?.number ?? "").slice(0, 40), name: String(c?.name ?? "").slice(0, 80) }));
  const remove = (Array.isArray(body.remove) ? body.remove : []).slice(0, 20000).map((n) => String(n ?? "").slice(0, 40));
  const result = bulkExempt({ add, remove });
  if (result.added || result.removed) log(`Muaf listesi güncellendi: ${result.added} eklendi, ${result.removed} çıkarıldı (toplam ${result.total})`);
  res.json({ ok: true, ...result });
});

app.post("/api/chats/:id/send", async (req, res) => {
  const text = String(req.body?.text || "").trim().slice(0, 4000);
  if (!text) return res.status(400).json({ error: "Mesaj gerekli" });
  try {
    await sendManual(req.params.id, text);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Musteri karti: sahibin notu + bu musterinin onceki kayitlari
app.get("/api/chats/:id/card", (req, res) => {
  const chat = getChat(req.params.id);
  if (!chat) return res.status(404).json({ error: "Sohbet bulunamadı" });
  const last10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);
  const orders = getOrders()
    .filter((o) => !o.test && (o.chatId === req.params.id || (chat.phone && last10(o.whatsapp) === last10(chat.phone))))
    .slice(0, 10)
    .map((o) => ({ no: o.no, type: o.type, status: o.status, createdAt: o.createdAt, total: o.total, items: o.items.map((i) => `${i.qty} x ${i.name}`) }));
  res.json({ note: chat.note || "", orders });
});

app.post("/api/chats/:id/note", (req, res) => {
  if (!getChat(req.params.id)) return res.status(404).json({ error: "Sohbet bulunamadı" });
  res.json(touchChat(req.params.id, { note: String(req.body?.note || "").trim().slice(0, 1000) }));
});

// Kayitli NVIDIA anahtarini ve modelini gercek bir istekle dener; calisan modeli secer
app.get("/api/nvidia-models", async (req, res) => {
  try {
    res.json(await testNvidia());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Kayitli Gemini anahtarinin kullanabildigi modeller (anahtarin calistigini da gosterir)
app.get("/api/gemini-models", async (req, res) => {
  try {
    res.json({ models: await listGeminiModels() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- Ajanda: hatirlatmalar ve bekleme listesi ----------
app.get("/api/agenda", (req, res) => {
  const items = getAgenda();
  res.json({
    now: new Date().toLocaleString("tr-TR", { dateStyle: "full", timeStyle: "short" }),
    reminders: items.filter((a) => a.kind === "hatirlatma" && !a.done).sort((a, b) => a.when - b.when),
    waiting: items.filter((a) => a.kind === "bekleme" && !a.done),
    appointments: items.filter((a) => a.kind === "randevu" && !a.done).sort((a, b) => a.when - b.when),
    done: items.filter((a) => a.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 15),
  });
});

app.post("/api/agenda", (req, res) => {
  const text = String(req.body?.text || "").trim().slice(0, 300);
  if (!text) return res.status(400).json({ error: "Hatırlatma metni gerekli" });
  try {
    res.json(addAgenda({ kind: "hatirlatma", when: parseWhen(req.body?.when), text, target: "sahip", by: "sahip" }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/agenda/:id/done", (req, res) => {
  const item = updateAgenda(req.params.id, { done: true, doneAt: Date.now() });
  if (!item) return res.status(404).json({ error: "Bulunamadı" });
  res.json(item);
});

app.delete("/api/agenda/:id", (req, res) => {
  // Randevu silinince ona bagli hatirlatmalar da silinir
  for (const linked of getAgenda().filter((a) => a.ref === req.params.id && !a.done)) deleteAgenda(linked.id);
  res.json({ deleted: deleteAgenda(req.params.id) });
});

installFeatureRoutes(app);
installOfficeRoutes(app);

// ---------- Botun ogrendikleri (sahibin cevaplari; onaylananlar bota ogretilir) ----------
app.get("/api/learned", (req, res) => res.json(getLearned()));

app.post("/api/learned", (req, res) => {
  const q = String(req.body?.q || "").trim().slice(0, 500);
  const a = String(req.body?.a || "").trim().slice(0, 800);
  if (!q || !a) return res.status(400).json({ error: "Soru ve cevap gerekli" });
  res.json(addLearned({ q, a, approved: true, source: "elle eklendi" }));
});

app.post("/api/learned/:id", (req, res) => {
  const patch = {};
  if (typeof req.body?.approved === "boolean") patch.approved = req.body.approved;
  if (typeof req.body?.q === "string" && req.body.q.trim()) patch.q = req.body.q.trim().slice(0, 500);
  if (typeof req.body?.a === "string" && req.body.a.trim()) patch.a = req.body.a.trim().slice(0, 800);
  const item = updateLearned(req.params.id, patch);
  if (!item) return res.status(404).json({ error: "Bulunamadı" });
  res.json(item);
});

app.delete("/api/learned/:id", (req, res) => res.json({ deleted: deleteLearned(req.params.id) }));

// Musterilerin gonderdigi fotograflar (yalnizca dosya adi kabul edilir)
app.get("/api/media/:name", (req, res) => {
  const name = path.basename(req.params.name);
  if (!/^[\w-]+\.(jpeg|jpg|png|webp|gif)$/.test(name)) return res.status(400).end();
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.sendFile(name, { root: MEDIA_DIR }, (err) => err && !res.headersSent && res.status(404).end());
});

// Gunluk ozeti hemen gonder (deneme)
app.post("/api/summary-now", async (req, res) => {
  res.json({ sent: await sendDailyReport().catch(() => false) });
});

// Sesli cevap icin gerekenler hazir mi (panelde bilgi notu olarak gosterilir)
app.get("/api/voice-status", async (req, res) => {
  res.json({ ffmpeg: await hasFfmpeg(), geminiKey: Boolean(getSettings().ai.geminiKey || process.env.GEMINI_API_KEY), voices: VOICES });
});

app.post("/api/logout", async (req, res) => {
  await logoutWhatsApp();
  res.json({ ok: true });
});

// Port doluysa bot zaten calisiyordur: ikinci bir WhatsApp baglantisi acma.
const server = app.listen(PORT, PANEL_HOST);
server.on("listening", async () => {
  log(`Yönetim paneli: http://${isLocalOnly ? "localhost" : PANEL_HOST}:${PORT} (sürüm ${getUpdateState().version})`);
  let started = false;
  const startBot = () => {
    if (started) return;
    started = true;
    startWhatsApp().catch((err) => log(`WhatsApp başlatılamadı: ${err.message}`, "error"));
    startDailySummary();
  };
  // Guncelleme kurulana kadar bot baslamaz; kurulum basarisiz olduysa saatlik denetimde yeniden denenir.
  if (!(await enforceUpdate())) startBot();
  setInterval(async () => {
    if (!(await enforceUpdate().catch(() => true))) startBot();
  }, UPDATE_CHECK_INTERVAL_MS).unref();
});

// Bozuk istekler (gecersiz JSON vb.) dosya yollarini gosteren hata sayfasi yerine kisa bir cevap alir.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({ error: "Geçersiz istek" });
});

// Program kapanirken bekleyen kayitlar (son yazismalar) diske yazilir.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    flushSaves();
    process.exit(0);
  });
}
process.on("exit", flushSaves); // masaustu uygulamasi kapanirken de
process.on("uncaughtException", (err) => log(`Beklenmeyen hata: ${err?.message || err}`, "error"));
server.on("error", (err) => {
  log(`Panel başlatılamadı (${err.code}). Bot başka bir pencerede zaten çalışıyor olabilir.`, "error");
});

process.on("unhandledRejection", (err) => log(`Beklenmeyen hata: ${err?.message || err}`, "error"));
