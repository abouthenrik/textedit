// Hämtar en webbsida och plockar ut artikelns rena text, som läsläget i mobilen.
// Bara inloggade användare av appen får använda den (Supabase-token krävs).
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = process.env.VITE_SUPABASE_ANON_KEY;

// Inloggning hos tidningar som Henrik betalar för: cookie-raden från en inloggad webbläsare,
// sparad som hemlig miljövariabel i Vercel. Skickas bara till tidningens egen adress.
const SITE_COOKIES = [{ host: "dn.se", cookie: process.env.DN_COOKIE }];
const cookieFor = (host) =>
  SITE_COOKIES.find((c) => c.cookie && (host === c.host || host.endsWith(`.${c.host}`)))?.cookie;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

async function signedIn(request) {
  const auth = request.headers.get("authorization");
  if (!auth || !SUPABASE_URL || !SUPABASE_KEY) return false;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { authorization: auth, apikey: SUPABASE_KEY } });
  return res.ok;
}

// Stoppa adresser till interna nät (localhost, 10.x, 192.168.x osv).
function blockedHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return h.includes(":");
  return false;
}

function decode(buf, contentType) {
  const bytes = new Uint8Array(buf);
  let charset = /charset=([\w-]+)/i.exec(contentType || "")?.[1];
  if (!charset) {
    const head = new TextDecoder("latin1").decode(bytes.slice(0, 4096));
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

const clean = (s) => s.replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").trim();

// Artikelns HTML -> text med tom rad mellan stycken, rubriker och listpunkter.
function htmlToText(html) {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  // Bildtexter, faktarutor och tabeller hör inte till den löpande texten.
  for (const el of document.querySelectorAll("figure,figcaption,table,aside,nav,style,script,sup.reference")) el.remove();
  const sel = "h1,h2,h3,h4,h5,h6,p,li,blockquote,pre";
  const parts = [];
  for (const el of document.querySelectorAll(sel)) {
    if (el.parentElement?.closest(sel)) continue;
    let t = clean(el.textContent || "");
    if (!t) continue;
    if (el.tagName === "LI") t = `– ${t}`;
    parts.push(t);
  }
  const text = parts.join("\n\n");
  return text || clean(document.body.textContent || "");
}

export async function POST(request) {
  if (!(await signedIn(request))) return json({ error: "Logga in först" }, 401);
  let url;
  let body;
  try {
    body = await request.json();
    url = new URL(String(body.url || "").trim());
  } catch {
    return json({ error: "Det där ser inte ut som en webbadress" }, 400);
  }
  if (!/^https?:$/.test(url.protocol)) return json({ error: "Den adressen går inte att hämta" }, 400);

  // Sidan som den syns i din egen inloggade webbläsare (bokmärket "Till txt") – inget behöver hämtas.
  if (typeof body.html === "string" && body.html) return extract(body.html, url.href, url);

  if (blockedHost(url.hostname)) return json({ error: "Den adressen går inte att hämta" }, 400);

  // Först som en vanlig mobilwebbläsare; vissa sidor stoppar det från servrar, då ett andra försök med ärligt namn.
  const agents = [
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
    "Mozilla/5.0 (compatible; txt-lasläge/1.0)",
  ];
  // Med inloggning följs omdirigeringar bara inom tidningens egen adress, så inloggningen aldrig skickas vidare.
  const get = async (target, ua) => {
    for (let hop = 0; hop < 5; hop++) {
      const cookie = cookieFor(target.hostname);
      const r = await fetch(target, {
        redirect: cookie ? "manual" : "follow",
        signal: AbortSignal.timeout(12000),
        headers: {
          "user-agent": ua,
          accept: "text/html,application/xhtml+xml",
          "accept-language": "sv-SE,sv;q=0.9,en;q=0.8",
          ...(cookie ? { cookie } : {}),
        },
      });
      const loc = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
      if (!loc) return r;
      target = new URL(loc, target);
    }
    throw new Error("för många omdirigeringar");
  };
  let res;
  for (const ua of agents) {
    try {
      res = await get(url, ua);
    } catch {
      res = undefined;
      continue;
    }
    if (res.ok || ![401, 403, 429, 503].includes(res.status)) break;
  }
  if (!res) return json({ error: "Sidan svarade inte" }, 502);
  if (!res.ok) return json({ error: `Sidan gick inte att öppna (${res.status})` }, 502);
  const type = res.headers.get("content-type") || "";
  if (type && !/html|xml/i.test(type)) return json({ error: "Adressen pekar inte på en vanlig webbsida" }, 415);

  return extract(decode(await res.arrayBuffer(), type), res.url || url.href, url);
}

function extract(html, pageUrl, url) {
  const { document } = parseHTML(html);
  // Readability behöver veta sidans adress för att förstå länkar och bilder.
  try {
    if (!document.querySelector("base")) {
      const base = document.createElement("base");
      base.setAttribute("href", pageUrl);
      document.head?.appendChild(base);
    }
  } catch {
    // inte viktigt
  }
  const article = new Readability(document).parse();
  if (!article || !article.content) return json({ error: "Hittade ingen artikel på sidan" }, 422);

  const text = htmlToText(article.content);
  if (text.length < 80) return json({ error: "Hittade ingen artikel på sidan (kanske bakom betalvägg)" }, 422);

  return json({
    title: clean(article.title || document.title || url.hostname),
    byline: article.byline ? clean(article.byline) : null,
    site: article.siteName ? clean(article.siteName) : url.hostname.replace(/^www\./, ""),
    url: pageUrl,
    text,
  });
}
