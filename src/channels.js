// WhatsApp disindaki kapilar: web sitesi sohbet kutusu, Instagram mesajlari, sabit hat (santral) bildirimi ve takvim adresi.
// Hepsi varsayilan olarak kapalidir. Bu uclar giris sifresi istemez; her birinin kendi anahtari ve siniri vardir.
import crypto from "node:crypto";
import express from "express";
import { getSettings, getHistory, appendHistory, touchChat, getChat, getState, setState, dayKey } from "./store.js";
import { generateReply } from "./ai.js";
import { sendToOwner, formatOrder, log, office, handleLineCall } from "./whatsapp.js";
import { registerChannel, CHANNEL_NAMES } from "./external.js";
import { buildIcs } from "./office.js";
import { normalizeNumber } from "./contacts.js";
import { emitHook, orderPayload } from "./hooks.js";

const MIN = 60 * 1000;
const HUMAN_PAUSE_MS = 30 * MIN; // yetkili panelden yazdiysa bot bu sure susar
const BUSY_TEXT = "Şu anda cevap veremiyorum; lütfen biraz sonra tekrar yazın.";
const IG_API = process.env.IG_API_URL || ""; // yalnizca denemeler icin

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};

// ---------- Hiz sinirlari ----------
const hits = new Map(); // anahtar -> zaman damgalari
function allow(key, max, windowMs, now = Date.now()) {
  if (hits.size > 5000) hits.clear();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) {
    hits.set(key, list);
    return false;
  }
  list.push(now);
  hits.set(key, list);
  return true;
}
function dailyBudget(name, max) {
  const today = dayKey();
  const used = getState()[name]?.date === today ? getState()[name].count : 0;
  if (used >= max) return false;
  setState({ [name]: { date: today, count: used + 1 } });
  return true;
}

// ---------- Ortak cevap hatti ----------
const running = new Set();

/** Dis kanaldan gelen mesaji kaydeder ve botun cevabini dondurur (bot susuyorsa bos). */
async function answer(chatId, channel, name, text) {
  const s = getSettings();
  appendHistory(chatId, "user", text.slice(0, 2000));
  touchChat(chatId, { phone: "", name, channel, lastTs: Date.now(), lastText: text.slice(0, 200), lastRole: "user" });
  const lastHuman = getHistory(chatId).filter((m) => m.by === "yetkili").at(-1);
  if (!s.botEnabled || getChat(chatId)?.botOff || (lastHuman && Date.now() - lastHuman.ts < HUMAN_PAUSE_MS)) return "";
  const who = `${CHANNEL_NAMES[channel]} · ${name}`;
  const result = await generateReply({
    chatId,
    customerPhone: "",
    customerName: name,
    office,
    onOrder: async (order) => {
      log(`Yeni ${order.type} #${order.no} (${CHANNEL_NAMES[channel]})`);
      await sendToOwner(`${formatOrder(order)}\n_Kaynak: ${CHANNEL_NAMES[channel]}_`);
      emitHook("order.created", orderPayload(order)).catch(() => {});
    },
    onHandoff: async ({ reason, summary }) => {
      await sendToOwner(`🙋 *${who} yetkiliyle görüşmek istiyor*\n${[reason, summary].filter(Boolean).join("\n").slice(0, 800)}\nPanelde Sohbetler bölümünden cevap yazabilirsin.`);
    },
    onPayment: async ({ order, info }) => {
      await sendToOwner(`💸 *Ödeme bildirimi* (${who})${order ? ` — #${order.no}` : ""}${info ? `\n${info}` : ""}`);
    },
    onTradeIn: async (item) => sendToOwner(`🔁 *Takas talebi #${item.no}* (${who})\n${item.device}`),
    onAppointment: async (item) => sendToOwner(`📅 *Yeni randevu* (${who})\n${item.label}\nKonu: ${item.text}`),
    onWaitlist: async (item) => sendToOwner(`🔔 *Ürün bekleyen müşteri* (${who})\nÜrün: ${item.product}`),
  });
  if (!result.text) {
    log(`${CHANNEL_NAMES[channel]} mesajına cevap üretilemedi: ${result.error || "boş cevap"}`, "error");
    return BUSY_TEXT;
  }
  appendHistory(chatId, "assistant", result.text);
  touchChat(chatId, { lastTs: Date.now(), lastText: result.text.slice(0, 200), lastRole: "assistant" });
  return result.text;
}

// ---------- Web sitesi sohbet kutusu ----------
const originOf = (value) => {
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return url.origin;
  } catch {
    return "";
  }
};
/** Sohbet kutusunun calisabilecegi siteler: isletmenin kendi sitesi ve ayarda yazilan ek adresler. */
export function webOrigins(s = getSettings()) {
  const list = [s.site.url, ...String(s.webChat.origins || "").split(/[\s,;]+/)].map((v) => String(v || "").trim()).filter(Boolean).map(originOf).filter(Boolean);
  const out = new Set();
  for (const origin of list) {
    out.add(origin);
    const url = new URL(origin);
    const twin = url.hostname.startsWith("www.") ? url.hostname.slice(4) : `www.${url.hostname}`;
    if (!/^(\d+\.){3}\d+$|^localhost$/.test(url.hostname)) out.add(`${url.protocol}//${twin}${url.port ? `:${url.port}` : ""}`);
  }
  return out;
}

