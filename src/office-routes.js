// Ofis islerinin panel uc noktalari: veresiye, dekont, musteri karti, kargo, fatura, stok kaynagi,
// teklif, tedarikci, is atama, kasa ozeti ve dis baglantilar. Calisan hesaplari bu uclara erisemez.
import fs from "node:fs";
import path from "node:path";
import { MEDIA_DIR, getSettings, saveSettings, getOrders, getState } from "./store.js";
import { isOwner } from "./auth.js";
import { office, log, getStatus } from "./whatsapp.js";
import { quoteBuffer } from "./office-actions.js";
import { hookStatus, emitHook } from "./hooks.js";
import { webOrigins } from "./channels.js";
import { getRepairs, isRepairOpen, money } from "./features.js";
import {
  getDebts,
  addDebt,
  payDebt,
  updateDebt,
  deleteDebt,
  debtLeft,
  getReceipts,
  deleteReceipt,
  parseCarriers,
  formatCarriers,
  invoicesCsv,
  stockSyncDue,
  syncStock,
  getQuotes,
  addQuote,
  updateQuote,
  deleteQuote,
  parseSuppliers,
  formatSuppliers,
  getSupplies,
  addSupply,
  updateSupply,
  deleteSupply,
  lowStock,
  parseTeam,
  formatTeam,
  teamJobs,
  customerCard,
  listCustomers,
  saveCustomerNote,
  buildWeeklyCash,
  formatWeeklyCash,
  newToken,
} from "./office.js";

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const int = (v, min, max, fallback) => Math.min(max, Math.max(min, Math.round(Number(v)) || fallback));
const httpsUrl = (v, max = 400) => {
  const url = String(v || "").trim().slice(0, max);
  return /^https:\/\/[^\s"<>]+$/i.test(url) ? url : "";
};
const secret = (v) => String(v || "").replace(/\s+/g, "").slice(0, 400);

/** Ayar kaydinda ofis alanlarini dogrular. Gizli alanlar bos gelirse eskisi korunur. */
export function sanitizeOfficeSettings(body) {
  const patch = {};
  const cur = getSettings();
  if (isObj(body.office)) {
    const o = body.office;
    patch.office = {};
    for (const key of ["receipts", "debtRemind", "quotes", "quoteAuto", "invoice", "weeklyCash"]) if (typeof o[key] === "boolean") patch.office[key] = o[key];
    if (typeof o.payLink === "string") patch.office.payLink = httpsUrl(o.payLink);
    if (o.quoteDays !== undefined) patch.office.quoteDays = int(o.quoteDays, 1, 90, 7);
    if (typeof o.quoteNote === "string") patch.office.quoteNote = o.quoteNote.replace(/\s+/g, " ").trim().slice(0, 200);
    if (o.teamAskHours !== undefined) patch.office.teamAskHours = int(o.teamAskHours, 1, 168, 24);
  }
  if (isObj(body.cargo) && typeof body.cargo.carriers === "string") patch.cargo = { carriers: formatCarriers(parseCarriers(body.cargo.carriers.slice(0, 6000))) };
  if (isObj(body.stockSync)) {
    const x = body.stockSync;
    patch.stockSync = {};
    if (typeof x.enabled === "boolean") patch.stockSync.enabled = x.enabled;
    if (typeof x.url === "string") {
      const url = x.url.trim().slice(0, 600);
      patch.stockSync.url = /^https?:\/\/[^\s"<>]+$/i.test(url) ? url : "";
    }
    if (x.everyMin !== undefined) patch.stockSync.everyMin = int(x.everyMin, 5, 1440, 60);
    if (typeof x.headerName === "string") patch.stockSync.headerName = /^[A-Za-z][A-Za-z0-9-]{0,39}$/.test(x.headerName.trim()) ? x.headerName.trim() : "";
    if (typeof x.headerValue === "string" && x.headerValue.trim()) patch.stockSync.headerValue = x.headerValue.replace(/[\r\n]+/g, "").trim().slice(0, 400);
    if (x.clearHeader === true) Object.assign(patch.stockSync, { headerName: "", headerValue: "" });
  }
  if (typeof body.suppliers === "string") patch.suppliers = formatSuppliers(parseSuppliers(body.suppliers.slice(0, 6000)));
  if (isObj(body.supply)) {
    patch.supply = {};
    if (typeof body.supply.auto === "boolean") patch.supply.auto = body.supply.auto;
    if (body.supply.threshold !== undefined) patch.supply.threshold = Math.min(1000, Math.max(0, Math.round(Number(body.supply.threshold)) || 0));
    if (body.supply.reorder !== undefined) patch.supply.reorder = int(body.supply.reorder, 1, 999, 5);
  }
  if (typeof body.team === "string") patch.team = formatTeam(parseTeam(body.team.slice(0, 4000)));
  // Adres anahtarlari: acilinca bos ise uretilir; panelden ayrica yenilenebilir
  if (isObj(body.calendar) && typeof body.calendar.enabled === "boolean") {
    patch.calendar = { enabled: body.calendar.enabled };
    if (body.calendar.enabled && !cur.calendar.token) patch.calendar.token = newToken();
  }
  if (isObj(body.webChat)) {
    const w = body.webChat;
    patch.webChat = {};
    if (typeof w.enabled === "boolean") {
      patch.webChat.enabled = w.enabled;
      if (w.enabled && !cur.webChat.key) patch.webChat.key = newToken();
    }
    if (typeof w.title === "string") patch.webChat.title = w.title.replace(/\s+/g, " ").trim().slice(0, 40);
    if (typeof w.greeting === "string") patch.webChat.greeting = w.greeting.replace(/\s+/g, " ").trim().slice(0, 300);
    if (typeof w.origins === "string") {
      patch.webChat.origins = w.origins
        .split(/[\s,;]+/)
        .map((v) => v.trim())
        .filter((v) => /^(https?:\/\/)?[a-z0-9.-]+(:\d+)?\/?$/i.test(v))
        .slice(0, 10)
        .join("\n");
    }
    if (w.dailyMax !== undefined) patch.webChat.dailyMax = int(w.dailyMax, 10, 5000, 300);
  }
  if (isObj(body.instagram)) {
    const g = body.instagram;
    patch.instagram = {};
    if (typeof g.pageToken === "string" && g.pageToken.trim()) patch.instagram.pageToken = secret(g.pageToken);
    if (typeof g.appSecret === "string" && g.appSecret.trim()) patch.instagram.appSecret = secret(g.appSecret);
    if (typeof g.enabled === "boolean") {
      patch.instagram.enabled = g.enabled;
      if (g.enabled && !cur.instagram.verifyToken) patch.instagram.verifyToken = newToken();
    }
    if (g.clear === true) Object.assign(patch.instagram, { enabled: false, pageToken: "", appSecret: "" });
  }
  if (isObj(body.pbx)) {
    patch.pbx = {};
    if (typeof body.pbx.enabled === "boolean") {
      patch.pbx.enabled = body.pbx.enabled;
      if (body.pbx.enabled && !cur.pbx.token) patch.pbx.token = newToken();
    }
    if (typeof body.pbx.reply === "boolean") patch.pbx.reply = body.pbx.reply;
  }
  if (isObj(body.hook)) {
    patch.hook = {};
    if (typeof body.hook.enabled === "boolean") {
      patch.hook.enabled = body.hook.enabled;
      if (body.hook.enabled && !cur.hook.secret) patch.hook.secret = newToken();
    }
    if (typeof body.hook.url === "string") patch.hook.url = httpsUrl(body.hook.url, 600);
  }
  return patch;
}

/** Panele giden ayarlarda gizli alanlari bosaltir (var/yok bilgisi kalir). */
export function maskOfficeSettings(s) {
  s.stockSync.headerValueSet = Boolean(s.stockSync.headerValue);
  s.stockSync.headerValue = "";
  s.instagram.pageTokenSet = Boolean(s.instagram.pageToken);
  s.instagram.pageToken = "";
  s.instagram.appSecretSet = Boolean(s.instagram.appSecret);
  s.instagram.appSecret = "";
  // Adres anahtarlari genel ayar cevabinda yer almaz; panel bunlari /api/links ile alir
  s.instagram.verifyToken = "";
  s.calendar.token = "";
  s.webChat.key = "";
  s.pbx.token = "";
  s.hook.secret = "";
  return s;
}

const debtView = (d) => ({ ...d, left: debtLeft(d) });

export function installOfficeRoutes(app) {
  const guard = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  };
  // Butun ofis uclari yalnizca sahibine aciktir
  app.use(["/api/office", "/api/debts", "/api/receipts", "/api/customers", "/api/quotes", "/api/supplies", "/api/cash", "/api/stock-sync", "/api/invoices.csv", "/api/links"], (req, res, next) =>
    isOwner(req) ? next() : res.status(403).json({ error: "Bu işlem için yetkin yok" }),
  );

  // ---------- Genel bakis ----------
  app.get("/api/office", (req, res) => {
    const s = getSettings();
    const team = parseTeam();
    res.json({
      debts: getDebts().slice(0, 300).map(debtView),
      receipts: getReceipts().filter((r) => !r.test).slice(0, 60),
      quotes: getQuotes().filter((q) => !q.test).slice(0, 60),
      supplies: getSupplies().slice(0, 60),
      lowStock: lowStock().slice(0, 100),
      cash: buildWeeklyCash(7),
      team: team.map((m) => ({ name: m.name, jobs: teamJobs(m).length })),
      suppliers: parseSuppliers().map((x) => x.name),
      carriers: parseCarriers().map((c) => c.name),
      unassigned: getRepairs().filter((r) => isRepairOpen(r) && !r.assignee).length,
      stockSync: { enabled: s.stockSync.enabled, ...(getState().stockSync || {}) },
    });
  });

  // ---------- Veresiye ----------
  app.post(
    "/api/debts",
    guard((req, res) => {
      const b = req.body || {};
      const debt = addDebt({ name: b.name, phone: b.phone, amount: b.amount, due: b.due, note: b.note, remindCustomer: b.remindCustomer === true });
      log(`Veresiye kaydı açıldı #${debt.no}: ${money(debt.amount)}`);
      emitHook("debt.created", { no: debt.no, name: debt.name, amount: debt.amount, dueAt: debt.dueAt }).catch(() => {});
      res.json(debtView(debt));
    }),
  );
  app.post(
    "/api/debts/:no/pay",
    guard((req, res) => {
      const debt = payDebt(req.params.no, req.body?.amount, req.body?.note);
      log(`Veresiye ödemesi #${debt.no}: kalan ${money(debtLeft(debt))}`);
      emitHook("debt.paid", { no: debt.no, name: debt.name, left: debtLeft(debt) }).catch(() => {});
      res.json(debtView(debt));
    }),
  );
  app.post(
    "/api/debts/:no/remind",
    guard(async (req, res) => res.json({ ok: true, debt: debtView(await office.remindDebt(req.params.no)) })),
  );
  app.post(
    "/api/debts/:no",
    guard((req, res) => {
      const b = req.body || {};
      const patch = {};
      if (b.due !== undefined) patch.due = b.due;
      if (b.note !== undefined) patch.note = b.note;
      if (typeof b.remindCustomer === "boolean") patch.remindCustomer = b.remindCustomer;
      const debt = updateDebt(req.params.no, patch);
      if (!debt) return res.status(404).json({ error: "Kayıt bulunamadı" });
      res.json(debtView(debt));
    }),
  );
  app.delete("/api/debts/:no", (req, res) => res.json({ ok: deleteDebt(req.params.no) }));

  // ---------- Dekont ----------
  app.post(
    "/api/receipts/:no/decide",
    guard(async (req, res) => {
      const r = await office.decide(req.params.no, req.body?.approve === true);
      res.json({ ok: true, receipt: r.receipt, orderNo: r.order?.no || 0, debtNo: r.debt?.no || 0, notified: r.notified });
    }),
  );
  app.get("/api/receipts/:no/image", (req, res) => {
    const receipt = getReceipts().find((r) => r.no === Number(req.params.no));
    const file = receipt?.image ? path.join(MEDIA_DIR, path.basename(receipt.image)) : "";
    if (!file || !fs.existsSync(file)) return res.status(404).json({ error: "Görsel yok" });
    res.setHeader("Content-Type", /^image\/(jpeg|png|webp|gif)$/.test(receipt.mime) ? receipt.mime : "image/jpeg");
    res.setHeader("Cache-Control", "private, max-age=3600");
    fs.createReadStream(file).pipe(res);
  });
  app.delete("/api/receipts/:no", (req, res) => res.json({ ok: deleteReceipt(req.params.no) }));

  // ---------- Musteri karti ----------
  app.get("/api/customers", (req, res) => res.json(listCustomers(String(req.query.q || "").slice(0, 60), 120)));
  app.get("/api/customers/card", (req, res) => {
    const card = customerCard({ phone: String(req.query.phone || "").slice(0, 20), chatId: String(req.query.chatId || "").slice(0, 80) });
    if (!card) return res.status(404).json({ error: "Müşteri bulunamadı" });
    res.json(card);
  });
  app.post(
    "/api/customers/note",
    guard((req, res) => {
      const b = req.body || {};
      const patch = {};
      for (const key of ["name", "device", "note"]) if (typeof b[key] === "string") patch[key] = b[key];
      res.json(saveCustomerNote(b.phone, patch));
    }),
  );

  // ---------- Kargo ve fatura (siparis uzerinde) ----------
  app.get("/api/orders/carriers", (req, res) => res.json(parseCarriers().map((c) => c.name)));
  app.post(
    "/api/orders/:no/cargo",
    guard(async (req, res) => {
      const r = await office.setTracking(req.params.no, String(req.body?.tracking || "").slice(0, 300), String(req.body?.carrier || "").slice(0, 40));
      res.json({ ...r.order, notified: r.notified });
    }),
  );
  app.post(
    "/api/orders/:no/invoice",
    guard((req, res) => {
      if (!isOwner(req)) return res.status(403).json({ error: "Bu işlem için yetkin yok" });
      res.json(office.setInvoice(req.params.no, req.body || {}));
    }),
  );
  app.get("/api/invoices.csv", (req, res) => {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="fatura-bilgileri-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(invoicesCsv(getOrders()));
  });

  // ---------- Stok kaynagi ----------
  app.post(
    "/api/stock-sync/run",
    guard(async (req, res) => res.json({ ok: true, ...(await office.runStockSync()) })),
  );

  // ---------- Teklif ----------
  app.post(
    "/api/quotes",
    guard(async (req, res) => {
      const b = req.body || {};
      const quote = addQuote({ customerName: b.customerName, phone: b.phone, items: b.items, note: b.note, validDays: b.validDays });
      let sent = false;
      let error = "";
      if (b.send === true) {
        try {
          await office.sendQuote(quote.no);
          sent = true;
        } catch (err) {
          error = err.message;
        }
      }
      res.json({ ...quote, sent, sendError: error });
    }),
  );
  app.post(
    "/api/quotes/:no/send",
    guard(async (req, res) => {
      const r = await office.sendQuote(req.params.no);
      res.json({ ok: true, pdf: r.pdf });
    }),
  );
  app.post(
    "/api/quotes/:no/cancel",
    guard((req, res) => {
      const quote = updateQuote(req.params.no, { status: "iptal" });
      if (!quote) return res.status(404).json({ error: "Teklif bulunamadı" });
      res.json(quote);
    }),
  );
  app.get("/api/quotes/:no/pdf", (req, res) => {
    const quote = getQuotes().find((q) => q.no === Number(req.params.no));
    if (!quote) return res.status(404).json({ error: "Teklif bulunamadı" });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="Teklif-${quote.no}.pdf"`);
    res.send(quoteBuffer(quote, getStatus().me?.number || ""));
  });
  app.delete("/api/quotes/:no", (req, res) => res.json({ ok: deleteQuote(req.params.no) }));

  // ---------- Tedarikci siparisi ----------
  app.post(
    "/api/supplies",
    guard((req, res) => res.json(addSupply({ supplier: req.body?.supplier, items: req.body?.items, note: req.body?.note }))),
  );
  app.post(
    "/api/supplies/:no/send",
    guard(async (req, res) => res.json({ ok: true, item: await office.sendSupply(req.params.no) })),
  );
  app.post(
    "/api/supplies/:no/cancel",
    guard((req, res) => {
      const item = updateSupply(req.params.no, { status: "iptal" });
      if (!item) return res.status(404).json({ error: "Sipariş bulunamadı" });
      res.json(item);
    }),
  );
  app.delete("/api/supplies/:no", (req, res) => res.json({ ok: deleteSupply(req.params.no) }));

  // ---------- Is atama ----------
  app.post(
    "/api/repairs/:no/assign",
    guard(async (req, res) => {
      if (!isOwner(req)) return res.status(403).json({ error: "Bu işlem için yetkin yok" });
      const r = await office.assign(req.params.no, String(req.body?.name || ""));
      res.json({ ok: true, repair: r.repair, notified: r.notified });
    }),
  );

  // ---------- Kasa ozeti ----------
  app.get("/api/cash", (req, res) => {
    const d = buildWeeklyCash(Number(req.query.days) || 7);
    res.json({ ...d, text: formatWeeklyCash(d) });
  });

  // ---------- Dis baglanti adresleri (gizli anahtar icerir; yalnizca sahibine) ----------
  app.get("/api/links", (req, res) => {
    const s = getSettings();
    res.json({
      calendar: s.calendar.enabled && s.calendar.token ? `/takvim/${s.calendar.token}.ics` : "",
      webChat: s.webChat.enabled && s.webChat.key ? `/site/widget.js?key=${s.webChat.key}` : "",
      webOrigins: [...webOrigins()],
      pbx: s.pbx.enabled && s.pbx.token ? `/hook/santral/${s.pbx.token}` : "",
      instagram: s.instagram.enabled ? { callback: "/hook/instagram", verifyToken: s.instagram.verifyToken } : null,
      hook: { secret: s.hook.enabled ? s.hook.secret : "", lastError: hookStatus().lastError },
    });
  });
  app.post(
    "/api/links/renew",
    guard((req, res) => {
      const which = String(req.body?.which || "");
      const map = { calendar: ["calendar", "token"], webChat: ["webChat", "key"], pbx: ["pbx", "token"], instagram: ["instagram", "verifyToken"], hook: ["hook", "secret"] };
      if (!Object.hasOwn(map, which)) return res.status(400).json({ error: "Geçersiz istek" });
      const [group, key] = map[which];
      saveSettings({ [group]: { [key]: newToken() } });
      log(`Bağlantı adresi yenilendi: ${which}`);
      res.json({ ok: true });
    }),
  );
  app.post(
    "/api/links/test-hook",
    guard(async (req, res) => {
      const ok = await emitHook("test", { message: "Bağlantı denemesi" });
      res.json({ ok, error: ok ? "" : hookStatus().lastError || "Dış bildirim kapalı ya da adres girilmemiş" });
    }),
  );

  // Stok kaynagi WhatsApp bagli olmasa da belirlenen aralikla okunur
  setInterval(() => {
    if (!stockSyncDue()) return;
    syncStock()
      .then((r) => log(`Stok kaynağı okundu: ${r.count} ürün`))
      .catch((err) => log(`Stok kaynağı okunamadı: ${err.message}`, "error"));
  }, 60 * 1000).unref();
}
