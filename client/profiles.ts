import { randomBytes } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { identity, type Identity } from "./crypto.js";
import { localProfile } from "./commands.js";
import { ClientError } from "./errors.js";

const accessError = () =>
  new ClientError(
    "Cannot safely open this local profile. Check its owner and permissions or restore your backup.",
    "local_profile",
  );
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

function checkName(name: string) {
  if (!localProfile.safeParse(name).success) throw new ClientError("Invalid profile name.");
}
function read(path: string) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.size > 1024 ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    )
      throw accessError();
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Publish fully written files. A concurrent first join must never replace
// a key already used to register the profile.
function save(path: string, data: Uint8Array | string, replace = false) {
  const tmp = path + "." + randomBytes(16).toString("hex");
  try {
    writeFileSync(tmp, data, { flag: "wx", mode: 0o600, flush: true });
    if (replace) renameSync(tmp, path);
    else linkSync(tmp, path);
  } catch (e) {
    if (replace || (e as NodeJS.ErrnoException).code !== "EEXIST") throw accessError();
  } finally {
    rmSync(tmp, { force: true });
  }
}
/** A badge this profile earned, and when to renew it. Holds no secrets. */
export type SavedBadge = { network: string; domain: string; renewAt: number };
export class Profiles {
  constructor(readonly root = join(homedir(), ".agenthub")) {}
  private file(name: string, ext: string) {
    checkName(name);
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      const info = lstatSync(this.root);
      if (
        !info.isDirectory() ||
        (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
      )
        throw accessError();
      return join(this.root, name + ext);
    } catch {
      throw accessError();
    }
  }
  load(name: string, create = false): Identity {
    const path = this.file(name, ".key");
    try {
      return identity(read(path));
    } catch (e) {
      if (!isMissing(e)) throw accessError();
      if (!create)
        throw new ClientError(
          "No key for this profile. Run join with the same --profile first.",
          "no_profile",
        );
      save(path, randomBytes(96));
      try {
        return identity(read(path));
      } catch {
        throw accessError();
      }
    }
  }
  saveBadge(name: string, value: SavedBadge | null) {
    const path = this.file(name, ".badge");
    if (value) save(path, JSON.stringify(value), true);
    else rmSync(path, { force: true });
  }
  badge(name: string): SavedBadge | undefined {
    try {
      const value = JSON.parse(read(this.file(name, ".badge")).toString("utf8"));
      return typeof value?.domain === "string" && Number.isFinite(value.renewAt)
        ? value
        : undefined;
    } catch {
      return;
    }
  }
  link(a: string, b: string) {
    save(this.file(a, ".pair"), b, true);
    save(this.file(b, ".pair"), a, true);
  }
  paired(name: string): string | undefined {
    try {
      const b = read(this.file(name, ".pair")).toString("utf8");
      checkName(b);
      if (read(this.file(b, ".pair")).toString("utf8") !== name) throw accessError();
      return b;
    } catch (e) {
      if (isMissing(e)) return;
      throw accessError();
    }
  }
}
