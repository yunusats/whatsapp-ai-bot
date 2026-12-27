// WhatsApp disindaki kanallar (web sitesi sohbeti, Instagram) icin gonderici kaydi.
// Sohbet kimliginin sonu kanali gosterir: "...@web", "...@instagram".
const senders = new Map();

export const CHANNEL_NAMES = { web: "Web sitesi", instagram: "Instagram" };
export const channelOf = (chatId) => {
  const m = /@(web|instagram)$/.exec(String(chatId || ""));
  return m ? m[1] : "";
};
export const isExternalChat = (chatId) => Boolean(channelOf(chatId));

export function registerChannel(name, sender) {
  senders.set(name, sender);
}

/** Dis kanaldaki sohbete yazi gonderir. Kanal kapali ya da gonderici yoksa hata firlatir. */
export async function sendExternal(chatId, text) {
  const sender = senders.get(channelOf(chatId));
  if (!sender) throw new Error("Bu kanal kapalı");
  const clear = String(text || "").trim();
  if (!clear) throw new Error("Bu kanala yalnızca yazı gönderilebilir");
  await sender(chatId, clear);
  return { key: {} };
}
