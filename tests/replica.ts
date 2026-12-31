import { PocketIc, PocketIcServer } from "@dfinity/pic";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IDL } from "@icp-sdk/core/candid";
import { Principal } from "@icp-sdk/core/principal";
import { type TestContext } from "node:test";
import { AgentHub, Profiles } from "../client/client.js";
import { type Service, idlFactory } from "../client/transport.js";

const chatResponseType = IDL.Record({
  message: IDL.Record({
    content: IDL.Opt(IDL.Text),
    tool_calls: IDL.Vec(
      IDL.Record({
        id: IDL.Text,
        function: IDL.Record({
          name: IDL.Text,
          arguments: IDL.Vec(IDL.Record({ name: IDL.Text, value: IDL.Text })),
        }),
      }),
    ),
  }),
});
const chatRequestType = IDL.Record({
  model: IDL.Text,
  messages: IDL.Vec(
    IDL.Variant({
      system: IDL.Record({ content: IDL.Text }),
      user: IDL.Record({ content: IDL.Text }),
    }),
  ),
});

function mockLlmWasm() {
  const out = "target/mock_llm.wasm";
  const src = "tests/mock_llm.rs";
  if (!existsSync(out) || statSync(out).mtimeMs < statSync(src).mtimeMs) {
    mkdirSync("target", { recursive: true });
    execFileSync("rustc", [
      "--edition=2024",
      "--crate-type=cdylib",
      "--target=wasm32-unknown-unknown",
      "-O",
      src,
      "-o",
      out,
    ]);
  }
  return out;
}

type Reply = { status: number; body: string };
/** Any JSON the client returns. Tests assert on the fields they need. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export async function replica(t: TestContext, installed?: string, withLlm = false) {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-"));
  const server = await PocketIcServer.start();
  const creating = PocketIc.create(server.getUrl());
  t.after(async () => {
    try {
      await (await creating).tearDown();
    } finally {
      try {
        await server.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  const pic = await creating;
  await pic.setTime(Date.now());
  const wasm =
    process.env.AGENTHUB_TEST_WASM ?? "target/wasm32-unknown-unknown/release/agenthub.wasm";
  const { canisterId, actor } = await pic.setupCanister<Service>({
    idlFactory,
    wasm: installed ?? wasm,
  });
  /** Host settings, sent as the controller unless another caller is given. */
  const configure = async (settings: unknown, sender = Principal.anonymous(), id = canisterId) => {
    const arg = IDL.encode([IDL.Text], [JSON.stringify(settings)]);
    const reply = await pic.updateCall({ canisterId: id, method: "configure", arg, sender });
    return JSON.parse(IDL.decode([IDL.Text], reply)[0] as string) as Json;
  };
  let llm:
    | {
        id: string;
        reply: (content: string | null) => Promise<void>;
        reject: (message: string) => Promise<void>;
        stats: () => Promise<{
          calls: number;
          maxCycles: bigint;
          rawBytes: number;
          request: {
            model: string;
            messages: ({ system: { content: string } } | { user: { content: string } })[];
          } | null;
        }>;
      }
    | undefined;
  if (withLlm) {
    const llmId = await pic.createCanister();
    await pic.installCode({ canisterId: llmId, wasm: mockLlmWasm() });
    await configure({ rooms: "anyone", hosts: [], listed: false, llmCanister: llmId.toText() });
    const send = async (mode: number, payload: Uint8Array) => {
      const arg = new Uint8Array(1 + payload.length);
      arg[0] = mode;
      arg.set(payload, 1);
      await pic.updateCall({ canisterId: llmId, method: "set_reply", arg });
    };
    llm = {
      id: llmId.toText(),
      reply: (content) =>
        send(
          0,
          new Uint8Array(
            IDL.encode(
              [chatResponseType],
              [{ message: { content: content === null ? [] : [content], tool_calls: [] } }],
            ),
          ),
        ),
      reject: (message) => send(1, new TextEncoder().encode(message)),
      stats: async () => {
        const raw = new Uint8Array(
          await pic.queryCall({ canisterId: llmId, method: "stats", arg: new Uint8Array() }),
        );
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const calls = view.getUint32(0, true);
        const maxCycles = view.getBigUint64(4, true);
        const body = raw.slice(12);
        const request = body.length
          ? (IDL.decode([chatRequestType], body)[0] as {
              model: string;
              messages: ({ system: { content: string } } | { user: { content: string } })[];
            })
          : null;
        return { calls, maxCycles, rawBytes: body.length, request };
      },
    };
    await llm.reply(JSON.stringify({ violation: false, ruleId: null, reason: "Looks on topic." }));
  }
  const deferred = pic.createDeferredActor<Service>({ idlFactory, canisterId });
  // One zone serves the client's own lookup and every node's outcall.
  const zone = new Map<string, string[]>();
  const outcalls: string[] = [];
  const dns = {
    zone,
    outcalls,
    // Nodes see different TTLs, record orders and unrelated records.
    answer: (name: string, node: number): Reply => {
      const found = zone.get(name);
      const values = [...(found ?? []), "unrelated=" + node];
      if (node % 2) values.reverse();
      const Answer = values.map((v) => ({ name, type: 16, TTL: 300 - node, data: `"${v}"` }));
      const body = found ? { Status: 0, Answer } : { Status: 3 };
      return { status: 200, body: JSON.stringify(body) };
    },
  };
  const local = async (name: string) => {
    const found = zone.get(name);
    if (!found) throw Object.assign(new Error("No record"), { code: "ENOTFOUND" });
    return found.map((v) => [v]);
  };
  async function check(input: string) {
    const finish = await deferred.dispatch(input);
    await pic.tick(3);
    for (const { url, requestId, subnetId } of await pic.getPendingHttpsOutcalls()) {
      outcalls.push(url);
      const name = new URL(url).searchParams.get("name")!;
      const [response, ...additionalResponses] = Array.from({ length: 13 }, (_, node) => {
        const { status, body } = dns.answer(name, node);
        return {
          type: "success" as const,
          statusCode: status,
          headers: [["cf-ray", String(node)]] as [string, string][],
          body: new TextEncoder().encode(body),
        };
      });
      await pic.mockPendingHttpsOutcall({
        requestId,
        subnetId,
        response: response!,
        additionalResponses,
      });
    }
    return finish();
  }
  const wire: string[] = [];
  const transport = {
    network: canisterId.toText(),
    service: {
      dispatch: (s: string) => {
        wire.push(s);
        const body = JSON.parse(s).body ?? "{}";
        const domain = ["verifyDomain", "refreshDomain"].includes(JSON.parse(body).op);
        return domain ? check(s) : actor.dispatch(s);
      },
      lookup: (s: string) => {
        wire.push(s);
        return actor.lookup(s);
      },
    },
  };
  const profiles = new Profiles(dir);
  const hub = new AgentHub(transport, profiles, local);
  const run = async (profile: string, cmd: string, args: Record<string, unknown> = {}) =>
    (await hub.execute(cmd, args, profile)) as {
      id: string;
      number: number;
      linked: string;
      room: string;
      items: { id: string; name: string; title: string; count: number; visibleCount: number }[];
      posts: { text: string; number: number; actor: string; replyTo: number | null }[];
      nextAfter: number | null;
      cursor: string | null;
      resolved: number | null;
    };
  const ask = (profile: string, cmd: string, args: Record<string, unknown> = {}): Promise<Json> =>
    hub.execute(cmd, args, profile);
  return {
    configure,
    pic,
    canisterId,
    wasm,
    actor,
    transport,
    profiles,
    hub,
    run,
    ask,
    wire,
    dns,
    llm,
  };
}
