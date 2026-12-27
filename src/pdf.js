// Bagimliliksiz PDF uretimi (A4). Yazi tipi gomulmez: Helvetica, Turkce harfler kodlama tablosuyla (Latin-5) verilir.
const PAGE_W = 595.28;
const PAGE_H = 841.89;

// Helvetica harf genislikleri (1000 birimde), 32-126
const ASCII_W = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556,
  556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const EXTRA_W = { ç: 500, Ç: 722, ğ: 556, Ğ: 778, ı: 278, İ: 278, ö: 556, Ö: 778, ş: 500, Ş: 667, ü: 556, Ü: 722, "•": 350, "–": 556, "—": 1000, "’": 222, "‘": 222, "“": 333, "”": 333, "…": 1000, "€": 556 };
// Latin-5 (cp1254) kodlari: Latin-1 ile ayni olanlar disindakiler
const CODES = { Ğ: 0xd0, İ: 0xdd, Ş: 0xde, ğ: 0xf0, ı: 0xfd, ş: 0xfe, "€": 0x80, "…": 0x85, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97 };
const REPLACE = { "₺": "TL", "\u00a0": " ", "\t": " ", "✓": "+", "×": "x" };

const normalize = (text) => String(text ?? "").replace(/[₺\u00a0\t✓×]/g, (ch) => REPLACE[ch]).replace(/[\r\n]+/g, " ");
const codeOf = (ch) => {
  if (Object.hasOwn(CODES, ch)) return CODES[ch];
  const c = ch.codePointAt(0);
  if (c >= 32 && c <= 126) return c;
  if (c >= 0xa1 && c <= 0xff && ![0xd0, 0xdd, 0xde, 0xf0, 0xfd, 0xfe].includes(c)) return c;
  return 63; // "?"
};
const hex = (text) => [...normalize(text)].map((ch) => codeOf(ch).toString(16).padStart(2, "0")).join("");

export function textWidth(text, size, bold = false) {
  let w = 0;
  for (const ch of normalize(text)) {
    const c = ch.codePointAt(0);
    w += c >= 32 && c <= 126 ? ASCII_W[c - 32] : EXTRA_W[ch] ?? 556;
  }
  return (w * size * (bold ? 1.05 : 1)) / 1000;
}

/** Metni verilen genislige sigacak satirlara boler. */
export function wrapText(text, size, maxWidth, bold = false) {
  const lines = [];
  let line = "";
  for (const word of normalize(text).split(" ").filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, size, bold) <= maxWidth || !line) line = next;
    else {
      lines.push(line);
      line = word;
    }
    // Tek basina sigmayan cok uzun kelime harf harf bolunur
    while (textWidth(line, size, bold) > maxWidth && line.length > 1) {
      let cut = line.length - 1;
      while (cut > 1 && textWidth(line.slice(0, cut), size, bold) > maxWidth) cut--;
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
  }
  if (line) lines.push(line);
  return lines;
}

const n = (v) => Number(v.toFixed(2));

