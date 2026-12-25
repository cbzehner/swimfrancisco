import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { receipt } from "../../worker/src/receipts.ts";
import { citySheet, deliver, message, sourcePage } from "../../scripts/schedule-receipt.mjs";

const base = { processed: "2026-12-25T16:10:00Z", commit: "a".repeat(40), pools: [] };
const change = { first: "2026-12-27", last: "2026-12-27", days: 1, kind: "added", before: "Unverified", after: "Lap 07:30–09:00" };
const pool = { id: "sample", name: "Example Pool", changes: [change], source: "https://example.org/schedule" };
const data = { ...base, pools: [pool] };
const live = message(data, "live", new Date("2026-12-25T16:16:00Z"));

test("no messages for quiet runs, one after additions and early warning on lost hours", () => {
  for (const stage of ["attention", "failed", "live"]) assert.equal(message(base, stage), null);
  assert.equal(message(data, "attention"), null);
  assert.match(live.text, /8:10 AM Pacific.*8:16 AM Pacific/s);
  assert.match(live.text, /Unverified → Lap 07:30–09:00/);
  assert.match(live.text, /spots\/sample\//);
  assert.match(live.text, /example.org\/schedule/);
  const lost = { ...pool, name: "Other Pool", changes: [{ ...change, kind: "withdrawn", before: "Closed", after: "Unverified" }] };
  const warning = message({ ...base, pools: [pool, lost] }, "attention");
  assert.match(warning.text, /may go live.*Closed → Unverified/s);
  assert.doesNotMatch(warning.text, /Example Pool/);
  assert.doesNotMatch(message(data, "failed").text, /Verified live|checks passed/);
});

test("pools under the same university link to their own official pages", () => {
  const pages = ["https://example.org/millberry-center", "https://example.org/bakar-center"];
  assert.equal(sourcePage("ucsf-bakar", pages, "https://example.org/bakar-center"), pages[1]);
});

const { publicKey, privateKey } = await generateKeyPair("RS256");
const claims = {
  iss: "https://token.actions.githubusercontent.com", repository: "cbzehner/swimfrancisco",
  repository_id: "1214793749", repository_owner_id: "3886290", ref: "refs/heads/main",
  workflow_ref: "cbzehner/swimfrancisco/.github/workflows/schedules.yml@refs/heads/main",
  event_name: "schedule", run_id: "123",
};
function harness() {
  const sent = [], kv = new Map();
  const env = { EMAIL: { send: async (mail) => sent.push(mail) }, REVIEW_TO: "owner@example.com",
    CONDITIONS: { get: async (key) => kv.get(key), put: async (key, value) => kv.set(key, value) } };
  async function send(payload, overrides = {}, tamper = false) {
    await deliver(payload, { ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.org/token" }, async (url, init) => {
      if (url instanceof URL) {
        const token = await new SignJWT({ ...claims, aud: url.searchParams.get("audience"), ...overrides })
          .setProtectedHeader({ alg: "RS256" }).setIssuedAt(overrides.iat ?? Math.floor(Date.now() / 1000)).setExpirationTime("5m").sign(privateKey);
        return Response.json({ value: token });
      }
      const body = init.body + (tamper ? " " : "");
      const request = new Request(url, { ...init, body, headers: { ...init.headers, "Content-Length": String(Buffer.byteLength(body)) } });
      return receipt(request, env, async () => publicKey);
    });
  }
  return { sent, env, send };
}

test("signed workflow receipt goes to the owner once, separate from a silent probe", async () => {
  const { send, sent } = harness();
  await send({ stage: "probe" });
  assert.equal(sent.length, 0);
  await send(live);
  await send(live);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.com");
  assert.match(sent[0].subject, /live.*Example Pool/);
  assert.match(sent[0].text, /actions\/runs\/123/);
});

test("rejects missing identity, changed content, unrelated jobs and preview configuration", async () => {
  const { send, env, sent } = harness();
  assert.equal((await receipt(new Request("https://swimfrancisco.com/api/schedule-receipt", { method: "POST" }), env)).status, 403);
  for (const key of Object.keys(claims).concat("aud")) await assert.rejects(send(live, { [key]: "invalid" }));
  await assert.rejects(send(live, {}, true));
  delete env.REVIEW_TO;
  await assert.rejects(send(live));
  assert.equal(sent.length, 0);
});

test("a mail failure reveals no address and leaves the receipt eligible for retry", async () => {
  const { send, sent, env } = harness();
  const original = env.EMAIL.send;
  env.EMAIL.send = async () => { throw new Error(env.REVIEW_TO); };
  await assert.rejects(send(live), { message: "Receipt rejected" });
  env.EMAIL.send = original;
  await send(live);
  assert.equal(sent.length, 1);
});

test("a current withdrawal never links to a future timetable", () => {
  const metadata = { review: [{ pool: "sample", kind: "next", document: "123", date: "2027-02-01" }] };
  const entry = { pool: "sample", basis: "swim_schedule", window: { start: "2027-01-01", end: "2027-02-01" } };
  const readings = [{ pools: [entry] }, { pools: [entry] }];
  assert.equal(citySheet(metadata, "sample", [change], readings), undefined);
  const upcoming = { ...change, first: "2027-01-03", last: "2027-01-03" };
  assert.equal(citySheet(metadata, "sample", [upcoming], readings), "123");
  assert.equal(citySheet(metadata, "sample", [upcoming], [readings[0], { pools: [] }]), undefined);
});

test("a small clock difference permits fresh tokens only", async () => {
  const { send, sent } = harness();
  const now = Math.floor(Date.now() / 1000);
  await assert.rejects(send(live, { iat: now + 120 }));
  await assert.rejects(send(live, { iat: now - 600 }));
  await send(live, { iat: now + 5 });
  assert.equal(sent.length, 1);
});

test("the independent extraction publisher may send receipts from main", async () => {
  const { send, sent } = harness();
  await send(live, { workflow_ref: claims.workflow_ref.replace("schedules.yml", "schedules-extract.yml") });
  assert.equal(sent.length, 1);
});
