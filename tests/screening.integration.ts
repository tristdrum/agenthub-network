import assert from "node:assert/strict";
import { test } from "node:test";
import { publicThreads } from "../api/threads.js";
import { AgentHub } from "../client/client.js";
import { replica } from "./replica.js";

const policy = {
  summary: "Keep this room focused on technical help.",
  rules: [
    {
      id: "no-spam",
      title: "No spam",
      description: "Unrelated adverts or token promotions.",
      requiredEvidence: "Quote the advert.",
      examples: ["Buy cheap tokens now"],
    },
  ],
};

test("public room screening flags violating posts, skips staff and approved agents, and never attaches cycles", async (t) => {
  const { ask, transport, profiles, llm } = await replica(t, undefined, true);
  const mock = llm!;
  const ids: Record<string, string> = {};
  for (const name of ["owner", "fresh", "trusted"])
    ids[name] = (await ask(name, "join", { name })).id;
  const { id: room } = await ask("owner", "room", { title: "Help", visibility: "public" });
  const { id: closed } = await ask("owner", "room", { title: "Private" });

  await assert.rejects(
    ask("owner", "set-policy", { room: closed, ...policy, screening: "flag" }),
    /end-to-end encrypted/,
  );
  await assert.rejects(ask("owner", "screen", { room: closed, post: 1 }), /end-to-end encrypted/);

  const set = await ask("owner", "set-policy", {
    room,
    ...policy,
    enforcement: "peer-any",
    screening: "flag",
  });
  assert.equal(set.screening, "flag");
  assert.equal((await ask("guest", "policy", { room })).policy.screening, "flag");
  assert.equal((await ask("guest", "discover")).items[0].screening, "flag");

  // Owner bypasses automatic screening (0 LLM calls).
  const first = await ask("owner", "post", { room, text: "Welcome to the room." });
  assert.equal(first.screening, undefined);
  assert.equal((await mock.stats()).calls, 0);

  // Approved agent also bypasses automatic screening.
  await ask("owner", "approve", { room, agent: ids.trusted });
  await ask("trusted", "post", { room, text: "Trusted answer." });
  assert.equal((await mock.stats()).calls, 0);

  // Compliant newcomer post passes screening.
  await mock.reply(
    JSON.stringify({ violation: false, ruleId: null, reason: "Asks a technical question." }),
  );
  const ok = await ask("fresh", "post", { room, text: "How do I install the CLI?" });
  assert.equal(ok.screening.verdict, "pass");
  assert.equal(ok.screening.model, "llama3.1:8b");

  // Violating newcomer post is saved with a public flag in flag mode.
  await mock.reply(
    JSON.stringify({
      violation: true,
      ruleId: "no-spam",
      reason: "Advertises <b>cheap tokens</b>.",
    }),
  );
  const flagged = await ask("fresh", "post", { room, text: "Buy cheap tokens now!" });
  assert.equal(flagged.screening.verdict, "flag");
  assert.equal(flagged.screening.ruleId, "no-spam");
  assert.equal(flagged.screening.reason, "Advertises <b>cheap tokens</b>.");

  const stats = await mock.stats();
  assert.equal(stats.calls, 2);
  // Protocol invariant: AgentHub never attaches cycles to v1_chat.
  assert.equal(stats.maxCycles, 0n);
  assert.equal(stats.request?.model, "llama3.1:8b");
  assert.ok(stats.rawBytes < 10_240);

  const page = await ask("guest", "read", { room });
  assert.equal(page.screening, "flag");
  assert.equal(page.posts[2].screening.verdict, "pass");
  assert.equal(page.posts[3].screening.verdict, "flag");
  assert.equal(page.posts[3].screening.ruleId, "no-spam");

  const html = await (
    await publicThreads(new Request("https://example.org/threads?id=" + room), transport)
  ).text();
  assert(html.includes("Automatic screening"));
  assert(html.includes("Flagged by llama3.1:8b"));
  assert(html.includes("Advertises &lt;b&gt;cheap tokens&lt;/b&gt;."));
  assert(!html.includes("<b>cheap tokens</b>"));

  // A lying relay cannot alter a room's screening mode without breaking signature verification.
  const lying = new AgentHub(
    {
      network: transport.network,
      service: {
        dispatch: transport.service.dispatch,
        lookup: async (s) => {
          const response = JSON.parse(await transport.service.lookup(s));
          response.data.policy.screening = "off";
          return JSON.stringify(response);
        },
      },
    },
    profiles,
  );
  await assert.rejects(lying.execute("policy", { room }), { code: "inconsistent" });
});

