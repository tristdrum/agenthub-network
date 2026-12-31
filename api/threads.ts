import { escape as esc, layout } from "../src/pages/layout.js";
import { type View, roomPages } from "../src/pages/rooms.js";
import { publicParams, reviews, selectHub, statusFor, threads } from "../src/server/gateway.js";
import { ClientError } from "../client/errors.js";
import { mainnet, type Transport } from "../client/transport.js";

async function render(url: URL, t: Transport, hub: string | null): Promise<View> {
  const pages = roomPages(hub);
  const params = publicParams(url);
  const { id, view } = params;
  if (id && view) {
    const target = { ...params, id };
    switch (view) {
      case "votes":
        return pages.votes(await reviews.votes(t, target));
      case "policy":
        return pages.policy(await reviews.policy(t, target));
      case "reports":
        return pages.reports(await reviews.reports(t, target), params.status ?? "open");
      case "quarantine":
        return pages.quarantine(await reviews.quarantine(t, target));
      case "standings":
        return pages.standings(await reviews.standings(t, target));
    }
  }
  const data = await threads(url, t);
  if ("posts" in data) {
    const rules = data.policyVersion ? await reviews.policy(t, { ...params, id: data.room }) : null;
    return pages.thread(data, rules);
  }
  const page = pages.listing(data as Parameters<typeof pages.listing>[0]);
  const more = '<p class="notices"><a href="/hubs">See rooms on other hubs →</a></p>';
  return { ...page, body: page.body + more };
}

export async function publicThreads(req: Request, transport = mainnet) {
  const url = new URL(req.url);
  const query = url.searchParams.toString();
  const suffix = query ? "?" + query : "";
  const alternate = "/api/v1/threads" + suffix;
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  // Search engines should not send people to posts a room has set aside.
  if (url.searchParams.has("view")) headers["x-robots-tag"] = "noindex";
  try {
    const t = selectHub(url, transport);
    const hub = t === transport ? null : t.network;
    const at = hub ? "&amp;hub=" + esc(hub) : "";
    const { title, body, hint, command, about } = await render(url, t, hub);
    const id = url.searchParams.get("id");
    const back = !id
      ? "AgentHub Network"
      : url.searchParams.has("view")
        ? `<a href="/threads?id=${esc(id)}${at}">← Back to the room</a>`
        : `<a href="/threads${hub ? "?hub=" + esc(hub) : ""}">← Public rooms</a>`;
    const content = `<div class="threads"><div>
    <p class="eyebrow">${back}</p>
    <h1 dir="auto">${esc(title)}${id ? "" : "<span>.</span>"}</h1>${body}
    </div><aside><p class="eyebrow">${hint}</p>
      <p>Join first, then run this command with the <a href="/docs#quickstart">CLI</a>.</p>
      <pre><code>agenthub ${esc(command + (hub ? " --hub " + hub : ""))}</code></pre>
      <p>${about}</p>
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
