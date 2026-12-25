// Web sitesinden urun kontrolu: WooCommerce, Shopify veya genel (sayfa okuma) modu.
import * as cheerio from "cheerio";
import { getSettings } from "./store.js";

const UA = "Mozilla/5.0 (compatible; StoreAssistantBot/1.0)";
const TIMEOUT_MS = 12000;
const MAX_RESULTS = 8;

function siteBase() {
  let url = (getSettings().site.url || "").trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  return url.replace(/\/+$/, "");
}

async function httpGet(url, headers = {}) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json, text/html;q=0.9, */*;q=0.5", ...headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  return res;
}

const stripHtml = (html) =>
  cheerio.load(`<div>${html || ""}</div>`)("div").text().replace(/\s+/g, " ").trim();

const cut = (text, max) => (text.length > max ? text.slice(0, max) + "…" : text);

// ---------- WooCommerce ----------
async function searchWooCommerce(base, query) {
  const { wcKey, wcSecret } = getSettings().site;
  const q = encodeURIComponent(query);

  if (wcKey && wcSecret) {
    const auth = Buffer.from(`${wcKey}:${wcSecret}`).toString("base64");
    const res = await httpGet(`${base}/wp-json/wc/v3/products?search=${q}&per_page=${MAX_RESULTS}&status=publish`, {
      Authorization: `Basic ${auth}`,
    });
    const items = await res.json();
    return items.map((p) => ({
      ad: p.name,
      fiyat: p.price || null,
      normal_fiyat: p.on_sale ? p.regular_price : undefined,
      stokta: p.stock_status === "instock" || p.stock_status === "onbackorder",
      stok_durumu: p.stock_status,
      stok_adedi: p.stock_quantity ?? undefined,
      secenekler: (p.attributes || []).map((a) => `${a.name}: ${(a.options || []).join(", ")}`),
      aciklama: cut(stripHtml(p.short_description), 300) || undefined,
      link: p.permalink,
    }));
  }

  // API anahtari yoksa herkese acik Store API
  const res = await httpGet(`${base}/wp-json/wc/store/v1/products?search=${q}&per_page=${MAX_RESULTS}`);
  const items = await res.json();
  return items.map((p) => {
    const pr = p.prices || {};
    const div = 10 ** (pr.currency_minor_unit ?? 2);
    const money = (v) => (v ? `${(Number(v) / div).toFixed(pr.currency_minor_unit ?? 2)} ${pr.currency_code || ""}`.trim() : null);
    return {
      ad: p.name,
      fiyat: money(pr.price),
      normal_fiyat: p.on_sale ? money(pr.regular_price) : undefined,
      stokta: p.is_in_stock,
      kalan_az_stok: p.low_stock_remaining ?? undefined,
      secenekler: (p.attributes || []).map((a) => `${a.name}: ${(a.terms || []).map((t) => t.name).join(", ")}`),
      aciklama: cut(stripHtml(p.short_description), 300) || undefined,
      link: p.permalink,
    };
  });
}

// ---------- Shopify ----------
async function shopifyVariants(base, handle) {
  try {
    const res = await httpGet(`${base}/products/${encodeURIComponent(handle)}.js`);
    const p = await res.json();
    return (p.variants || []).slice(0, 20).map((v) => ({
      secenek: v.title,
      fiyat: (Number(v.price) / 100).toFixed(2),
      stokta: v.available,
    }));
  } catch {
    return undefined;
  }
}

async function searchShopify(base, query) {
  const q = encodeURIComponent(query);
  try {
    const res = await httpGet(
      `${base}/search/suggest.json?q=${q}&resources[type]=product&resources[limit]=${MAX_RESULTS}`,
    );
    const data = await res.json();
    const products = data?.resources?.results?.products || [];
    return await Promise.all(
      products.map(async (p, i) => ({
        ad: p.title,
        fiyat: p.price ?? null,
        stokta: p.available,
        varyantlar: i < 4 && p.handle ? await shopifyVariants(base, p.handle) : undefined,
        link: p.url ? new URL(p.url, base).href.split("?")[0] : undefined,
      })),
    );
  } catch {
    // Arama onerisi kapaliysa urun listesinden filtrele
    const res = await httpGet(`${base}/products.json?limit=250`);
    const data = await res.json();
    const words = query.toLocaleLowerCase("tr").split(/\s+/).filter(Boolean);
    return (data.products || [])
      .filter((p) => {
        const hay = `${p.title} ${p.product_type} ${(p.tags || []).join(" ")}`.toLocaleLowerCase("tr");
        return words.every((w) => hay.includes(w));
      })
      .slice(0, MAX_RESULTS)
      .map((p) => ({
        ad: p.title,
        fiyat: p.variants?.[0]?.price ?? null,
        stokta: (p.variants || []).some((v) => v.available),
        varyantlar: (p.variants || []).slice(0, 20).map((v) => ({ secenek: v.title, fiyat: v.price, stokta: v.available })),
        link: `${base}/products/${p.handle}`,
      }));
  }
}

// ---------- Genel: sayfayi oku ----------
function jsonLdProducts($) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    const type = [].concat(node["@type"] || []);
    if (type.includes("Product")) {
      const offer = [].concat(node.offers || [])[0] || {};
      out.push({
        ad: node.name,
        fiyat: offer.price ?? offer.lowPrice ?? null,
        para_birimi: offer.priceCurrency,
        stokta: offer.availability ? /InStock|LimitedAvailability|PreOrder/i.test(offer.availability) : undefined,
        aciklama: node.description ? cut(stripHtml(String(node.description)), 300) : undefined,
        link: node.url || offer.url,
      });
    }
    if (node["@graph"]) visit(node["@graph"]);
    if (node.itemListElement) visit(node.itemListElement);
    if (node.item) visit(node.item);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      visit(JSON.parse($(el).text()));
    } catch {
      /* bozuk JSON-LD: atla */
    }
  });
  return out;
}

