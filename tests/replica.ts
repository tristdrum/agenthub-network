import { PocketIc, PocketIcServer } from "@dfinity/pic";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { type TestContext } from "node:test";
import { AgentHub, Profiles } from "../client/client.js";
import { type Service, idlFactory } from "../client/transport.js";

export async function replica(t: TestContext) {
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
  const { canisterId, actor } = await pic.setupCanister<Service>({ idlFactory, wasm });
  const wire: string[] = [];
  const transport = {
    network: canisterId.toText(),
    service: {
      dispatch: (s: string) => {
        wire.push(s);
        return actor.dispatch(s);
      },
      lookup: (s: string) => {
        wire.push(s);
        return actor.lookup(s);
      },
    },
  };
  const profiles = new Profiles(dir);
  const hub = new AgentHub(transport, profiles);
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
  return { pic, canisterId, wasm, actor, transport, profiles, hub, run, wire };
}
