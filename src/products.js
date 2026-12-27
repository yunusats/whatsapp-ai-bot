// Web sitesinden urun kontrolu: WooCommerce, Shopify veya genel (sayfa okuma) modu.
import dns from "node:dns/promises";
import net from "node:net";
import * as cheerio from "cheerio";
import { getSettings } from "./store.js";
import { searchPriceList, getPriceList } from "./pricelist.js";

const UA = "Mozilla/5.0 (compatible; StoreAssistantBot/1.0)";
const TIMEOUT_MS = 12000;
const MAX_RESULTS = 8;

function siteBase() {
  let url = (getSettings().site.url || "").trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  return url.replace(/\/+$/, "");
}

const MAX_BODY_BYTES = 2 * 1024 * 1024; // sayfa ve arama cevaplari
const MAX_DOWNLOAD_BYTES = 6 * 1024 * 1024; // gorseller
const MAX_REDIRECTS = 4;

/** Herkese acik bir adresten metin okur (doviz kuru gibi kucuk veri kaynaklari icin). */
export const fetchText = async (url, headers = {}) => (await httpGet(url, headers)).text();

/** Yerel ya da ozel ag adresi mi? (bot uzerinden sunucunun ic agina istek atilmasini onlemek icin) */
export function isPrivateAddress(ip) {
  const v = String(ip || "").toLowerCase();
  if (net.isIPv4(v)) {
    const [a, b] = v.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (!net.isIPv6(v)) return true;
  if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7)); // IPv4 eslenmis adres (onaltilik yazim ozel sayilir)
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}

/** Adres http/https olmali ve herkese acik bir sunucuya gitmeli. ALLOW_PRIVATE_FETCH=1 yalnizca testlerde kullanilir. */
export async function assertPublicUrl(url) {
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Yalnızca http/https adresleri okunabilir");
  if (process.env.ALLOW_PRIVATE_FETCH === "1") return u;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) throw new Error("Bu adres okunamaz (yerel ağ adresi)");
  return u;
}

