import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "smol-toml";
import { splitFrontMatter } from "./lib/spot-frontmatter.mjs";

const root = process.cwd();
const dataDir = path.join(root, "data");
const outPath = path.join(root, "data", "bulletin.json");

async function reviewedSnapshotPaths(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      paths.push(...await reviewedSnapshotPaths(fullPath));
    } else if (entry.isFile() && entry.name === "reviewed.json") {
      paths.push(fullPath);
    }
  }
  return paths;
}

// Only pages controlled by live publishers contribute agent decisions.
const config = await readFile(path.join(root, "schedules/publishers.toml"), "utf8")
  .catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
const live = (parse(config).publisher ?? []).filter((item) => item.live)
  .flatMap((item) => item.pools.map(({ id }) => id)).sort();
const pages = await Promise.all(live.map(async (id) => {
  const text = await readFile(path.join(root, "content/spots", id + ".md"), "utf8");
  return [id, splitFrontMatter(text, id).front.extra.schedules ?? []];
}));
const agentFingerprint = live.length ? createHash("sha256").update(JSON.stringify(pages)).digest("hex") : undefined;

const snapshots = await reviewedSnapshotPaths(dataDir);
snapshots.sort();

const snapshotData = await Promise.all(
  snapshots.map((snapshot) => readFile(snapshot))
);

const hash = createHash("sha256");
for (let i = 0; i < snapshots.length; i++) {
  hash.update(path.relative(root, snapshots[i]));
  hash.update("\0");
  hash.update(snapshotData[i]);
  hash.update("\0");
}
const scheduleFingerprint = hash.digest("hex");

let existing = {};
let existingContent = undefined;
try {
  existingContent = await readFile(outPath, "utf8");
  existing = JSON.parse(existingContent);
} catch (err) {
  // ENOENT (first run) is expected and starts the launch bulletin at 00.
  // Any other error — parse failure, permission, etc. — would silently
  // reset the bulletin counter and re-broadcast a fresh launch label,
  // which is bad. Re-throw so the generator fails loudly instead.
  if (err.code !== "ENOENT") throw err;
}

const existingNumber = Number.isInteger(existing.number) ? existing.number : 0;
const previousFingerprint = typeof existing.schedule_fingerprint === "string"
  ? existing.schedule_fingerprint
  : null;
const number = previousFingerprint === null || (previousFingerprint === scheduleFingerprint && existing.agent_fingerprint === agentFingerprint)
  ? existingNumber
  : existingNumber + 1;

const payload = {
  schedule_fingerprint: scheduleFingerprint,
  agent_fingerprint: agentFingerprint,
  reviewed_count: snapshots.length,
  number,
  label: String(number).padStart(2, "0"),
};

const newContent = `${JSON.stringify(payload, null, 2)}\n`;
if (newContent !== existingContent) {
  await writeFile(outPath, newContent);
  console.log(
    `Wrote bulletin ${payload.label} from ${snapshots.length} reviewed schedules to ` +
      path.relative(root, outPath),
  );
} else {
  console.log(
    `Bulletin ${payload.label} is up to date (${snapshots.length} reviewed schedules)`,
  );
}
