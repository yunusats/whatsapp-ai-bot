// Sunucu modu: panel disaridan erisilebilir oldugunda sifreli giris zorunludur.
// PANEL_HOST=0.0.0.0 ve PANEL_PASSWORD=<sifre> ortam degiskenleriyle acilir.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./store.js";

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
const sessions = new Map(); // sha256(token) -> bitis zamani
const fails = new Map(); // ip -> { count, until }
const recentFails = []; // son hatali denemelerin zamanlari

const sha = (value) => crypto.createHash("sha256").update(String(value)).digest();
const sessionKey = (token) => sha(token).toString("hex");
try {
  for (const [key, expires] of Object.entries(JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")))) {
    if (/^[a-f0-9]{64}$/.test(key) && Number(expires) > Date.now()) sessions.set(key, Number(expires));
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
  const expires = key && sessions.get(key);
  if (!expires) return false;
  if (expires < Date.now()) {
    sessions.delete(key);
    saveSessions();
    return false;
  }
  return true;
}

export function installAuth(app) {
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
    if (!passwordMatches(req.body?.password ?? "")) {
      recentFails.push(now);
      if (fails.size > 5000) fails.clear();
      const count = (entry?.count || 0) + 1;
      fails.set(ip, { count, until: count >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
      if (count >= MAX_FAILS) fails.get(ip).count = 0;
      return res.status(401).json({ error: "Şifre hatalı" });
    }
    fails.delete(ip);
    const token = crypto.randomBytes(32).toString("hex");
    for (const [key, expires] of sessions) if (expires < now) sessions.delete(key);
    sessions.set(sessionKey(token), now + SESSION_MS);
    saveSessions();
    res.setHeader(
      "Set-Cookie",
      `sid=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${req.secure ? "; Secure" : ""}`,
    );
    res.json({ ok: true });
  });

  app.post("/api/panel-logout", (req, res) => {
    const token = sessionToken(req);
    if (token && sessions.delete(sessionKey(token))) saveSessions();
    res.setHeader("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    if (PUBLIC_PATHS.has(req.path) || hasSession(req)) return next();
    if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Giriş gerekli" });
    res.redirect("/login.html");
  });
}
