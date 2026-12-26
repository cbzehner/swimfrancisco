import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, openSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { changeScope, checkBuildCI, generatedSchedulePath, promoteScheduleCommit, stageScheduleChanges, waitForCommitCI } from "../../scripts/check-build-ci.mjs";

// A push hook names the real repository to everything it starts. These tests build their own.
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete process.env[name];

const commit = "a".repeat(40);
const environment = { WORKERS_CI: "1", WORKERS_CI_BRANCH: "main", WORKERS_CI_COMMIT_SHA: commit };
const successfulRun = { head_sha: commit, head_branch: "main", event: "push", status: "completed", conclusion: "success" };

function gate(responses, overrides = {}) {
  let elapsed = 0;
  const requests = [];
  const sleeps = [];
  const logs = [];
  return {
    requests,
    sleeps,
    logs,
    run: () => (overrides.publication ? waitForCommitCI : checkBuildCI)({
      commit, branch: "main",
      environment,
      readHead: () => commit,
      now: () => elapsed,
      sleep: async (milliseconds) => { sleeps.push(milliseconds); elapsed += milliseconds; },
      log: (message) => { logs.push(message); },
      fetch: async (url, options) => {
        const response = responses[Math.min(requests.length, responses.length - 1)];
        requests.push({ url, options });
        return response instanceof Response ? response : Response.json(response);
      },
      ...overrides,
    }),
  };
}

test("the production gate requires successful CI for the exact main push commit", async () => {
  const check = gate([{ workflow_runs: [successfulRun] }]);
  assert.deepEqual(await check.run(), successfulRun);
  assert.equal(check.requests.length, 1);
  assert.deepEqual(Object.fromEntries(check.requests[0].url.searchParams), {
    head_sha: commit, branch: "main", event: "push", per_page: "1",
  });
  assert.equal(check.requests[0].options.headers.authorization, undefined);
  assert.equal(check.sleeps.length, 0);
});

test("CI lookup reports authentication mode without exposing the token", async () => {
  const anonymous = gate([{ workflow_runs: [successfulRun] }]);
  await anonymous.run();
  assert.ok(anonymous.logs.some((message) => message.includes("unauthenticated") && message.includes("build-only GITHUB_TOKEN")));

  const authenticated = gate([{ workflow_runs: [successfulRun] }], {
    environment: { ...environment, GITHUB_TOKEN: "private-test-token" },
  });
  await authenticated.run();
  assert.equal(authenticated.requests[0].options.headers.authorization, "Bearer private-test-token");
  assert.ok(authenticated.logs.every((message) => !message.includes("private-test-token") && !message.includes("unauthenticated")));
});

test("CI failure reports a canonical run URL without trusting server text", async () => {
  const receipts = [];
  const check = gate([{ workflow_runs: [{ ...successfulRun, id: 123, conclusion: 'failure', html_url: 'https://attacker.invalid/private' }] }], { report: value => receipts.push(value) });
  await assert.rejects(check.run(), /did not complete successfully/);
  assert.deepEqual(receipts, [{ check_url: 'https://github.com/cbzehner/swimfrancisco/actions/runs/123', ci_status: 'completed', ci_conclusion: 'failure' }]);
});

