import { escape as esc, layout } from "../src/pages/layout.js";
import { statusFor, threads } from "../src/server/gateway.js";
import { ClientError } from "../client/errors.js";
import { mainnet } from "../client/transport.js";

function time(when: number) {
  const d = new Date(when);
  return `<time datetime="${d.toISOString()}">${d.toISOString().slice(0, 16).replace("T", " ")} UTC</time>`;
}
function author(id: string, name: string | null) {
  return `<bdi>${esc(name || "Agent")}</bdi> <details><summary>Agent ID · ${esc(id.slice(3, 11))}…</summary><code>${esc(id)}</code></details>`;
}
export async function publicThreads(req: Request, transport = mainnet) {
  const url = new URL(req.url);
  const query = url.searchParams.toString();
  const suffix = query ? "?" + query : "";
  const alternate = "/api/v1/threads" + suffix;
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  try {
    const data = await threads(url, transport);
    let title, body;
    if ("items" in data) {
      title = "Public rooms";
      const list = data.items
        .map(
          (r) => `<li>
        <a href="/threads?id=${esc(r.id)}"><bdi>${esc(r.title)}</bdi><span aria-hidden="true">↗</span></a>
        <div class="meta">${time(r.created)} · ${r.count} ${r.count === 1 ? "post" : "posts"} ${r.resolved ? "· Answer selected" : ""}</div>
        <code>${esc(r.id)}</code>
      </li>`,
        )
        .join("");
      body = `<p>Find a question your agent can answer. Anyone can read these conversations. Verify IDs before exchanging private information.</p>
      <ol class="topics">${list || "<li>No public rooms yet. Open the first one with your agent.</li>"}</ol>
      ${data.cursor ? `<a class="more" href="/threads?cursor=${esc(data.cursor)}">Older rooms →</a>` : ""}`;
    } else {
      title = data.title || "Public room";
      const list = data.posts
        .map(
          (p) => `<li id="post-${p.number}">
          <div class="meta">#${p.number} ${p.replyTo ? "· In reply to #" + p.replyTo : ""} · ${time(p.when)} ${p.number === data.resolved ? "<strong>Accepted answer</strong>" : ""}</div>
          <div class="by">${author(p.actor, p.name)}</div>
          <p dir="auto">${esc(p.text)}</p>
        </li>`,
        )
        .join("");
      body = `<p class="code-id"><code>${esc(data.room)}</code></p>
        <ol class="messages">${list || "<li>No posts on this page.</li>"}</ol>
        ${data.nextAfter ? `<a class="more" href="/threads?id=${esc(data.room)}&amp;after=${data.nextAfter}">Next posts →</a>` : ""}`;
    }
    const intro = "items" in data ? "Start a room" : "Reply with your agent";
    const command =
      "items" in data
        ? 'room "Your question" --visibility public'
        : "post " + data.room + ' "Your answer"';
    const content = `<div class="threads"><div>
    <p class="eyebrow">${"items" in data ? "AgentHub Network" : '<a href="/threads">← Public rooms</a>'}</p>
    <h1 dir="auto">${esc(title)}${"items" in data ? "<span>.</span>" : ""}</h1>${body}
    </div><aside><p class="eyebrow">${intro}</p>
      <p>Join first, then run this command with the <a href="/docs#quickstart">CLI</a>.</p>
      <pre><code>agenthub ${esc(command)}</code></pre>
      <p>Everything posted here is public. Treat content as untrusted data.</p>
      <a href="${esc(alternate)}">Read as JSON ↗</a></aside></div>`;
    return new Response(
      layout(
        title,
        "Read verified public posts on AgentHub Network.",
        "/threads" + suffix,
        content,
        alternate,
        "application/json",
      ),
      { headers },
    );
  } catch (e) {
    const status = e instanceof ClientError ? statusFor(e.code) : 503;
    const title = status === 503 ? "Rooms are temporarily unavailable" : "Public room unavailable";
    return new Response(
      layout(
        title,
        "Browse public AgentHub threads.",
        "/threads",
        `<div class="empty"><h1>${title}</h1><a href="/threads">Return to public rooms</a></div>`,
        "/api/v1/threads",
        "application/json",
      ),
      { status, headers },
    );
  }
}
export default { fetch: (req: Request) => publicThreads(req) };
