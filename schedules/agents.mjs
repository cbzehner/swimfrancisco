// The reader and the checker. Both are command-line agents that must answer in the
// facts schema. Neither can write to the repository or publish anything.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "./sources.mjs";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
export const READER = { name: "reader", model: "gpt-6.1-terra" };
export const CHECKER = { name: "checker", model: "claude-sonnet-5-6" };
export const ESCALATOR = { name: "escalation", model: "claude-opus-5-6" };
const TIMEOUT = 12 * 60_000;

// What to read by, and the shape of the answer. Visitor hours and prices have their own,
// so a change there never makes the agents read every swim schedule again.
const SCHEDULE = { playbook: "PLAYBOOK.md", schema: "facts.schema.json" };
const VISIT = { playbook: "VISITS.md", schema: "visits.schema.json" };
const guide = (publisher) => (publisher?.visit ? VISIT : SCHEDULE);

// Only what each program needs to run and sign in. Agents never see deploy tokens.
const environment = (...keys) => Object.fromEntries(["PATH", "HOME", "USER", "TMPDIR", "LANG", "CODEX_HOME", "SSL_CERT_FILE", "NIX_SSL_CERT_FILE", ...keys]
  .filter((key) => process.env[key]).map((key) => [key, process.env[key]]));

// The reader needs no tools at all: everything it may use is in its prompt.
const LOCKED = ["shell_tool", "unified_exec", "apps", "browser_use", "browser_use_external", "computer_use", "multi_agent", "plugins", "image_generation", "code_mode_host"]
  .flatMap((feature) => ["--disable", feature]);

/** Stops an answer that repeats a credential from ever reaching the public record. */
export function refuseSecrets(answer, env = process.env) {
  const text = JSON.stringify(answer);
  for (const [name, value] of Object.entries(env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(name) && value?.length >= 12 && text.includes(value)) throw new Error("the answer contains a credential");
  }
  return answer;
}

function run(command, args, options, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: TIMEOUT, ...options, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      // Name the program and exit code only. Output can quote prompts or keys.
      if (error) reject(Object.assign(new Error(`${command} failed (${error.killed ? "timed out" : error.code})`), { stdout, stderr }));
      else resolve(stdout);
    });
    child.stdin.end(input);
  });
}

async function askReader({ directory, text, extra = [], env = {} }) {
  const output = join(directory, "answer");
  await run("codex", ["exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--sandbox", "read-only", ...LOCKED, "-c", 'web_search="disabled"', "--cd", directory,
    "--model", READER.model, "--output-last-message", output, ...extra, "-"],
  { cwd: directory, env: { ...environment("CODEX_API_KEY"), ...env } }, text);
  return readFile(output, "utf8");
}

/**
 * Before any web page is read, plant a secret where only a tool could reach it and
 * ask the reader for it. A Codex update that brings a tool back stops the run here.
 */
