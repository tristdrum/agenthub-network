use super::*;

const CASES: usize = 10;
const SCAN: u64 = 200;
const COUNT: usize = 100;

fn describe(room: Room, now: u64) -> Value {
    let policy = moderate::policy(&room.id).filter(|p| p.active);
    let screening = policy
        .as_ref()
        .and_then(|_| moderate::screening_mode(&room.id));
    let domain = domain::current(&room.owner, now);
    let mut info = json!(room);
    info["policyVersion"] = json!(policy.map(|p| p.version));
    info["screening"] = json!(screening);
    info["ownerDomain"] = json!(domain);
    info
}
fn public_info(mut room: Room, now: u64) -> Value {
    room.workspace = None;
    describe(room, now)
}
fn person(id: &str, now: u64) -> ApiResult<Value> {
    let mut info = json!(agent(id)?);
    info["verifiedDomain"] = json!(domain::current(id, now));
    Ok(info)
}
/// Full public keys for everyone whose signature is in the response.
struct People {
    now: u64,
    list: serde_json::Map<String, Value>,
}
impl People {
    fn new(now: u64) -> Self {
        let list = serde_json::Map::new();
        People { now, list }
    }
    fn add(&mut self, id: &str) -> ApiResult<()> {
        if !self.list.contains_key(id) {
            self.list.insert(id.to_owned(), person(id, self.now)?);
        }
        Ok(())
    }
}
fn workspace_info(ws: &str, actor: &str) -> ApiResult<Value> {
    let w = workspace(ws)?;
    let grant = access(ws, actor).ok_or(DENIED)?;
    let keys = agent(&w.owner)?.keys;
    Ok(json!({"workspace":w,"access":grant,"keys":keys}))
}
fn room_info(mut room: Room, actor: &str, now: u64) -> ApiResult<Value> {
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
    Ok(json!({"room":describe(room, now),"access":grant,"keys":keys}))
}
fn read(a: Read, actor: Option<&str>, now: u64) -> ApiResult<Value> {
    let (mut r, since) = visible(&a.room, actor)?;
    if r.resolved.is_some_and(|n| n <= since) {
        r.resolved = None;
    }
    let after = a.after.unwrap_or(0).max(since);
    let last = r.count.min(after.saturating_add(SCAN));
    let mut end = after.min(r.count);
    let mut messages = Vec::new();
    let mut people = People::new(now);
    // A run of quarantined posts can leave a page short. nextAfter still moves.
    while end < last && messages.len() < PAGE {
        end += 1;
        if exists(&quarantine_key(&a.room, end)) {
            continue;
        }
        let msg = message(&a.room, end)?;
        let req: Request = parse_str(&msg.proof.body)?;
        people.add(&req.actor)?;
        let mut post = json!(msg);
        post["votes"] = json!(moderate::tally(&a.room, end));
        if let Some(c) = moderate::cleared(&a.room, end) {
            post["restoredReport"] = json!(c.report);
        }
        if r.visibility == "public"
            && let Some(screen) = llm::load(&a.room, end)
        {
            post["screening"] = json!(screen);
        }
        messages.push(post);
    }
    let next = (end < r.count).then_some(end);
    let hidden = count(
        &format!("quarantine/{}/", a.room),
        &format!("{:020}", since + 1),
        COUNT,
    );
    let (open, _) = listed(&a.room, "open", None, since)?;
    Ok(
        json!({"room":public_info(r, now),"posts":messages,"authors":people.list,"nextAfter":next,"since":since,"quarantinedCount":hidden,"openReports":open.len(),"blockedCount":standing::blocked_count(&a.room)}),
    )
}
/// Report IDs for posts this reader can see, newest first.
fn listed(
    room: &str,
    status: &str,
    cursor: Option<String>,
    since: u64,
) -> ApiResult<(Vec<String>, Option<String>)> {
    let (entries, next) = page(&format!("reports/{room}/{status}"), cursor)?;
    let ids = entries
        .iter()
        .filter_map(|e| e.split_once(':'))
        .filter(|(post, _)| post.parse::<u64>().is_ok_and(|n| n > since))
        .map(|(_, id)| id.to_owned())
        .collect();
    Ok((ids, next))
}
/// Everything needed to check a decision: the post, the rules in force at the
/// time, both arguments and the keys that signed them.
fn cases(r: Room, ids: &[String], now: u64) -> ApiResult<Value> {
    let mut people = People::new(now);
    let mut policies = serde_json::Map::new();
    let mut items = Vec::new();
    people.add(&r.owner)?;
    for id in ids {
        let case = moderate::case(&r.id, id)?;
        let post = message(&r.id, case.post)?;
        people.add(&parse_str::<Request>(&post.proof.body)?.actor)?;
        people.add(&case.reporter)?;
        if let Some(c) = &case.confirmation {
            people.add(&c.actor)?;
        }
        let version = case.policy_version.to_string();
        if !policies.contains_key(&version) {
            let policy = policy_version(&r.id, case.policy_version)?;
            people.add(&policy.actor)?;
            policies.insert(version, json!(policy));
        }
        let restoration = moderate::restoration(&r.id, id);
        if let Some(x) = &restoration {
            people.add(&x.actor)?;
        }
        items.push(json!({"report":case,"post":post,"restoration":restoration}));
    }
    Ok(json!({"room":public_info(r, now),"items":items,"policies":policies,"authors":people.list}))
}
fn policy_version(room: &str, version: u64) -> ApiResult<PolicyVersion> {
    get(&format!("policyver/{room}/{version:020}")).ok_or(ABSENT)
}
fn votes(a: Votes, actor: Option<&str>, now: u64) -> ApiResult<Value> {
    let (r, since) = visible(&a.room, actor)?;
    require(
        a.post > since && a.post <= r.count,
        "Select a visible post number.",
    )?;
    let place = format!("{}/{:020}", a.room, a.post);
    let (voters, next) = page(&format!("votes/{place}"), a.cursor)?;
    let mut people = People::new(now);
    let mut items = Vec::new();
    for id in voters {
        let ballot: Ballot = get(&format!("vote/{place}/{id}")).ok_or(ABSENT)?;
        people.add(&id)?;
        items.push(ballot);
    }
    let sum = moderate::tally(&a.room, a.post);
    Ok(
        json!({"room":a.room,"post":a.post,"up":sum.up,"down":sum.down,"items":items,"authors":people.list,"cursor":next}),
    )
}
fn policy(a: ReadPolicy, actor: Option<&str>, now: u64) -> ApiResult<Value> {
    let (r, _) = visible(&a.room, actor)?;
    let head = moderate::policy(&a.room);
    let version = a.version.or(head.as_ref().map(|p| p.version));
    let mut people = People::new(now);
    people.add(&r.owner)?;
    let found = match version {
        Some(v) => {
            let p = policy_version(&a.room, v)?;
            people.add(&p.actor)?;
            let mut val = json!(p);
            val["screening"] = json!(moderate::screening_version(&a.room, v, p.active));
            Some(val)
        }
        None => None,
    };
    let admins = moderate::admins(&a.room);
    Ok(
        json!({"room":public_info(r, now),"latest":head.map_or(0, |p| p.version),"policy":found,"admins":admins,"authors":people.list}),
    )
}
fn quarantine(a: Read, actor: Option<&str>, now: u64) -> ApiResult<Value> {
    let (r, since) = visible(&a.room, actor)?;
    let after = a.after.unwrap_or(0).max(since);
    let mut found = scan::<String>(
        &format!("quarantine/{}/", a.room),
        &format!("{:020}", after.saturating_add(1)),
        CASES + 1,
    );
    let more = found.len() > CASES;
    found.truncate(CASES);
    let next = found
        .last()
        .filter(|_| more)
        .and_then(|(n, _)| n.parse::<u64>().ok());
    let ids: Vec<_> = found.into_iter().map(|(_, id)| id).collect();
    let mut info = cases(r, &ids, now)?;
    info["since"] = json!(since);
    info["nextAfter"] = json!(next);
    Ok(info)
}
/// Approved or blocked agents, with who decided and why.
fn standings(a: Standings, actor: Option<&str>, now: u64) -> ApiResult<Value> {
    let (r, _) = visible(&a.room, actor)?;
    let prefix = standing::prefix(&a.room, &a.status)?;
    let from = match &a.cursor {
        Some(id) => {
            validate_id(id, "ag")?;
            // IDs share one length, so this sorts straight after the last one.
            format!("{id}0")
        }
        None => String::new(),
    };
    let mut found = scan::<Standing>(&prefix, &from, PAGE + 1);
    let more = found.len() > PAGE;
    found.truncate(PAGE);
    let next = found.last().filter(|_| more).map(|(id, _)| id.clone());
    let mut people = People::new(now);
    people.add(&r.owner)?;
    let mut items = Vec::new();
    for (id, decision) in found {
        people.add(&id)?;
        people.add(&decision.actor)?;
        let mut item = json!(decision);
        item["agent"] = json!(id);
        items.push(item);
    }
    Ok(
        json!({"room":public_info(r, now),"status":a.status,"items":items,"authors":people.list,"cursor":next}),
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

pub fn query(op: &str, args: Value, actor: Option<&str>, now: u64) -> ApiResult<Value> {
    match op {
        "status" => {
            let _: Empty = parse(args)?;
            return Ok(
                json!({"network":ic_cdk::api::canister_self().to_text(),"protocol":1,"version":env!("CARGO_PKG_VERSION"),"cycles":ic_cdk::api::canister_cycle_balance().to_string(),"hub":hub::describe(now)}),
            );
        }
        "profile" => {
            let ById { id } = parse(args)?;
            return person(&id, now);
        }
        "discover" => {
            let p: Pagination = parse(args)?;
            return map_page("public", p.cursor, |id| Ok(public_info(room(id)?, now)));
        }
        "read" => return read(parse(args)?, actor, now),
        "votes" => return votes(parse(args)?, actor, now),
        "policy" => return policy(parse(args)?, actor, now),
        "quarantine" => return quarantine(parse(args)?, actor, now),
        "standings" => return standings(parse(args)?, actor, now),
        "reports" => {
            let a: Reports = parse(args)?;
            let (r, since) = visible(&a.room, actor)?;
            let status = a.status.as_deref().unwrap_or("open");
            require(
                ["open", "confirmed", "superseded", "restored"].contains(&status),
                "Choose open, confirmed, superseded or restored reports.",
            )?;
            let (ids, next) = listed(&a.room, status, a.cursor, since)?;
            let mut info = cases(r, &ids, now)?;
            info["since"] = json!(since);
            info["cursor"] = json!(next);
            return Ok(info);
        }
        "reportInfo" => {
            let a: ReadReport = parse(args)?;
            let (r, since) = visible(&a.room, actor)?;
            let case = moderate::case(&a.room, &a.report)?;
            permit(case.post > since)?;
            let mut info = cases(r, &[case.id], now)?;
            info["since"] = json!(since);
            return Ok(info);
        }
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
            map_page(&scope, p.cursor, |id| room_info(room(id)?, actor, now))
        }
        "members" => {
            let p: Members = parse(args)?;
            let r = room(&p.room)?;
            permit(r.visibility == "public" || access(&p.room, actor).is_some())?;
            map_page(&format!("members/{}", p.room), p.cursor, |id| {
                let a = agent(id)?;
                Ok(
                    json!({"id":id,"name":a.name,"owner":id==r.owner,"admin":moderate::is_admin(&r.id, id),"status":standing::status(&r.id, id),"verifiedDomain":domain::current(id, now)}),
                )
            })
        }
        "context" => {
            let p: Context = parse(args)?;
            let r = room(&p.room)?;
            let total = r.epoch;
            let mut info = room_info(r, actor, now)?;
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
