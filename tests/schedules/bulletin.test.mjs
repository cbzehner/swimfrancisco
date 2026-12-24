import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("only published schedules affect the bulletin, including withdrawals", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "bulletin-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const dir of ["data", "content/spots", "schedules/record/pool"]) await mkdir(join(cwd, dir), { recursive: true });
  const write = (file, body) => writeFile(join(cwd, file), body);
  const number = async () => {
    execFileSync(process.execPath, [fileURLToPath(new URL("../../scripts/generate-bulletin.mjs", import.meta.url))], { cwd });
    return JSON.parse(await readFile(join(cwd, "data/bulletin.json"))).number;
  };
  const config = (live) => write("schedules/publishers.toml", `[[publisher]]\nlive = ${live}\npools = [{id="pool"}]\n`);
  await config(false);
  await write("schedules/record/pool/reader.json", "{}");
  const initial = await number();
  await write("schedules/record/pool/reader.json", '{"uncertain":[]}');
  assert.equal(await number(), initial);
  await config(true);
  const page = "content/spots/pool.md";
  await write(page, '+++\n[extra]\nschedules = [{effective_end="2027-01-01"}]\n+++\n');
  const live = await number();
  await write(page, "+++\n[extra]\nschedules = []\n+++\n");
  assert.equal(await number(), live + 1);
});
