import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INPUT_PATHS = [
  "config.toml",
  "content",
  "i18n",
  "scripts/generate-i18n.mjs",
  "scripts/lib/spot-frontmatter.mjs",
  "static/js",
  "templates",
];

let templateDir;

before(() => {
  templateDir = mkdtempSync(path.join(tmpdir(), "swimfrancisco-i18n-template-"));
  for (const rel of INPUT_PATHS) {
    const src = path.join(ROOT, rel);
    if (!existsSync(src)) continue;
    const dst = path.join(templateDir, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true, dereference: true });
  }
  const nodeModules = path.join(ROOT, "node_modules");
  if (existsSync(nodeModules)) {
    symlinkSync(nodeModules, path.join(templateDir, "node_modules"), "dir");
  }
  const init = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "generate"], {
    cwd: templateDir,
    encoding: "utf8",
  });
  assert.equal(init.status, 0, init.stderr || "initial generate-i18n failed");
  rmSync(path.join(templateDir, "node_modules"), { force: true });
});

after(() => {
  if (templateDir) rmSync(templateDir, { recursive: true, force: true });
});

function stageFixture(target) {
  cpSync(templateDir, target, { recursive: true, dereference: true });
  const nodeModules = path.join(ROOT, "node_modules");
  if (existsSync(nodeModules)) {
    symlinkSync(nodeModules, path.join(target, "node_modules"), "dir");
  }
}

test("generate-i18n removes stale localized spot pages", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "swimfrancisco-i18n-stale-"));
  try {
    stageFixture(worktree);
    const stalePath = path.join(worktree, "content", "spots", "not-a-spot.es.md");
    writeFileSync(stalePath, "+++\ntitle = \"Gone\"\nslug = \"not-a-spot\"\n[extra]\nlocalized_from = \"hamilton-pool\"\n+++\n");

    const check = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "check"], {
      cwd: worktree,
      encoding: "utf8",
    });
    assert.notEqual(check.status, 0);
    assert.match(`${check.stdout}\n${check.stderr}`, /not-a-spot\.es\.md/);

    const generate = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "generate"], {
      cwd: worktree,
      encoding: "utf8",
    });
    assert.equal(generate.status, 0, generate.stderr);
    assert.equal(existsSync(stalePath), false);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("generate-i18n removes stale locale spot files even without localized_from", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "swimfrancisco-i18n-stale-filename-"));
  try {
    stageFixture(worktree);
    const stalePath = path.join(worktree, "content", "spots", "not-a-spot.es.md");
    writeFileSync(stalePath, "+++\ntitle = \"Gone\"\nslug = \"not-a-spot\"\n+++\n");

    const check = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "check"], {
      cwd: worktree,
      encoding: "utf8",
    });
    assert.notEqual(check.status, 0);
    assert.match(`${check.stdout}\n${check.stderr}`, /not-a-spot\.es\.md/);

    const generate = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "generate"], {
      cwd: worktree,
      encoding: "utf8",
    });
    assert.equal(generate.status, 0, generate.stderr);
    assert.equal(existsSync(stalePath), false);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("generate-i18n strips localized_from from English spot pages without deleting them", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "swimfrancisco-i18n-canonical-localized-from-"));
  try {
    stageFixture(worktree);
    const englishPath = path.join(worktree, "content", "spots", "hamilton-pool.md");
    const original = readFileSync(englishPath, "utf8");
    writeFileSync(englishPath, original.replace("[extra]\n", "[extra]\nlocalized_from = \"hamilton-pool\"\n"));

    const generate = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "generate"], {
      cwd: worktree,
      encoding: "utf8",
    });
    assert.equal(generate.status, 0, generate.stderr);
    assert.equal(existsSync(englishPath), true);
    const next = readFileSync(englishPath, "utf8");
    assert.doesNotMatch(next, /localized_from/);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("check-i18n fails when a locale UI catalog loses a key", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "swimfrancisco-i18n-"));
  try {
    stageFixture(worktree);
    const catalogPath = path.join(worktree, "i18n", "ui", "es.toml");
    const original = readFileSync(catalogPath, "utf8");
    const corrupted = original.replace(/^access = .+\n/m, "");
    assert.notEqual(corrupted, original);
    writeFileSync(catalogPath, corrupted);

    const result = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "check"], {
      cwd: worktree,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /i18n\/ui\/es\.toml key mismatch/);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});

