// Sunucu modu: panel disaridan erisilebilir oldugunda sifreli giris zorunludur.
// PANEL_HOST=0.0.0.0 ve PANEL_PASSWORD=<sifre> ortam degiskenleriyle acilir.
import crypto from "node:crypto";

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

const sessions = new Map(); // token -> bitis zamani
const fails = new Map(); // ip -> { count, until }

const sha = (value) => crypto.createHash("sha256").update(String(value)).digest();
const passwordMatches = (input) => crypto.timingSafeEqual(sha(input), sha(PASSWORD));

function sessionToken(req) {
  const match = /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || "");
  return match ? match[1] : null;
}

function hasSession(req) {
  const token = sessionToken(req);
  const expires = token && sessions.get(token);
  if (!expires) return false;
  if (expires < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

export function installAuth(app) {
  if (!authEnabled) return;
  app.set("trust proxy", "loopback, uniquelocal"); // Caddy/nginx arkasinda gercek IP ve https bilgisi

  app.post("/api/login", (req, res) => {
    const ip = req.ip || "?";
    const entry = fails.get(ip);
    if (entry && entry.until > Date.now()) {
      return res.status(429).json({ error: "Çok fazla hatalı deneme. 15 dakika sonra tekrar dene." });
    }
    if (!passwordMatches(req.body?.password ?? "")) {
      const count = (entry?.count || 0) + 1;
      fails.set(ip, { count, until: count >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
      if (count >= MAX_FAILS) fails.get(ip).count = 0;
      return res.status(401).json({ error: "Şifre hatalı" });
    }
    fails.delete(ip);
    const token = crypto.randomBytes(32).toString("hex");
    sessions.set(token, Date.now() + SESSION_MS);
    res.setHeader(
      "Set-Cookie",
      `sid=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${req.secure ? "; Secure" : ""}`,
    );
    res.json({ ok: true });
  });

  app.post("/api/panel-logout", (req, res) => {
    const token = sessionToken(req);
    if (token) sessions.delete(token);
    res.setHeader("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    if (PUBLIC_PATHS.has(req.path) || hasSession(req)) return next();
    if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Giriş gerekli" });
    res.redirect("/login.html");
  });
}
