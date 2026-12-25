// Windows uygulamasini paketler: dist/WhatsApp AI Bot-win32-x64/WhatsApp AI Bot.exe
// "node electron/build.mjs"            -> bu bilgisayar icin (veriler proje klasorundeki data/ icinde kalir)
// "node electron/build.mjs --release"  -> dagitim icin (veriler her kullanicinin kendi uygulama klasorunde)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const release = process.argv.includes("--release");
const configFile = path.join(here, "app-config.json");

if (release) fs.rmSync(configFile, { force: true });
else fs.writeFileSync(configFile, JSON.stringify({ dataDir: path.join(root, "data") }, null, 2));

const [appPath] = await packager({
  dir: root,
  out: path.join(root, "dist"),
  name: "WhatsApp AI Bot",
  platform: "win32",
  arch: "x64",
  icon: path.join(here, "icon.ico"),
  overwrite: true,
  prune: true,
  asar: false, // guncelleme kod dosyalarinin ustune yazabilsin
  ignore: [/^\/data($|\/)/, /^\/dist($|\/)/, /^\/\.claude($|\/)/, /^\/\.git($|\/)/, /^\/\.gitignore$/],
  win32metadata: { ProductName: "WhatsApp AI Bot", FileDescription: "WhatsApp AI Bot" },
});
console.log(`Hazir: ${path.join(appPath, "WhatsApp AI Bot.exe")}`);