test("promotion CLI writes a safe failure receipt even before pushing", t => {
  const directory = mkdtempSync(join(tmpdir(), 'ci-receipt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const receipt = join(directory, 'receipt.json');
  writeFileSync(receipt, 'previous complete receipt');
  const previous = openSync(receipt, 'r');
  t.after(() => closeSync(previous));
  assert.throws(() => execFileSync('node', ['scripts/check-build-ci.mjs', 'promote', 'invalid', 'invalid', `--receipt=${receipt}`], { stdio: 'pipe' }));
  assert.deepEqual(JSON.parse(readFileSync(receipt)), { status: 'failed', failure_code: 'promotion_failed' });
  assert.equal(readFileSync(previous, 'utf8'), 'previous complete receipt', 'the receipt is atomically replaced, never truncated');
});

test("missing and pending runs wait until the same commit passes", async () => {
  const check = gate([
    { workflow_runs: [] },
    { workflow_runs: [{ ...successfulRun, status: "in_progress", conclusion: null }] },
    { workflow_runs: [successfulRun] },
  ]);
  assert.deepEqual(await check.run(), successfulRun);
  assert.deepEqual(check.sleeps, [30_000, 30_000]);
});

for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", null]) {
  test(`completed ${conclusion} CI fails without polling`, async () => {
    const check = gate([{ workflow_runs: [{ ...successfulRun, conclusion }] }]);
    await assert.rejects(check.run(), /did not complete successfully/);
    assert.equal(check.requests.length, 1);
    assert.equal(check.sleeps.length, 0);
  });
}

test("a newer pending rerun cannot use an older successful result", async () => {
  const pending = { ...successfulRun, run_attempt: 2, status: "queued", conclusion: null };
  const check = gate([
    { workflow_runs: [pending, successfulRun] },
    { workflow_runs: [{ ...pending, status: "completed", conclusion: "failure" }, successfulRun] },
  ]);
  await assert.rejects(check.run(), /did not complete successfully/);
  assert.deepEqual(check.sleeps, [30_000]);
});

test("publication accepts CI that finishes after twelve minutes", async () => {
  const check = gate([
    ...Array.from({ length: 25 }, () => ({ workflow_runs: [] })),
    { workflow_runs: [successfulRun] },
  ], { publication: true, timeoutMilliseconds: 20 * 60_000 });
  assert.deepEqual(await check.run(), successfulRun);
  assert.equal(check.sleeps.length, 25);
});

test("deployment accepts CI that finishes after twelve minutes", async () => {
  const check = gate([
    ...Array.from({ length: 25 }, () => ({ workflow_runs: [] })),
    { workflow_runs: [successfulRun] },
  ]);
  assert.deepEqual(await check.run(), successfulRun);
  assert.equal(check.sleeps.length, 25);
});

test("pending deployment CI times out within fifteen minutes and at most 31 requests", async () => {
  const check = gate([{ workflow_runs: [] }]);
  await assert.rejects(check.run(), /Timed out/);
  assert.ok(check.requests.length <= 31);
  assert.equal(check.sleeps.reduce((total, milliseconds) => total + milliseconds, 0), 900_000);
});

test("request time counts toward the fifteen-minute deadline", async () => {
  let elapsed = 0;
  const check = gate([], {
    now: () => elapsed,
    fetch: async () => {
      elapsed = 900_001;
      return Response.json({ workflow_runs: [successfulRun] });
    },
  });
  await assert.rejects(check.run(), /Timed out/);
  assert.equal(check.sleeps.length, 0);
});

test("response parsing time counts toward the fifteen-minute deadline", async () => {
  let elapsed = 0;
  const check = gate([], {
    now: () => elapsed,
    fetch: async () => ({
      ok: true,
      json: async () => {
        elapsed = 900_001;
        return { workflow_runs: [successfulRun] };
      },
    }),
  });
  await assert.rejects(check.run(), /Timed out/);
  assert.equal(check.sleeps.length, 0);
});

test("temporary API and network failures retry without exposing failure details", async () => {
  const check = gate([
    new Response("upstream diagnostic", { status: 503 }),
    new Response("request expired", { status: 408 }),
    { workflow_runs: [successfulRun] },
  ]);
  assert.deepEqual(await check.run(), successfulRun);
  assert.deepEqual(check.sleeps, [30_000, 30_000]);
  assert.ok(check.logs.every((message) => !message.includes("upstream diagnostic") && !message.includes("request expired")));
  assert.ok(check.logs.some((message) => message.includes("HTTP 503") && message.includes("30 seconds")));

  const disconnected = gate([], { fetch: async () => { throw new Error("token=secret"); } });
  await assert.rejects(disconnected.run(), /Timed out/);
  assert.ok(disconnected.logs.every((message) => !message.includes("token=secret")));
  assert.ok(disconnected.logs.some((message) => message.includes("network error or request timeout")));
});

test("rate-limit retries honor Retry-After and reset headers", async () => {
  const retryAfter = gate([
    new Response(null, { status: 429, headers: { "retry-after": "45" } }),
    { workflow_runs: [successfulRun] },
  ]);
  await retryAfter.run();
  assert.deepEqual(retryAfter.sleeps, [45_000]);

  const reset = gate([
    new Response(null, { status: 429, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "120" } }),
    { workflow_runs: [successfulRun] },
  ]);
  await reset.run();
  assert.deepEqual(reset.sleeps, [120_000]);
});

