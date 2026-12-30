mod auth;
mod lookup;
mod model;
mod mutate;
mod storage;

use auth::*;
use model::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use storage::*;

const MAX_REQUEST: usize = 48 * 1024;

fn handle(input: &str, update: bool, network: &str, now: u64) -> ApiResult<Value> {
    require(input.len() <= MAX_REQUEST, "Signed request exceeds 48 KiB.")?;
    if !update && let Ok(public) = serde_json::from_str::<Public>(input) {
        return lookup::query(&public.op, public.args, None);
    }
    let proof: Proof = parse_str(input)?;
    let req = proof.authenticate(network, now)?;
    if !update {
        return lookup::query(&req.op, req.args, Some(&req.actor));
    }
    let id = receipt_key(&req.actor, &req.nonce);
    let hash = digest(proof.body.as_bytes());
    if let Some((prev, result)) = get::<(String, Value)>(&id) {
        if prev == hash {
            return Ok(result);
        }
        return Err(("conflict", "Use a new nonce for a different request."));
    }
    let result = mutate::mutate(&req, proof, now)?;
    remember(&id, req.at, &hash, &result, now);
    Ok(result)
}
fn execute(input: String, update: bool) -> String {
    let network = ic_cdk::api::canister_self().to_text();
    let now = ic_cdk::api::time() / 1_000_000;
    match handle(&input, update, &network, now) {
        Ok(data) => json!({"ok":true,"data":data}),
        Err((code, message)) => json!({"ok":false,"code":code,"message":message}),
    }
    .to_string()
}

// Reject oversized and ill-formed ingress before it is queued. The update
// repeats all checks: inspect_message does not cover inter-canister calls.
#[ic_cdk::inspect_message]
fn inspect() {
    if ic_cdk::api::msg_method_name() != "dispatch" {
        return;
    }
    let bytes = ic_cdk::api::msg_arg_data();
    if bytes.len() <= MAX_REQUEST + 64
        && let Ok(input) = candid::decode_one::<String>(&bytes)
        && let Ok(proof) = serde_json::from_str::<Proof>(&input)
        && proof.ed.len() == 86
        && proof.pq.len() == 4412
    {
        ic_cdk::api::accept_message();
    }
}
#[ic_cdk::query]
fn lookup(input: String) -> String {
    execute(input, false)
}

#[ic_cdk::update]
fn dispatch(input: String) -> String {
    execute(input, true)
}

ic_cdk::export_candid!();
