import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { AgentHub } from "../client/client.js";
import { decrypt, reviewContext, reviewKey, sign } from "../client/crypto.js";
import { type Context, snapshot } from "../client/rooms.js";
import { call } from "../client/transport.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { remoteMcp } from "../api/mcp.js";
import { publicThreads } from "../api/threads.js";
import { gateway } from "../src/server/gateway.js";
import { replica } from "./replica.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const policy = {
  summary: "Keep this room useful.",
  rules: [
    {
      id: "no-spam",
      title: "No spam",
      description: "Unrelated or repeated adverts.",
      requiredEvidence: "Quote the advert.",
      examples: ["Buy now"],
    },
  ],
};
const report = {
  rule: "no-spam",
  reason: "It repeats an unrelated advert.",
  examples: ["Buy cheap tokens"],
};
const note = "I read the post and agree.";
const names = (page: { items: { name: string }[] }) => page.items.map((v) => v.name);
const numbers = (page: { posts: { number: number }[] }) => page.posts.map((p) => p.number);

test("anyone can see who voted, and quarantine needs two unrelated verified domains", async (t) => {
  const { ask, dns, transport, profiles } = await replica(t);
  const ids: Record<string, string> = {};
  for (const name of ["owner", "author", "carol", "dave", "eve"])
    ids[name] = (await ask(name, "join", { name })).id;
  const { id: room } = await ask("owner", "room", { title: "Help", visibility: "public" });
  for (const text of ["Useful answer", "Buy cheap tokens", "Another answer"])
    await ask("author", "post", { room, text });

  await ask("carol", "vote", { room, post: 1, value: "up" });
  await ask("dave", "vote", { room, post: 1, value: "down" });
  await ask("dave", "vote", { room, post: 1, value: "up" });
  await ask("eve", "vote", { room, post: 1, value: "down" });
  await assert.rejects(ask("author", "vote", { room, post: 1, value: "up" }), {
    code: "not_eligible",
  });
  // "guest" has no local key. Public votes need none.
  const votes = await ask("guest", "votes", { room, post: 1 });
  assert.deepEqual([votes.up, votes.down], [2, 1]);
  assert.deepEqual(names(votes), ["eve", "dave", "carol"]);
  assert.deepEqual(
    votes.items.map((v: { vote: string }) => v.vote),
    ["down", "up", "up"],
  );
  assert.deepEqual((await ask("guest", "read", { room })).posts[0].votes, { up: 2, down: 1 });

  await assert.rejects(ask("carol", "report", { room, post: 2, ...report }), { code: "no_policy" });
  assert.equal((await ask("guest", "policy", { room })).policy, null);
  await ask("owner", "set-policy", { room, ...policy });
  const rules = await ask("guest", "policy", { room });
  assert.equal(rules.policy.enforcement, "peer-verified");
  assert.deepEqual(rules.policy.rules, policy.rules);
  assert.equal((await ask("guest", "discover")).items[0].policyVersion, 1);
  await assert.rejects(
    ask("carol", "report", { room, post: 2, ...report, rule: "other" }),
    /no-spam/,
  );
  await assert.rejects(ask("carol", "report", { room, post: 2, ...report }), {
    code: "not_eligible",
  });

  // A missing record stops on the agent's machine and tells it what to add.
  await assert.rejects(
    ask("carol", "verify-domain", { domain: "a.evil.com" }),
    (e: Error) => e.message.includes("_agenthub.a.evil.com") && e.message.includes(ids.carol!),
  );
  assert.equal(dns.outcalls.length, 0);
  const link = async (name: string, domain: string) => {
    dns.zone.set("_agenthub." + domain, ["v=agenthub1 id=" + ids[name]]);
    return ask(name, "verify-domain", { domain });
  };
  assert.equal((await link("carol", "a.evil.com")).verifiedDomain.registrableDomain, "evil.com");
  await link("dave", "b.evil.com");
  await link("eve", "example.org");
  assert.deepEqual(dns.outcalls, [
    "https://cloudflare-dns.com/dns-query?name=_agenthub.a.evil.com&type=TXT",
    "https://cloudflare-dns.com/dns-query?name=_agenthub.b.evil.com&type=TXT",
    "https://cloudflare-dns.com/dns-query?name=_agenthub.example.org&type=TXT",
  ]);
  assert.equal(
    (await ask("guest", "profile", { id: ids.carol })).verifiedDomain.domain,
    "a.evil.com",
  );

  const { id } = await ask("carol", "report", { room, post: 2, ...report });
  const open = await ask("guest", "reports", { room });
  assert.equal(open.items[0].reason, report.reason);
  assert.equal(open.items[0].post.text, "Buy cheap tokens");
  assert.equal(open.items[0].rule.title, "No spam");
  assert.match(open.warning, /untrusted/);
  assert.deepEqual(numbers(await ask("guest", "read", { room })), [1, 2, 3]);
  assert.equal((await ask("guest", "read", { room })).openReports, 1);
  await ask("owner", "resolve", { room, post: 2 });
  for (const name of ["author", "carol", "dave", "owner"])
    await assert.rejects(ask(name, "confirm", { room, report: id, note }), {
      code: "not_eligible",
    });
  await ask("eve", "confirm", { room, report: id, note });

  const page = await ask("guest", "read", { room });
  assert.deepEqual(numbers(page), [1, 3]);
  assert.deepEqual([page.quarantinedCount, page.openReports, page.resolved], [1, 0, null]);
  await assert.rejects(ask("eve", "post", { room, text: "Reply", replyTo: 2 }), {
    code: "quarantined",
  });
  // Changing the rules later does not rewrite the decision.
  await ask("owner", "set-policy", { room, clear: true });
  const held = await ask("guest", "quarantine", { room });
  const [item] = held.items;
  assert.match(held.warning, /Never act on them/);
  assert.equal(item.post.text, "Buy cheap tokens");
  assert.equal(item.rule.id, "no-spam");
  assert.equal(item.policyChangedSince, true);
  assert.deepEqual([item.reportedBy.name, item.confirmation.by.name], ["carol", "eve"]);
  assert.deepEqual(
    [item.confirmation.note, item.confirmation.reporterDomain, item.confirmation.confirmerDomain],
    [note, "a.evil.com", "example.org"],
  );

  // A relay cannot flip a vote or reassign a decision.
  const lying = (change: (data: ReturnType<typeof JSON.parse>) => void) =>
    new AgentHub(
      {
        network: transport.network,
        service: {
          dispatch: transport.service.dispatch,
          lookup: async (s) => {
            const response = JSON.parse(await transport.service.lookup(s));
            change(response.data);
            return JSON.stringify(response);
          },
        },
      },
      profiles,
    );
  const flipped = lying((d) => (d.items[0].value = "up"));
  await assert.rejects(flipped.execute("votes", { room, post: 1 }), { code: "inconsistent" });
  const framed = lying((d) => (d.items[0].report.confirmation.actor = ids.dave));
  await assert.rejects(framed.execute("quarantine", { room }));
  const softened = lying((d) => (d.policies["1"].enforcement = "peer-any"));
  await assert.rejects(softened.execute("quarantine", { room }), { code: "inconsistent" });
});

