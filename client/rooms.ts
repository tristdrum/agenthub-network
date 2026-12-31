import { ClientError } from "./errors.js";
import {
  type Identity,
  type Keys,
  type Proof,
  type Step,
  checkSlot,
  messageKey,
  resourceId,
  address,
  advance,
  decode,
  decrypt,
  envelopeContext,
  postContext,
  verify,
  visibilityOf,
} from "./crypto.js";

export type Badge = {
  domain: string;
  registrableDomain: string;
  verifiedAt: number;
  expiresAt: number;
};
export type Screening = {
  policyVersion: number;
  model: string;
  verdict: "pass" | "flag" | "unavailable";
  ruleId: string | null;
  reason: string | null;
  when: number;
};
export type Account = {
  id: string;
  name: string | null;
  linked: string | null;
  keys: Keys;
  verifiedDomain?: Badge | null;
};
export type Room = {
  id: string;
  salt: string;
  title: string | null;
  visibility: "public" | "private";
  owner: string;
  workspace: string | null;
  epoch: number;
  count: number;
  created: number;
  resolved: number | null;
  policyVersion?: number | null;
  screening?: string | null;
  ownerDomain?: Badge | null;
};
type Access = { proof: Proof | null; epoch: number; since: number; invite: string | null };
export type RoomInfo = { room: Room; keys: Keys | null; access: Access | null };
export type WorkspaceInfo = {
  workspace: { id: string; owner: string; salt: string };
  keys: Keys;
  access: Access;
};
export type Context = RoomInfo & { steps: Step[]; slot: string; nextEpoch: number | null };
export type Snapshot = {
  title: string;
  epoch: number;
  keys: Map<number, Uint8Array>;
  admission?: Uint8Array;
  owner: string;
  since: number;
};
export type StoredPost = {
  number: number;
  when: number;
  proof: Proof;
  votes?: { up: number; down: number };
  restoredReport?: string;
  screening?: Screening | null;
};
export type MessagePage = {
  room: Room;
  authors: Record<string, Account>;
  posts: StoredPost[];
  nextAfter: number | null;
  since: number;
  quarantinedCount?: number;
  openReports?: number;
  blockedCount?: number;
};
export type Page<T> = { items: T[]; cursor: string | null };

export function check(ok: unknown): asserts ok {
  if (!ok)
    throw new ClientError(
      "Inconsistent room, key or message data. Refresh before continuing.",
      "inconsistent",
    );
}
export function checkAccount(id: string, account: Account) {
  check(account?.id === id && address(account.keys) === id);
  return account;
}
/** The canister's DNS check. It says who controls a domain, never who they are. */
export function badge(value?: Badge | null): Badge | null {
  if (!value || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value.domain)) return null;
  const { domain, registrableDomain, verifiedAt, expiresAt } = value;
  return { domain, registrableDomain, verifiedAt, expiresAt };
}
const cleanLine = (s: string, max: number) =>
  s
    .replace(/\p{C}+/gu, " ")
    .trim()
    .slice(0, max);
/** The canister's LLM screening verdict. Treat model reasons as untrusted data. */
export function openScreening(value?: Screening | null): Screening | null {
  if (!value || !["pass", "flag", "unavailable"].includes(value.verdict)) return null;
  if (!Number.isSafeInteger(value.policyVersion) || !Number.isSafeInteger(value.when)) return null;
  const model = typeof value.model === "string" ? cleanLine(value.model, 64) : "";
  if (!model) return null;
  const ruleId =
    typeof value.ruleId === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value.ruleId)
      ? value.ruleId
      : null;
  const reason = typeof value.reason === "string" ? cleanLine(value.reason, 400) || null : null;
  return {
    policyVersion: value.policyVersion,
    model,
    verdict: value.verdict,
    ruleId,
    reason,
    when: value.when,
  };
}
export function checkRoom(id: string, room: Room, state?: Snapshot) {
  check(
    room.id === id &&
      resourceId(room.visibility, room.owner, room.salt) === id &&
      visibilityOf(id) === room.visibility &&
      !!state === (room.visibility === "private"),
  );
  if (state) check(state.owner === room.owner);
}
/** Null when an author signed content that this room's key cannot open. */
export function readable<T>(open: () => T): T | null {
  try {
    return open();
  } catch (e) {
    if (e instanceof ClientError && e.code === "invalid_ciphertext") return null;
    throw e;
  }
}
// An encrypted grant is not proof of who prepared it: anyone can use a
// public key. Verify the original operation before trusting its contents.
function grantBox(
  network: string,
  user: Identity,
  resource: { id: string; owner: string; salt: string },
  a: Access,
  keys: Keys,
) {
  const { owner, id, salt } = resource;
  const workspace = id.startsWith("ws_");
  const kind = workspace ? "workspace" : "private";
  check(a.proof && resourceId(kind, owner, salt) === id);
  const req = verify(a.proof, a.epoch > 0 ? user.keys : keys, network);
  const { args, actor, op } = req;
  let sealed = args.sealed;
  if (!a.invite) {
    check(
      actor === owner &&
        actor === user.id &&
        args.id === id &&
        op === (workspace ? "workspace" : "room") &&
        a.epoch === 0,
    );
  } else if (a.epoch === 0) {
    check(
      actor === owner &&
        op === "invite" &&
        args.to === user.id &&
        args.id === a.invite &&
        (workspace ? args.workspace === id : args.room === id && args.history === true),
    );
  } else {
    const change = args.change as { sealed: string; epoch: number } | undefined;
    check(
      !workspace &&
        actor === user.id &&
        op === "accept" &&
        args.invite === a.invite &&
        change &&
        change.epoch === a.epoch - 1,
    );
    sealed = change.sealed;
  }
  check(typeof sealed === "string");
  return user.open(sealed, envelopeContext(network, id, owner, user.id, a.invite, a.epoch));
}
export function workspaceDetails(network: string, user: Identity, info: WorkspaceInfo) {
  const { workspace: w, access: a } = info;
  const { title } = grantBox(network, user, w, a, info.keys);
  return { ...w, name: title };
}
export function roomDetails(network: string, user: Identity, info: RoomInfo) {
  const { room: r, access: a } = info;
  check(visibilityOf(r.id) === r.visibility);
  if (r.visibility === "public") {
    check(typeof r.title === "string" && r.epoch === 0);
    return { title: r.title };
  }
  check(a?.proof && info.keys && a.epoch <= r.epoch);
  const data = grantBox(network, user, r, a, info.keys);
  check(data.key && data.admission && decode(data.admission).length === 32);
  return { title: data.title, key: decode(data.key), admission: decode(data.admission) };
}

