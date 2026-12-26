// Google Gemini saglayicisi. Yeni bagimlilik eklememek icin REST API dogrudan cagrilir.
import { getSettings } from "./store.js";

export const DEFAULT_GEMINI_MODEL = "gemini-flash-latest";

const baseUrl = () => (process.env.GEMINI_API_URL || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
const geminiKey = () => (getSettings().ai.geminiKey || process.env.GEMINI_API_KEY || "").trim();
// Ucretsiz kullanimda dakikalik sinira sik takilinir: kisa beklemelerle yeniden denenir.
const retryDelays = () =>
  (process.env.GEMINI_RETRY_MS || "8000,30000")
    .split(",")
    .map(Number)
    .filter((n) => n >= 0);

async function request(pathname, key, body) {
  const res = await fetch(`${baseUrl()}/${pathname}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Musteriye hizli cevap icin modelin "dusunme" suresi kisilir. Ayari kabul etmeyen model hatirlanir, ona gonderilmez.
const noThinking = new Set();
function thinkingFor(model) {
  if (noThinking.has(model) || /^gemini-(1\.|2\.0)/.test(model)) return null;
  if (/^gemini-2\.5/.test(model)) return /pro/.test(model) ? null : { thinkingBudget: 0 };
  return { thinkingLevel: "low" };
}

async function generate(model, key, body) {
  const delays = retryDelays();
  for (let attempt = 0; ; attempt++) {
    try {
      return await request(`models/${encodeURIComponent(model)}:generateContent`, key, body);
    } catch (err) {
      // Dusunme ayarini tanimayan model: ayar cikarilip ayni istek hemen yeniden gonderilir
      if (err.status === 400 && body.generationConfig?.thinkingConfig && !/api key/i.test(err.message)) {
        noThinking.add(model);
        delete body.generationConfig.thinkingConfig;
        continue;
      }
      if (![429, 503].includes(err.status) || attempt >= delays.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/** Gemini'nin kabul etmedigi sema alanlarini atar. */
function cleanSchema(schema) {
  if (Array.isArray(schema)) return schema.map(cleanSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties") continue;
    if (key === "required" && Array.isArray(value) && !value.length) continue;
    if (key === "properties" && value && typeof value === "object") {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, prop]) => [name, cleanSchema(prop)]));
      continue;
    }
    out[key] = cleanSchema(value);
  }
  return out;
}

function toDeclarations(tools) {
  return tools.map((tool) => {
    const declaration = { name: tool.name, description: tool.description };
    const parameters = cleanSchema(tool.input_schema);
    if (Object.keys(parameters.properties || {}).length) declaration.parameters = parameters; // bos nesne semasi reddedilir
    return declaration;
  });
}

/** Claude bicimindeki mesajlari ({ role, content }) Gemini icerigine cevirir; ayni roldeki ardisik mesajlar birlestirilir. */
function toContents(messages) {
  const contents = [];
  for (const message of messages) {
    const role = message.role === "assistant" ? "model" : "user";
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const parts = blocks
      .map((block) =>
        block.type === "image"
          ? { inlineData: { mimeType: block.source.media_type, data: block.source.data } }
          : { text: String(block.text || "") },
      )
      .filter((part) => part.inlineData || part.text);
    if (!parts.length) continue;
    const last = contents.at(-1);
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }
  return contents;
}

/** Arac sonucunu Gemini'nin bekledigi nesne bicimine cevirir. */
function toResponse(output) {
  if (typeof output === "string") {
    try {
      const parsed = JSON.parse(output);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      /* duz metin */
    }
    return { sonuc: output };
  }
  if (Array.isArray(output)) return { sonuc: output.map((block) => block?.text || "").join("\n") };
  return output && typeof output === "object" ? output : { sonuc: String(output ?? "") };
}

function friendlyError(err, model) {
  const message = String(err?.message || err);
  if (err?.status === 400 && /api key/i.test(message)) return "Gemini API anahtarı geçersiz: Ayarlar'dan kontrol et.";
  if (err?.status === 401 || err?.status === 403) return `Gemini API anahtarı kabul edilmedi: ${message}`;
  if (err?.status === 404) return `Gemini modeli bulunamadı (${model}): Ayarlar → Yapay zekâ bölümünde "Modelleri getir" ile listeden seç.`;
  if (err?.status === 429) return "Gemini kullanım sınırı doldu (ücretsiz kullanımda dakikalık ve günlük sınır vardır). Biraz sonra tekrar dene.";
  if (err?.status === 503) return "Gemini şu an çok yoğun, biraz sonra tekrar dene.";
  if (err?.status) return `Gemini API hatası ${err.status}: ${message}`;
  return `Gemini servisine ulaşılamadı: ${message}`;
}

/**
 * Gemini ile cevap uretir; araclari (tools: { name, description, input_schema, run }) kendisi calistirir.
 * Doner: { text } veya { error }
 */
export async function runGemini({ system, tools = [], messages, maxIterations = 10 }) {
  const key = geminiKey();
  if (!key) return { error: "Gemini API anahtarı girilmemiş: Ayarlar → Yapay zekâ bölümüne anahtarını yapıştırıp kaydet." };
  const model = getSettings().ai.geminiModel || DEFAULT_GEMINI_MODEL;
  const contents = toContents(messages);
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents,
    generationConfig: { maxOutputTokens: 16000 },
  };
  const thinking = thinkingFor(model);
  if (thinking) body.generationConfig.thinkingConfig = thinking;
  if (tools.length) body.tools = [{ functionDeclarations: toDeclarations(tools) }];

  try {
    for (let step = 0; step < maxIterations; step++) {
      const data = await generate(model, key, body);
      const candidate = data.candidates?.[0];
      if (!candidate) {
        return { error: data.promptFeedback?.blockReason ? "Model bu mesaja cevap vermeyi reddetti." : "Boş cevap (Gemini aday döndürmedi)" };
      }
      const parts = candidate.content?.parts || [];
      const calls = parts.filter((part) => part.functionCall);
      if (!calls.length) {
        const text = parts
          .filter((part) => typeof part.text === "string" && !part.thought)
          .map((part) => part.text)
          .join("")
          .trim();
        if (text) return { text };
        if (["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST"].includes(candidate.finishReason)) return { error: "Model bu mesaja cevap vermeyi reddetti." };
        return { error: `Boş cevap (finishReason: ${candidate.finishReason})` };
      }
      // Modelin cevabi aynen geri gonderilir: arac cagrilarindaki dusunce imzalari (thoughtSignature) korunmali.
      contents.push(candidate.content);
      const responses = [];
      for (const part of calls) {
        const { name, args, id } = part.functionCall;
        let response;
        try {
          const tool = tools.find((t) => t.name === name);
          if (!tool) throw new Error(`Bilinmeyen araç: ${name}`);
          response = toResponse(await tool.run(args || {}));
        } catch (err) {
          response = { hata: String(err?.message || err) };
        }
        responses.push({ functionResponse: { ...(id ? { id } : {}), name, response } });
      }
      contents.push({ role: "user", parts: responses });
    }
    return { error: "Cevap tamamlanamadı (çok fazla adım)." };
  } catch (err) {
    return { error: friendlyError(err, model) };
  }
}

/** Anahtarin kullanabildigi sohbet modellerini listeler (anahtar denemesi olarak da kullanilir). */
export async function listGeminiModels() {
  const key = geminiKey();
  if (!key) throw new Error("Önce Gemini API anahtarını yapıştırıp ayarları kaydet.");
  try {
    const data = await request("models?pageSize=200", key);
    return (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => ({ id: String(m.name || "").replace(/^models\//, ""), name: m.displayName || "" }))
      .filter((m) => /^gemini-/.test(m.id) && !/(tts|image|embedding|live|audio|robotics|computer-use)/.test(m.id));
  } catch (err) {
    throw new Error(friendlyError(err, ""));
  }
}

/**
 * Google Arama destekli (grounding) tek seferlik sorgu. Hesap desteklemiyorsa hata firlatir
 * (ucretsiz kullanimda cogu modelde kapali); cagiran taraf yedek kaynaga gecer.
 */
export async function geminiGoogleSearch(question) {
  const key = geminiKey();
  if (!key) throw new Error("Gemini anahtarı yok");
  const model = getSettings().ai.geminiModel || DEFAULT_GEMINI_MODEL;
  const data = await request(`models/${encodeURIComponent(model)}:generateContent`, key, {
    contents: [{ role: "user", parts: [{ text: `Google'da ara ve yalnızca bulduğun güncel bilgiye dayanarak kısa, net bir özet yaz (uydurma, emin olmadığını belirt): ${question}` }] }],
    tools: [{ google_search: {} }],
    generationConfig: { maxOutputTokens: 4000 },
  });
  const candidate = data.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .filter((part) => typeof part.text === "string" && !part.thought)
    .map((part) => part.text)
    .join("")
    .trim();
  if (!text) throw new Error("Arama sonucu boş");
  const sources = (candidate.groundingMetadata?.groundingChunks || [])
    .map((chunk) => chunk.web?.title || chunk.web?.uri)
    .filter(Boolean)
    .slice(0, 5);
  return { text, sources };
}