for (const [table, field] of [["closures", "reason"], ["access_exceptions", "label"], ["access_hours", "label"]]) {
  test(`check-i18n rejects unmapped nested schedule ${table}`, () => {
    const worktree = mkdtempSync(path.join(tmpdir(), "swimfrancisco-i18n-window-"));
    try {
      stageFixture(worktree);
      const spotPath = path.join(worktree, "content/spots/hamilton-pool.md");
      const original = readFileSync(spotPath, "utf8");
      const closing = original.indexOf("\n+++", 4);
      const window = `\n[[extra.schedules.${table}]]\n${field} = "Unmapped schedule label"\n`;
      writeFileSync(spotPath, original.slice(0, closing) + window + original.slice(closing));

      const result = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "check"], {
        cwd: worktree,
        encoding: "utf8",
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /missing canonical display label.*Unmapped schedule label/);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });
}

test("access exceptions accept a known reason code with unmapped prose, but still validate uncoded prose", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "swimfrancisco-access-exception-code-"));
  try {
    stageFixture(worktree);
    const spot = path.join(worktree, "content/spots/hamilton-pool.md");
    const original = readFileSync(spot, "utf8");
    const closing = original.indexOf("\n+++", 4);
    const window = '\n[[extra.schedules.access_exceptions]]\ndate = "2026-11-26"\nstart = "08:00"\nend = "13:30"\nlabel = "Holiday pool hours"\nreason = "Thanksgiving Thursday: pool doors close at half past one."\n';
    const generate = (code) => {
      writeFileSync(spot, original.slice(0, closing) + window
        + (code ? `reason_code = "${code}"\n` : "") + original.slice(closing));
      return spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "generate"], { cwd: worktree, encoding: "utf8" });
    };
    const coded = generate("holiday_hours");
    assert.equal(coded.status, 0, coded.stderr);
    const canonical = readFileSync(spot, "utf8");
    assert.match(canonical, /reason_code = "holiday_hours"/);
    assert.match(canonical, /Thanksgiving Thursday: pool doors close at half past one\./);
    const unknown = generate("constructor");
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /missing canonical display code/);
    const uncoded = generate();
    assert.notEqual(uncoded.status, 0);
    assert.match(uncoded.stderr, /missing canonical display label.*Thanksgiving Thursday/);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("closure display codes allow raw wording changes and reject unknown codes", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "swimfrancisco-closure-code-"));
  try {
    stageFixture(worktree);
    const spot = path.join(worktree, "content/spots/hamilton-pool.md");
    const original = readFileSync(spot, "utf8");
    const changed = original.replace(/reason = "[^"]+"/, 'reason = "Preserved uncataloged original wording"');
    writeFileSync(spot, changed);
    const generate = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "generate"], { cwd: worktree, encoding: "utf8" });
    assert.equal(generate.status, 0, generate.stderr);
    writeFileSync(spot, changed.replace(/reason_code = "[^"]+"/, 'reason_code = "unknown_code"'));
    const reject = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "generate"], { cwd: worktree, encoding: "utf8" });
    assert.notEqual(reject.status, 0);
    assert.match(reject.stderr, /missing canonical display code/);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("materialize writes only gitignored i18n outputs and check still catches tracked drift", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "swimfrancisco-i18n-materialize-"));
  try {
    stageFixture(worktree);
    rmSync(path.join(worktree, "data", "i18n"), { recursive: true, force: true });
    const englishPath = path.join(worktree, "content", "spots", "hamilton-pool.md");
    const edited = readFileSync(englishPath, "utf8").replace(/^title = .+$/m, 'title = "Local Unsaved Edit"');
    writeFileSync(englishPath, edited);

    const materialize = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "materialize"], { cwd: worktree, encoding: "utf8" });
    assert.equal(materialize.status, 0, materialize.stderr);
    assert.equal(existsSync(path.join(worktree, "data", "i18n", "en.json")), true);
    assert.equal(readFileSync(englishPath, "utf8"), edited, "materialize must not overwrite tracked English pages");

    const check = spawnSync(process.execPath, ["scripts/generate-i18n.mjs", "check"], { cwd: worktree, encoding: "utf8" });
    assert.notEqual(check.status, 0);
    assert.match(`${check.stdout}\n${check.stderr}`, /content\/spots\/hamilton-pool\.md/);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});
