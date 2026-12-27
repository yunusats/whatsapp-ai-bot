// Sunucu modu: panel disaridan erisilebilir oldugunda sifreli giris zorunludur.
// PANEL_HOST=0.0.0.0 ve PANEL_PASSWORD=<sifre> ortam degiskenleriyle acilir.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, getSettings, saveSettings } from "./store.js";

export const PANEL_HOST = process.env.PANEL_HOST || "127.0.0.1";
const PASSWORD = process.env.PANEL_PASSWORD || "";
export const isLocalOnly = ["127.0.0.1", "localhost", "::1"].includes(PANEL_HOST);
export const authEnabled = Boolean(PASSWORD);

if (!isLocalOnly && PASSWORD.length < 10) {
  console.error("PANEL_HOST dışarıya açıkken PANEL_PASSWORD en az 10 karakter olmalıdır. Program durduruluyor.");
  process.exit(1);
}

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const PUBLIC_PATHS = new Set(["/login.html", "/api/login", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png"]);

const MAX_RECENT_FAILS = 100; // butun adreslerden, LOCK_MS icinde: dagitik sifre denemesine karsi
const SESSION_FILE = path.join(DATA_DIR, "sessions.json");

// Oturumlar yeniden baslatmada (guncellemede) silinmesin diye diske yazilir; cerezin kendisi degil ozeti saklanir.
const sessions = new Map(); // sha256(token) -> { e: bitis zamani, r: "sahip" | "personel", n: ad, i: calisan kimligi }
const fails = new Map(); // ip -> { count, until }
const recentFails = []; // son hatali denemelerin zamanlari

const sha = (value) => crypto.createHash("sha256").update(String(value)).digest();
const sessionKey = (token) => sha(token).toString("hex");
try {
  for (const [key, expires] of Object.entries(JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")))) {
    const entry = typeof expires === "number" ? { e: expires, r: "sahip" } : expires; // eski kayitlar: yalnizca bitis zamani
    if (/^[a-f0-9]{64}$/.test(key) && Number(entry?.e) > Date.now()) sessions.set(key, { e: Number(entry.e), r: entry.r === "personel" ? "personel" : "sahip", n: String(entry.n || ""), i: String(entry.i || "") });
  }
} catch {
  /* dosya yok ya da bozuk: oturum yok */
}
function saveSessions() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(Object.fromEntries(sessions)), { encoding: "utf8", mode: 0o600 });
  } catch {
    /* yazilamazsa oturumlar yalnizca bellekte kalir */
  }
}
/** IPv6'da ayni /64 agi tek adres sayilir (her istekte adres degistirerek sinir asilamasin). */
const clientKey = (ip) => (String(ip).includes(":") && !String(ip).startsWith("::ffff:") ? String(ip).split(":").slice(0, 4).join(":") : String(ip));
const passwordMatches = (input) => crypto.timingSafeEqual(sha(input), sha(PASSWORD));

function sessionToken(req) {
  const match = /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || "");
  return match ? match[1] : null;
}

function hasSession(req) {
  const token = sessionToken(req);
  const key = token && sessionKey(token);
  const entry = key && sessions.get(key);
  if (!entry) return false;
  if (entry.e < Date.now()) {
    sessions.delete(key);
    saveSessions();
    return false;
  }
  req.user = { role: entry.r, name: entry.n, id: entry.i };
  return true;
}

