// Basit JSON dosya deposu: ayarlar, siparisler, sohbet gecmisi, sohbet bilgileri, sayaclar.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// Masaustu uygulamasi ve sunucu kurulumu veri klasorunu BOT_DATA_DIR ile belirler.
export const DATA_DIR = process.env.BOT_DATA_DIR || path.join(here, "..", "data");
export const MEDIA_DIR = path.join(DATA_DIR, "media");
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const file = (name) => path.join(DATA_DIR, name);

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file(name), "utf8"));
  } catch {
    return fallback;
  }
}

let frozen = false;
/** Yedekten geri yukleme sirasinda: bellekteki eski veriler geri yuklenen dosyalarin ustune yazilmasin. */
export function freezeWrites() {
  frozen = true;
}

function writeJson(name, value) {
  if (frozen) return;
  const tmp = file(name) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file(name));
}

// Sik degisen dosyalar icin gecikmeli yazma
const pendingSaves = new Map();
function saveSoon(name, getValue) {
  if (pendingSaves.has(name)) return;
  pendingSaves.set(
    name,
    {
      write: () => {
        // Disk dolu / dosya kilitli gibi durumlar programi durdurmamali
        try {
          writeJson(name, getValue());
        } catch (err) {
          console.error(`${name} kaydedilemedi: ${err.message}`);
        }
      },
      timer: setTimeout(() => {
        const pending = pendingSaves.get(name);
        pendingSaves.delete(name);
        pending?.write();
      }, 1500),
    },
  );
}

/** Ek ozelliklerin (servis, garanti, takas...) kendi dosyalari icin okuma/yazma. */
export const loadData = (name, fallback) => readJson(name, fallback);
export const saveData = (name, value) => writeJson(name, value);

/** Bekleyen kayitlari hemen diske yazar (program kapanirken ya da yeniden baslarken). */
export function flushSaves() {
  for (const [name, pending] of [...pendingSaves]) {
    clearTimeout(pending.timer);
    pendingSaves.delete(name);
    pending.write();
  }
}

