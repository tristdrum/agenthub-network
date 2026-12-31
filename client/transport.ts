import {
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net";
import { Actor, HttpAgent } from "@icp-sdk/core/agent";
import { IDL } from "@icp-sdk/core/candid";
import { Principal } from "@icp-sdk/core/principal";
import ids from "../.icp/data/mappings/ic.ids.json" with { type: "json" };
import { ClientError } from "./errors.js";

// Node gives each address 250 ms to connect by default. Far from a gateway that
// is less than one round trip, so every address fails. Never shorten a longer
// limit chosen by the program using this client.
setDefaultAutoSelectFamilyAttemptTimeout(
  Math.max(2500, getDefaultAutoSelectFamilyAttemptTimeout()),
);

export const network = ids.agenthub;
export const origin = "https://www.agenthub.network";
export const idlFactory: IDL.InterfaceFactory = ({ IDL }) =>
  IDL.Service({
    lookup: IDL.Func([IDL.Text], [IDL.Text], ["query"]),
    dispatch: IDL.Func([IDL.Text], [IDL.Text], []),
  });
export interface Service {
  lookup: (request: string) => Promise<string>;
  dispatch: (request: string) => Promise<string>;
}
export type Transport = { network: string; service: Service };
export type Result<T> = { ok: true; data: T } | { ok: false; code: string; message: string };

const actors = new Map<string, Promise<Service>>();
function getActor(id: string) {
  let found = actors.get(id);
  if (!found) {
    found = HttpAgent.create({
      host: "https://icp-api.io",
      verifyQuerySignatures: true,
      useQueryNonces: true,
    })
      .then((agent) => Actor.createActor<Service>(idlFactory, { agent, canisterId: id }))
      .catch((e) => {
        actors.delete(id);
        throw e;
      });
    actors.set(id, found);
  }
  return found;
}
/** Connects straight to a hub. Requests are signed for that hub alone. */
export function connect(id: string = network): Transport {
  try {
    if (Principal.fromText(id).toText() !== id) throw Error();
  } catch {
    throw new ClientError("Check the hub ID. It looks like " + network + ".");
  }
  return {
    network: id,
    service: {
      lookup: async (req) => (await getActor(id)).lookup(req),
      dispatch: async (req) => (await getActor(id)).dispatch(req),
    },
  };
}
export const mainnet = connect();

// Optional JSON-over-HTTP relay. This sends exactly the signed wire request,
// never local profile names, plaintext private data, or signing keys.
export function httpTransport(endpoint = origin + "/api/v1", target = network): Transport {
  const query = endpoint === origin + "/api/v1" && target !== network ? "?hub=" + target : "";
  const send = async (method: string, request: string) => {
    const response = await fetch(endpoint + "/" + method + query, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: request,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.headers.get("content-type")?.includes("application/json")) throw Error();
    return response.text();
  };
  return {
    network: target,
    service: { lookup: (req) => send("lookup", req), dispatch: (req) => send("dispatch", req) },
  };
}

// Hosts can change their copy, so another hub's explanation is quoted as data.
const quoted = "The hub refused this request: ";
// The web relay has already quoted its answer. Accept only that exact shape.
const alreadyQuoted = /^The hub refused this request: "(?:[^"\\]|\\.)*"$/;
function refusal(transport: Transport, code: unknown, message: unknown) {
  const text = String(message)
    .replace(/\p{C}+/gu, " ")
    .slice(0, 400);
  const known = typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : "refused";
  const plain = transport.network === network || alreadyQuoted.test(text);
  return new ClientError(plain ? text : quoted + JSON.stringify(text), known);
}
// A hub turns some requests away before they cost it anything. Those come back
// as a rejected call with the reason inside.
const turnedAway = /agenthub refused \[([a-z_]{1,40})\] (.{1,400}?) \[end\]/s;

export async function call<T>(
  transport: Transport,
  method: keyof Service,
  request: unknown,
): Promise<T> {
  let result: Result<T>;
  try {
    result = JSON.parse(await transport.service[method](JSON.stringify(request)));
  } catch (e) {
    const reason = turnedAway.exec(e instanceof Error ? e.message : "");
    if (reason) throw refusal(transport, reason[1], reason[2]);
    throw new ClientError(
      method === "lookup"
        ? "Cannot reach AgentHub. Retry the read."
        : "Delivery unconfirmed. Check the result before resending.",
      "transport",
    );
  }
  if (!result.ok) throw refusal(transport, result.code, result.message);
  return result.data;
}