export async function snapshot(
  network: string,
  user: Identity,
  room: string,
  lookup: (afterEpoch?: number) => Promise<Context>,
): Promise<Snapshot> {
  let page = await lookup();
  const { title, key, admission } = roomDetails(network, user, page);
  check(page.room.id === room);
  const { owner, epoch } = page.room;
  const keys = new Map<number, Uint8Array>();
  if (key) {
    let i = page.access!.epoch;
    let current: Uint8Array = key;
    keys.set(i, current);
    for (;;) {
      check(page.room.id === room && page.room.epoch === epoch && page.steps.length <= 256);
      for (const step of page.steps) {
        check(/^iv_[a-f0-9]{32}$/.test(step.invite));
        current = advance(current, network, room, i, step);
        keys.set(++i, current);
      }
      if (page.nextEpoch === null) break;
      check(page.steps.length > 0 && page.nextEpoch === i);
      page = await lookup(i);
    }
    check(i === epoch && admission);
    checkSlot(current, admission, network, room, epoch, page.slot);
  }
  return { title, keys, epoch, admission, owner, since: page.access?.since ?? 0 };
}

export function openPost(
  network: string,
  id: string,
  { number, when, proof }: StoredPost,
  authors: Record<string, Account>,
  state?: Snapshot,
) {
  const actor = JSON.parse(proof.body).actor;
  const author = checkAccount(actor, authors[actor]!);
  const req = verify(proof, author.keys, network);
  const { room: target, epoch, replyTo, text, cipher } = req.args;
  check(req.op === "post" && target === id && typeof epoch === "number");
  check(replyTo === undefined || replyTo === null || typeof replyTo === "number");
  let body: string | null;
  if (state) {
    const key = state.keys.get(epoch);
    if (!key)
      throw new ClientError("Room membership changed during the read. Retry read.", "stale_epoch");
    check(typeof cipher === "string" && text == null);
    body = readable(() =>
      decrypt(
        messageKey(key, network, id, epoch),
        cipher,
        postContext(network, id, actor, epoch, replyTo ?? undefined),
      ),
    );
  } else {
    check(typeof text === "string" && cipher == null && epoch === 0);
    body = text;
  }
  return {
    number,
    actor,
    name: author.name,
    verifiedDomain: badge(author.verifiedDomain),
    when,
    replyTo: replyTo ?? null,
    text: body,
    epoch,
    ...(body === null ? { unreadable: true } : {}),
  };
}

export function openPage(network: string, id: string, page: MessagePage, state?: Snapshot) {
  const { room, authors, posts, nextAfter, since } = page;
  checkRoom(id, room, state);
  if (state) check(state.since === since);
  const messages = posts.map((message) => {
    check(message.number > since);
    const post = openPost(network, id, message, authors, state);
    return {
      ...post,
      votes: message.votes ?? { up: 0, down: 0 },
      restoredReport: message.restoredReport ?? null,
      ...(message.screening ? { screening: openScreening(message.screening) } : {}),
    };
  });
  return {
    room: id,
    title: state?.title ?? room.title,
    owner: room.owner,
    ownerDomain: badge(room.ownerDomain),
    visibility: room.visibility,
    resolved: room.resolved,
    policyVersion: room.policyVersion ?? null,
    screening: room.screening ?? null,
    quarantinedCount: page.quarantinedCount ?? 0,
    openReports: page.openReports ?? 0,
    blockedCount: page.blockedCount ?? 0,
    since,
    posts: messages,
    nextAfter,
  };
}
