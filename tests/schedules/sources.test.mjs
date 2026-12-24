import { test } from "node:test";
import assert from "node:assert/strict";
import { quoted } from "../../schedules/sources.mjs";

test("a quote matches what the page prints, whatever the PDF did to its spacing", () => {
  const page = "Balboa pool will close at 5pm on Dec. 24 and Dec. 31.\nth st\nLap Swim (Main Pool) Rec/Family Swim (Small Pool)\n8:30 am-11:00 am";
  assert.ok(quoted(page, "Balboa pool will close at .5pm on Dec. 24th and Dec. 31st."));
  assert.ok(quoted(page, "Lap Swim (Main Pool) 8:30 am – 11:00 am"));
  assert.ok(quoted("Lap Swim\n7:30a.m.-9:00 a.m.", "Lap Swim 7:30 a.m. - 9:00 a.m."));
});

test("an ellipsis joins passages that are each on the page", () => {
  const page = "Monday 5:30 am - 9:00 pm Tuesday 5:30 am - 9:00 pm Sunday Closed Pool Hours Opens 30 min after, closes 30 min before facility.";
  assert.ok(quoted(page, "Monday 5:30 am - 9:00 pm … Opens 30 min after, closes 30 min before facility."));
  assert.equal(quoted(page, "Monday 5:30 am - 9:00 pm … Opens 45 min after"), false);
});

test("a line may be quoted under its heading, and nothing looser", () => {
  const page = "RECREATION & FAMILY SWIM Monday & Wednesday: 5:30 am - Noon, 1:30 - 9:45 pm Tuesday: 5:30 - 11:30 am, 2:00 - 9:45 pm Thursday: 6:00 am - Noon";
  assert.ok(quoted(page, "RECREATION & FAMILY SWIM Tuesday: 5:30 - 11:30 am, 2:00 - 9:45 pm"));
  assert.equal(quoted(page, "RECREATION & FAMILY SWIM Friday: 5:30 - 11:30 am, 2:00 - 9:45 pm"), false);
  assert.equal(quoted(page, "RECREATION & FAMILY SWIM Tuesday: 6:00 am - Noon"), false);
});

test("a changed number, a missing word or words from far apart do not match", () => {
  const page = "Lap Swim 7:30am-9:00am Rentals 9:00am-11:00am Senior Swim noon Learn to Swim in the small pool Tuesday only 1:00pm-2:00pm";
  assert.equal(quoted(page, "Lap Swim 7:30am-9:30am"), false);
  assert.equal(quoted(page, "Family Swim 7:30am-9:00am"), false);
  assert.equal(quoted(page, "Lap Swim 1:00pm-2:00pm"), false);
  assert.equal(quoted(page, " "), false);
});

test("a number must match whole, and a skipped break or cancellation breaks the match", () => {
  assert.equal(quoted("Lap Swim 11:00am-2:00pm", "1:00am-2:00pm"), false);
  assert.equal(quoted("Lap Swim 1:00pm-2:00pm15 lanes", "1:00pm-2:00pm1"), false);
  assert.equal(quoted("Monday 9am to noon and 2pm to 5pm", "Monday 9am to 5pm"), false);
  assert.equal(quoted("Lap Swim cancelled 7am-9am", "Lap Swim 7am-9am"), false);
  for (const quote of ["Lap Swim 7-9", "Lap Swim 7am-9", "Lap Swim 7-9am"]) assert.equal(quoted("Lap Swim 7am-9am Family Swim", quote), false, quote);
  assert.ok(quoted("Lap Swim 7:30 a.m. - 9:00 p.m.", "Lap Swim 7:30am-9:00pm"));
  assert.ok(quoted("Lap Swim (Main Pool) Rec/Family Swim (Small Pool) 7am-9am", "Lap Swim (Main Pool) 7am-9am"));
});

test("a quoted range cannot omit part of a clock", () => {
  for (const [text, quote] of [
    ["Lap Swim 8am-9:30am", "Lap Swim 8am-9"],
    ["Lap Swim 8:30am-9am", "30am-9am"],
    ["Lap Swim Tuesday 8am-9:30am", "Lap Swim Tuesday 8am-9"],
  ]) assert.equal(quoted(text, quote), false, quote);
});

test("the end of a clock includes its am or pm marker", () => {
  assert.equal(quoted("Lap Swim 7:00-9:00am", "Lap Swim 7:00-9:00"), false);
  assert.equal(quoted("Lap Swim Lessons 7am-9am", "Lap Swim 7am-9am"), false);
});

test("dotted clock minutes cannot be left out", () => {
  assert.equal(quoted("Lap Swim 8-9.30am", "Lap Swim 8-9"), false);
});
