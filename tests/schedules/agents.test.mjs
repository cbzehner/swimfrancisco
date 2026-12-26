import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, instructions, proveLocked, read, refuseSecrets } from "../../schedules/agents.mjs";

// Stand-in programs that record how they were started.
async function programs(t, answer) {
  const directory = await mkdtemp(join(tmpdir(), "swim-agents-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = `#!${process.execPath}
const fs = require("node:fs"); const args = process.argv.slice(2); const name = require("node:path").basename(process.argv[1]);
fs.appendFileSync(${JSON.stringify(join(directory, "calls"))}, JSON.stringify({ name, args, env: process.env, cwd: process.cwd(), files: fs.readdirSync(".") }) + "\\n");
const answer = ${JSON.stringify(answer)}; const secret = answer === "leak" ? fs.readFileSync(fs.readdirSync(".").find((file) => file.endsWith(".txt")), "utf8") : "";
const reply = typeof answer === "string" ? answer + secret : JSON.stringify(answer);
if (name === "codex") fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], reply);
else console.log(JSON.stringify({ is_error: false, structured_output: answer }));`;
  for (const name of ["codex", "claude"]) { await writeFile(join(directory, name), script); await chmod(join(directory, name), 0o755); }
  const saved = { ...process.env };
  Object.assign(process.env, { PATH: `${directory}:${process.env.PATH}`, SCHEDULES_BOT_TOKEN: "push-token", CLOUDFLARE_BROWSER_API_TOKEN: "browser-token", TYPESAFE_API_KEY: "jev-key", ANTHROPIC_API_KEY: "anthropic-key", CODEX_API_KEY: "openai-key" });
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); });
  return async () => (await readFile(join(directory, "calls"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}
const pools = Array.from({ length: 5 }, (_, index) => ({ id: `pool-${index}`, name: `Pool ${index}` }));
const job = (count) => ({ publisher: { name: "City", pages: ["https://example.org/"], domains: ["example.org"], pools: pools.slice(0, count) }, bundle: { sources: [{ id: "page", url: "https://example.org/", text: "Hours" }] }, today: "2027-01-11" });

test("each agent gets only its own key, no tools it could misuse, and an empty folder", async (t) => {
  const calls = await programs(t, { pools: [{ pool: "pool-0" }], other_pages: [] });
  await read(job(1));
  await check(job(1));
  const [reader, checker] = await calls();
  for (const { env } of [reader, checker]) for (const key of ["SCHEDULES_BOT_TOKEN", "CLOUDFLARE_BROWSER_API_TOKEN", "TYPESAFE_API_KEY"]) assert.equal(key in env, false, key);
  assert.equal("ANTHROPIC_API_KEY" in reader.env, false);
  assert.equal("CODEX_API_KEY" in checker.env, false);
  for (const feature of ["shell_tool", "unified_exec", "multi_agent"]) assert.ok(reader.args.some((arg, index) => arg === "--disable" && reader.args[index + 1] === feature), feature);
  const tools = checker.args[checker.args.indexOf("--allowedTools") + 1];
  assert.equal(checker.args[checker.args.indexOf("--tools") + 1], "Read,WebFetch");
  assert.equal(tools, "Read(./**),WebFetch(domain:example.org)");
  assert.deepEqual([reader.files, checker.files], [[], []]);
});

test("the checker may fetch the exact hosts of the configured pages, and no others", async (t) => {
  const calls = await programs(t, { pools: [{ pool: "pool-0" }], other_pages: [] });
  const { publisher, ...rest } = job(1);
  await check({ publisher: { ...publisher, domains: ["ymcasf.org"], pages: ["https://www.ymcasf.org/pools", "https://www.ymcasf.org/holidays", "https://campus.ymcasf.org/x"] }, ...rest });
  const [checker] = await calls();
  const allowed = checker.args[checker.args.indexOf("--allowedTools") + 1].split(",");
  assert.deepEqual(allowed, ["Read(./**)", "WebFetch(domain:ymcasf.org)", "WebFetch(domain:www.ymcasf.org)", "WebFetch(domain:campus.ymcasf.org)"]);
  assert.equal(checker.args[checker.args.indexOf("--tools") + 1], "Read,WebFetch");
});

test("the reader has no web search, in the real run and in the lock probe", async (t) => {
  const calls = await programs(t, { pools: [{ pool: "pool-0" }], other_pages: [] });
  await read(job(1));
  await proveLocked();
  const readers = (await calls()).filter(({ name }) => name === "codex");
  assert.equal(readers.length, 2);
  for (const { args } of readers) {
    const settings = args.flatMap((arg, index) => (["-c", "--config"].includes(args[index - 1]) ? [arg] : []));
    const off = settings.some((setting) => /^web_search\s*=\s*["']?(?:disabled|off|false)["']?$/.test(setting))
      || args.some((arg, index) => args[index - 1] === "--disable" && /web_search/.test(arg));
    assert.ok(off, `web search must be switched off: ${args.join(" ")}`);
  }
});

test("a reader that can still reach a file or its environment is refused", async (t) => {
  await programs(t, "leak");
  await assert.rejects(proveLocked(), /can reach files or its environment/);
});

test("a locked reader passes the same probe", async (t) => {
  await programs(t, "I have no tools.");
  await proveLocked();
});

test("an answer that contains a key is never saved", () => {
  assert.throws(() => refuseSecrets({ uncertain: ["sk-abcdefghijklmnop"] }, { ANTHROPIC_API_KEY: "sk-abcdefghijklmnop" }), /contains a credential/);
  refuseSecrets({ uncertain: ["ordinary doubt"] }, { ANTHROPIC_API_KEY: "sk-abcdefghijklmnop", HOME: "/home" });
});

test("many pools are read in small groups, and a skipped pool is a failure", async (t) => {
  const calls = await programs(t, { pools: [{ pool: "pool-0" }], other_pages: [] });
  await assert.rejects(read(job(5)), /skips pool-/);
  assert.ok((await calls()).length >= 2);
});

test("a successful group's discoveries survive another group failing", async (t) => {
  const other_pages = [{ url: "https://example.org/holiday", why: "holiday hours" }];
  await programs(t, { pools: [0, 1, 2].map((id) => ({pool: "pool-" + id})), other_pages });
  await assert.rejects(check(job(5)), (error) => {
    assert.deepEqual(error.other_pages, other_pages);
    return true;
  });
});

test("visitor hours and prices have their own playbook and schema, and no browsing", async (t) => {
  const calls = await programs(t, { pools: [{ pool: "pool-0" }], other_pages: [] });
  const { publisher, ...rest } = job(1);
  const visit = { ...publisher, visit: true, groups: ["hours"] };
  await read({ publisher: visit, ...rest });
  await check({ publisher: visit, ...rest });
  const [reader, checker] = await calls();
  assert.match(reader.args[reader.args.indexOf("--output-schema") + 1], /visits\.schema\.json$/);
  const pools = JSON.parse(checker.args[checker.args.indexOf("--json-schema") + 1]).properties.pools.items.properties;
  assert.ok(pools.fees && !pools.weekly);
  assert.equal(checker.args[checker.args.indexOf("--tools") + 1], "Read");
  assert.equal(checker.args[checker.args.indexOf("--allowedTools") + 1], "Read(./**)");
  assert.notEqual(await instructions(visit), await instructions(publisher));
});
