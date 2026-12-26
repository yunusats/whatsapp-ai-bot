// Zorunlu guncelleme: GitHub'daki surum daha yeniyse bot calismaz; kod dosyalari indirilip uygulama yeniden baslatilir.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flushSaves } from "./store.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const BRANCH = "main";
const RAW_BASE = process.env.UPDATE_RAW_BASE || "https://raw.githubusercontent.com";
const API_BASE = process.env.UPDATE_API_BASE || "https://api.github.com";
const UPDATE_PREFIXES = ["src/", "public/", "electron/"]; // guncellenen klasorler
const UPDATE_FILES = ["package.json", "baslat.bat", "README.md"];
const TIMEOUT_MS = 15000;

function repoSlug() {
  const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url || "";
  const m = repo.match(/github(?:\.com)?[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?$/);
  return m ? `${m[1]}/${m[2]}` : "";
}

const SLUG = repoSlug();
// Gelistirme klasorunde (git deposu) kendi kendini guncelleme: dosyalarin ustune yazilmasin.
const ENABLED = Boolean(SLUG) && (process.env.UPDATE_FORCE === "1" || !fs.existsSync(path.join(ROOT, ".git")));

const state = {
  version: pkg.version,
  enabled: ENABLED,
  required: false,
  latest: null,
  status: "ok", // ok | updating | failed | manual | restarting
  message: "",
  downloadUrl: SLUG ? `https://github.com/${SLUG}/releases/latest` : "",
};

let restartHandler = () => process.exit(75); // baslat.bat 75 kodunda yeniden baslatir

export const getUpdateState = () => ({ ...state });
/** Programi yeniden baslatir (yedekten geri yuklemeden sonra). */
export const restartApp = () => restartHandler();
export const setRestartHandler = (fn) => {
  restartHandler = fn;
};

function isNewer(remote, local) {
  const parse = (v) => String(v || "0").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const a = parse(remote);
  const b = parse(local);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

async function get(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "whatsapp-ai-bot-updater", Accept: "application/vnd.github+json, */*" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  return res;
}

/** GitHub'daki surumu kontrol eder. Ulasilamazsa bot calismaya devam eder. */
export async function checkForUpdate() {
  if (!ENABLED) return getUpdateState();
  try {
    const remote = await (await get(`${RAW_BASE}/${SLUG}/${BRANCH}/package.json`)).json();
    state.latest = remote.version;
    state.required = isNewer(remote.version, pkg.version);
    if (state.required && state.status === "ok") state.message = `Yeni sürüm: ${remote.version}`;
  } catch (err) {
    state.message = `Güncelleme kontrolü yapılamadı: ${err.message}`;
  }
  return getUpdateState();
}

const sortedJson = (obj) => JSON.stringify(Object.fromEntries(Object.entries(obj || {}).sort()));

/** Yeni surumun dosyalarini indirip kurar ve uygulamayi yeniden baslatir. Basarisizsa false doner. */
export async function applyUpdate() {
  if (!ENABLED || !state.required || state.status === "updating") return false;
  state.status = "updating";
  state.message = "Güncelleme indiriliyor…";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-update-"));
  try {
    // Tek bir commit'e sabitle: tum dosyalar ayni surumden gelsin.
    const commit = await (await get(`${API_BASE}/repos/${SLUG}/commits/${BRANCH}`)).json();
    const sha = commit.sha;
    if (!/^[0-9a-f]{40}$/.test(sha || "")) throw new Error("Commit bilgisi alınamadı");

    const remotePkg = await (await get(`${RAW_BASE}/${SLUG}/${sha}/package.json`)).json();
    if (!isNewer(remotePkg.version, pkg.version)) throw new Error("Uzak sürüm daha yeni değil");
    if (sortedJson(remotePkg.dependencies) !== sortedJson(pkg.dependencies)) {
      state.status = "manual";
      state.message = `Sürüm ${remotePkg.version} yeni kurulum gerektiriyor. Güncel uygulamayı indirip kur.`;
      return false;
    }

    const tree = await (await get(`${API_BASE}/repos/${SLUG}/git/trees/${sha}?recursive=1`)).json();
    if (tree.truncated) throw new Error("Dosya listesi eksik geldi");
    const files = (tree.tree || [])
      .filter((e) => e.type === "blob")
      .map((e) => e.path)
      .filter((p) => !p.includes("..") && !path.isAbsolute(p))
      .filter((p) => UPDATE_FILES.includes(p) || UPDATE_PREFIXES.some((prefix) => p.startsWith(prefix)));
    if (!files.includes("package.json") || !files.includes("src/index.js")) throw new Error("Depo içeriği beklenen gibi değil");

    // Once hepsini gecici klasore indir; biri bile eksikse hicbir sey degistirme.
    for (const file of files) {
      const data = Buffer.from(await (await get(`${RAW_BASE}/${SLUG}/${sha}/${file.split("/").map(encodeURIComponent).join("/")}`)).arrayBuffer());
      const target = path.join(tmp, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
    JSON.parse(fs.readFileSync(path.join(tmp, "package.json"), "utf8")); // bozuk indirme kontrolu

    for (const file of files.filter((f) => f !== "package.json").concat("package.json")) {
      const target = path.join(ROOT, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(tmp, file), target);
    }
    state.status = "restarting";
    state.message = `Sürüm ${remotePkg.version} kuruldu, yeniden başlatılıyor…`;
    setTimeout(() => {
      flushSaves(); // son yazismalar kaybolmasin
      restartHandler();
    }, 1200);
    return true;
  } catch (err) {
    state.status = "failed";
    state.message = `Güncelleme kurulamadı: ${err.message}`;
    return false;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
