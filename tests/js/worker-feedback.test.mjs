import { test } from "node:test";
import assert from "node:assert/strict";
import { feedback } from "../../worker/src/feedback.ts";

const now = new Date("2026-12-26T20:00:00Z");
function harness(overrides = {}) {
  const sent = [], kv = new Map(), limited = [];
  const env = {
    REVIEW_TO: "owner@example.com",
    EMAIL: { send: async (mail) => { sent.push(mail); } },
    CONDITIONS: { get: async (key) => kv.get(key) ?? null, put: async (key, value) => { kv.set(key, value); } },
    FEEDBACK_LIMIT: { limit: async ({ key }) => { limited.push(key); return { success: true }; } },
    ...overrides,
  };
  const post = (body, { method = "POST", headers = {} } = {}) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return feedback(new Request("https://swimfrancisco.com/api/feedback", {
      method,
      headers: {
        origin: "https://swimfrancisco.com", "content-type": "application/json; charset=utf-8",
        "content-length": String(Buffer.byteLength(text)), "cf-connecting-ip": "203.0.113.7", ...headers,
      },
      ...(method === "POST" ? { body: text } : {}),
    }), env, now);
  };
  return { sent, kv, limited, env, post };
}
const good = { message: " Sunday lap swim moved to 7:30 ", page: "/es/spots/sava-pool/" };

test("a message reaches only the owner, as plain text with the page it came from", async () => {
  const { post, sent, kv, limited } = harness();
  assert.equal((await post(good)).status, 204);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.com");
  assert.equal(sent[0].subject, "Swim Francisco · Visitor feedback");
  assert.equal(sent[0].html, undefined);
  assert.match(sent[0].text, /^Sunday lap swim moved to 7:30\n\nPage\nhttps:\/\/swimfrancisco\.com\/es\/spots\/sava-pool\/\n/);
  assert.deepEqual(limited, ["203.0.113.7"]);
  assert.deepEqual([...kv], [["feedback/2026-12-26", "1"]], "only a count is stored");
});

test("rejects other origins, formats, sizes and empty or oversized messages without sending", async () => {
  const { post, sent, kv } = harness();
  const cases = [
    [405, good, { method: "GET" }],
    [403, good, { headers: { origin: "https://evil.example" } }],
    [403, good, { headers: { origin: "" } }],
    [415, good, { headers: { "content-type": "text/plain" } }],
    [413, { message: "x".repeat(9000) }],
    [400, "not json"], [400, "null"], [400, { message: "   " }], [400, { message: 5 }], [400, { message: "x".repeat(1001) }],
  ];
  for (const [status, body, options] of cases) assert.equal((await post(body, options)).status, status, JSON.stringify([status, options]));
  assert.equal(sent.length, 0);
  assert.equal(kv.size, 0);
});

test("a page that is not a plain site path never reaches the email", async () => {
  const { post, sent } = harness();
  for (const page of ["https://evil.example/", "/x\nBcc: a@b.c", "/a?b=c", 7]) await post({ message: "hi", page });
  for (const { text } of sent) {
    assert.match(text, /Page\nUnknown/);
    assert.doesNotMatch(text, /evil|Bcc/);
  }
  assert.equal(sent.length, 4);
});

test("a burst from one visitor stops before storage or email", async () => {
  const { post, sent, kv } = harness({ FEEDBACK_LIMIT: { limit: async () => ({ success: false }) } });
  assert.equal((await post(good)).status, 429);
  assert.equal(sent.length, 0);
  assert.equal(kv.size, 0);
});

test("the last message of the day says the form is off, and the next is refused", async () => {
  const { post, sent, kv } = harness();
  kv.set("feedback/2026-12-26", "24");
  assert.equal((await post(good)).status, 204);
  assert.match(sent[0].text, /last message today/);
  assert.equal((await post(good)).status, 429);
  assert.equal(sent.length, 1);
});

test("failures reveal no address and no message", async (t) => {
  const logs = [];
  for (const level of ["error", "warn"]) t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  const failing = harness({ EMAIL: { send: async () => { throw new Error("owner@example.com bounced"); } } });
  const response = await failing.post(good);
  assert.equal(response.status, 503);
  assert.equal(await response.text(), "");
  assert.deepEqual([...failing.kv.values()], ["1"], "an attempt counts, so a failing provider cannot be retried all day");

  assert.equal((await harness({ REVIEW_TO: undefined }).post(good)).status, 503);
  assert.doesNotMatch(logs.join("\n"), /owner@example|Sunday lap/);
});

test("without a saved count nothing is sent, so the daily limit always holds", async (t) => {
  t.mock.method(console, "error", () => {});
  const { post, sent, env } = harness();
  env.CONDITIONS.put = async () => { throw new Error("quota"); };
  for (let i = 0; i < 3; i += 1) assert.equal((await post(good)).status, 503);
  assert.equal(sent.length, 0);
});

test("a preview shares the owner address but sends nothing", async () => {
  const { env, sent, kv } = harness();
  const preview = "https://abc123-swimfrancisco.example.workers.dev";
  const body = JSON.stringify(good);
  const response = await feedback(new Request(`${preview}/api/feedback`, {
    method: "POST", body,
    headers: { origin: preview, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
  }), env, now);
  assert.equal(response.status, 503);
  assert.equal(sent.length, 0);
  assert.equal(kv.size, 0);
});
