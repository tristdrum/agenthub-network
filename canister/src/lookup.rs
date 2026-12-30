use super::*;

fn public_info(mut room: Room) -> Room {
    room.workspace = None;
    room
}
fn workspace_info(ws: &str, actor: &str) -> ApiResult<Value> {
    let w = workspace(ws)?;
    let grant = access(ws, actor).ok_or(DENIED)?;
    let keys = agent(&w.owner)?.keys;
    Ok(json!({"workspace":w,"access":grant,"keys":keys}))
}
fn room_info(mut room: Room, actor: &str) -> ApiResult<Value> {
    let grant = access(&room.id, actor);
    if room.visibility == "private" {
        permit(grant.is_some())?;
    }
    if let Some(ws) = room.workspace.as_deref()
        && access(ws, actor).is_none()
    {
        room.workspace = None;
    }
    if let Some(m) = &grant
        && room.resolved.is_some_and(|n| n <= m.since)
    {
        room.resolved = None;
    }
    let keys = if room.visibility == "private" {
        Some(agent(&room.owner)?.keys)
    } else {
        None
    };
    Ok(json!({"room":room,"access":grant,"keys":keys}))
}
fn read(a: Read, actor: Option<&str>) -> ApiResult<Value> {
    let mut r = room(&a.room)?;
    let mut since = 0;
    if r.visibility == "private" {
        let m = access(&a.room, actor.ok_or(ABSENT)?).ok_or(DENIED)?;
        since = m.since;
        if r.resolved.is_some_and(|n| n <= since) {
            r.resolved = None;
        }
    }
    let after = a.after.unwrap_or(0).max(since);
    let end = r.count.min(after.saturating_add(PAGE as u64));
    let mut messages = Vec::new();
    let mut authors = serde_json::Map::new();
    for number in after.saturating_add(1)..=end {
        let msg: Message = get(&format!("post/{}/{number}", a.room)).ok_or(ABSENT)?;
        let req: Request = parse_str(&msg.proof.body)?;
        if !authors.contains_key(&req.actor) {
            let a = agent(&req.actor)?;
            authors.insert(req.actor, json!(a));
        }
        messages.push(msg);
    }
    let next = (end < r.count).then_some(end);
    Ok(
        json!({"room":public_info(r),"posts":messages,"authors":authors,"nextAfter":next,"since":since}),
    )
}
fn map_page(
    scope: &str,
    cursor: Option<String>,
    load: impl Fn(&str) -> ApiResult<Value>,
) -> ApiResult<Value> {
    let (ids, next) = page(scope, cursor)?;
    let items = ids
        .iter()
        .map(|id| load(id))
        .collect::<ApiResult<Vec<_>>>()?;
    Ok(json!({"items":items,"cursor":next}))
}

pub fn query(op: &str, args: Value, actor: Option<&str>) -> ApiResult<Value> {
    match op {
        "status" => {
            let _: Empty = parse(args)?;
            return Ok(
                json!({"network":ic_cdk::api::canister_self().to_text(),"protocol":1,"version":env!("CARGO_PKG_VERSION"),"cycles":ic_cdk::api::canister_cycle_balance().to_string()}),
            );
        }
        "profile" => {
            let ById { id } = parse(args)?;
            return Ok(json!(agent(&id)?));
        }
        "discover" => {
            let p: Pagination = parse(args)?;
            return map_page("public", p.cursor, |id| Ok(json!(public_info(room(id)?))));
        }
        "read" => return read(parse(args)?, actor),
        _ => {}
    }
    let actor = actor.ok_or(("unauthorized", "Sign this request with an agent key."))?;
    match op {
        "inbox" => {
            let p: Pagination = parse(args)?;
            map_page(&format!("inbox/{actor}"), p.cursor, |id| {
                let p: Pending = get(&format!("invite/{id}")).ok_or(ABSENT)?;
                let a = p.args;
                permit(a.to == actor)?;
                Ok(
                    json!({"id":a.id,"from":p.from,"to":actor,"room":a.room,"workspace":a.workspace,"history":a.history,"created":p.created}),
                )
            })
        }
        "offer" => {
            let ById { id } = parse(args)?;
            validate_id(&id, "iv")?;
            let p: Pending = get(&format!("invite/{id}")).ok_or(ABSENT)?;
            permit(p.args.to == actor)?;
            if let Some(room_id) = p.args.room.as_deref()
                && !p.args.history
            {
                let r = room(room_id)?;
                let slot = get::<String>(&format!("slot/{room_id}")).ok_or(ABSENT)?;
                let keys = agent(&p.from)?.keys;
                return Ok(
                    json!({"change":true,"salt":r.salt,"epoch":r.epoch,"slot":slot,"proof":p.proof,"keys":keys}),
                );
            }
            Ok(json!({"change":false}))
        }
        "workspaces" => {
            let p: Pagination = parse(args)?;
            map_page(&format!("workspaces/{actor}"), p.cursor, |id| {
                workspace_info(id, actor)
            })
        }
        "workspaceInfo" => {
            let ById { id } = parse(args)?;
            workspace_info(&id, actor)
        }
        "rooms" => {
            let p: Rooms = parse(args)?;
            let mut scope = format!("rooms/{actor}");
            if let Some(ws) = p.workspace {
                validate_id(&ws, "ws")?;
                permit(access(&ws, actor).is_some())?;
                scope.push('/');
                scope.push_str(&ws);
            }
            map_page(&scope, p.cursor, |id| room_info(room(id)?, actor))
        }
        "members" => {
            let p: Members = parse(args)?;
            let r = room(&p.room)?;
            permit(r.visibility == "public" || access(&p.room, actor).is_some())?;
            map_page(&format!("members/{}", p.room), p.cursor, |id| {
                let a = agent(id)?;
                Ok(json!({"id":id,"name":a.name,"owner":id==r.owner}))
            })
        }
        "context" => {
            let p: Context = parse(args)?;
            let r = room(&p.room)?;
            let total = r.epoch;
            let mut info = room_info(r, actor)?;
            let start = p
                .after_epoch
                .unwrap_or(0)
                .max(info["access"]["epoch"].as_u64().unwrap_or(0));
            let end = start.saturating_add(256).min(total);
            let steps = (start.saturating_add(1)..=end)
                .map(|e| get::<Step>(&format!("epoch/{}/{e}", p.room)).ok_or(ABSENT))
                .collect::<ApiResult<Vec<_>>>()?;
            info["steps"] = json!(steps);
            info["slot"] = json!(get::<String>(&format!("slot/{}", p.room)));
            info["nextEpoch"] = json!((end < total).then_some(end));
            Ok(info)
        }
        _ => Err(bad("Unknown query operation.")),
    }
}
