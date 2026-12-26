// NVIDIA (build.nvidia.com) saglayicisi. OpenAI uyumlu sohbet API'si dogrudan cagrilir; yeni bagimlilik yok.
import { getSettings, saveSettings } from "./store.js";

export const DEFAULT_NVIDIA_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";
export const NVIDIA_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,60}\/[a-z0-9][a-z0-9._-]{0,90}$/i;

// Adres yalnizca ortam degiskeninden degisir (deneme icin); panelden degistirilemez ki anahtar baska yere gitmesin.
const baseUrl = () => (process.env.NVIDIA_API_URL || "https://integrate.api.nvidia.com/v1").replace(/\/+$/, "");
const nvidiaKey = () => (getSettings().ai.nvidiaKey || process.env.NVIDIA_API_KEY || "").trim();
const currentModel = () => getSettings().ai.nvidiaModel || DEFAULT_NVIDIA_MODEL;
export const hasNvidiaKey = () => Boolean(nvidiaKey());
const retryDelays = () =>
  (process.env.NVIDIA_RETRY_MS || "5000,20000")
    .split(",")
    .map(Number)
    .filter((n) => n >= 0);

async function request(pathname, key, body, timeoutMs = 120000) {
  const res = await fetch(`${baseUrl()}/${pathname}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Hata govdesi iki bicimde gelebilir: { detail, title } ya da { error: { message } }
    const message = data?.detail || data?.error?.message || (typeof data?.error === "string" ? data.error : "") || data?.title || `HTTP ${res.status}`;
    const err = new Error(String(message).slice(0, 400));
    err.status = res.status;
    throw err;
  }
  return data;
}

async function chat(key, body, timeoutMs) {
  const delays = retryDelays();
  for (let attempt = 0; ; attempt++) {
    try {
      return await request("chat/completions", key, body, timeoutMs);
    } catch (err) {
      if (![429, 502, 503].includes(err.status) || attempt >= delays.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

function toFunctions(tools) {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema && Object.keys(tool.input_schema.properties || {}).length ? tool.input_schema : { type: "object", properties: {} },
    },
  }));
}

/**
 * Claude bicimindeki mesajlari ({ role, content }) OpenAI bicimine cevirir.
 * Ayni roldeki ardisik mesajlar birlestirilir: bircok acik model sirayla kullanici/asistan bekler.
 */
function toMessages(system, messages, withImages) {
  const out = [{ role: "system", content: system }];
  for (const message of messages) {
    const role = message.role === "assistant" ? "assistant" : "user";
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const parts = [];
    for (const block of blocks) {
      if (block.type === "image") {
        if (withImages) parts.push({ type: "image_url", image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } });
      } else if (block.text) parts.push({ type: "text", text: String(block.text) });
    }
    if (!parts.length) continue;
    const last = out.at(-1);
    const hasImage = parts.some((p) => p.type === "image_url");
    if (last.role === role && role !== "system") {
      if (!hasImage && typeof last.content === "string") last.content += "\n" + parts.map((p) => p.text).join("\n");
      else last.content = [...(typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content), ...parts];
    } else out.push({ role, content: hasImage ? parts : parts.map((p) => p.text).join("\n") });
  }
  return out;
}

const hasImages = (messages) => messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "image"));

/** Arac sonucunu modele gidecek metne cevirir. */
function toToolText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map((block) => block?.text || "").join("\n");
  return JSON.stringify(output ?? "");
}

/** Dusunen modellerin cevaba kattigi <think> bolumu musteriye gitmez. */
const cleanText = (text) =>
  String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "")
    .trim();

function friendlyError(err, model) {
  const message = String(err?.message || err);
  if (err?.status === 401 || err?.status === 403) return "NVIDIA API anahtarı kabul edilmedi: Ayarlar → Yapay zekâ bölümünde anahtarı kontrol et (nvapi- ile başlar).";
  if (err?.status === 404 || err?.status === 410) return `NVIDIA modeli artık kullanılamıyor (${model}): Ayarlar → Yapay zekâ bölümünde "Anahtarı dene"ye bas, çalışan model seçilsin.`;
  if (err?.status === 402) return "NVIDIA kullanım hakkı (kredi) bitmiş: build.nvidia.com hesabından kontrol et.";
  if (err?.status === 429) return "NVIDIA kullanım sınırı doldu (ücretsiz kullanımda dakikalık sınır vardır). Biraz sonra tekrar dene.";
  if ([400, 422].includes(err?.status) && /tool|function/i.test(message)) return `Bu NVIDIA modeli ürün arama gibi araçları kullanamıyor (${model}): Ayarlar → Yapay zekâ bölümünde "Anahtarı dene"ye bas ya da başka model seç.`;
  if ([502, 503].includes(err?.status)) return "NVIDIA şu an çok yoğun, biraz sonra tekrar dene.";
  if (err?.status) return `NVIDIA API hatası ${err.status}: ${message}`;
  return `NVIDIA servisine ulaşılamadı: ${message}`;
}

/**
 * NVIDIA'daki modelle cevap uretir; araclari (tools: { name, description, input_schema, run }) kendisi calistirir.
 * Doner: { text } veya { error }
 */
export async function runNvidia({ system, tools = [], messages, maxIterations = 10 }) {
  const key = nvidiaKey();
  if (!key) return { error: "NVIDIA API anahtarı girilmemiş: Ayarlar → Yapay zekâ bölümüne anahtarını yapıştır." };
  const model = currentModel();
  let withImages = hasImages(messages);
  const body = { model, messages: toMessages(system, messages, withImages), max_tokens: 4096, temperature: 0.2, stream: false };
  if (tools.length) {
    body.tools = toFunctions(tools);
    body.tool_choice = "auto";
  }

  try {
    for (let step = 0; step < maxIterations; step++) {
      let data;
      try {
        data = await chat(key, body);
      } catch (err) {
        // Fotograf okuyamayan modelde mesaj fotografsiz yeniden denenir (ilk adimda, bir kez)
        if (!(withImages && step === 0 && [400, 415, 422].includes(err.status))) throw err;
        withImages = false;
        body.messages = toMessages(system, messages, false);
        data = await chat(key, body);
      }
      const choice = data.choices?.[0];
      if (!choice?.message) return { error: "Boş cevap (NVIDIA cevap döndürmedi)" };
      const calls = (choice.message.tool_calls || []).filter((c) => c?.function?.name);
      if (!calls.length) {
        const text = cleanText(choice.message.content);
        if (text) return { text };
        if (choice.finish_reason === "content_filter") return { error: "Model bu mesaja cevap vermeyi reddetti." };
        return { error: `Boş cevap (finish_reason: ${choice.finish_reason})` };
      }
      body.messages.push({
        role: "assistant",
        content: typeof choice.message.content === "string" ? choice.message.content : "",
        tool_calls: calls.map((c, i) => ({ id: c.id || `call_${step}_${i}`, type: "function", function: { name: c.function.name, arguments: typeof c.function.arguments === "string" ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}) } })),
      });
      for (const call of body.messages.at(-1).tool_calls) {
        let content;
        try {
          const tool = tools.find((t) => t.name === call.function.name);
          if (!tool) throw new Error(`Bilinmeyen araç: ${call.function.name}`);
          let args;
          try {
            args = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
          } catch {
            throw new Error("Araç girdisi okunamadı (geçersiz JSON); girdiyi düzeltip yeniden çağır.");
          }
          if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Araç girdisi bir nesne olmalı.");
          content = toToolText(await tool.run(args));
        } catch (err) {
          content = JSON.stringify({ hata: String(err?.message || err) });
        }
        body.messages.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content });
      }
    }
    return { error: "Cevap tamamlanamadı (çok fazla adım)." };
  } catch (err) {
    return { error: friendlyError(err, model) };
  }
}

// Sohbet icin olmayan modeller (gomme, guvenlik siniflandirici, ceviri, goruntu...) listede gosterilmez
const NOT_CHAT = /embed|guard|safety|detector|clip|retriev|rerank|translate|pii|starcoder|calibration|decider|cosmos|topic-control|ocr|parse|whisper|tts|asr|riva|video|diffusion/i;
// Arac kullanimi icin once denenecekler (sira onemli); gerisi alfabetik
const PREFERRED = [/nemotron-3\.5-lightning/, /nemotron-3-ultra/, /nemotron-3\.5-super/, /nemotron-3\.5-bolt/, /qwen/, /kimi/, /glm/, /minimax/, /nemotron/, /gemma/];
const rank = (id) => {
  const i = PREFERRED.findIndex((re) => re.test(id));
  return i < 0 ? PREFERRED.length : i;
};

/** Sohbet modellerini listeler (liste herkese aciktir: anahtari denemez, onun icin testNvidia kullanilir). */
export async function listNvidiaModels() {
  try {
    const data = await request("models", nvidiaKey(), null, 30000);
    return (data.data || [])
      .map((m) => String(m.id || ""))
      .filter((id) => NVIDIA_MODEL_RE.test(id) && !NOT_CHAT.test(id))
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
      .map((id) => ({ id, name: "" }));
  } catch (err) {
    throw new Error(friendlyError(err, ""));
  }
}

const PING_TOOL = [{ type: "function", function: { name: "saat_sor", description: "Şu anki saati verir.", parameters: { type: "object", properties: {} } } }];

/** Tek modelde kucuk bir arac cagrisi dener. Doner: "arac" | "cevap" (arac cagirmadi) ; hata firlatabilir. */
async function probe(key, model) {
  const data = await request(
    "chat/completions",
    key,
    { model, messages: [{ role: "user", content: "Saat kaç? saat_sor aracını çağır." }], tools: PING_TOOL, tool_choice: "auto", max_tokens: 512, temperature: 0, stream: false },
    45000,
  );
  return (data.choices?.[0]?.message?.tool_calls || []).some((c) => c?.function?.name === "saat_sor") ? "arac" : "cevap";
}

/**
 * Anahtari ve secili modeli gercek bir istekle dener. Secili model calismiyorsa (emekli olmus ya da arac kullanamiyor)
 * listedeki uygun modelleri sirayla dener ve calisani kaydeder.
 * Doner: { models, model, changed, tools }
 */
export async function testNvidia() {
  const key = nvidiaKey();
  if (!key) throw new Error("Önce NVIDIA API anahtarını yapıştır.");
  const models = await listNvidiaModels();
  const selected = currentModel();
  const candidates = [selected, ...models.map((m) => m.id).filter((id) => id !== selected)].slice(0, 6);
  let answering = "";
  let lastError = null;
  for (const model of candidates) {
    try {
      const result = await probe(key, model);
      if (result === "arac") {
        if (model !== selected) saveSettings({ ai: { nvidiaModel: model } });
        return { models, model, changed: model !== selected, tools: true };
      }
      answering ||= model;
    } catch (err) {
      // Anahtar, kredi ve baglanti sorunlari model degistirmekle gecmez: hemen bildirilir
      if (!err.status || [401, 402, 403, 429].includes(err.status)) throw new Error(friendlyError(err, model));
      lastError = { err, model };
    }
  }
  if (answering) {
    if (answering !== selected) saveSettings({ ai: { nvidiaModel: answering } });
    return { models, model: answering, changed: answering !== selected, tools: false };
  }
  throw new Error(lastError ? friendlyError(lastError.err, lastError.model) : "Çalışan NVIDIA modeli bulunamadı.");
}