// ---------- Ayarlar ----------
export const DEFAULT_SETTINGS = {
  botEnabled: true,
  businessType: "eticaret",
  businessName: "",
  businessInfo: "",
  extraInstructions: "",
  site: { type: "none", url: "", searchUrl: "", wcKey: "", wcSecret: "", createOrders: false },
  ownerNumber: "",
  notifyOwner: true,
  replyInGroups: false,
  ignoreNumbers: "",
  replyMode: "herkes", // herkes | izinli (yalnizca izin verilen numaralara cevap ver)
  allowNumbers: "", // izinli numaralar: satir basina "numara ad"
  orderReminder: { enabled: true, hours: 3 }, // onaylanmayan siparisi sahibine hatirlat
  // Sesli asistan: sahibin sesli mesaji komut sayilir; reply: kapali | sahip | herkes (sesli mesaja sesli cevap)
  voiceAssistant: { enabled: true, reply: "sahip", voice: "Charon" },
  callReply: "kapali", // arayana cevap: kapali | cevapsiz (acilmayan aramaya yaz) | hemen (aramayi reddet ve yaz)
  callVoice: true, // arayana yazinin yaninda sesli mesaj da gonder
  callReplyText: "", // arayana gidecek mesaj (bos: hazir metin)
  lookupNotice: true, // urun sorulunca once "Hemen bakiyorum, kontrol ediyorum" yaz
  competitors: "", // rakip siteler (satir basina bir adres)
  priceWatch: true, // musteri urun/fiyat sordugunda rakip fiyatlarini sahibine gonder
  location: "", // isletmenin konumu (sehir/ilce): yakindaki magazalarin fiyat aramasi icin
  ownerName: "", // sahibinden nasil soz edilecegi ("Mustafa Bey")
  personalMode: false, // numara ozel yazismalar icin de kullaniliyor: arkadasca yazana arkadasca, "Bot yaziyor" etiketiyle cevap
  competitorWatch: "", // gunluk sunumda rakip fiyati bakilacak urunler (virgulle)
  pauseAfterHumanMinutes: 30,
  historyLimit: 20,
  vision: true, // musterinin gonderdigi fotograflari anla
  sendImages: true, // sorulan urunun gorselini gonder
  hours: {
    enabled: false,
    start: "09:00",
    end: "18:00",
    days: [1, 2, 3, 4, 5, 6], // 0 = Pazar
    mode: "note", // note: bot cevaplar ama mesai disi oldugunu belirtir | message: yalnizca sabit mesaj
    message: "Şu an mesai saatleri dışındayız. Mesajınızı aldık, mesai başladığında size döneceğiz.",
  },
  dailySummary: { enabled: false, time: "21:00", presentation: true }, // presentation: ozeti yapay zeka sunum olarak anlatir
  assistantName: "", // asistanin musteriye kendini tanitirken kullandigi ad (bos: ad kullanmaz)
  tone: "samimi", // samimi | resmi
  rudeReply: "iade", // hakaret edene: iade (sozunu iade eden net cevap) | kibar (gormezden gelir)
  humanTyping: true, // "yaziyor..." gosterip mesaji insan hiziyla, gerekirse birkac parcada gonder
  timezone: "", // IANA saat dilimi (ornegin Europe/Istanbul, Asia/Nicosia); bos: cihazin saati
  morningBrief: { enabled: false, time: "09:00" }, // sabah ajandasi: bugunun hatirlatmalari ve bekleyen isler
  webSearch: true, // urun/cihaz ozellikleri (renk, hafiza, teknik ozellik) icin internette arama
  paymentInfo: "", // IBAN / odeme talimati: musteri havale-EFT secerse bot bunu paylasir
  notifyCustomer: true, // siparis durumu degisince musteriye haber ver
  followUp: {
    enabled: false,
    hours: 24,
    message: "Merhaba 👋 Sorduğunuz ürünle ilgili yardımcı olabileceğim bir şey var mı? Sipariş vermek isterseniz buradayım.",
  },
  stockAlert: true, // bekleme listesindeki urun sitede stoga girince musteriye kendiliginden haber ver
  tradeIn: { enabled: true, info: "" }, // takas / ikinci el: info = alim kosullari (sahibin yazdigi)
  installments: "", // taksit oranlari: "3:5, 6:12" (ay: vade farki yuzdesi)
  currency: { code: "USD", rate: 0 }, // rate 0: gunun kuru (TCMB doviz satis); >0: sahibin kendi kuru
  lostSales: { enabled: true, day: 1, time: "10:00" }, // haftalik kacan satis raporu (1 = Pazartesi)
  service: { enabled: true }, // tamir takibi ve garanti sorgusu
  appointments: { enabled: false, slotMinutes: 30, perSlot: 1 }, // servis randevusu (calisma saatleri "hours" ayarindan)
  feedback: { enabled: false, days: 3, reviewLink: "" }, // teslimden sonra memnuniyet sorusu
  promo: { dailyMax: 30 }, // kampanya: gunde en fazla kac kisiye
  backup: { enabled: true, keep: 7 }, // gecelik yedek, kac gun saklanacagi
  // Ofis (sekreter) isleri
  office: {
    receipts: true, // dekont gelince tutari siparisle karsilastirip sahibine sorar
    payLink: "", // sahibin sanal POS / odeme sayfasi adresi ({tutar}, {no} doldurulur); bot odeme almaz
    debtRemind: true, // vadesi gelen alacaklari sahibine hatirlatir
    quotes: true, // musteri teklif isteyebilir
    quoteAuto: false, // kapaliyken teklif sahibinin onayindan sonra gider
    quoteDays: 7,
    quoteNote: "Fiyatlara KDV dahildir.",
    invoice: false, // sipariste fatura bilgisi sorulur
    teamAskHours: 24, // atanan isten bu kadar saat haber gelmezse calisana sorulur
    weeklyCash: true, // haftalik rapora kasa ozeti eklenir
  },
  cargo: { carriers: "Yurtiçi Kargo\nAras Kargo\nMNG Kargo\nPTT Kargo\nSürat Kargo\nHepsiJET\nTrendyol Express\nKolay Gelsin" },
  stockSync: { enabled: false, url: "", everyMin: 60, headerName: "", headerValue: "" }, // stok programinin verdigi adres (CSV / JSON)
  suppliers: "", // "Ad | numara | anahtar kelimeler"
  supply: { auto: false, threshold: 2, reorder: 5 },
  team: "", // "Ad | numara"
  calendar: { enabled: false, token: "" },
  webChat: { enabled: false, key: "", title: "", greeting: "", origins: "", dailyMax: 300 },
  instagram: { enabled: false, verifyToken: "", pageToken: "", appSecret: "" },
  pbx: { enabled: false, token: "", reply: true },
  hook: { enabled: false, url: "", secret: "" }, // disaridaki programa (e-fatura, muhasebe, otomasyon) olay bildirimi
  alternatives: true, // stokta yoksa benzer urun oner
  crossSell: { enabled: true, rules: "telefon, iphone, samsung, xiaomi: kılıf, ekran koruyucu, şarj aleti\nlaptop, notebook, macbook: çanta, mouse" },
  multilingual: true, // musteri hangi dilde yazarsa o dilde cevap
  loyalty: { enabled: false, minOrders: 1, percent: 5 },
  staff: [], // calisan hesaplari: [{ id, name, salt, hash }] (sifrenin kendisi saklanmaz)
  voice: { enabled: false, provider: "groq", apiKey: "" },
  // provider: "claude" | "gemini" | "nvidia". Her saglayicinin anahtari ve modeli ayri tutulur; saglayici degisince digerleri silinmez.
  ai: { provider: "claude", apiKey: "", model: "claude-opus-5-6", effort: "low", geminiKey: "", geminiModel: "gemini-flash-latest", nvidiaKey: "", nvidiaModel: "nvidia/nemotron-3.5-lightning-30b-a3b" },
};

