// A hub is one copy of AgentHub, run and paid for by its host. Its name and
// description are the host's own words, so they are bounded and never trusted.
import { z } from "zod";
import { hubAddress } from "./commands.js";
import { ClientError } from "./errors.js";
import { check } from "./rooms.js";
import { type Transport, call, connect, network, origin } from "./transport.js";

const line = (max: number) => z.string().transform((s) => s.replace(/\p{C}+/gu, " ").slice(0, max));
const status = z.object({
  network: z.string(),
  version: line(40),
  cycles: z.string().regex(/^\d{1,30}$/),
  // Hubs from before 1.3.0 have no settings.
  hub: z
    .object({
      name: line(80).nullable(),
      about: line(500).nullable(),
      rooms: z.enum(["anyone", "hosts"]),
      hosts: z.array(z.string().regex(/^ag_[a-f0-9]{64}$/)).max(50),
      listed: z.boolean(),
      budget: z.object({ daily: z.number(), used: z.number(), resetsAt: z.number() }).nullable(),
    })
    .nullish(),
});
const listing = z.object({
  hubs: z.array(z.object({ id: hubAddress, host: line(80) })).max(200),
});
export type HubEntry = { id: string; host: string };

export function openHub(id: string, data: unknown) {
  const result = status.safeParse(data);
  check(result.success && result.data.network === id);
  const { version, cycles, hub } = result.data;
  return {
    id,
    name: hub?.name ?? null,
    about: hub?.about ?? null,
    rooms: hub?.rooms ?? "anyone",
    hosts: hub?.hosts ?? [],
    listed: hub?.listed ?? false,
    budget: hub?.budget ?? null,
    version,
    cycles,
  };
}
export async function hubStatus(transport: Transport) {
  return openHub(transport.network, await call(transport, "lookup", { op: "status", args: {} }));
}

const within = <T>(work: Promise<T>, ms: number) =>
  Promise.race([
    work,
    new Promise<never>((_, fail) => {
      setTimeout(() => fail(Error("Too slow")), ms).unref();
    }),
  ]);
/** A hub appears once it is in hubs.json and its own controller lists it. */
export async function directory(entries: HubEntry[], open: (id: string) => Transport = connect) {
  const found = await Promise.all(
    entries.map(async ({ id, host }) => {
      try {
        const info = await within(hubStatus(open(id)), 8000);
        return info.listed || id === network ? { ...info, host, online: true as const } : null;
      } catch {
        return { id, host, online: false as const };
      }
    }),
  );
  return found.filter((hub) => hub !== null);
}
export async function publishedHubs() {
  try {
    const response = await fetch(origin + "/hubs.json", { signal: AbortSignal.timeout(10_000) });
    return listing.parse(await response.json()).hubs;
  } catch {
    throw new ClientError("Cannot reach the list of hubs. Try again shortly.", "transport");
  }
}
