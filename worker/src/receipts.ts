// Only the schedule publisher on main may report an update. Bind GitHub's
// short-lived identity to the exact message so it cannot authorize another.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { ownerAddress, FROM, type ReviewEnv } from "./review.ts";

const issuer = "https://token.actions.githubusercontent.com";
const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks"));
const repo = "cbzehner/swimfrancisco";
const ref = "refs/heads/main";
const publishers = ["schedules", "schedules-extract"].map((name) => `${repo}/.github/workflows/${name}.yml@${ref}`);
const endpoint = "https://swimfrancisco.com/api/schedule-receipt";
const headings = {
  live: "Schedule update live",
  attention: "Schedule review needed",
  failed: "Schedule publication unconfirmed",
};

export async function receipt(request: Request, env: ReviewEnv, getKey: JWTVerifyGetKey = keys): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const token = /^Bearer ([\w.-]+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  const reject = () => new Response(null, { status: 403 });
  if (!token || request.url !== endpoint) return reject();
  const size = Number(request.headers.get("Content-Length"));
  if (!size || size > 65536) return new Response(null, { status: 413 });
  const body = await request.text();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  let run;
  try {
    const { payload } = await jwtVerify(token, getKey, {
      issuer, audience: endpoint + "/" + hash, algorithms: ["RS256"], requiredClaims: ["exp", "iat"], maxTokenAge: "5m", clockTolerance: 15,
    });
    if (payload.repository !== repo || payload.repository_id !== "1214793749" || payload.repository_owner_id !== "3886290"
      || payload.ref !== ref || typeof payload.workflow_ref !== "string" || !publishers.includes(payload.workflow_ref)
      || !["schedule", "workflow_dispatch"].includes(String(payload.event_name))
      || typeof payload.run_id !== "string" || !/^\d+$/.test(payload.run_id)) return reject();
    run = payload.run_id;
  } catch {
    return reject();
  }

  const to = ownerAddress(env);
  if (!to || !env.EMAIL) return new Response(null, { status: 503 });
  let message;
  try {
    message = JSON.parse(body);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (message?.stage === "probe") return new Response(null, { status: 204 });
  if (!message || typeof message.stage !== "string" || typeof message.commit !== "string" || !Object.hasOwn(headings, message.stage) || !/^[a-f0-9]{40}$/.test(message.commit)
    || typeof message.text !== "string" || !message.text.trim() || typeof message.title !== "string"
    || !/^[^\r\n]{1,110}$/.test(message.title)) return new Response(null, { status: 400 });
  const stage = message.stage as keyof typeof headings;
  const key = `receipt/${run}/${stage}/${message.commit}`;
  try {
    if (!await env.CONDITIONS.get(key)) {
      await env.EMAIL.send({
        from: FROM, to, subject: `Swim Francisco · ${headings[stage]} · ${message.title}`,
        text: `${message.text}\n\nWorkflow\nhttps://github.com/${repo}/actions/runs/${run}\n`,
      });
      await env.CONDITIONS.put(key, "sent", { expirationTtl: 604800 });
    }
    return new Response(null, { status: 204 });
  } catch {
    // Provider errors can contain the recipient's address.
    return new Response(null, { status: 503 });
  }
}