const isPlainObject = (v) => v && typeof v === "object" && !Array.isArray(v);

// Varsayilanlarin ustune kayitli degerleri bindirir (ic ice nesneler bir seviye birlestirilir).
function mergeSettings(saved = {}) {
  const out = {};
  for (const [key, def] of Object.entries(DEFAULT_SETTINGS)) {
    const value = saved[key];
    if (isPlainObject(def)) out[key] = { ...def, ...(isPlainObject(value) ? value : {}) };
    else out[key] = value === undefined ? def : value;
  }
  return out;
}

let settings = mergeSettings(readJson("settings.json", {}));

// Saat dilimi ayari tum tarih/saat hesaplarina (mesai, ozet, hatirlatma) uygulanir.
const SYSTEM_TZ = process.env.TZ;
function applyTimezone() {
  if (settings.timezone) process.env.TZ = settings.timezone;
  else if (SYSTEM_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = SYSTEM_TZ;
}
applyTimezone();

export const getSettings = () => settings;

export function saveSettings(patch) {
  const next = { ...settings };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    next[key] = isPlainObject(DEFAULT_SETTINGS[key]) ? { ...settings[key], ...(isPlainObject(value) ? value : {}) } : value;
  }
  settings = mergeSettings(next);
  applyTimezone();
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

export function updateOrder(no, patch) {
  const order = orders.find((o) => o.no === no);
  if (!order) return null;
  Object.assign(order, patch);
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
// { [chatId]: [{ role: "user" | "assistant", text, ts, image?, mime?, by? }] }
let conversations = readJson("conversations.json", {});

export function getHistory(chatId) {
  return Object.hasOwn(conversations, chatId) && !isExemptChat(chatId) ? conversations[chatId] : [];
}

/** extra: { image: "dosya.jpg", mime } (musteri fotografi) veya { by: "yetkili" } */
export function appendHistory(chatId, role, text, extra = {}) {
  if (isExemptChat(chatId)) return; // muaf numaranin yazismasi kayda girmez
  const list = (conversations[chatId] ||= []);
  list.push({ role, text, ts: Date.now(), ...extra });
  const limit = Math.max(4, Number(settings.historyLimit) || 20);
  if (list.length > limit) {
    for (const old of list.splice(0, list.length - limit)) {
      if (old.image) fs.rm(path.join(MEDIA_DIR, path.basename(old.image)), { force: true }, () => {});
    }
  }
  saveSoon("conversations.json", () => conversations);
}

export function clearHistory(chatId) {
  delete conversations[chatId];
  saveSoon("conversations.json", () => conversations);
}

// ---------- Sohbet bilgileri (panelin Sohbetler sekmesi) ----------
// { [chatId]: { phone, name, botOff, lastTs, lastText, lastRole } }
let chats = readJson("chats.json", {});

// ---------- Bottan muaf numaralar ----------
// Listedeki numaralarin mesajlari bota hic girmez; eski kayitlari da panelden, yapay zekadan ve
// otomatik mesajlardan gizlenir (silinmez: numara listeden cikarilirsa geri gelir).
const tail10 = (value) => String(value ?? "").replace(/\D/g, "").slice(-10);

/** "905331234567 Annem" satirlarini (virgul/noktali virgul de ayirir) [{ number, name }] listesine cevirir. */
export function parseExemptList(text) {
  const seen = new Set();
  const out = [];
  const add = (number, name = "") => {
    if (number.length < 7 || seen.has(tail10(number))) return;
    seen.add(tail10(number));
    out.push({ number, name });
  };
  for (const entry of String(text || "").split(/[\n,;]+/)) {
    const tokens = entry.split(/\s+/).filter(Boolean);
    const numeric = tokens.filter((t) => /^[+\d().-]+$/.test(t) && /\d/.test(t)).map((t) => t.replace(/\D/g, ""));
    const name = tokens.filter((t) => !/^[+\d().-]+$/.test(t)).join(" ").slice(0, 40);
    const whole = numeric.filter((n) => n.length >= 10); // tek parca yazilmis numaralar
    const pieces = numeric.filter((n) => n.length < 10).join(""); // "0533 123 45 67" gibi bosluklu yazim
    const single = whole.length + (pieces.length >= 7 ? 1 : 0) === 1;
    for (const n of whole) add(n, single ? name : "");
    add(pieces, single ? name : "");
  }
  return out;
}

export const formatExemptList = (list) => list.map((p) => (p.name ? `${p.number} ${p.name}` : p.number)).join("\n");

let exemptCache = { list: null, owner: null, tails: new Set() };
function exemptTails() {
  // Her mesajda defalarca cagrilir: binlerce kisilik listede metin birlestirmek yerine iki alani ayri karsilastirir
  const list = settings.ignoreNumbers || "";
  const owner = settings.ownerNumber || "";
  if (exemptCache.list !== list || exemptCache.owner !== owner) {
    const tails = new Set(parseExemptList(list).map((p) => tail10(p.number)));
    tails.delete(tail10(owner)); // bildirimlerin gittigi numara muaf tutulamaz
    exemptCache = { list, owner, tails };
  }
  return exemptCache.tails;
}

export const hasExempt = () => exemptTails().size > 0;

export function isExemptNumber(phone) {
  const tail = tail10(phone);
  return tail.length >= 7 && exemptTails().has(tail);
}

/** Sohbet kimligi (numara@s.whatsapp.net), verilen telefon ya da sohbetin kayitli telefonu muaf mi? */
export function isExemptChat(chatId, phone = "") {
  if (!exemptTails().size) return false;
  const id = String(chatId || "");
  const own = id.endsWith("@s.whatsapp.net") ? id.split("@")[0].split(":")[0] : "";
  return isExemptNumber(own) || isExemptNumber(phone) || (Object.hasOwn(chats, id) && isExemptNumber(chats[id].phone));
}

export const getChats = () =>
  exemptTails().size ? Object.fromEntries(Object.entries(chats).filter(([id]) => !isExemptChat(id))) : chats;
export const getChat = (chatId) => (Object.hasOwn(chats, chatId) && !isExemptChat(chatId) ? chats[chatId] : null);

export function touchChat(chatId, patch) {
  if (isExemptChat(chatId, patch?.phone)) return { phone: "", name: "", botOff: false, ...patch }; // muaf: kayit tutulmaz
  chats[chatId] = { phone: "", name: "", botOff: false, ...chats[chatId], ...patch };
  saveSoon("chats.json", () => chats);
  return chats[chatId];
}

// ---------- Kalici kucuk durum: gunluk sayaclar, son ozet tarihi, mesai disi bildirimleri ----------
let state = { stats: {}, lastSummaryDate: "", lastBriefDate: "", awaySent: {}, ...readJson("state.json", {}) };

export const getState = () => state;

export function setState(patch) {
  state = { ...state, ...patch };
  saveSoon("state.json", () => state);
}

export const dayKey = (date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** Musterilerin sordugu urunleri gunluk olarak sayar (gunluk sunumdaki "en cok sorulanlar" icin). */
export function bumpQuery(query) {
  const q = String(query || "").toLocaleLowerCase("tr").replace(/\s+/g, " ").trim().slice(0, 60);
  if (q.length < 2) return;
  const day = dayKey();
  const stats = { ...state.stats };
  const today = { replies: 0, handoffs: 0, customers: [], ...stats[day] };
  const queries = { ...today.queries };
  if (!(q in queries) && Object.keys(queries).length >= 200) return;
  queries[q] = (queries[q] || 0) + 1;
  stats[day] = { ...today, queries };
  setState({ stats });
}

/** Gunluk sayac: replies, handoffs, customers (benzersiz) */
export function bumpStat(key, uniqueId) {
  const day = dayKey();
  const stats = { ...state.stats };
  const today = { replies: 0, handoffs: 0, customers: [], ...stats[day] };
  if (uniqueId !== undefined) {
    if (!today.customers.includes(uniqueId)) today.customers = [...today.customers, uniqueId].slice(-2000);
  } else {
    today[key] = (today[key] || 0) + 1;
  }
  stats[day] = today;
  for (const old of Object.keys(stats).sort().slice(0, -14)) delete stats[old]; // son 14 gun
  setState({ stats });
}

// ---------- Ogrenilenler: isletme sahibinin verdigi cevaplar (onaylananlar bota ogretilir) ----------
// [{ id, q, a, approved, source, ts }]
let learned = readJson("learned.json", []);

export const getLearned = () => learned;

export function addLearned({ q, a, approved = false, source = "" }) {
  const item = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, q, a, approved, source, ts: Date.now() };
  learned.unshift(item);
  // Onay bekleyenler birikmesin: en fazla 100 bekleyen + 200 onayli tutulur
  const pending = learned.filter((l) => !l.approved).slice(0, 100);
  const approvedItems = learned.filter((l) => l.approved).slice(0, 200);
  learned = learned.filter((l) => pending.includes(l) || approvedItems.includes(l));
  writeJson("learned.json", learned);
  return item;
}

export function updateLearned(id, patch) {
  const item = learned.find((l) => l.id === id);
  if (!item) return null;
  Object.assign(item, patch);
  writeJson("learned.json", learned);
  return item;
}

export function deleteLearned(id) {
  const before = learned.length;
  learned = learned.filter((l) => l.id !== id);
  if (learned.length !== before) writeJson("learned.json", learned);
  return learned.length !== before;
}

// ---------- Ajanda: hatirlatmalar ve "gelince haber ver" bekleme listesi ----------
// { id, kind: "hatirlatma"|"bekleme", when (ms), text, target: "sahip"|"musteri", message, product,
//   chatId, name, phone, by: "musteri"|"sahip", done, doneAt, createdAt }
let agenda = readJson("agenda.json", []);

export const getAgenda = () => agenda;

export function addAgenda(item) {
  const saved = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, done: false, createdAt: Date.now(), ...item };
  agenda.push(saved);
  // Tamamlananlarin yalnizca son 200'u saklanir
  const finished = agenda.filter((a) => a.done);
  if (finished.length > 200) {
    const drop = new Set(finished.slice(0, finished.length - 200).map((a) => a.id));
    agenda = agenda.filter((a) => !drop.has(a.id));
  }
  writeJson("agenda.json", agenda);
  return saved;
}

export function updateAgenda(id, patch) {
  const item = agenda.find((a) => a.id === id);
  if (!item) return null;
  Object.assign(item, patch);
  writeJson("agenda.json", agenda);
  return item;
}

export function deleteAgenda(id) {
  const before = agenda.length;
  agenda = agenda.filter((a) => a.id !== id);
  if (agenda.length !== before) writeJson("agenda.json", agenda);
  return agenda.length !== before;
}
