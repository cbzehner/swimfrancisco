// Check printed program labels separately from alerts about unfamiliar ones.
export const FLAG = "UNFAMILIAR PUBLIC SWIM";

const TIME = /\b\d{1,2}(:\d{2})?\s*([ap]\.?m\b|noon)|\b\d{1,2}:\d{2}\b|\bnoon\b/i;
const MAPPED = /\b(lap|family|rec|recreation|recreational|parent(?:andtot)?|tots?|senior|therapy)(?=\b|swim)/i;
const NOT_SWIM = /lesson|class|team|club|master|rental|school|party|event|exercise|aqua|aerobic|polo|learn\s*to\s*swim|swim\s*pass|instructor/i;

/** A swim label that is none of the known programs and carries a time, here or on the next line. */
const hasUnfamiliar = ({ text = "", flow = "" }) => !(text + flow).trim() || [text, flow].some((body) => {
  const chunks = body.split(/\s{2,}|\n/).filter(Boolean);
  return chunks.some((chunk, index) => /swim/i.test(chunk) && !/^swim\s*(?:\(.*\))?$/i.test(chunk.trim()) && !MAPPED.test(chunk) && !NOT_SWIM.test(chunk) && (TIME.test(chunk) || TIME.test(chunks[index + 1] ?? "")));
});

// These are the labels we recognize in quotes. A single range can serve multiple
// programs in one cell, but a second range could belong to the other program.
export function namesProgram(quote, program, ranges) {
  const text = quote.normalize("NFKC").toLowerCase()
    .replace(/\bself[- ]guided exercise\b/g, "")
    .replace(/\baquatics center\b/g, "");
  if (NOT_SWIM.test(text) || /adaptive|camp\b|special needs/.test(text)) return false;
  const labels = new Set();
  const rest = text.replace(/\bparents?\s*(?:and|&|\/|-|\+)?\s*tots?\b(?:\s+family)?/g, () => {
    labels.add("parent_tot");
    return " ";
  }).replace(/\b(?:senior|therapy)\b(?:\s*(?:\/|-|and|&)?\s*(?:therapy\s+)?lap\b)?/g, () => {
    labels.add("senior");
    return " ";
  });
  if (/\blap(?:s|swim\w*)?\b/.test(rest)) labels.add("lap");
  if (/\b(?:family|recreation(?:al)?|rec)\b/.test(rest)) labels.add("family");
  return labels.has(program) && (labels.size === 1 || ranges === 1);
}

/** Sorted ids of sources with an unfamiliar program, from the scan or either agent's flag. */
export function unfamiliar({ sources, readings }) {
  const ids = new Set(sources.map(({ id }) => id));
  const found = new Set(sources.filter((source) => source.kind === "pdf" && hasUnfamiliar(source)).map(({ id }) => id));
  for (const note of readings.flatMap(({ pools }) => (pools ?? []).flatMap(({ uncertain }) => uncertain ?? []))) {
    if (!note.trim().startsWith(FLAG)) continue;
    const id = /^\s*([a-z0-9-]+):/.exec(note.trim().slice(FLAG.length))?.[1];
    found.add(ids.has(id) ? id : "unspecified");
  }
  return [...found].sort();
}
