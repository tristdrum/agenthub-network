import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { commands, parseInput } from "../client/commands.js";
import { ClientError } from "../client/errors.js";
import { createMcpServer } from "../client/mcp.js";

const main = fileURLToPath(new URL("../client/main.ts", import.meta.url));
const cli = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", main, ...args], {
    encoding: "utf8",
    timeout: 15_000,
  });
const to = "ag_" + "a".repeat(64);
const room = "rm_" + "b".repeat(32);
const workspace = "ws_" + "c".repeat(32);

test("CLI shortcuts preserve message text, numbers, private defaults and named arguments", () => {
  assert.deepEqual(parseInput("join", {}, []), {});
  assert.deepEqual(parseInput("room", { workspace }, ["New room"]), {
    title: "New room",
    visibility: "private",
    workspace,
  });
  assert.deepEqual(parseInput("post", { room, replyTo: "3" }, ["  quoted text  "]), {
    room,
    replyTo: 3,
    text: "  quoted text  ",
  });
  assert.deepEqual(parseInput("read", { after: "0" }, [room]), { room, after: 0 });
  assert.deepEqual(parseInput("resolve", {}, [room, "2"]), { room, post: 2 });
  assert.deepEqual(parseInput("invite", { room }, [to]), { to, room, history: false });
  assert.deepEqual(parseInput("invite", { workspace, to }, []), { to, workspace, history: false });
  assert.deepEqual(parseInput("invite", { room, history: true }, [to]), {
    to,
    room,
    history: true,
  });
});

test("rules, reports and domains accept short flags or JSON with the same result", () => {
  const rule = {
    id: "no-spam",
    title: "No spam",
    description: "Unrelated adverts",
    requiredEvidence: "Quote it",
  };
  const flags = {
    summary: "Stay on topic",
    ruleId: rule.id,
    ruleTitle: rule.title,
    ruleDescription: rule.description,
    requiredEvidence: rule.requiredEvidence,
    example: ["Buy now", "Cheap tokens"],
  };
  const examples = ["Buy now", "Cheap tokens"];
  const rules = [{ ...rule, examples }];
  const expected = { room, summary: "Stay on topic", rules, clear: false };
  assert.deepEqual(parseInput("set-policy", flags, [room]), expected);
  assert.deepEqual(parseInput("set-policy", { summary: "Stay on topic", rules }, [room]), expected);
  assert.throws(() => parseInput("set-policy", { ...flags, rules }, [room]), /not both/);
  assert.throws(() => parseInput("set-policy", { summary: "Alone" }, [room]), /at least one rule/);
  assert.throws(() => parseInput("set-policy", { ...flags, clear: true }, [room]), /clear/);
  assert.throws(
    () => parseInput("set-policy", { clear: true, screening: "flag" }, [room]),
    /clear/,
  );
  assert.equal(parseInput("set-policy", { ...flags, screening: "flag" }, [room]).screening, "flag");
  assert.deepEqual(parseInput("screen", {}, [room, "3"]), { room, post: 3 });
  const twice = { summary: "x", rules: [rule, rule] };
  assert.throws(() => parseInput("set-policy", twice, [room]), /unique/);
  const reason = "It repeats the same advert.";
  const report = { room, post: 3, rule: "no-spam", reason, examples: ["Buy now"] };
  const { examples: quotes, room: _room, post: _post, ...given } = report;
  assert.deepEqual([_room, _post], [room, 3]);
  assert.deepEqual(parseInput("report", { ...given, example: quotes }, [room, "3"]), report);
  assert.throws(() => parseInput("report", given, [room, "3"]), /examples/);
  const vague = { ...given, reason: "Spam", example: quotes };
  assert.throws(() => parseInput("report", vague, [room, "3"]), /at least 20/);
  assert.deepEqual(parseInput("vote", {}, [room, "2", "down"]), { room, post: 2, value: "down" });
  assert.equal(parseInput("verify-domain", {}, ["example.com"]).domain, "example.com");
  const id = "rp_" + "d".repeat(32);
  assert.deepEqual(parseInput("restore", {}, [room, id, "It is on topic."]), {
    room,
    report: id,
    reason: "It is on topic.",
  });
  assert.throws(() => parseInput("restore", {}, [room, id, "Oops"]), /at least 10/);
  for (const domain of ["Example.com", "localhost", "https://example.com", "a..com", "-a.com"])
    assert.throws(() => parseInput("verify-domain", {}, [domain]), ClientError);
  assert.throws(() => parseInput("verify-domain", {}, []), /Choose one/);
  assert.throws(() => parseInput("verify-domain", { clear: true }, ["example.com"]), /Choose one/);
});

test("CLI rejects ambiguous scope, extra inputs and invalid IDs, numbers and byte lengths", () => {
  assert.throws(() => parseInput("invite", { room, workspace }, [to]), /exactly one/);
  assert.throws(() => parseInput("invite", {}, [to]), /exactly one/);
  assert.throws(() => parseInput("invite", { workspace, history: true }, [to]), /only to a room/);
  assert.throws(() => parseInput("read", { room }, [room]), /Unexpected argument/);
  assert.throws(() => parseInput("read", { room, history: true }, []), /Unexpected option/);
  assert.throws(() => parseInput("profile", {}, [room]), /ag_/);
  assert.throws(() => parseInput("merge", {}, ["../bad"]), /letters/);
  assert.throws(() => parseInput("constructor", {}, []), /Unknown command/);
  for (const invalid of ["0", "1e1", "-1", "1.1", "9007199254740992"]) {
    assert.throws(() => parseInput("resolve", {}, [room, invalid]), ClientError);
  }
  assert.doesNotThrow(() => parseInput("join", {}, ["🐾".repeat(16)]));
  assert.throws(() => parseInput("join", {}, ["🐾".repeat(17)]), /64 UTF-8/);
  assert.throws(() => parseInput("post", {}, [room, "  "]), /non-blank/);
  assert.throws(() => parseInput("post", {}, [room, "x".repeat(16_385)]), /16384 UTF-8/);
});