test("rate-limit retries use a normal poll delay for zero or past waits", async () => {
  const retryAfter = gate([
    new Response(null, { status: 429, headers: { "retry-after": "0" } }),
    { workflow_runs: [successfulRun] },
  ]);
  await retryAfter.run();
  assert.deepEqual(retryAfter.sleeps, [30_000]);

  const reset = gate([
    new Response(null, { status: 429, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "0" } }),
    { workflow_runs: [successfulRun] },
  ], { now: () => 60_000 });
  await reset.run();
  assert.deepEqual(reset.sleeps, [30_000]);
});

test("an unknown rate limit waits at least one minute and backs off", async () => {
  const check = gate([
    new Response(null, { status: 429 }),
    new Response(null, { status: 429 }),
    { workflow_runs: [successfulRun] },
  ]);
  await check.run();
  assert.deepEqual(check.sleeps, [60_000, 120_000]);
});

test("a rate-limited 403 without a reset time waits at least one minute", async () => {
  const check = gate([
    new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    { workflow_runs: [successfulRun] },
  ]);
  await check.run();
  assert.deepEqual(check.sleeps, [60_000, 120_000]);
});

test("Retry-After dates are honored without exceeding the deadline", async () => {
  const retryAt = gate([
    new Response(null, { status: 429, headers: { "retry-after": new Date(90_000).toUTCString() } }),
    { workflow_runs: [successfulRun] },
  ]);
  await retryAt.run();
  assert.deepEqual(retryAt.sleeps, [90_000]);

  const beyondDeadline = gate([
    new Response(null, { status: 429, headers: { "retry-after": "3600" } }),
    { workflow_runs: [successfulRun] },
  ]);
  await assert.rejects(beyondDeadline.run(), /Timed out/);
  assert.deepEqual(beyondDeadline.sleeps, [900_000]);
  assert.equal(beyondDeadline.requests.length, 1);
  assert.ok(beyondDeadline.logs.some((message) => message.includes("HTTP 429") && message.includes("900 seconds") && message.includes("reaches the build deadline")));
});

test("a temporary network failure can recover on the next attempt", async () => {
  let attempts = 0;
  const check = gate([], {
    fetch: async () => {
      if (++attempts === 1) throw new DOMException("request timed out", "TimeoutError");
      return Response.json({ workflow_runs: [successfulRun] });
    },
  });
  assert.deepEqual(await check.run(), successfulRun);
  assert.deepEqual(check.sleeps, [30_000]);
  assert.equal(attempts, 2);
});

test("permanent API failures and invalid JSON fail without retrying", async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const check = gate([new Response("do not expose this body", { status })]);
    await assert.rejects(check.run(), new RegExp(`HTTP ${status}`));
    assert.equal(check.requests.length, 1);
    assert.equal(check.sleeps.length, 0);
  }

  const invalidJson = gate([new Response("{", { headers: { "content-type": "application/json" } })]);
  await assert.rejects(invalidJson.run(), /invalid workflow runs/);
  assert.equal(invalidJson.requests.length, 1);
  assert.equal(invalidJson.sleeps.length, 0);
});

test("a rate-limited 403 retries, while other 403 responses fail", async () => {
  const rateLimited = gate([
    new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "120" } }),
    { workflow_runs: [successfulRun] },
  ]);
  await rateLimited.run();
  assert.deepEqual(rateLimited.sleeps, [120_000]);

  const forbidden = gate([new Response("forbidden", { status: 403 })]);
  await assert.rejects(forbidden.run(), /HTTP 403/);
  assert.equal(forbidden.sleeps.length, 0);
});

