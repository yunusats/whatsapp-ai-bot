// Ek ozelliklerin panel uc noktalari: servis, garanti, takas, kacan satis, kampanya, yedek, calisanlar, kur.
import { getSettings } from "./store.js";
import { sendToCustomer, sendToOwner, log } from "./whatsapp.js";
import { restartApp } from "./updater.js";
import { buildTopAsked, formatTopAsked, parseCrossRules } from "./sales.js";
import { getPriceList, savePriceList, searchPriceList } from "./pricelist.js";
import { authEnabled, isOwner, listStaff, addStaff, removeStaff } from "./auth.js";
import {
  getRepairs,
  addRepair,
  changeRepair,
  deleteRepair,
  repairMessage,
  REPAIR_STATUS,
  getWarranties,
  addWarranty,
  deleteWarranty,
  getTradeIns,
  offerTradeIn,
  updateTradeIn,
  deleteTradeIn,
  TRADE_STATUS,
  buildLostSales,
  formatLostSales,
  promoAudience,
  promoSentToday,
  promoDailyMax,
  getCampaign,
  isCampaignRunning,
  startCampaign,
  cancelCampaign,
  listBackups,
  createBackup,
  restoreBackup,
  exportBackup,
  parseInstallments,
  installmentTable,
  getRate,
  money,
} from "./features.js";

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const int = (v, min, max, fallback) => Math.min(max, Math.max(min, Math.round(Number(v)) || fallback));

/** Ayar kaydinda ek ozelliklere ait alanlari dogrular. */
export function sanitizeFeatureSettings(body) {
  const patch = {};
  if (typeof body.stockAlert === "boolean") patch.stockAlert = body.stockAlert;
  if (isObj(body.tradeIn)) {
    patch.tradeIn = {};
    if (typeof body.tradeIn.enabled === "boolean") patch.tradeIn.enabled = body.tradeIn.enabled;
    if (typeof body.tradeIn.info === "string") patch.tradeIn.info = body.tradeIn.info.slice(0, 3000);
  }
  if (typeof body.installments === "string") {
    patch.installments = parseInstallments(body.installments.slice(0, 500))
      .slice(0, 12)
      .map((p) => `${p.months}:${p.rate}`)
      .join(", ");
  }
  if (isObj(body.currency)) {
    patch.currency = {};
    if (/^[A-Za-z]{3}$/.test(body.currency.code || "")) patch.currency.code = body.currency.code.toUpperCase();
    if (body.currency.rate !== undefined) {
      const rate = Number(String(body.currency.rate).replace(",", "."));
      patch.currency.rate = rate > 0 && rate < 100000 ? rate : 0;
    }
  }
  if (isObj(body.lostSales)) {
    patch.lostSales = {};
    if (typeof body.lostSales.enabled === "boolean") patch.lostSales.enabled = body.lostSales.enabled;
    if (body.lostSales.day !== undefined) patch.lostSales.day = int(body.lostSales.day, 0, 6, 1);
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(body.lostSales.time || "")) patch.lostSales.time = body.lostSales.time;
  }
  if (isObj(body.service) && typeof body.service.enabled === "boolean") patch.service = { enabled: body.service.enabled };
  if (isObj(body.appointments)) {
    patch.appointments = {};
    if (typeof body.appointments.enabled === "boolean") patch.appointments.enabled = body.appointments.enabled;
    if (body.appointments.slotMinutes !== undefined) patch.appointments.slotMinutes = int(body.appointments.slotMinutes, 10, 240, 30);
    if (body.appointments.perSlot !== undefined) patch.appointments.perSlot = int(body.appointments.perSlot, 1, 20, 1);
  }
  if (isObj(body.feedback)) {
    patch.feedback = {};
    if (typeof body.feedback.enabled === "boolean") patch.feedback.enabled = body.feedback.enabled;
    if (body.feedback.days !== undefined) patch.feedback.days = Math.min(30, Math.max(0, Math.round(Number(body.feedback.days)) || 0));
    if (typeof body.feedback.reviewLink === "string") {
      const link = body.feedback.reviewLink.trim().slice(0, 300);
      patch.feedback.reviewLink = /^https?:\/\/[^\s"<>]+$/i.test(link) ? link : "";
    }
  }
  if (isObj(body.promo) && body.promo.dailyMax !== undefined) patch.promo = { dailyMax: int(body.promo.dailyMax, 1, 200, 30) };
  if (typeof body.alternatives === "boolean") patch.alternatives = body.alternatives;
  if (typeof body.multilingual === "boolean") patch.multilingual = body.multilingual;
  if (isObj(body.crossSell)) {
    patch.crossSell = {};
    if (typeof body.crossSell.enabled === "boolean") patch.crossSell.enabled = body.crossSell.enabled;
    if (typeof body.crossSell.rules === "string") {
      // Yalnizca "anahtar: urunler" bicimindeki satirlar saklanir
      patch.crossSell.rules = parseCrossRules(body.crossSell.rules.slice(0, 4000))
        .map((r) => `${r.keys.join(", ")}: ${r.items.join(", ")}`)
        .join("\n");
    }
  }
  if (isObj(body.loyalty)) {
    patch.loyalty = {};
    if (typeof body.loyalty.enabled === "boolean") patch.loyalty.enabled = body.loyalty.enabled;
    if (body.loyalty.minOrders !== undefined) patch.loyalty.minOrders = int(body.loyalty.minOrders, 1, 50, 1);
    if (body.loyalty.percent !== undefined) patch.loyalty.percent = int(body.loyalty.percent, 1, 50, 5);
  }
  if (isObj(body.backup)) {
    patch.backup = {};
    if (typeof body.backup.enabled === "boolean") patch.backup.enabled = body.backup.enabled;
    if (body.backup.keep !== undefined) patch.backup.keep = int(body.backup.keep, 1, 60, 7);
  }
  return patch;
}

