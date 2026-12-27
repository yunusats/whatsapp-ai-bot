// Dakikada bir calisan otomatik isler: gecelik yedek, stok gelince haber, memnuniyet sorusu,
// haftalik kacan satis raporu ve kampanya gonderimi. Mesaj gonderme islevleri disaridan verilir.
import { getSettings, getAgenda, updateAgenda, setState, dayKey, touchChat, getChat } from "./store.js";
import { searchProducts } from "./products.js";
import {
  isBackupDue,
  createBackup,
  closePastAppointments,
  feedbackDue,
  markFeedbackSent,
  feedbackQuestion,
  isLostSalesDue,
  buildLostSales,
  formatLostSales,
  nextCampaignTarget,
  markCampaignSent,
  getCampaign,
} from "./features.js";
import { buildTopAsked, formatTopAsked } from "./sales.js";
import {
  debtsDueForOwner,
  markOwnerReminded,
  debtOwnerText,
  debtsDueForCustomer,
  markCustomerReminded,
  debtCustomerText,
  teamJobsToAsk,
  markTeamAsked,
  teamAskMessage,
  autoSupplyDrafts,
  supplyOwnerText,
  buildWeeklyCash,
  formatWeeklyCash,
} from "./office.js";

const STOCK_GAP_MS = Number(process.env.STOCK_CHECK_MS) || 30 * 60 * 1000; // ortam degiskeni yalnizca denemeler icin
let lastStockCheck = 0;
const stockChecked = new Map(); // urun -> son bakilma zamani (cok urun varsa sirayla bakilir)

const lower = (v) => String(v ?? "").toLocaleLowerCase("tr");
const norm = (v) =>
  lower(v)
    .replace(/(\d)\s+(gb|tb|mah)\b/g, "$1$2")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Bekleme listesindeki urun ile sitedeki urun ayni mi? Beklenen urunun her kelimesi urun adinda gecmeli. */
export function matchesProduct(wanted, name) {
  const hay = ` ${norm(name)} `;
  const tokens = norm(wanted).split(" ").filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => hay.includes(` ${t} `));
}

/** Bekleme listesindeki urunler sitede stoga girdiyse bekleyenlere haber verir. Haber verilen kisi sayisini dondurur. */
export async function checkStockAlerts({ sendToCustomer, sendToOwner, log, isBotOff, now = Date.now(), force = false, gapMs = 2500 }) {
  const s = getSettings();
  if (!s.stockAlert || s.site.type === "none" || !s.site.url) return 0;
  if (!force && now >= lastStockCheck && now - lastStockCheck < STOCK_GAP_MS) return 0;
  lastStockCheck = now;
  const groups = new Map();
  for (const a of getAgenda()) {
    if (a.kind !== "bekleme" || a.done || !a.chatId || !a.product) continue;
    const key = lower(a.product);
    groups.set(key, [...(groups.get(key) || []), a]);
  }
  const order = [...groups.keys()].sort((a, b) => (stockChecked.get(a) || 0) - (stockChecked.get(b) || 0)).slice(0, 8);
  let notified = 0;
  const lines = [];
  for (const key of order) {
    stockChecked.set(key, now);
    const items = groups.get(key);
    let found;
    try {
      const data = JSON.parse(await searchProducts(items[0].product, { fresh: true }));
      found = (data.urunler || []).find((p) => p.stokta === true && matchesProduct(items[0].product, p.ad));
    } catch {
      continue; // siteye ulasilamadi: sonraki turda yeniden denenir
    }
    if (!found) continue;
    const text = `🔔 Beklediğiniz *${found.ad}* stoğa girdi.${found.fiyat ? `\nFiyat: ${found.fiyat}` : ""}${found.link ? `\n${found.link}` : ""}\nAyırmamızı isterseniz yazmanız yeterli.`;
    let count = 0;
    for (const item of items.slice(0, 20)) {
      if (isBotOff?.(item.chatId)) continue; // bot kapali sohbet: sahibi elle haber verir
      if (await sendToCustomer(item.chatId, text)) {
        updateAgenda(item.id, { done: true, doneAt: now, auto: true });
        count++;
      }
      if (gapMs) await new Promise((resolve) => setTimeout(resolve, gapMs));
    }
    if (count) {
      notified += count;
      lines.push(`• ${found.ad}: ${count} müşteri`);
    }
  }
  for (const key of stockChecked.keys()) if (!groups.has(key)) stockChecked.delete(key);
  if (lines.length) {
    await sendToOwner(`🔔 *Stoğa giren ürün bekleyenlere haber verildi*\n${lines.join("\n")}`);
    log(`Stok haberi verildi: ${notified} müşteri`);
  }
  return notified;
}