export const hasGeminiKey = () => Boolean(geminiKey());

const textOf = (data) =>
  (data.candidates?.[0]?.content?.parts || [])
    .filter((part) => typeof part.text === "string" && !part.thought)
    .map((part) => part.text)
    .join("")
    .trim();

/** Ses kaydini yaziya cevirir. Konusma anlasilmiyorsa null doner. */
export async function geminiTranscribe(buffer, mimeType) {
  const key = geminiKey();
  if (!key) throw new Error("Gemini anahtarı yok");
  const model = getSettings().ai.geminiModel || DEFAULT_GEMINI_MODEL;
  try {
    const data = await generate(model, key, {
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType, data: buffer.toString("base64") } },
            { text: "Bu ses kaydında söylenenleri aynen yazıya dök. Yalnızca söylenen sözleri yaz; yorum, açıklama ya da tırnak ekleme. Konuşma yoksa ya da anlaşılmıyorsa yalnızca [anlaşılmadı] yaz." },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 4000 },
    });
    const text = textOf(data);
    return !text || /\[anlaşılmadı\]/i.test(text) ? null : text;
  } catch (err) {
    throw new Error(friendlyError(err, model));
  }
}

// Konusma (TTS) modelleri hesaptan ogrenilir: adlari surumle degisir.
let ttsModels = null;
let ttsModelsAt = 0;
let ttsBlockedUntil = 0;

