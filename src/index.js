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
} from "./store.js";
import { PRESETS } from "./presets.js";
import { searchProducts } from "./products.js";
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
} from "./whatsapp.js";
import { ordersToCsv, buildDailySummary, isWithinHours, VOICE_PROVIDERS } from "./extras.js";
import { checkForUpdate, applyUpdate, getUpdateState } from "./updater.js";
import { installAuth, authEnabled, isLocalOnly, PANEL_HOST } from "./auth.js";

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
    const host = (req.headers.host || "").split(":")[0];
    if (host !== "localhost" && host !== "127.0.0.1") return res.status(403).send("Forbidden");
    next();
  });
}
app.use(express.json({ limit: "200kb" }));
installAuth(app);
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
  s.site.wcSecretSet = Boolean(s.site.wcSecret);
  s.site.wcSecret = "";
  s.voice.apiKeySet = Boolean(s.voice.apiKey);
  s.voice.apiKey = "";
  return s;
}

app.get("/api/status", (req, res) => {
  const s = getSettings();
  res.json({
    ...getStatus(),
    botEnabled: s.botEnabled,
    newOrders: getOrders().filter((o) => o.status === "yeni").length,
    update: getUpdateState(),
    authEnabled,
    withinHours: isWithinHours(),
  });
});

app.get("/api/presets", (req, res) => {
  res.json(Object.entries(PRESETS).map(([key, p]) => ({ key, label: p.label, recordLabel: p.recordLabel })));
});

app.get("/api/settings", (req, res) => res.json(publicSettings()));

app.post("/api/settings", (req, res) => {
  const body = req.body || {};
  const patch = {};
  for (const key of ["botEnabled", "notifyOwner", "replyInGroups", "vision", "sendImages"]) {
    if (typeof body[key] === "boolean") patch[key] = body[key];
  }
  for (const key of ["businessName", "businessInfo", "extraInstructions", "ownerNumber", "ignoreNumbers"]) {
    if (typeof body[key] === "string") patch[key] = body[key].slice(0, 20000);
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
  if (body.dailySummary && typeof body.dailySummary === "object") {
    const summary = {};
    if (typeof body.dailySummary.enabled === "boolean") summary.enabled = body.dailySummary.enabled;
    if (isTime(body.dailySummary.time)) summary.time = body.dailySummary.time;
    patch.dailySummary = summary;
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
    patch.ai = ai;
  }
  saveSettings(patch);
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
app.post("/api/orders/:no/tracking", (req, res) => {
  const order = updateOrder(Number(req.params.no), { tracking: String(req.body?.tracking || "").trim().slice(0, 300) });
  if (!order) return res.status(404).json({ error: "Kayıt bulunamadı" });
  res.json(order);
});

app.post("/api/orders/:no/status", (req, res) => {
  const status = req.body?.status;
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: "Geçersiz durum" });
  const order = updateOrder(Number(req.params.no), { status });
  if (!order) return res.status(404).json({ error: "Kayıt bulunamadı" });
  res.json(order);
});

app.delete("/api/orders/:no", (req, res) => {
  res.json({ deleted: deleteOrder(Number(req.params.no)) });
});

// Ayarlardaki site baglantisini dener: ham arama sonucunu dondurur.
app.post("/api/test-product", async (req, res) => {
  const query = String(req.body?.query || "").trim().slice(0, 120);
  if (!query) return res.status(400).json({ error: "Arama kelimesi gerekli" });
  try {
    res.json({ result: JSON.parse(await searchProducts(query)) });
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
  });
  if (result.text) appendHistory(TEST_CHAT, "assistant", result.text);
  res.json({ ...result, events });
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

// Musterilerin gonderdigi fotograflar (yalnizca dosya adi kabul edilir)
app.get("/api/media/:name", (req, res) => {
  const name = path.basename(req.params.name);
  if (!/^[\w-]+\.(jpeg|jpg|png|webp|gif)$/.test(name)) return res.status(400).end();
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.sendFile(name, { root: MEDIA_DIR }, (err) => err && !res.headersSent && res.status(404).end());
});

// Gunluk ozeti hemen gonder (deneme)
app.post("/api/summary-now", async (req, res) => {
  const text = buildDailySummary();
  res.json({ text, sent: await sendToOwner(text) });
});

app.post("/api/logout", async (req, res) => {
  await logoutWhatsApp();
  res.json({ ok: true });
});

// Port doluysa bot zaten calisiyordur: ikinci bir WhatsApp baglantisi acma.
const server = app.listen(PORT, PANEL_HOST);
server.on("listening", async () => {
  log(`Yönetim paneli: http://${isLocalOnly ? "localhost" : PANEL_HOST}:${PORT} (sürüm ${getUpdateState().version})`);
  if (await enforceUpdate()) return; // guncelleme kurulana kadar bot baslamaz
  startWhatsApp().catch((err) => log(`WhatsApp başlatılamadı: ${err.message}`, "error"));
  startDailySummary();
  setInterval(() => enforceUpdate().catch(() => {}), UPDATE_CHECK_INTERVAL_MS).unref();
});
server.on("error", (err) => {
  log(`Panel başlatılamadı (${err.code}). Bot başka bir pencerede zaten çalışıyor olabilir.`, "error");
});

process.on("unhandledRejection", (err) => log(`Beklenmeyen hata: ${err?.message || err}`, "error"));
