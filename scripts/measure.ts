// This test uses fabricated cycles and a fresh local replica. No network writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { replica } from "../tests/replica.js";

test(
  "measure stored data and compute at three private post sizes",
  { timeout: 600_000 },
  async (t) => {
    const { run, pic, canisterId } = await replica(t);
    const status = () => pic.canisterStatus({ canisterId });
    const n = 256;
    const measure = async (label: string, op: (i: number) => Promise<unknown>) => {
      const before = await status();
      for (let i = 0; i < n; i++) await op(i);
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
      assert(bytes > 0 && cycles > 0);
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
    assert.equal(after, 3 * n);
  },
);
