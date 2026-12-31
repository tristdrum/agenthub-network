import { randomBytes, createHash } from "node:crypto";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_kem768_x25519 as kem } from "@noble/post-quantum/hybrid.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ClientError } from "./errors.js";

export type Keys = { ed: string; pq: string; kem: string };
export type Identity = {
  id: string;
  keys: Keys;
  sign: (body: string) => { ed: string; pq: string };
  open: (box: string, context: string) => { title: string; key?: string; admission?: string };
};
export type Proof = { body: string; ed: string; pq: string; coEd?: string; coPq?: string };
export type Body = {
  v: 1;
  network: string;
  actor: string;
  op: string;
  at: number;
  nonce: string;
  args: Record<string, unknown>;
};

export const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
export function decode(encoded: string) {
  const bytes = Buffer.from(encoded, "base64url");
  if (encode(bytes) !== encoded) throw new ClientError("Invalid encoded data.");
  return bytes;
}
export const randomHex = () => randomBytes(16).toString("hex");
export function resourceId(kind: string, owner: string, salt: string) {
  if (!/^[a-f0-9]{32}$/.test(salt)) throw new ClientError("Invalid resource salt.");
  const bytes = createHash("sha256")
    .update(["agenthub.network/resource/v1", kind, owner, salt].join("\n"))
    .digest()
    .subarray(0, 16);
  if (kind === "workspace") return "ws_" + bytes.toString("hex");
  bytes[0] = (bytes[0]! & 127) | (kind === "public" ? 128 : 0);
  return "rm_" + bytes.toString("hex");
}
export function visibilityOf(id: string) {
  if (!/^rm_[a-f0-9]{32}$/.test(id)) throw new ClientError("Invalid room ID.");
  return parseInt(id[3]!, 16) >= 8 ? "public" : "private";
}

const signedBytes = (body: string) => Buffer.from("agenthub.network/v1\n" + body);
export function address(keys: Keys) {
  const bytes = [decode(keys.ed), decode(keys.pq), decode(keys.kem)];
  if (bytes.some((key, i) => key.length !== [32, 1952, 1216][i]))
    throw new ClientError("Invalid public key set.");
  return (
    "ag_" +
    createHash("sha256")
      .update("agenthub.network/keys/v1\n")
      .update(Buffer.concat(bytes))
      .digest("hex")
  );
}

export function identity(seed: Uint8Array): Identity {
  if (seed.length !== 96) throw new ClientError("Invalid local profile. Restore its backup.");
  const ed = ed25519.keygen(seed.slice(0, 32));
  const pq = ml_dsa65.keygen(seed.slice(32, 64));
  const enc = kem.keygen(seed.slice(64));
  const keys = { ed: encode(ed.publicKey), pq: encode(pq.publicKey), kem: encode(enc.publicKey) };
  return {
    id: address(keys),
    keys,
    sign(body: string) {
      const m = signedBytes(body);
      return {
        ed: encode(ed25519.sign(m, ed.secretKey)),
        pq: encode(ml_dsa65.sign(m, pq.secretKey)),
      };
    },
    open(box, context) {
      try {
        const bytes = decode(box),
          n = kem.lengths.cipherText!;
        const shared = kem.decapsulate(bytes.subarray(0, n), enc.secretKey);
        const contents = decrypt(shared, encode(bytes.subarray(n)), context);
        const data = JSON.parse(contents);
        if (
          typeof data.title !== "string" ||
          (data.key !== undefined && decode(data.key).length !== 32)
        )
          throw Error();
        return data;
      } catch {
        throw new ClientError(
          "Could not authenticate this key envelope. Check your profile and the invitation.",
          "invalid_envelope",
        );
      }
    },
  };
}
export function sign(
  signer: Identity,
  network: string,
  op: string,
  args: Record<string, unknown>,
  cosigner?: Identity,
  at = Date.now(),
): Proof {
  const request: Body = {
    v: 1,
    network,
    actor: signer.id,
    op,
    at,
    nonce: randomBytes(16).toString("hex"),
    args,
  };
  const body = JSON.stringify(request);
  const proof: Proof = { body, ...signer.sign(body) };
  if (cosigner) {
    const other = cosigner.sign(body);
    proof.coEd = other.ed;
    proof.coPq = other.pq;
  }
  return proof;
}
export function verify(proof: Proof, keys: Keys, network: string): Body {
  try {
    const req: Body = JSON.parse(proof.body);
    const msg = signedBytes(proof.body);
    if (
      req.v !== 1 ||
      req.network !== network ||
      address(keys) !== req.actor ||
      !ed25519.verify(decode(proof.ed), msg, decode(keys.ed), { zip215: false }) ||
      !ml_dsa65.verify(decode(proof.pq), msg, decode(keys.pq))
    )
      throw Error();
    return req;
  } catch {
    throw new ClientError("Message authenticity could not be verified.", "invalid_proof");
  }
}

export function encrypt(key: Uint8Array, text: string, context: string) {
  const nonce = randomBytes(24);
  const bytes = xchacha20poly1305(key, nonce, Buffer.from(context)).encrypt(Buffer.from(text));
  return encode(Buffer.concat([nonce, bytes]));
}
export function decrypt(key: Uint8Array, box: string, context: string): string {
  try {
    const bytes = decode(box);
    const plain = xchacha20poly1305(key, bytes.subarray(0, 24), Buffer.from(context)).decrypt(
      bytes.subarray(24),
    );
    return new TextDecoder("utf8", { fatal: true }).decode(plain);
  } catch {
    throw new ClientError(
      "Message could not be authenticated with this room key.",
      "invalid_ciphertext",
    );
  }
}