export class Pdf {
  constructor() {
    this.pages = [];
    this.addPage();
  }
  addPage() {
    this.ops = [];
    this.pages.push(this.ops);
  }
  /** Sol ust kose (0,0). align: left | right | center */
  text(x, y, value, { size = 10, bold = false, align = "left", gray = 0 } = {}) {
    const str = normalize(value);
    if (!str) return;
    const w = textWidth(str, size, bold);
    const left = align === "right" ? x - w : align === "center" ? x - w / 2 : x;
    this.ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${gray} g ${n(left)} ${n(PAGE_H - y)} Td <${hex(str)}> Tj ET`);
  }
  line(x1, y1, x2, y2, { width = 0.6, gray = 0.75 } = {}) {
    this.ops.push(`${width} w ${gray} G ${n(x1)} ${n(PAGE_H - y1)} m ${n(x2)} ${n(PAGE_H - y2)} l S`);
  }
  rect(x, y, w, h, gray = 0.95) {
    this.ops.push(`${gray} g ${n(x)} ${n(PAGE_H - y - h)} ${n(w)} ${n(h)} re f`);
  }
  build() {
    const enc = "<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [208 /Gbreve 221 /Idotaccent /Scedilla 240 /gbreve 253 /dotlessi /scedilla] >>";
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "", // sayfa listesi asagida doldurulur
      `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding ${enc} >>`,
      `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding ${enc} >>`,
    ];
    const kids = [];
    for (const ops of this.pages) {
      const stream = ops.join("\n");
      const contentNo = objects.length + 2;
      kids.push(`${objects.length + 1} 0 R`);
      objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentNo} 0 R >>`);
      objects.push(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    }
    objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
    let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
    const offsets = [];
    objects.forEach((body, i) => {
      offsets.push(Buffer.byteLength(out, "latin1"));
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}

const tl = (value) => `${new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)} TL`;
const dateText = (ms) => new Date(ms).toLocaleDateString("tr-TR", { day: "2-digit", month: "2-digit", year: "numeric" });

/**
 * Fiyat teklifi / proforma. quote: { no, createdAt, validUntil, customerName, phone, items: [{ name, qty, unit, total }], total, note }
 * info: { business, contact, footer }
 */
export function quotePdf(quote, info = {}) {
  const pdf = new Pdf();
  const L = 48;
  const R = PAGE_W - 48;
  const COL = { no: L + 6, name: L + 30, qty: R - 190, unit: R - 96, total: R - 6 };
  const nameWidth = COL.qty - 40 - COL.name;
  let y = 60;

  const tableHead = () => {
    pdf.rect(L, y, R - L, 22, 0.93);
    pdf.text(COL.no, y + 15, "#", { size: 9, bold: true });
    pdf.text(COL.name, y + 15, "Ürün", { size: 9, bold: true });
    pdf.text(COL.qty, y + 15, "Adet", { size: 9, bold: true, align: "right" });
    pdf.text(COL.unit, y + 15, "Birim fiyat", { size: 9, bold: true, align: "right" });
    pdf.text(COL.total, y + 15, "Tutar", { size: 9, bold: true, align: "right" });
    y += 22;
  };
  const room = (need) => {
    if (y + need <= PAGE_H - 70) return;
    pdf.addPage();
    y = 56;
    tableHead();
  };

  pdf.text(L, y, info.business || "Fiyat teklifi", { size: 18, bold: true });
  pdf.text(R, y - 4, "Fiyat Teklifi", { size: 13, bold: true, align: "right" });
  y += 16;
  if (info.contact) pdf.text(L, y, info.contact, { size: 9, gray: 0.35 });
  pdf.text(R, y, `No: ${quote.no}`, { size: 9, align: "right", gray: 0.35 });
  y += 13;
  pdf.text(R, y, `Tarih: ${dateText(quote.createdAt)}`, { size: 9, align: "right", gray: 0.35 });
  y += 13;
  pdf.text(R, y, `Geçerlilik: ${dateText(quote.validUntil)}`, { size: 9, align: "right", gray: 0.35 });
  y += 14;
  pdf.line(L, y, R, y, { width: 1, gray: 0.2 });
  y += 22;

  if (quote.customerName || quote.phone) {
    pdf.text(L, y, "Sayın", { size: 9, gray: 0.35 });
    y += 15;
    if (quote.customerName) {
      pdf.text(L, y, quote.customerName, { size: 12, bold: true });
      y += 15;
    }
    if (quote.phone) {
      pdf.text(L, y, `+${quote.phone}`, { size: 9, gray: 0.35 });
      y += 13;
    }
    y += 12;
  }

  tableHead();
  quote.items.forEach((item, index) => {
    const lines = wrapText(item.name, 10, nameWidth).slice(0, 4);
    const height = 10 + lines.length * 13;
    room(height);
    lines.forEach((line, i) => pdf.text(COL.name, y + 16 + i * 13, line, { size: 10 }));
    pdf.text(COL.no, y + 16, String(index + 1), { size: 10, gray: 0.35 });
    pdf.text(COL.qty, y + 16, String(item.qty), { size: 10, align: "right" });
    pdf.text(COL.unit, y + 16, tl(item.unit), { size: 10, align: "right" });
    pdf.text(COL.total, y + 16, tl(item.total), { size: 10, align: "right" });
    y += height;
    pdf.line(L, y, R, y);
  });

  room(60);
  y += 10;
  pdf.rect(R - 230, y, 230, 28, 0.93);
  pdf.text(R - 220, y + 18, "Toplam", { size: 11, bold: true });
  pdf.text(COL.total, y + 18, tl(quote.total), { size: 12, bold: true, align: "right" });
  y += 48;

  const notes = [quote.note, info.footer].filter(Boolean);
  for (const note of notes) {
    for (const line of wrapText(note, 9.5, R - L)) {
      room(14);
      pdf.text(L, y, line, { size: 9.5, gray: 0.25 });
      y += 13;
    }
    y += 4;
  }
  pdf.text(L, PAGE_H - 40, "Bu belge bilgi amaçlı fiyat teklifidir; fatura yerine geçmez.", { size: 8, gray: 0.5 });
  return pdf.build();
}