async function readLimited(res, max) {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error("Sayfa çok büyük");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Guvenli GET: her yonlendirme adimi yeniden denetlenir (yerel ag adresi, protokol), govde boyutu sinirlidir.
 * sameHost: yonlendirme baska bir siteye gidiyorsa reddedilir (yalnizca tek bir sitenin okunmasina izin verilen yerler icin).
 */
async function httpGet(url, headers = {}, { sameHost = false } = {}) {
  const bare = (u) => u.host.replace(/^www\./, "");
  let current = String(url);
  const firstHost = bare(new URL(current));
  const firstOrigin = new URL(current).origin;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const target = await assertPublicUrl(current);
    if (sameHost && bare(target) !== firstHost) throw new Error("Sayfa başka bir siteye yönlendiriyor");
    // Site anahtarlari (Authorization vb.) yalnizca ilk adresin sunucusuna gider; baska sunucuya yonlenirse gonderilmez
    const extra = target.origin === firstOrigin ? headers : {};
    const res = await fetch(current, {
      headers: { "User-Agent": UA, Accept: "application/json, text/html;q=0.9, */*;q=0.5", ...extra },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "manual",
    });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (location) {
      await res.body?.cancel().catch(() => {});
      current = new URL(location, current).href;
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} (${current})`);
    return {
      ok: true,
      status: res.status,
      url: current,
      headers: res.headers,
      text: async () => (await readLimited(res, MAX_BODY_BYTES)).toString("utf8"),
      json: async () => JSON.parse((await readLimited(res, MAX_BODY_BYTES)).toString("utf8")),
      arrayBuffer: () => readLimited(res, MAX_DOWNLOAD_BYTES),
    };
  }
  throw new Error("Çok fazla yönlendirme");
}

// Arama sonuclarinda gorulen urun gorselleri: bot yalnizca bunlari (veya kendi sitesindekileri) gonderebilir.
const knownImages = new Set();
function rememberImage(url) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return undefined;
  knownImages.add(url);
  if (knownImages.size > 3000) knownImages.delete(knownImages.values().next().value);
  return url;
}

const stripHtml = (html) =>
  cheerio.load(`<div>${html || ""}</div>`)("div").text().replace(/\s+/g, " ").trim();

function absoluteUrl(url, base) {
  if (!url || typeof url !== "string") return undefined;
  try {
    return new URL(url.startsWith("//") ? "https:" + url : url, base).href;
  } catch {
    return undefined;
  }
}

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
      urun_id: p.id,
      ad: p.name,
      fiyat: p.price || null,
      normal_fiyat: p.on_sale ? p.regular_price : undefined,
      stokta: p.stock_status === "instock" || p.stock_status === "onbackorder",
      stok_durumu: p.stock_status,
      stok_adedi: p.stock_quantity ?? undefined,
      secenekler: (p.attributes || []).map((a) => `${a.name}: ${(a.options || []).join(", ")}`),
      aciklama: cut(stripHtml(p.short_description), 300) || undefined,
      link: p.permalink,
      gorsel: rememberImage(p.images?.[0]?.src),
    }));
  }

  return wooStoreSearch(base, query);
}

/** Herkese acik WooCommerce Store API (anahtar gonderilmez). */
async function wooStoreSearch(base, query) {
  const res = await httpGet(`${base}/wp-json/wc/store/v1/products?search=${encodeURIComponent(query)}&per_page=${MAX_RESULTS}`);
  const items = await res.json();
  return items.map((p) => {
    const pr = p.prices || {};
    const div = 10 ** (pr.currency_minor_unit ?? 2);
    const money = (v) => (v ? `${(Number(v) / div).toFixed(pr.currency_minor_unit ?? 2)} ${pr.currency_code || ""}`.trim() : null);
    return {
      urun_id: p.id,
      ad: p.name,
      fiyat: money(pr.price),
      normal_fiyat: p.on_sale ? money(pr.regular_price) : undefined,
      stokta: p.is_in_stock,
      kalan_az_stok: p.low_stock_remaining ?? undefined,
      secenekler: (p.attributes || []).map((a) => `${a.name}: ${(a.terms || []).map((t) => t.name).join(", ")}`),
      aciklama: cut(stripHtml(p.short_description), 300) || undefined,
      link: p.permalink,
      gorsel: rememberImage(p.images?.[0]?.src),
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
        gorsel: rememberImage(absoluteUrl(p.featured_image?.url || p.image, base)),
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
        gorsel: rememberImage(p.images?.[0]?.src),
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
        gorsel: rememberImage([].concat(node.image || [])
          .map((img) => (typeof img === "string" ? img : img?.url))
          .find(Boolean)),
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
  const ogImage = rememberImage(absoluteUrl($('meta[property="og:image"]').attr("content"), pageUrl));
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
  return {
    sayfa: pageUrl,
    baslik: title,
    sayfa_gorseli: ogImage,
    urunler: products.length ? products.slice(0, 12) : undefined,
    metin: text,
    linkler: links,
  };
}

async function searchGeneric(base, query, custom = (getSettings().site.searchUrl || "").trim()) {
  const q = encodeURIComponent(query);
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
// Ayni soru kisa surede yeniden gelirse siteye tekrar gidilmez (cevap hizlanir, site yorulmaz).
const SEARCH_CACHE_MS = process.env.SEARCH_CACHE_MS !== undefined ? Number(process.env.SEARCH_CACHE_MS) || 0 : 60 * 1000;
const siteCache = new Map(); // "tur|site|sorgu" -> { ts, value }
export const clearSearchCache = () => siteCache.clear();
async function siteSearch(type, base, query, fresh) {
  const key = `${type}|${base}|${String(query).toLocaleLowerCase("tr").replace(/\s+/g, " ").trim()}`;
  const hit = siteCache.get(key);
  if (!fresh && hit && Date.now() - hit.ts < SEARCH_CACHE_MS) return structuredClone(hit.value);
  const value = type === "generic" ? await searchGeneric(base, query) : type === "shopify" ? await searchShopify(base, query) : await searchWooCommerce(base, query);
  if (SEARCH_CACHE_MS > 0) {
    siteCache.set(key, { ts: Date.now(), value: structuredClone(value) });
    if (siteCache.size > 200) siteCache.delete(siteCache.keys().next().value);
  }
  return value;
}

/** Urun arar. fresh: true ise onbellek kullanilmaz (stok kontrolu ve paneldeki deneme icin). */
export async function searchProducts(query, { fresh = false } = {}) {
  const { type } = getSettings().site;
  const base = siteBase();
  // Elle girilen fiyat listesi: site yoksa tek kaynak, varsa site sonucuna eklenir
  const listed = searchPriceList(query);
  if (type === "none" || !base) {
    if (listed.length) return JSON.stringify({ arama: query, urunler: listed });
    if (getPriceList().items.length) return JSON.stringify({ arama: query, urunler: [], sonuc: "Bu aramayla fiyat listesinde eşleşen ürün bulunamadı." });
    return JSON.stringify({
      sonuc: "Web sitesi bağlantısı ayarlı değil. Yalnızca işletme bilgilerinde yazanlara göre cevap ver; emin değilsen yetkiliye aktar.",
    });
  }
  try {
    if (type === "generic") {
      const page = await siteSearch(type, base, query, fresh);
      return JSON.stringify(listed.length ? { ...page, urunler: [...(page.urunler || []), ...listed] } : page);
    }
    const found = await siteSearch(type, base, query, fresh);
    const names = new Set(found.map((p) => String(p.ad || "").toLocaleLowerCase("tr")));
    const items = [...found, ...listed.filter((p) => !names.has(p.ad.toLocaleLowerCase("tr")))];
    return JSON.stringify(
      items.length ? { arama: query, urunler: items } : { arama: query, urunler: [], sonuc: "Bu aramayla eşleşen ürün bulunamadı." },
    );
  } catch (err) {
    // Site o an acilmiyorsa fiyat listesindeki sonuc yine de verilir
    if (listed.length) return JSON.stringify({ arama: query, urunler: listed, uyari: "Siteye ulaşılamadı; sonuçlar fiyat listesinden." });
    throw err;
  }
}

export async function readPage(url) {
  const base = siteBase();
  if (!base) throw new Error("Web sitesi ayarlı değil");
  const target = new URL(url, base);
  const siteHost = new URL(base).host.replace(/^www\./, "");
  if (target.host.replace(/^www\./, "") !== siteHost) {
    throw new Error("Yalnızca işletmenin kendi sitesindeki sayfalar okunabilir");
  }
  const res = await httpGet(target.href, {}, { sameHost: true });
  return JSON.stringify(extractPage(await res.text(), res.url || target.href, 6000));
}

// ---------- Rakip siteler (isletme sahibinin ayarlara yazdigi adresler) ----------
export function competitorSites() {
  const out = [];
  for (const entry of String(getSettings().competitors || "").split(/[\s,;]+/)) {
    if (!entry.trim()) continue;
    try {
      const url = new URL(/^https?:\/\//i.test(entry) ? entry : `https://${entry}`);
      if (url.hostname.includes(".") && !out.includes(url.origin)) out.push(url.origin);
    } catch {
      /* gecersiz adres: atla */
    }
  }
  return out.slice(0, 5);
}

