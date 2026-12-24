// Captures everything a publisher prints: its pages, then the documents they link.
// Reads only. A browser is used because several sites refuse plain requests.
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";
import { pdfSource, sha256 } from "./sources.mjs";

const PAGE_TIMEOUT = 30_000;
const LIMIT = 20 * 1024 * 1024;

/** One shared browser that is replaced if it dies, so a crash costs one retry. */
export function browsers(open = openBrowser) {
  let current = null;
  return {
    async get() {
      const browser = current && await current.catch(() => null);
      if (!browser?.isConnected()) current = open();
      return current;
    },
    async close() { await (await current?.catch(() => null))?.close().catch(() => {}); },
  };
}

/** Cloudflare's hosted browser when its credentials are set, otherwise a local one. */
export async function openBrowser(env = process.env) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_BROWSER_API_TOKEN: token } = env;
  if (!account || !token) return chromium.launch();
  if (!/^[a-f0-9]{32}$/.test(account)) throw new Error("Invalid Cloudflare account id");
  return chromium.connectOverCDP(`wss://api.cloudflare.com/client/v4/accounts/${account}/browser-rendering/devtools/browser?keep_alive=60000`,
    { headers: { Authorization: `Bearer ${token}` }, timeout: PAGE_TIMEOUT });
}

const slug = (url) => new URL(url).pathname.replace(/\/$/, "").split("/").at(-1).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "home";
export const allowed = (url, publisher) => {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" && publisher.domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
};

// Follows redirects one at a time, so a page can never send a request elsewhere.
async function follow(start, publisher, fetchDocument) {
  let url = start;
  for (let hop = 0; hop < 6; hop += 1) {
    if (!allowed(url, publisher)) throw new Error("redirected to another site");
    const response = await fetchDocument(url, { redirect: "manual", signal: AbortSignal.timeout(PAGE_TIMEOUT) });
    const location = response.status >= 300 && response.status < 400 && response.headers.get("location");
    if (!location) return { url, response };
    // The city's site redirects through plain http on its way to https.
    url = new URL(location, url).href.replace(/^http:/, "https:");
  }
  throw new Error("too many redirects");
}

/**
 * Playwright offers a route only the first request of a redirect chain, so the browser must
 * never follow redirects itself. Every request is checked before it is sent, sent without
 * following redirects, and any redirect is checked and followed here, one hop at a time.
 */
async function guard(context, publisher) {
  await context.route("**/*", async (route) => {
    try {
      let url = route.request().url();
      for (let hop = 0; hop < 6; hop += 1) {
        if (!allowed(url, publisher)) return await route.abort("blockedbyclient");
        const response = await route.fetch({ url, maxRedirects: 0, timeout: PAGE_TIMEOUT });
        const location = response.status() >= 300 && response.status() < 400 && response.headers().location;
        if (!location) return await route.fulfill({ response });
        url = new URL(location, url).href.replace(/^http:/, "https:");
      }
      return await route.abort("failed");
    } catch {
      return route.abort("failed").catch(() => {});
    }
  });
}

/** Fulfills only the main navigation, at its final URL so relative links resolve; aborts everything else. */
async function serveStatic(context, url, html) {
  const target = new URL(url);
  target.hash = "";
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (request.isNavigationRequest() && !request.frame().parentFrame() && request.url() === target.href) {
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", headers: { "content-security-policy": "script-src 'none'; connect-src 'none'" }, body: html }).catch(() => {});
    }
    return route.abort("blockedbyclient").catch(() => {});
  });
}

