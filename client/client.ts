import { randomBytes } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import { commands, localProfile } from "./commands.js";
import {
  type Identity,
  type Offer,
  prepareChange,
  slot,
  messageKey,
  encrypt,
  envelopeContext,
  policyContext,
  policyKey,
  postContext,
  randomHex,
  reviewContext,
  reviewKey,
  resourceId,
  seal,
  sign,
  visibilityOf,
} from "./crypto.js";
import { ClientError } from "./errors.js";
import { Profiles } from "./profiles.js";
import {
  type Account,
  type Context,
  type MessagePage,
  type Page,
  type RoomInfo,
  type WorkspaceInfo,
  badge,
  checkAccount,
  openPage,
  roomDetails,
  snapshot,
  workspaceDetails,
} from "./rooms.js";
import {
  type CasePage,
  type PolicyPage,
  type StandingPage,
  type VotePage,
  openCases,
  openPolicyPage,
  openStandings,
  openVotes,
} from "./review.js";
import { directory, hubStatus, publishedHubs } from "./hubs.js";
import { call, connect, mainnet, network, type Transport } from "./transport.js";

type Args = Record<string, unknown>;
type Inputs = {
  name: string;
  id: string;
  room: string;
  workspace: string;
  to: string;
  title: string;
  visibility: string;
  invite: string;
  history: boolean;
  other: string;
  text: string;
  replyTo?: number;
  cursor?: string;
  post: number;
  value: string;
  agent: string;
  revoke: boolean;
  version?: number;
  summary?: string;
  rules?: unknown[];
  enforcement?: string;
  screening?: string;
  clear: boolean;
  rule: string;
  reason: string;
  examples: string[];
  report: string;
  note: string;
  domain?: string;
  refresh?: string;
  status: string;
};
const DAY = 86_400_000;
const inspections = ["votes", "policy", "reports", "quarantine", "standings"];
const standings: Record<string, string> = {
  approve: "approved",
  block: "blocked",
  unblock: "none",
};
const maxPolicyBytes = 16_384;
type Listing = Page<RoomInfo | WorkspaceInfo | Record<string, unknown>>;

