// Real-browser integration smoke tests — the regressions that node:test and
// zola-render tests structurally cannot catch live here. The original
// regressions below came from bugs that actually shipped:
//   - horizon menu taps swallowed on iOS (WebKit focus semantics)
//   - row-link overlay blanketing the page controls (WebKit containing block)
//   - CJK language labels stacking vertically on narrow screens
// plus a hydration canary for the silent base_url failure mode documented in
// docs/testing-webkit.md. Hand-authored swim-decision fixtures also verify
// program/access filtering, displayed recommendations, and exact ordering.
//
// Runs WebKit (the engine that catches these) and Chromium. The site is
// built fresh with a local base-url and served on an ephemeral port, so a
// stale dev server can never make these tests lie.
//
// Run via `just test-browser` (installs nothing); browsers come from
// `just browsers` once per machine.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { webkit, chromium, devices } from "playwright-core";
import { parse } from "smol-toml";
import { scheduledDay } from "../fixtures/scheduled-day.mjs";
import { programSpots } from "../fixtures/board-spots.mjs";
import { verifyPoolPage } from "../../scripts/smoke-production.mjs";
import { buildSpotRecord, generateAgentData } from "../../scripts/generate-agent-data.mjs";
import { splitFrontMatter } from "../../scripts/lib/spot-frontmatter.mjs";
import { evaluateBoard } from "../../static/js/helpers/board.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const englishLabels = JSON.parse(readFileSync(join(ROOT, "data/i18n/en.json"), "utf8"));

let outDir;
let kvDir;
let worker;
let baseURL;
const browsers = {};

