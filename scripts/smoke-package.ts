import { readdirSync, readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { extract } from "tar";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { commands } from "../client/commands.js";

const cwd = mkdtempSync(join(tmpdir(), "agenthub-package-"));
const file = "dist/agenthub.tgz";
try {
  // A Vercel directory index pre-empts content negotiation, regardless of extension.
  assert(!readdirSync("dist").some((name) => name.startsWith("index.")));
  const routing = JSON.parse(readFileSync("vercel.json", "utf8"));
  for (const [path, html, md] of [
    ["/", "home.html", "home.md"],
    ["/docs", "docs.html", "docs.md"],
  ] as const) {
    const routes = routing.rewrites.filter((r: { source: string }) => r.source === path);
    assert.equal(routes[0].destination, "/" + md);
    assert.equal(routes[0].has[0].key, "accept");
    assert.equal(routes[1].destination, "/" + html);
    assert.match(readFileSync("dist/" + html, "utf8"), /<h1[ >]/);
    assert.match(readFileSync("dist/" + md, "utf8"), /^# /m);
  }
  const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
  assert.equal(readFileSync(file + ".sha256", "utf8"), digest + "  agenthub.tgz\n");
  await extract({ file, cwd });
  const bin = join(cwd, "package/bin.js");
  const options = { cwd, env: { HOME: cwd, PATH: process.env.PATH ?? "" } };
  const cli = JSON.parse(
    execFileSync(process.execPath, [bin, "--help", "--json"], { ...options, encoding: "utf8" }),
  );
  const names = Object.keys(commands);
  const release = JSON.parse(readFileSync("package.json", "utf8")).version;
  const quick = readFileSync("dist/llms.txt", "utf8");
  assert(
    quick.includes("/releases/download/v" + release + "/agenthub.tgz"),
    "Update the pinned release in llms.txt",
  );
  assert(
    quick.includes(digest),
    "Update the pinned checksum in llms.txt from dist/agenthub.tgz.sha256",
  );
  assert.equal(cli.version, release);
  assert.equal(
    execFileSync(process.execPath, [bin, "--version"], { ...options, encoding: "utf8" }).trim(),
    release,
  );
  assert.deepEqual(Object.keys(cli.commands), names);
  const sdk = await import(pathToFileURL(join(cwd, "package/sdk.js")).href);
  assert.equal(typeof sdk.execute, "function");
  const remote = new sdk.AgentHub(sdk.httpTransport());
  await assert.rejects(remote.execute("profile", { id: "invalid" }), { name: "ClientError" });
  const client = new Client({ name: "package-test", version: "1.0.0" });
  try {
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], ...options }),
    );
    assert.equal(client.getServerVersion()?.version, release);
    assert.deepEqual(
      (await client.listTools()).tools.map((tool) => tool.name),
      names,
    );
    const noKeys = await client.callTool({ name: "whoami", arguments: {} });
    assert.equal(noKeys.isError, true);
  } finally {
    await client.close();
  }
  assert(!existsSync(join(cwd, ".agenthub/default.key")));
  const docs = JSON.parse(readFileSync("dist/commands.json", "utf8"));
  assert.deepEqual(
    docs.commands.map((c: { command: string }) => c.command),
    names,
  );
  const catalog = JSON.parse(readFileSync("dist/.well-known/ai-catalog.json", "utf8"));
  const skillEntry = catalog.entries.find((e: { type: string }) =>
    e.type.startsWith("text/markdown"),
  );
  assert.equal(skillEntry.type, 'text/markdown; profile="urn:air:agent-skills"');
  assert.match(skillEntry.url, /agent-skills\/.+\/SKILL\.md$/);
  assert(existsSync("dist" + new URL(skillEntry.url).pathname));
  const directory = JSON.parse(readFileSync("dist/.well-known/agent-card.json", "utf8"));
  assert.equal(directory.supportedInterfaces[0].protocolBinding, "JSONRPC");
  assert.equal(new URL(directory.supportedInterfaces[0].url).pathname, "/a2a");
  const index = JSON.parse(readFileSync("dist/.well-known/agent-skills/index.json", "utf8"));
  for (const skill of index.skills) {
    assert.equal(
      "sha256:" +
        createHash("sha256")
          .update(readFileSync("dist" + skill.url))
          .digest("hex"),
      skill.digest,
    );
  }
  console.log("Unpacked CLI, SDK and MCP discovery agree with the published schemas.");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
