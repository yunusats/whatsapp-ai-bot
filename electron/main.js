// Masaustu uygulamasi: botu arka planda calistirir, paneli pencerede gosterir, sistem tepsisinde durur.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, Tray, Menu, nativeImage, shell } from "electron";

const here = path.dirname(fileURLToPath(import.meta.url));
const PANEL_URL = `http://localhost:${Number(process.env.PORT) || 3400}`;
const LOGIN_ARGS = ["--hidden"];
const icon = nativeImage.createFromPath(path.join(here, "icon.png"));

let win = null;
let tray = null;
let quitting = false;
let trayHintShown = false;

// Veri klasoru: paketlenirken kaydedilen proje klasoru duruyorsa orasi (baslat.bat ile ayni veriler),
// yoksa kullanicinin uygulama veri klasoru.
function resolveDataDir() {
  try {
    const { dataDir } = JSON.parse(fs.readFileSync(path.join(here, "app-config.json"), "utf8"));
    if (dataDir && fs.existsSync(path.dirname(dataDir))) return dataDir;
  } catch {
    /* ayar dosyasi yok */
  }
  return app.isPackaged ? path.join(app.getPath("userData"), "data") : path.join(here, "..", "data");
}

function showWindow() {
  if (!win) {
    win = new BrowserWindow({
      width: 1180,
      height: 820,
      minWidth: 420,
      minHeight: 560,
      icon,
      title: "WhatsApp AI Bot",
      autoHideMenuBar: true,
      backgroundColor: "#f4f1ea",
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    // Pencereyi kapatmak botu durdurmaz: tepsiye kuculur.
    win.on("close", (event) => {
      if (quitting) return;
      event.preventDefault();
      win.hide();
      if (!trayHintShown) {
        trayHintShown = true;
        tray?.displayBalloon({
          icon,
          title: "Bot çalışmaya devam ediyor",
          content: "Paneli açmak ya da botu kapatmak için saatin yanındaki simgeyi kullan.",
        });
      }
    });
    win.webContents.on("did-fail-load", () => setTimeout(() => win?.loadURL(PANEL_URL), 700));
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: "deny" };
    });
    win.loadURL(PANEL_URL);
  }
  win.show();
  win.focus();
}

function buildTray() {
  tray = new Tray(icon.resize({ width: 32, height: 32 }));
  tray.setToolTip("WhatsApp AI Bot");
  tray.on("click", showWindow);
  const items = [{ label: "Paneli aç", click: showWindow }];
  if (app.isPackaged) {
    items.push({
      label: "Windows açılınca başlat",
      type: "checkbox",
      checked: app.getLoginItemSettings({ args: LOGIN_ARGS }).openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, args: LOGIN_ARGS }),
    });
  }
  items.push({ type: "separator" }, {
    label: "Botu kapat",
    click: () => {
      quitting = true;
      app.quit();
    },
  });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);
  app.on("window-all-closed", () => {}); // tepside calismaya devam et
  app.on("before-quit", () => {
    quitting = true;
  });

  // Not: burada ust duzey await kullanilmaz; Electron "ready" icin ana modulun yuklenmesini bekler.
  app.whenReady().then(async () => {
    app.setAppUserModelId("com.whatsapp-ai-bot.app");
    process.env.BOT_DATA_DIR = resolveDataDir();
    const { setRestartHandler } = await import("../src/updater.js");
    setRestartHandler(() => {
      quitting = true;
      app.relaunch();
      app.exit(0);
    });
    await import("../src/index.js"); // panel sunucusu + WhatsApp botu
    buildTray();
    if (!process.argv.includes("--hidden")) showWindow();
  }).catch((err) => {
    console.error(err);
    app.exit(1);
  });
}