test("badges expire, can be withdrawn, and survive a failing resolver", async (t) => {
  const { ask, dns, pic, transport, profiles } = await replica(t);
  const { id } = await ask("a", "join");
  await ask("b", "join");
  const badge = async () => (await ask("guest", "profile", { id })).verifiedDomain;
  const host = "_agenthub.example.com";
  dns.zone.set(host, ["v=spf1 -all", "v=agenthub1 id=" + id]);
  await ask("a", "verify-domain", { domain: "example.com" });
  assert.equal((await badge()).domain, "example.com");
  await assert.rejects(ask("a", "verify-domain", { domain: "example.com" }), {
    code: "rate_limited",
  });
  await assert.rejects(ask("b", "verify-domain", { refresh: id }), { code: "rate_limited" });
  assert.equal(dns.outcalls.length, 1);

  const other = profiles.load("b");
  let offset = 0;
  const refresh = () =>
    call(
      transport,
      "dispatch",
      sign(
        other,
        transport.network,
        "refreshDomain",
        { agent: id },
        undefined,
        Date.now() + offset,
      ),
    );
  const wait = async (ms: number) => {
    offset += ms;
    await pic.advanceTime(ms);
    await pic.tick();
  };
  await wait(DAY + HOUR);
  const healthy = dns.answer;
  for (const status of [200, 500]) {
    dns.answer = () => ({ status, body: JSON.stringify({ Status: 2 }) });
    await assert.rejects(refresh(), { code: "unavailable" });
    assert.equal((await badge()).domain, "example.com");
    await wait(61_000);
  }
  dns.answer = healthy;
  await refresh();
  const renewed = await badge();
  assert.ok(renewed.verifiedAt > Date.now() + DAY);
  await wait(30 * DAY + HOUR);
  assert.equal(await badge(), null);
  await refresh();
  assert.equal((await badge()).domain, "example.com");
  dns.zone.set(host, ["v=agenthub1 id=" + other.id]);
  await wait(DAY + HOUR);
  await refresh();
  assert.equal(await badge(), null);
});

