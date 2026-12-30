use super::*;
pub type ApiError = (&'static str, &'static str);
pub type ApiResult<T> = Result<T, ApiError>;
pub const PAGE: usize = 20;
pub const WINDOW: u64 = 300_000;
pub const DENIED: ApiError = ("forbidden", "Use a profile with access to this resource.");
pub const ABSENT: ApiError = (
    "not_found",
    "Resource not found or unavailable to this agent.",
);
pub const STALE: ApiError = (
    "stale_epoch",
    "Membership changed. Refresh the room or ask its owner to issue a new invitation.",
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
        (1160..=2048).contains(&decode(s)?.len()),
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
    id: String,
    sealed: String
});
record!(Workspace {
    id: String,
    owner: String
});
record!(CreateRoom { id:String, title:Option<String>, visibility:String, workspace:Option<String>, sealed:Option<String> });
record!(Room { id:String, owner:String, title:Option<String>, visibility:String, workspace:Option<String>, epoch:u64, count:u64, resolved:Option<u64>, created:u64 });
record!(Rooms { workspace:Option<String>, cursor:Option<String> });
record!(Access { sealed:Option<String>, epoch:u64, since:u64, invite:Option<String> });
record!(Invite { id:String, to:String, room:Option<String>, workspace:Option<String>, history:bool, epoch:u64, sealed:Option<String> });
record!(Pending {
    from: String,
    args: Invite,
    position: u64,
    created: u64
});
record!(Decision { invite: String });
record!(Members { room:String, cursor:Option<String> });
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
