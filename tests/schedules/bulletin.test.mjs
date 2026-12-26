import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("only published pool schedules affect the bulletin, including withdrawals", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "bulletin-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const dir of ["data/pool/2026-05-01-a", "content/spots", "schedules/record/pool"]) {
    await mkdir(join(cwd, dir), { recursive: true });
  }
  const write = (file, body) => writeFile(join(cwd, file), body);
  const run = async () => {
    execFileSync(process.execPath, [fileURLToPath(new URL("../../scripts/generate-bulletin.mjs", import.meta.url))], { cwd });
    return JSON.parse(await readFile(join(cwd, "data/bulletin.json"), "utf8"));
  };

  const page = "content/spots/pool.md";
  await write(page, '+++\nslug = "pool"\n[extra]\ntype = "pool"\nschedules = [{effective_end="2027-01-01"}]\n+++\n');
  await write("content/spots/pool.es.md", '+++\nslug = "pool"\n[extra]\ntype = "pool"\nschedules = [{effective_end="2099-01-01"}]\n+++\n');
  await write("schedules/record/pool/reader.json", "{}");
  await write("data/pool/2026-05-01-a/reviewed.json", '{"v":1}\n');

  const initial = await run();
  assert.equal(initial.number, 0);
  assert.equal(initial.pool_count, 1);

  // Evidence refreshes and localized copies do not bump the bulletin.
  await write("schedules/record/pool/reader.json", '{"uncertain":[]}');
  await write("data/pool/2026-05-01-a/reviewed.json", '{"v":2}\n');
  await write("content/spots/pool.es.md", '+++\nslug = "pool"\n[extra]\ntype = "pool"\nschedules = []\n+++\n');
  assert.equal((await run()).number, 0);

  // A published schedule change bumps the bulletin once and stays idempotent.
  await write(page, '+++\nslug = "pool"\n[extra]\ntype = "pool"\nschedules = [{effective_end="2027-02-01"}]\n+++\n');
  assert.equal((await run()).number, 1);
  assert.equal((await run()).number, 1);

  // Withdrawing a pool's schedule bumps the bulletin too.
  await write(page, '+++\nslug = "pool"\n[extra]\ntype = "pool"\nschedules = []\n+++\n');
  assert.equal((await run()).number, 2);
});
