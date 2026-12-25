// Cihaz bilgisi icin anahtarsiz yedek kaynak: Wikipedia (resmi API). Arama motoru sayfalari kazinmaz.
const UA = "whatsapp-ai-bot/1.4 (urun bilgisi sorgusu)";
const TIMEOUT_MS = 12000;

// Sorudaki Turkce kelimeye gore metinde aranacak (Turkce + Ingilizce) ifadeler
const TOPICS = [
  [/renk/i, /renk|colou?r|finish/i],
  [/depolama|haf[ıi]za|gb\b/i, /depolama|hafıza|storage|\bGB\b|\bTB\b/i],
  [/ekran/i, /ekran|display|screen|inç|inch/i],
  [/batarya|pil|şarj/i, /batarya|pil|şarj|battery|charg/i],
  [/kamera/i, /kamera|camera/i],
  [/işlemci|islemci|çip|cip|ram|bellek/i, /işlemci|çip|chip|processor|\bRAM\b|bellek|memory/i],
  [/boyut|ağırlık|agirlik|ölçü/i, /boyut|ağırlık|dimension|weight|\bmm\b|gram/i],
  [/çıkış|cikis|tarih|ne zaman/i, /çıkış|piyasaya|tanıtıl|released|announced|launch/i],
];

async function api(lang, params) {
  const url = `https://${lang}.wikipedia.org/w/api.php?${new URLSearchParams({ format: "json", utf8: "1", ...params })}`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Wikipedia HTTP ${res.status}`);
  return res.json();
}

/** Metinden soruyla ilgili paragraflari secer (giris + konuya uyan paragraflar). */
export function relevantText(text, question, limit = 2500) {
  const paragraphs = String(text || "")
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 40 && !/^=+.*=+$/.test(p));
  if (!paragraphs.length) return "";
  const patterns = TOPICS.filter(([ask]) => ask.test(question)).map(([, find]) => find);
  const picked = [paragraphs[0]];
  for (const p of paragraphs.slice(1)) {
    if (patterns.some((re) => re.test(p))) picked.push(p);
  }
  if (picked.length === 1) picked.push(...paragraphs.slice(1, 4));
  let out = "";
  for (const p of picked) {
    if (out.length + p.length > limit) {
      out += (out ? "\n" : "") + p.slice(0, Math.max(0, limit - out.length));
      break;
    }
    out += (out ? "\n" : "") + p;
  }
  return out;
}

async function lookup(lang, device, question) {
  // Arama ve metin tek istekte alinir: Wikipedia art arda gelen istekleri sinirlar (429).
  const found = await api(lang, { action: "query", generator: "search", gsrsearch: device, gsrlimit: "1", prop: "extracts", explaintext: "1" });
  const page = Object.values(found?.query?.pages || {})[0];
  const title = page?.title;
  const text = page?.extract || "";
  if (!title) return null;
  const metin = relevantText(text, question);
  return metin ? { kaynak: `Wikipedia (${lang})`, baslik: title, link: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`, metin } : null;
}

/** Cihaz adina gore Turkce ve Ingilizce Wikipedia'dan ilgili bolumleri getirir. Bulunamazsa bos dizi. */
export async function wikipediaLookup(device, question) {
  const results = await Promise.allSettled([lookup("tr", device, question), lookup("en", device, question)]);
  return results.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
}
