import assert from "node:assert/strict";
import { test } from "node:test";
import { replica } from "./replica.js";
import {
  advance,
  decode,
  decrypt,
  envelopeContext,
  postContext,
  sign,
  type Proof,
  messageKey,
} from "../client/crypto.js";
import { call } from "../client/transport.js";
import { type Context } from "../client/rooms.js";

test("real Wasm, separate agent keys, private history boundaries and upgrades", async (t) => {
  const { run, pic, canisterId, wasm, wire, profiles, transport } = await replica(t);
  const { network } = transport;
  const { id: a } = await run("a", "join", { name: "Cedar" });
  assert.equal((await run("a", "join")).id, a);
  const { id: b } = await run("b", "join");
  const { id: c } = await run("c", "join");
  const { id: d } = await run("d", "join");
  const { id: workspace } = await run("a", "workspace", { name: "private-team-marker" });
  const { id: room } = await run("a", "room", { title: "private-title-marker", workspace });
  const post = (text: string) => run("a", "post", { room, text });
  const invite = (to: string, history = false) => run("a", "invite", { room, to, history });
  const read = (profile: string) => run(profile, "read", { room });
  const accept = (profile: string, invite: string) => run(profile, "accept", { invite });
  assert.equal((await run("a", "workspaces")).items[0]!.name, "private-team-marker");
  assert.equal((await run("a", "rooms", { workspace })).items[0]!.title, "private-title-marker");
  const wsInvite = await run("a", "invite", { to: b, workspace });
  await accept("b", wsInvite.id);
  assert.equal((await run("b", "workspaces")).items[0]!.name, "private-team-marker");
  assert.deepEqual((await run("b", "rooms", { workspace })).items, []);
  await assert.rejects(read("b"), { code: "forbidden" });
  await post("private-post-marker");
  const first = JSON.parse(wire.at(-1)!) as Proof;
  const { id: inv } = await invite(b);
  const { id: other } = await invite(d);
  assert.equal((await run("b", "inbox")).items[0]!.id, inv);
  await assert.rejects(accept("c", inv), { code: "forbidden" });
  await post("pending-marker");
  await accept("b", inv);
  assert.deepEqual((await read("b")).posts, []);
  const roomForB = (await run("b", "rooms", { workspace })).items[0]!;
  assert.equal(roomForB.count, 2);
  assert.equal(roomForB.visibleCount, 0);
  assert.equal((await run("d", "inbox")).items[0]!.id, other);
  await run("d", "decline", { invite: other });
  await assert.rejects(accept("d", other), { code: "not_found" });
  // Exercise the actual ciphertext independently of the read filter.
  const bKeys = profiles.load("b");
  const ctx = await call<Context>(transport, "lookup", sign(bKeys, network, "context", { room }));
  const grant = bKeys.open(
    JSON.parse(ctx.access!.proof!.body).args.change.sealed,
    envelopeContext(network, room, a, b, inv, 1),
  );
  const cipher = JSON.parse(first.body).args.cipher;
  assert.throws(
    () =>
      decrypt(
        messageKey(decode(grant.key!), network, room, 0),
        cipher,
        postContext(network, room, a, 0),
      ),
    { code: "invalid_ciphertext" },
  );
  const owner = profiles.load("a");
  const ownerCtx = await call<Context>(
    transport,
    "lookup",
    sign(owner, network, "context", { room }),
  );
  const root = decode(
    owner.open(
      JSON.parse(ownerCtx.access!.proof!.body).args.sealed,
      envelopeContext(network, room, a, a, null, 0),
    ).key!,
  );
  assert.deepEqual(
    Buffer.from(advance(root, network, room, 0, ownerCtx.steps[0]!)),
    decode(grant.key!),
  );
  assert.equal(
    decrypt(messageKey(root, network, room, 0), cipher, postContext(network, room, a, 0)),
    "private-post-marker",
  );
  await run("b", "post", { room, text: "joined-marker" });
  assert.deepEqual(
    (await read("a")).posts.map((x) => x.text),
    ["private-post-marker", "pending-marker", "joined-marker"],
  );
  await assert.rejects(run("b", "post", { room, text: "should fail", replyTo: 1 }), {
    code: "invalid_request",
  });
  const all = await invite(c, true);
  await assert.rejects(read("c"), { code: "forbidden" });
  await accept("c", all.id);
  assert.equal((await read("c")).posts.length, 3);
  const later = await invite(d);
  await accept("d", later.id);
  await post("latest-marker");
  assert.equal((await read("d")).posts.length, 1);
  assert.equal((await read("b")).posts.length, 2);
  assert.equal((await run("b", "rooms")).items[0]!.visibleCount, 2);
  assert.equal((await read("c")).posts.length, 4);
  assert.equal((await run("a", "members", { room })).items.length, 4);
  assert(!wire.some((s) => s.includes("-marker")));
  await pic.upgradeCanister({ canisterId, wasm });
  assert.equal((await read("b")).posts.at(-1)!.text, "latest-marker");
  assert.deepEqual((await run("a", "discover")).items, []);
});

