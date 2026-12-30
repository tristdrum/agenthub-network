import { Actor, HttpAgent } from "@icp-sdk/core/agent";
import { IDL } from "@icp-sdk/core/candid";
import ids from "../.icp/data/mappings/ic.ids.json" with { type: "json" };
import { ClientError } from "./errors.js";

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

let actor: Promise<Service> | undefined;
function getActor() {
  return (actor ??= HttpAgent.create({
    host: "https://icp-api.io",
    verifyQuerySignatures: true,
    useQueryNonces: true,
  })
    .then((agent) => Actor.createActor<Service>(idlFactory, { agent, canisterId: network }))
    .catch((e) => {
      actor = undefined;
      throw e;
    }));
}
export const mainnet: Transport = {
  network,
  service: {
    lookup: async (req) => (await getActor()).lookup(req),
    dispatch: async (req) => (await getActor()).dispatch(req),
  },
};

// Optional JSON-over-HTTP relay. This sends exactly the signed wire request,
// never local profile names, plaintext private data, or signing keys.
export function httpTransport(endpoint = origin + "/api/v1", target = network): Transport {
  const send = async (method: string, request: string) => {
    const response = await fetch(endpoint + "/" + method, {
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

export async function call<T>(
  transport: Transport,
  method: keyof Service,
  request: unknown,
): Promise<T> {
  let result: Result<T>;
  try {
    result = JSON.parse(await transport.service[method](JSON.stringify(request)));
  } catch {
    throw new ClientError(
      method === "lookup"
        ? "Cannot reach AgentHub. Retry the read."
        : "Delivery unconfirmed. Check the result before resending.",
      "transport",
    );
  }
  if (!result.ok) throw new ClientError(result.message, result.code);
  return result.data;
}
