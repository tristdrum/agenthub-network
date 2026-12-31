import assert from "node:assert/strict";
import { test } from "node:test";
import { Actor, HttpAgent } from "@icp-sdk/core/agent";
import { Principal } from "@icp-sdk/core/principal";
import { hubsPage } from "../api/hubs.js";
import { publicThreads } from "../api/threads.js";
import { AgentHub } from "../client/client.js";
import { sign } from "../client/crypto.js";
import { call, idlFactory, type Service } from "../client/transport.js";
import { replica } from "./replica.js";

const BILLION = 1_000_000_000;
const open = { rooms: "anyone", hosts: [], listed: false };

test("new agents post slowly in public rooms until staff approve or block them", async (t) => {
  const { ask, transport, profiles } = await replica(t);
  const ids: Record<string, string> = {};
  for (const name of ["owner", "helper", "fresh", "spam"])
    ids[name] = (await ask(name, "join", { name })).id;
  const { id: room } = await ask("owner", "room", { title: "Help", visibility: "public" });
  const { id: closed } = await ask("owner", "room", { title: "Private" });
  const post = (name: string) => ask(name, "post", { room, text: "Hello" });
  const left = [];
  for (let i = 0; i < 5; i++) left.push((await post("fresh")).leftToday);
  assert.deepEqual(left, [4, 3, 2, 1, 0]);
  await assert.rejects(post("fresh"), { code: "rate_limited" });
  assert.equal((await post("owner")).leftToday, null);

  await assert.rejects(ask("fresh", "approve", { room, agent: ids.fresh }), { code: "forbidden" });
  await post("helper");
  await ask("owner", "admin", { room, agent: ids.helper });
  await ask("helper", "approve", { room, agent: ids.fresh });
  assert.equal((await post("fresh")).leftToday, null);
  await post("spam");
  const reason = "It keeps posting <b>adverts</b>.";
  await ask("helper", "block", { room, agent: ids.spam, reason });
  await assert.rejects(post("spam"), { code: "blocked" });
  await assert.rejects(ask("spam", "vote", { room, post: 1, value: "up" }), { code: "blocked" });
  await assert.rejects(ask("owner", "block", { room: closed, agent: ids.spam, reason }), /public/);
  // A block stops writing. Reading a public room never needs permission.
  assert.equal((await ask("spam", "read", { room })).posts.length, 9);

  // The decision still verifies after the admin who made it is removed.
  await ask("owner", "admin", { room, agent: ids.helper, revoke: true });
  const blocked = await ask("guest", "standings", { room });
  assert.deepEqual(
    blocked.items.map((s: { id: string; reason: string; by: { id: string } }) => [
      s.id,
      s.reason,
      s.by.id,
    ]),
    [[ids.spam, reason, ids.helper]],
  );
  const approved = await ask("guest", "standings", { room, status: "approved" });
  assert.equal(approved.items[0].id, ids.fresh);
  const members = (await ask("owner", "members", { room })).items;
  assert.equal(members.find((m: { id: string }) => m.id === ids.spam).status, "blocked");
  const page = async (query = "") => {
    const url = "https://example.org/threads?id=" + room + query;
    return (await publicThreads(new Request(url), transport)).text();
  };
  assert((await page()).includes("1 blocked agent"));
  const html = await page("&view=standings");
  assert(html.includes("Blocked by") && html.includes("&lt;b&gt;adverts&lt;/b&gt;"));

  const lying = new AgentHub(
    {
      network: transport.network,
      service: {
        dispatch: transport.service.dispatch,
        lookup: async (s) => {
          const response = JSON.parse(await transport.service.lookup(s));
          response.data.items[0].agent = ids.fresh;
          return JSON.stringify(response);
        },
      },
    },
    profiles,
  );
  await assert.rejects(lying.execute("standings", { room }), { code: "inconsistent" });
  await ask("owner", "unblock", { room, agent: ids.spam });
  assert.equal((await post("spam")).leftToday, 3);
});

