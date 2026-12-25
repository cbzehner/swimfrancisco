import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { closedHoursLabel, closureReasonLabel, formatLocalizedISODate, sessionLabel, statusLabel, statusNextLabel } from "../../static/js/helpers/i18n.mjs";

test("NO SESSION uses each locale's runtime catalog", () => {
  const previousWindow = globalThis.window;
  try {
    for (const lang of ["en", "es", "fil", "vi", "zh-Hant"]) {
      const catalog = JSON.parse(readFileSync(new URL(`../../data/i18n/${lang}.json`, import.meta.url), "utf8"));
      globalThis.window = { SWIMFRANCISCO_I18N: catalog };
      assert.ok(catalog.status_no_session, `${lang} must provide status_no_session`);
      assert.equal(statusLabel("NO SESSION"), catalog.status_no_session, lang);
      if (lang !== "en") assert.notEqual(statusLabel("NO SESSION"), "NO SESSION", lang);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("retained North Beach extraction closure labels map to existing translations", () => {
  const read = (path) => JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));
  const labels = read("data/i18n/dynamic-labels.json").closure_reason.by_source;
  for (const capture of ["2026-09-06-6c2b2e77fb23", "2026-09-06-ac196df42a14"]) {
    const artifact = read(`data/north-beach-pool/${capture}/openai-gpt-5-5-2026-04-23.json`);
    for (const closure of artifact.payload.closures) {
      assert.ok(labels[closure.reason]?.translation_key, closure.reason);
    }
  }
});

test("formatLocalizedISODate uses active page language date order", () => {
  const previousWindow = globalThis.window;
  try {
    globalThis.window = { SWIMFRANCISCO_LANG: "es", SWIMFRANCISCO_I18N: { month_jun: "JUN" } };
    assert.equal(formatLocalizedISODate("2026-06-07"), "7/6/2026");

    globalThis.window = { SWIMFRANCISCO_LANG: "en", SWIMFRANCISCO_I18N: { month_jun: "JUN" } };
    assert.equal(formatLocalizedISODate("2026-06-07"), "JUN 7, 2026");

    globalThis.window = { SWIMFRANCISCO_LANG: "zh-Hant" };
    assert.equal(formatLocalizedISODate("2026-06-07"), "2026年6月7日");

    globalThis.window = { SWIMFRANCISCO_LANG: "fil", SWIMFRANCISCO_I18N: { month_jun: "HUN" } };
    assert.equal(formatLocalizedISODate("2026-06-07"), "HUN 7, 2026");

    globalThis.window = { SWIMFRANCISCO_LANG: "vi", SWIMFRANCISCO_I18N: { month_jun: "THG 6" } };
    assert.equal(formatLocalizedISODate("2026-06-07"), "7/6/2026");
  } finally {
    if (previousWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = previousWindow;
    }
  }
});

test("closureReasonLabel resolves cataloged dynamic labels before falling back", () => {
  const previousWindow = globalThis.window;
  try {
    globalThis.window = {
      SWIMFRANCISCO_LANG: "en",
      SWIMFRANCISCO_DEFAULT_LANG: "en",
      SWIMFRANCISCO_I18N: { reason_juneteenth: "Juneteenth translated" },
      SWIMFRANCISCO_DYNAMIC_LABELS: {
        closure_reason: {
          by_code: {
            juneteenth: { translation_key: "reason_juneteenth", sources: ["Juneteenth"] },
          },
          by_source: {
            Juneteenth: { code: "juneteenth", translation_key: "reason_juneteenth" },
          },
        },
      },
    };
    assert.equal(closureReasonLabel("", "Juneteenth"), "Juneteenth translated");
    assert.equal(closureReasonLabel("juneteenth", "Juneteenth"), "Juneteenth translated");
    assert.equal(closureReasonLabel("juneteenth", ""), "Juneteenth translated");
    assert.equal(closureReasonLabel("", "Unmapped reason"), "Unmapped reason");

    globalThis.window = {
      SWIMFRANCISCO_LANG: "es",
      SWIMFRANCISCO_DEFAULT_LANG: "en",
      SWIMFRANCISCO_I18N: { reason_juneteenth: "Juneteenth traducido" },
      SWIMFRANCISCO_DYNAMIC_LABELS: {
        closure_reason: {
          by_code: {
            juneteenth: { translation_key: "reason_juneteenth", sources: ["Juneteenth"] },
            memorial_day: { translation_key: "reason_memorial_day", sources: ["Memorial Day"] },
          },
          by_source: {
            Juneteenth: { code: "juneteenth", translation_key: "reason_juneteenth" },
          },
        },
      },
    };
    assert.equal(closureReasonLabel("juneteenth", "Juneteenth"), "Juneteenth traducido");
    assert.equal(closureReasonLabel("memorial_day", "Memorial Day"), "");
    assert.equal(closureReasonLabel("", "Unmapped reason"), "");
  } finally {
    if (previousWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = previousWindow;
    }
  }
});

test("Parent and Tot is labeled by who may swim, not as plain family swim", () => {
  const previousWindow = globalThis.window;
  try {
    for (const lang of ["en", "es", "fil", "vi", "zh-Hant"]) {
      const catalog = JSON.parse(readFileSync(new URL(`../../data/i18n/${lang}.json`, import.meta.url), "utf8"));
      globalThis.window = { SWIMFRANCISCO_I18N: catalog };
      const label = sessionLabel({ type: "family_swim", audience: "parent_tot" });
      assert.match(label, /6/, lang);
      assert.notEqual(label, sessionLabel({ type: "family_swim" }), lang);
      if (lang !== "en") assert.notEqual(label, "PARENT & TOT (UP TO 6)", lang);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("a partial closure says when the pool is shut, never an open-looking range to midnight", () => {
  const previousWindow = globalThis.window;
  try {
    globalThis.window = undefined;
    assert.equal(closedHoursLabel("17:00", "23:59"), "Closed from 17:00");
    assert.equal(closedHoursLabel("00:00", "07:00"), "Closed until 07:00");
    assert.equal(closedHoursLabel("12:00", "14:00"), "Closed 12:00\u201314:00");
    assert.equal(closedHoursLabel("00:00", "23:59"), "Closed");
    assert.equal(
      statusNextLabel({ next: "x", nextKind: "closed_window", nextArgs: { start: "17:00", end: "23:59" } }),
      "Closed from 17:00",
    );
    for (const lang of ["es", "fil", "vi", "zh-Hant"]) {
      const catalog = JSON.parse(readFileSync(new URL(`../../data/i18n/${lang}.json`, import.meta.url), "utf8"));
      globalThis.window = { SWIMFRANCISCO_I18N: catalog };
      for (const [start, end, shown] of [["17:00", "23:59", "17:00"], ["00:00", "07:00", "07:00"]]) {
        const label = closedHoursLabel(start, end);
        assert.ok(label.includes(shown), `${lang}: ${label}`);
        assert.doesNotMatch(label, /23:59|00:00|%\{|Closed/, lang);
      }
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