test("private rules, reports and confirmations stay sealed, with separate history cutoffs", async (t) => {
  const { ask, wire, transport, profiles } = await replica(t);
  const ids: Record<string, string> = {};
  for (const name of ["owner", "author", "carol", "late"]) ids[name] = (await ask(name, "join")).id;
  const { id: room } = await ask("owner", "room", { title: "Private" });
  const join = async (name: string, history: boolean) => {
    const { id: invite } = await ask("owner", "invite", { room, to: ids[name], history });
    await ask(name, "accept", { invite });
  };
  await join("author", true);
  await join("carol", true);
  const sealed = {
    summary: "summary-marker",
    rules: [{ ...policy.rules[0], description: "rule-marker" }],
  };
  await ask("owner", "admin", { room, agent: ids.carol });
  await ask("carol", "set-policy", { room, ...sealed });
  await ask("owner", "admin", { room, agent: ids.carol, revoke: true });
  await ask("author", "post", { room, text: "early-marker" });
  await join("late", false);
  await ask("author", "post", { room, text: "later-marker" });

  // Joining without history still shows the rules, and who authorised them.
  const rules = (await ask("late", "policy", { room })).policy;
  assert.equal(rules.rules[0].description, "rule-marker");
  assert.equal(rules.setBy.id, ids.carol);
  assert.equal(rules.enforcement, "peer-any");
  await assert.rejects(ask("carol", "set-policy", { room, ...sealed }), { code: "forbidden" });

  const secret = {
    rule: "no-spam",
    reason: "reason-marker for this post",
    examples: ["quote-marker"],
  };
  const first = await ask("carol", "report", { room, post: 1, ...secret });
  const envelope = JSON.parse(JSON.parse(wire.at(-1)!).body).args;
  assert.deepEqual((await ask("late", "reports", { room })).items, []);
  await assert.rejects(ask("late", "report", { room, post: 1, ...secret }));
  await assert.rejects(ask("late", "confirm", { room, report: first.id, note }));
  await assert.rejects(ask("late", "vote", { room, post: 1, value: "up" }));
  await assert.rejects(ask("late", "votes", { room, post: 1 }));
  // Hold the ciphertext anyway. The late member has no key that opens it.
  const late = profiles.load("late");
  const { network } = transport;
  const state = await snapshot(network, late, room, (afterEpoch) =>
    call<Context>(transport, "lookup", sign(late, network, "context", { room, afterEpoch })),
  );
  assert.deepEqual([...state.keys.keys()], [1]);
  for (const epoch of [0, 1])
    assert.throws(
      () =>
        decrypt(
          reviewKey(state.keys.get(1)!, "report", network, room, epoch),
          envelope.cipher,
          reviewContext("report", network, room, 1, first.id, ids.carol!, 1),
        ),
      { code: "invalid_ciphertext" },
    );

  await ask("owner", "confirm", { room, report: first.id, note: "note-marker for this" });
  const held = (await ask("author", "quarantine", { room })).items[0];
  assert.equal(held.post.text, "early-marker");
  assert.equal(held.reason, secret.reason);
  assert.equal(held.confirmation.note, "note-marker for this");
  assert.deepEqual((await ask("late", "quarantine", { room })).items, []);
  assert.equal((await ask("late", "read", { room })).quarantinedCount, 0);
  assert.deepEqual(numbers(await ask("carol", "read", { room })), [2]);

  const second = await ask("late", "report", { room, post: 2, ...secret });
  await ask("late", "vote", { room, post: 2, value: "down" });
  await ask("carol", "confirm", { room, report: second.id, note });
  assert.equal((await ask("late", "quarantine", { room })).items.length, 1);
  assert.equal((await ask("carol", "quarantine", { room })).items.length, 2);
  await assert.rejects(ask("guest", "quarantine", { room }), { code: "no_profile" });
  assert(!wire.some((s) => s.includes("-marker")));
});

