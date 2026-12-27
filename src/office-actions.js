// Ofis islerinin mesaj gonderen adimlari. Gonderim islevleri disaridan verilir (io), boylece panel,
// sahibin komutlari ve otomatik isler ayni kodu kullanir.
// io: { sendToCustomer(chatId, text), sendToOwner(text), sendToNumber(phone, text), sendDocument(chatId, buffer, fileName, caption), notifyCustomer(order, kind), log(text, level) }
import { getSettings, getOrders, updateOrder } from "./store.js";
import { money } from "./features.js";
import { quotePdf } from "./pdf.js";
import { emitHook, orderPayload } from "./hooks.js";
import {
  decideReceipt,
  getReceipts,
  getDebts,
  debtLeft,
  debtCustomerText,
  markCustomerReminded,
  getQuotes,
  updateQuote,
  quoteText,
  quoteFooter,
  getSupplies,
  updateSupply,
  supplyMessage,
  assignRepair,
  assignMessage,
  cleanInvoice,
  splitTracking,
  syncStock,
} from "./office.js";

export function officeActions(io) {
  const log = (text, level) => io.log?.(text, level);

  /** Siparisi odendi isaretler, musteriye haber verir. */
  async function markPaid(no) {
    const before = getOrders().find((o) => o.no === Number(no));
    if (!before) throw new Error("Sipariş bulunamadı");
    if (before.paid) return { order: before, notified: false };
    const order = updateOrder(before.no, { paid: true, paidAt: Date.now() });
    const notified = Boolean(await io.notifyCustomer?.(order, "odeme"));
    emitHook("order.paid", orderPayload(order)).catch(() => {});
    return { order, notified };
  }

  /** Dekont karari: onayda siparis odendi olur ya da veresiye dusulur; rette musteriye kibarca haber verilir. */
  async function decide(no, approve) {
    const { receipt, debt } = decideReceipt(no, approve);
    let order = null;
    let notified = false;
    if (approve && receipt.orderNo) ({ order, notified } = await markPaid(receipt.orderNo).catch(() => ({ order: null, notified: false })));
    if (approve && debt && receipt.chatId) {
      const left = debtLeft(debt);
      notified = Boolean(await io.sendToCustomer(receipt.chatId, `💳 Ödemeniz alındı, teşekkür ederiz.${left > 0 ? ` Kalan tutar: ${money(left)}.` : " Hesabınız kapandı."}`));
    }
    if (!approve && receipt.chatId && !receipt.test) {
      notified = Boolean(await io.sendToCustomer(receipt.chatId, "Gönderdiğiniz dekontu kontrol ettik ancak ödemeyi hesabımızda göremedik. Dekontu ve tutarı kontrol edip tekrar gönderebilir misiniz?"));
    }
    log(`Dekont #${receipt.no} ${approve ? "onaylandı" : "reddedildi"}`);
    emitHook(approve ? "receipt.approved" : "receipt.rejected", { no: receipt.no, orderNo: receipt.orderNo, debtNo: receipt.debtNo, amount: receipt.amount }).catch(() => {});
    return { receipt, order, debt, notified };
  }

  /** Teklifi musteriye WhatsApp'tan yazi ve PDF olarak gonderir. */
  async function sendQuote(no) {
    const quote = getQuotes().find((q) => q.no === Number(no));
    if (!quote) throw new Error("Teklif bulunamadı");
    if (quote.status === "iptal") throw new Error("Bu teklif iptal edilmiş");
    if (!quote.chatId) throw new Error("Teklifte müşterinin telefon numarası yok; PDF'i panelden indirip elden verebilirsin");
    const sent = await io.sendToCustomer(quote.chatId, quoteText(quote));
    if (!sent) throw new Error("Müşteriye mesaj gönderilemedi (WhatsApp bağlı mı, numara muaf mı?)");
    let pdf = false;
    try {
      pdf = Boolean(await io.sendDocument?.(quote.chatId, quoteBuffer(quote, io.botNumber?.()), `Teklif-${quote.no}.pdf`, `Fiyat teklifi #${quote.no}`));
    } catch (err) {
      log(`Teklif PDF'i gönderilemedi: ${err.message}`, "error");
    }
    updateQuote(quote.no, { status: "gonderildi" });
    log(`Teklif #${quote.no} gönderildi`);
    emitHook("quote.sent", { no: quote.no, total: quote.total, customerName: quote.customerName, phone: quote.phone }).catch(() => {});
    return { quote, pdf };
  }

  /** Musteri teklif istedi: ayara gore hemen gider ya da sahibinin onayi beklenir. */
  async function quoteRequested(quote, { who = "" } = {}) {
    if (quote.test) return { sent: false };
    if (getSettings().office.quoteAuto) {
      try {
        await sendQuote(quote.no);
        await io.sendToOwner(`📄 *Teklif gönderildi* #${quote.no}${who ? ` — ${who}` : ""}\nToplam: ${money(quote.total)}`);
        return { sent: true };
      } catch (err) {
        log(`Teklif gönderilemedi: ${err.message}`, "error");
      }
    }
    await io.sendToOwner(`📄 *Teklif isteği* #${quote.no}${who ? ` — ${who}` : ""}\n${quote.items.map((i) => `• ${i.qty} x ${i.name} — ${money(i.unit)}`).join("\n")}\nToplam: ${money(quote.total)}\n\nGöndermem için: "bot teklif ${quote.no} gönder" — vazgeçmek için: "bot teklif ${quote.no} iptal"`);
    return { sent: false };
  }

  /** Onaylanan tedarikci siparisini tedarikciye yazar. */
  async function sendSupply(no) {
    const item = getSupplies().find((s) => s.no === Number(no));
    if (!item) throw new Error("Tedarikçi siparişi bulunamadı");
    if (item.status !== "taslak") throw new Error("Bu sipariş zaten gönderilmiş ya da iptal edilmiş");
    const sent = await io.sendToNumber(item.phone, supplyMessage(item));
    if (!sent) throw new Error("Tedarikçiye mesaj gönderilemedi (WhatsApp bağlı mı?)");
    updateSupply(item.no, { status: "gonderildi" });
    log(`Tedarikçi siparişi #${item.no} gönderildi: ${item.supplier}`);
    return item;
  }

  /** Tamir isini calisana atar ve calisana haber verir. */
  async function assign(no, name) {
    const { repair, member } = assignRepair(no, name);
    const notified = member ? Boolean(await io.sendToNumber(member.phone, assignMessage(repair))) : false;
    if (member) log(`Fiş ${repair.no} ${member.name} adlı çalışana atandı`);
    return { repair, member, notified };
  }

  /** Borcluya kibar hatirlatma (sahibin istegiyle, hemen). */
  async function remindDebt(no) {
    const debt = getDebts().find((d) => d.no === Number(no));
    if (!debt || debt.closedAt) throw new Error("Açık borç kaydı bulunamadı");
    if (!debt.chatId) throw new Error("Bu kayıtta telefon numarası yok");
    if (!debt.dueAt) throw new Error("Önce vade tarihi gir");
    const sent = await io.sendToCustomer(debt.chatId, debtCustomerText(debt));
    if (!sent) throw new Error("Mesaj gönderilemedi (WhatsApp bağlı mı, numara muaf mı?)");
    markCustomerReminded(debt.no);
    return debt;
  }

  /** Kargo bilgisini yazar ("Aras 123456" firma ve numaraya ayrilir), musteriye haber verir. */
  async function setTracking(no, text, carrierName = "") {
    const before = getOrders().find((o) => o.no === Number(no));
    if (!before) throw new Error("Sipariş bulunamadı");
    const parsed = splitTracking(text);
    const carrier = String(carrierName || "").trim().slice(0, 40) || parsed.carrier;
    const tracking = (carrier ? parsed.no : String(text || "").trim()).slice(0, 300);
    const changed = tracking !== (before.tracking || "") || carrier !== (before.carrier || "");
    const order = updateOrder(before.no, { tracking, carrier: tracking ? carrier : "" });
    const notified = changed && tracking ? Boolean(await io.notifyCustomer?.(order, "kargo")) : false;
    if (changed && tracking) emitHook("order.shipped", orderPayload(order)).catch(() => {});
    return { order, notified };
  }

  /** Fatura bilgisini siparise yazar ve dis programa bildirir. */
  function setInvoice(no, input) {
    const before = getOrders().find((o) => o.no === Number(no));
    if (!before) throw new Error("Sipariş bulunamadı");
    const order = updateOrder(before.no, { invoice: cleanInvoice(input) });
    emitHook("invoice.ready", orderPayload(order)).catch(() => {});
    return order;
  }

  async function runStockSync() {
    const result = await syncStock();
    log(`Stok kaynağı okundu: ${result.count} ürün`);
    return result;
  }

  return { markPaid, decide, sendQuote, quoteRequested, sendSupply, assign, remindDebt, setTracking, setInvoice, runStockSync, pendingReceipts: () => getReceipts().filter((r) => r.status === "bekliyor" && !r.test) };
}

/** Teklif PDF'i. number: isletmenin WhatsApp hatti (botun bagli oldugu numara); bos birakilabilir. */
export function quoteBuffer(quote, number = "") {
  const s = getSettings();
  const contact = String(number || "").replace(/\D/g, "");
  return quotePdf(quote, { business: String(s.businessName || "").trim(), contact: contact ? `WhatsApp: +${contact}` : "", footer: quoteFooter() });
}