function extractPage(html, pageUrl, textLimit = 5000) {
  const $ = cheerio.load(html);
  const products = jsonLdProducts($);
  const title = $("title").first().text().trim();
  $("script, style, noscript, svg, iframe, header, footer, nav, form, template").remove();
  const root = $("main").length ? $("main").first() : $("body");
  const host = new URL(pageUrl).host;
  const links = [];
  const seen = new Set();
  root.find("a[href]").each((_, el) => {
    if (links.length >= 40) return false;
    const text = $(el).text().replace(/\s+/g, " ").trim();
    let href;
    try {
      href = new URL($(el).attr("href"), pageUrl);
    } catch {
      return;
    }
    if (href.host !== host || text.length < 4 || seen.has(href.pathname)) return;
    seen.add(href.pathname);
    links.push({ metin: cut(text, 90), link: href.origin + href.pathname });
  });
  const text = cut(root.text().replace(/\s+/g, " ").trim(), textLimit);
  return { sayfa: pageUrl, baslik: title, urunler: products.length ? products.slice(0, 12) : undefined, metin: text, linkler: links };
}

async function searchGeneric(base, query) {
  const q = encodeURIComponent(query);
  const custom = (getSettings().site.searchUrl || "").trim();
  const candidates = custom
    ? [custom.replace("{q}", q)]
    : [`${base}/?s=${q}&post_type=product`, `${base}/search?q=${q}`, `${base}/arama?q=${q}`];
  const words = query.toLocaleLowerCase("tr").split(/\s+/).filter((w) => w.length > 2);

  let firstOk = null;
  let lastError = null;
  for (const url of candidates) {
    try {
      const res = await httpGet(url);
      const page = extractPage(await res.text(), res.url || url);
      const hay = `${page.metin} ${JSON.stringify(page.urunler || [])}`.toLocaleLowerCase("tr");
      if (!words.length || words.some((w) => hay.includes(w))) return page;
      firstOk ||= page;
    } catch (err) {
      lastError = err;
    }
  }
  if (firstOk) return { uyari: "Aranan kelime sayfada geçmiyor; ürün bulunamamış olabilir.", ...firstOk };
  throw lastError || new Error("Site aramasına ulaşılamadı");
}

// ---------- Disari acilan fonksiyonlar ----------
export async function searchProducts(query) {
  const { type } = getSettings().site;
  const base = siteBase();
  if (type === "none" || !base) {
    return JSON.stringify({
      sonuc: "Web sitesi bağlantısı ayarlı değil. Yalnızca işletme bilgilerinde yazanlara göre cevap ver; emin değilsen yetkiliye aktar.",
    });
  }
  if (type === "generic") return JSON.stringify(await searchGeneric(base, query));
  const items = type === "shopify" ? await searchShopify(base, query) : await searchWooCommerce(base, query);
  return JSON.stringify(
    items.length ? { arama: query, urunler: items } : { arama: query, urunler: [], sonuc: "Bu aramayla eşleşen ürün bulunamadı." },
  );
}

export async function readPage(url) {
  const base = siteBase();
  if (!base) throw new Error("Web sitesi ayarlı değil");
  const target = new URL(url, base);
  const siteHost = new URL(base).host.replace(/^www\./, "");
  if (target.host.replace(/^www\./, "") !== siteHost) {
    throw new Error("Yalnızca işletmenin kendi sitesindeki sayfalar okunabilir");
  }
  const res = await httpGet(target.href);
  return JSON.stringify(extractPage(await res.text(), res.url || target.href, 6000));
}