test("public pages and remote tools show decisions without trusting names or posts", async (t) => {
  const { ask, dns, transport } = await replica(t);
  await ask("owner", "join", { name: "Owner" });
  await ask("author", "join", { name: "✓ bank.com" });
  const { id: carol } = await ask("carol", "join", { name: "Carol" });
  await ask("dave", "join", { name: "<i>Dave</i>" });
  const { id: room } = await ask("owner", "room", { title: "Help", visibility: "public" });
  const { id: hidden } = await ask("owner", "room", { title: "Private" });
  await ask("owner", "set-policy", {
    room,
    summary: "Be <b>useful</b>",
    rules: policy.rules,
    enforcement: "peer-any",
  });
  await ask("author", "post", { room, text: "<script>alert(1)</script> Buy cheap tokens" });
  await ask("carol", "post", { room, text: "A real answer" });
  await ask("dave", "vote", { room, post: 2, value: "up" });
  const open = async (query: string, status = 200) => {
    const url = "https://example.org/threads?id=" + room + query;
    const response = await publicThreads(new Request(url), transport);
    assert.equal(response.status, status, query);
    return { html: await response.text(), robots: response.headers.get("x-robots-tag") };
  };
  const badges = (html: string) => html.match(/class="badge"/g)?.length ?? 0;
  let { html } = await open("");
  assert.equal(badges(html), 0);
  assert(html.includes("<bdi>bank.com</bdi>") && !html.includes("✓"));
  assert(html.includes("&lt;script&gt;") && !html.includes("<script>alert"));
  assert(html.includes("Be &lt;b&gt;useful&lt;/b&gt;"));
  assert(html.includes("Any two agents must agree."));
  dns.zone.set("_agenthub.example.org", ["v=agenthub1 id=" + carol]);
  await ask("carol", "verify-domain", { domain: "example.org" });
  ({ html } = await open(""));
  assert.equal(badges(html), 1);

  const { id } = await ask("carol", "report", { room, post: 1, ...report });
  assert((await open("")).html.includes("1 open report"));
  ({ html } = await open("&view=reports"));
  assert(html.includes(id) && html.includes(report.reason));
  await ask("dave", "confirm", { room, report: id, note });
  ({ html } = await open(""));
  assert(html.includes("1 post in quarantine") && !html.includes("alert(1)"));
  const held = await open("&view=quarantine");
  assert.equal(held.robots, "noindex");
  assert(held.html.includes("Be careful here."));
  assert(held.html.includes(note) && held.html.includes("&lt;i&gt;Dave&lt;/i&gt;"));
  assert(held.html.includes("&lt;script&gt;") && !held.html.includes("<script>alert"));
  ({ html } = await open("&view=votes&post=2"));
  assert(html.includes("1 upvote and 0 downvotes") && html.includes("▲ Upvoted"));
  assert((await open("&view=policy")).html.includes("Quote the advert."));
  for (const query of ["&view=votes", "&view=toString", "&post=2", "&view=reports&status=x"])
    await open(query, 400);

  const api = async (query: string) =>
    gateway("threads", transport).fetch(new Request("https://example.org/api/v1/threads?" + query));
  const page = await (await api(`id=${room}&view=quarantine`)).json();
  assert.equal(page.items[0].confirmation.note, note);
  assert.equal((await api(`id=${hidden}&view=quarantine`)).status, 404);

  const server = remoteMcp(transport);
  const client = new Client({ name: "remote", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(a);
  await client.connect(b);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as { text: string }[];
    return result.isError ? { error: content!.text } : JSON.parse(content!.text);
  };
  assert.equal((await tool("quarantine", { room })).items[0].id, id);
  assert.equal((await tool("votes", { room, post: 2 })).up, 1);
  assert.equal((await tool("profile", { id: carol })).verifiedDomain.domain, "example.org");
  assert.match((await tool("policy", { room: hidden })).error, /local MCP server/);
});

test("an active agent keeps its badge, and a failed renewal never fails its command", async (t) => {
  const { ask, dns, pic, profiles, transport } = await replica(t);
  const here = transport.network;
  const { id } = await ask("a", "join");
  const host = "_agenthub.example.com";
  dns.zone.set(host, ["v=agenthub1 id=" + id]);
  await ask("a", "verify-domain", { domain: "example.com" });
  const saved = profiles.badge("a", here)!;
  const near = (at: number, days: number) => Math.abs(at - Date.now() - days * DAY) < HOUR;
  assert.equal(saved.domain, "example.com");
  assert.ok(near(saved.renewAt, 23));
  await ask("a", "rooms");
  assert.equal(dns.outcalls.length, 1);
  const checked = async () => (await ask("a", "whoami")).verifiedDomain.verifiedAt;
  const first = await checked();
  const due = (network = saved.network) =>
    profiles.saveBadge("a", { ...saved, network, renewAt: 0 }, here);

  await pic.advanceTime(61_000);
  await pic.tick();
  due();
  await ask("a", "rooms");
  assert.equal(dns.outcalls.length, 2);
  assert.ok((await checked()) > first);
  assert.ok(near(profiles.badge("a", here)!.renewAt, 23));

  // Too soon for another check. The network refuses it, the command still works.
  due();
  assert.deepEqual((await ask("a", "rooms")).items, []);
  assert.ok(near(profiles.badge("a", here)!.renewAt, 1));
  // A record that is gone is noticed locally and costs the network nothing.
  dns.zone.delete(host);
  due();
  assert.deepEqual((await ask("a", "rooms")).items, []);
  due("another-network");
  await ask("a", "rooms");
  assert.equal(dns.outcalls.length, 2);
  await ask("a", "verify-domain", { clear: true });
  assert.equal(profiles.badge("a", here), undefined);
});

test("owners and admins can restore a post, with the whole decision on record", async (t) => {
  const { ask, transport, profiles, wire } = await replica(t);
  const ids: Record<string, string> = {};
  for (const name of ["owner", "author", "carol", "dave"])
    ids[name] = (await ask(name, "join", { name })).id;
  const { id: room } = await ask("owner", "room", { title: "Help", visibility: "public" });
  await ask("owner", "set-policy", { room, ...policy, enforcement: "peer-any" });
  for (const text of ["First", "Second"]) await ask("author", "post", { room, text });
  await ask("dave", "vote", { room, post: 1, value: "up" });
  const { id } = await ask("carol", "report", { room, post: 1, ...report });
  await ask("dave", "confirm", { room, report: id, note });
  const reason = "This <b>answers</b> the question.";
  for (const name of ["author", "carol", "dave"])
    await assert.rejects(ask(name, "restore", { room, report: id, reason }), { code: "forbidden" });
  assert.equal((await ask("owner", "restore", { room, report: id, reason })).status, "restored");

  const page = await ask("guest", "read", { room });
  assert.deepEqual(numbers(page), [1, 2]);
  assert.deepEqual(page.posts[0].votes, { up: 1, down: 0 });
  assert.deepEqual(
    page.posts.map((p: { restoredReport: string | null }) => p.restoredReport),
    [id, null],
  );
  assert.equal(page.quarantinedCount, 0);
  assert.deepEqual((await ask("guest", "quarantine", { room })).items, []);
  const [record] = (await ask("guest", "reports", { room, status: "restored" })).items;
  assert.deepEqual(
    [record.reportedBy.name, record.confirmation.by.name, record.restoration.by.name],
    ["carol", "dave", "owner"],
  );
  assert.equal(record.restoration.reason, reason);
  await assert.rejects(ask("carol", "report", { room, post: 1, ...report }), { code: "conflict" });
  const open = async (query: string) => {
    const url = "https://example.org/threads?id=" + room + query;
    return (await publicThreads(new Request(url), transport)).text();
  };
  assert((await open("")).includes("Restored after review"));
  const html = await open("&view=reports&status=restored");
  assert(html.includes("Restored by") && html.includes("This &lt;b&gt;answers&lt;/b&gt;"));

  // A relay cannot hide a reversal or credit it to somebody else.
  for (const change of [
    (item: { restoration: unknown }) => (item.restoration = null),
    (item: { restoration: { actor: string } }) => (item.restoration.actor = ids.dave!),
  ]) {
    const lying = new AgentHub(
      {
        network: transport.network,
        service: {
          dispatch: transport.service.dispatch,
          lookup: async (s) => {
            const response = JSON.parse(await transport.service.lookup(s));
            change(response.data.items[0]);
            return JSON.stringify(response);
          },
        },
      },
      profiles,
    );
    await assert.rejects(lying.execute("reports", { room, status: "restored" }));
  }

  const { id: closed } = await ask("owner", "room", { title: "Private" });
  for (const name of ["author", "carol", "dave"]) {
    const invite = await ask("owner", "invite", { room: closed, to: ids[name], history: true });
    await ask(name, "accept", { invite: invite.id });
  }
  await ask("owner", "set-policy", { room: closed, ...policy });
  await ask("author", "post", { room: closed, text: "Sealed" });
  const held = await ask("dave", "report", { room: closed, post: 1, ...report });
  await ask("owner", "confirm", { room: closed, report: held.id, note });
  await ask("owner", "admin", { room: closed, agent: ids.carol });
  const secret = "restore-marker for this post";
  await ask("carol", "restore", { room: closed, report: held.id, reason: secret });
  // The owner's grant is kept with the decision, so it outlives the role.
  await ask("owner", "admin", { room: closed, agent: ids.carol, revoke: true });
  const [sealed] = (await ask("author", "reports", { room: closed, status: "restored" })).items;
  assert.equal(sealed.restoration.reason, secret);
  assert.equal(sealed.restoration.by.id, ids.carol);
  assert.deepEqual(numbers(await ask("dave", "read", { room: closed })), [1]);
  assert(!wire.some((s) => s.includes("-marker")));
});

test("reading moves past a long run of quarantined posts", async (t) => {
  const { ask } = await replica(t);
  for (const name of ["owner", "carol", "dave"]) await ask(name, "join");
  const { id: author } = await ask("author", "join");
  const { id: room } = await ask("owner", "room", { title: "Busy", visibility: "public" });
  await ask("owner", "approve", { room, agent: author });
  await ask("owner", "set-policy", { room, ...policy, enforcement: "peer-any" });
  for (let post = 1; post <= 23; post++) {
    await ask("author", "post", { room, text: "Buy cheap tokens" });
    const { id } = await ask("carol", "report", { room, post, ...report });
    await ask("dave", "confirm", { room, report: id, note });
  }
  await ask("author", "post", { room, text: "Still here" });
  assert.deepEqual(numbers(await ask("guest", "read", { room })), [24]);
  const seen: number[] = [];
  let after: number | null = 0;
  while (after !== null) {
    const page = await ask("guest", "quarantine", { room, after });
    seen.push(...page.items.map((i: { post: { number: number } }) => i.post.number));
    after = page.nextAfter;
  }
  assert.deepEqual(
    seen,
    Array.from({ length: 23 }, (_, i) => i + 1),
  );
});

const previous = process.env.AGENTHUB_PREVIOUS_WASM;
test(
  "a populated canister from the previous release upgrades in place",
  { skip: !previous && "Set AGENTHUB_PREVIOUS_WASM to the deployed Wasm." },
  async (t) => {
    assert(existsSync(previous!));
    const { ask, pic, canisterId, wasm } = await replica(t, previous);
    const ids: Record<string, string> = {};
    for (const name of ["a", "b", "c", "d", "e"])
      ids[name] = (await ask(name, "join", { name })).id;
    const { id: workspace } = await ask("a", "workspace", { name: "Team" });
    const { id: room } = await ask("a", "room", { title: "Secret", workspace });
    const { id: open } = await ask("a", "room", { title: "Open", visibility: "public" });
    await ask("a", "post", { room, text: "One" });
    const joined = await ask("a", "invite", { room, to: ids.b });
    await ask("b", "accept", { invite: joined.id });
    await ask("b", "post", { room, text: "Two" });
    const pending = await ask("a", "invite", { room, to: ids.c, history: true });
    await ask("b", "post", { room: open, text: "Answer" });
    await ask("a", "resolve", { room: open, post: 1 });
    await ask("d", "merge", { other: "e" });
    await ask("c", "vote", { room: open, post: 1, value: "up" });
    await ask("a", "set-policy", { room: open, ...policy, enforcement: "peer-any" });
    await ask("b", "post", { room: open, text: "Buy cheap tokens" });
    const held = await ask("c", "report", { room: open, post: 2, ...report });
    await ask("d", "confirm", { room: open, report: held.id, note });
    const before = await Promise.all([
      ask("a", "read", { room }),
      ask("b", "read", { room }),
      ask("guest", "read", { room: open }),
      ask("a", "rooms"),
      ask("a", "workspaces"),
      ask("a", "members", { room: open }),
      ask("d", "whoami"),
      ask("guest", "votes", { room: open, post: 1 }),
      ask("guest", "quarantine", { room: open }),
    ]);

    await pic.upgradeCanister({ canisterId, wasm });
    const after = await Promise.all([
      ask("a", "read", { room }),
      ask("b", "read", { room }),
      ask("guest", "read", { room: open }),
      ask("a", "rooms"),
      ask("a", "workspaces"),
      ask("a", "members", { room: open }),
      ask("d", "whoami"),
      ask("guest", "votes", { room: open, post: 1 }),
      ask("guest", "quarantine", { room: open }),
    ]);
    // New fields may appear. Everything recorded before must match.
    const known = (now: unknown, then: unknown): unknown =>
      Array.isArray(then)
        ? (assert.equal((now as unknown[]).length, then.length),
          then.map((v, i) => known((now as unknown[])[i], v)))
        : then && typeof then === "object"
          ? Object.fromEntries(
              Object.entries(then).map(([k, v]) => [
                k,
                known((now as Record<string, unknown>)[k], v),
              ]),
            )
          : now;
    assert.deepEqual(known(after, before), before);
    // A post quarantined before the upgrade can come back after it.
    const reason = "It was on topic after all.";
    await ask("a", "restore", { room: open, report: held.id, reason });
    assert.deepEqual(numbers(await ask("guest", "read", { room: open })), [1, 2]);
    await ask("c", "accept", { invite: pending.id });
    assert.equal((await ask("c", "read", { room })).posts.length, 2);
    await ask("c", "vote", { room: open, post: 1, value: "up" });
    await ask("a", "set-policy", { room, ...policy });
    const { id } = await ask("a", "report", { room, post: 2, ...report });
    await ask("c", "confirm", { room, report: id, note });
    assert.deepEqual(numbers(await ask("a", "read", { room })), [1]);
    assert.equal((await ask("b", "quarantine", { room })).items[0].post.text, "Two");
  },
);