function cors(req, res) {
  const origin = req.headers.origin || "";
  if (!origin || !webOrigins().has(origin)) return false;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
  return true;
}

const SID = /^[a-f0-9]{32}$/;
const visitorName = (sid) => `Ziyaretçi ${sid.slice(0, 4).toUpperCase()}`;
const publicMessages = (chatId, after) =>
  getHistory(chatId)
    .filter((m) => m.ts > after && typeof m.text === "string")
    .slice(-30)
    .map((m) => ({ role: m.role === "user" ? "user" : "assistant", text: m.text.slice(0, 4000), ts: m.ts }));

function widgetScript(base, s) {
  const config = {
    base,
    key: s.webChat.key,
    title: String(s.webChat.title || s.businessName || "Bize yazın").slice(0, 40),
    greeting: String(s.webChat.greeting || "Merhaba 👋 Ürün, fiyat ya da siparişinizle ilgili sorunuzu yazabilirsiniz.").slice(0, 300),
  };
  // Sayfanin stilinden etkilenmemek icin golge kok (shadow DOM) icinde calisir
  return `(function(){
if(window.__storeChat)return;window.__storeChat=1;
var C=${JSON.stringify(config).replace(/</g, "\\u003c")};
var sid;try{sid=localStorage.getItem("storeChatSid")}catch(e){}
if(!/^[a-f0-9]{32}$/.test(sid||"")){var b=new Uint8Array(16);crypto.getRandomValues(b);sid=Array.prototype.map.call(b,function(x){return("0"+x.toString(16)).slice(-2)}).join("");try{localStorage.setItem("storeChatSid",sid)}catch(e){}}
var host=document.createElement("div");host.style.cssText="position:fixed;right:16px;bottom:16px;z-index:2147483000";document.body.appendChild(host);
var root=host.attachShadow({mode:"open"});
root.innerHTML='<style>*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}'
+'.fab{width:56px;height:56px;border-radius:50%;border:0;background:#0a84ff;color:#fff;font-size:26px;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.25)}'
+'.box{display:none;position:absolute;right:0;bottom:68px;width:340px;max-width:calc(100vw - 32px);height:460px;max-height:calc(100vh - 110px);background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.28);overflow:hidden;flex-direction:column}'
+'.box.on{display:flex}.head{padding:12px 14px;background:#0a84ff;color:#fff}.head b{display:block;font-size:15px}.head span{font-size:12px;opacity:.9}'
+'.log{flex:1;overflow-y:auto;padding:12px;background:#f2f2f7;display:flex;flex-direction:column;gap:8px}'
+'.m{max-width:84%;padding:8px 11px;border-radius:14px;font-size:14px;line-height:1.35;white-space:pre-wrap;word-wrap:break-word;color:#111}'
+'.m.a{background:#fff;align-self:flex-start}.m.u{background:#0a84ff;color:#fff;align-self:flex-end}.m.w{opacity:.6;font-style:italic}'
+'form{display:flex;gap:8px;padding:10px;border-top:1px solid #e5e5ea;background:#fff}'
+'input{flex:1;min-width:0;border:1px solid #d1d1d6;border-radius:18px;padding:9px 12px;font-size:16px;outline:none;color:#111;background:#fff}input:focus{border-color:#0a84ff}'
+'button.s{border:0;border-radius:18px;background:#0a84ff;color:#fff;padding:0 14px;font-size:14px;cursor:pointer}button:disabled{opacity:.5}'
+'</style><div class="box" role="dialog" aria-label="Sohbet"><div class="head"><b></b><span>Otomatik asistan · cevaplar yapay zekâ ile yazılır</span></div><div class="log" aria-live="polite"></div><form><input type="text" maxlength="1000" placeholder="Mesajınız" aria-label="Mesajınız"><button class="s" type="submit">Gönder</button></form></div><button class="fab" type="button" aria-label="Sohbeti aç">💬</button>';
var box=root.querySelector(".box"),logEl=root.querySelector(".log"),form=root.querySelector("form"),input=root.querySelector("input"),send=root.querySelector(".s"),fab=root.querySelector(".fab");
root.querySelector(".head b").textContent=C.title;
var last=0,seen={},timer=null,busy=false;
function add(role,text,ts,cls){if(ts&&seen[ts+role])return;if(ts){seen[ts+role]=1;if(ts>last)last=ts}var d=document.createElement("div");d.className="m "+(role==="user"?"u":"a")+(cls?" "+cls:"");d.textContent=text;logEl.appendChild(d);logEl.scrollTop=logEl.scrollHeight;return d}
function load(){fetch(C.base+"/site/chat?key="+encodeURIComponent(C.key)+"&sid="+sid+"&after="+last).then(function(r){return r.ok?r.json():null}).then(function(j){if(!j)return;j.messages.forEach(function(m){add(m.role,m.text,m.ts)})}).catch(function(){})}
fab.addEventListener("click",function(){var on=box.classList.toggle("on");if(on){if(!logEl.children.length)add("assistant",C.greeting);load();input.focus();timer=setInterval(function(){if(!busy)load()},6000)}else clearInterval(timer)});
form.addEventListener("submit",function(e){e.preventDefault();var text=input.value.trim();if(!text||busy)return;input.value="";busy=true;send.disabled=true;add("user",text);var wait=add("assistant","Yazıyor…",0,"w");
fetch(C.base+"/site/chat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({key:C.key,sid:sid,text:text})}).then(function(r){return r.json()}).then(function(j){wait.remove();if(j.error)add("assistant",j.error);else{if(j.userTs){seen[j.userTs+"user"]=1;if(j.userTs>last)last=j.userTs}if(j.reply)add("assistant",j.reply,j.ts);else add("assistant","Mesajınız iletildi; en kısa sürede dönüş yapılacak.")}}).catch(function(){wait.remove();add("assistant","Bağlantı kurulamadı; lütfen tekrar deneyin.")}).then(function(){busy=false;send.disabled=false})});
})();`;
}

