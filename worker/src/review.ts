// Schedule-question digest: emails the site owner short questions about Rec &
// Park pool schedules, ready to forward to the city. Only canonical pool names,
// validated dates and numeric document ids from the record reach the message.

export interface ReviewEnv {
  CONDITIONS: KVNamespace;
  REVIEW_TO?: string;
  EMAIL?: SendEmail;
}

const KEY = "review";
export const FROM = "schedules@review.swimfrancisco.com";
const DOCUMENT_URL = "https://recpark.sf.gov/DocumentCenter/View/";
const FALLBACK_URL = "https://recpark.sf.gov/482/Swimming-Pools";
// Unexpired ids are never evicted; a full ledger holds back new questions.
const MAX_IDS = 500;
const STALE_DAYS = 14;

// The rec-park pools in schedules/publishers.toml.
const POOLS = new Map([
  ["balboa-pool", "Balboa Pool"],
  ["coffman-pool", "Coffman Pool"],
  ["garfield-pool", "Garfield Pool"],
  ["hamilton-pool", "Hamilton Pool"],
  ["martin-luther-king-jr-pool", "Martin Luther King Jr. Pool"],
  ["mission-community-pool", "Mission Community Pool"],
  ["north-beach-pool", "North Beach Pool"],
  ["rossi-pool", "Rossi Pool"],
  ["sava-pool", "Sava Pool"],
]);

type Kind = "hours" | "program" | "access" | "next";

// How many days ahead each kind is worth asking about, inclusive.
const HORIZON: Record<Kind, number> = {
  hours: 14,
  program: Infinity,
  access: Infinity,
  next: 7,
};

interface Question {
  id: string;
  pool: string;
  kind: Kind;
  date: string;
  url: string;
}

interface Ledger {
  day: string;
  ids: string[];
}

export const pacificDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Calendar dates are formatted in UTC so they never shift.
const friendlyDay = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", dateStyle: "long" });

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000;
}

function friendly(date: string): string {
  return friendlyDay.format(new Date(`${date}T00:00:00Z`));
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function currentQuestions(record: unknown, today: string): Question[] {
  const root = asObject(record);
  if (!root || !isDate(root.read_on) || !Array.isArray(root.review)) return [];
  const age = daysBetween(root.read_on, today);
  if (age < 0 || age >= STALE_DAYS) return [];

  const questions = new Map<string, Question>();
  for (const entry of root.review) {
    const item = asObject(entry);
    if (!item) continue;
    const { pool, kind, date, document } = item;
    if (typeof pool !== "string" || !POOLS.has(pool)) continue;
    if (kind !== "hours" && kind !== "program" && kind !== "access" && kind !== "next") continue;
    if (!isDate(date)) continue;
    const ahead = daysBetween(today, date);
    if (ahead < 0 || ahead > HORIZON[kind]) continue;

    const doc = typeof document === "string" && /^\d{1,10}$/.test(document) ? document : null;
    const perDocument = doc && (kind === "program" || kind === "access");
    const id = `${kind}/${pool}/${date}${perDocument ? `/${doc}` : ""}`;
    questions.set(id, { id, pool, kind, date, url: doc ? DOCUMENT_URL + doc : FALLBACK_URL });
  }
  return [...questions.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

// A missing ledger is empty. An unreadable one throws, so nothing is sent.
async function readLedger(kv: KVNamespace): Promise<Ledger> {
  const raw = await kv.get(KEY);
  if (raw === null) return { day: "", ids: [] };
  const value = asObject(JSON.parse(raw));
  if (!value || !isDate(value.day) || !Array.isArray(value.ids) || !value.ids.every((id) => typeof id === "string")) {
    throw new Error("review ledger is malformed");
  }
  return { day: value.day, ids: value.ids as string[] };
}

function ask(kind: Kind, name: string, dates: string): string {
  switch (kind) {
    case "access":
      return `Who may join Senior, Therapy, or Access Swim at ${name}? (Schedule ending ${dates})`;
    case "program":
      return `Who is eligible for the public swim activities at ${name}? (Schedule ending ${dates})`;
    case "hours":
      return `Could you confirm the drop-in swim times and any closures at ${name} on ${dates}?`;
    case "next":
      return `When can we expect the next ${name} schedule after ${dates}?`;
  }
}

// One entry per pool, question type and linked page.
function body(questions: Question[]): string {
  const groups = new Map<string, Question[]>();
  for (const question of questions) {
    const key = `${question.pool} ${question.kind} ${question.url}`;
    const group = groups.get(key);
    if (group) group.push(question);
    else groups.set(key, [question]);
  }
  if (questions.every(({ kind }) => kind === "next")) {
    const deadlines = new Set(questions.map(({ date }) => date));
    const sections = [...deadlines].sort().map((date) => {
      const sheets = questions.filter((q) => q.date === date).map(({ pool, url }) => `- ${POOLS.get(pool)}  ${url}`);
      return `Schedules ending ${friendly(date)}\n${sheets.join("\n")}`;
    });
    return `Hello,\n\nWhen will the next swim schedules be available for these pools? If you already have them, could you share the links?\n\n${sections.join("\n\n")}\n\nThank you!\n`;
  }
  const entries = [...groups.values()].map((group, index) => {
    const { pool, kind, url } = group[0];
    const dates = group.map(({ date }) => friendly(date)).join("; ");
    return `${index + 1}. ${ask(kind, POOLS.get(pool)!, dates)}\n${url}`;
  });
  return `Hello,\n\nCould you help with these questions about the public pool schedules?\n\n${entries.join("\n\n")}\n\nThank you!\n`;
}

export function ownerAddress(env: ReviewEnv) {
  const to = env.REVIEW_TO?.trim();
  if (!to) return;
  // Exactly one bare address. The value is never logged or put in an error.
  if (!/^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(to)) {
    console.error("review digest skipped: REVIEW_TO is not a single email address");
    return;
  }

  return to;
}

export async function sendReview(env: ReviewEnv, record: unknown, now: Date): Promise<void> {
  const { EMAIL, CONDITIONS } = env;
  const to = ownerAddress(env);
  if (!to || !EMAIL) return;

  const today = pacificDay.format(now);
  const current = currentQuestions(record, today);
  if (current.length === 0) return;

  const ledger = await readLedger(CONDITIONS);
  if (ledger.day >= today) return;

  const sent = ledger.ids.filter((id) => (id.split("/")[2] ?? "") >= today);
  const seen = new Set(sent);
  const fresh = current.filter(({ id }) => !seen.has(id)).slice(0, Math.max(0, MAX_IDS - sent.length));
  if (fresh.length === 0) return;

  try {
    await EMAIL.send({
      from: FROM,
      to,
      subject: `Questions about Rec & Park pool schedules, ${friendly(today)}`,
      text: body(fresh),
    });
  } catch {
    // The provider's error may name the recipient, so it is not passed on.
    throw new Error("review digest send failed");
  }

  const next: Ledger = { day: today, ids: [...sent, ...fresh.map(({ id }) => id)] };
  await CONDITIONS.put(KEY, JSON.stringify(next));
}
