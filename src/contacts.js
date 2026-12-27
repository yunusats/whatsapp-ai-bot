// Rehber: bagli WhatsApp'in rehberindeki ve disaridan alinan (telefon rehberi, .vcf dosyasi) kisiler.
// Yalnizca isletme sahibi gorur; yapay zekaya verilmez. Muaf numaralari toplu secmek icin kullanilir.
import { loadData, saveData, getSettings, saveSettings, getChats, parseExemptList, formatExemptList, isExemptNumber } from "./store.js";

const FILE = "contacts.json";
const MAX_CONTACTS = 20000;
export const MAX_EXEMPT = 5000;

const digits = (value) => String(value ?? "").replace(/\D/g, "");
const tail10 = (value) => digits(value).slice(-10);
const cleanName = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

/** Rehberde yazildigi haliyle numarayi WhatsApp bicimine cevirir: "0533 123 45 67" -> "905331234567". */
export function normalizeNumber(value) {
  const raw = String(value ?? "").trim();
  let n = digits(raw);
  if (raw.startsWith("+")) return n.length >= 8 && n.length <= 15 ? n : "";
  if (n.startsWith("00")) n = n.slice(2);
  else if (n.length === 11 && n.startsWith("0")) n = "90" + n.slice(1);
  else if (n.length === 10 && n.startsWith("5")) n = "90" + n;
  return n.length >= 10 && n.length <= 15 ? n : "";
}

// numara -> { name (rehberdeki ad), notify (kisinin kendi yazdigi ad) }
let contacts = loadData(FILE, {});
if (!contacts || typeof contacts !== "object" || Array.isArray(contacts)) contacts = {};

let saveTimer = null;
function saveLater() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      saveData(FILE, contacts);
    } catch (err) {
      console.error(`${FILE} kaydedilemedi: ${err.message}`);
    }
  }, 1500);
  saveTimer.unref?.();
}

/** Kisileri rehbere isler. [{ number, name?, notify? }] alir; rehbere giren numaralari dondurur. */
export function upsertContacts(list) {
  const touched = [];
  let changed = false;
  for (const item of Array.isArray(list) ? list : []) {
    const number = normalizeNumber(item?.number);
    if (!number) continue;
    const name = cleanName(item.name);
    const notify = cleanName(item.notify);
    const old = Object.hasOwn(contacts, number) ? contacts[number] : null;
    if (!old && Object.keys(contacts).length >= MAX_CONTACTS) continue;
    const next = { name: name || old?.name || "", notify: notify || old?.notify || "" };
    if (!old || old.name !== next.name || old.notify !== next.notify) {
      contacts[number] = next;
      changed = true;
    }
    touched.push(number);
  }
  if (changed) saveLater();
  return touched;
}

export const contactCount = () => Object.keys(contacts).length;

/** Secim ekrani icin tek liste: rehber + panelde gorunen sohbetler + muaf listesi. Ada gore sirali. */
export function listContacts() {
  const byTail = new Map();
  const put = (number, name, source) => {
    const n = digits(number);
    const tail = tail10(n);
    if (tail.length < 7) return;
    const old = byTail.get(tail);
    if (old) {
      if (!old.name && name) old.name = name;
      return;
    }
    byTail.set(tail, { number: n, name: name || "", source });
  };
  const exemptList = parseExemptList(getSettings().ignoreNumbers);
  for (const [number, c] of Object.entries(contacts)) put(number, c.name || c.notify, "rehber");
  for (const [id, chat] of Object.entries(getChats())) {
    if (id.endsWith("@g.us")) continue;
    put(chat.phone || (id.endsWith("@s.whatsapp.net") ? id.split("@")[0] : ""), cleanName(chat.name), "sohbet");
  }
  for (const p of exemptList) put(p.number, p.name, "muaf");
  const owner = tail10(getSettings().ownerNumber);
  const out = [];
  for (const [tail, c] of byTail) {
    if (owner.length >= 7 && tail === owner) continue; // bildirim numarasi muaf tutulamaz
    out.push({ number: c.number, name: c.name, exempt: isExemptNumber(c.number) });
  }
  const collator = new Intl.Collator("tr", { sensitivity: "base", numeric: true });
  out.sort((a, b) => (!a.name === !b.name ? collator.compare(a.name || a.number, b.name || b.number) : a.name ? -1 : 1));
  return out;
}

