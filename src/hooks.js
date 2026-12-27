// Dis bildirim (webhook): siparis, odeme, fatura bilgisi gibi olaylari sahibin baska bir programina
// (e-fatura, muhasebe, otomasyon) iletir. Kapaliyken hicbir yere istek gitmez.
import crypto from "node:crypto";
import { getSettings } from "./store.js";
import { assertPublicUrl } from "./products.js";

const TIMEOUT_MS = 8000;
let lastError = "";
export const hookStatus = () => ({ lastError });

/** Olayi iletir. Basariliysa true; kapaliysa ya da hata olursa false (cagiran beklemek zorunda degildir). */
export async function emitHook(event, data = {}) {
  const hook = getSettings().hook;
  const url = String(hook.url || "").trim();
  if (!hook.enabled || !/^https:\/\//i.test(url)) return false;
  try {
    await assertPublicUrl(url);
    const body = JSON.stringify({ event, at: new Date().toISOString(), data });
    const headers = { "Content-Type": "application/json", "User-Agent": "StoreAssistantBot/1.0" };
    if (hook.secret) headers["X-Bot-Signature"] = `sha256=${crypto.createHmac("sha256", hook.secret).update(body).digest("hex")}`;
    const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    lastError = "";
    return true;
  } catch (err) {
    lastError = `${event}: ${String(err.message).slice(0, 120)}`;
    return false;
  }
}

/** Dis programa giden siparis ozeti. */
export const orderPayload = (o) => ({
  no: o.no,
  status: o.status,
  createdAt: o.createdAt,
  customerName: o.customerName,
  phone: o.phone || o.whatsapp || "",
  address: o.address || "",
  items: (o.items || []).map((i) => ({ name: i.name, qty: i.qty, unitPrice: i.unitPrice || "" })),
  total: o.total || "",
  payment: o.payment || "",
  paid: Boolean(o.paid),
  carrier: o.carrier || "",
  tracking: o.tracking || "",
  invoice: o.invoice || null,
});
