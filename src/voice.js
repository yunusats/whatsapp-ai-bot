// Ses: sesli mesaji yaziya cevirme ve cevabi sesli mesaj (WhatsApp ogg/opus) olarak uretme.
// Donusum icin sistemdeki ffmpeg kullanilir (sunucu kurulumunda vardir); yoksa sesli cevap yerine yalnizca yazi gider.
import { spawn } from "node:child_process";
import { getSettings } from "./store.js";
import { transcribe } from "./extras.js";
import { hasGeminiKey, geminiTranscribe, geminiSpeak } from "./gemini.js";

export const VOICES = {
  Charon: "Erkek — tok ve sakin",
  Orus: "Erkek — ciddi",
  Puck: "Erkek — canlı",
  Kore: "Kadın — net",
  Aoede: "Kadın — sıcak",
  Leda: "Kadın — genç",
};
export const DEFAULT_VOICE = "Charon";

const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const MAX_SPEECH_CHARS = 1200;

let ffmpegOk = null;

function runFfmpeg(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out = [];
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(err.trim().slice(0, 200) || `ffmpeg çıkış kodu ${code}`));
    });
    child.stdin.on("error", () => {}); // ffmpeg girdiyi erken kapatirsa
    child.stdin.end(input);
  });
}

export async function hasFfmpeg() {
  if (ffmpegOk === null) ffmpegOk = await runFfmpeg(["-version"], Buffer.alloc(0)).then(() => true, () => false);
  return ffmpegOk;
}

/** Sesli okunacak metni hazirlar: bicim isaretleri, emoji ve linkler atilir; cok uzunsa cumle sonundan kesilir. */
export function speechText(text, max = MAX_SPEECH_CHARS) {
  let out = String(text || "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[*_~`#>]+/g, "")
    .replace(/^\s*[•\-–]\s+/gm, "")
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s*\n+\s*/g, ". ")
    .replace(/([.!?…:;,])\s*\.(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > max) {
    const head = out.slice(0, max);
    const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
    out = (end > max * 0.5 ? head.slice(0, end + 1) : head).trim();
  }
  return out;
}

/** WhatsApp'in sesli mesajda gosterdigi dalga bicimi: 64 dilim, 0-100. */
export function waveformOf(pcm) {
  const samples = Math.floor(pcm.length / 2);
  const out = new Uint8Array(64);
  if (!samples) return out;
  const step = Math.max(1, Math.floor(samples / 64));
  for (let i = 0; i < 64; i++) {
    let peak = 0;
    const start = i * step;
    for (let j = start; j < Math.min(samples, start + step); j += 8) peak = Math.max(peak, Math.abs(pcm.readInt16LE(j * 2)));
    out[i] = Math.min(100, Math.round((peak / 32768) * 100));
  }
  return out;
}

export function canTranscribe() {
  const s = getSettings();
  return Boolean((s.voice.enabled && s.voice.apiKey) || (s.voiceAssistant.enabled && hasGeminiKey()));
}

/** Sesli mesaji yaziya cevirir: ayarliysa Whisper, yoksa Gemini. Anlasilmazsa null. */
export async function transcribeAudio(buffer, mime) {
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error("Ses kaydı çok uzun");
  const s = getSettings();
  if (s.voice.enabled && s.voice.apiKey) {
    try {
      return await transcribe(buffer, mime);
    } catch (err) {
      if (!hasGeminiKey()) throw err;
    }
  }
  if (!hasGeminiKey()) return null;
  let data = buffer;
  let type = (mime || "audio/ogg").split(";")[0];
  if (await hasFfmpeg()) {
    // WhatsApp sesli mesajlari ogg/opus'tur; her yerde kabul edilen mp3'e cevrilir
    try {
      data = await runFfmpeg(["-i", "pipe:0", "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", "-f", "mp3", "pipe:1"], buffer);
      type = "audio/mp3";
    } catch {
      data = buffer;
    }
  }
  return geminiTranscribe(data, type);
}

/**
 * Metni WhatsApp sesli mesajina cevirir. Doner: { audio, seconds, waveform };
 * ses uretilemiyorsa (Gemini anahtari ya da ffmpeg yok) null.
 */
export async function synthesize(text) {
  const spoken = speechText(text);
  if (!spoken || !hasGeminiKey() || !(await hasFfmpeg())) return null;
  const voice = getSettings().voiceAssistant.voice;
  const speech = await geminiSpeak(spoken, VOICES[voice] ? voice : DEFAULT_VOICE);
  const input = speech.rate ? ["-f", "s16le", "-ar", String(speech.rate), "-ac", "1", "-i", "pipe:0"] : ["-i", "pipe:0"];
  const audio = await runFfmpeg([...input, "-c:a", "libopus", "-b:a", "32k", "-ar", "48000", "-ac", "1", "-f", "ogg", "pipe:1"], speech.data);
  const seconds = speech.rate ? Math.max(1, Math.round(speech.data.length / 2 / speech.rate)) : Math.max(1, Math.round(spoken.length / 15));
  return { audio, seconds, waveform: speech.rate ? waveformOf(speech.data) : new Uint8Array(64).fill(40) };
}