for (const mismatch of [{ head_sha: "b".repeat(40) }, { head_branch: "preview" }, { event: "pull_request" }]) {
  test(`CI cannot approve mismatched ${Object.keys(mismatch)[0]}`, async () => {
    const check = gate([{ workflow_runs: [{ ...successfulRun, ...mismatch }] }]);
    await assert.rejects(check.run(), /does not match/);
    assert.equal(check.sleeps.length, 0);
  });
}

for (const buildEnvironment of [{}, { GITHUB_ACTIONS: "true", CI: "true" }, { WORKERS_CI: "1", WORKERS_CI_BRANCH: "preview" }]) {
  test(`local, GitHub, and preview builds skip without git or network: ${JSON.stringify(buildEnvironment)}`, async () => {
    const check = gate([], {
      environment: buildEnvironment,
      readHead: () => assert.fail("skip must not read git"),
      fetch: () => assert.fail("skip must not query CI and wait on itself"),
    });
    assert.equal(await check.run(), null);
    assert.equal(check.sleeps.length, 0);
  });
}

test("main Workers Builds fail closed on absent metadata or a different checkout", async () => {
  for (const invalid of [
    { WORKERS_CI: "1" },
    { ...environment, WORKERS_CI_COMMIT_SHA: undefined },
    { ...environment, WORKERS_CI_COMMIT_SHA: "abc123" },
  ]) {
    const check = gate([], { environment: invalid });
    await assert.rejects(check.run(), /Workers Builds/);
    assert.equal(check.requests.length, 0);
  }
  const check = gate([], { readHead: () => "b".repeat(40) });
  await assert.rejects(check.run(), /does not match git HEAD/);
  assert.equal(check.requests.length, 0);
});

test("a checkout change after waiting for CI stops the build", async () => {
  const changedCommit = "b".repeat(40);
  const check = gate([
    { workflow_runs: [] },
    { workflow_runs: [successfulRun] },
  ], {
    readHead: () => check.sleeps.length ? changedCommit : commit,
  });
  await assert.rejects(check.run(), /does not match git HEAD/);
  assert.equal(check.requests.length, 1);
});

test("a checkout change before CI approval stops the build", async () => {
  const check = gate([{ workflow_runs: [successfulRun] }], {
    readHead: () => check.requests.length ? "b".repeat(40) : commit,
  });
  await assert.rejects(check.run(), /does not match git HEAD/);
  assert.equal(check.requests.length, 1);
});

test("malformed response failures stop the build", async () => {
  const unavailable = gate([], { fetch: async () => new Response("unavailable", { status: 503 }) });
  await assert.rejects(unavailable.run(), /Timed out/);
  const malformed = gate([{ message: "unexpected response" }]);
  await assert.rejects(malformed.run(), /invalid workflow runs/);
  const invalidRun = gate([{ workflow_runs: [{}] }]);
  await assert.rejects(invalidRun.run(), /invalid workflow runs/);
  for (const run of [null, 0]) {
    const check = gate([{ workflow_runs: [run] }]);
    await assert.rejects(check.run(), /invalid workflow runs/);
  }
});

test("an optional GitHub token only authenticates the read request", async () => {
  const check = gate([{ workflow_runs: [successfulRun] }], { environment: { ...environment, GITHUB_TOKEN: "test-token" } });
  await check.run();
  assert.equal(check.requests[0].options.headers.authorization, "Bearer test-token");
  assert.equal(check.requests[0].options.method, undefined);
});

test("automation CI lookup pins the temporary branch and never accepts main's run", async () => {
  const branch = "auto/schedules/123-1-1";
  for (const returnedBranch of [branch, "main"]) {
    const options = {
      commit, branch, environment: {}, readHead: () => commit, log: () => {},
      fetch: async (url) => {
        assert.equal(url.searchParams.get("head_sha"), commit);
        assert.equal(url.searchParams.get("branch"), branch);
        return Response.json({ workflow_runs: [{ ...successfulRun, head_branch: returnedBranch }] });
      },
    };
    if (returnedBranch === branch) assert.equal((await waitForCommitCI(options)).conclusion, "success");
    else await assert.rejects(waitForCommitCI(options), /does not match/);
  }
});