// ---------- Calisan hesaplari: ayri sifreyle girer, yalnizca siparis, sohbet ve servis kayitlarini gorur ----------
const scrypt = (password, salt) => crypto.scryptSync(String(password), salt, 32);
const MAX_STAFF = 10;
// Calisanin erisebildigi uc noktalar (silme ve ayarlar haric)
const STAFF_API = [/^\/api\/status$/, /^\/api\/presets$/, /^\/api\/chats(\/|$)/, /^\/api\/orders(\/|$)/, /^\/api\/repairs(\/|$)/, /^\/api\/warranties(\/|$)/, /^\/api\/media\//];

/** Sifresiz yerel kurulumda herkes sahiptir; sunucuda oturumun rolune bakilir. */
export const isOwner = (req) => !authEnabled || req.user?.role === "sahip";
export const listStaff = () => getSettings().staff.map(({ id, name }) => ({ id, name }));

function findStaff(password) {
  let found = null;
  for (const member of getSettings().staff) {
    const hash = Buffer.from(member.hash, "hex");
    const given = scrypt(password, Buffer.from(member.salt, "hex"));
    if (hash.length === given.length && crypto.timingSafeEqual(hash, given)) found = member; // hepsi denenir: sure sizdirmasin
  }
  return found;
}

export function addStaff(name, password) {
  const label = String(name || "").replace(/[\r\n"<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  const pass = String(password || "");
  const staff = getSettings().staff;
  if (!label) throw new Error("Çalışanın adını yaz");
  if (pass.length < 8 || pass.length > 100) throw new Error("Şifre en az 8 karakter olmalı");
  if (staff.length >= MAX_STAFF) throw new Error(`En fazla ${MAX_STAFF} çalışan hesabı açılabilir`);
  if (staff.some((m) => m.name.toLocaleLowerCase("tr") === label.toLocaleLowerCase("tr"))) throw new Error("Bu adla bir çalışan zaten var");
  if (passwordMatches(pass) || findStaff(pass)) throw new Error("Bu şifre kullanılamaz; başka bir şifre seç");
  const salt = crypto.randomBytes(16);
  const member = { id: crypto.randomBytes(6).toString("hex"), name: label, salt: salt.toString("hex"), hash: scrypt(pass, salt).toString("hex") };
  saveSettings({ staff: [...staff, member] });
  return { id: member.id, name: member.name };
}

/** Calisani siler ve acik oturumlarini kapatir. */
export function removeStaff(id) {
  const staff = getSettings().staff;
  if (!staff.some((m) => m.id === id)) return false;
  saveSettings({ staff: staff.filter((m) => m.id !== id) });
  for (const [key, entry] of sessions) if (entry.i === id) sessions.delete(key);
  saveSessions();
  return true;
}

export function installAuth(app, { log = () => {} } = {}) {
  if (!authEnabled) return;
  app.set("trust proxy", "loopback, uniquelocal"); // Caddy/nginx arkasinda gercek IP ve https bilgisi

  app.post("/api/login", (req, res) => {
    const ip = clientKey(req.ip || "?");
    const now = Date.now();
    while (recentFails.length && now - recentFails[0] > LOCK_MS) recentFails.shift();
    const entry = fails.get(ip);
    if ((entry && entry.until > now) || recentFails.length >= MAX_RECENT_FAILS) {
      return res.status(429).json({ error: "Çok fazla hatalı deneme. 15 dakika sonra tekrar dene." });
    }
    const given = String(req.body?.password ?? "").slice(0, 200);
    const member = passwordMatches(given) ? null : findStaff(given);
    if (!passwordMatches(given) && !member) {
      recentFails.push(now);
      if (fails.size > 5000) fails.clear();
      const count = (entry?.count || 0) + 1;
      fails.set(ip, { count, until: count >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
      if (count >= MAX_FAILS) fails.get(ip).count = 0;
      return res.status(401).json({ error: "Şifre hatalı" });
    }
    fails.delete(ip);
    const token = crypto.randomBytes(32).toString("hex");
    for (const [key, entry] of sessions) if (entry.e < now) sessions.delete(key);
    sessions.set(sessionKey(token), member ? { e: now + SESSION_MS, r: "personel", n: member.name, i: member.id } : { e: now + SESSION_MS, r: "sahip", n: "", i: "" });
    if (member) log(`Çalışan giriş yaptı: ${member.name}`);
    saveSessions();
    res.setHeader(
      "Set-Cookie",
      `sid=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${req.secure ? "; Secure" : ""}`,
    );
    res.json({ ok: true, role: member ? "personel" : "sahip" });
  });

  app.post("/api/panel-logout", (req, res) => {
    const token = sessionToken(req);
    if (token && sessions.delete(sessionKey(token))) saveSessions();
    res.setHeader("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    // Web sitesi sohbeti, Instagram/santral bildirimi ve takvim adresi kendi anahtarlariyla korunur (channels.js)
    if (PUBLIC_PATHS.has(req.path) || /^\/(site|hook|takvim)\//.test(req.path)) return next();
    if (hasSession(req)) {
      if (req.user.role !== "personel" || !req.path.startsWith("/api/")) return next();
      const allowed = STAFF_API.some((rule) => rule.test(req.path)) && req.method !== "DELETE";
      if (!allowed) return res.status(403).json({ error: "Bu işlem için yetkin yok" });
      if (req.method !== "GET") log(`Çalışan ${req.user.name}: ${req.path.replace(/^\/api\//, "").slice(0, 60)}`);
      return next();
    }
    if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Giriş gerekli" });
    res.redirect("/login.html");
  });
}
