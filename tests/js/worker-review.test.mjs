// Schedule-question digest: who gets it, what it may say, and how often.
//
// Imported directly from the TypeScript source; Node 22.6+ strips types.

import { test } from "node:test";
import assert from "node:assert/strict";

import { sendReview } from "../../worker/src/review.ts";
import worker from "../../worker/src/index.ts";

const TO = "owner@example.com";
const NOW = new Date("2026-12-25T20:00:00Z"); // December 25 in San Francisco
const TOMORROW = new Date("2026-12-26T20:00:00Z");
const BASE = "https://recpark.sf.gov/DocumentCenter/View/";
const FALLBACK = "https://recpark.sf.gov/482/Swimming-Pools";

const item = (kind, date, extra = {}) => ({ pool: "balboa-pool", kind, date, ...extra });
const record = (review, read_on = "2026-12-25") => ({ read_on, review });

function harness({ to = TO, stored = null, sendError, getError } = {}) {
  const sent = [];
  const store = new Map(stored === null ? [] : [["review", stored]]);
  const env = {
    REVIEW_TO: to,
    EMAIL: {
      send: async (message) => {
        if (sendError) throw sendError;
        sent.push(message);
        return { messageId: "test" };
      },
    },
    CONDITIONS: {
      get: async (key) => {
        if (getError) throw getError;
        return store.get(key) ?? null;
      },
      put: async (key, value) => store.set(key, value),
    },
  };
  const ids = () => JSON.parse(store.get("review")).ids;
  return { env, sent, store, ids };
}

async function digest(value, now = NOW) {
  const h = harness();
  await sendReview(h.env, value, now);
  return h;
}

test("sends one plain-text message with a question and official link per type", async () => {
  const { sent } = await digest(record([
    item("access", "2026-12-31", { document: "30649" }),
    item("program", "2026-12-31", { document: "30649" }),
    item("hours", "2026-12-28"),
    item("hours", "2026-12-29"),
    item("next", "2026-12-31"),
  ]));

  assert.equal(sent.length, 1);
  const [message] = sent;
  assert.deepEqual(Object.keys(message).sort(), ["from", "subject", "text", "to"]);
  assert.equal(message.from, "schedules@review.swimfrancisco.com");
  assert.equal(message.to, TO);
  assert.equal(message.subject, "Questions about Rec & Park pool schedules, December 25, 2026");
  assert.match(message.text, /^Hello,/);
  assert.match(message.text, /Who may join Senior, Therapy, or Access Swim at Balboa Pool\?/);
  assert.match(message.text, /Who is eligible for the public swim activities at Balboa Pool\?/);
  assert.match(message.text, /closures at Balboa Pool on December 28, 2026; December 29, 2026\?/);
  assert.match(message.text, /next Balboa Pool schedule after December 31, 2026\?/);
  assert.equal(message.text.split(`${BASE}30649`).length - 1, 2);
  assert.equal(message.text.split(FALLBACK).length - 1, 2);
});

test("asks once about multiple expiring schedules grouped by end date", async () => {
  const { sent } = await digest(record([
    item("next", "2026-12-31"),
    item("next", "2026-12-31", { pool: "sava-pool" }),
    item("next", "2026-12-30", { pool: "rossi-pool" }),
  ]));
  assert.match(sent[0].text, /When will the next swim schedules.*December 30.*Rossi Pool.*December 31.*Balboa Pool.*Sava Pool/s);
  assert.equal(sent[0].text.match(/Schedules ending/g).length, 2);
});

test("asks only inside each question's date window", async () => {
  for (const [kind, date, expected] of [
    ["hours", "2026-12-24", 0],
    ["hours", "2026-12-25", 1],
    ["hours", "2027-01-08", 1],
    ["hours", "2027-01-09", 0],
    ["next", "2026-12-24", 0],
    ["next", "2026-12-25", 1],
    ["next", "2027-01-01", 1],
    ["next", "2027-01-02", 0],
    ["program", "2026-12-24", 0],
    ["program", "2027-03-01", 1],
    ["access", "2026-12-24", 0],
    ["access", "2027-03-01", 1],
  ]) {
    const { sent } = await digest(record([item(kind, date)]));
    assert.equal(sent.length, expected, `${kind} ${date}`);
  }
});

test("ignores stale, future, absent and malformed records", async () => {
  const review = [item("program", "2027-03-01")];
  assert.equal((await digest(record(review, "2026-12-12"))).sent.length, 1);
  for (const value of [
    record(review, "2026-12-11"),
    record(review, "2026-12-26"),
    record(review, "2026-12-32"),
    record(undefined),
    record("program"),
    record([null, "x", 7, {}]),
    { review },
    null,
    undefined,
    "record",
  ]) {
    const { sent, store } = await digest(value);
    assert.equal(sent.length, 0, JSON.stringify(value));
    assert.equal(store.size, 0);
  }
});