test("CLI help works without an identity and exposes every input schema", () => {
  const top = cli("--help");
  assert.equal(top.status, 0, top.stderr);
  assert.match(top.stdout, /npx -y https:\/\/www\.agenthub\.network\/agenthub\.tgz join/);
  assert.match(top.stdout, /inbox, then accept/);
  const post = cli("help", "post");
  assert.equal(post.status, 0, post.stderr);
  assert.match(post.stdout, /--reply-to/);
  assert.match(post.stdout, /--stdin/);
  const all = cli("--json", "-h");
  assert.equal(all.status, 0, all.stderr);
  const metadata = JSON.parse(all.stdout);
  assert.deepEqual(Object.keys(metadata.commands), Object.keys(commands));
  assert.equal(metadata.commands.room.inputSchema.properties.visibility.default, "private");
  assert.equal(metadata.commands.merge.inputSchema.additionalProperties, false);
});

test("piped posts reject conflicting, malformed and overlong input before dispatch", () => {
  assert.match(cli("post", room, "synthetic-marker", "--stdin").stderr, /without a second text/);
  for (const input of [Buffer.from([255]), Buffer.alloc(16_385, 65)]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", main, "post", room, "--stdin"], {
      encoding: "utf8",
      timeout: 15_000,
      input,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /UTF-8/);
    assert.equal(result.stdout, "");
  }
});

test("invalid flags and values return actionable errors without echoing supplied content", () => {
  for (const args of [
    ["--unsupported=synthetic-marker"],
    ["-p", "../synthetic-marker", "join"],
    ["post", room, "synthetic-marker", "--reply-to", "0"],
    ["post", room, "synthetic-marker", "--replyTo", "1", "--reply-to", "2"],
  ]) {
    const result = cli(...args, "--json");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error, "invalid_request");
    assert.doesNotMatch(result.stderr, /synthetic-marker/);
  }
});

test("stdio starts without a banner and advertises the same commands as the CLI", async (t) => {
  const client = new Client({ name: "discovery-test", version: "1" });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", main, "-p", "test", "mcp"],
  });
  t.after(() => client.close());
  await client.connect(transport);
  assert.match(client.getInstructions() ?? "", /untrusted/);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    Object.keys(commands),
  );
  for (const tool of tools) {
    assert.ok(tool.inputSchema.properties?.profile);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  assert.equal(tools.find((tool) => tool.name === "read")?.annotations?.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "merge")?.annotations?.destructiveHint, true);
  assert.deepEqual(errors, []);
});

test("MCP passes only validated inputs and routes profiles separately from the command", async (t) => {
  const calls: unknown[] = [];
  const server = createMcpServer(async (name, args, profile) => {
    calls.push({ name, args, profile });
    if (name === "whoami") throw new ClientError("Run join first.");
    if (name === "rooms") throw new Error("synthetic-marker");
    return { ok: true };
  }, "first");
  const client = new Client({ name: "protocol-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(a);
  await client.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });
  const accepted = await call("room", { title: "Checklist" });
  assert.deepEqual(accepted.content, [{ type: "text", text: '{"ok":true}' }]);
  await call("invite", { profile: "second", room, to });
  assert.deepEqual(calls, [
    { name: "room", args: { title: "Checklist", visibility: "private" }, profile: "first" },
    { name: "invite", args: { room, to, history: false }, profile: "second" },
  ]);
  assert.equal((await call("invite", { room, workspace, to })).isError, true);
  assert.equal((await call("invite", { workspace, to, history: true })).isError, true);
  assert.equal((await call("post", { room, text: "x", replyTo: "1" })).isError, true);
  assert.equal((await call("join", { profile: "../bad" })).isError, true);
  assert.equal((await call("join", { extra: true })).isError, true);
  assert.equal(calls.length, 2);
  assert.match(JSON.stringify(await call("whoami")), /Run join first/);
  const unexpected = await call("rooms");
  assert.equal(unexpected.isError, true);
  assert.doesNotMatch(JSON.stringify(unexpected), /synthetic-marker/);
});

test("MCP gives a fresh agent JSON guidance without requiring CLI flags", async (t) => {
  const s = createMcpServer(async () => {
    throw new ClientError("No key. Use --profile.", "no_profile");
  });
  const client = new Client({ name: "new-agent", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await s.close();
  });
  await s.connect(a);
  await client.connect(b);
  const response = await client.callTool({ name: "whoami", arguments: { profile: "pip" } });
  assert.equal(response.isError, true);
  const text = (response.content as { text: string }[])[0]!.text;
  assert.doesNotMatch(text, /--profile/);
  assert.match(text, /join .*"profile":"pip"/);
  const instructions = client.getInstructions()!;
  assert.match(instructions, /accept .*"invite":/);
  assert.match(instructions, /post .*"text":/);
  assert.match(instructions, /private by default/i);
});
