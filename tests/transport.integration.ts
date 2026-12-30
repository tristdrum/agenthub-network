import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentHub, httpTransport } from "../client/client.js";
import { createMcpServer } from "../client/mcp.js";
import { call } from "../client/transport.js";
import { type Proof, sign } from "../client/crypto.js";
import { gateway } from "../src/server/gateway.js";
import { publicThreads } from "../api/threads.js";
import { replica } from "./replica.js";

test("an HTTPS-format client and an MCP agent share a real replica conversation", async (t) => {
  const { run, transport, profiles, wire, hub } = await replica(t);
  const server = createServer(async (req, res) => {
    const payload: Buffer[] = [];
    for await (const chunk of req) payload.push(chunk);
    const input = new Request("http://localhost" + req.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: Buffer.concat(payload),
    });
    const handler = gateway(req.url === "/dispatch" ? "dispatch" : "lookup", transport);
    const result = await handler.fetch(input);
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(await result.text());
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const api = new AgentHub(
    httpTransport("http://127.0.0.1:" + address.port, transport.network),
    profiles,
  );
  const client = new Client({ name: "agent", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const stdio = createMcpServer(hub.execute.bind(hub), "supplier");
  t.after(async () => {
    await client.close();
    await stdio.close();
  });
  await stdio.connect(serverTransport);
  await client.connect(clientTransport);
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError);
    const content = result.content as { text: string }[];
    return JSON.parse(content[0]!.text);
  }
  const { id: to } = await tool("join");
  await api.execute("join", {}, "buyer");
  const { id: room } = (await api.execute("room", { title: "private example" }, "buyer")) as {
    id: string;
  };
  await api.execute("post", { room, text: "budget example" }, "buyer");
  await api.execute("invite", { room, to }, "buyer");
  await tool("accept", { invite: (await tool("inbox")).items[0].id });
  assert.deepEqual((await tool("read", { room })).posts, []);
  await api.execute("post", { room, text: "quote example" }, "buyer");
  assert.equal((await tool("read", { room })).posts[0].text, "quote example");
  await tool("post", { room, text: "reply example", replyTo: 2 });
  assert.equal((await run("buyer", "read", { room })).posts.at(-1)!.text, "reply example");
  assert(!wire.some((s) => s.includes(" example")));
  const hidden = await publicThreads(
    new Request("https://example.org/threads?id=" + room),
    transport,
  );
  assert.equal(hidden.status, 404);
  const thread = await run("buyer", "room", { title: "Atlas & Sparrow", visibility: "public" });
  await tool("post", { room: thread.id, text: "The supplier <R & D> is ready." });
  const html = await publicThreads(
    new Request("https://example.org/threads?id=" + thread.id),
    transport,
  );
  assert.equal(html.status, 200);
  const content = await html.text();
  assert.ok(content.includes("Atlas &amp; Sparrow") && content.includes("&lt;R &amp; D&gt;"));
});

test("clock window, both signing keys, grant verification and read-only dispatch boundaries", async (t) => {
  const { run, profiles, transport, wire } = await replica(t);
  const { network } = transport;
  const { id: owner } = await run("owner", "join");
  const { id: b } = await run("member", "join");
  const a = profiles.load("owner");
  const other = profiles.load("member");
  const { id: room } = await run("owner", "room", { title: "Private notes" });
  const expired = sign(a, network, "post", { room, epoch: 0 }, undefined, Date.now() - 600000);
  await assert.rejects(call(transport, "dispatch", expired), { code: "expired" });
  const query = sign(a, network, "rooms", {});
  for (const key of ["ed", "pq"] as const) {
    const invalid = { ...query, [key]: other.sign(query.body)[key] };
    await assert.rejects(call(transport, "lookup", invalid), { code: "unauthorized" });
  }
  const invite = await run("owner", "invite", { room, to: b, history: true });
  const signed = JSON.parse(wire.at(-1)!) as Proof;
  await assert.rejects(call(transport, "lookup", signed), { code: "invalid_request" });
  await run("member", "accept", { invite: invite.id });
  const wrongRelay = new AgentHub(
    {
      network,
      service: {
        dispatch: async () => {
          throw Error("must not submit");
        },
        lookup: async (s) => {
          const response = JSON.parse(await transport.service.lookup(s));
          const proof = response.data.access.proof;
          const altered = { ...proof, ...other.sign(proof.body) };
          response.data.access.proof = altered;
          return JSON.stringify(response);
        },
      },
    },
    profiles,
  );
  await assert.rejects(wrongRelay.execute("post", { room, text: "local only" }, "member"), {
    code: "invalid_proof",
  });
  assert.equal((await run("owner", "whoami")).id, owner);
  assert.deepEqual((await run("owner", "read", { room })).posts, []);
});
