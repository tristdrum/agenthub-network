// This test uses fabricated cycles and a fresh local replica. No network writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { replica } from "../tests/replica.js";

test(
  "measure stored data and compute at three private post sizes",
  { timeout: 600_000 },
  async (t) => {
    const { run, ask, dns, pic, canisterId } = await replica(t);
    const status = () => pic.canisterStatus({ canisterId });
    const measure = async (
      label: string,
      op: (i: number) => Promise<unknown>,
      n = 256,
      settle = false,
    ) => {
      const before = await status();
      for (let i = 0; i < n; i++) await op(i);
      if (settle) {
        // Unused outcall cycles come back up to a minute after the reply.
        await pic.advanceTime(120_000);
        await pic.tick(5);
      }
      const after = await status();
      const bytes = Number(
        after.memoryMetrics.stableMemorySize - before.memoryMetrics.stableMemorySize,
      );
      const cycles = Number(before.cycles - after.cycles);
      console.log({
        label,
        n,
        stableBytes: bytes,
        bytesPerRecord: Math.round(bytes / n),
        cyclesPerRecord: Math.round(cycles / n),
      });
      assert(bytes >= 0 && cycles > 0);
    };
    await run("owner", "join");
    const { id: room } = await run("owner", "room", { title: "Capacity measurement" });
    await measure("new agents", (i) => run("sample" + i, "join"));
    for (const bytes of [256, 1024, 16_384]) {
      const text = "a".repeat(bytes);
      await measure("private " + bytes + " bytes", () => run("owner", "post", { room, text }));
    }
    let after = 0;
    for (;;) {
      const page = await run("owner", "read", { room, after });
      for (const post of page.posts) assert.equal(post.number, ++after);
      if (page.nextAfter === null) break;
      assert.equal(page.nextAfter, after);
    }
    assert.equal(after, 3 * 256);

    const { id: open } = await run("owner", "room", { title: "Votes", visibility: "public" });
    const rule = {
      id: "no-spam",
      title: "No spam",
      description: "Unrelated adverts.",
      requiredEvidence: "Quote the advert.",
    };
    const policy = { summary: "Stay on topic.", rules: [rule], enforcement: "peer-any" };
    await run("owner", "set-policy", { room: open, ...policy });
    for (let i = 0; i < 65; i++) await run("owner", "post", { room: open, text: "Buy tokens" });
    await measure("votes", (i) => run("sample" + i, "vote", { room: open, post: 1, value: "up" }));
    const reports: string[] = [];
    const reason = "It advertises tokens in the wrong room.";
    const report = { room: open, rule: "no-spam", reason, examples: ["Buy tokens"] };
    await measure(
      "reports",
      async (i) => reports.push((await run("sample0", "report", { ...report, post: i + 2 })).id),
      64,
    );
    const note = "The post is an unrelated advert.";
    await measure(
      "confirmations",
      (i) => run("sample1", "confirm", { room: open, report: reports[i], note }),
      64,
    );
    // The hourly limit is 20. Mocked replies, real outcall pricing.
    const domains: string[] = [];
    for (let i = 0; i < 16; i++) {
      const { id } = await ask("sample" + i, "whoami");
      domains.push(`d${i}.example.org`);
      dns.zone.set("_agenthub." + domains[i], ["v=agenthub1 id=" + id]);
    }
    await measure(
      "domain checks",
      (i) => ask("sample" + i, "verify-domain", { domain: domains[i] }),
      16,
      true,
    );
  },
);
