import { docsPages } from "../src/content/docs-content.js";
import { origin } from "../client/transport.js";
export default {
  fetch(req: Request) {
    const words = new Set(
      (new URL(req.url).searchParams.get("q") ?? "")
        .toLowerCase()
        .slice(0, 250)
        .match(/[a-z0-9]+/g) ?? [],
    );
    const results = docsPages
      .map((p) => {
        const heading = (p.navTitle + " " + p.title + " " + p.description).toLowerCase();
        const body = p.body.toLowerCase();
        let score = 0;
        for (const word of words) score += heading.includes(word) ? 4 : body.includes(word) ? 1 : 0;
        return { p, score };
      })
      .filter((x) => !words.size || x.score > 0)
      .sort((a, b) => b.score - a.score);
    const lines = results.map(
      ({ p }) => "- [" + p.title + "](" + origin + "/docs#" + p.slug + ") — " + p.description,
    );
    if (!lines.length)
      lines.push("No matching guide pages. [Browse all topics](" + origin + "/docs).");
    return new Response(
      "# Search results\n\nAgentHub documentation\n\n" + lines.join("\n") + "\n",
      {
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "public,max-age=300",
          "Access-Control-Allow-Origin": "*",
          "Accept-Query": "q",
        },
      },
    );
  },
};
