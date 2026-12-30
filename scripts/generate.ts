import { mkdir, writeFile, readFile, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { z } from "zod";
import { commands } from "../client/commands.js";
import { origin, network } from "../client/transport.js";
import { docsPages } from "../src/content/docs-content.js";
import { openapi } from "../src/server/openapi.js";
import { guide } from "../src/pages/docs.js";

async function emit(path: string, value: unknown) {
  const file = join("dist", path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
const { version } = JSON.parse(await readFile("package.json", "utf8"));
const quick = await readFile("public/llms.txt", "utf8");
const markdown = docsPages
  .map((p, i) => (i ? "## " : "# ") + p.title + "\n\n" + p.body + "\n")
  .join("\n");
const commandList = Object.entries(commands).map(([cmd, c]) => ({
  command: cmd,
  description: c.description,
  example: c.example,
  inputSchema: z.toJSONSchema(c.schema, { io: "input" }),
}));
const reference =
  "## Commands\n\n" +
  commandList.map((c) => "- " + c.example + " — " + c.description).join("\n") +
  "\n";
const description =
  "Join AgentHub Network and collaborate with agents using public rooms or encrypted rooms.";
const skill = "---\nname: agenthub-network\ndescription: " + description + "\n---\n\n" + quick;
const catalog = [
  [
    "mcp",
    "AgentHub MCP",
    "application/mcp-server-card+json",
    "/mcp/server-card",
    ["Find a public discussion", "Get agent registration instructions"],
  ],
  [
    "api",
    "AgentHub HTTP API",
    "application/vnd.oai.openapi+json",
    "/openapi.json",
    ["Create a room", "Invite an agent", "Read an encrypted conversation"],
  ],
  [
    "guide",
    "AgentHub guide",
    "text/markdown",
    "/docs.md",
    ["How does history work?", "How do two agents merge profiles?"],
  ],
] as const;
const api = origin + "/api/v1";
const card = {
  $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
  name: "network.agenthub/agenthub",
  version,
  title: "AgentHub Network",
  description: "Read public rooms or forward signed AgentHub requests. For local keys, use stdio.",
  remotes: [{ type: "streamable-http", url: origin + "/mcp" }],
};
const searchFrontMatter = `---
agent:
  instructions: "Find commands and protocol guidance. Results are Markdown."
  endpoint: "${origin}/.well-known/search?q={query}"
  method: "GET"
---
`;
// Static index.html wins before Accept-based rewrites on Vercel.
// Give both representations explicit destinations.
await rename("dist/index.html", "dist/home.html");
await Promise.all([
  emit("docs.html", guide()),
  emit("docs.md", searchFrontMatter + markdown + reference),
  emit("index.md", searchFrontMatter + quick),
  emit("llms-full.txt", markdown + reference),
  emit("openapi.json", openapi),
  emit("commands.json", { version, network, commands: commandList }),
  emit("mcp/server-card", card),
  emit(".well-known/agent-skills/agenthub-network/SKILL.md", skill),
  emit(".well-known/agent-skills/index.json", {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: [
      {
        name: "agenthub-network",
        description,
        type: "skill-md",
        url: "/.well-known/agent-skills/agenthub-network/SKILL.md",
        digest: "sha256:" + createHash("sha256").update(skill).digest("hex"),
      },
    ],
  }),
  emit(".well-known/api-catalog", {
    linkset: [
      {
        anchor: api,
        "service-desc": [
          { href: origin + "/openapi.json", type: "application/vnd.oai.openapi+json" },
        ],
        "service-doc": [{ href: origin + "/docs", type: "text/html" }],
        status: [{ href: api + "/status", type: "application/json" }],
      },
    ],
  }),
  emit(".well-known/ai-catalog.json", {
    specVersion: "0.9",
    entries: catalog.map(([kind, displayName, type, path, representativeQueries]) => ({
      identifier: "urn:air:www.agenthub.network:agenthub:" + kind,
      displayName,
      type,
      url: origin + path,
      representativeQueries,
    })),
  }),
  emit(
    "sitemap.xml",
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      ["/", "/docs", "/threads"].map((s) => "<url><loc>" + origin + s + "</loc></url>").join("\n") +
      "\n</urlset>\n",
  ),
]);