/** Muaf listesine toplu ekler / listeden toplu cikarir. Yeni listeyi kaydeder. */
export function bulkExempt({ add = [], remove = [] } = {}) {
  const removeTails = new Set((Array.isArray(remove) ? remove : []).map(tail10).filter((t) => t.length >= 7));
  const current = parseExemptList(getSettings().ignoreNumbers);
  const kept = current.filter((p) => !removeTails.has(tail10(p.number)));
  const have = new Set(kept.map((p) => tail10(p.number)));
  const owner = tail10(getSettings().ownerNumber);
  let added = 0;
  let full = false;
  for (const item of Array.isArray(add) ? add : []) {
    const number = normalizeNumber(item?.number) || (digits(item?.number).length >= 10 ? digits(item.number).slice(0, 15) : "");
    const tail = tail10(number);
    if (!number || have.has(tail) || removeTails.has(tail) || (owner.length >= 7 && tail === owner)) continue;
    if (kept.length >= MAX_EXEMPT) {
      full = true;
      break;
    }
    have.add(tail);
    // Ad icinde rakam / ayirici kalirsa listeye fazladan numara gibi okunur
    kept.push({ number, name: cleanName(item.name).replace(/[\d,;]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) });
    added += 1;
  }
  const removed = current.length - (kept.length - added);
  if (added || removed) saveSettings({ ignoreNumbers: formatExemptList(kept) });
  return { added, removed, total: kept.length, full, ignoreNumbers: getSettings().ignoreNumbers };
}

// ---------- Rehber dosyasi (.vcf) ----------
function decodeQuotedPrintable(value, charset) {
  const bytes = [];
  const text = value.replace(/=\r?\n/g, "");
  for (let i = 0; i < text.length; i++) {
    const hex = text[i] === "=" ? text.slice(i + 1, i + 3) : "";
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      for (const b of Buffer.from(text[i], "utf8")) bytes.push(b);
    }
  }
  const buf = Buffer.from(bytes);
  try {
    return new TextDecoder(/^(windows-125\d|iso-8859-\d+)$/i.test(charset) ? charset.toLowerCase() : "utf-8").decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

/** Telefonun "Kisileri disa aktar" ile verdigi .vcf dosyasini [{ number, name }] listesine cevirir. */
export function parseVcf(text) {
  const out = [];
  const seen = new Set();
  // Quoted-printable satirlar "=" ile, digerleri bosluk/sekme ile devam eder
  const unfolded = String(text ?? "").replace(/=\r?\n(?=\S)/g, "").replace(/\r?\n[ \t]/g, "");
  let card = null;
  for (const line of unfolded.split(/\r?\n/)) {
    const upper = line.trim().toUpperCase();
    if (upper === "BEGIN:VCARD") {
      card = { fn: "", n: "", tels: [] };
      continue;
    }
    if (!card) continue;
    if (upper === "END:VCARD") {
      const name = cleanName(card.fn || card.n);
      for (const tel of card.tels) {
        const number = normalizeNumber(tel);
        if (!number || seen.has(tail10(number))) continue;
        seen.add(tail10(number));
        out.push({ number, name });
        if (out.length >= MAX_CONTACTS) return out;
      }
      card = null;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const params = line.slice(0, colon).split(";");
    const key = params[0].replace(/^[^.]*\./, "").toUpperCase(); // "item1.TEL" -> "TEL"
    let value = line.slice(colon + 1);
    if (params.some((p) => /^(ENCODING=)?QUOTED-PRINTABLE$/i.test(p))) {
      const charset = params.map((p) => /^CHARSET=(.+)$/i.exec(p)?.[1]).find(Boolean) || "utf-8";
      value = decodeQuotedPrintable(value, charset);
    }
    if (key === "FN") card.fn = value.replace(/\\([,;\\])/g, "$1");
    else if (key === "N") card.n = value.split(";").slice(0, 2).reverse().join(" ").replace(/\\([,;\\])/g, "$1");
    else if (key === "TEL") card.tels.push(value.replace(/^tel:/i, ""));
  }
  return out;
}