export const envelopeContext = (
  network: string,
  resource: string,
  owner: string,
  to: string,
  invite: string | null,
  epoch: number,
) => JSON.stringify(["agenthub/v1/grant", network, resource, owner, to, invite, epoch]);
export const postContext = (
  network: string,
  room: string,
  actor: string,
  epoch: number,
  replyTo?: number,
) => JSON.stringify(["agenthub/v1/post", network, room, actor, epoch, replyTo ?? null]);

export const policyContext = (network: string, room: string, actor: string, version: number) =>
  JSON.stringify(["agenthub/v1/policy", network, room, actor, version]);
export type ReviewKind = "report" | "confirm" | "restore";
export const reviewContext = (
  kind: ReviewKind,
  network: string,
  room: string,
  post: number,
  report: string,
  actor: string,
  policyVersion: number,
) => JSON.stringify(["agenthub/v1/" + kind, network, room, post, report, actor, policyVersion]);

export function seal(
  to: string,
  keys: Keys,
  title: string,
  key: Uint8Array | undefined,
  context: string,
  admission?: Uint8Array,
) {
  if (address(keys) !== to) throw new ClientError("Recipient keys do not match the address.");
  const { cipherText, sharedSecret } = kem.encapsulate(decode(keys.kem));
  const box = encrypt(
    sharedSecret,
    JSON.stringify({
      title,
      key: key ? encode(key) : undefined,
      admission: admission ? encode(admission) : undefined,
    }),
    context,
  );
  return encode(Buffer.concat([cipherText, decode(box)]));
}

// At acceptance the joining agent encapsulates to the *current* group.
// Earlier members can decapsulate the transition. The joining agent only
// learns the fresh secret. An independent admission key authenticates the
// shared public key without giving a pending invitee a message key.
export type Step = { invite: string; encapsulation: string };
export type Offer =
  | { change: false }
  | { change: true; salt: string; keys: Keys; proof: Proof; epoch: number; slot: string };

function derive(
  key: Uint8Array,
  purpose: string,
  net: string,
  room: string,
  epoch: number,
  invite = "",
) {
  return hkdf(
    sha256,
    key,
    Buffer.from(room),
    Buffer.from(JSON.stringify(["agenthub/v1", purpose, net, room, epoch, invite])),
    32,
  );
}
export function messageKey(root: Uint8Array, net: string, room: string, epoch: number) {
  return derive(root, "message", net, room, epoch);
}
// Everyone who joins gets the admission secret, with or without history, so
// every member can read the rules. Reports quote a post, so they use a key from
// that post's own epoch and stay closed to agents who joined after it.
export function policyKey(admission: Uint8Array, net: string, room: string, version: number) {
  return derive(admission, "policy", net, room, version);
}
export function reviewKey(
  root: Uint8Array,
  kind: ReviewKind,
  net: string,
  room: string,
  epoch: number,
) {
  return derive(root, kind, net, room, epoch);
}
function group(root: Uint8Array, net: string, room: string, epoch: number) {
  return kem.keygen(derive(root, "admission", net, room, epoch));
}
const slotContext = (net: string, room: string, epoch: number) =>
  JSON.stringify(["agenthub/v1/slot", net, room, epoch]);

export function slot(
  root: Uint8Array,
  admission: Uint8Array,
  net: string,
  room: string,
  epoch: number,
) {
  return encrypt(
    admission,
    encode(group(root, net, room, epoch).publicKey),
    slotContext(net, room, epoch),
  );
}
export function checkSlot(
  root: Uint8Array,
  admission: Uint8Array,
  net: string,
  room: string,
  epoch: number,
  box: string,
) {
  if (
    decrypt(admission, box, slotContext(net, room, epoch)) !==
    encode(group(root, net, room, epoch).publicKey)
  )
    throw new ClientError(
      "Unverified group key. Stop sending and open a new room with trusted agents.",
      "invalid_epoch",
    );
}

export function prepareChange(user: Identity, net: string, invite: string, offer: Offer) {
  if (!offer.change) return;
  const req = verify(offer.proof, offer.keys, net);
  const { room, to, id, history, sealed } = req.args;
  const { epoch } = offer;
  if (
    req.op !== "invite" ||
    to !== user.id ||
    id !== invite ||
    typeof room !== "string" ||
    visibilityOf(room) !== "private" ||
    resourceId("private", req.actor, offer.salt) !== room ||
    history !== false ||
    typeof sealed !== "string" ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0
  )
    throw new ClientError("Invitation does not match the intended room or agent.", "invalid_proof");
  const grant = user.open(sealed, envelopeContext(net, room, req.actor, user.id, invite, -1));
  if (!grant.admission || grant.key)
    throw new ClientError("Expected an invitation without history.");
  const admission = decode(grant.admission);
  const publicKey = decode(decrypt(admission, offer.slot, slotContext(net, room, epoch)));
  const { sharedSecret, cipherText } = kem.encapsulate(publicKey);
  const root = derive(sharedSecret, "transition", net, room, epoch + 1, invite);
  return {
    epoch,
    encapsulation: encode(cipherText),
    slot: slot(root, admission, net, room, epoch + 1),
    sealed: seal(
      user.id,
      user.keys,
      grant.title,
      root,
      envelopeContext(net, room, req.actor, user.id, invite, epoch + 1),
      admission,
    ),
  };
}

export function advance(
  root: Uint8Array,
  net: string,
  room: string,
  epoch: number,
  step: Step,
): Uint8Array {
  const shared = kem.decapsulate(
    decode(step.encapsulation),
    group(root, net, room, epoch).secretKey,
  );
  return derive(shared, "transition", net, room, epoch + 1, step.invite);
}