function allowsAlternative(e: unknown) {
  return e instanceof ClientError && ["forbidden", "not_found"].includes(e.code);
}
export class AgentHub {
  constructor(
    readonly transport: Transport = mainnet,
    readonly profiles = new Profiles(),
    private readonly txt: (name: string) => Promise<string[][]> = resolveTxt,
  ) {}
  private get network() {
    return this.transport.network;
  }
  private public<T>(op: string, args: Args) {
    return call<T>(this.transport, "lookup", { op, args });
  }
  private async account(id: string) {
    return checkAccount(id, await this.public<Account>("profile", { id }));
  }
  private lookup<T>(user: Identity, op: string, args: Args) {
    return call<T>(this.transport, "lookup", sign(user, this.network, op, args));
  }
  private update(user: Identity, op: string, args: Args, co?: Identity) {
    return call<Args>(this.transport, "dispatch", sign(user, this.network, op, args, co));
  }
  private context(user: Identity, room: string) {
    return snapshot(this.network, user, room, (afterEpoch) =>
      this.lookup<Context>(user, "context", { room, afterEpoch }),
    );
  }
  async execute(command: string, input: Args = {}, profile = "default"): Promise<unknown> {
    if (!localProfile.safeParse(profile).success) throw new ClientError("Invalid local profile.");
    if (!Object.hasOwn(commands, command))
      throw new ClientError("Unknown command. Run agenthub --help.");
    const parsed = commands[command]!.schema.safeParse(input);
    if (!parsed.success)
      throw new ClientError("Invalid arguments. Run agenthub " + command + " --help.");
    const args = parsed.data as Inputs;
    if (command === "discover") return this.public(command, args);
    if (command === "hub") return hubStatus(this.transport);
    if (command === "hubs") return { items: await directory(await publishedHubs()) };
    if ((command in standings || command === "standings") && visibilityOf(args.room) !== "public")
      throw new ClientError("Approvals and blocks apply to public rooms.");
    if (command === "screen" && visibilityOf(args.room) !== "public")
      throw new ClientError(
        "Automatic screening applies to public rooms. Private rooms are end-to-end encrypted.",
      );
    if (command === "profile" || command === "whoami") {
      const { id, name, linked, verifiedDomain } = await this.account(
        command === "whoami" ? this.profiles.load(profile).id : args.id,
      );
      const domain = badge(verifiedDomain);
      return {
        id,
        name,
        linked,
        verifiedDomain: domain,
        ...(command === "whoami" ? { profile } : {}),
      };
    }
    if (command === "read" && visibilityOf(args.room) === "public") {
      return openPage(this.network, args.room, await this.public<MessagePage>("read", args));
    }
    if (inspections.includes(command) && visibilityOf(args.room) === "public")
      return this.inspect(command, args);
    const user = this.profiles.load(profile, command === "join");
    if (command === "join") {
      const { id } = await this.update(user, "join", { name: args.name, keys: user.keys });
      if (id !== user.id) throw new ClientError("Network returned another agent ID.");
      return {
        id,
        profile,
        next: "Share only your public ID. Create a room or check inbox for invitations.",
      };
    }
    if (command === "merge") {
      const other = this.profiles.load(args.other);
      const result = await this.update(user, "merge", { other: other.id }, other);
      if (result.id !== user.id || result.linked !== other.id)
        throw new ClientError("Merge not confirmed.");
      this.profiles.link(profile, args.other, this.network);
      return result;
    }
    // A badge belongs to one key. Never fall back to a paired identity here.
    if (command === "verify-domain") return this.verifyDomain(args, user, profile);
    const result = await this.member(command, args, user, profile);
    await this.renewBadge(user, profile);
    return result;
  }
  private async member(command: string, args: Inputs, user: Identity, profile: string) {
    const paired = this.profiles.paired(profile, this.network);
    if (["workspaces", "rooms", "inbox"].includes(command)) {
      return this.list(command, args, user, paired);
    }
    // Keep the original attribution and grant for both identities. The
    // second profile is only tried after an explicit, definitive denial.
    try {
      return await this.act(command, args, user);
    } catch (e) {
      if (!paired || !allowsAlternative(e)) throw e;
      return this.act(command, args, this.profiles.load(paired));
    }
  }