export function installFeatureRoutes(app) {
  const guard = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  };
  const ownerOnly = (req, res, next) => (isOwner(req) ? next() : res.status(403).json({ error: "Bu işlem için yetkin yok" }));

  // ---------- Servis (tamir) ----------
  app.get("/api/repairs", (req, res) => res.json({ statuses: REPAIR_STATUS, items: getRepairs().slice(0, 300) }));
  app.post(
    "/api/repairs",
    guard(async (req, res) => {
      const b = req.body || {};
      const repair = addRepair({ customerName: b.customerName, phone: b.phone, device: b.device, problem: b.problem, price: b.price, note: b.note });
      const notified = repair.chatId ? await sendToCustomer(repair.chatId, repairMessage(repair, "acildi")) : false;
      log(`Servis kaydı açıldı #${repair.no}: ${repair.device}`);
      res.json({ ...repair, notified });
    }),
  );
  app.post(
    "/api/repairs/:no",
    guard(async (req, res) => {
      const b = req.body || {};
      const patch = {};
      for (const key of ["status", "price", "note", "problem"]) if (typeof b[key] === "string") patch[key] = b[key];
      const repair = await changeRepair(req.params.no, patch, sendToCustomer);
      if (!repair) return res.status(404).json({ error: "Kayıt bulunamadı" });
      if (patch.status) log(`Servis #${repair.no}: ${REPAIR_STATUS[repair.status]}`);
      res.json(repair);
    }),
  );
  app.delete("/api/repairs/:no", (req, res) => res.json({ deleted: deleteRepair(req.params.no) }));

  // ---------- Garanti ----------
  app.get("/api/warranties", (req, res) => res.json(getWarranties().slice(0, 300)));
  app.post(
    "/api/warranties",
    guard(async (req, res) => {
      const b = req.body || {};
      const soldAt = b.soldAt ? new Date(b.soldAt).getTime() : undefined;
      res.json(addWarranty({ customerName: b.customerName, phone: b.phone, device: b.device, serial: b.serial, months: b.months, soldAt, note: b.note }));
    }),
  );
  app.delete("/api/warranties/:id", (req, res) => res.json({ deleted: deleteWarranty(req.params.id) }));

  // ---------- Takas ----------
  app.get("/api/tradeins", ownerOnly, (req, res) => res.json({ statuses: TRADE_STATUS, items: getTradeIns().slice(0, 200) }));
  app.post(
    "/api/tradeins/:no/offer",
    ownerOnly,
    guard(async (req, res) => {
      const item = await offerTradeIn(req.params.no, { offer: req.body?.offer, note: req.body?.note }, sendToCustomer);
      if (!item) return res.status(404).json({ error: "Talep bulunamadı" });
      log(`Takas #${item.no} için teklif gönderildi`);
      res.json(item);
    }),
  );
  app.post(
    "/api/tradeins/:no/status",
    ownerOnly,
    guard(async (req, res) => {
      const item = updateTradeIn(req.params.no, { status: req.body?.status });
      if (!item) return res.status(404).json({ error: "Talep bulunamadı" });
      res.json(item);
    }),
  );
  app.delete("/api/tradeins/:no", ownerOnly, (req, res) => res.json({ deleted: deleteTradeIn(req.params.no) }));

  // ---------- Kacan satis raporu ----------
  // ---------- En cok sorulanlar ----------
  app.get("/api/top-asked", ownerOnly, (req, res) => {
    const data = buildTopAsked(Math.min(30, Math.max(1, Math.round(Number(req.query.days)) || 7)));
    res.json({ data, text: formatTopAsked(data) });
  });

  // ---------- Fiyat listesi (sitede olmayan urunler) ----------
  const priceListView = (extra = {}) => {
    const list = getPriceList();
    return { text: list.text, count: list.items.length, updatedAt: list.updatedAt || 0, items: list.items.slice(0, 100), ...extra };
  };
  app.get("/api/pricelist", ownerOnly, (req, res) => res.json(priceListView()));
  app.post("/api/pricelist", ownerOnly, (req, res) => {
    if (typeof req.body?.text !== "string") return res.status(400).json({ error: "Liste metni gerekli" });
    const { skipped, mapped, dropped } = savePriceList(req.body.text);
    log(`Stok ve fiyat listesi kaydedildi: ${getPriceList().items.length} ürün`);
    res.json(priceListView({ skipped, mapped, dropped }));
  });
  app.get("/api/pricelist/search", ownerOnly, (req, res) => res.json(searchPriceList(String(req.query.q || "").slice(0, 120), 10)));

  app.get("/api/lost-sales", ownerOnly, (req, res) => {
    const data = buildLostSales(req.query.days || 7);
    res.json({ data, text: formatLostSales(data) });
  });
  app.post("/api/lost-sales/send", ownerOnly, async (req, res) => {
    const text = formatLostSales(buildLostSales(req.body?.days || 7));
    if (!text) return res.json({ sent: false, error: "Raporda gösterilecek bir şey yok." });
    res.json({ sent: await sendToOwner(text) });
  });

  // ---------- Kampanya ----------
  const promoStatus = () => ({
    audience: promoAudience().length,
    sentToday: promoSentToday(),
    dailyMax: promoDailyMax(),
    running: isCampaignRunning(),
    campaign: getCampaign() && { text: getCampaign().text, total: getCampaign().total, sent: getCampaign().sent, failed: getCampaign().failed, left: getCampaign().queue.length, cancelled: Boolean(getCampaign().cancelled) },
  });
  app.get("/api/promo", ownerOnly, (req, res) => res.json(promoStatus()));
  app.post(
    "/api/promo",
    ownerOnly,
    guard(async (req, res) => {
      const c = startCampaign(req.body?.text);
      log(`Kampanya başlatıldı: ${c.total} kişi`);
      res.json(promoStatus());
    }),
  );
  app.post("/api/promo/cancel", ownerOnly, (req, res) => {
    if (cancelCampaign()) log("Kampanya durduruldu");
    res.json(promoStatus());
  });

  // ---------- Taksit ve kur onizlemesi ----------
  app.get(
    "/api/rate",
    ownerOnly,
    guard(async (req, res) => {
      const { code, rate, source } = await getRate(getSettings().currency.code);
      res.json({ code, rate, text: `1 ${code} = ${money(rate)} (${source})` });
    }),
  );
  app.get(
    "/api/installments",
    ownerOnly,
    guard(async (req, res) => res.json(installmentTable(req.query.amount || "10000"))),
  );

  // ---------- Yedek ----------
  app.get("/api/backups", ownerOnly, (req, res) => res.json(listBackups()));
  app.post(
    "/api/backups",
    ownerOnly,
    guard(async (req, res) => {
      const b = createBackup("elle");
      log(`Yedek alındı: ${b.name}`);
      res.json({ ...b, list: listBackups() });
    }),
  );
  app.get(
    "/api/backups/:name/download",
    ownerOnly,
    guard(async (req, res) => {
      const data = exportBackup(req.params.name);
      res.setHeader("Content-Disposition", `attachment; filename="yedek-${req.params.name}.json"`);
      res.json(data);
    }),
  );
  app.post(
    "/api/backups/:name/restore",
    ownerOnly,
    guard(async (req, res) => {
      const r = restoreBackup(req.params.name);
      log(`Yedek geri yüklendi: ${r.name}`);
      res.json({ ok: true, restarting: true });
      setTimeout(() => restartApp(), 800);
    }),
  );

  // ---------- Calisan hesaplari (yalnizca sifreli sunucu kipinde) ----------
  app.get("/api/staff", ownerOnly, (req, res) => res.json({ available: authEnabled, items: listStaff() }));
  app.post(
    "/api/staff",
    ownerOnly,
    guard(async (req, res) => {
      if (!authEnabled) throw new Error("Çalışan hesapları yalnızca şifreyle girilen sunucu kurulumunda kullanılır.");
      const staff = addStaff(req.body?.name, req.body?.password);
      log(`Çalışan hesabı eklendi: ${staff.name}`);
      res.json({ available: true, items: listStaff() });
    }),
  );
  app.delete("/api/staff/:id", ownerOnly, (req, res) => {
    const removed = removeStaff(req.params.id);
    if (removed) log("Çalışan hesabı silindi");
    res.json({ available: authEnabled, items: listStaff() });
  });
}
