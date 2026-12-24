// Turns captured bytes into what the agents read: text for quotes, images for layout.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A printed schedule. Poppler keeps the grid's columns in the text. */
export async function pdfSource({ id, url, bytes, directory }) {
  const file = join(directory, `${id}.pdf`);
  await writeFile(file, bytes);
  const text = async (mode) => (await run("pdftotext", [mode, "-enc", "UTF-8", file, "-"], { maxBuffer: 16 * 1024 * 1024 })).stdout;
  // The layout keeps columns together for reading. The raw order keeps each cell
  // together, so a quote from one cell can be found.
  const [layout, flow] = [await text("-layout"), await text("-raw")];
  await run("pdftoppm", ["-png", "-r", "110", "-l", "4", file, join(directory, id)]);
  const images = (await readdir(directory)).filter((name) => name.startsWith(`${id}-`) && name.endsWith(".png")).sort();
  return { id, url, kind: "pdf", sha256: sha256(bytes), text: layout.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim(), flow, images: images.map((name) => join(directory, name)) };
}

// "9.30am" is the clock reading 9:30, the same as "9:30am", never a 9 and a 30.
const spoken = (text) => text.normalize("NFKC").toLowerCase().replace(/(?<![\d.])(\d{1,2})\.([0-5]\d)(?!\d|\.\d)/g, "$1:$2").replace(/\b([ap])\.\s?m\b\.?/g, "$1m").replace(/(\d)\s*([ap])\.\s?m\b\.?/g, "$1$2m");
const solid = (text) => spoken(text).replace(/[^\p{L}\p{N}:/&]/gu, "");
// A clock reading is one word, so "9" cannot match the front of "9:30" nor "30" its end.
const words = (text) => spoken(text).replace(/(\d)(?:st|nd|rd|th)\b/g, "$1").match(/\d+(?::\d+)*|\p{L}+/gu) ?? [];
// Leaving one of these out of a quote would change what it says.
const LOAD_BEARING = /^(\d+(?::\d+)*|am|pm|noon|midnight|closed?|closure|cancel\w*|lessons?|classes|adaptive|team|rental\w*|except|excluding|no|not|only|until|unless|resumes?|reopens?)$/;

/**
 * Whether a page prints a quote. Spacing, punctuation and ordinals do not count,
 * because PDFs glue words together and store superscripts out of order. Either the
 * quote appears unbroken, or every word appears in order with nothing important left
 * out between them. "…" joins separate passages, and each must be printed.
 */
export function quoted(text, quote) {
  const parts = quote.split(/\s*(?:…|\.{3})\s*/).filter(Boolean);
  if (parts.length > 1) return parts.every((part) => quoted(text, part));
  const wanted = words(quote);
  if (!wanted.length) return false;
  return unbroken(solid(text), solid(quote)) || together(words(text), wanted) || headed(words(text), wanted);
}

// A number must match whole: "1:00am" is not in "11:00am".
function unbroken(page, quote) {
  for (let at = page.indexOf(quote); at >= 0; at = page.indexOf(quote, at + 1)) {
    const cut = (inside, outside) => /[\d:]/.test(inside) && /[\d:]/.test(outside ?? "");
    // "7am-9" leaves out whether the page says 9am or 9pm.
    const halved = /\d$/.test(quote) && /^[ap]m/.test(page.slice(at + quote.length));
    if (!halved && !cut(quote[0], page[at - 1]) && !cut(quote.at(-1), page[at + quote.length])) return true;
  }
  return false;
}

function together(page, wanted) {
  const reach = Math.ceil(wanted.length * 1.5) + 2;
  return page.some((word, start) => {
    if (word !== wanted[0]) return false;
    let matched = 0;
    let index = start;
    for (; index < Math.min(page.length, start + reach) && matched < wanted.length; index += 1) {
      if (page[index] === wanted[matched]) matched += 1;
      else if (LOAD_BEARING.test(page[index])) return false;
    }
    // A quote that stops at a number cannot stop before the page's am, pm or minutes.
    return matched === wanted.length && !(/^\d+(?::\d+)*$/.test(wanted.at(-1)) && /^(am|pm)$/.test(page[index] ?? ""));
  });
}

// A line quoted under its heading, with the lines between them left out. The line
// must start with its weekday, so a bare time cannot match.
function headed(page, wanted) {
  for (let split = 1; split <= Math.min(6, wanted.length - 3) && !/\d/.test(wanted[split - 1]); split += 1) {
    if (/^(mon|tue|wed|thu|fri|sat|sun)/.test(wanted[split]) && together(page, wanted.slice(0, split)) && together(page, wanted.slice(split))) return true;
  }
  return false;
}