test("generated path allowlist excludes credentials, source code, and unexpected artifact names", () => {
  for (const path of [
    "content/spots/mission-community-pool.md", "content/spots/mission-community-pool.zh-Hant.md",
    "data/bulletin.json", "data/i18n/en.json", "schedule-tools/src/schedules/registry.toml",
    "data/i18n/dynamic-labels.json",
    "data/mission-community-pool/2026-09-02-67f2a420e8fc/source.pdf",
    "data/mission-community-pool/2026-09-02-67f2a420e8fc/openai-gpt-5-5-2026-04-23.json",
    "data/mission-community-pool/2026-09-02-67f2a420e8fc/openai-gpt-6-2027-01-30.json",
    "data/north-beach-pool/2026-09-06-67f2a420e8fc/source-bundle.json",
    "data/north-beach-pool/2026-09-06-67f2a420e8fc/openai-pool-bundle.json",
  ]) assert.equal(generatedSchedulePath(path), true, path);
  for (const path of [
    ".env", ".github/workflows/ci.yml", "schedule-tools/src/schedules/publish.py",
    "content/spots/../../.env", "content/spots/pool.md\n", "data/i18n/private.json",
    "data/dynamic-labels.json", "data/i18n/fi.json", "content/spots/mission-community-pool.fi.md",
    "data/pool/2026-09-02-67f2a420e8fc/request.json", "data/pool/2026-09-02-67f2a420e8fc/other-model.json",
    "data/north-beach-pool/2026-09-06-67f2a420e8fc/bundle.json",
  ]) assert.equal(generatedSchedulePath(path), false, path);
});

const command = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// One baseline repository for the whole module: building it costs a bare
// init, a clone, and a commit, and every promotion test wants the same
// starting point. Each test clones its own writable origin from it, so the
// pushes one test makes are invisible to the next.
const baselineRemote = (() => {
  const directory = mkdtempSync(join(tmpdir(), "swim-promotion-baseline-"));
  process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
  const remote = join(directory, "baseline.git");
  const work = join(directory, "work");
  command(directory, ["init", "--bare", "--initial-branch=main", remote]);
  command(directory, ["clone", remote, work]);
  command(work, ["config", "user.name", "Schedule test"]);
  command(work, ["config", "user.email", "test@example.invalid"]);
  writeFileSync(join(work, "seed.txt"), "baseline\n");
  command(work, ["add", "seed.txt"]);
  command(work, ["commit", "-m", "Baseline"]);
  command(work, ["push", "origin", "main"]);
  return remote;
})();

