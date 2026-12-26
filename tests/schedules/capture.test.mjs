import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer, get } from "node:https";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { allowed, browsers, capture, fingerprint } from "../../schedules/capture.mjs";

test("two callers share a browser, and a dead one is replaced", async () => {
  const opened = [];
  const shared = browsers(async () => { const browser = { up: true, isConnected() { return this.up; }, async close() { this.up = false; } }; opened.push(browser); return browser; });
  const [a, b] = await Promise.all([shared.get(), shared.get()]);
  assert.equal(a, b);
  a.up = false;
  assert.notEqual(await shared.get(), a);
  assert.equal(opened.length, 2);
  await shared.close();
  assert.equal(opened[1].up, false);
});

test("a browser that fails to start is tried again", async () => {
  let count = 0;
  const shared = browsers(async () => { count += 1; if (count === 1) throw new Error("no browser"); return { isConnected: () => true }; });
  await assert.rejects(shared.get(), /no browser/);
  assert.ok(await shared.get());
});

test("only the publisher's own https pages count", () => {
  const publisher = { domains: ["example.org"] };
  assert.equal(allowed("https://www.example.org/x", publisher), true);
  for (const url of ["http://example.org/x", "https://example.org.evil.com/x", "https://notexample.org/x", "javascript:alert(1)", "not a url"]) assert.equal(allowed(url, publisher), false, url);
});

test("a redirect to another site is never requested", async () => {
  const requested = [];
  const fetchDocument = async (url) => { requested.push(url); return { status: 302, ok: false, headers: new Headers({ location: "http://169.254.169.254/latest/meta-data" }), url }; };
  const browser = { get: async () => { throw new Error("must not open a browser"); } };
  const { sources, missing } = await capture({ publisher: { id: "x", pages: ["https://pool.test/hours"], domains: ["pool.test"] }, directory: await mkdtemp(join(tmpdir(), "swim-capture-")), browser, fetchDocument });
  assert.equal(sources.length, 0);
  assert.match(missing[0].error, /another site/);
  assert.ok(requested.every((url) => url.startsWith("https://pool.test/")), requested.join());
});

// A real Chromium against two local https servers. The publisher is "localhost". The other
// site is 127.0.0.1, a different host on the same machine, and counts every request it gets.
const BODY = "Pool hours Monday 6:00am-9:00pm and every other weekday too. ".repeat(6);
const PAGE = `<title>x</title><nav>Menu</nav><script>var hours = "9am"</script><main><h1>Pool hours</h1><p>${BODY}</p><p>Childcare Monday December 24 Closed</p><button>Pool Hours</button><div hidden><div>Monday</div><div>December 24</div><div>Closed</div><p>Holiday: closed December 25</p></div></main>`;
const DOCUMENTS = ["/DocumentCenter/View/30700/Winter-Schedule-(PDF)", "/DocumentCenter/View/30701/(Spring)_Schedule"];

// The preliminary fetch. Marked, so a server can tell it from the browser.
const plain = (url, { signal } = {}) => new Promise((resolve, reject) => {
  get(url, { rejectUnauthorized: false, headers: { "x-plain": "1" }, signal }, (response) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => {
      const body = Buffer.concat(chunks);
      resolve({ status: response.statusCode, ok: response.statusCode < 300, headers: new Headers(Object.entries(response.headers).filter(([, value]) => typeof value === "string")), text: async () => body.toString(), arrayBuffer: async () => body });
    });
  }).on("error", reject);
});

let sharedKeys;
let sharedSite;
let sharedOther;
let sharedOrigin;
let sharedBrowser;
const sharedHits = [];