async function readPage(browser, start, publisher, fetchDocument) {
  // Settle where the page lives first. A site that refuses this may still answer a browser.
  const { url, response: plain } = await follow(start, publisher, fetchDocument).catch((error) => {
    if (/redirect/.test(error.message)) throw error;
    return { url: start, response: null };
  });
  // A document index is static: serve the HTML already fetched, with page scripts blocked by CSP (so our own evaluate still runs) and no other requests.
  const html = publisher.follow && plain?.status === 200 ? await plain.text() : null;
  const context = await (await browser.get()).newContext({ viewport: { width: 1280, height: 960 }, timezoneId: "America/Los_Angeles", locale: "en-US", serviceWorkers: "block" });
  try {
    if (html !== null) await serveStatic(context, url, html);
    else await guard(context, publisher);
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT });
    if (html !== null) {
      if (response?.status() !== 200) throw new Error(`HTTP ${response?.status() ?? "no response"}`);
    } else if (response?.status() === 200) {
      await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
      // A script may have navigated while the network settled.
      if (!allowed(page.url(), publisher)) throw new Error("redirected to another site");
    } else {
      // A few sites answer a plain request but not a browser.
      if (plain?.status !== 200) throw new Error(`HTTP ${response?.status() ?? "no response"}`);
      await page.setContent(await plain.text(), { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT });
    }
    // Hours often sit in closed accordions, so read hidden text too, but not code.
    return await page.evaluate(() => {
      const visible = document.body.innerText;
      const code = "script, style, noscript, template, svg";
      // Hidden sections, topmost only, in page order.
      const hidden = [];
      const collapsed = (node) => !node.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })
        || node.parentElement?.matches("details:not([open])") && node.tagName !== "SUMMARY"
        || (node.getBoundingClientRect().height === 0 && getComputedStyle(node).overflow !== "visible");
      const walk = (parent) => {
        for (const node of parent.children) {
          if (node.matches(code)) continue;
          if (collapsed(node)) { if (node.textContent.trim()) hidden.push(node); } else walk(node);
        }
      };
      walk(document.body);
      // What names a section: aria-labelledby, a control for it, or a button or heading just before it.
      const names = (node) => {
        const ids = (node.getAttribute("aria-labelledby") ?? "").split(/\s+/);
        const found = [...ids.map((id) => id && document.getElementById(id)),
          ...(node.id ? [...document.querySelectorAll("[aria-controls]")].filter((control) => control.getAttribute("aria-controls").split(/\s+/).includes(node.id)) : []),
          node.previousElementSibling?.matches("button, summary, [role=button], h1, h2, h3, h4, h5, h6") ? node.previousElementSibling : null];
        return [...new Set(found.filter((other) => other && !node.contains(other) && !other.matches(code)))];
      };
      const sections = hidden.map((node) => ({ node, names: names(node) }));
      for (const node of document.querySelectorAll(code)) node.remove();
      for (const node of document.querySelectorAll("p, div, li, tr, h1, h2, h3, h4, h5, h6, dt, dd, br, section")) node.append("\n");
      for (const node of document.querySelectorAll("td, th")) node.append(" ");
      const tidy = (text) => text.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{2,}/g, "\n").trim();
      const closed = tidy(sections.map(({ node, names: labels }) => [...labels, node].map((part) => `${part.textContent}\n`).join("")).join("\n"));
      return { text: tidy(visible), closed, flow: tidy(document.body.textContent), links: [...document.querySelectorAll("a[href]")].map((link) => ({ url: link.href, label: link.textContent.trim() })) };
    });
  } finally {
    await context.close().catch(() => {});
  }
}

async function twice(action, pause = 2_000) {
  try { return await action(); } catch { await new Promise((done) => { setTimeout(done, pause); }); return action(); }
}

/** { sources, missing }: what was captured, and which expected pages were not. */
export async function capture({ publisher, directory, browser, fetchDocument = fetch }) {
  await mkdir(directory, { recursive: true });
  const sources = [];
  const missing = [];
  const documents = new Map();
  const ids = new Set();
  const identify = (name) => {
    let id = name;
    for (let count = 2; ids.has(id); count += 1) id = `${name}-${count}`;
    ids.add(id);
    return id;
  };
  for (const url of publisher.pages) {
    // A direct PDF takes the normal document path, query string kept.
    if (allowed(url, publisher) && new URL(url).pathname.toLowerCase().endsWith(".pdf")) {
      documents.set(url.replace(/#.*$/, ""), { label: "", page: undefined });
      continue;
    }
    try {
      const { text, closed, flow, links } = await twice(() => readPage(browser, url, publisher, fetchDocument));
      if (text.length < 200) throw new Error("page has almost no text");
      // Closed sections are kept whole, even where a line repeats visible text: a closure
      // beside the same words in the open hours must not vanish.
      const full = closed ? `${text}\n\n[Text inside closed sections]\n${closed}` : text;
      const id = identify(slug(url));
      sources.push({ id, url, kind: "page", sha256: sha256(full), text: full, flow });
      if (publisher.follow) for (const link of links) if (new RegExp(publisher.follow, "i").test(link.url) && allowed(link.url, publisher)) documents.set(link.url.replace(/[?#].*$/, ""), { label: link.label, page: id });
    } catch (error) {
      missing.push({ url, error: error.message.split("\n")[0] });
    }
  }
  // An index that links no PDF anywhere is incomplete evidence, not an empty publisher.
  if (publisher.follow && !missing.length && documents.size === 0) missing.push({ url: publisher.pages[0], changed: true, error: "document index links no PDFs" });
  for (const [url, { label, page }] of documents) {
    let hash;
    try {
      const bytes = await twice(async () => {
        const { response } = await follow(url, publisher, fetchDocument);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return Buffer.from(await response.arrayBuffer());
      });
      // Bytes that arrived but cannot be used still show the document changed.
      hash = sha256(bytes);
      if (bytes.length > LIMIT || bytes.subarray(0, 5).toString() !== "%PDF-") throw new Error("not a PDF");
      sources.push({ ...await pdfSource({ id: identify(`document-${slug(url)}`), url, bytes, directory }), label, page });
    } catch (error) {
      missing.push({ url, error: error.message.split("\n")[0], ...(hash && { sha256: hash }) });
    }
  }
  return { sources, missing };
}

/** Changes when, and only when, anything the publisher prints changes. */
export const fingerprint = (sources) => sha256(JSON.stringify(sources.map(({ url, sha256: hash }) => [url, hash]).sort()));
