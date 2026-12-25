// Giris noktasi: yonetim paneli (yalnizca bu bilgisayardan erisilir) + WhatsApp botu.
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import {
  getSettings,
  saveSettings,
  getOrders,
  setOrderStatus,
  deleteOrder,
  appendHistory,
  clearHistory,
} from "./store.js";
import { PRESETS } from "./presets.js";
import { searchProducts } from "./products.js";
import { generateReply } from "./ai.js";
import { startWhatsApp, stopWhatsApp, logoutWhatsApp, getStatus, log, sendToOwner, formatOrder } from "./whatsapp.js";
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
  });
});

app.get("/api/presets", (req, res) => {
  res.json(Object.entries(PRESETS).map(([key, p]) => ({ key, label: p.label, recordLabel: p.recordLabel })));
});

app.get("/api/settings", (req, res) => res.json(publicSettings()));

app.post("/api/settings", (req, res) => {
  const body = req.body || {};
  const patch = {};
  for (const key of ["botEnabled", "notifyOwner", "replyInGroups"]) {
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
    patch.site = site;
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

app.post("/api/orders/:no/status", (req, res) => {
  const status = req.body?.status;
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: "Geçersiz durum" });
  const order = setOrderStatus(Number(req.params.no), status);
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
  });
  if (result.text) appendHistory(TEST_CHAT, "assistant", result.text);
  res.json({ ...result, events });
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
  setInterval(() => enforceUpdate().catch(() => {}), UPDATE_CHECK_INTERVAL_MS).unref();
});
server.on("error", (err) => {
  log(`Panel başlatılamadı (${err.code}). Bot başka bir pencerede zaten çalışıyor olabilir.`, "error");
});

process.on("unhandledRejection", (err) => log(`Beklenmeyen hata: ${err?.message || err}`, "error"));