async function ttsModelList(key) {
  if (process.env.GEMINI_TTS_MODEL) return [process.env.GEMINI_TTS_MODEL];
  if (ttsModels && Date.now() - ttsModelsAt < 6 * 60 * 60 * 1000) return ttsModels;
  const data = await request("models?pageSize=200", key);
  const version = (id) => Number(/^gemini-(\d+(?:\.\d+)?)/.exec(id)?.[1] || 0);
  const tier = (id) => (/lite/.test(id) ? 1 : /flash/.test(id) ? 0 : 2); // once flash, sonra lite, en son pro
  ttsModels = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => String(m.name || "").replace(/^models\//, ""))
    .filter((id) => /^gemini-/.test(id) && /tts/.test(id))
    .sort((a, b) => version(b) - version(a) || tier(a) - tier(b))
    .slice(0, 4);
  ttsModelsAt = Date.now();
  return ttsModels;
}

/**
 * Metni seslendirir. Doner: { data: Buffer, rate } (rate varsa ham 16 bit mono PCM; yoksa data bir ses dosyasidir).
 * Ucretsiz kullanimda gunluk konusma hakki azdir: hak dolunca bir sure yeniden denenmez.
 */
export async function geminiSpeak(text, voiceName) {
  const key = geminiKey();
  if (!key) throw new Error("Gemini anahtarı yok");
  if (Date.now() < ttsBlockedUntil) throw new Error("Gemini'nin sesli cevap hakkı doldu; bir süre yalnızca yazılı cevap verilecek.");
  let models;
  try {
    models = await ttsModelList(key);
  } catch (err) {
    throw new Error(friendlyError(err, ""));
  }
  if (!models.length) throw new Error("Bu Gemini anahtarıyla kullanılabilen konuşma (TTS) modeli bulunamadı.");
  let lastError = null;
  for (const model of models) {
    try {
      const data = await request(`models/${encodeURIComponent(model)}:generateContent`, key, {
        contents: [{ role: "user", parts: [{ text: `Sakin, kendinden emin ve net bir asistan sesiyle oku: ${text}` }] }],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
      });
      const part = (data.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
      if (!part) throw new Error("Ses üretilemedi (boş cevap)");
      const mime = String(part.inlineData.mimeType || "");
      const rate = /L16|pcm/i.test(mime) ? Number(/rate=(\d+)/.exec(mime)?.[1]) || 24000 : 0;
      return { data: Buffer.from(part.inlineData.data, "base64"), rate };
    } catch (err) {
      lastError = err;
      if (![400, 404, 429, 503].includes(err.status)) break; // diger hatalarda baska model denemenin anlami yok
    }
  }
  if (lastError?.status === 429) {
    ttsBlockedUntil = Date.now() + 30 * 60 * 1000;
    throw new Error("Gemini'nin sesli cevap hakkı doldu (ücretsiz kullanımda günlük sınır düşüktür); cevap yalnızca yazılı gönderildi.");
  }
  throw new Error(lastError?.status ? friendlyError(lastError, models[0]) : String(lastError?.message || lastError));
}