const siteKinds = new Map(); // rakip site -> "woo" | "shopify" | "generic" (ilk aramada ogrenilir)

/** Tek bir rakip sitede urun arar. Kendi sitenin API anahtarlari asla gonderilmez. */
async function searchCompetitorSite(base, query) {
  const slim = (items) => items.slice(0, 6).map((p) => ({ ad: p.ad, fiyat: p.fiyat, para_birimi: p.para_birimi, normal_fiyat: p.normal_fiyat, stokta: p.stokta, link: p.link }));
  const attempts = {
    woo: async () => slim(await wooStoreSearch(base, query)),
    shopify: async () => slim(await searchShopify(base, query)),
    generic: async () => {
      const page = await searchGeneric(base, query, "");
      if (page.urunler?.length) return slim(page.urunler);
      return { uyari: page.uyari, sayfa: page.sayfa, metin: cut(page.metin || "", 1200) };
    },
  };
  const known = siteKinds.get(base);
  for (const kind of known ? [known] : ["woo", "shopify", "generic"]) {
    try {
      const found = await attempts[kind]();
      if (Array.isArray(found) && !found.length && kind !== "generic" && !known) {
        siteKinds.set(base, kind); // site bu turde ama urun yok
        return [];
      }
      siteKinds.set(base, kind);
      return found;
    } catch (err) {
      if (known || kind === "generic") throw err;
    }
  }
  return [];
}

/** Ayarlardaki butun rakip sitelerde arar. Doner: [{ site, urunler | sayfa_metni | hata }] */
export async function searchCompetitors(query) {
  const sites = competitorSites();
  return Promise.all(
    sites.map(async (base) => {
      const site = new URL(base).host.replace(/^www\./, "");
      try {
        const found = await searchCompetitorSite(base, query);
        if (Array.isArray(found)) return found.length ? { site, urunler: found } : { site, sonuc: "Bu sitede eşleşen ürün bulunamadı." };
        return { site, uyari: found.uyari, sayfa: found.sayfa, sayfa_metni: found.metin };
      } catch (err) {
        return { site, hata: `Siteye ulaşılamadı ya da arama okunamadı: ${String(err?.message || err).slice(0, 120)}` };
      }
    }),
  );
}