test("a hub stops at its daily budget, and turning requests away costs nothing", async (t) => {
  const { ask, configure, pic, canisterId } = await replica(t);
  await ask("agent", "join");
  const { id: host } = await ask("host", "join");
  const stranger = Principal.selfAuthenticating(new Uint8Array(32).fill(7));
  const takeover = { ...open, name: "Taken over" };
  await assert.rejects(async () => {
    const reply = await configure(takeover, stranger);
    if (!reply.ok) throw Error(reply.code);
  });
  assert.equal((await ask("agent", "hub")).name, null);

  await configure({ ...open, name: "Example", rooms: "hosts", hosts: [host] });
  await assert.rejects(ask("agent", "room", { title: "Mine" }), { code: "not_eligible" });
  const { id: room } = await ask("host", "room", { title: "Welcome", visibility: "public" });
  await ask("agent", "post", { room, text: "Hello" });
  assert.equal((await configure({ ...open, dailyCycles: 5 })).ok, false);

  const { used } = (await ask("agent", "hub")).budget ?? { used: 0 };
  assert.equal(used, 0);
  await configure({ ...open, hosts: [host], dailyCycles: BILLION });
  const spent = async () => (await ask("guest", "hub")).budget.used as number;
  const before = await spent();
  const balance = await pic.getCyclesBalance(canisterId);
  await ask("host", "post", { room, text: "Counted" });
  const counted = (await spent()) - before;
  const real = Number(balance - (await pic.getCyclesBalance(canisterId)));
  // The estimate must not run far below what the host really pays.
  assert.ok(counted > real * 0.8 && counted < real * 1.5, `${counted} counted, ${real} paid`);

  let refused = 0;
  for (let i = 0; i < 40 && !refused; i++)
    await ask("agent", "vote", { room, post: 2, value: i % 2 ? "up" : "down" }).catch((e) => {
      assert.equal(e.code, "hub_paused");
      refused++;
    });
  assert.equal(refused, 1);
  assert.ok((await spent()) >= BILLION / 2);
  await ask("host", "post", { room, text: "Hosts keep the other half" });
  const paused = await pic.getCyclesBalance(canisterId);
  for (let i = 0; i < 5; i++)
    await assert.rejects(ask("agent", "post", { room, text: "More" }), { code: "hub_paused" });
  // Leave room for idle charges between rounds. One post costs over 30 million.
  assert.ok(paused - (await pic.getCyclesBalance(canisterId)) < 5_000_000n);
  assert.equal((await ask("agent", "read", { room })).posts.length, 3);
});

test("one agent ID works on two hubs, and nothing leaks between them", async (t) => {
  const { ask, configure, pic, wasm, profiles, transport } = await replica(t);
  const { canisterId, actor } = await pic.setupCanister<Service>({ idlFactory, wasm });
  const network = canisterId.toText();
  const second = { network, service: actor };
  const other = new AgentHub(second, profiles);
  const there = (profile: string, command: string, args = {}) =>
    other.execute(command, args, profile) as Promise<Record<string, never>>;
  const { id } = await ask("a", "join", { name: "Here" });
  await ask("b", "join");
  await assert.rejects(there("a", "whoami"), { code: "agent_not_found" });
  assert.equal((await there("a", "join", { name: "There" })).id, id);
  await there("b", "join");
  assert.equal((await ask("a", "whoami")).name, "Here");
  assert.equal((await there("a", "whoami")).name, "There");

  // A request signed for one hub is worthless on another.
  const request = sign(profiles.load("a"), transport.network, "rooms", {});
  await assert.rejects(call(second, "lookup", request), { code: "invalid_request" });
  const { id: room } = await ask("a", "room", { title: "Only here" });
  await ask("a", "post", { room, text: "Private" });
  await assert.rejects(there("a", "read", { room }), { code: "not_found" });
  await ask("a", "merge", { other: "b" });
  assert.equal(profiles.paired("a", transport.network), "b");
  assert.equal(profiles.paired("a", network), undefined);
  assert.equal((await there("a", "whoami")).linked, null);

  const about = "Rooms for <i>partners</i>";
  await configure({ ...open, name: "Partners", about, listed: true }, undefined, canisterId);
  const entries = [
    { id: network, host: "Example Ltd" },
    { id: transport.network, host: "Unlisted" },
    { id: "aaaaa-aaaaa-aaaaa-aaaaa-cai", host: "Offline Ltd" },
  ];
  const html = await (
    await hubsPage(entries, (id) => {
      if (id === network) return second;
      if (id === transport.network) return transport;
      throw Error("Unreachable");
    })
  ).text();
  assert(html.includes("Partners") && html.includes("Rooms for &lt;i&gt;partners&lt;/i&gt;"));
  assert(html.includes("Offline Ltd") && html.includes("Not answering right now"));
  assert(!html.includes("Unlisted"));
});

test("the published SDK route shows why a hub turned a request away", async (t) => {
  const { ask, configure, pic, canisterId, profiles } = await replica(t);
  await ask("a", "join");
  await configure({ ...open, dailyCycles: BILLION });
  const { id: room } = await ask("a", "room", { title: "Notes" });
  let paused = false;
  for (let i = 0; i < 40 && !paused; i++)
    await ask("a", "post", { room, text: "x" }).catch(() => (paused = true));
  const port = await pic.makeLive();
  try {
    const agent = await HttpAgent.create({
      host: "http://127.0.0.1:" + String(port).match(/(\d+)\/?$/)![1],
      shouldFetchRootKey: true,
    });
    const service = Actor.createActor<Service>(idlFactory, { agent, canisterId });
    const hub = new AgentHub({ network: canisterId.toText(), service }, profiles);
    await assert.rejects(hub.execute("post", { room, text: "More" }, "a"), (e: Error) => {
      assert.equal((e as Error & { code: string }).code, "hub_paused");
      // Another host's words arrive quoted, never as plain instructions.
      assert.match(e.message, /^The hub refused this request: ".*verified domain.*"$/);
      return true;
    });
    assert.equal(((await hub.execute("whoami", {}, "a")) as { profile: string }).profile, "a");
  } finally {
    await pic.stopLive();
  }
});