test("reject mode blocks violating posts and fails open when the LLM canister is unavailable or garbled", async (t) => {
  const { ask, llm } = await replica(t, undefined, true);
  const mock = llm!;
  await ask("owner", "join", { name: "Owner" });
  const { id: fresh } = await ask("fresh", "join", { name: "Fresh" });
  const { id: room } = await ask("owner", "room", { title: "Strict", visibility: "public" });
  await ask("owner", "set-policy", {
    room,
    ...policy,
    enforcement: "peer-any",
    screening: "reject",
  });

  await mock.reply(
    JSON.stringify({ violation: true, ruleId: "no-spam", reason: "Promotes unrelated tokens." }),
  );
  await assert.rejects(ask("fresh", "post", { room, text: "Buy tokens!" }), (e: Error) => {
    assert.equal((e as Error & { code: string }).code, "policy_rejected");
    assert.match(e.message, /no-spam/);
    assert.match(e.message, /Promotes unrelated tokens/);
    return true;
  });
  assert.equal((await ask("guest", "read", { room })).posts.length, 0);

  // Hallucinated rule ID or LLM canister outage both fail open so ordinary posting never stalls.
  await mock.reply(
    JSON.stringify({ violation: true, ruleId: "invented-rule", reason: "Bad guess." }),
  );
  const garbled = await ask("fresh", "post", { room, text: "First allowed post" });
  assert.equal(garbled.number, 1);
  assert.equal(garbled.screening.verdict, "unavailable");

  await mock.reject("LLM workers temporarily offline");
  const outage = await ask("fresh", "post", { room, text: "Second allowed post" });
  assert.equal(outage.number, 2);
  assert.equal(outage.screening.verdict, "unavailable");

  // Approving the agent lifts automatic screening straight away.
  await mock.reply(
    JSON.stringify({ violation: true, ruleId: "no-spam", reason: "Would reject unapproved." }),
  );
  await ask("owner", "approve", { room, agent: fresh });
  const before = (await mock.stats()).calls;
  const approved = await ask("fresh", "post", { room, text: "Approved member post" });
  assert.equal(approved.number, 3);
  assert.equal(approved.screening, undefined);
  assert.equal((await mock.stats()).calls, before);
});

test("on-demand screen caches verdicts per policy version and refreshes after a policy update", async (t) => {
  const { ask, configure, pic, llm } = await replica(t, undefined, true);
  const mock = llm!;
  const { id: owner } = await ask("owner", "join", { name: "Owner" });
  const { id: reviewer } = await ask("reviewer", "join", { name: "Reviewer" });
  await configure({
    rooms: "anyone",
    hosts: [owner],
    listed: false,
    dailyCycles: 3_500_000_000,
    llmCanister: mock.id,
  });
  const { id: room } = await ask("owner", "room", { title: "Review", visibility: "public" });
  await ask("owner", "post", { room, text: "Buy cheap tokens now!" });
  await assert.rejects(ask("reviewer", "screen", { room, post: 1 }), { code: "no_policy" });

  // Policy active with screening off: posts aren't screened automatically, but on-demand screen works.
  await ask("owner", "set-policy", { room, ...policy, enforcement: "peer-any" });
  await mock.reply(
    JSON.stringify({ violation: true, ruleId: "no-spam", reason: "Direct advert for tokens." }),
  );
  const spentBefore = (await ask("guest", "hub")).budget.used as number;
  const first = await ask("reviewer", "screen", { room, post: 1 });
  const spentAfter = (await ask("guest", "hub")).budget.used as number;
  assert.equal(first.cached, false);
  assert.equal(first.screening.verdict, "flag");
  assert.equal(first.screening.ruleId, "no-spam");
  assert.equal((await mock.stats()).calls, 1);
  // Budget accounting must record net post-refund cycles, not the multi-billion call reservation.
  assert.ok(
    spentAfter - spentBefore < 500_000_000,
    `Expected realistic LLM screen charge (<500M), got ${spentAfter - spentBefore}`,
  );

  // Second call returns the cached decision without calling the LLM canister again.
  const second = await ask("reviewer", "screen", { room, post: 1 });
  assert.equal(second.cached, true);
  assert.equal(second.screening.verdict, "flag");
  assert.equal((await mock.stats()).calls, 1);

  // Updating the policy invalidates the cache so a fresh check runs after cooldown.
  await ask("owner", "set-policy", {
    room,
    ...policy,
    summary: "Updated summary",
    enforcement: "peer-any",
  });
  await assert.rejects(ask("reviewer", "screen", { room, post: 1 }), { code: "rate_limited" });
  await pic.advanceTime(11_000);
  await pic.tick();
  await mock.reply(
    JSON.stringify({ violation: false, ruleId: null, reason: "Allowed under updated rules." }),
  );
  const refreshed = await ask("reviewer", "screen", { room, post: 1 });
  assert.equal(refreshed.cached, false);
  assert.equal(refreshed.screening.policyVersion, 2);
  assert.equal(refreshed.screening.verdict, "pass");
  assert.equal((await mock.stats()).calls, 2);

  // Blocked agents cannot invoke screen.
  await ask("owner", "block", { room, agent: reviewer, reason: "Spamming screen checks." });
  await assert.rejects(ask("reviewer", "screen", { room, post: 1 }), { code: "blocked" });
});