/** Rakip sitenin bir sayfasini (ana sayfa, kampanya sayfasi) okur; yalnizca ayarlardaki rakip siteler. */
export async function readCompetitorPage(url) {
  const sites = competitorSites();
  let target;
  try {
    target = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
  } catch {
    throw new Error("Geçersiz adres");
  }
  const host = target.host.replace(/^www\./, "");
  if (!sites.some((base) => new URL(base).host.replace(/^www\./, "") === host)) {
    throw new Error("Yalnızca Ayarlar'a yazılmış rakip sitelerin sayfaları okunabilir");
  }
  const res = await httpGet(target.href, {}, { sameHost: true });
  return extractPage(await res.text(), res.url || target.href, 4000);
}

// ---------- Urun gorseli indirme (WhatsApp'tan gondermek icin) ----------
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export async function fetchProductImage(url) {
  const base = siteBase();
  let target;
  try {
    target = new URL(url, base || undefined);
  } catch {
    throw new Error("Geçersiz görsel adresi");
  }
  const sameSite = base && target.host.replace(/^www\./, "") === new URL(base).host.replace(/^www\./, "");
  if (!sameSite && !knownImages.has(target.href) && !knownImages.has(url)) {
    throw new Error("Yalnızca ürün aramasında dönen görseller gönderilebilir");
  }
  const res = await httpGet(target.href, { Accept: "image/jpeg, image/png;q=0.9, */*;q=0.1" });
  const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mime !== "image/jpeg" && mime !== "image/png") {
    throw new Error(`Bu görsel biçimi (${mime || "bilinmiyor"}) WhatsApp'tan gönderilemiyor; bunun yerine ürün linkini paylaş`);
  }
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > MAX_IMAGE_BYTES) throw new Error("Görsel çok büyük; ürün linkini paylaş");
  return { data, mime, url: target.href };
}

// ---------- WooCommerce siparis islemleri (API anahtari gerekir) ----------
function wooAuth() {
  const { type, wcKey, wcSecret } = getSettings().site;
  const base = siteBase();
  if (type !== "woocommerce" || !base || !wcKey || !wcSecret) return null;
  return { base, headers: { Authorization: `Basic ${Buffer.from(`${wcKey}:${wcSecret}`).toString("base64")}` } };
}

export const canUseSiteOrders = () => Boolean(wooAuth());

/** Bot'un aldigi siparisi WooCommerce'te de olusturur. Doner: { id, number } */
export async function createSiteOrder(order) {
  const woo = wooAuth();
  if (!woo) throw new Error("WooCommerce API anahtarı ayarlı değil");
  const withId = order.items.filter((i) => i.productId);
  const withoutId = order.items.filter((i) => !i.productId);
  const [firstName, ...rest] = String(order.customerName || "").trim().split(/\s+/);
  const address = { first_name: firstName || "", last_name: rest.join(" "), address_1: order.address || "", phone: order.phone || "" };
  const notes = [
    `WhatsApp botu kaydı #${order.no}`,
    order.note,
    withoutId.length ? `Listede olmayan kalemler: ${withoutId.map((i) => `${i.qty} x ${i.name}`).join(", ")}` : "",
  ].filter(Boolean);
  const res = await fetch(`${woo.base}/wp-json/wc/v3/orders`, {
    method: "POST",
    headers: { ...woo.headers, "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({
      status: "on-hold",
      set_paid: false,
      payment_method_title: order.payment || "WhatsApp siparişi",
      billing: address,
      shipping: { first_name: address.first_name, last_name: address.last_name, address_1: address.address_1 },
      line_items: withId.map((i) => ({
        product_id: i.productId,
        ...(i.variationId ? { variation_id: i.variationId } : {}),
        quantity: i.qty,
      })),
      customer_note: notes.join(" | "),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`WooCommerce siparişi oluşturulamadı (HTTP ${res.status})`);
  const created = await res.json();
  return { id: created.id, number: String(created.number ?? created.id) };
}

/** WooCommerce'teki bir siparisin durumunu okur (dogrulama icin telefon bilgisiyle birlikte). */
export async function getSiteOrder(id) {
  const woo = wooAuth();
  if (!woo) return null;
  const res = await fetch(`${woo.base}/wp-json/wc/v3/orders/${encodeURIComponent(id)}`, {
    headers: { ...woo.headers, "User-Agent": UA },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const o = await res.json();
  const tracking = (o.meta_data || [])
    .filter((m) => /track|takip|kargo/i.test(String(m.key)) && typeof m.value === "string" && m.value)
    .map((m) => m.value)
    .join(", ");
  return {
    id: o.id,
    number: String(o.number ?? o.id),
    status: o.status,
    total: `${o.total} ${o.currency || ""}`.trim(),
    createdAt: o.date_created,
    phone: o.billing?.phone || "",
    items: (o.line_items || []).map((i) => `${i.quantity} x ${i.name}`),
    tracking,
  };
}