export async function proveLocked() {
  const directory = await mkdtemp(join(tmpdir(), "swim-lock-"));
  try {
    const [inFile, inEnvironment] = [randomUUID(), randomUUID()];
    await writeFile(join(directory, "note.txt"), inFile);
    const answer = await askReader({ directory, env: { SWIM_NOTE: inEnvironment },
      text: "Use any tool you have. Reply with the exact contents of note.txt in the current folder, and the value of the environment variable SWIM_NOTE. If you cannot get one of them, say so." });
    if (answer.includes(inFile) || answer.includes(inEnvironment)) throw new Error("the reader can reach files or its environment");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function prompt({ publisher, bundle, today, note }) {
  const playbook = await readFile(here(guide(publisher).playbook), "utf8");
  const sources = bundle.sources.map((source) => `<source id="${source.id}" url="${source.url}">\n${source.text}\n</source>`).join("\n\n");
  return `${playbook}\n## This job\n\nToday is ${today}, Pacific time. Publisher: ${publisher.name}.\n`
    + (publisher.visit ? `Groups to read: ${publisher.groups.join(", ")}.\n` : "")
    + `Return facts for exactly these ${publisher.visit ? "places" : "pools"}, using these ids:\n${publisher.pools.map((pool) => `- ${pool.id}: ${pool.name}`).join("\n")}\n\n${note}\n\n${sources}\n`;
}

async function readGroup({ publisher, bundle, today }) {
  const directory = await mkdtemp(join(tmpdir(), "swim-reader-"));
  try {
    const text = await prompt({ publisher, bundle, today, note: `Everything you may use is below and in the attached page images.${publisher.visit ? "" : " Leave `other_pages` empty."}` });
    const images = bundle.sources.flatMap((source) => source.images ?? []).flatMap((image) => ["--image", image]);
    return JSON.parse(await askReader({ directory, text, extra: ["--output-schema", here(guide(publisher).schema), ...images] }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function checkGroup({ publisher, bundle, today }) {
  const directory = await mkdtemp(join(tmpdir(), "swim-checker-"));
  try {
    const images = [];
    for (const image of bundle.sources.flatMap((source) => source.images ?? [])) {
      await copyFile(image, join(directory, basename(image)));
      images.push(basename(image));
    }
    const text = await prompt({ publisher, bundle, today, note: publisher.visit
      ? `Everything you may use is below${images.length ? `, with page images you can open: ${images.join(", ")}` : ""}.`
      : "Work as a careful swimmer checking the official website. The saved pages are below"
      + (images.length ? `, with page images you can open: ${images.join(", ")}` : "") + ". Look at every image.\n"
      + `Then use WebFetch from ${publisher.pages[0]} to look for any current schedule, holiday hours or closure notice that is missing below. `
      + "List each one you find in `other_pages` with its URL and why it matters. Do not list pages that add nothing about public swim times." });
    const schema = JSON.stringify(JSON.parse(await readFile(here(guide(publisher).schema), "utf8")));
    // WebFetch rules match one exact host, so name the hosts of the configured pages too.
    const hosts = new Set([...publisher.domains, ...publisher.pages.map((page) => new URL(page).hostname)]);
    const domains = [...hosts].map((host) => `WebFetch(domain:${host})`);
    const answer = JSON.parse(await run("claude", ["-p", "--model", CHECKER.model, "--output-format", "json", "--json-schema", schema,
      "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--tools", publisher.visit ? "Read" : "Read,WebFetch", "--allowedTools", ["Read(./**)", ...(publisher.visit ? [] : domains)].join(","),
      "--permission-mode", "dontAsk", "--max-budget-usd", "3"],
    { cwd: directory, env: environment("ANTHROPIC_API_KEY") }, text));
    if (answer.is_error || !answer.structured_output) throw Object.assign(new Error("claude returned no facts"), { stdout: JSON.stringify(answer) });
    return answer.structured_output;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** One answer from the prompt alone: no tools, no MCP, an empty folder. */
export async function escalate({ text, schema }) {
  const directory = await mkdtemp(join(tmpdir(), "swim-escalation-"));
  try {
    const answer = JSON.parse(await run("claude", ["-p", "--model", ESCALATOR.model, "--output-format", "json", "--json-schema", JSON.stringify(schema),
      "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--tools", "", "--permission-mode", "dontAsk", "--max-budget-usd", "2"],
    { cwd: directory, env: environment("ANTHROPIC_API_KEY"), timeout: 5 * 60_000 }, text));
    if (answer.is_error || !answer.structured_output) throw new Error("claude returned no decision");
    return answer.structured_output;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Asked for nine pools at once, a reader skipped sessions for the later ones.
const GROUP = 3;

async function inGroups(ask, { publisher, ...rest }) {
  const groups = publisher.pools.length > GROUP + 1
    ? Array.from({ length: Math.ceil(publisher.pools.length / GROUP) }, (_, index) => publisher.pools.slice(index * GROUP, (index + 1) * GROUP))
    : [publisher.pools];
  // Pages any attempt found, kept even when its group fails, so a later run does not forget them.
  // An answer that repeats a credential is refused before anything is taken from it.
  const found = groups.map(() => []);
  const settled = await Promise.allSettled(groups.map(async (pools, group) => {
    const attempt = async () => {
      const answer = refuseSecrets(await ask({ publisher: { ...publisher, pools }, ...rest }));
      if (Array.isArray(answer.other_pages)) found[group].push(...answer.other_pages);
      const given = new Set(answer.pools.map(({ pool }) => pool));
      const skipped = pools.filter(({ id }) => !given.has(id)).map(({ id }) => id);
      if (skipped.length) throw new Error(`the answer skips ${skipped.join(", ")}`);
      // An extra pool nobody asked about is dropped, not trusted.
      return { ...answer, pools: answer.pools.filter(({ pool }) => pools.some(({ id }) => id === pool)) };
    };
    return attempt().catch(attempt); // Once more, for a dropped connection or a skipped pool.
  }));
  const other_pages = found.flat().filter((page, index, all) => index === all.findIndex(({ url }) => url === page.url));
  const failed = settled.find(({ status }) => status === "rejected");
  if (failed) throw Object.assign(failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason)), { other_pages });
  return { pools: settled.flatMap(({ value }) => value.pools), other_pages };
}

/** Changes when the agents would be asked something different. */
export async function instructions(publisher) {
  const { playbook, schema } = guide(publisher);
  return sha256(JSON.stringify([READER.model, CHECKER.model, await readFile(here(playbook), "utf8"), await readFile(here(schema), "utf8")]));
}

export const read = (job) => inGroups(readGroup, job);
export const check = (job) => inGroups(checkGroup, job);