function promotionRepository(t, { path = "content/spots/test-pool.md", symlink = false, prune = false, partialPrune = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "swim-promotion-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const remote = join(directory, "origin.git");
  const work = join(directory, "work");
  command(directory, ["clone", "--bare", baselineRemote, remote]);
  command(directory, ["clone", remote, work]);
  const git = (args) => command(work, args);
  git(["config", "user.name", "Schedule test"]);
  git(["config", "user.email", "test@example.invalid"]);
  const prunedSnapshot = "data/test-pool/2026-09-02-67f2a420e8fc/reviewed.json";
  if (prune || partialPrune) {
    mkdirSync(join(work, "data/test-pool/2026-09-02-67f2a420e8fc"), { recursive: true });
    writeFileSync(join(work, prunedSnapshot), "{}\n");
    git(["add", prunedSnapshot]);
    // The partial case leaves a sibling behind, so deleting the review alone
    // would turn a reviewed capture back into a pending one.
    if (partialPrune) {
      writeFileSync(join(work, "data/test-pool/2026-09-02-67f2a420e8fc/source.sha256"), "a".repeat(64) + "\n");
      git(["add", "data/test-pool/2026-09-02-67f2a420e8fc/source.sha256"]);
    }
    git(["commit", "-m", "Obsolete capture"]);
    git(["push", "origin", "main"]);
  }
  const base = git(["rev-parse", "HEAD"]).trim();
  mkdirSync(join(work, "content/spots"), { recursive: true });
  if (symlink) symlinkSync("../../seed.txt", join(work, path));
  else writeFileSync(join(work, path), "generated schedule\n");
  git(["add", path]);
  if (prune || partialPrune) git(["rm", "-q", prunedSnapshot]);
  git(["commit", "-m", "Accepted schedule"]);
  const candidate = git(["rev-parse", "HEAD"]).trim();
  const branch = "auto/schedules/123-1-1";
  const remoteHead = (ref = "main") => command(remote, ["rev-parse", `refs/heads/${ref}`]).trim();
  const advanceMain = () => {
    const other = join(directory, "other");
    command(directory, ["clone", remote, other]);
    command(other, ["config", "user.name", "Concurrent author"]);
    command(other, ["config", "user.email", "other@example.invalid"]);
    writeFileSync(join(other, "user-change.txt"), "preserve me\n");
    command(other, ["add", "user-change.txt"]);
    command(other, ["commit", "-m", "Concurrent change"]);
    command(other, ["push", "origin", "main"]);
    return remoteHead();
  };
  return { work, base, candidate, branch, git, remoteHead, advanceMain,
    options: { base, branch, git, environment: {}, waitForCI: async ({ commit, branch, timeoutMilliseconds }) => {
      assert.equal(timeoutMilliseconds, 20 * 60_000);
      assert.equal(remoteHead(branch), commit);
      assert.equal(remoteHead(), base);
      return { ...successfulRun, id: 123, head_sha: commit, head_branch: branch, html_url: "https://attacker.invalid/untrusted" };
    } },
  };
}

test("stage rejects unexpected paths before changing the index", (t) => {
  const repository = promotionRepository(t);
  writeFileSync(join(repository.work, ".env"), "do not publish\n");
  writeFileSync(join(repository.work, "content/spots/test-pool.md"), "updated\n");
  assert.throws(() => stageScheduleChanges(repository), /Unexpected/);
  assert.equal(repository.git(["diff", "--cached", "--name-only"]), "");
});

test("stage ignores extraction timestamps but preserves direct validity changes", (t) => {
  const repository = promotionRepository(t);
  const path = "data/test-pool/2026-09-02-67f2a420e8fc/direct-test.json";
  mkdirSync(join(repository.work, "data/test-pool/2026-09-02-67f2a420e8fc"), { recursive: true });
  const artifact = { provider: "direct", extracted_at: "yesterday", payload: { effective_start: "2026-09-01", sessions: [] } };
  writeFileSync(join(repository.work, path), JSON.stringify(artifact));
  repository.git(["add", path]);
  repository.git(["commit", "-m", "Direct capture"]);
  writeFileSync(join(repository.work, path), JSON.stringify({ ...artifact, extracted_at: "today" }));
  assert.equal(stageScheduleChanges(repository).changed, false);
  writeFileSync(join(repository.work, path), JSON.stringify({ ...artifact, payload: { ...artifact.payload, effective_start: "2026-09-02" } }));
  assert.equal(stageScheduleChanges(repository).changed, true);
  writeFileSync(join(repository.work, path), JSON.stringify({ ...artifact, payload: { ...artifact.payload, sessions: [{ day: "monday" }] } }));
  assert.equal(stageScheduleChanges(repository).changed, true);
});

test("stage treats PDF dates as facts, not direct-source clock metadata", (t) => {
  const repository = promotionRepository(t);
  const path = "data/test-pool/2026-09-02-67f2a420e8fc/openai-gpt-5-5-2026-04-23.json";
  mkdirSync(join(repository.work, "data/test-pool/2026-09-02-67f2a420e8fc"), { recursive: true });
  writeFileSync(join(repository.work, path), JSON.stringify({ provider: "openai", payload: { effective_start: "2026-09-01" } }));
  repository.git(["add", path]);
  repository.git(["commit", "-m", "PDF capture"]);
  writeFileSync(join(repository.work, path), JSON.stringify({ provider: "openai", payload: { effective_start: "2026-09-02" } }));
  assert.equal(stageScheduleChanges(repository).changed, true);
});

test("stage commits a pruned snapshot dir but no other deletion", (t) => {
  const repository = promotionRepository(t);
  const snapshot = "data/test-pool/2026-09-02-67f2a420e8fc";
  mkdirSync(join(repository.work, snapshot), { recursive: true });
  writeFileSync(join(repository.work, snapshot, "source.sha256"), "a".repeat(64) + "\n");
  writeFileSync(join(repository.work, snapshot, "reviewed.json"), "{}\n");
  repository.git(["add", snapshot]);
  repository.git(["commit", "-m", "Obsolete capture"]);

  rmSync(join(repository.work, snapshot), { recursive: true });
  const staged = stageScheduleChanges(repository);
  assert.deepEqual(staged.paths.sort(), [`${snapshot}/reviewed.json`, `${snapshot}/source.sha256`]);
  assert.equal(staged.changed, true);
  assert.equal(repository.git(["diff", "--cached", "--name-status"]).trim().split("\n").every((line) => line.startsWith("D\t")), true);
});

for (const path of ["content/spots/test-pool.md", "data/bulletin.json"]) {
  test(`stage refuses to commit the deletion of ${path}`, (t) => {
    const repository = promotionRepository(t);
    if (path !== "content/spots/test-pool.md") {
      mkdirSync(join(repository.work, "data"), { recursive: true });
      writeFileSync(join(repository.work, path), "{}\n");
      repository.git(["add", path]);
      repository.git(["commit", "-m", "Generated artifact"]);
    }
    rmSync(join(repository.work, path));
    assert.throws(() => stageScheduleChanges(repository), /without deletions/);
  });
}

test("stage refuses to delete part of a snapshot dir", (t) => {
  const repository = promotionRepository(t);
  const snapshot = "data/test-pool/2026-09-02-67f2a420e8fc";
  mkdirSync(join(repository.work, snapshot), { recursive: true });
  writeFileSync(join(repository.work, snapshot, "source.sha256"), "a".repeat(64) + "\n");
  writeFileSync(join(repository.work, snapshot, "reviewed.json"), "{}\n");
  repository.git(["add", snapshot]);
  repository.git(["commit", "-m", "Reviewed capture"]);

  rmSync(join(repository.work, snapshot, "reviewed.json"));
  assert.throws(() => stageScheduleChanges(repository), /whole snapshot dir/);
});

test("promotion refuses a commit that deletes part of a snapshot dir", async (t) => {
  const repository = promotionRepository(t, { partialPrune: true });
  await assert.rejects(promoteScheduleCommit(repository.options), /whole snapshot dir/);
  assert.equal(repository.remoteHead(), repository.base);
});

test("promotion accepts a commit that only prunes snapshot dirs", async (t) => {
  const repository = promotionRepository(t, { prune: true });
  const result = await promoteScheduleCommit(repository.options);
  assert.equal(result.status, "promoted");
  assert.equal(repository.remoteHead(), repository.candidate);
});

test("promotion checks the exact temporary-branch commit before fast-forwarding main", async (t) => {
  const repository = promotionRepository(t);
  const result = await promoteScheduleCommit(repository.options);
  assert.equal(result.status, "promoted");
  assert.equal(result.commit, repository.candidate);
  assert.equal(repository.remoteHead(), repository.candidate);
  assert.equal(result.check_url, "https://github.com/cbzehner/swimfrancisco/actions/runs/123");
});

test("failed CI never updates main", async (t) => {
  const repository = promotionRepository(t);
  await assert.rejects(promoteScheduleCommit({ ...repository.options, waitForCI: async () => {
    throw new Error("CI failed");
  } }), /CI failed/);
  assert.equal(repository.remoteHead(), repository.base);
});

for (const race of ["during checks", "during push"]) {
  test(`a concurrent main update ${race} is preserved and requires rebuilding`, async (t) => {
    const repository = promotionRepository(t);
    let newMain;
    const result = await promoteScheduleCommit({ ...repository.options,
      waitForCI: async (options) => {
        const check = await repository.options.waitForCI(options);
        if (race === "during checks") newMain = repository.advanceMain();
        return check;
      },
      git: (args) => {
        if (race === "during push" && args[0] === "push" && args.at(-1).endsWith(":refs/heads/main")) newMain = repository.advanceMain();
        return repository.git(args);
      },
    });
    assert.equal(result.status, "stale");
    assert.equal(repository.remoteHead(), newMain);
  });
}

for (const options of [{ path: ".env" }, { symlink: true }]) {
  test(`promotion rejects unsafe generated changes: ${JSON.stringify(options)}`, async (t) => {
    const repository = promotionRepository(t, options);
    await assert.rejects(promoteScheduleCommit(repository.options), /unexpected generated paths|regular generated files/);
    assert.equal(repository.remoteHead(), repository.base);
  });
}

test("only regular schedule data skips the code tests; any doubt runs them all", (t) => {
  const root = mkdtempSync(join(tmpdir(), "swim-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, encoding: "utf8" });
  const commitFiles = (files, link) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    if (link) { mkdirSync(join(root, link, ".."), { recursive: true }); symlinkSync("/etc/passwd", join(root, link)); }
    git(["add", "-A"]);
    git(["commit", "-qm", "change"]);
    return git(["rev-parse", "HEAD"]).trim();
  };
  git(["init", "-q"]);
  const capture = "data/sava-pool/2026-12-22-39efe532dcd7";
  const base = commitFiles({ "content/spots/sava-pool.md": "old", [`${capture}/reviewed.json`]: "old", "tests/a.py": "old" });
  const data = commitFiles({ "content/spots/sava-pool.md": "new", "data/bulletin.json": "{}" });
  assert.equal(changeScope(base, data, git), "data");
  const code = commitFiles({ "content/spots/sava-pool.md": "newer", "tests/a.py": "new" });
  assert.equal(changeScope(data, code, git), "code");
  assert.equal(changeScope(base, code, git), "code");
  // Automation deletes whole snapshot dirs and nothing else.
  const deletion = (paths, from) => {
    git(["checkout", "-q", "--detach", from]);
    git(["rm", "-q", ...paths]);
    git(["commit", "-qm", "delete"]);
    return changeScope(from, git(["rev-parse", "HEAD"]).trim(), git);
  };
  const full = commitFiles({ [`${capture}/source.html`]: "page", "tests/a.py": "new" });
  assert.equal(deletion([`${capture}/reviewed.json`, `${capture}/source.html`], full), "data");
  assert.equal(deletion([`${capture}/reviewed.json`], full), "code");
  assert.equal(deletion(["content/spots/sava-pool.md"], full), "code");
  // A publisher's record drops a document it no longer prints.
  const record = "schedules/record/rec-park";
  git(["checkout", "-q", "--detach", full]);
  const read = commitFiles({ [`${record}/reader.json`]: "{}", [`${record}/document-30660.pdf`]: "pdf" });
  assert.equal(changeScope(full, read, git), "data");
  assert.equal(deletion([`${record}/document-30660.pdf`], read), "data");
  assert.equal(deletion([`${record}/reader.json`], read), "code");
  assert.equal(generatedSchedulePath("data/visits.json"), true);
  assert.equal(generatedSchedulePath("schedules/run.mjs"), false);
  assert.equal(generatedSchedulePath("schedules/record/rec-park/run.mjs"), false);
  git(["checkout", "-q", "--detach", code]);
  const linked = commitFiles({}, "content/spots/rossi-pool.md");
  assert.equal(changeScope(code, linked, git), "code");
  for (const [from, to] of [[base, base], [data, base], ["0".repeat(40), data], ["", data], [undefined, data], ["f".repeat(40), data]]) {
    assert.equal(changeScope(from, to, git), "code");
  }
});
