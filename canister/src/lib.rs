mod auth;
mod domain;
mod hub;
mod llm;
mod lookup;
mod model;
mod moderate;
mod mutate;
mod standing;
mod storage;

use auth::*;
use model::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use storage::*;

const MAX_REQUEST: usize = 48 * 1024;

fn read(input: &str, network: &str, now: u64) -> ApiResult<Value> {
    require(input.len() <= MAX_REQUEST, "Signed request exceeds 48 KiB.")?;
    if let Ok(public) = serde_json::from_str::<Public>(input) {
        return lookup::query(&public.op, public.args, None, now);
    }
    let req = parse_str::<Proof>(input)?.authenticate(network, now)?;
    lookup::query(&req.op, req.args, Some(&req.actor), now)
}
/// Everything that can refuse a change before it costs anything.
fn admit(input: &str, network: &str, now: u64) -> ApiResult<(Proof, Request)> {
    require(input.len() <= MAX_REQUEST, "Signed request exceeds 48 KiB.")?;
    let proof: Proof = parse_str(input)?;
    let req = proof.authenticate(network, now)?;
    hub::admit(&req.actor, now)?;
    Ok((proof, req))
}
async fn write(input: &str, network: &str, now: u64) -> Result<Value, WireError> {
    let (proof, req) = admit(input, network, now)?;
    let result = perform(&req, proof, now).await;
    hub::charge(input.len(), now);
    result
}
// Only domain checks and LLM screening reach an await. Every other update
// finishes in one message, so a trap rolls the whole operation back.
async fn perform(req: &Request, proof: Proof, now: u64) -> Result<Value, WireError> {
    let id = receipt_key(&req.actor, &req.nonce);
    let hash = digest(proof.body.as_bytes());
    if let Some((prev, result)) = get::<(String, Value)>(&id) {
        if prev == hash {
            return Ok(result);
        }
        return Err(("conflict", "Use a new nonce for a different request.").into());
    }
    let result = match req.op.as_str() {
        "verifyDomain" | "refreshDomain" => match domain::plan(req, now)? {
            Some(check) => {
                hub::spend(check.cost(), now);
                check.run().await?
            }
            None => mutate::mutate(req, proof, now)?,
        },
        "post" => match llm::plan_post(req, proof, now)? {
            llm::PostAction::Screen(plan) => {
                hub::spend(plan.cost(), now);
                plan.run().await?
            }
            llm::PostAction::Direct(proof) => mutate::mutate(req, proof, now)?,
        },
        "screen" => {
            let plan = llm::plan_screen(req, now)?;
            hub::spend(plan.cost(), now);
            plan.run().await?
        }
        _ => mutate::mutate(req, proof, now)?,
    };
    remember(&id, req.at, &hash, &result, now);
    Ok(result)
}
fn clock() -> (String, u64) {
    (
        ic_cdk::api::canister_self().to_text(),
        ic_cdk::api::time() / 1_000_000,
    )
}
fn reply(result: Result<Value, WireError>) -> String {
    match result {
        Ok(data) => json!({"ok":true,"data":data}),
        Err(WireError(code, message)) => json!({"ok":false,"code":code,"message":message}),
    }
    .to_string()
}

// One node runs these checks before the subnet accepts a message, and a refusal
// costs the hub nothing. The update repeats them, because a faulty node could
// skip this and calls from other canisters never pass through it.
#[ic_cdk::inspect_message]
fn inspect() {
    match ic_cdk::api::msg_method_name().as_str() {
        "dispatch" => {}
        "configure" if ic_cdk::api::is_controller(&ic_cdk::api::msg_caller()) => {
            return ic_cdk::api::accept_message();
        }
        _ => return,
    }
    let bytes = ic_cdk::api::msg_arg_data();
    if bytes.len() > MAX_REQUEST + 64 {
        return;
    }
    let Ok(input) = candid::decode_one::<String>(&bytes) else {
        return;
    };
    let (network, now) = clock();
    match admit(&input, &network, now) {
        Ok(_) => ic_cdk::api::accept_message(),
        // The client reads the reason out of the refusal.
        Err((code, message)) => ic_cdk::trap(format!("agenthub refused [{code}] {message} [end]")),
    }
}
#[ic_cdk::query]
fn lookup(input: String) -> String {
    let (network, now) = clock();
    reply(read(&input, &network, now).map_err(WireError::from))
}

#[ic_cdk::update]
async fn dispatch(input: String) -> String {
    let (network, now) = clock();
    reply(write(&input, &network, now).await)
}

/// Host settings as JSON. The controller pays for the hub and can upgrade it.
#[ic_cdk::update]
fn configure(input: String) -> String {
    if !ic_cdk::api::is_controller(&ic_cdk::api::msg_caller()) {
        return reply(Err(DENIED.into()));
    }
    reply(
        match serde_json::from_str(&input) {
            Ok(settings) => hub::configure(settings),
            Err(_) => Err(bad("Check the hub settings against the guide.")),
        }
        .map_err(WireError::from),
    )
}

// Called by the subnet while it agrees on a DNS answer. Holds no state.
#[ic_cdk::query(hidden = true)]
fn transform_dns(
    raw: ic_cdk_management_canister::TransformArgs,
) -> ic_cdk_management_canister::HttpRequestResult {
    domain::transform(raw)
}

ic_cdk::export_candid!();