function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitForServer(url, child, logTail, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const tail = logTail().trim();
      const detail = child.signalCode ? `signal ${child.signalCode}` : `code ${child.exitCode}`;
      throw new Error(`wrangler dev exited early with ${detail}${tail ? `\n${tail}` : ""}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const tail = logTail().trim();
  throw new Error(`wrangler dev did not become ready at ${url} within ${timeoutMs}ms${tail ? `\n${tail}` : ""}`);
}

before(async () => {
  outDir = mkdtempSync(join(tmpdir(), "sf-smoke-"));
  kvDir = mkdtempSync(join(tmpdir(), "sf-smoke-kv-"));
  const port = await findFreePort();
  baseURL = `http://127.0.0.1:${port}`;
  // Build AFTER the port is known so module URLs are same-origin — a
  // production base_url here loads JS cross-origin, silently testing a
  // JS-free page (see docs/testing-webkit.md).
  execFileSync("zola", ["build", "--base-url", baseURL, "--output-dir", outDir, "--force"], {
    cwd: ROOT,
    stdio: "pipe",
  });
  await generateAgentData({ outputDir: join(outDir, "agent") });
  worker = spawn(
    process.execPath,
    [
      join(ROOT, "node_modules/wrangler/bin/wrangler.js"),
      "dev",
      "--config",
      join(ROOT, "worker/wrangler.toml"),
      "--name",
      `swimfrancisco-browser-${port}`,
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      "0",
      "--assets",
      outDir,
      "--persist-to",
      kvDir,
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    },
  );
  let workerLog = Buffer.alloc(0);
  const appendLog = (chunk) => {
    const next = Buffer.concat([workerLog, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    workerLog = next.length > 8192 ? next.subarray(next.length - 8192) : next;
  };
  worker.stdout?.on("data", appendLog);
  worker.stderr?.on("data", appendLog);
  const startup = await Promise.allSettled([
    waitForServer(`${baseURL}/`, worker, () => workerLog.toString("utf8")),
    ...[["webkit", webkit], ["chromium", chromium]].map(async ([name, engine]) => {
      const raw =
        name === "chromium"
          ? await engine.launch({ channel: "chrome" }).catch(() => engine.launch())
          : await engine.launch();
      // Keep every test offline from live PostHog through the Worker proxy.
      browsers[name] = {
        close: () => raw.close(),
        async newContext(options) {
          const context = await raw.newContext(options);
          await context.route("**/ingest/**", (route) => route.fulfill({ status: 204, body: "" }));
          return context;
        },
      };
    }),
  ]);
  const failed = startup.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
});

after(async () => {
  for (const browser of Object.values(browsers)) await browser?.close();
  if (worker && worker.exitCode === null && worker.signalCode === null) {
    const closed = new Promise((r) => worker.once("exit", r));
    worker.kill("SIGTERM");
    await Promise.race([closed, new Promise((r) => setTimeout(r, 5000).unref())]);
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  }
  if (outDir) rmSync(outDir, { recursive: true, force: true });
  if (kvDir) rmSync(kvDir, { recursive: true, force: true });
});

async function boardPage(t, engineName, contextOptions = {}) {
  const context = await browsers[engineName].newContext({
    viewport: { width: 1280, height: 900 },
    ...contextOptions,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(`${baseURL}/`, { waitUntil: "networkidle" });
  return { page, errors };
}

async function fixturePage(t, engineName, html, { time = "2026-09-24T18:59:00Z", timezoneId } = {}) {
  const context = await browsers[engineName].newContext({ timezoneId });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.install({ time: new Date(new Date(time).getTime() - 60_000) });
  await page.clock.pauseAt(new Date(time));
  await page.route((url) => url.pathname === "/fixture", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`,
  }));
  return page;
}

// Synthetic inputs isolate swimming rules from the changing facility catalog.
// Expected results below are hand-written, never computed with board.mjs.
// Use the same schedule envelope and control attributes as Zola's board.
async function decisionPage(t, engine, spots, { path = "/fixture", time = "2026-09-24T18:59:00Z" } = {}) {
  const rows = spots.map(({ slug, name = slug, type = "pool", access = "public", schedules = [], officialUrl = "" }) => `
    <tr data-slug="${slug}" data-type="${type}" data-access-mode="${access}" data-official-url="${officialUrl}"
        data-schedule='${JSON.stringify({ schedules }).replaceAll("&", "&amp;").replaceAll("'", "&#39;")}'>
      <td data-cell="spot">${name}<span class="spot-subtitle" data-session-summary>POOL</span></td><td data-cell="status"><span class="status-pill">—</span></td><td data-cell="next">—</td>
    </tr>`).join("");
  const page = await fixturePage(t, engine, `
    <script>window.SWIMFRANCISCO_I18N = ${JSON.stringify(englishLabels)};</script>
    <div class="horizon-control"><button data-horizon-button>Now</button></div>
    <div data-horizon-menu role="menu" hidden></div>
    <div data-time-banner hidden><button data-time-banner-reset>Back to now</button></div>
    <span data-open-count>—</span>
    <div class="filters">
      <button data-filter="type" data-type="none">All</button>
      <button data-filter="type" data-type="lap_swim">Lap</button>
      <button data-filter="type" data-type="family_swim">Family</button>
      <button data-filter="type" data-type="senior_swim">Senior</button>
      <button data-filter="type" data-type="open_water">Beach</button>
      <button data-filter="access" data-access="memberships">Memberships</button>
    </div>
    <button data-filter="open-now">Open/Next</button>
    <table class="board"><tbody>${rows}</tbody></table>
    <script type="module" src="/js/app.js"></script>`, { timezoneId: "Asia/Tokyo", time });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], "decision fixture must hydrate without JavaScript errors"));
  // Initialize at exactly the requested instant, including session boundaries.
  // Wait for completed initialization without advancing the clock.
  await page.clock.setFixedTime(new Date(time));
  await page.goto(`${baseURL}${path}`);
  await page.locator('button[data-type="none"][aria-pressed]').waitFor();
  await page.clock.setSystemTime(new Date(time));
  return page;
}

function visibleDecisions(page) {
  return page.locator("table.board tbody tr:not([hidden])").evaluateAll((rows) => rows.map((row) => [
    row.dataset.slug,
    row.querySelector('[data-cell="status"] .status-pill')?.textContent ?? null,
    row.querySelector('[data-cell="next"]').textContent,
  ]));
}


for (const engine of ["webkit", "chromium"]) {
  test(`[${engine}] board distinguishes access from swimming and keeps verification in a separate tab`, async (t) => {
    const page = await decisionPage(t, engine, [
      { slug: "access-only", schedules: [{ access_hours: [{ day: "thursday", start: "11:00", end: "14:00" }] }] },
      { slug: "verified", schedules: [{ sessions: [{ day: "thursday", type: "lap_swim", start: "11:00", end: "14:00" }] }] },
      { slug: "unverified", access: "members_only", officialUrl: "https://example.test/schedule" },
    ], { path: "/fixture#memberships" });
    assert.equal(await page.locator("[data-open-count]").textContent(), "1");
    assert.equal(await page.locator("tr.is-open .status-pill.is-open").textContent(), "OPEN");
    assert.equal(await page.locator("tr.is-access .status-pill.is-access").textContent(), "ACCESS");
    assert.equal(await page.locator("tr.flap").count(), 0, "initial restore does not animate");
    const verify = page.locator(".verify-link");
    assert.equal(await verify.getAttribute("target"), "_blank");
    assert.equal(await verify.getAttribute("rel"), "noopener");
    await page.locator('button[data-type="lap_swim"]').evaluate((button) => button.click());
    assert.equal(await page.locator("tr.flap").count(), 0, "animation waits for a frame");
    await page.clock.runFor(32);
    assert.equal(await page.locator('tr[data-slug="verified"].flap').count(), 1);
  });

  test(`[${engine}] swim decisions: program and membership choices determine exact recommendations`, async (t) => {
    const page = await decisionPage(t, engine, programSpots);
    await page.getByRole("button", { name: "Family", exact: true }).click();
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "CLOSED", "Opens 15:00"]]);
    assert.equal(await page.locator('[data-slug="mixed-programs"] [data-session-summary]').textContent(), "FAMILY 15:00–16:00");
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    assert.deepEqual(await visibleDecisions(page), [
      ["members-family", "OPEN", "Closes 13:00"],
      ["mixed-programs", "CLOSED", "Opens 15:00"],
    ]);
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "CLOSED", "Opens 15:00"]]);
    await page.getByRole("button", { name: "Lap", exact: true }).click();
    assert.deepEqual(await visibleDecisions(page), [
      ["lap-only", "OPEN", "Closes 14:00"],
      ["mixed-programs", "OPEN", "Closes 14:00"],
    ]);
    await page.getByRole("button", { name: "Senior", exact: true }).click();
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "CLOSED", "Opens THU 09:00"]]);
    assert.equal(await page.locator('[data-slug="mixed-programs"] [data-session-summary]').textContent(), "THU SENIOR 09:00–10:00");
  });

  test(`[${engine}] swim decisions: family selection uses exact session boundaries on load and refresh`, async (t) => {
    const page = await decisionPage(t, engine, programSpots, { path: "/fixture#family" });
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "CLOSED", "Opens 15:00"]]);
    await page.clock.fastForward(60_000); // 12:00 PT: lap is still open, family is not.
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "CLOSED", "Opens 15:00"]]);
    await page.clock.fastForward(3 * 60 * 60_000); // Start is inclusive.
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "OPEN", "Closes 16:00"]]);
    await page.clock.fastForward(60 * 60_000); // End is exclusive.
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "CLOSED", "Opens THU 15:00"]]);
    assert.equal(new URL(page.url()).hash, "#family");
    for (const [time, expected] of [
      ["2026-09-24T22:00:00Z", [["mixed-programs", "OPEN", "Closes 16:00"]]],
      ["2026-09-24T23:00:00Z", [["mixed-programs", "CLOSED", "Opens THU 15:00"]]],
    ]) {
      const openedAtBoundary = await decisionPage(t, engine, programSpots, { path: "/fixture#family", time });
      assert.deepEqual(await visibleDecisions(openedAtBoundary), expected, `opening the page at ${time}`);
    }
  });

  test(`[${engine}] swim decisions: planning and returning to now preserve the selected program`, async (t) => {
    const page = await decisionPage(t, engine, programSpots, { path: "/fixture?when=this-afternoon#family" });
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "AVAILABLE", "FAMILY 15:00–16:00"]]);
    await page.getByRole("button", { name: "Back to now", exact: true }).click();
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "CLOSED", "Opens 15:00"]]);
    await page.locator("[data-horizon-button]").click();
    await page.locator('[data-horizon-menu] button[value="this-afternoon"]').click();
    assert.deepEqual(await visibleDecisions(page), [["mixed-programs", "AVAILABLE", "FAMILY 15:00–16:00"]]);
    assert.equal(new URL(page.url()).hash, "#family");
  });

  test(`[${engine}] production browser verifier checks every pool against canonical content`, async (t) => {
    const context = await browsers[engine].newContext({ timezoneId: "Asia/Tokyo" });
    t.after(() => context.close());
    const page = await context.newPage();
    const instant = new Date("2026-09-06T03:54:00Z");
    await page.clock.setFixedTime(instant);
    for (const name of readdirSync(join(ROOT, "content/spots")).filter((name) => /^[a-z0-9-]+\.md$/.test(name))) {
      const path = join(ROOT, "content/spots", name);
      const { front, body } = splitFrontMatter(readFileSync(path, "utf8"), path);
      const expected = buildSpotRecord(front, body, path);
      if (expected.type !== "pool") continue;
      await page.goto(`${baseURL}/spots/${expected.slug}/`);
      await verifyPoolPage(page, expected, instant);
    }
    const path = join(ROOT, "content/spots/mission-community-pool.md");
    const { front, body } = splitFrontMatter(readFileSync(path, "utf8"), path);
    const expected = buildSpotRecord(front, body, path);
    await page.goto(`${baseURL}/spots/${expected.slug}/`);
    await page.locator(".today-block").evaluate((block) => { block.dataset.day = "friday"; });
    await assert.rejects(verifyPoolPage(page, expected, instant), /wrong Pacific weekday/);
  });

  test(`[${engine}] Koret pages follow the catalog without restoring withdrawn hours`, async (t) => {
    const path = join(ROOT, "content/spots/koret-center.md");
    const { front, body } = splitFrontMatter(readFileSync(path, "utf8"), path);
    const withdrawn = front.extra.schedules.find((window) => window.effective_start === "2026-08-12");
    if (withdrawn) assert.ok(withdrawn.effective_end && withdrawn.effective_end <= "2026-10-21");
    const instant = new Date("2026-11-07T18:00:00Z"); // 10:00 Pacific, formerly OPEN.
    const expected = evaluateBoard([{ type: front.extra.type, accessMode: front.extra.access_mode,
      schedule: { schedules: front.extra.schedules } }], { horizon: "now", includeMemberships: true }, instant);
    const context = await browsers[engine].newContext({ timezoneId: "Asia/Tokyo" });
    t.after(() => context.close());
    const page = await context.newPage();
    await page.clock.setFixedTime(instant);
    await page.goto(`${baseURL}/`);
    await page.waitForFunction(() => document.querySelector('[data-slug="koret-center"] [data-cell="status"]')?.hasAttribute("data-status-value"));
    await page.locator('[data-filter="access"][data-access="memberships"]').click();
    const row = page.locator('[data-slug="koret-center"]');
    assert.equal(await row.locator('[data-cell="status"]').getAttribute("data-status-value"), expected.entries[0].result.status);

    await page.goto(`${baseURL}/spots/koret-center/`);
    await verifyPoolPage(page, buildSpotRecord(front, body, path), instant);
    if (withdrawn) assert.equal(await page.locator(`[data-schedule-window="2026-08-12/${withdrawn.effective_end}"]`).count(), 1);
    assert.equal((await page.locator(".access-summary").textContent()).trim(), front.extra.access_summary);
  });

  test(`[${engine}] Sava keeps withdrawn hours separate from explicit closures`, async (t) => {
    const path = join(ROOT, "content/spots/sava-pool.md");
    const { front, body } = splitFrontMatter(readFileSync(path, "utf8"), path);
    const withdrawn = (front.extra.schedules ?? []).find((window) => window.effective_start === "2026-08-29");
    if (withdrawn) assert.ok(withdrawn.effective_end && withdrawn.effective_end <= "2026-11-02");
    const context = await browsers[engine].newContext({ timezoneId: "Asia/Tokyo" });
    t.after(() => context.close());
    const page = await context.newPage();
    for (const timestamp of [
      "2026-11-03T07:59:00Z", "2026-11-03T08:00:00Z", "2026-11-11T18:00:00Z",
      "2026-11-13T23:15:00Z", "2026-12-05T18:00:00Z",
    ]) {
      const instant = new Date(timestamp);
      const expected = evaluateBoard([{ type: front.extra.type, accessMode: front.extra.access_mode,
        schedule: { schedules: front.extra.schedules } }], { horizon: "now" }, instant);
      await page.clock.setFixedTime(instant);
      await page.goto(`${baseURL}/`);
      await page.waitForFunction(() => document.querySelector('[data-slug="sava-pool"] [data-cell="status"]')?.hasAttribute("data-status-value"));
      assert.equal(await page.locator('[data-slug="sava-pool"] [data-cell="status"]').getAttribute("data-status-value"), expected.entries[0].result.status, timestamp);
      await page.goto(`${baseURL}/spots/sava-pool/`);
      await verifyPoolPage(page, buildSpotRecord(front, body, path), instant);
      if (front.extra.access_summary) {
        assert.equal((await page.locator(".access-summary").textContent()).trim(), front.extra.access_summary);
      }
      if (withdrawn) {
        const window = page.locator(`[data-schedule-window="2026-08-29/${withdrawn.effective_end}"]`);
        assert.equal(await window.count(), 1);
        // The expired window's static banners are bounded, while its explicit
        // holiday/maintenance notices still inform live CLOSED results.
        for (const start of ["2026-11-11", "2026-11-26", "2026-12-01", "2026-12-22"]) {
          assert.equal(await window.locator(`[data-notice-start="${start}"]`).count(), 0);
        }
      }
    }
  });

  test(`[${engine}] Pacific answers agree for Los Angeles and Tokyo visitors`, async (t) => {
    const syntheticCases = [
      {
        name: "September 14 full-day closure",
        instant: "2026-09-14T14:30:00Z",
        schedule: {
          effective_start: "2026-09-01",
          effective_end: "2026-12-12",
          sessions: [{ day: "monday", type: "lap_swim", start: "07:00", end: "08:00" }],
          closures: [{
            start: "2026-09-14",
            end: "2026-09-14",
            reason: "Staff training",
            reason_code: "staff_training",
          }],
        },
        expected: "CLOSED",
        expectedBoardText: "CLOSED",
        expectedDetailText: "CLOSED TODAY — STAFF TRAINING",
      },
      {
        name: "September 14 session without the closure",
        instant: "2026-09-14T14:30:00Z",
        schedule: {
          effective_start: "2026-09-01",
          effective_end: "2026-12-12",
          sessions: [{ day: "monday", type: "lap_swim", start: "07:00", end: "08:00" }],
          closures: [],
        },
        expected: "OPEN",
        expectedBoardText: "OPEN",
        expectedDetailText: "OPEN — LAP SWIM UNTIL 08:00",
      },
      {
        name: "Pacific midnight during daylight time",
        instant: "2026-09-15T07:00:00Z",
        schedule: {
          effective_start: "2026-09-01",
          effective_end: "2026-12-12",
          sessions: [{ day: "tuesday", type: "lap_swim", start: "00:00", end: "01:00" }],
          closures: [],
        },
        expected: "OPEN",
        expectedBoardText: "OPEN",
        expectedDetailText: "OPEN — LAP SWIM UNTIL 01:00",
      },
      {
        name: "spring-forward Pacific wall time",
        instant: "2026-03-08T10:30:00Z",
        schedule: {
          effective_start: "2026-01-01",
          effective_end: "2026-12-31",
          sessions: [{ day: "sunday", type: "lap_swim", start: "03:00", end: "04:00" }],
          closures: [],
        },
        expected: "OPEN",
        expectedBoardText: "OPEN",
        expectedDetailText: "OPEN — LAP SWIM UNTIL 04:00",
      },
      {
        name: "fall-back repeated Pacific hour",
        instant: "2026-11-01T09:30:00Z",
        schedule: {
          effective_start: "2026-01-01",
          effective_end: "2026-12-31",
          sessions: [{ day: "sunday", type: "lap_swim", start: "01:00", end: "02:00" }],
          closures: [],
        },
        expected: "OPEN",
        expectedBoardText: "OPEN",
        expectedDetailText: "OPEN — LAP SWIM UNTIL 02:00",
      },
    ];

    for (const answerCase of syntheticCases) {
      for (const timezoneId of ["America/Los_Angeles", "Asia/Tokyo"]) {
        const scheduleJson = JSON.stringify(answerCase.schedule);
        const page = await fixturePage(t, engine, `
          <script>window.SWIMFRANCISCO_I18N = { lap: "LAP SWIM" };</script>
          <table class="board"><tbody><tr data-type="pool" data-slug="answer-fixture" data-schedule='${scheduleJson}'>
            <td data-cell="status"></td><td data-cell="next"></td>
          </tr></tbody></table>
          <div class="detail-root" data-schedule='${scheduleJson}'>
            <span data-field="status"></span><span data-field="next"></span>
            <section class="today-block"><ul class="today-block-list"></ul></section>
          </div>
          <script type="module" src="/js/app.js"></script>
          <script type="module" src="/js/app.js"></script>`, {
          time: answerCase.instant,
          timezoneId,
        });
        await page.goto(`${baseURL}/fixture`);
        const boardStatus = page.locator('[data-cell="status"]');
        const boardLabel = boardStatus.locator(".status-pill");
        const detailStatus = page.locator('[data-field="status"]');
        await boardLabel.waitFor({ state: "visible" });
        await detailStatus.waitFor({ state: "visible" });
        assert.equal(
          await boardStatus.getAttribute("data-status-value"),
          answerCase.expected,
          `${answerCase.name} in ${timezoneId}`,
        );
        assert.equal(
          await boardLabel.textContent(),
          answerCase.expectedBoardText,
          `${answerCase.name} must show the expected board label in ${timezoneId}`,
        );
        assert.equal(
          await detailStatus.textContent(),
          answerCase.expectedDetailText,
          `${answerCase.name} must show the expected detail answer in ${timezoneId}`,
        );
        assert.deepEqual(
          JSON.parse(await page.locator(".detail-root").getAttribute("data-schedule")),
          answerCase.schedule,
          `${answerCase.name} must use the embedded schedule unchanged`,
        );
      }
    }
  });

  for (const viewport of [{ width: 1280, height: 900 }, { width: 320, height: 700 }]) {
    test(`[${engine}/${viewport.width}px] real map fills the viewport and markers open popups`, async (t) => {
      const context = await browsers[engine].newContext({ viewport, reducedMotion: "reduce" });
      t.after(() => context.close());
      const page = await context.newPage();
      const errors = [];
      const tileRequests = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/map-config", (route) => route.fulfill({ json: { carto_basemap_key: "test/key&value" } }));
      await page.route("https://*.basemaps.cartocdn.com/**", (route) => {
        tileRequests.push(new URL(route.request().url()));
        return route.abort();
      });
      await page.route("**/api/conditions", (route) => route.fulfill({ json: {} }));
      await page.goto(`${baseURL}/map/`, { waitUntil: "networkidle" });
      await page.locator(".sf-marker").first().waitFor();

      const map = await page.locator("#map-view").boundingBox();
      assert.ok(map && map.height > 300, `map must have usable height, got ${map?.height}px`);
      assert.ok(map.y + map.height <= viewport.height + 1, "map bottom must fit below the site header");
      assert.ok(map.width >= viewport.width - 2, "map must fill the viewport width");
      if (viewport.width <= 640) {
        const navigation = await page.locator(".site-header-actions").boundingBox();
        assert.ok(map.y + map.height <= navigation.y + 1, "map must not overlap the bottom navigation");
        assert.ok(navigation.y + navigation.height <= viewport.height + 1, "bottom navigation must fit the viewport");
      }
      const attribution = await page.locator(".leaflet-control-attribution").boundingBox();
      assert.ok(attribution.y + attribution.height <= map.y + map.height + 1, "map attribution must remain visible");
      assert.ok(tileRequests.length > 0, "map must request basemap tiles");
      assert.ok(tileRequests.every((url) => url.searchParams.get("key") === "test/key&value"), "every tile must use the configured key");

      const markerIndex = await page.locator(".sf-marker").evaluateAll((markers) => markers.findIndex((marker) => {
        const box = marker.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return hit && marker.contains(hit);
      }));
      assert.ok(markerIndex >= 0, "at least one real marker must receive pointer input");
      await page.locator(".sf-marker").nth(markerIndex).click();
      await page.locator(".sf-map-popup").waitFor({ state: "visible" });
      assert.match(await page.locator(".sf-map-popup-title").getAttribute("href"), /\/spots\/[^/]+\//);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      assert.equal(await page.locator(".sf-map-popup").isVisible(), true);
      const markerPosition = await page.locator(".sf-marker").first().getAttribute("style");
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      });
      assert.equal(await page.locator(".sf-map-popup").isVisible(), true, "cached navigation preserves the open popup");
      assert.equal(await page.locator(".sf-marker").first().getAttribute("style"), markerPosition, "cached navigation preserves the map viewport");
      await page.locator(`.site-nav-link[data-target-path="${baseURL}/"]`).click();
      await page.waitForURL(`${baseURL}/`);
      assert.deepEqual(errors, []);
    });
  }

  test(`[${engine}] missing map configuration never sends unauthenticated tile requests`, async (t) => {
    const context = await browsers[engine].newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    const tileRequests = [];
    await page.route("https://*.basemaps.cartocdn.com/**", (route) => {
      tileRequests.push(route.request().url());
      return route.abort();
    });
    await page.route("**/api/conditions", (route) => route.fulfill({ json: {} }));
    await page.clock.setFixedTime(new Date("2026-09-24T18:59:00Z"));
    for (const config of [{ status: 503, json: { error: "unavailable" } }, { json: {} }, { json: { carto_basemap_key: " " } }]) {
      await page.route("**/api/map-config", (route) => route.fulfill(config));
      const unavailable = page.waitForEvent("console", (message) => message.text() === "[swimfrancisco] basemap unavailable");
      await page.goto(`${baseURL}/map/?when=tomorrow-morning#beach`);
      await unavailable;
      assert.ok(await page.locator(".sf-marker").count() > 0, "spots must still render when basemap configuration fails");
      assert.equal(await page.getByRole("status").filter({ hasText: /basemap unavailable/i }).isVisible(), true);
      assert.match(await page.locator("[data-time-banner-label]").textContent(), /tomorrow morning/i);
      await page.locator("[data-time-banner-reset]").click();
      assert.equal(new URL(page.url()).search, "");
      assert.equal(new URL(page.url()).hash, "#beach");
      assert.equal(await page.locator("[data-time-banner]").isHidden(), true);
      assert.equal(tileRequests.length, 0);
      await page.unroute("**/api/map-config");
    }
  });

  test(`[${engine}] paired Today rows preserve pool identity and exclusions in Pacific time`, async (t) => {
    const schedule = {
      effective_start: "2026-09-01", effective_end: "2026-12-12",
      sessions: [
        { day: "thursday", type: "lap_swim", start: "11:00", end: "14:00", physical_pool: "cool", excluded_dates: ["2026-09-24"] },
        { day: "thursday", type: "lap_swim", start: "11:15", end: "14:00", physical_pool: "warm", excluded_dates: ["2026-09-24"] },
        ...["cool", "warm"].map((physical_pool) => ({ day: "thursday", type: "lap_swim", start: "14:15", end: "15:15", physical_pool })),
      ], closures: [],
    };
    const page = await fixturePage(t, engine, `
      <div class="detail-root" data-schedule='${JSON.stringify(schedule)}'>
        <span data-field="status"></span><span data-field="next"></span>
        <section class="today-block"><ul class="today-block-list"></ul></section>
      </div><script type="module" src="/js/app.js"></script>`, { timezoneId: "Asia/Tokyo" });
    await page.goto(`${baseURL}/fixture`);
    await page.waitForFunction(() => document.querySelectorAll(".today-block-list li").length === 2);
    assert.deepEqual(await page.locator(".today-block-list li").evaluateAll((rows) => rows.map((row) => [row.dataset.pool, row.dataset.start])), [["cool", "14:15"], ["warm", "14:15"]]);
    assert.doesNotMatch(await page.locator('[data-field="status"]').textContent(), /OPEN/);
    await page.clock.fastForward(3 * 60 * 60_000);
    assert.match(await page.locator('[data-field="status"]').textContent(), /OPEN/);
  });

  test(`[${engine}] single-document session exclusions outlast narrower facility closures`, async (t) => {
    const schedule = {
      effective_start: "2026-09-01", effective_end: "2026-12-12", schedule_basis: "swim_schedule",
      sessions: [
        { day: "thursday", type: "lap_swim", start: "11:00", end: "15:00", excluded_dates: ["2026-09-24"] },
        { day: "thursday", type: "lap_swim", start: "16:00", end: "17:00" },
      ],
      closures: [{ start: "2026-09-24", end: "2026-09-24", start_time: "12:00", end_time: "14:00", reason: "Staff training", reason_code: "staff_training" }],
    };
    const page = await fixturePage(t, engine, `
      <table class="board"><tbody><tr data-type="pool" data-slug="single-pool" data-schedule='${JSON.stringify(schedule)}'>
        <td data-cell="status"></td><td data-cell="next"></td>
      </tr></tbody></table>
      <div class="detail-root" data-schedule='${JSON.stringify(schedule)}'>
        <span data-field="status"></span><span data-field="next"></span>
        <section class="today-block"><ul class="today-block-list"></ul></section>
      </div><script type="module" src="/js/app.js"></script>`, {
      time: "2026-09-24T18:30:00Z", timezoneId: "Asia/Tokyo",
    });
    await page.goto(`${baseURL}/fixture`);
    const rows = () => page.locator(".today-block-list li").evaluateAll((items) => items.map((item) => [item.dataset.start, item.dataset.end]));
    assert.deepEqual(await rows(), [["16:00", "17:00"]]);
    assert.doesNotMatch(await page.locator('[data-field="status"]').textContent(), /OPEN/);
    assert.notEqual(await page.locator('[data-cell="status"]').getAttribute("data-status-value"), "OPEN");
    assert.match(await page.locator('[data-cell="next"]').textContent(), /16:00/);
    await page.clock.fastForward(60 * 60_000);
    assert.deepEqual(await rows(), [["16:00", "17:00"]], "training must leave later swim times visible");
    assert.equal(await page.locator('[data-field="status"]').textContent(), "CLOSED 12:00–14:00");
    await page.clock.fastForward(2 * 60 * 60_000);
    assert.deepEqual(await rows(), [["16:00", "17:00"]], "the excluded session must stay absent after the facility reopens at 14:00");
    assert.doesNotMatch(await page.locator('[data-field="status"]').textContent(), /OPEN/);
    assert.notEqual(await page.locator('[data-cell="status"]').getAttribute("data-status-value"), "OPEN");
    await page.clock.fastForward(90 * 60_000);
    assert.match(await page.locator('[data-field="status"]').textContent(), /OPEN/);
    assert.equal(await page.locator('[data-cell="status"]').getAttribute("data-status-value"), "OPEN");
  });

  test(`[${engine}] a running Parent and Tot swim says who it is for and fits a phone`, async (t) => {
    const schedule = { schedules: [{
      effective_start: "2026-12-13", effective_end: "2026-12-31", schedule_basis: "swim_schedule",
      sessions: [
        { day: "sunday", type: "family_swim", start: "11:00", end: "12:00", audience: "parent_tot" },
        { day: "sunday", type: "family_swim", start: "12:30", end: "14:00" },
      ],
      closures: [],
    }] };
    const context = await browsers[engine].newContext({ viewport: { width: 390, height: 844 } });
    t.after(() => context.close());
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date("2026-12-27T19:30:00Z")); // Sunday 11:30 Pacific.
    // The real page and styles in each language, with a fixed schedule.
    await page.route("**/spots/balboa-pool/", async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/data-schedule=(["']).*?\1/s, () => `data-schedule="${JSON.stringify(schedule).replaceAll('"', "&quot;")}"`);
      await route.fulfill({ response, body });
    });
    for (const lang of ["en", "es", "fil", "vi", "zh-Hant"]) {
      const words = JSON.parse(readFileSync(join(ROOT, `data/i18n/${lang}.json`), "utf8"));
      await page.goto(`${baseURL}${lang === "en" ? "" : `/${lang}`}/spots/balboa-pool/`);
      const status = await page.locator('[data-field="status"]').textContent();
      assert.ok(status.includes(words.parent_tot), `${lang}: ${status}`);
      assert.ok(!status.includes(words.family), `${lang} must not say plain family swim: ${status}`);
      assert.deepEqual(await page.locator(".today-block .program").allTextContents(), [words.parent_tot, words.family]);
      const right = await page.locator(".today-block .row-label").first().evaluate((label) => label.getBoundingClientRect().right);
      assert.ok(right <= 390, `${lang}: the NOW marker ends at ${right}px on a 390px phone`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= 390, `${lang} scrolls sideways`);
    }
  });

  test(`[${engine}] the Now view says when an open swim is only for parents and tots`, async (t) => {
    const schedule = { effective_start: "2026-12-13", effective_end: "2026-12-31", schedule_basis: "swim_schedule", closures: [],
      sessions: [{ day: "sunday", type: "family_swim", start: "11:00", end: "12:00", audience: "parent_tot" }] };
    const page = await fixturePage(t, engine, `
      <table class="board"><tbody><tr data-type="pool" data-slug="tot-pool" data-schedule='${JSON.stringify(schedule)}'>
        <td data-cell="status"></td><td data-cell="next"></td>
      </tr></tbody></table><script type="module" src="/js/app.js"></script>`, { time: "2026-12-27T19:30:00Z", timezoneId: "Asia/Tokyo" });
    await page.goto(`${baseURL}/fixture`);
    assert.equal(await page.locator('[data-cell="status"]').getAttribute("data-status-value"), "OPEN");
    // Map popups show this same text.
    assert.match(await page.locator('[data-cell="next"]').textContent(), /PARENT & TOT \(UP TO 6\).*12:00/);
  });

  test(`[${engine}] undated source freshness expires at Pacific midnight in Tokyo`, async (t) => {
    const schedule = {
      effective_start: "2026-09-01", effective_end: "2026-09-14", schedule_basis: "swim_schedule",
      sessions: [
        { day: "monday", type: "lap_swim", start: "22:00", end: "23:59" },
        { day: "tuesday", type: "lap_swim", start: "00:00", end: "01:00" },
      ], closures: [],
    };
    const page = await fixturePage(t, engine, `
      <table class="board"><tbody><tr data-type="pool" data-slug="therapeutic-pool" data-access-mode="limited_public" data-schedule='${JSON.stringify(schedule)}'>
        <td data-cell="status"></td><td data-cell="next"></td>
      </tr></tbody></table>
      <div class="detail-root" data-schedule='${JSON.stringify(schedule)}'>
        <span data-field="status"></span><span data-field="next"></span>
        <section class="today-block"><ul class="today-block-list"></ul></section>
      </div><script type="module" src="/js/app.js"></script>`, {
      time: "2026-09-15T06:58:00Z", timezoneId: "Asia/Tokyo",
    });
    await page.goto(`${baseURL}/fixture`);
    assert.match(await page.locator('[data-field="status"]').textContent(), /OPEN/);
    assert.notEqual(await page.locator('[data-cell="status"]').getAttribute("data-status-value"), "CHECK");
    assert.equal(await page.locator(".today-block").isVisible(), true);
    await page.clock.fastForward(2 * 60_000);
    assert.equal(await page.locator('[data-cell="status"]').getAttribute("data-status-value"), "CHECK");
    assert.match(await page.locator('[data-field="status"]').textContent(), /NOT YET VERIFIED/);
    assert.equal(await page.locator(".today-block").isHidden(), true);
    assert.equal(await page.locator(".today-block-list li").count(), 0, "expired prior hours must not supply Tuesday swimming");
  });

  test(`[${engine}] closure-only board windows expire at Pacific midnight`, async (t) => {
    const schedule = { schedules: [{
      effective_start: "2026-09-09", effective_end: "2026-09-13", schedule_basis: "temporarily_closed",
      sessions: [], access_hours: [],
      closures: [{ start: "2026-09-09", end: "2026-09-13", reason: "Maintenance", reason_code: "maintenance" }],
    }] };
    const html = `
      <table class="board"><tbody><tr data-type="pool" data-slug="letterman" data-access-mode="limited_public" data-schedule='${JSON.stringify(schedule)}'>
        <td data-cell="status"></td><td data-cell="next"></td>
      </tr></tbody></table><script type="module" src="/js/app.js"></script>`;
    const page = await fixturePage(t, engine, html, {
      time: "2026-09-14T06:59:00Z", timezoneId: "Asia/Tokyo",
    });
    await page.route("**/fixture?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(`${baseURL}/fixture`);
    const status = page.locator('[data-cell="status"]');
    assert.equal(await status.getAttribute("data-status-value"), "CLOSED");
    assert.match(await page.locator('[data-cell="next"]').textContent(), /Sep 13/i);
    assert.equal(await page.locator("tr.is-open").count(), 0);
    await page.clock.fastForward(60_000);
    assert.equal(await status.getAttribute("data-status-value"), "CHECK");
    assert.equal(await page.locator("tr.is-open").count(), 0);

    await page.clock.setSystemTime(new Date("2026-09-13T17:00:00Z"));
    await page.goto(`${baseURL}/fixture?when=this-afternoon`);
    assert.equal(await status.getAttribute("data-status-value"), "CLOSED");
    await page.goto(`${baseURL}/fixture?when=tomorrow-afternoon`);
    assert.equal(await status.getAttribute("data-status-value"), "CHECK");
    assert.equal(await page.locator("tr.is-open").count(), 0);
  });

  test(`[${engine}] detail splits today's swim around a partial closure`, async (t) => {
    const schedule = {
      sessions: [{ day: "thursday", type: "lap_swim", start: "11:00", end: "15:00" }],
      closures: [{ start: "2026-09-24", end: "2026-09-24", start_time: "12:00", end_time: "14:00" }],
    };
    const page = await fixturePage(t, engine, `
      <div class="detail-root" data-schedule='${JSON.stringify(schedule)}'>
        <span data-field="status"></span><span data-field="next"></span>
        <section class="today-block"><ul class="today-block-list">
          <li data-start="11:00" data-end="15:00"><span class="time">11:00–15:00</span><span class="row-label"></span></li>
        </ul></section>
      </div><script type="module" src="/js/app.js"></script>`);
    await page.goto(`${baseURL}/fixture`);
    assert.match(await page.locator('[data-field="status"]').textContent(), /UNTIL 12:00/);
    await page.clock.fastForward(60_000);
    const rows = page.locator(".today-block-list li");
    assert.deepEqual(await rows.locator(".time").allTextContents(), ["11:00–12:00", "14:00–15:00"]);
    assert.deepEqual(await rows.locator(".row-label").allTextContents(), ["", "NEXT"]);
    await page.clock.fastForward(2 * 60 * 60_000);
    assert.equal(await page.locator(".today-block").isVisible(), true);
    assert.match(await page.locator('[data-field="status"]').textContent(), /UNTIL 15:00/);
    assert.deepEqual(await rows.locator(".row-label").allTextContents(), ["", "NOW"]);
  });

  const poolPage = (schedule) => `
      <script>window.SWIMFRANCISCO_I18N = ${JSON.stringify(englishLabels)}; window.told = []; window.posthog = { capture: (name, props) => window.told.push([name, props]) };</script>
      <div class="detail-root" data-slug="here" data-lat="37.75" data-lng="-122.45" data-official-url="https://example.org/pool"
           data-spots-url="/es/spots/" data-schedule='${JSON.stringify(schedule)}'>
        <span data-field="status"></span><span data-field="next"></span>
        <section class="today-block"><p class="today-block-heading"></p><ul class="today-block-list"></ul></section>
        <section class="day-block" hidden><div class="day-picker" role="group"></div><p class="day-block-heading"></p><p class="day-block-note" hidden></p><ul class="day-block-list"></ul></section>
        <section class="nearby-block" hidden><p class="nearby-block-heading">NEARBY</p><ul class="nearby-block-list"></ul></section>
        ${schedule.schedules.map((window) => `
        <section class="schedule-window" data-schedule-window="${window.effective_start}/${window.effective_end}">
          <button class="schedule-window-summary" aria-expanded="true">Dates</button>
          <div class="schedule-window-content"><table class="weekly-grid"><tbody><tr><td>grid</td></tr></tbody></table></div>
        </section>`).join("")}
      </div><script type="module" src="/js/app.js"></script>`;
  const winter = { schedules: [{
    effective_start: "2026-12-22", effective_end: "2027-01-02",
    sessions: [
      { day: "thursday", type: "lap_swim", start: "12:00", end: "14:00" },
      { day: "friday", type: "lap_swim", start: "09:00", end: "11:00" },
      { day: "saturday", type: "lap_swim", start: "10:00", end: "12:00" },
      { day: "sunday", type: "lap_swim", start: "10:00", end: "12:00" },
    ],
    closures: [{ start: "2027-01-01", end: "2027-01-01", reason: "Holiday Closure" }],
  }] };

  test(`[${engine}] a pool page answers for tomorrow and never lends it an ended schedule`, async (t) => {
    const page = await fixturePage(t, engine, poolPage(winter), { time: "2026-12-31T17:00:00Z", timezoneId: "Asia/Tokyo" });
    await page.route("**/agent/public-pools.json", (route) => route.fulfill({ status: 404 }));
    await page.goto(`${baseURL}/fixture`);
    const heading = page.locator(".day-block-heading");
    const note = page.locator(".day-block-note");
    const times = page.locator(".day-block-list .time");
    assert.equal(await heading.textContent(), "TOMORROW · FRIDAY");
    assert.equal(await note.textContent(), "CLOSED — HOLIDAY CLOSURE");
    assert.equal(await times.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.told.filter(([name]) => name === "pool_answer_shown")), [
      ["pool_answer_shown", { slug: "", basis: "swim", schedule: "verified", swim: "later_today", tomorrow: "closed", days_left: 2 }],
    ]);

    await page.clock.setSystemTime(new Date("2027-01-01T20:00:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(await heading.textContent(), "TOMORROW · SATURDAY");
    assert.deepEqual(await times.allTextContents(), ["10:00–12:00"]);
    assert.equal(await note.isHidden(), true);
    assert.equal(await page.locator(".schedule-window-content").isVisible(), true);

    // The last verified day: Sunday has weekly hours, but nothing confirms them.
    await page.clock.setSystemTime(new Date("2027-01-02T20:00:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(await note.textContent(), "SCHEDULE NOT YET VERIFIED");
    assert.equal(await times.count(), 0);
    assert.equal(await page.evaluate(() => window.told.filter(([name]) => name === "pool_answer_shown").length), 1, "a refresh is not another page view");

    // A tab left open past the last day folds the old hours away once.
    const grid = page.locator(".schedule-window-content");
    assert.equal(await grid.isVisible(), true);
    await page.clock.setSystemTime(new Date("2027-01-03T20:00:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(await grid.isVisible(), false);
    await page.locator(".schedule-window-summary").click();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(await grid.isVisible(), true, "a refresh keeps the hours the visitor reopened");
  });

  test(`[${engine}] the day picker answers for any day this week and follows the calendar`, async (t) => {
    const page = await fixturePage(t, engine, poolPage(winter), { time: "2026-12-29T17:00:00Z", timezoneId: "Asia/Tokyo" });
    await page.route("**/agent/public-pools.json", (route) => route.fulfill({ status: 404 }));
    await page.goto(`${baseURL}/fixture`);
    const days = page.locator(".day-picker button");
    const pressed = page.locator('.day-picker button[aria-pressed="true"]');
    const heading = page.locator(".day-block-heading");
    const times = page.locator(".day-block-list .time");
    const note = page.locator(".day-block-note");
    const restore = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    // From Tuesday, December 29.
    assert.deepEqual(await days.allTextContents(), ["WED", "THU", "FRI", "SAT", "SUN", "MON"]);
    assert.equal(await pressed.textContent(), "WED");
    assert.equal(await heading.textContent(), "TOMORROW · WEDNESDAY");
    assert.equal(await note.textContent(), "NO DROP-IN HOURS");

    await days.filter({ hasText: "THU" }).click();
    assert.equal(await heading.textContent(), "THURSDAY · DEC 31, 2026");
    assert.deepEqual(await times.allTextContents(), ["12:00–14:00"]);
    assert.equal(await note.isHidden(), true);
    await days.filter({ hasText: "FRI" }).click();
    assert.equal(await note.textContent(), "CLOSED — HOLIDAY CLOSURE");
    assert.equal(await times.count(), 0);
    await days.filter({ hasText: "SUN" }).click();
    assert.equal(await note.textContent(), "SCHEDULE NOT YET VERIFIED", "the ended schedule's Sunday hours must not appear");
    assert.deepEqual(await days.evaluateAll((nodes) => nodes.map((node) => node.dataset.state)),
      ["no_swims", "swims", "closed", "swims", "unverified", "unverified"]);
    assert.deepEqual(await page.evaluate(() => window.told.filter(([name]) => name === "pool_day_selected").map(([, props]) => props)), [
      { slug: "", days_ahead: 2, state: "swims" },
      { slug: "", days_ahead: 3, state: "closed" },
      { slug: "", days_ahead: 5, state: "unverified" },
    ]);

    // A refresh keeps the choice and the keyboard position. Midnight keeps the date.
    await days.filter({ hasText: "SAT" }).focus();
    await page.keyboard.press("Enter");
    await restore();
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "SAT");
    await page.clock.setSystemTime(new Date("2026-12-30T17:00:00Z"));
    await restore();
    assert.deepEqual(await days.allTextContents(), ["THU", "FRI", "SAT", "SUN", "MON", "TUE"]);
    assert.equal(await heading.textContent(), "SATURDAY · JAN 2, 2027");
    // Once the chosen day arrives, the picker returns to tomorrow.
    await page.clock.setSystemTime(new Date("2027-01-02T17:00:00Z"));
    await restore();
    assert.equal(await heading.textContent(), "TOMORROW · SUNDAY");
  });

  test(`[${engine}] a facility-hours-only pool shows access hours and its coming closure`, async (t) => {
    const club = { schedules: [{ effective_start: "2026-12-01", effective_end: "2027-01-03",
      access_hours: [{ day: "saturday", start: "07:30", end: "16:30" }],
      closures: [{ start: "2026-12-28", end: "2027-01-03", reason: "Maintenance" }] }] };
    const page = await fixturePage(t, engine, poolPage(club), { time: "2026-12-25T18:00:00Z" });
    await page.route("**/agent/public-pools.json", (route) => route.fulfill({ status: 404 }));
    await page.goto(`${baseURL}/fixture`);
    assert.equal(await page.locator(".day-block").isVisible(), true);
    assert.match(await page.locator(".day-block-list").textContent(), /07:30–16:30ACCESS/);
    await page.locator(".day-picker button").nth(2).click();
    assert.equal(await page.locator(".day-block-note").textContent(), "CLOSED — MAINTENANCE");
  });

  test(`[${engine}] a closure without a specific reason says closed once`, async (t) => {
    const schedule = { schedules: [{ effective_start: "2026-12-01", effective_end: "2027-01-07", sessions: [],
      closures: [{ start: "2026-12-25", end: "2027-01-07", reason: "Scheduled closure", reason_code: "other" }] }] };
    const labels = readFileSync(join(ROOT, "data/i18n/dynamic-labels.json"), "utf8");
    const page = await fixturePage(t, engine, `<script>window.SWIMFRANCISCO_DYNAMIC_LABELS = { closure_reason: ${labels}.closure_reason };</script>${poolPage(schedule)}`, { time: "2026-12-31T18:00:00Z" });
    await page.route("**/agent/public-pools.json", (route) => route.fulfill({ status: 404 }));
    await page.goto(`${baseURL}/fixture`);
    assert.equal(await page.locator('[data-field="status"]').textContent(), "CLOSED TODAY");
    assert.equal(await page.locator(".day-block-note").textContent(), "CLOSED");
  });

  test(`[${engine}] a long closure reason wraps on a narrow phone`, async (t) => {
    const schedule = { schedules: [{ effective_start: "2026-12-01", effective_end: "2027-01-07", sessions: [],
      closures: [{ start: "2026-12-25", end: "2027-01-07", reason: "Closed for repairs; anticipated reopening summer 2026" }] }] };
    const page = await fixturePage(t, engine, `<link rel="stylesheet" href="/main.css">${poolPage(schedule)}`, { time: "2026-12-31T18:00:00Z" });
    await page.setViewportSize({ width: 320, height: 700 });
    await page.route("**/agent/public-pools.json", (route) => route.fulfill({ status: 404 }));
    await page.goto(`${baseURL}/fixture`);
    const note = page.locator(".day-block-note");
    assert.match(await note.textContent(), /REOPENING SUMMER 2026/);
    const right = await note.evaluate((node) => { const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect().right; });
    assert.ok(right <= 320, `the note ends at ${right}px`);
  });

  test(`[${engine}] a lapsed schedule folds away behind a warning and the official link`, async (t) => {
    const page = await fixturePage(t, engine, poolPage(winter), { time: "2027-01-03T18:30:00Z" });
    await page.route("**/agent/public-pools.json", (route) => route.fulfill({ status: 404 }));
    await page.goto(`${baseURL}/fixture`);
    const notice = page.locator(".schedule-expired-notice");
    assert.match(await notice.textContent(), /haven't confirmed new hours yet.*Schedule ended Jan 2, 2027/i);
    assert.equal(await notice.locator("a").getAttribute("href"), "https://example.org/pool");
    assert.equal(await page.locator(".schedule-window-content").isVisible(), false);
    assert.equal(await page.locator(".today-block").isHidden(), true);
    assert.equal(await page.locator(".day-block").isHidden(), true, "two unverified days need one warning, not two");
    await page.locator(".schedule-window-summary").click();
    assert.equal(await page.locator(".schedule-window-content").isVisible(), true, "the old hours stay available");
  });

  test(`[${engine}] nearby swims appear only when this pool has none running`, async (t) => {
    let requests = 0;
    const near = { slug: "near", name: "Near Pool", lat: 37.76, lng: -122.45, schedules: [{ effective_start: "2026-12-01", effective_end: "2026-12-31",
      sessions: [{ day: "thursday", type: "family_swim", start: "09:00", end: "11:00" }] }] };
    const page = await fixturePage(t, engine, poolPage(winter), { time: "2026-12-31T18:00:00Z" });
    await page.route("**/agent/public-pools.json", (route) => { requests += 1; return route.fulfill({ json: [near, { ...near, slug: "here" }] }); });
    await page.goto(`${baseURL}/fixture`);
    const row = page.locator(".nearby-block-list li");
    await row.waitFor({ state: "attached" });
    assert.equal(await row.count(), 1);
    assert.match(await row.textContent(), /Near Pool.*FAMILY · OPEN UNTIL 11:00.*0\.7 mi/);
    const link = row.locator("a");
    assert.equal(await link.getAttribute("href"), "/es/spots/near/");
    await link.evaluate((node) => { node.addEventListener("click", (event) => event.preventDefault()); node.click(); });
    assert.deepEqual(await page.evaluate(() => window.told.find(([name]) => name === "spot_opened")),
      ["spot_opened", { slug: "near", spot_type: "pool", source: "nearby", status_at_click: "OPEN" }]);

    await page.clock.setSystemTime(new Date("2026-12-31T20:30:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(await page.locator(".nearby-block").isHidden(), true, "this pool's own lap swim is running");
    await page.clock.setSystemTime(new Date("2026-12-31T23:30:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(await page.locator(".nearby-block").isHidden(), true, "nothing nearby is left today");
    assert.equal(requests, 1);
  });

  test(`[${engine}] feedback sends once, keeps the text after a failure, and never sends it to analytics`, async (t) => {
    const context = await browsers[engine].newContext(devices["iPhone 13"]);
    t.after(() => context.close());
    const page = await context.newPage();
    const posts = [];
    let status = 503;
    await page.route("**/ingest/**", (route) => route.abort());
    // A late conditions failure would otherwise land among the events below.
    await page.route("**/api/conditions", (route) => route.fulfill({ json: {} }));
    await page.route("**/api/feedback", (route) => { posts.push(route.request().postDataJSON()); return route.fulfill({ status }); });
    await page.goto(`${baseURL}/es/spots/sava-pool/`);
    await page.evaluate(() => { window.told = []; window.posthog = { capture: (...args) => window.told.push(args) }; });
    const words = JSON.parse(readFileSync(join(ROOT, "data/i18n/es.json"), "utf8"));
    const form = page.locator("[data-feedback]");
    await form.locator("summary").tap();
    await form.locator("textarea").fill("  Falta la piscina de los domingos  ");
    await form.locator("button").tap();
    await page.waitForFunction((text) => document.querySelector("[data-feedback-status]").textContent === text, words.feedback_failed);
    assert.match(await form.locator("textarea").inputValue(), /domingos/);
    assert.deepEqual(await page.evaluate(() => window.told), []);
    status = 204;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    await page.unroute("**/api/feedback");
    await page.route("**/api/feedback", async (route) => { posts.push(route.request().postDataJSON()); await held; return route.fulfill({ status }); });
    await form.locator("button").tap();
    await page.waitForFunction(() => document.querySelector("[data-feedback] button").disabled);
    assert.equal(await form.locator("textarea").isEditable(), false, "text typed while sending would be lost");
    release();
    await page.waitForFunction((text) => document.querySelector("[data-feedback-status]").textContent === text, words.feedback_thanks);
    assert.equal(await form.locator("textarea").inputValue(), "");
    assert.equal(await form.locator("textarea").isEditable(), true);
    // Phones keep a navigation bar over the bottom of the page.
    assert.equal(await form.locator("[data-feedback-status]").evaluate((node) => {
      const { left, top, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(left + 5, top + height / 2));
    }), true, "the visitor must see that the message was sent");
    assert.deepEqual(posts, Array(2).fill({ message: "Falta la piscina de los domingos", page: "/es/spots/sava-pool/" }));
    assert.deepEqual(await page.evaluate(() => window.told), [["feedback_sent", { page: "/es/spots/sava-pool/" }]]);
    const box = await form.locator("button").boundingBox();
    assert.ok(box.height >= 40, "the send button must be easy to tap");
  });

  test(`[${engine}] detail replaces stale today rows and rolls over at Pacific midnight`, async (t) => {
    const schedule = { schedules: [
      {
        effective_start: "2026-09-01", effective_end: "2026-09-05",
        sessions: [
          { day: "friday", type: "lap_swim", start: "07:30", end: "09:00" },
          { day: "saturday", type: "family_swim", start: "14:00", end: "15:30" },
          { day: "saturday", type: "lap_swim", start: "11:30", end: "12:45" },
          { day: "saturday", type: "lessons", start: "09:00", end: "11:00" },
        ],
      },
      {
        effective_start: "2026-09-07", effective_end: "2026-09-30",
        sessions: [{ day: "monday", type: "senior_swim", start: "10:00", end: "11:00" }],
      },
    ] };
    const page = await fixturePage(t, engine, `
      <div class="detail-root" data-schedule='${JSON.stringify(schedule)}'>
        <span data-field="status"></span><span data-field="next"></span>
        <section class="today-block" data-day="thursday">
          <p class="today-block-heading">TODAY · THURSDAY</p>
          <ul class="today-block-list"><li>stale Thursday sessions</li></ul>
        </section>
        <section class="schedule-window" data-schedule-window="2026-09-01/2026-09-05">
        <button class="schedule-window-summary" aria-expanded="true">Sep 1–5</button>
        <div class="schedule-window-content">
        <table class="weekly-grid"><thead><tr>
          <th data-day="thursday" data-today="true">THU</th>
          <th data-day="friday">FRI</th><th data-day="saturday">SAT</th>
        </tr></thead><tbody><tr>
          <td data-day="thursday" data-today="true"></td>
          <td data-day="friday"></td><td data-day="saturday"></td>
        </tr></tbody></table>
        <section data-dated-notices><div data-notice-start="2026-09-04" data-notice-end="2026-09-04">Old notice</div></section>
        </div>
        </section>
        <section class="schedule-window" data-schedule-window="2026-09-07/2026-09-30">
        <button class="schedule-window-summary" aria-expanded="true">Sep 7–30</button>
        <div class="schedule-window-content">
            <table class="weekly-grid"><thead><tr><th data-day="monday">MON</th></tr></thead>
              <tbody><tr><td data-day="monday">10:00–11:00</td></tr></tbody></table>
            <section data-dated-notices>
              <div data-notice-start="2026-09-08" data-notice-end="2026-09-08">New notice</div>
              <div data-notice-start="2026-09-25" data-notice-end="2026-09-25">Later notice</div>
            </section>
        </div>
        </section>
        <p class="meta-effective">Stale window dates</p>
      </div><script type="module" src="/js/app.js"></script>`, {
      time: "2026-09-05T06:59:00Z", timezoneId: "Asia/Tokyo",
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${baseURL}/fixture`);
    assert.equal(await page.locator(".today-block-heading").textContent(), "TODAY · FRIDAY");
    assert.deepEqual(await page.locator(".today-block .time").allTextContents(), ["07:30–09:00"]);
    assert.deepEqual(await page.locator('[data-today="true"]').evaluateAll((cells) => cells.map((cell) => cell.dataset.day)), ["friday", "friday"]);

    await page.clock.fastForward(60_000);
    assert.equal(await page.locator(".today-block-heading").textContent(), "TODAY · SATURDAY");
    assert.deepEqual(await page.locator(".today-block .time").allTextContents(), ["11:30–12:45", "14:00–15:30"]);
    assert.deepEqual(await page.locator(".row-label").allTextContents(), ["NEXT", ""]);
    assert.deepEqual(await page.locator('[data-today="true"]').evaluateAll((cells) => cells.map((cell) => cell.dataset.day)), ["saturday", "saturday"]);

    await page.clock.fastForward(24 * 60 * 60_000);
    assert.equal(await page.locator(".today-block").isHidden(), true, "a gap after the old schedule expires must not show its rows");
    const activeWindow = page.locator('[data-schedule-window] .schedule-window-summary[aria-expanded="true"]').locator("..");
    assert.equal(await activeWindow.getAttribute("data-schedule-window"), "2026-09-07/2026-09-30");
    assert.equal(await activeWindow.locator(".weekly-grid td").textContent(), "10:00–11:00", "the weekly grid must change with the selected window");
    assert.equal(await page.locator('[data-notice-start="2026-09-08"]').isVisible(), true);
    assert.equal(await page.locator('[data-notice-start="2026-09-25"]').getAttribute("hidden"), "", "a notice beyond fourteen days stays compact");
    assert.match(await page.locator(".meta-effective").textContent(), /Sep 7, 2026.*Sep 30, 2026/i);
    assert.doesNotMatch(await page.locator('[data-field="status"]').textContent(), /CLOSED/);
    assert.equal(await page.locator('[data-today="true"]').count(), 0, "a day absent from the grid must clear the old highlight");

    await page.clock.fastForward(24 * 60 * 60_000);
    assert.equal(await page.locator(".today-block-heading").textContent(), "TODAY · MONDAY");
    assert.deepEqual(await page.locator(".today-block .time").allTextContents(), ["10:00–11:00"]);
    assert.equal(await page.locator(".today-block").isVisible(), true, "a new schedule window must supply today's rows");

    await page.clock.setSystemTime(new Date("2026-09-11T19:00:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(await page.locator('[data-notice-start="2026-09-25"]').getAttribute("hidden"), null, "the same build reveals a notice when it enters the fourteen-day horizon");

    await page.clock.setSystemTime(new Date("2026-10-05T19:00:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const lapsedWindow = page.locator('[data-schedule-window="2026-09-07/2026-09-30"]');
    assert.equal(await activeWindow.count(), 0, "no ended schedule stays open");
    assert.equal(await lapsedWindow.locator(".schedule-expired-notice").isVisible(), true);
    assert.match(await lapsedWindow.locator(".schedule-expired-notice").textContent(), /Schedule ended/i);
    assert.equal(await lapsedWindow.locator('[data-today="true"]').count(), 0, "an expired grid must not highlight today");

    await page.clock.setSystemTime(new Date("2026-09-06T03:54:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(await page.locator(".today-block-heading").textContent(), "TODAY · SATURDAY", "restoring a tab must refresh the date without waiting for the timer");
    assert.deepEqual(await page.locator(".today-block .time").allTextContents(), ["11:30–12:45", "14:00–15:30"]);
    assert.equal(await page.locator('[data-schedule-window] .schedule-window-summary[aria-expanded="true"]').locator("..").getAttribute("data-schedule-window"), "2026-09-01/2026-09-05");
    assert.equal(await page.locator('[data-schedule-window="2026-09-01/2026-09-05"] [data-dated-notices]').getAttribute("hidden"), "", "yesterday's notice must disappear when a tab is restored");
    assert.deepEqual(errors, []);
  });

  test(`[${engine}] Pool detail shows Saturday in Pacific time even when the visitor is on Sunday`, async (t) => {
    const context = await browsers[engine].newContext({ timezoneId: "Asia/Tokyo" });
    t.after(() => context.close());
    const page = await context.newPage();
    const saturday = scheduledDay(6);
    await page.clock.setFixedTime(new Date(saturday.iso + "T23:00:00Z"));
    await page.goto(`${baseURL}/spots/balboa-pool/`);
    assert.equal(await page.locator(".today-block-heading").textContent(), "TODAY · SATURDAY");
    assert.deepEqual(await page.locator(".today-block .time").allTextContents(), saturday.times);
    assert.equal(await page.locator('.weekly-grid-dayhead[data-today="true"]').getAttribute("data-day"), "saturday");
    assert.equal(await page.locator('[data-day="friday"][data-today="true"]').count(), 0);
    const spanish = JSON.parse(readFileSync(join(ROOT, "data/i18n/es.json"), "utf8"));
    await page.goto(`${baseURL}/es/spots/balboa-pool/`);
    assert.equal(await page.locator(".today-block-heading").textContent(), "HOY · SÁBADO");
    assert.deepEqual(await page.locator(".today-block .program").allTextContents(), saturday.programs.map(key => spanish[key]));

    const withoutScripts = await browsers[engine].newContext({ javaScriptEnabled: false });
    t.after(() => withoutScripts.close());
    const staticPage = await withoutScripts.newPage();
    await staticPage.goto(`${baseURL}/spots/balboa-pool/`);
    assert.equal(await staticPage.locator(".today-block").isHidden(), true, "static HTML must not claim the build weekday is today");
    assert.equal(await staticPage.locator('[data-field="status"]').textContent(), "—", "static HTML must not flash an OPEN claim");
    assert.equal(await staticPage.locator('[data-today="true"]').count(), 0);
    assert.equal(
      await staticPage.locator("[data-schedule-window]").evaluateAll((windows) => windows.every((window) => window.querySelector("table.weekly-grid"))),
      true,
      "every weekly timetable must remain in the document without scripts",
    );
    assert.equal(
      await staticPage.locator("[data-schedule-window]").evaluateAll((windows) => windows.every((window) => window.querySelector(".schedule-window-summary")?.getAttribute("aria-expanded") === "true")),
      true,
      "every dated schedule window must remain expanded without scripts",
    );
    const staticWindow = staticPage.locator("[data-schedule-window]").first();
    await staticWindow.locator(".schedule-window-summary").evaluate((button) => button.setAttribute("aria-expanded", "false"));
    await staticWindow.locator(".schedule-window-content").evaluate((content) => { content.hidden = true; });
    await staticPage.emulateMedia({ media: "print" });
    assert.equal(
      await staticWindow.locator(".schedule-window-content").isVisible(),
      true,
      "print CSS must include a collapsed schedule window without scripts",
    );
  });

  test(`[${engine}] print exposes every dated notice and restores screen state`, async (t) => {
    const schedule = { schedules: [{
      effective_start: "2026-09-01", effective_end: "2026-09-30",
      sessions: [{ day: "saturday", type: "lap_swim", start: "10:00", end: "11:00" }],
      closures: [], access_exceptions: [],
    }] };
    const page = await fixturePage(t, engine, `
      <div class="detail-root" data-schedule='${JSON.stringify(schedule)}'>
        <section class="schedule-window" data-schedule-window="2026-09-01/2026-09-30">
          <button class="schedule-window-summary" aria-expanded="true">Sep 1–30</button>
          <div class="schedule-window-content">
            <table class="weekly-grid"><tbody><tr><td>10:00–11:00</td></tr></tbody></table>
            <section class="closure-banners" data-dated-notices>
              <div class="closure-banner" data-notice-kind="closure" data-notice-start="2026-09-25" data-notice-end="2026-09-25">Closure beyond the horizon</div>
              <div class="closure-banner" data-notice-kind="access-exception" data-notice-start="2026-09-25" data-notice-end="2026-09-25">Access change beyond the horizon</div>
            </section>
          </div>
        </section>
      </div><script type="module" src="/js/app.js"></script>`, {
      time: "2026-09-05T18:00:00Z", timezoneId: "Asia/Tokyo",
    });
    await page.goto(`${baseURL}/fixture`);
    const scheduleWindow = page.locator("[data-schedule-window]");
    const notices = page.locator("[data-notice-kind]");
    assert.equal(await notices.first().getAttribute("hidden"), "", "future notices start outside the screen horizon");
    await scheduleWindow.locator(".schedule-window-summary").evaluate((button) => button.setAttribute("aria-expanded", "false"));
    await scheduleWindow.locator(".schedule-window-content").evaluate((content) => { content.hidden = true; });
    await page.emulateMedia({ media: "print" });
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
    assert.equal(await scheduleWindow.locator(".schedule-window-summary").getAttribute("aria-expanded"), "true", "print must expand collapsed windows");
    assert.equal(await scheduleWindow.locator(".schedule-window-content").isVisible(), true);
    assert.equal(await notices.first().isVisible(), true, "print must include a closure beyond fourteen days");
    assert.equal(await notices.nth(1).isVisible(), true, "print must include an access exception beyond fourteen days");
    await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
    assert.equal(await scheduleWindow.locator(".schedule-window-summary").getAttribute("aria-expanded"), "false", "print must restore the collapsed window");
    assert.equal(await notices.first().getAttribute("hidden"), "", "print must restore the closure horizon");
    assert.equal(await notices.nth(1).getAttribute("hidden"), "", "print must restore the access exception horizon");
  });

  test(`[${engine}] detail conditions retry, refresh, and clear withdrawn readings`, async (t) => {
    const page = await fixturePage(t, engine, `
      <div class="bulletin-strip" data-bay-slugs="aquatic-park"><span data-bay-temp-strip>—</span></div>
      <section class="conditions" data-slug="aquatic-park"><span data-field="water_temp">—</span><span data-field="tide">—</span></section>
      <script type="module" src="/js/app.js"></script>`);
    let requests = 0;
    let conditions = { "aquatic-park": {
      water_temp_f: 58, temp_stale: true,
      tide: { predictions: [{ time: "2026-09-24T12:01:00", type: "H", value_ft: 4 }] },
    } };
    await page.route("**/api/conditions", (route) => {
      requests += 1;
      return route.fulfill({ status: requests === 1 ? 503 : 200, json: conditions });
    });
    await page.goto(`${baseURL}/fixture`);
    await page.waitForFunction(() => document.querySelector('[data-field="water_temp"]').textContent === "—");
    const retry = page.waitForResponse("**/api/conditions");
    await page.clock.fastForward(60_000);
    await retry;
    await page.waitForFunction(() => document.querySelector('[data-field="water_temp"]').textContent === "58°F");
    assert.equal(requests, 2);
    assert.equal(await page.locator('[data-field="water_temp"]').getAttribute("data-temp-stale"), "true");
    assert.match(await page.locator('[data-field="tide"]').textContent(), /12:01/);
    await page.clock.fastForward(2 * 60_000);
    assert.equal(await page.locator('[data-field="tide"]').textContent(), "—");
    assert.equal(requests, 2, "minute updates must respect the fetch throttle");

    conditions = { "aquatic-park": { water_temp_f: null, water_temp_c: null, tide: null } };
    await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }));
    await page.clock.fastForward(15 * 60_000);
    assert.equal(requests, 2, "hidden detail pages must not poll");
    const refreshed = page.waitForResponse("**/api/conditions");
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await refreshed;
    await page.waitForFunction(() => document.querySelector('[data-field="water_temp"]').textContent === "—");
    assert.equal(requests, 3);
    assert.equal(await page.locator('[data-bay-temp-strip]').textContent(), "—");
    assert.equal(await page.locator('[data-field="water_temp"]').getAttribute("data-temp-stale"), null);
  });

  test(`[${engine}] a beach page tells swimmers to stay out, survives an outage and clears a cancelled alert`, async (t) => {
    const context = await browsers[engine].newContext(devices["iPhone 13"]);
    t.after(() => context.close());
    const page = await context.newPage();
    await page.clock.install({ time: new Date("2026-12-25T23:58:00Z") });
    await page.clock.pauseAt(new Date("2026-12-26T00:00:00Z"));
    const surf = { event: "High Surf Advisory", onset: "2026-12-27T00:00:00Z", ends: "2026-12-28T00:00:00Z" };
    const beach = { event: "Beach Hazards Statement", onset: "2026-12-25T21:32:00Z", ends: "2026-12-27T00:00:00Z" };
    let reply = { json: { checked_at: "2026-12-26T00:00:00Z", alerts: [surf, beach] } };
    await page.route("**/ingest/**", (route) => route.abort());
    await page.route("**/api/conditions", (route) => route.fulfill({ status: 503 }));
    await page.route("**/api/alerts", (route) => route.fulfill(reply));
    const block = page.locator("[data-alerts]");
    const advice = page.locator("[data-alerts-advice]");
    await page.goto(`${baseURL}/spots/aquatic-park/`);
    await advice.waitFor();
    assert.equal(await advice.textContent(), "Stay out of the water.");
    assert.deepEqual((await page.locator("[data-alerts-list] li").allTextContents()).map((text) => text.replaceAll("\u202f", " ")), [
      "Dangerous beach conditions until Sat, Dec 26, 4:00 PM PT",
      "High surf from Sat, Dec 26, 4:00 PM PT until Sun, Dec 27, 4:00 PM PT",
    ]);
    const top = await block.evaluate((node) => node.getBoundingClientRect().top);
    assert.ok(top < await page.locator(".conditions").evaluate((node) => node.getBoundingClientRect().top), "alerts come before the temperature");

    const later = async (time) => { await page.clock.setSystemTime(new Date(time)); await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); await page.waitForTimeout(150); };
    reply = { status: 502 };
    await later("2026-12-26T00:10:00Z");
    assert.equal(await advice.textContent(), "Stay out of the water.", "an outage keeps the last alerts");
    assert.match(await page.locator("[data-alerts-checked]").textContent(), /could not be loaded\. Checked Fri, Dec 25, 4:00/, "and says when they were checked");
    reply = { json: { checked_at: "2026-12-26T00:20:00Z", alerts: [] } };
    await later("2026-12-26T00:20:00Z");
    assert.equal(await advice.isHidden(), true, "an early cancellation clears the advice");
    assert.match(await block.textContent(), /See current alerts/);
    assert.doesNotMatch(await block.textContent(), /no alerts|safe/i);

    reply = { json: { checked_at: "2026-12-26T00:25:30Z", alerts: [{ event: "Meteotsunami Warning", severity: "Extreme", onset: null, ends: null }] } };
    await later("2026-12-26T00:25:30Z");
    assert.equal(await page.locator("[data-alerts-list] li").textContent(), "Meteotsunami Warning");
    assert.equal(await page.locator("[data-alerts-list] [lang=en]").textContent(), "Meteotsunami Warning");
    assert.equal(await advice.textContent(), "Stay out of the water.");
    reply = { json: { checked_at: "2026-12-26T00:31:00Z", alerts: [] } };
    await later("2026-12-26T00:31:00Z");

    // An outage after a quiet answer must not look like another quiet answer.
    reply = { status: 502 };
    await later("2026-12-26T00:37:00Z");
    assert.equal(await page.locator("[data-alerts-checked]").textContent(), "Alerts could not be loaded.");
    await page.reload();
    await page.locator("[data-alerts-checked]").filter({ hasText: "Alerts could not be loaded." }).waitFor();
    assert.equal(await advice.isHidden(), true);

    reply = { json: { checked_at: "2026-12-26T00:45:00Z", alerts: [{ event: "Meteotsunami Warning", severity: "Extreme", onset: null, ends: "2026-12-27T00:00:00Z" }] } };
    await page.goto(`${baseURL}/es/spots/ocean-beach/`);
    await page.locator("[data-alerts-list] li").waitFor();
    assert.equal(await page.locator("[data-alerts-list] [lang=en]").textContent(), "Meteotsunami Warning", "only the official name is English");
    assert.match(await page.locator("[data-alerts-list] li").textContent(), /^Meteotsunami Warning hasta /);

    reply = { json: { checked_at: "2026-12-26T00:50:00Z", alerts: [beach] } };
    for (const lang of ["es", "fil", "vi", "zh-Hant"]) {
      const words = JSON.parse(readFileSync(join(ROOT, `data/i18n/${lang}.json`), "utf8"));
      await page.goto(`${baseURL}/${lang}/spots/ocean-beach/`);
      await advice.waitFor();
      assert.equal(await advice.textContent(), words.alert_advice_avoid);
      assert.doesNotMatch(await block.textContent(), /%\{|until|Dangerous/, lang);
    }
  });

  test(`[${engine}] map refresh preserves markers and open popups`, async (t) => {
    const page = await fixturePage(t, engine, `
      <div id="map-view" style="height:600px;width:800px"></div>
      <link rel="stylesheet" href="/vendor/leaflet.css">
      <script src="/vendor/leaflet.js"></script>
      <script type="module">
        import { mountMap } from "/js/map.js";
        window.mapSnapshot = { entries: [{ slug: "test-pool", type: "pool", lat: 37.7749, lng: -122.4459,
          name: "Test Pool", href: "/spots/test-pool/", typeLabel: "Pool", status: "AVAILABLE", nextText: "LAP 12:00–15:00" }] };
        window.mountTestMap = (options = {}) => mountMap(document, { snapshot: window.mapSnapshot, ...options });
        window.mapController = window.mountTestMap();
      </script>`);
    await page.route("**/api/map-config", (route) => route.fulfill({ json: { carto_basemap_key: "test-carto-key" } }));
    await page.route("https://*.basemaps.cartocdn.com/**", (route) => route.abort());
    await page.goto(`${baseURL}/fixture`);
    await page.locator(".sf-marker-open").waitFor();
    assert.match(await page.locator(".sf-marker").getAttribute("aria-label"), /test pool.*AVAILABLE/i);
    await page.evaluate(() => { window.retainedMarker = document.querySelector(".sf-marker"); });
    await page.locator(".sf-marker").click();
    assert.equal(await page.locator(".sf-map-popup").isVisible(), true);
    await page.evaluate(() => {
      window.mapController.update(window.mapSnapshot);
    });
    assert.equal(await page.evaluate(() => window.retainedMarker === document.querySelector(".sf-marker")), true);
    assert.equal(await page.locator(".sf-map-popup").isVisible(), true);
    await page.evaluate(() => {
      window.mapSnapshot.entries[0].nextText = "LAP 14:00–15:00";
      window.mapController.update(window.mapSnapshot);
    });
    assert.match(await page.locator(".sf-map-popup").textContent(), /14:00–15:00/);
    assert.equal(await page.locator(".sf-map-popup").isVisible(), true);
    for (const status of ["LIMITED", "ACCESS", "CLOSED"]) {
      await page.evaluate((value) => {
        window.mapSnapshot.entries[0].status = value;
        window.mapController.update(window.mapSnapshot);
      }, status);
      assert.equal(await page.locator(".sf-marker-open").count(), status === "LIMITED" ? 1 : 0);
      assert.equal(await page.locator(".sf-marker-access").count(), status === "ACCESS" ? 1 : 0);
      assert.match(await page.locator(".sf-marker").getAttribute("aria-label"), new RegExp(`test pool.*${status}`, "i"));
      assert.equal(await page.locator(".sf-marker").getAttribute("title"), await page.locator(".sf-marker").getAttribute("aria-label"));
    }
    await page.evaluate(() => {
      window.mapSnapshot.entries[0].hidden = true;
      window.mapController.update(window.mapSnapshot);
    });
    assert.equal(await page.locator(".sf-marker").count(), 0);
    await page.evaluate(() => {
      window.mapController.dispose();
      window.mapController.dispose();
      window.mapSnapshot.entries[0].hidden = false;
      window.mapController.update(window.mapSnapshot);
    });
    assert.equal(await page.locator(".sf-marker").count(), 0, "a disposed map ignores updates");
    await page.evaluate(() => { window.mapController = window.mountTestMap(); });
    assert.equal(await page.locator(".sf-marker").count(), 1, "the same container can be mounted again");
    const lateLayers = await page.evaluate(async () => {
      window.mapController.dispose();
      let finish;
      let layers = 0;
      const pendingMap = window.mountTestMap({
        fetch: () => new Promise((resolve) => { finish = resolve; }),
        L: { ...window.L, tileLayer(...args) { layers++; return window.L.tileLayer(...args); } },
      });
      pendingMap.dispose();
      finish({ ok: true, json: async () => ({ carto_basemap_key: "late-key" }) });
      await pendingMap.ready;
      return layers;
    });
    assert.equal(lateLayers, 0, "configuration completing after disposal must not create a basemap layer");
  });

  test(`[${engine}] board hydrates: statuses computed, no page errors`, async (t) => {
    const { page, errors } = await boardPage(t, engine);
    const pill = await page.locator('[data-cell="status"] .status-pill').first().textContent();
    assert.notEqual(pill.trim(), "—", "status pills still show em-dash placeholders — JS never ran");
    assert.deepEqual(await page.evaluate(() => Object.keys(window.SWIMFRANCISCO_DYNAMIC_LABELS)), ["closure_reason"]);
    assert.deepEqual(errors, []);
  });

  test(`[${engine}] a decorative bulletin does not request conditions`, async (t) => {
    const page = await fixturePage(t, engine, '<div class="bulletin-strip">Field notes</div><script type="module" src="/js/app.js"></script>');
    let requests = 0;
    await page.route("**/api/conditions", (route) => { requests++; return route.fulfill({ json: {} }); });
    await page.goto(`${baseURL}/fixture`, { waitUntil: "networkidle" });
    await page.clock.fastForward(16 * 60_000);
    assert.equal(requests, 0);
  });

  test(`[${engine}] browser components import without effects and dispose cleanly before remount`, async (t) => {
    const schedule = { sessions: [{ day: "thursday", type: "lap_swim", start: "11:00", end: "14:00" }] };
    const page = await fixturePage(t, engine, `
      <div class="horizon-control"><button data-horizon-button>Now</button></div>
      <div data-horizon-menu hidden></div>
      <div class="filters"><button data-filter="access" data-access="memberships">Memberships</button></div>
      <button data-action="sort-distance">Distance</button>
      <span data-open-count></span>
      <table class="board"><tbody><tr data-slug="pool" data-type="pool" data-schedule='${JSON.stringify(schedule)}'>
        <td data-cell="spot">Pool</td><td data-cell="status">unmounted</td><td data-cell="next"></td>
      </tr></tbody></table>
      <div class="detail-root" data-schedule='${JSON.stringify(schedule)}'><span data-field="status">unmounted</span></div>
      <section class="conditions" data-slug="bay"><span data-field="water_temp">unmounted</span></section>
      <script type="module">
        import { mountBoard } from "/js/board.js";
        import { mountConditions } from "/js/conditions.js";
        import { mountDetail } from "/js/detail.js";
        window.snapshots = 0;
        window.requests = 0;
        Object.defineProperty(navigator, "geolocation", { configurable: true,
          value: { getCurrentPosition(success) { window.geoReply = success; } } });
        window.mountComponents = () => {
          const board = mountBoard(document, { onChange() { window.snapshots++; } });
          const detail = mountDetail();
          const conditions = mountConditions(document, { fetch: async () => {
            window.requests++;
            return { ok: true, json: async () => ({ bay: { water_temp_f: 60 } }) };
          } });
          return () => { board.dispose(); detail.dispose(); conditions.dispose(); };
        };
      </script>`);
    await page.goto(`${baseURL}/fixture`);
    await page.waitForFunction(() => Boolean(window.mountComponents));
    assert.equal(await page.locator('[data-cell="status"]').textContent(), "unmounted");
    assert.equal(await page.locator('[data-field="status"]').textContent(), "unmounted");
    assert.equal(await page.evaluate(() => window.requests), 0);
    await page.evaluate(() => { window.disposeComponents = window.mountComponents(); });
    await page.waitForFunction(() => document.querySelector('[data-field="water_temp"]').textContent === "60°F");
    assert.equal(await page.locator('[data-cell="status"]').getAttribute("data-status-value"), "OPEN");
    await page.locator("[data-horizon-button]").click();
    assert.equal(await page.locator("[data-horizon-menu]").isHidden(), false);
    const selectedMenuItem = page.locator('[data-horizon-menu] button[value="tomorrow-morning"]');
    await selectedMenuItem.focus();
    await page.clock.fastForward(60_000);
    assert.equal(await selectedMenuItem.evaluate((item) => document.activeElement === item), true,
      "minute refresh must retain keyboard focus in an open menu");
    await selectedMenuItem.press("Escape");
    await page.getByRole("button", { name: "Distance", exact: true }).click();
    assert.equal(await page.evaluate(() => typeof window.geoReply), "function");
    await page.evaluate(() => {
      window.disposeComponents();
      window.disposeComponents();
      window.disposedSnapshots = window.snapshots;
      document.querySelector('[data-field="status"]').textContent = "disposed";
    });
    assert.equal(await page.locator("[data-horizon-menu]").isHidden(), true);
    await page.locator("[data-horizon-button]").click();
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    await page.clock.fastForward(60_000);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.evaluate(() => window.geoReply({ coords: { latitude: 37, longitude: -122 } }));
    assert.equal(await page.evaluate(() => window.snapshots === window.disposedSnapshots), true);
    assert.equal(await page.locator('[data-field="status"]').textContent(), "disposed");
    assert.equal(await page.locator("[data-horizon-menu]").isHidden(), true);
    await page.evaluate(() => { window.disposeComponents = window.mountComponents(); window.remountedSnapshots = window.snapshots; });
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "Memberships", exact: true }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => window.snapshots - window.remountedSnapshots), 1, "remount must not duplicate click handlers");
    assert.equal(await page.evaluate(() => window.requests), 2);
    const count = await page.evaluate(() => window.snapshots);
    await page.clock.fastForward(60_000);
    assert.equal(await page.evaluate(() => window.snapshots), count + 1, "remount must not retain the old interval");
  });

  test(`[${engine}] whole-row click navigates; spot link and filters still work`, async (t) => {
    const { page } = await boardPage(t, engine);
    await page.locator('tr[data-slug="balboa-pool"] [data-cell="water"]').click();
    await page.waitForURL("**/spots/balboa-pool/**");
    await page.goBack({ waitUntil: "networkidle" });
    await page.locator('tr[data-slug="coffman-pool"] [data-cell="spot"] a').click();
    await page.waitForURL("**/spots/coffman-pool/**");
    await page.goBack({ waitUntil: "networkidle" });
    const lap = page.locator('button[data-type="lap_swim"]');
    await lap.click();
    assert.equal(await lap.getAttribute("aria-pressed"), "true");
  });
}

test("[webkit/iPhone] horizon menu tap applies the selection", async (t) => {
  const { page } = await boardPage(t, "webkit", devices["iPhone 13"]);
  await page.locator("[data-horizon-button]").tap();
  const items = page.locator("[data-horizon-menu] button[role='menuitemradio']");
  const label = (await items.nth(2).textContent()).trim();
  await items.nth(2).tap();
  await page.waitForFunction(() => new URL(location.href).searchParams.has("when"));
  assert.ok(new URL(page.url()).searchParams.get("when"), "tap must set ?when=");
  assert.equal((await page.locator("[data-horizon-button]").textContent()).trim(), label);
  assert.equal(await page.locator("[data-time-banner]").isHidden(), false);
});

test("[webkit/320px] language switcher labels stay horizontal", async (t) => {
  const { page } = await boardPage(t, "webkit", {
    viewport: { width: 320, height: 700 },
    isMobile: true,
    hasTouch: true,
  });
  const box = await page.locator('.language-switcher a[lang="zh-Hant"]').boundingBox();
  assert.ok(box, "zh-Hant link must render");
  assert.ok(box.height < 30, `CJK label is stacking vertically (height ${box.height}px)`);
});

test("[webkit/320px] conditions and filters remain visible and legible", async (t) => {
  const { page } = await boardPage(t, "webkit", {
    viewport: { width: 320, height: 700 },
    isMobile: true,
    hasTouch: true,
  });
  assert.equal(await page.getByRole("heading", { level: 1 }).count(), 1, "the mobile heading remains accessible");
  assert.equal(await page.locator('tr:not([hidden]) .cost-badge').first().isVisible(), true);
  const layout = await page.evaluate(() => {
    const strip = document.querySelector(".bulletin-strip");
    const stripCells = [...strip.children].map((cell) => cell.getBoundingClientRect());
    const filterButtons = [...document.querySelectorAll(".filters button")];
    return {
      stripFits: strip.scrollWidth <= strip.clientWidth,
      stripRows: new Set(stripCells.map((cell) => Math.round(cell.top))).size,
      filterRows: new Set(filterButtons.map((button) => Math.round(button.getBoundingClientRect().top))).size,
      filterFontSizes: filterButtons.map((button) => Number.parseFloat(getComputedStyle(button).fontSize)),
      statusSubFontSize: Number.parseFloat(getComputedStyle(document.querySelector(".status-sub")).fontSize),
    };
  });
  assert.equal(layout.stripFits, true, "conditions strip must fit without horizontal scrolling");
  assert.equal(layout.stripRows, 2, "conditions strip must show two rows");
  assert.equal(layout.filterRows, 2, "filters must show two rows");
  assert.ok(layout.filterFontSizes.every((size) => size >= 10.5), "filter labels must remain readable");
  assert.ok(layout.statusSubFontSize >= 11, "next-status text must remain readable");
});

// End-to-end user journeys through the local Cloudflare Worker preview,
// previously run in a separate `@e2e-dev/web` harness.
const journeyThursday = scheduledDay(4);
const journeyConditionsFixture = {
  "aquatic-park": { water_temp_f: 61.2, updated_at: `${journeyThursday.iso}T08:00:00Z` },
};
const journeyVisibleRows = "table.board tbody tr:not([hidden])";
const JOURNEY_TARGETS = [
  { name: "chromium", engine: "chromium", hasTouch: false, contextOptions: { timezoneId: "Asia/Tokyo" } },
  {
    name: "narrow-webkit",
    engine: "webkit",
    hasTouch: true,
    contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timezoneId: "Asia/Tokyo" },
  },
];

async function waitForAssert(fn, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      await fn();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw lastError ?? new Error(message || "Timed out waiting for assertion");
}

async function journeyPage(t, target) {
  const context = await browsers[target.engine].newContext(target.contextOptions);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(`const NativeDate = Date; const clockOffset = NativeDate.parse('${journeyThursday.iso}T09:00:00Z') - NativeDate.now(); window.Date = class extends NativeDate { constructor(...args) { if (args.length) super(...args); else super(NativeDate.now() + clockOffset); } static now() { return NativeDate.now() + clockOffset; } };`);
  await page.route("https://*.basemaps.cartocdn.com/**", (route) => route.abort());
  const press = (locator) => (target.hasTouch ? locator.tap() : locator.click());
  return { page, press };
}

async function deferredGeolocation(page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "geolocation", {
      value: {
        getCurrentPosition: (success, failure) => {
          window.__geo = { success, failure };
        },
      },
    });
  });
}

for (const target of JOURNEY_TARGETS) {
  test(`[journey/${target.name}] public board hydrates; each program and membership filter round trips`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await page.goto(`${baseURL}/`);
    await waitForAssert(async () => {
      assert.equal(await page.getByRole("button", { name: "ALL" }).getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator(`${journeyVisibleRows}[data-access-mode='public']`).count(), 14);
      assert.equal(await page.locator(`${journeyVisibleRows}:not([data-access-mode='public'])`).count(), 0);
      assert.equal(await page.locator(`${journeyVisibleRows}[data-type='pool'] .status-pill`).count(), 9);
      const hydrated = await page.evaluate(() =>
        Array.from(document.querySelectorAll("table.board tbody tr:not([hidden])[data-type=pool] .status-pill"))
          .every((cell) => /^(OPEN|CLOSED|CHECK|ACCESS|LIMITED)$/.test(cell.textContent?.trim() ?? "")),
      );
      assert.equal(hydrated, true);
    });
    for (const [label, token, type] of [["LAP", "lap", "lap_swim"], ["FAMILY", "family", "family_swim"], ["SENIOR", "senior", "senior_swim"], ["BEACH", "beach", "open_water"]]) {
      await press(page.getByRole("button", { name: label }));
      await waitForAssert(async () => {
        assert.match(page.url(), new RegExp(`#${token}$`));
        assert.equal(await page.getByRole("button", { name: label }).getAttribute("aria-pressed"), "true");
      });
      const matching = await page.evaluate(({ selector, program }) =>
        Array.from(document.querySelectorAll(selector)).every((row) =>
          program === "open_water"
            ? row.getAttribute("data-type") === program
            : (() => {
                const schedule = JSON.parse(row.getAttribute("data-schedule"));
                return (schedule.schedules ?? [schedule]).some((s) => s.sessions?.some((session) => session.type === program));
              })(),
        ), { selector: journeyVisibleRows, program: type });
      assert.equal(matching, true);
      assert.ok((await page.locator(journeyVisibleRows).count()) > 0);
      await page.reload();
      await waitForAssert(async () => {
        assert.equal(await page.getByRole("button", { name: label }).getAttribute("aria-pressed"), "true");
      });
    }
    await press(page.getByRole("button", { name: "ALL" }));
    await press(page.getByRole("button", { name: "Include private, membership, and day-pass pools" }));
    await waitForAssert(async () => {
      assert.equal(await page.locator(journeyVisibleRows).count(), 30);
      assert.match(page.url(), /#memberships$/);
    });
    await press(page.getByRole("button", { name: "Include private, membership, and day-pass pools" }));
    await waitForAssert(async () => {
      assert.equal(await page.locator(journeyVisibleRows).count(), 14);
    });
  });

  test(`[journey/${target.name}] horizon, program and access survive board/map navigation and reset`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await page.goto(`${baseURL}/?when=tomorrow-morning#beach+memberships`);
    await page.locator("[data-time-banner]").waitFor({ state: "visible" });
    await waitForAssert(async () => assert.equal(await page.locator(journeyVisibleRows).count(), 5));
    await press(page.getByRole("link", { name: "View map" }));
    await page.waitForURL(/\/map\/\?when=tomorrow-morning#beach\+memberships$/);
    await waitForAssert(async () => assert.equal(await page.locator(".sf-marker").count(), 5));
    await press(page.getByRole("link", { name: "View board" }));
    await page.waitForURL(/\/\?when=tomorrow-morning#beach\+memberships$/);
    await page.locator("[data-time-banner]").waitFor({ state: "visible" });
    await press(page.getByRole("link", { name: "View map" }));
    await page.waitForURL(/\/map\/\?when=tomorrow-morning#beach\+memberships$/);
    await waitForAssert(async () => assert.match((await page.locator("[data-time-banner-label]").textContent())?.trim() ?? "", /^Tomorrow Morning$/i));
    await press(page.locator("[data-time-banner-reset]"));
    await page.waitForURL(/\/map\/#beach\+memberships$/);
    await page.locator("[data-time-banner]").waitFor({ state: "hidden" });
    await press(page.getByRole("link", { name: "View board" }));
    await page.waitForURL(/\/#beach\+memberships$/);
    await page.locator('button[data-type="none"][aria-pressed]').waitFor();
    await page.locator("[data-time-banner]").waitFor({ state: "hidden" });
    await press(page.locator("[data-horizon-button]"));
    await page.locator("[data-horizon-menu]").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await page.locator("[data-horizon-menu]").waitFor({ state: "hidden" });
  });

  test(`[journey/${target.name}] board to pool detail, directions, other lap pools and back`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await page.goto(`${baseURL}/`);
    await press(page.locator("tr[data-slug='balboa-pool'] [data-cell='spot'] a"));
    await page.waitForURL(/\/spots\/balboa-pool\/$/);
    await waitForAssert(async () => {
      assert.match((await page.locator("h1").textContent()) ?? "", /BALBOA/);
      assert.equal((await page.locator("[data-field='status']").textContent())?.trim(), "CLOSED");
      assert.equal((await page.locator("[data-field='next']").textContent())?.trim(), `LAP · THU ${journeyThursday.firstLap}`);
      assert.deepEqual(
        (await page.locator(".today-block .time").allTextContents()).map((s) => s.trim()),
        journeyThursday.times,
      );
      assert.equal(await page.locator(".weekly-grid").first().isVisible(), true);
    });
    for (const provider of ["APPLE", "GOOGLE"]) {
      const link = page.getByRole("link", { name: provider });
      const destination = new URL(await link.getAttribute("href"));
      assert.equal(destination.origin, provider === "APPLE" ? "https://maps.apple.com" : "https://www.google.com");
      assert.equal(destination.pathname, provider === "APPLE" ? "/" : "/maps/dir/");
      assert.equal(destination.searchParams.get(provider === "APPLE" ? "daddr" : "destination"), "51 Havelock St, San Francisco, CA 94112");
      assert.equal(await link.getAttribute("target"), "_blank");
    }
    await press(page.locator(".weekly-grid-crossnav[href$='#lap']:visible").first());
    await page.waitForURL(/\/#lap$/);
    await waitForAssert(async () => assert.equal(await page.getByRole("button", { name: "LAP" }).getAttribute("aria-pressed"), "true"));
    await page.goBack();
    await page.waitForURL(/\/spots\/balboa-pool\/$/);
    await press(page.locator(".back a"));
    await page.waitForURL(/\/$/);
  });

  test(`[journey/${target.name}] every supported language has board, map and translated spot navigation`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await page.goto(`${baseURL}/`);
    const locales = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".language-switcher a")).map((link) => ({
        lang: link.getAttribute("lang"),
        href: link.getAttribute("href"),
      })),
    );
    assert.deepEqual(
      locales.map((locale) => locale.lang),
      parse(readFileSync(join(ROOT, "i18n/locales.toml"), "utf8")).locales.map((locale) => locale.code),
    );
    for (const locale of locales) {
      const labels = JSON.parse(readFileSync(join(ROOT, `data/i18n/${locale.lang}.json`), "utf8"));
      await page.goto(locale.href);
      await waitForAssert(async () => {
        assert.equal(await page.locator("html").getAttribute("lang"), locale.lang);
        assert.equal(await page.locator(".language-switcher [aria-current='page']").getAttribute("lang"), locale.lang);
        assert.equal((await page.locator("[data-type='family_swim']").textContent())?.trim(), labels.family);
      });
      await press(page.locator("tr[data-slug='balboa-pool'] [data-cell='spot'] a"));
      await waitForAssert(async () => {
        assert.equal(await page.locator("html").getAttribute("lang"), locale.lang);
        assert.equal((await page.locator("[data-field='status']").textContent())?.trim(), labels.status_closed);
        assert.equal((await page.locator(".today-block-heading").textContent())?.trim(), `${labels.today_caps} · ${labels.day_thursday}`);
      });
      await press(page.locator(".back a"));
      await press(page.locator(".site-nav-link[data-target-path*='/map/']"));
      await waitForAssert(async () => {
        assert.equal(await page.locator("html").getAttribute("lang"), locale.lang);
        assert.equal((await page.locator("[data-type='family_swim']").textContent())?.trim(), labels.family);
        assert.equal(await page.locator(".sf-marker").count(), 14);
      });
    }
  });

  test(`[journey/${target.name}] map survives missing configuration and marker opens the correct spot`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    let tileRequests = 0;
    await page.route("**/api/map-config", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "map configuration unavailable" }) }));
    await page.route("https://*.basemaps.cartocdn.com/**", (route) => { tileRequests++; return route.abort(); });
    await page.goto(`${baseURL}/map/#beach`);
    await page.locator("[data-basemap-notice]").waitFor({ state: "visible" });
    await waitForAssert(async () => assert.equal(await page.locator(".sf-marker").count(), 5));
    const visibleMarker = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".sf-marker")).findIndex((marker) => {
        const box = marker.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return !!hit && marker.contains(hit);
      }),
    );
    assert.ok(visibleMarker >= 0);
    const expectedHref = await page.locator("table.board tbody tr:not([hidden]) [data-cell=spot] a").nth(visibleMarker).getAttribute("href");
    assert.equal(tileRequests, 0);
    await press(page.locator(".sf-marker").nth(visibleMarker));
    await page.locator(".sf-map-popup").waitFor({ state: "visible" });
    assert.equal(await page.locator(".sf-map-popup-title").getAttribute("href"), expectedHref);
    await press(page.locator(".sf-map-popup-title"));
    await page.waitForURL(expectedHref);
    await page.locator(".condition-slab").waitFor({ state: "visible" });
  });

  test(`[journey/${target.name}] open-water conditions load and unavailable data leaves navigation usable`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await page.route("**/api/conditions", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(journeyConditionsFixture) }));
    await page.goto(`${baseURL}/spots/aquatic-park/`);
    await waitForAssert(async () => assert.equal((await page.locator("[data-field='water_temp']").textContent())?.trim(), "61°F"));
    await page.route("**/api/conditions", (route) => route.fulfill({ status: 503, contentType: "text/plain", body: "conditions not yet available" }));
    await page.reload();
    await waitForAssert(async () => assert.equal((await page.locator("[data-field='water_temp']").textContent())?.trim(), "—"));
    await press(page.locator(".back a"));
    await page.locator("table.board").waitFor({ state: "visible" });
  });

  test(`[journey/${target.name}] denied nearest sorting keeps the previous open sort coherent`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await deferredGeolocation(page);
    await page.goto(`${baseURL}/#open`);
    await waitForAssert(async () => assert.equal(await page.locator("[data-filter='open-now']").getAttribute("aria-pressed"), "true"));
    const order = await page.evaluate(() => Array.from(document.querySelectorAll("table.board tbody tr:not([hidden])")).map((row) => row.getAttribute("data-slug")));
    await press(page.getByRole("button", { name: "Sort by distance" }));
    await page.evaluate(() => window.__geo.failure({ code: 1 }));
    await waitForAssert(async () => {
      assert.equal(await page.locator("[data-action='sort-distance']").getAttribute("aria-pressed"), "false");
      assert.equal(await page.locator("[data-filter='open-now']").getAttribute("aria-pressed"), "true");
      assert.match(page.url(), /#open$/);
    });
    assert.deepEqual(
      await page.evaluate(() => Array.from(document.querySelectorAll("table.board tbody tr:not([hidden])")).map((row) => row.getAttribute("data-slug"))),
      order,
    );
  });

  test(`[journey/${target.name}] choosing open sort cancels a pending nearest result`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await deferredGeolocation(page);
    await page.goto(`${baseURL}/`);
    await press(page.getByRole("button", { name: "Sort by distance" }));
    await press(page.getByRole("button", { name: "Sort by next open time" }));
    await page.evaluate(() => window.__geo.success({ coords: { latitude: 37.77, longitude: -122.42 } }));
    await waitForAssert(async () => {
      assert.match(page.url(), /#open$/);
      assert.equal(await page.locator("[data-action='sort-distance']").getAttribute("aria-pressed"), "false");
      assert.equal(await page.locator("[data-filter='open-now']").getAttribute("aria-pressed"), "true");
    });
  });

  test(`[journey/${target.name}] nearest success sorts pools by distance and clears on reload`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await deferredGeolocation(page);
    await page.goto(`${baseURL}/`);
    await press(page.getByRole("button", { name: "Sort by distance" }));
    await page.evaluate(() => window.__geo.success({ coords: { latitude: 37.759, longitude: -122.414 } }));
    await waitForAssert(async () => {
      assert.match(page.url(), /#distance$/);
      assert.equal(await page.locator("[data-action='sort-distance']").getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator("table.board tbody tr:not([hidden])").first().getAttribute("data-slug"), "mission-community-pool");
    });
    await page.reload();
    await waitForAssert(async () => {
      assert.match(page.url(), /\/$/);
      assert.equal(await page.locator("[data-action='sort-distance']").getAttribute("aria-pressed"), "false");
    });
  });

  test(`[journey/${target.name}] hash navigation cancels stale location callbacks even after a new request`, async (t) => {
    const { page, press } = await journeyPage(t, target);
    await deferredGeolocation(page);
    await page.goto(`${baseURL}/`);
    await press(page.getByRole("button", { name: "Sort by distance" }));
    await page.evaluate(() => { window.__oldGeo = window.__geo; window.location.hash = "beach"; });
    await waitForAssert(async () => assert.equal(await page.getByRole("button", { name: "BEACH" }).getAttribute("aria-pressed"), "true"));
    await press(page.getByRole("button", { name: "Sort by distance" }));
    await page.evaluate(() => window.__oldGeo.success({ coords: { latitude: 0, longitude: 0 } }));
    await waitForAssert(async () => assert.match(page.url(), /#beach$/));
    await page.evaluate(() => window.__geo.failure({ code: 1 }));
    await waitForAssert(async () => assert.equal(await page.locator("[data-action='sort-distance']").getAttribute("aria-pressed"), "false"));
  });
}
