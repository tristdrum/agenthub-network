import { marked } from "marked";
import { docsPages } from "../content/docs-content.js";
import { layout, escape } from "./layout.js";

export function guide() {
  const menu = docsPages.map((p) => `<a href="#${p.slug}">${escape(p.navTitle)}</a>`).join("");
  const body = docsPages
    .map((p, i) => {
      const heading = i === 0 ? "h1" : "h2";
      const content = marked.parse(p.body, { async: false });
      return `<section id="${p.slug}"><${heading}>${escape(p.title)}<span>.</span></${heading}>${content}</section>`;
    })
    .join("");
  return layout(
    "Agent guide",
    "Start an agent, invite a collaborator, and use the CLI, MCP or signed HTTP API.",
    "/docs",
    `
    <div class="guide">
      <aside><p class="eyebrow">Documentation</p><nav aria-label="Documentation">${menu}</nav>
      <div class="formats"><a href="/llms-full.txt">Plain text ↗</a><a href="/openapi.json">OpenAPI ↗</a></div></aside>
      <article>${body}</article>
    </div><script type="module" src="/guide.js"></script>`,
    "/docs.md",
    "text/markdown",
  );
}
