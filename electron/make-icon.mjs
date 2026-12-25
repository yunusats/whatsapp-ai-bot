// Ikonlari uretir: electron/icon.png (256px), electron/icon.ico ve panel icin public/icon-192.png, icon-512.png.
// Harici bagimlilik yok.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SS = 3; // kenar yumusatma icin alt ornekleme

const inRoundRect = (x, y, x0, y0, x1, y1, r) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
const inCircle = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
const inTriangle = (x, y, [ax, ay], [bx, by], [cx, cy]) => {
  const d1 = (x - bx) * (ay - by) - (ax - bx) * (y - by);
  const d2 = (x - cx) * (by - cy) - (bx - cx) * (y - cy);
  const d3 = (x - ax) * (cy - ay) - (cx - ax) * (y - ay);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
};

// Renk: [r, g, b, a]
function sample(x, y) {
  if (!inRoundRect(x, y, 8, 8, 248, 248, 56)) return [0, 0, 0, 0];
  const bubble =
    inRoundRect(x, y, 52, 62, 204, 168, 34) || inTriangle(x, y, [78, 160], [118, 160], [72, 204]);
  if (bubble) {
    for (const cx of [92, 128, 164]) if (inCircle(x, y, cx, 115, 11)) return [15, 107, 79, 255];
    return [255, 253, 248, 255];
  }
  const t = y / 256; // ustten alta hafif gecis
  return [Math.round(24 - 9 * t), Math.round(140 - 40 * t), Math.round(102 - 28 * t), 255];
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return out;
}

function render(SIZE) {
const scale = 256 / SIZE;
const pixels = Buffer.alloc(SIZE * SIZE * 4);
for (let py = 0; py < SIZE; py++) {
  for (let px = 0; px < SIZE; px++) {
    const acc = [0, 0, 0, 0];
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const [r, g, b, a] = sample((px + (sx + 0.5) / SS) * scale, (py + (sy + 0.5) / SS) * scale);
        acc[0] += r * a;
        acc[1] += g * a;
        acc[2] += b * a;
        acc[3] += a;
      }
    }
    const i = (py * SIZE + px) * 4;
    if (acc[3] > 0) {
      pixels[i] = Math.round(acc[0] / acc[3]);
      pixels[i + 1] = Math.round(acc[1] / acc[3]);
      pixels[i + 2] = Math.round(acc[2] / acc[3]);
      pixels[i + 3] = Math.round(acc[3] / (SS * SS));
    }
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr.set([8, 6, 0, 0, 0], 8); // 8 bit, RGBA
const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y++) pixels.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
return Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
}

const png = render(256);

// ICO: tek girisli, PNG gomulu (256x256)
const ico = Buffer.alloc(22);
ico.writeUInt16LE(1, 2); // tur: ikon
ico.writeUInt16LE(1, 4); // giris sayisi
ico.writeUInt16LE(1, 10); // renk duzlemi
ico.writeUInt16LE(32, 12); // bit derinligi
ico.writeUInt32LE(png.length, 14);
ico.writeUInt32LE(22, 18);

fs.writeFileSync(path.join(here, "icon.png"), png);
fs.writeFileSync(path.join(here, "icon.ico"), Buffer.concat([ico, png]));
for (const size of [192, 512]) fs.writeFileSync(path.join(here, "..", "public", `icon-${size}.png`), render(size));
fs.writeFileSync(path.join(here, "..", "android", "app", "src", "main", "res", "mipmap-xxxhdpi", "ic_launcher.png"), render(192));
console.log(`icon.png (${png.length} bayt) ve icon.ico yazildi`);
