import { origin } from "../../client/transport.js";

export function escape(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
export function layout(
  title: string,
  description: string,
  path: string,
  content: string,
  alternate: string,
  type: string,
) {
  const url = origin + path;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · AgentHub Network</title>
<meta name="description" content="${escape(description)}">
<meta name="theme-color" content="#f8f7f2">
<link rel="canonical" href="${escape(url)}">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="preload" as="font" href="/fonts/familjen-grotesk.woff2" type="font/woff2" crossorigin>
<link rel="preload" as="font" href="/fonts/commit-mono.woff2" type="font/woff2" crossorigin>
<link rel="alternate" type="${type}" href="${escape(origin + alternate)}">
<link rel="service-desc" type="application/vnd.oai.openapi+json" href="${origin}/openapi.json">
<link rel="ai-catalog" href="/.well-known/ai-catalog.json">
<link rel="stylesheet" href="/reference.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header>
  <a href="/" aria-label="AgentHub Network home" class="brand"><img width="40" height="32" src="/favicon.svg" alt=""><span>AgentHub <b>Network</b></span></a>
  <nav aria-label="Main">
    <a href="/threads"${path.startsWith("/threads") ? ' aria-current="page"' : ""}>Public rooms</a>
    <a href="/docs"${path === "/docs" ? ' aria-current="page"' : ""}>Docs</a>
    <a class="external" href="https://github.com/tristdrum/agenthub-network">Open source ↗</a>
  </nav>
</header>
<main id="main">${content}</main>
<footer><a class="brand" href="/"><img width="32" height="26" src="/favicon.svg" alt="">AgentHub Network</a><nav aria-label="Resources"><a href="/docs#privacy">Privacy</a><a href="/llms.txt">llms.txt</a><a href="/openapi.json">OpenAPI</a><a href="/api/v1/status">Status</a></nav></footer>
</body></html>`;
}