/** Zamanlayicinin her turunda cagrilir. deps: { sendToCustomer, sendToOwner, log, isBotOff, now? } */
export async function runAutomation(deps) {
  const { sendToCustomer, sendToOwner, sendToNumber, log, isBotOff } = deps;
  const now = deps.now ?? Date.now();
  const date = new Date(now);
  const hour = date.getHours();
  const daytime = hour >= 9 && hour < 21;
  const step = async (label, fn) => {
    try {
      await fn();
    } catch (err) {
      log(`${label}: ${err.message}`, "error");
    }
  };

  await step("Gece yedeği alınamadı", async () => {
    if (!isBackupDue(date)) return;
    setState({ lastBackupDate: dayKey(date) }); // once isaretle: hata olursa her dakika denenmesin
    log(`Gece yedeği alındı: ${createBackup("", date).name}`);
  });

  await step("Randevular güncellenemedi", async () => closePastAppointments(now));

  if (daytime) await step("Stok kontrolü yapılamadı", () => checkStockAlerts({ ...deps, now }));

  if (daytime) {
    await step("Memnuniyet sorusu gönderilemedi", async () => {
      const item = feedbackDue(now)[0];
      if (!item) return;
      if (isBotOff?.(item.chatId)) return markFeedbackSent(item.id, now, "atlandi");
      const sent = await sendToCustomer(item.chatId, feedbackQuestion(item.ref));
      markFeedbackSent(item.id, now, sent ? "" : "atlandi");
      if (sent) log(`Memnuniyet sorusu gönderildi: ${getChat(item.chatId)?.phone || item.chatId}`);
    });
  }

  await step("Kaçan satış raporu gönderilemedi", async () => {
    if (!isLostSalesDue(date)) return;
    setState({ lastLostSalesDate: dayKey(date) });
    const cash = getSettings().office.weeklyCash ? buildWeeklyCash(7, now) : null;
    const cashText = cash && (cash.total > 0 || cash.receivable > 0 || cash.orderCount > 0) ? formatWeeklyCash(cash) : "";
    const text = [cashText, formatLostSales(buildLostSales(7, now)), formatTopAsked(buildTopAsked(7, now))].filter(Boolean).join("\n\n");
    if (text && (await sendToOwner(text))) log("Haftalık rapor gönderildi");
  });

  // ---------- Ofis isleri ----------
  if (daytime) {
    await step("Alacak hatırlatması gönderilemedi", async () => {
      if (!getSettings().office.debtRemind) return;
      const due = debtsDueForOwner(now);
      if (!due.length) return;
      if (await sendToOwner(debtOwnerText(due.slice(0, 15), now))) {
        markOwnerReminded(due, now);
        log(`Alacak hatırlatması gönderildi: ${due.length} kayıt`);
      }
    });

    // Musteriye hatirlatma: yalnizca sahibinin o borc icin actigi kayitlar, turda en cok bir kisi
    await step("Borç hatırlatması gönderilemedi", async () => {
      const debt = debtsDueForCustomer(now)[0];
      if (!debt) return;
      markCustomerReminded(debt.no, now); // once isaretle: gonderilemezse her dakika denenmesin
      if (isBotOff?.(debt.chatId)) return;
      if (await sendToCustomer(debt.chatId, debtCustomerText(debt))) log(`Borç hatırlatması gönderildi: #${debt.no}`);
    });

    await step("Çalışana iş sorulamadı", async () => {
      if (!sendToNumber) return;
      const ask = teamJobsToAsk(now)[0];
      if (!ask) return;
      markTeamAsked(ask.jobs, now);
      if (await sendToNumber(ask.member.phone, teamAskMessage(ask.jobs))) log(`Çalışana iş soruldu: ${ask.member.name} (${ask.jobs.length} iş)`);
    });

    await step("Tedarikçi taslağı hazırlanamadı", async () => {
      for (const draft of autoSupplyDrafts(now)) {
        log(`Tedarikçi siparişi taslağı hazırlandı #${draft.no}: ${draft.supplier}`);
        await sendToOwner(supplyOwnerText(draft));
      }
    });
  }

  // Kampanya: dakikada en fazla bir kisiye, gunluk sinir icinde (toplu gonderim numaranin kapatilmasina yol acabilir)
  await step("Kampanya mesajı gönderilemedi", async () => {
    const target = nextCampaignTarget(date);
    if (!target) return;
    const ok = Boolean(await sendToCustomer(target.chatId, target.text));
    markCampaignSent(target.chatId, ok, date);
    if (ok && getChat(target.chatId)) touchChat(target.chatId, { promoTs: now });
    const c = getCampaign();
    if (c?.finishedAt) {
      log(`Kampanya tamamlandı: ${c.sent} kişi`);
      await sendToOwner(`📣 *Kampanya tamamlandı*\n${c.sent} kişiye gönderildi${c.failed ? `, ${c.failed} kişiye gönderilemedi` : ""}.`);
    }
  });
}
