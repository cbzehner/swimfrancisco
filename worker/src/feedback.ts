// Visitor feedback: emails one short message to the site owner. The message is
// not stored or logged. The only possible recipient is REVIEW_TO, and only
// the production host sends.
import { FROM, ownerAddress, pacificDay, type ReviewEnv } from "./review.ts";

export interface FeedbackEnv extends ReviewEnv {
  FEEDBACK_LIMIT: RateLimit;
}

// Each email costs one KV write, and hourly conditions share that quota.
const DAILY_LIMIT = 25;
const MAX_BYTES = 8192;
const MAX_CHARACTERS = 1000;

const reply = (status: number, headers?: HeadersInit) =>
  new Response(null, { status, headers: { "cache-control": "no-store", ...headers } });

function parse(body: string): { message: string; page: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  const { message, page } = (value ?? {}) as Record<string, unknown>;
  if (typeof message !== "string" || !message.trim() || message.length > MAX_CHARACTERS) return null;
  return { message: message.trim(), page: typeof page === "string" && /^\/[A-Za-z0-9/-]{0,100}$/.test(page) ? page : "" };
}

export async function feedback(request: Request, env: FeedbackEnv, now = new Date()): Promise<Response> {
  if (request.method !== "POST") return reply(405, { allow: "POST" });
  // Keeps other sites' pages from posting here. It does not identify a caller.
  if (request.headers.get("origin") !== new URL(request.url).origin) return reply(403);
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return reply(415);
  const size = Number(request.headers.get("content-length"));
  if (!size || size > MAX_BYTES) return reply(413);
  const { success } = await env.FEEDBACK_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
  if (!success) return reply(429);
  const parsed = parse(await request.text());
  if (!parsed) return reply(400);

  // Branch previews can inherit the production secret and storage.
  if (new URL(request.url).hostname !== "swimfrancisco.com") return reply(503);
  const to = ownerAddress(env);
  if (!to || !env.EMAIL) return reply(503);
  const key = `feedback/${pacificDay.format(now)}`;
  try {
    // Approximate: simultaneous messages can read the same count. Count first,
    // so that a storage failure stops email instead of removing the limit.
    const count = Number(await env.CONDITIONS.get(key)) + 1;
    if (count > DAILY_LIMIT) return reply(429);
    await env.CONDITIONS.put(key, String(count), { expirationTtl: 172_800 });
    await env.EMAIL.send({
      from: FROM,
      to,
      subject: "Swim Francisco · Visitor feedback",
      text: [
        parsed.message,
        `Page\n${parsed.page ? `https://swimfrancisco.com${parsed.page}` : "Unknown"}`,
        "Anyone can use this form, so be careful with links.",
        ...(count === DAILY_LIMIT ? ["This is the last message today. The form is off until tomorrow."] : []),
      ].join("\n\n") + "\n",
    });
    return reply(204);
  } catch {
    // Provider errors can contain the recipient's address.
    console.error("feedback email failed");
    return reply(503);
  }
}