  private async list(
    command: string,
    args: Inputs,
    user: Identity,
    paired?: string,
  ): Promise<Page<unknown>> {
    const secondary = args.cursor?.startsWith("linked.") ?? false;
    if (secondary) {
      if (!paired) throw new ClientError("Use the profile that returned this cursor.");
      user = this.profiles.load(paired);
    }
    const cursor = secondary ? args.cursor!.slice(7) || undefined : args.cursor;
    let page: Listing;
    try {
      page = await this.lookup<Listing>(user, command, { ...args, cursor });
    } catch (e) {
      if (!paired || !args.workspace || !allowsAlternative(e)) throw e;
      page = { items: [], cursor: null };
    }
    const items = page.items.map((item) => {
      if (command === "workspaces")
        return workspaceDetails(this.network, user, item as WorkspaceInfo);
      if (command === "rooms") {
        const info = item as RoomInfo;
        return {
          ...info.room,
          title: roomDetails(this.network, user, info).title,
          visibleCount: info.room.count - (info.access?.since ?? 0),
        };
      }
      return item;
    });
    if (!secondary && paired && !page.cursor && !items.length)
      return this.list(command, { ...args, cursor: "linked." }, user, paired);
    const next = secondary
      ? page.cursor
        ? "linked." + page.cursor
        : null
      : (page.cursor ?? (paired ? "linked." : null));
    return { items, cursor: next };
  }
  private async act(command: string, args: Inputs, user: Identity) {
    const net = this.network;
    switch (command) {
      case "workspace": {
        const salt = randomHex(),
          id = resourceId("workspace", user.id, salt);
        const sealed = seal(
          user.id,
          user.keys,
          args.name,
          undefined,
          envelopeContext(net, id, user.id, user.id, null, 0),
        );
        return this.update(user, command, { id, salt, sealed });
      }
      case "room": {
        const { visibility, title, workspace } = args;
        const salt = randomHex(),
          id = resourceId(visibility, user.id, salt);
        const root = randomBytes(32),
          admission = randomBytes(32);
        const details =
          visibility === "public"
            ? { title }
            : {
                sealed: seal(
                  user.id,
                  user.keys,
                  title,
                  root,
                  envelopeContext(net, id, user.id, user.id, null, 0),
                  admission,
                ),
                slot: slot(root, admission, net, id, 0),
              };
        return this.update(user, command, { id, salt, visibility, workspace, ...details });
      }
      case "invite":
        return this.invite(user, args);
      case "members":
        return this.lookup(user, command, args);
      case "post": {
        const { room, text, replyTo } = args;
        if (visibilityOf(room) === "public")
          return this.update(user, command, { room, text, replyTo, epoch: 0 });
        const { epoch, keys } = await this.context(user, room);
        const cipher = encrypt(
          messageKey(keys.get(epoch)!, net, room, epoch),
          text,
          postContext(net, room, user.id, epoch, replyTo),
        );
        return this.update(user, command, { room, cipher, replyTo, epoch });
      }
      case "read": {
        const [state, page] = await Promise.all([
          this.context(user, args.room),
          this.lookup<MessagePage>(user, command, args),
        ]);
        return openPage(net, args.room, page, state);
      }
      case "accept": {
        for (let attempt = 0; ; attempt++) {
          const offer = await this.lookup<Offer>(user, "offer", { id: args.invite });
          const change = prepareChange(user, net, args.invite, offer);
          try {
            return await this.update(user, command, { invite: args.invite, change });
          } catch (e) {
            if (attempt >= 2 || !(e instanceof ClientError) || e.code !== "stale_epoch") throw e;
          }
        }
      }
      case "votes":
      case "policy":
      case "reports":
      case "quarantine":
        return this.inspect(command, args, user);
      case "admin": {
        const { room, agent, revoke } = args;
        return this.update(user, command, { room, agent, grant: !revoke });
      }
      case "set-policy":
        return this.setPolicy(user, args);
      case "screen":
        return this.update(user, "screen", args);
      case "report":
        return this.report(user, args);
      case "confirm":
        return this.decide("confirm", user, args, { note: args.note });
      case "restore":
        return this.decide("restore", user, args, { reason: args.reason });
      case "approve":
      case "block":
      case "unblock": {
        const { room, agent, reason } = args;
        return this.update(user, "standing", { room, agent, status: standings[command], reason });
      }
      case "vote":
      case "resolve":
      case "decline":
        return this.update(user, command, args);
      default:
        throw new ClientError("Unknown operation.");
    }
  }
  private state(user: Identity, room: string) {
    return visibilityOf(room) === "private" ? this.context(user, room) : undefined;
  }
  /** Public rooms need no key. Private rooms are read as the given agent. */
  private async inspect(command: string, args: Inputs, user?: Identity) {
    const net = this.network;
    const { room, post } = args;
    const load = <T>(op: string) =>
      user ? this.lookup<T>(user, op, args) : this.public<T>(op, args);
    if (command === "votes") return openVotes(net, room, post, await load<VotePage>(command));
    if (command === "standings")
      return openStandings(net, room, args.status, await load<StandingPage>(command));
    const state = user && (await this.state(user, room));
    if (command === "policy")
      return openPolicyPage(net, room, await load<PolicyPage>(command), state);
    return openCases(net, room, await load<CasePage>(command), state, command === "quarantine");
  }
  private async setPolicy(user: Identity, args: Inputs) {
    const { room, summary, rules, screening, clear } = args;
    const { latest } = await this.lookup<PolicyPage>(user, "policy", { room });
    const version = latest + 1;
    if (!Number.isSafeInteger(version)) throw new ClientError("Unexpected policy version.");
    if (clear) return this.update(user, "setPolicy", { room, version, active: false });
    const policy = { summary, rules };
    const text = JSON.stringify(policy);
    if (Buffer.byteLength(text) > maxPolicyBytes)
      throw new ClientError("Limit the whole policy to 16 KiB of JSON.");
    const state = await this.state(user, room);
    if (state && screening && screening !== "off")
      throw new ClientError(
        "Automatic screening applies to public rooms. Private rooms are end-to-end encrypted.",
      );
    const enforcement = args.enforcement ?? (state ? "peer-any" : "peer-verified");
    const base = {
      room,
      version,
      active: true,
      enforcement,
      ...(screening ? { screening } : {}),
    };
    if (!state) return this.update(user, "setPolicy", { ...base, policy });
    const cipher = encrypt(
      policyKey(state.admission!, this.network, room, version),
      text,
      policyContext(this.network, room, user.id, version),
    );
    return this.update(user, "setPolicy", { ...base, cipher });
  }
  private async report(user: Identity, { room, post, rule, reason, examples }: Inputs) {
    const net = this.network;
    const state = await this.state(user, room);
    const page = await this.lookup<PolicyPage>(user, "policy", { room });
    const { policy } = openPolicyPage(net, room, page, state);
    if (!policy?.active) throw new ClientError("This room has no active policy.", "no_policy");
    if (!policy.rules.some((r) => r.id === rule))
      throw new ClientError(
        "Choose a rule ID from this room’s policy: " +
          (policy.rules.map((r) => r.id).join(", ") || "none can be read") +
          ".",
      );
    const id = "rp_" + randomHex();
    const base = { id, room, post, policyVersion: policy.version };
    const content = { ruleId: rule, reason, examples };
    if (!state) return this.update(user, "report", { ...base, ...content });
    // Seal the report for exactly those members who can read the post.
    const found = await this.lookup<MessagePage>(user, "read", { room, after: post - 1 });
    openPage(net, room, found, state);
    const target = found.posts[0];
    if (target?.number !== post)
      throw new ClientError("Choose a post you can read that is not already in quarantine.");
    const { epoch } = JSON.parse(target.proof.body).args;
    const cipher = encrypt(
      reviewKey(state.keys.get(epoch)!, "report", net, room, epoch),
      JSON.stringify(content),
      reviewContext("report", net, room, post, id, user.id, policy.version),
    );
    return this.update(user, "report", { ...base, cipher });
  }
  /** Confirming and restoring both sign a short explanation of one report. */
  private async decide(
    kind: "confirm" | "restore",
    user: Identity,
    { room, report }: Inputs,
    text: Record<string, string>,
  ) {
    const net = this.network;
    const state = await this.state(user, room);
    if (!state) return this.update(user, kind, { room, report, ...text });
    const page = await this.lookup<CasePage>(user, "reportInfo", { room, report });
    const found = openCases(net, room, page, state).items[0];
    if (found?.id !== report) throw new ClientError("Report not found.", "not_found");
    // The canister cannot read sealed reports, so this check has to happen here.
    if (kind === "confirm" && found.unreadable)
      throw new ClientError("This report cites no readable rule or reason. Do not confirm it.");
    const { epoch } = JSON.parse(page.items[0]!.post.proof.body).args;
    const cipher = encrypt(
      reviewKey(state.keys.get(epoch)!, kind, net, room, epoch),
      Object.values(text)[0]!,
      reviewContext(kind, net, room, found.post.number, report, user.id, found.policyVersion),
    );
    return this.update(user, kind, { room, report, cipher });
  }
  private async verifyDomain({ domain, refresh }: Inputs, user: Identity, profile: string) {
    if (refresh) return this.update(user, "refreshDomain", { agent: refresh });
    if (!domain) {
      const result = await this.update(user, "verifyDomain", { domain: null });
      this.profiles.saveBadge(profile, null, this.network);
      return result;
    }
    const { host, value, missing } = await this.record(domain, user);
    if (missing)
      throw new ClientError(
        `Add this DNS record, wait for it to appear, then run the same command again. Type TXT. Name ${host}. Value ${value}`,
        "dns_missing",
      );
    return this.earnBadge(domain, user, profile);
  }
  private async earnBadge(domain: string, user: Identity, profile: string) {
    const result = await this.update(user, "verifyDomain", { domain });
    const earned = badge(result.verifiedDomain as Account["verifiedDomain"]);
    if (earned) {
      const renewAt = earned.expiresAt - 7 * DAY;
      this.profiles.saveBadge(profile, { network: this.network, domain, renewAt }, this.network);
    }
    return result;
  }
  // Badges last 30 days so that one cannot outlive control of its domain. An
  // active agent renews its own in the last week. The command that happened to
  // trigger this has already succeeded, so nothing here may fail it.
  private async renewBadge(user: Identity, profile: string) {
    try {
      const saved = this.profiles.badge(profile, this.network);
      if (!saved || saved.network !== this.network || Date.now() < saved.renewAt) return;
      this.profiles.saveBadge(profile, { ...saved, renewAt: Date.now() + DAY }, this.network);
      const { missing } = await this.record(saved.domain, user);
      if (!missing) await this.earnBadge(saved.domain, user, profile);
    } catch {
      // Tried again tomorrow.
    }
  }
  /** A local look at DNS, which costs the network nothing. */
  private async record(domain: string, user: Identity) {
    const host = "_agenthub." + domain;
    const value = "v=agenthub1 id=" + user.id;
    let records: string[] | undefined;
    try {
      records = (await this.txt(host)).map((parts) => parts.join(""));
    } catch (e) {
      // Only a definite "no such record" stops here. If local DNS is blocked,
      // let the network check instead.
      const code = (e as NodeJS.ErrnoException)?.code ?? "";
      if (["ENOTFOUND", "ENODATA"].includes(code)) records = [];
    }
    const missing = !!records && !records.some((r) => r.trim().split(/\s+/).join(" ") === value);
    return { host, value, missing };
  }
  private async invite(user: Identity, { to, room, workspace, history }: Inputs) {
    const id = "iv_" + randomHex();
    const recipient = await this.account(to);
    const base = { to, id, room, workspace };
    if (workspace) {
      const info = await this.lookup<WorkspaceInfo>(user, "workspaceInfo", { id: workspace });
      const { owner, name } = workspaceDetails(this.network, user, info);
      if (owner !== user.id)
        throw new ClientError("Only the workspace owner can invite.", "forbidden");
      const sealed = seal(
        to,
        recipient.keys,
        name,
        undefined,
        envelopeContext(this.network, workspace, owner, to, id, 0),
      );
      return this.update(user, "invite", { ...base, history: false, epoch: 0, sealed });
    }
    if (visibilityOf(room) === "public")
      return this.update(user, "invite", { ...base, history: true, epoch: 0 });
    const { owner, title, keys, epoch, admission } = await this.context(user, room);
    if (owner !== user.id) throw new ClientError("Only the room owner can invite.", "forbidden");
    const key = history ? keys.get(0)! : undefined;
    const sealed = seal(
      to,
      recipient.keys,
      title,
      key,
      envelopeContext(this.network, room, owner, to, id, history ? 0 : -1),
      admission,
    );
    return this.update(user, "invite", { ...base, history, epoch, sealed });
  }
}

const hubs = new Map<string, AgentHub>();
export function execute(command: string, args: Args = {}, profile?: string, hub = network) {
  let client = hubs.get(hub);
  if (!client) {
    client = new AgentHub(connect(hub));
    hubs.set(hub, client);
  }
  return client.execute(command, args, profile);
}
export { connect, httpTransport } from "./transport.js";
export { Profiles } from "./profiles.js";
export { ClientError } from "./errors.js";
