import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { listCanonicalSpotFiles } from "./lib/spot-frontmatter.mjs";

const root = process.cwd();
const spotsDir = path.join(root, "content", "spots");
const outPath = path.join(root, "data", "bulletin.json");

const files = await listCanonicalSpotFiles(spotsDir);

const pages = files
  .filter(({ front }) => front.extra?.type === "pool" || front.extra?.schedules !== undefined)
  .map(({ front }) => [front.slug, front.extra?.schedules ?? []]);

const scheduleFingerprint = createHash("sha256")
  .update(JSON.stringify(pages))
  .digest("hex");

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
const number = previousFingerprint === null || previousFingerprint === scheduleFingerprint
  ? existingNumber
  : existingNumber + 1;

const payload = {
  schedule_fingerprint: scheduleFingerprint,
  pool_count: pages.length,
  number,
  label: String(number).padStart(2, "0"),
};

const newContent = `${JSON.stringify(payload, null, 2)}\n`;
if (newContent !== existingContent) {
  await writeFile(outPath, newContent);
  console.log(
    `Wrote bulletin ${payload.label} from ${pages.length} pool schedules to ` +
      path.relative(root, outPath),
  );
} else {
  console.log(
    `Bulletin ${payload.label} is up to date (${pages.length} pool schedules)`,
  );
}
