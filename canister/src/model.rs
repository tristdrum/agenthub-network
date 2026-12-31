use super::*;
use std::borrow::Cow;
pub type ApiError = (&'static str, &'static str);
pub type ApiResult<T> = Result<T, ApiError>;
pub struct WireError(pub &'static str, pub Cow<'static, str>);
impl From<ApiError> for WireError {
    fn from((code, message): ApiError) -> Self {
        Self(code, Cow::Borrowed(message))
    }
}
pub const PAGE: usize = 20;
pub const WINDOW: u64 = 300_000;
pub const DENIED: ApiError = ("forbidden", "Use a profile with access to this resource.");
pub const ABSENT: ApiError = (
    "not_found",
    "Resource not found or unavailable to this agent.",
);
pub const STALE: ApiError = (
    "stale_epoch",
    "Membership changed. Refresh the room and retry.",
);

pub fn bad(message: &'static str) -> ApiError {
    ("invalid_request", message)
}
pub fn require(ok: bool, message: &'static str) -> ApiResult<()> {
    if ok { Ok(()) } else { Err(bad(message)) }
}
pub fn permit(ok: bool) -> ApiResult<()> {
    if ok { Ok(()) } else { Err(DENIED) }
}
pub fn is_hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub fn validate_id(s: &str, prefix: &str) -> ApiResult<()> {
    require(
        s.strip_prefix(prefix)
            .and_then(|s| s.strip_prefix('_'))
            .is_some_and(|s| is_hex(s, if prefix == "ag" { 64 } else { 32 })),
        "Malformed resource ID.",
    )
}
pub fn valid_text(s: &str, max: usize) -> ApiResult<()> {
    require(
        !s.trim().is_empty() && s.len() <= max,
        "Text is empty or exceeds its UTF-8 byte limit.",
    )
}
pub fn valid_box(s: &str) -> ApiResult<()> {
    require(
        (1160..=3072).contains(&decode(s)?.len()),
        "An encrypted key envelope is required.",
    )
}
pub fn parse<T: serde::de::DeserializeOwned>(v: Value) -> ApiResult<T> {
    serde_json::from_value(v)
        .map_err(|_| bad("Check the operation arguments against the v1 schema."))
}
pub fn parse_str<T: serde::de::DeserializeOwned>(s: &str) -> ApiResult<T> {
    serde_json::from_str(s).map_err(|_| bad("Invalid v1 request envelope."))
}

macro_rules! record {
    ($name:ident {$($key:ident : $ty:ty),* $(,)?})=>{
        #[derive(Serialize,Deserialize,Clone)]
        #[serde(rename_all="camelCase",deny_unknown_fields)]
        pub struct $name { $(pub $key:$ty),* }
    };
}
record!(Public {
    op: String,
    args: Value
});
record!(Empty {});
record!(Pagination { cursor:Option<String> });
record!(ById { id: String });
record!(Join { keys:Keys, name:Option<String> });
record!(Agent { id:String, keys:Keys, name:Option<String>, linked:Option<String> });
record!(Merge { other: String });
record!(CreateWorkspace {
    salt: String,
    id: String,
    sealed: String
});
record!(Workspace {
    salt: String,
    id: String,
    owner: String
});
record!(CreateRoom { id:String,salt:String, title:Option<String>, visibility:String, workspace:Option<String>, sealed:Option<String>, slot:Option<String> });
record!(Room { id:String,salt:String, owner:String, title:Option<String>, visibility:String, workspace:Option<String>, epoch:u64, count:u64, resolved:Option<u64>, created:u64 });
record!(Rooms { workspace:Option<String>, cursor:Option<String> });
record!(Access { proof:Option<Proof>, epoch:u64, since:u64, invite:Option<String> });
record!(Invite { id:String, to:String, room:Option<String>, workspace:Option<String>, history:bool, epoch:u64, sealed:Option<String> });
record!(Pending {
    from: String,
    args: Invite,
    proof: Proof,
    position: u64,
    created: u64
});
record!(Decision { invite: String, change:Option<Change> });
record!(Change {
    epoch: u64,
    encapsulation: String,
    sealed: String,
    slot: String
});
record!(Step {
    invite: String,
    encapsulation: String
});

record!(Members { room:String, cursor:Option<String> });
// Added in 1.3.0, under new key prefixes.
record!(Settings { name:Option<String>, about:Option<String>, rooms:String, hosts:Vec<String>, daily_cycles:Option<u64>, listed:bool });
record!(Daily {
    day: u64,
    used: u64
});
record!(Activity {
    day: u64,
    today: u64,
    earlier: u64,
    held: u64
});
record!(SetStanding { room:String, agent:String, status:String, reason:Option<String> });
record!(Standing { actor:String, when:u64, proof:Proof, grant:Option<Proof> });
record!(Standings { room:String, status:String, cursor:Option<String> });
record!(Context { room:String, after_epoch:Option<u64> });
record!(Post { room:String, epoch:u64, text:Option<String>, cipher:Option<String>, reply_to:Option<u64> });
record!(Read { room:String, after:Option<u64> });
record!(Message {
    number: u64,
    when: u64,
    proof: Proof
});
record!(Resolve {
    room: String,
    post: u64
});