before(async () => {
  sharedKeys = await mkdtemp(join(tmpdir(), "swim-keys-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(sharedKeys, "key"), "-out", join(sharedKeys, "cert"), "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  const credentials = { key: await readFile(join(sharedKeys, "key")), cert: await readFile(join(sharedKeys, "cert")) };
  const listen = (handler) => new Promise((done) => { const server = createServer(credentials, handler); server.listen(0, () => done(server)); });
  sharedOther = await listen((request, response) => { sharedHits.push(request.url); response.setHeader("content-type", "text/html"); response.end(`<p>EVIL ${BODY}</p>`); });
  const away = `https://127.0.0.1:${sharedOther.address().port}`;
  sharedSite = await listen((request, response) => {
    const asBrowser = !request.headers["x-plain"];
    const html = (text) => { response.setHeader("content-type", "text/html"); response.end(text); };
    const to = (location) => { response.writeHead(302, { location }); response.end(); };
    const path = request.url;
    if (path === "/index") return asBrowser ? html(PAGE) : html(`<p>${BODY}</p><a href="${DOCUMENTS[0]}">Holiday sheet</a>`);
    if (path === "/hours") return html(PAGE);
    if (path === "/gone") { response.writeHead(404); return response.end("gone"); }
    // Refuses browsers and answers plain requests, as two real sites do.
    if (path === "/refuses") { if (asBrowser) { response.writeHead(403); return response.end("no"); } return html(PAGE); }
    // Answers the preliminary fetch and sends the browser elsewhere.
    if (path === "/steals") return asBrowser ? to(`${away}/steal`) : html(PAGE);
    // Sends the browser on to another page of the same site.
    if (path === "/bounces") return asBrowser ? to("/hours") : html(`<p>PLAIN ${BODY}</p>`);
    // A page script that navigates away while the network settles.
    if (path === "/scripted") return html(`${PAGE}<script>setTimeout(() => { location.href = "${away}/js"; }, 100);</script>`);
    if (path === "/documents") return html(`<p>${BODY}</p>${DOCUMENTS.map((link) => `<a href="${link}">Schedule</a>`).join("")}`);
    if (DOCUMENTS.includes(path) || path === "/hours.pdf?version=2") { response.setHeader("content-type", "application/pdf"); return response.end("%PDF-1.4\nnot really a pdf"); }
    response.writeHead(404); return response.end();
  });
  sharedOrigin = `https://localhost:${sharedSite.address().port}`;
  sharedBrowser = browsers(() => chromium.launch());
});

after(async () => {
  await sharedBrowser?.close();
  sharedSite?.close();
  sharedOther?.close();
  if (sharedKeys) await rm(sharedKeys, { recursive: true, force: true });
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "swim-capture-"));
  sharedHits.length = 0;
  t.after(() => rm(directory, { recursive: true, force: true }));
  // The test servers use a certificate the browser would refuse. Nothing else is changed.
  const browser = { get: async () => { const real = await sharedBrowser.get(); return { newContext: (options) => real.newContext({ ...options, ignoreHTTPSErrors: true }) }; } };
  const read = (pages, extra = {}) => capture({ publisher: { id: "x", pages: pages.map((page) => sharedOrigin + page), domains: ["localhost"], ...extra }, directory, browser, fetchDocument: plain });
  return { directory, hits: sharedHits, origin: sharedOrigin, read };
}

test("a page's closed sections are read, its scripts are not, and a missing page is named", async (t) => {
  const { read, origin } = await fixture(t);
  const { sources, missing } = await read(["/hours", "/gone", "/refuses"]);
  assert.deepEqual(sources.map(({ url }) => url), [`${origin}/hours`, `${origin}/refuses`]);
  for (const { text } of sources) {
    assert.match(text, /Monday 6:00am-9:00pm[\s\S]*\[Text inside closed sections\][\s\S]*Holiday: closed December 25/);
    assert.match(text, /Monday\s+December 24\s+Closed[\s\S]*Holiday: closed December 25/);
    assert.match(text.split("[Text inside closed sections]")[1], /December 24\s+Closed/);
    assert.doesNotMatch(text, /var hours/);
  }
  assert.deepEqual(missing.map(({ url }) => url), [`${origin}/gone`]);
});

test("a browser request that redirects elsewhere never reaches the other site", async (t) => {
  const { read, hits, origin } = await fixture(t);
  const { sources, missing } = await read(["/steals"]);
  assert.deepEqual(hits, []);
  assert.deepEqual(sources, []);
  assert.deepEqual(missing.map(({ url }) => url), [`${origin}/steals`]);
});

test("a redirect inside the publisher's own site is followed", async (t) => {
  const { read, hits } = await fixture(t);
  const { sources } = await read(["/bounces"]);
  assert.deepEqual(hits, []);
  assert.equal(sources.length, 1);
  assert.match(sources[0].text, /Pool hours/);
  assert.doesNotMatch(sources[0].text, /PLAIN/);
});

test("a page script that navigates away while the network settles is not read", async (t) => {
  const { read, hits } = await fixture(t);
  const { sources } = await read(["/scripted"]);
  assert.deepEqual(hits, []);
  assert.ok(sources.every(({ text }) => !text.includes("EVIL")));
});

test("a followed document whose name ends or starts in punctuation is saved under a publishable name", async (t) => {
  const { read, directory } = await fixture(t);
  const { sources, missing } = await read(["/documents"], { follow: "DocumentCenter" });
  // Poppler may reject the stand-in bytes, but the file is named before it is read.
  const names = (await readdir(directory)).filter((name) => name.endsWith(".pdf"));
  assert.equal(names.length, 2, names.join());
  assert.equal(missing.length, 2);
  assert.ok(missing.every((doc) => doc.sha256?.length === 64));
  for (const name of [...names, ...sources.map(({ id }) => `${id}.pdf`)]) assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*\.pdf$/, name);
  assert.equal((await readdir(directory)).includes("bundle.json"), false);
});

test("the fingerprint follows content, not order", () => {
  const [a, b] = [{ url: "a", sha256: "1" }, { url: "b", sha256: "2" }];
  assert.equal(fingerprint([a, b]), fingerprint([b, a]));
  assert.notEqual(fingerprint([a, b]), fingerprint([a, { ...b, sha256: "3" }]));
  assert.notEqual(fingerprint([a, b]), fingerprint([a]));
});

test("document indexes reuse the original HTML and resolve relative links", async (t) => {
  const {read, origin} = await fixture(t);
  const {missing} = await read(["/index"], {follow: "DocumentCenter"});
  assert.deepEqual(missing.map(({url}) => url), [origin + DOCUMENTS[0]]);
  assert.equal(missing[0].sha256.length, 64);
});

test("a missing document list is incomplete evidence", async (t) => {
  const {read} = await fixture(t);
  const {missing} = await read(["/hours"], {follow: "DocumentCenter"});
  assert.ok(missing.length > 0);
});

test("a checker-found PDF goes to the PDF reader with its query intact", async (t) => {
  const {read, origin} = await fixture(t);
  const {missing} = await read(["/hours.pdf?version=2"]);
  assert.equal(missing[0].url, origin + "/hours.pdf?version=2");
  assert.equal(missing[0].sha256?.length, 64);
});

test("a fragment on a document index still resolves its PDFs", async (t) => {
  const { read, origin } = await fixture(t);
  const { missing } = await read(["/index#schedule"], {follow: "DocumentCenter"});
  assert.deepEqual(missing.map(({url}) => url), [origin + DOCUMENTS[0]]);
});