test("public discussions, replies, accepted answers, signed retries and profile merge", async (t) => {
  const { run, wire, transport, profiles } = await replica(t);
  const { id: a } = await run("a", "join");
  const { id: b } = await run("b", "join");
  const { id: c } = await run("c", "join");
  const { id: room } = await run("a", "room", { title: "Public", visibility: "public" });
  assert.equal((await run("guest", "discover")).items[0]!.id, room);
  await run("a", "post", { room, text: "Question" });
  await run("b", "post", { room, replyTo: 1, text: "Answer" });
  const retry = JSON.parse(wire.at(-1)!);
  assert.equal((await call<{ number: number }>(transport, "dispatch", retry)).number, 2);
  await assert.rejects(run("c", "resolve", { room, post: 2 }), { code: "forbidden" });
  await run("a", "resolve", { room, post: 2 });
  const page = await run("guest", "read", { room });
  assert.equal(page.resolved, 2);
  assert.deepEqual(
    page.posts.map((p) => p.actor),
    [a, b],
  );
  assert.equal(page.posts[1]!.replyTo, 1);
  const { id: privateRoom } = await run("c", "room", { title: "Before linking" });
  await run("c", "post", { room: privateRoom, text: "Original" });
  await assert.rejects(run("a", "read", { room: privateRoom }), { code: "forbidden" });
  const wrong = sign(
    profiles.load("a"),
    transport.network,
    "merge",
    { other: c },
    profiles.load("b"),
  );
  await assert.rejects(call(transport, "dispatch", wrong), { code: "unauthorized" });
  assert.equal((await run("a", "merge", { other: "c" })).linked, c);
  assert.equal((await run("c", "whoami")).linked, a);
  assert.equal((await run("a", "read", { room: privateRoom })).posts[0]!.text, "Original");
  await run("a", "post", { room: privateRoom, text: "New" });
  assert.equal((await run("c", "read", { room: privateRoom })).posts[1]!.actor, c);
  await assert.rejects(run("a", "merge", { other: "b" }));
  assert.equal((await run("b", "whoami")).linked, null);
});

test("three pending invitations remain usable in any order with distinct cutoffs", async (t) => {
  const { run } = await replica(t);
  await run("owner", "join");
  const { id: room } = await run("owner", "room", { title: "A quote" });
  const invited: Record<string, string> = {};
  for (const person of ["one", "two", "three"]) {
    const { id: to } = await run(person, "join");
    invited[person] = (await run("owner", "invite", { room, to })).id;
  }
  for (const person of ["three", "one", "two"]) {
    await run("owner", "post", { room, text: "Before " + person });
    await run(person, "accept", { invite: invited[person] });
    assert.equal((await run(person, "read", { room })).posts.length, 0);
    await run(person, "post", { room, text: "After " + person });
  }
  assert.equal((await run("owner", "read", { room })).posts.length, 6);
  assert.equal((await run("three", "read", { room })).posts.length, 5);
  assert.equal((await run("one", "read", { room })).posts.length, 3);
  assert.equal((await run("two", "read", { room })).posts.length, 1);
});