function installWebChat(app) {
  const json = express.json({ limit: "8kb" });
  const enabled = () => {
    const s = getSettings();
    return s.webChat.enabled && s.webChat.key ? s : null;
  };

  app.get("/site/widget.js", (req, res) => {
    const s = enabled();
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    if (!s || !safeEqual(req.query.key, s.webChat.key)) return res.status(404).send("/* sohbet kutusu kapalı */");
    const proto = req.headers["x-forwarded-proto"] === "https" || req.secure ? "https" : "http";
    res.send(widgetScript(`${proto}://${req.headers.host}`, s));
  });

  app.options("/site/chat", (req, res) => (cors(req, res) ? res.status(204).end() : res.status(403).end()));

  app.get("/site/chat", (req, res) => {
    const s = enabled();
    if (!s || !cors(req, res)) return res.status(403).json({ error: "Bu siteden kullanılamıyor" });
    const sid = String(req.query.sid || "");
    if (!safeEqual(req.query.key, s.webChat.key) || !SID.test(sid)) return res.status(400).json({ error: "Geçersiz istek" });
    if (!allow(`poll:${req.ip}`, 40, MIN)) return res.status(429).json({ error: "Çok sık istek" });
    res.json({ messages: publicMessages(`${sid}@web`, Number(req.query.after) || 0) });
  });

  app.post("/site/chat", json, async (req, res) => {
    const s = enabled();
    if (!s || !cors(req, res)) return res.status(403).json({ error: "Bu siteden kullanılamıyor" });
    const sid = String(req.body?.sid || "");
    const text = String(req.body?.text || "").replace(/\s+/g, " ").trim().slice(0, 1000);
    if (!safeEqual(req.body?.key, s.webChat.key) || !SID.test(sid) || !text) return res.status(400).json({ error: "Geçersiz istek" });
    const chatId = `${sid}@web`;
    if (running.has(chatId)) return res.status(429).json({ error: "Önceki mesajınız cevaplanıyor; lütfen bekleyin." });
    if (!allow(`web:${req.ip}`, 8, MIN) || !allow(`webh:${req.ip}`, 60, 60 * MIN)) return res.status(429).json({ error: "Çok hızlı yazıyorsunuz; biraz bekleyip tekrar deneyin." });
    if (!getChat(chatId) && !allow(`webnew:${req.ip}`, 10, 24 * 60 * MIN)) return res.status(429).json({ error: "Bugünlük sohbet sınırına ulaşıldı." });
    const max = Math.min(5000, Math.max(10, Number(s.webChat.dailyMax) || 300));
    if (!dailyBudget("webChatDay", max)) return res.status(429).json({ error: "Şu an yoğunuz; lütfen daha sonra tekrar yazın ya da WhatsApp'tan ulaşın." });
    running.add(chatId);
    try {
      const reply = await answer(chatId, "web", visitorName(sid), text);
      const history = getHistory(chatId);
      const userTs = history.filter((m) => m.role === "user").at(-1)?.ts || 0;
      const ts = reply && reply !== BUSY_TEXT ? history.at(-1)?.ts || 0 : 0;
      res.json({ reply, ts, userTs });
    } catch (err) {
      log(`Web sitesi sohbeti hatası: ${err.message}`, "error");
      res.status(500).json({ error: BUSY_TEXT });
    } finally {
      running.delete(chatId);
    }
  });

  // Panelden yazilan cevap gecmise eklenir; ziyaretci sohbet kutusu acikken alti saniyede bir yenilenir
  registerChannel("web", async () => {});
}

