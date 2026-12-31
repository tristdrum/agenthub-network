import { PocketIc, PocketIcServer } from "@dfinity/pic";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { IDL } from "@icp-sdk/core/candid";
import { Principal } from "@icp-sdk/core/principal";
import { type TestContext } from "node:test";
import { AgentHub, Profiles } from "../client/client.js";
import { type Service, idlFactory } from "../client/transport.js";

type Reply = { status: number; body: string };
/** Any JSON the client returns. Tests assert on the fields they need. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export async function replica(t: TestContext, installed?: string) {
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
  /** Host settings, sent as the controller unless another caller is given. */
  const configure = async (settings: unknown, sender = Principal.anonymous(), id = canisterId) => {
    const arg = IDL.encode([IDL.Text], [JSON.stringify(settings)]);
    const reply = await pic.updateCall({ canisterId: id, method: "configure", arg, sender });
    return JSON.parse(IDL.decode([IDL.Text], reply)[0] as string) as Json;
  };
  return { configure, pic, canisterId, wasm, actor, transport, profiles, hub, run, ask, wire, dns };
}