test("decides the day in Pacific time", async () => {
  const value = record([item("hours", "2026-12-25")]);
  assert.equal((await digest(value, new Date("2026-12-26T07:59:00Z"))).sent.length, 1);
  assert.equal((await digest(value, new Date("2026-12-26T08:00:00Z"))).sent.length, 0);
});

test("record text cannot reach the message", async () => {
  const evil = "evil\r\nBcc: x@example.net";
  const { sent } = await digest({
    ...record([
      item("hours", "2026-12-28", { pool: evil }),
      item("hours", "2026-12-28", { pool: "__proto__" }),
      item(evil, "2026-12-28"),
      item("hours", evil),
      item("hours", "2026-02-30"),
      item("program", "2026-12-31", { document: `30649/${evil}`, note: evil, url: "https://evil.example" }),
    ]),
    source: evil,
    agent: evil,
  });

  assert.equal(sent.length, 1);
  const { subject, text } = sent[0];
  assert.doesNotMatch(subject + text, /evil|Bcc|30649/i);
  assert.equal(text.match(/https:\S+/g).join(), FALLBACK);
});

test("stays off without both bindings and refuses anything but one address", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const value = record([item("program", "2026-12-31")]);
  for (const to of [
    undefined,
    "",
    "a@example.com,b@example.com",
    "a@example.com; b@example.com",
    "Owner <a@example.com>",
    "a@example.com\r\nBcc: b@example.com",
  ]) {
    const h = harness({ to });
    if (to === undefined) delete h.env.REVIEW_TO;
    await sendReview(h.env, value, NOW);
    assert.equal(h.sent.length, 0, String(to));
    assert.equal(h.store.size, 0);
  }
  const h = harness();
  delete h.env.EMAIL;
  await sendReview(h.env, value, NOW);
  assert.equal(h.store.size, 0);
  assert.doesNotMatch(JSON.stringify(logged.mock.calls.map((call) => call.arguments)), /example\.com/);
});

test("sends at most daily, only new questions, and forgets expired ids", async () => {
  const first = item("hours", "2026-12-25");
  const access = item("access", "2026-12-31", { document: "30649" });
  const h = harness();

  await sendReview(h.env, record([first, access, access]), NOW);
  await sendReview(h.env, record([first, access, item("next", "2026-12-31")]), NOW);
  assert.equal(h.sent.length, 1, "one digest per day");

  await sendReview(h.env, record([access]), TOMORROW);
  assert.equal(h.sent.length, 1, "nothing new");

  const replaced = item("access", "2026-12-31", { document: "30658" });
  await sendReview(h.env, record([access, replaced]), TOMORROW);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].text, /View\/30658/);
  assert.doesNotMatch(h.sent[1].text, /View\/30649/);
  assert.deepEqual(h.ids(), [
    "access/balboa-pool/2026-12-31/30649",
    "access/balboa-pool/2026-12-31/30658",
  ]);
});

test("a full ledger holds back new questions rather than forgetting sent ones", async () => {
  const ids = Array.from({ length: 500 }, (_, i) => `program/balboa-pool/2027-03-01/${i}`);
  const h = harness({ stored: JSON.stringify({ day: "2026-12-24", ids }) });
  await sendReview(h.env, record([item("next", "2026-12-31")]), NOW);
  assert.equal(h.sent.length, 0);
  assert.equal(h.ids().length, 500);
});

test("an unreadable ledger sends nothing", async () => {
  const value = record([item("program", "2026-12-31")]);
  for (const options of [
    { getError: new Error("KV read failed") },
    { stored: "not json" },
    { stored: "{}" },
    { stored: JSON.stringify({ day: "2026-12-24", ids: [1] }) },
  ]) {
    const h = harness(options);
    await assert.rejects(sendReview(h.env, value, NOW));
    assert.equal(h.sent.length, 0);
  }
});

test("a failed send hides the recipient and is retried", async () => {
  const value = record([item("program", "2026-12-31")]);
  const h = harness({ sendError: new Error(`${TO} is not verified`) });
  await assert.rejects(sendReview(h.env, value, NOW), (error) => {
    assert.equal(error.message, "review digest send failed");
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(h.store.size, 0);

  const retry = harness();
  await sendReview({ ...retry.env, CONDITIONS: h.env.CONDITIONS }, value, NOW);
  assert.equal(retry.sent.length, 1);
});

test("scheduled adds the digest task only when configured", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.fetch = async () => {
    throw new Error("upstream unavailable");
  };
  globalThis.caches = { default: { delete: async () => true } };
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  });

  const { env } = harness();
  for (const [overrides, expected] of [
    [{}, 2],
    [{ REVIEW_TO: undefined }, 1],
    [{ EMAIL: undefined }, 1],
  ]) {
    const tasks = [];
    // Far enough ahead that the committed record is stale and nothing is sent.
    await worker.scheduled(
      { scheduledTime: Date.UTC(2100, 0, 1) },
      { ...env, CONDITIONS: { get: async () => ({}), put: async () => {} }, ...overrides },
      { waitUntil: (task) => tasks.push(task) },
    );
    assert.equal(tasks.length, expected);
    await Promise.all(tasks);
  }
});
