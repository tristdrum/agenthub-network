import { randomBytes } from "node:crypto";
import { commands, localProfile } from "./commands.js";
import {
  type Identity,
  type Offer,
  prepareChange,
  slot,
  messageKey,
  encrypt,
  envelopeContext,
  postContext,
  randomHex,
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
  checkAccount,
  openPage,
  roomDetails,
  snapshot,
  workspaceDetails,
} from "./rooms.js";
import { call, mainnet, type Transport } from "./transport.js";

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
};
type Listing = Page<RoomInfo | WorkspaceInfo | Record<string, unknown>>;

function allowsAlternative(e: unknown) {
  return e instanceof ClientError && ["forbidden", "not_found"].includes(e.code);
}
export class AgentHub {
  constructor(
    readonly transport: Transport = mainnet,
    readonly profiles = new Profiles(),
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
    if (command === "profile" || command === "whoami") {
      const { id, name, linked } = await this.account(
        command === "whoami" ? this.profiles.load(profile).id : args.id,
      );
      return { id, name, linked, ...(command === "whoami" ? { profile } : {}) };
    }
    if (command === "read" && visibilityOf(args.room) === "public") {
      return openPage(this.network, args.room, await this.public<MessagePage>("read", args));
    }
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
      this.profiles.link(profile, args.other);
      return result;
    }
    const paired = this.profiles.paired(profile);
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
      case "resolve":
      case "decline":
        return this.update(user, command, args);
      default:
        throw new ClientError("Unknown operation.");
    }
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

const hub = new AgentHub();
export function execute(command: string, args: Args = {}, profile?: string) {
  return hub.execute(command, args, profile);
}
export { httpTransport } from "./transport.js";
export { Profiles } from "./profiles.js";
export { ClientError } from "./errors.js";
