// WhatsApp baglantisinin sahtesi: gercek aga cikmaz, olaylari test tetikler.
import { EventEmitter } from "node:events";
export * from "baileys-gercek";
export const sockets = [];
export const authReads = [];
export async function useMultiFileAuthState(dir) {
  const fs = await import("node:fs");
  const file = dir + "/creds.json";
  const linked = fs.existsSync(file);
  authReads.push(linked);
  return { state: { creds: linked ? { account: {} } : {} }, saveCreds() {} };
}
export default function makeWASocket() {
  const s = { ev: new EventEmitter(), user: { id: "900000000000:1@s.whatsapp.net", name: "Test" }, end() {},
    async logout() { close(s, Object.assign(new Error("Intentional Logout"), { output: { statusCode: 401 } })); } };
  sockets.push(s);
  return s;
}
export const open = (s) => s.ev.emit("connection.update", { connection: "open" });
export const close = (s, error) => s.ev.emit("connection.update", { connection: "close", lastDisconnect: { error } });
