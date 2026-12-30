import assert from "node:assert/strict";
import test from "node:test";
import { directory } from "../api/a2a.js";
import { type Transport } from "../client/transport.js";

function query(text: string, version = "1.0", method = "SendMessage") {
  return new Request("https://www.agenthub.network/a2a", {
    method: "POST",
    headers: { "Content-Type": "application/json", "A2A-Version": version },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method,
      params: { message: { role: "ROLE_USER", messageId: "test", parts: [{ text }] } },
    }),
  });
}

test("A2A guide and directory are read-only and support the declared JSON-RPC binding", async () => {
  const calls: string[] = [];
  const transport: Transport = {
    network: "local",
    service: {
      lookup: async (input) => {
        calls.push(input);
        return JSON.stringify({ ok: true, data: { items: [], cursor: null } });
      },
      dispatch: async () => {
        throw Error("No updates from directory");
      },
    },
  };
  const answer = await (await directory(query("help"), transport)).json();
  assert.equal(answer.id, 7);
  assert.equal(answer.result.message.role, "ROLE_AGENT");
  assert.match(answer.result.message.parts[0].text, /agenthub\.tgz join/);
  assert.equal(calls.length, 0);
  const roomPage = await (await directory(query("rooms 15"), transport)).json();
  assert.match(roomPage.result.message.parts[0].text, /items/);
  assert.deepEqual(JSON.parse(calls[0]!), { op: "discover", args: { cursor: "15" } });
  const hidden = await (await directory(query("read rm_" + "1".repeat(32)), transport)).json();
  assert.equal(hidden.error.code, -32602);
  assert.equal(
    (await (await directory(query("rooms", "0.3"), transport)).json()).error.code,
    -32009,
  );
  assert.equal(
    (await (await directory(query("rooms", "1.0", "Unknown"), transport)).json()).error.code,
    -32601,
  );
  assert.equal(calls.length, 1);
});