// ---------- Instagram mesajlari (Meta onayi gerekir) ----------
const igSeen = new Set();
export function igEndpoint(token) {
  if (IG_API) return IG_API;
  return /^IG/i.test(String(token || "")) ? "https://graph.instagram.com/v21.0/me/messages" : "https://graph.facebook.com/v21.0/me/messages";
}

async function igSend(chatId, text) {
  const s = getSettings().instagram;
  if (!s.enabled || !s.pageToken) throw new Error("Instagram bağlantısı kapalı");
  const id = String(chatId).split("@")[0];
  if (!/^\d{5,30}$/.test(id)) throw new Error("Geçersiz Instagram kullanıcısı");
  const parts = String(text).match(/[\s\S]{1,950}/g) || [];
  for (const part of parts.slice(0, 5)) {
    const res = await fetch(igEndpoint(s.pageToken), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.pageToken}` },
      body: JSON.stringify({ recipient: { id }, message: { text: part } }),
      signal: AbortSignal.timeout(12000),
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`Instagram mesajı gönderilemedi (HTTP ${res.status})`);
  }
}

function installInstagram(app) {
  app.get("/hook/instagram", (req, res) => {
    const s = getSettings().instagram;
    if (!s.enabled || req.query["hub.mode"] !== "subscribe" || !safeEqual(req.query["hub.verify_token"], s.verifyToken)) return res.status(403).send("Forbidden");
    res.type("text/plain").send(String(req.query["hub.challenge"] || "").slice(0, 200));
  });

  app.post("/hook/instagram", express.raw({ type: "*/*", limit: "300kb" }), (req, res) => {
    const s = getSettings().instagram;
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    // Imza zorunlu: Meta her bildirimi uygulama gizli anahtariyla imzalar
    const expected = s.appSecret ? `sha256=${crypto.createHmac("sha256", s.appSecret).update(raw).digest("hex")}` : "";
    if (!s.enabled || !s.pageToken || !safeEqual(req.headers["x-hub-signature-256"], expected)) return res.status(403).send("Forbidden");
    let body;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return res.status(400).send("Bad Request");
    }
    res.status(200).send("EVENT_RECEIVED"); // Meta hizli cevap bekler; mesajlar arkada islenir
    const events = (Array.isArray(body?.entry) ? body.entry : []).flatMap((e) => (Array.isArray(e?.messaging) ? e.messaging : [])).slice(0, 20);
    for (const ev of events) {
      const sender = String(ev?.sender?.id || "");
      const mid = String(ev?.message?.mid || "");
      if (!/^\d{5,30}$/.test(sender) || !ev.message || ev.message.is_echo || (mid && igSeen.has(mid))) continue;
      if (mid) {
        igSeen.add(mid);
        if (igSeen.size > 3000) igSeen.delete(igSeen.values().next().value);
      }
      const text = typeof ev.message.text === "string" && ev.message.text.trim() ? ev.message.text.trim().slice(0, 1000) : "[Müşteri bir görsel ya da dosya gönderdi; içerik görüntülenemiyor]";
      const chatId = `${sender}@instagram`;
      if (running.has(chatId) || !allow(`ig:${sender}`, 10, MIN) || !dailyBudget("igChatDay", 2000)) continue;
      running.add(chatId);
      answer(chatId, "instagram", `Instagram ${sender.slice(-4)}`, text)
        .then((reply) => (reply ? igSend(chatId, reply) : null))
        .catch((err) => log(`Instagram mesajı işlenemedi: ${err.message}`, "error"))
        .finally(() => running.delete(chatId));
    }
  });

  registerChannel("instagram", igSend);
}

// ---------- Sabit hat / santral bildirimi ----------
const pick = (source, names) => {
  for (const name of names) {
    const value = source?.[name];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return "";
};

function installPbx(app) {
  const parsers = [express.json({ limit: "20kb" }), express.urlencoded({ extended: false, limit: "20kb" })];
  const handler = async (req, res) => {
    const s = getSettings().pbx;
    if (!s.enabled || !safeEqual(req.params.token, s.token)) return res.status(404).json({ error: "Bulunamadı" });
    if (!allow("pbx", 60, MIN)) return res.status(429).json({ error: "Çok sık istek" });
    const data = { ...req.query, ...(req.body && typeof req.body === "object" ? req.body : {}) };
    const state = pick(data, ["event", "status", "durum", "state", "call_status", "disposition"]).toLocaleLowerCase("tr");
    if (/answer(ed)?$|cevapland|görüşüld|gorusuld|completed|^ok$/.test(state) && !/no.?answer|unanswer/.test(state)) return res.json({ ok: true, skipped: "cevaplanan arama" });
    const phone = normalizeNumber(pick(data, ["from", "caller", "arayan", "number", "phone", "src", "caller_id", "callerid", "cli", "ani"]));
    if (!phone) return res.status(400).json({ error: "Arayan numara bulunamadı (from / caller / arayan alanı gerekli)" });
    const text = s.reply === false ? "" : pick(data, ["text", "transcript", "transcription", "mesaj", "message", "voicemail_text"]);
    try {
      const result = await handleLineCall({ phone, text });
      log(`Santral bildirimi: +${phone.slice(0, 5)}… ${result.queued ? "(sesli mesaj)" : result.replied ? "(mesajla dönüldü)" : "(mesaj yazılmadı)"}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  };
  app.post("/hook/santral/:token", ...parsers, handler);
  app.get("/hook/santral/:token", handler);
}

// ---------- Takvim adresi ----------
function installCalendar(app) {
  app.get("/takvim/:file", (req, res) => {
    const s = getSettings().calendar;
    const token = String(req.params.file || "").replace(/\.ics$/i, "");
    if (!s.enabled || !safeEqual(token, s.token)) return res.status(404).send("Bulunamadı");
    if (!allow(`ics:${req.ip}`, 30, MIN)) return res.status(429).send("Çok sık istek");
    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(buildIcs());
  });
}

/** Giris kontrolunden once kurulur. */
export function installChannels(app) {
  installWebChat(app);
  installInstagram(app);
  installPbx(app);
  installCalendar(app);
}