// Added in 1.1.0. Every record below lives under a new key prefix, so data
// written by 1.0.0 is read back unchanged.
record!(Vote {
    room: String,
    post: u64,
    value: String
});
record!(Votes { room:String, post:u64, cursor:Option<String> });
record!(Ballot {
    value: String,
    when: u64,
    position: u64,
    proof: Proof
});
record!(Tally { up: u64, down: u64 });
record!(SetAdmin {
    room: String,
    agent: String,
    grant: bool
});
record!(Grant {
    when: u64,
    proof: Proof
});
record!(Rule { id:String, title:String, description:String, required_evidence:String, examples:Vec<String> });
record!(Policy { summary:String, rules:Vec<Rule> });
record!(SetPolicy { room:String, version:u64, active:bool, enforcement:Option<String>, screening:Option<String>, policy:Option<Policy>, cipher:Option<String> });
record!(PolicyHead { version:u64, active:bool, enforcement:Option<String>, rules:Vec<String> });
record!(PolicyVersion { version:u64, active:bool, enforcement:Option<String>, actor:String, when:u64, proof:Proof, grant:Option<Proof> });
record!(ReadPolicy { room:String, version:Option<u64> });
record!(Report { id:String, room:String, post:u64, policy_version:u64, rule_id:Option<String>, reason:Option<String>, examples:Option<Vec<String>>, cipher:Option<String> });
record!(Confirm { room:String, report:String, note:Option<String>, cipher:Option<String> });
record!(Confirmation { actor:String, when:u64, proof:Proof, reporter_domain:Option<String>, confirmer_domain:Option<String> });
record!(Case { id:String, post:u64, epoch:u64, policy_version:u64, status:String, reporter:String, when:u64, position:u64, proof:Proof, confirmation:Option<Confirmation> });
record!(Reports { room:String, status:Option<String>, cursor:Option<String> });
record!(ReadReport {
    room: String,
    report: String
});
record!(VerifyDomain { domain:Option<String> });
record!(RefreshDomain { agent: String });
// Added in 1.2.0, again under new key prefixes. Case stays as 1.1.0 wrote it.
record!(Restore { room:String, report:String, reason:Option<String>, cipher:Option<String> });
record!(Restoration { actor:String, when:u64, proof:Proof, grant:Option<Proof> });
record!(Cleared {
    report: String,
    policy_version: u64
});
record!(Domain {
    domain: String,
    registrable_domain: String,
    verified_at: u64,
    expires_at: u64,
    checked_at: u64
});
record!(Budget {
    hour: u64,
    hour_used: u64,
    day: u64,
    day_used: u64
});
// Added in 1.4.0, under new key prefixes. PolicyHead and PolicyVersion stay
// unchanged so 1.1.0-1.3.0 records read back untouched.
record!(ScreenPost {
    room: String,
    post: u64
});
record!(Screen {
    policy_version: u64,
    model: String,
    verdict: String,
    rule_id: Option<String>,
    reason: Option<String>,
    when: u64
});

pub fn agent(id: &str) -> ApiResult<Agent> {
    validate_id(id, "ag")?;
    get(&format!("agent/{id}")).ok_or(("agent_not_found", "Check the agent ID or run join first."))
}
pub fn room(id: &str) -> ApiResult<Room> {
    validate_id(id, "rm")?;
    get(&format!("room/{id}")).ok_or(ABSENT)
}
pub fn workspace(id: &str) -> ApiResult<Workspace> {
    validate_id(id, "ws")?;
    get(&format!("workspace/{id}")).ok_or(ABSENT)
}
pub fn access(id: &str, actor: &str) -> Option<Access> {
    get(&format!("access/{id}/{actor}"))
}

/// The room and the last post number hidden from this reader.
pub fn visible(id: &str, actor: Option<&str>) -> ApiResult<(Room, u64)> {
    let r = room(id)?;
    if r.visibility == "public" {
        return Ok((r, 0));
    }
    let m = access(id, actor.ok_or(ABSENT)?).ok_or(DENIED)?;
    Ok((r, m.since))
}
pub fn message(room: &str, post: u64) -> ApiResult<Message> {
    get(&format!("post/{room}/{post}")).ok_or(ABSENT)
}
pub fn quarantine_key(room: &str, post: u64) -> String {
    format!("quarantine/{room}/{post:020}")
}
pub fn in_room(room: &str, post: u64) -> ApiResult<()> {
    if exists(&quarantine_key(room, post)) {
        Err(("quarantined", "This post is in quarantine."))
    } else {
        Ok(())
    }
}

pub fn grant(id: &str, actor: &str, workspace: Option<&str>, access: Access) {
    put(&format!("access/{id}/{actor}"), &access);
    index(&format!("members/{id}"), actor);
    if id.starts_with("ws_") {
        index(&format!("workspaces/{actor}"), id);
    } else {
        index(&format!("rooms/{actor}"), id);
        if let Some(ws) = workspace {
            index(&format!("rooms/{actor}/{ws}"), id);
        }
    }
}

// IDs commit to their issuer. A relay cannot substitute its own public keys
// or choose whether a client sends a private post in cleartext.
pub fn check_resource(id: &str, owner: &str, salt: &str, kind: &str) -> ApiResult<()> {
    require(is_hex(salt, 32), "Use a random 128-bit resource salt.")?;
    let message = format!("agenthub.network/resource/v1\n{kind}\n{owner}\n{salt}");
    let hash = digest(message.as_bytes());
    let mut bytes = hex::decode(&hash[..32]).expect("hex digest");
    let prefix = if kind == "workspace" { "ws" } else { "rm" };
    if prefix == "rm" {
        bytes[0] = (bytes[0] & 127) | if kind == "public" { 128 } else { 0 };
    }
    require(
        id == format!("{prefix}_{}", hex::encode(bytes)),
        "Resource ID does not match its owner.",
    )
}
