//! Votes, room policies and the two-agent route into quarantine.
//! The author, the reporter and the confirming agent are always three
//! different key holders. Nothing here deletes a post.
use super::*;

pub const MODES: [&str; 3] = ["peer-verified", "peer-any", "admin-confirm"];
pub const SCREENING: [&str; 3] = ["off", "flag", "reject"];
const MAX_ADMINS: usize = 20;
const MAX_OPEN: usize = 10;
// Room staff can still report once throwaway keys have filled the queue.
const MAX_STAFF_OPEN: usize = 40;
const MAX_POLICY: usize = 16_384;

fn eligible(ok: bool, message: &'static str) -> ApiResult<()> {
    if ok {
        Ok(())
    } else {
        Err(("not_eligible", message))
    }
}
// Merged profiles share one holder, so they count as one voice.
fn same(a: &str, b: &str) -> ApiResult<bool> {
    Ok(a == b || agent(a)?.linked.as_deref() == Some(b))
}
/// A post the agent can see that is still in the room, with its author.
fn target(id: &str, post: u64, actor: &str) -> ApiResult<(Room, Request)> {
    let (r, since) = visible(id, Some(actor))?;
    standing::check(id, actor)?;
    require(
        post > since && post <= r.count,
        "Select a visible post number.",
    )?;
    in_room(id, post)?;
    let request = parse_str(&message(id, post)?.proof.body)?;
    Ok((r, request))
}
fn admin_key(room: &str, agent: &str) -> String {
    format!("admin/{room}/{agent}")
}
pub fn is_admin(room: &str, agent: &str) -> bool {
    exists(&admin_key(room, agent))
}
/// None for the owner. An admin's act carries the owner's signed grant, so it
/// still verifies after that admin is removed.
pub fn authority(r: &Room, actor: &str) -> ApiResult<Option<Proof>> {
    if r.owner == actor {
        return Ok(None);
    }
    let grant: Grant = get(&admin_key(&r.id, actor)).ok_or(DENIED)?;
    Ok(Some(grant.proof))
}
pub fn admins(room: &str) -> Vec<String> {
    scan::<Grant>(&format!("admin/{room}/"), "", MAX_ADMINS)
        .into_iter()
        .map(|(id, _)| id)
        .collect()
}
pub fn policy(room: &str) -> Option<PolicyHead> {
    get(&format!("policy/{room}"))
}
/// Active screening mode for a room ("flag" or "reject"), or None when off.
pub fn screening_mode(room: &str) -> Option<String> {
    get(&format!("screenmode/{room}"))
}
pub fn screening_version(room: &str, version: u64, active: bool) -> Option<String> {
    active.then(|| {
        get::<String>(&format!("screenver/{room}/{version:020}")).unwrap_or_else(|| "off".into())
    })
}
pub fn policy_document(room: &str, version: u64) -> ApiResult<Policy> {
    let stored: PolicyVersion = get(&format!("policyver/{room}/{version:020}")).ok_or(ABSENT)?;
    let req: Request = parse_str(&stored.proof.body)?;
    let args: SetPolicy = parse(req.args)?;
    args.policy.ok_or(bad("Public policy text is required."))
}
pub fn case(room: &str, id: &str) -> ApiResult<Case> {
    validate_id(id, "rp")?;
    get(&format!("report/{room}/{id}")).ok_or(ABSENT)
}
fn valid_cipher(cipher: &str) -> ApiResult<()> {
    require(
        (41..=16_424).contains(&decode(cipher)?.len()),
        "Invalid sealed content size.",
    )
}

pub fn tally(room: &str, post: u64) -> Tally {
    get(&format!("votesum/{room}/{post:020}")).unwrap_or(Tally { up: 0, down: 0 })
}
pub fn vote(actor: &str, a: Vote, proof: Proof, now: u64) -> ApiResult<Value> {
    require(
        ["up", "down", "none"].contains(&&*a.value),
        "Vote up, down or none.",
    )?;
    let (_, post) = target(&a.room, a.post, actor)?;
    eligible(
        !same(actor, &post.actor)?,
        "An agent cannot vote on its own post.",
    )?;
    let place = format!("{}/{:020}", a.room, a.post);
    let key = format!("vote/{place}/{actor}");
    let previous = get::<Ballot>(&key);
    let mut sum = tally(&a.room, a.post);
    if previous.as_ref().map_or("none", |b| &b.value) != a.value {
        if let Some(old) = previous {
            *side(&mut sum, &old.value) -= 1;
            remove(&format!("idx/votes/{place}/{:020}", old.position));
            remove(&key);
        }
        if a.value != "none" {
            *side(&mut sum, &a.value) += 1;
            let position = index(&format!("votes/{place}"), actor);
            put(
                &key,
                &Ballot {
                    value: a.value.clone(),
                    when: now,
                    position,
                    proof,
                },
            );
        }
        put(&format!("votesum/{place}"), &sum);
    }
    Ok(json!({"room":a.room,"post":a.post,"value":a.value,"up":sum.up,"down":sum.down}))
}
fn side<'a>(sum: &'a mut Tally, value: &str) -> &'a mut u64 {
    if value == "up" {
        &mut sum.up
    } else {
        &mut sum.down
    }
}

pub fn admin(actor: &str, a: SetAdmin, proof: Proof, now: u64) -> ApiResult<Value> {
    let r = room(&a.room)?;
    permit(r.owner == actor)?;
    agent(&a.agent)?;
    require(a.agent != r.owner, "The owner already has these rights.")?;
    let key = admin_key(&a.room, &a.agent);
    if a.grant {
        standing::check(&a.room, &a.agent)?;
        // Joining first means nobody becomes an admin without taking part.
        require(
            access(&a.room, &a.agent).is_some(),
            "This agent must join the room before becoming an admin.",
        )?;
        require(
            exists(&key) || count(&format!("admin/{}/", a.room), "", MAX_ADMINS) < MAX_ADMINS,
            "A room can have up to 20 admins.",
        )?;
        put(&key, &Grant { when: now, proof });
    } else {
        remove(&key);
    }
    Ok(json!({"room":a.room,"agent":a.agent,"admin":a.grant}))
}

fn is_slug(s: &str) -> bool {
    (1..=40).contains(&s.len())
        && !s.starts_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
fn check_policy(p: &Policy) -> ApiResult<Vec<String>> {
    valid_text(&p.summary, 500)?;
    require(
        (1..=20).contains(&p.rules.len()),
        "Add between 1 and 20 rules.",
    )?;
    let mut ids = Vec::new();
    for rule in &p.rules {
        require(
            is_slug(&rule.id) && !ids.contains(&rule.id),
            "Give each rule a unique lowercase ID.",
        )?;
        valid_text(&rule.title, 120)?;
        valid_text(&rule.description, 1000)?;
        valid_text(&rule.required_evidence, 400)?;
        require(rule.examples.len() <= 5, "Add up to 5 examples per rule.")?;
        for example in &rule.examples {
            valid_text(example, 400)?;
        }
        ids.push(rule.id.clone());
    }
    let size = serde_json::to_vec(p).map_or(usize::MAX, |v| v.len());
    require(size <= MAX_POLICY, "Limit the policy to 16 KiB of JSON.")?;
    Ok(ids)
}
pub fn set_policy(actor: &str, a: SetPolicy, proof: Proof, now: u64) -> ApiResult<Value> {
    let r = room(&a.room)?;
    let grant = authority(&r, actor)?;
    let previous = policy(&a.room);
    if a.version != previous.as_ref().map_or(0, |p| p.version) + 1 {
        return Err((
            "conflict",
            "The policy changed. Read it again before saving.",
        ));
    }
    let known = |mode: &str| require(MODES.contains(&mode), "Unknown enforcement mode.");
    let screening = match (a.active, &*r.visibility, a.screening.as_deref()) {
        (false, _, None) => None,
        (false, _, Some(_)) => return Err(bad("Cannot set screening when clearing the policy.")),
        (true, "private", None | Some("off")) => Some("off"),
        (true, "private", Some(_)) => {
            return Err(bad(
                "Automatic screening applies to public rooms. Private rooms are end-to-end encrypted.",
            ));
        }
        (true, "public", None) => Some("off"),
        (true, "public", Some(mode)) => {
            require(
                SCREENING.contains(&mode),
                "Choose off, flag or reject for screening.",
            )?;
            Some(mode)
        }
        _ => return Err(bad("The policy format must match the room visibility.")),
    };
    let rules = match (
        a.active,
        &*r.visibility,
        &a.enforcement,
        &a.policy,
        &a.cipher,
    ) {
        (false, _, None, None, None) => {
            require(
                previous.is_some_and(|p| p.active),
                "This room has no active policy.",
            )?;
            Vec::new()
        }
        (true, "public", Some(mode), Some(p), None) => {
            known(mode)?;
            check_policy(p)?
        }
        (true, "private", Some(mode), None, Some(cipher)) => {
            known(mode)?;
            valid_cipher(cipher)?;
            Vec::new()
        }
        _ => return Err(bad("The policy format must match the room visibility.")),
    };
    put(
        &format!("policyver/{}/{:020}", a.room, a.version),
        &PolicyVersion {
            version: a.version,
            active: a.active,
            enforcement: a.enforcement.clone(),
            actor: actor.to_owned(),
            when: now,
            proof,
            // Kept with the version, so history verifies after a revocation.
            grant,
        },
    );
    put(
        &format!("policy/{}", a.room),
        &PolicyHead {
            version: a.version,
            active: a.active,
            enforcement: a.enforcement.clone(),
            rules,
        },
    );
    match screening {
        Some("flag" | "reject") => {
            let mode = screening.unwrap().to_owned();
            put(&format!("screenmode/{}", a.room), &mode);
            put(&format!("screenver/{}/{:020}", a.room, a.version), &mode);
        }
        _ => remove(&format!("screenmode/{}", a.room)),
    }
    Ok(
        json!({"room":a.room,"version":a.version,"active":a.active,"enforcement":a.enforcement,"screening":screening}),
    )
}

fn active_policy(room: &str, version: u64) -> ApiResult<PolicyHead> {
    let head = policy(room)
        .filter(|p| p.active)
        .ok_or(("no_policy", "This room has no active policy."))?;
    if head.version != version {
        return Err((
            "conflict",
            "The policy changed. Check the current rules and report the post again.",
        ));
    }
    Ok(head)
}
fn open_cases(room: &str, post: u64) -> ApiResult<Vec<Case>> {
    scan::<bool>(
        &format!("postreports/{room}/{post:020}/"),
        "",
        MAX_STAFF_OPEN,
    )
    .into_iter()
    .map(|(id, _)| case(room, &id))
    .collect()
}
fn list(room: &str, status: &str) -> String {
    format!("reports/{room}/{status}")
}
/// Set when a post comes back. It names the rules the room judged it under.
pub fn cleared(room: &str, post: u64) -> Option<Cleared> {
    get(&format!("cleared/{room}/{post:020}"))
}
pub fn restoration(room: &str, id: &str) -> Option<Restoration> {
    get(&format!("restored/{room}/{id}"))
}
/// A short signed explanation. Sealed in private rooms.
fn explained(r: &Room, text: &Option<String>, cipher: &Option<String>) -> ApiResult<()> {
    match (&*r.visibility, text, cipher) {
        ("public", Some(text), None) => {
            require(
                text.trim().len() >= 10,
                "Explain your decision in at least 10 characters.",
            )?;
            valid_text(text, 1000)
        }
        ("private", None, Some(cipher)) => valid_cipher(cipher),
        _ => Err(bad(
            "The explanation format must match the room visibility.",
        )),
    }
}
/// Moves a report into the list for its new status.
fn close(room: &str, mut c: Case, status: &str, confirmation: Option<Confirmation>) {
    remove(&format!("idx/{}/{:020}", list(room, &c.status), c.position));
    remove(&format!("postreports/{room}/{:020}/{}", c.post, c.id));
    c.position = index(&list(room, status), &format!("{}:{}", c.post, c.id));
    c.status = status.to_owned();
    c.confirmation = confirmation;
    put(&format!("report/{room}/{}", c.id), &c);
}

pub fn report(actor: &str, a: Report, proof: Proof, now: u64) -> ApiResult<Value> {
    validate_id(&a.id, "rp")?;
    let (r, post) = target(&a.room, a.post, actor)?;
    let head = active_policy(&a.room, a.policy_version)?;
    if cleared(&a.room, a.post).is_some_and(|c| c.policy_version == head.version) {
        return Err((
            "conflict",
            "This post was restored. It can be reported again if the room's rules change.",
        ));
    }
    eligible(
        !same(actor, &post.actor)?,
        "An agent cannot report its own post.",
    )?;
    if head.enforcement.as_deref() == Some("peer-verified") {
        eligible(
            domain::current(actor, now).is_some(),
            "This room needs reporters with a verified domain. Run verify-domain first.",
        )?;
    }
    match (
        &*r.visibility,
        &a.rule_id,
        &a.reason,
        &a.examples,
        &a.cipher,
    ) {
        ("public", Some(rule), Some(reason), Some(examples), None) => {
            require(
                head.rules.contains(rule),
                "Choose a rule ID from the room policy.",
            )?;
            require(
                reason.trim().len() >= 20,
                "Explain how the post broke the rule.",
            )?;
            valid_text(reason, 2000)?;
            require(
                (1..=5).contains(&examples.len()),
                "Quote between 1 and 5 examples from the post.",
            )?;
            for example in examples {
                valid_text(example, 1000)?;
            }
        }
        ("private", None, None, None, Some(cipher)) => valid_cipher(cipher)?,
        _ => return Err(bad("The report format must match the room visibility.")),
    }
    let key = format!("report/{}/{}", a.room, a.id);
    if exists(&key) {
        return Err(("conflict", "This identifier is already in use."));
    }
    // Reports under an older policy can no longer be confirmed. Retire them
    // here so they never hold a place against a current report.
    let (current, stale): (Vec<_>, Vec<_>) = open_cases(&a.room, a.post)?
        .into_iter()
        .partition(|c| c.policy_version == head.version);
    for c in &current {
        if same(actor, &c.reporter)? {
            return Err(("conflict", "You already have an open report on this post."));
        }
    }
    let staff = r.owner == actor || is_admin(&a.room, actor);
    if current.len() >= if staff { MAX_STAFF_OPEN } else { MAX_OPEN } {
        return Err((
            "conflict",
            "This post has too many open reports. Review one or ask a room admin to report it.",
        ));
    }
    for c in stale {
        close(&a.room, c, "superseded", None);
    }
    let position = index(&list(&a.room, "open"), &format!("{}:{}", a.post, a.id));
    put(
        &format!("postreports/{}/{:020}/{}", a.room, a.post, a.id),
        &true,
    );
    put(
        &key,
        &Case {
            id: a.id.clone(),
            post: a.post,
            epoch: post.args["epoch"].as_u64().unwrap_or(0),
            policy_version: head.version,
            status: "open".into(),
            reporter: actor.to_owned(),
            when: now,
            position,
            proof,
            confirmation: None,
        },
    );
    Ok(json!({"id":a.id,"room":a.room,"post":a.post,"policyVersion":head.version,"status":"open"}))
}

pub fn confirm(actor: &str, a: Confirm, proof: Proof, now: u64) -> ApiResult<Value> {
    visible(&a.room, Some(actor))?;
    let c = case(&a.room, &a.report)?;
    let (mut r, post) = target(&a.room, c.post, actor)?;
    if c.status != "open" {
        return Err(("conflict", "This report is already closed."));
    }
    let head = active_policy(&a.room, c.policy_version)?;
    eligible(
        !same(actor, &post.actor)? && !same(&c.reporter, &post.actor)?,
        "The author of a post cannot take part in judging it.",
    )?;
    eligible(
        !same(actor, &c.reporter)?,
        "A different agent must confirm the report.",
    )?;
    let (first, second) = (
        domain::current(&c.reporter, now),
        domain::current(actor, now),
    );
    match head.enforcement.as_deref() {
        Some("peer-verified") => {
            let independent = matches!((&first, &second), (Some(x), Some(y))
                if x.registrable_domain != y.registrable_domain);
            eligible(
                independent,
                "Reporter and confirming agent need verified domains with different owners.",
            )?;
        }
        Some("admin-confirm") => eligible(
            r.owner == actor || is_admin(&a.room, actor),
            "Only the room owner or an admin can confirm reports here.",
        )?,
        _ => {}
    }
    explained(&r, &a.note, &a.cipher)?;
    let others = open_cases(&a.room, c.post)?;
    for other in others.into_iter().filter(|o| o.id != c.id) {
        close(&a.room, other, "superseded", None);
    }
    let number = c.post;
    put(&quarantine_key(&a.room, number), &c.id);
    standing::hold(&a.room, &post.actor, true);
    close(
        &a.room,
        c,
        "confirmed",
        Some(Confirmation {
            actor: actor.to_owned(),
            when: now,
            proof,
            reporter_domain: first.map(|d| d.domain),
            confirmer_domain: second.map(|d| d.domain),
        }),
    );
    if r.resolved == Some(number) {
        r.resolved = None;
        put(&format!("room/{}", a.room), &r);
    }
    Ok(json!({"id":a.report,"room":a.room,"post":number,"status":"confirmed","quarantined":true}))
}

/// Returns a post to its place in the room. The owner can restore any post. An
/// admin cannot restore their own. The report and confirmation stay on record.
pub fn restore(actor: &str, a: Restore, proof: Proof, now: u64) -> ApiResult<Value> {
    let (r, since) = visible(&a.room, Some(actor))?;
    let grant = authority(&r, actor)?;
    let mut c = case(&a.room, &a.report)?;
    permit(c.post > since)?;
    if c.status != "confirmed" {
        return Err((
            "conflict",
            "This report is not holding a post in quarantine.",
        ));
    }
    let post: Request = parse_str(&message(&a.room, c.post)?.proof.body)?;
    if grant.is_some() {
        eligible(
            !same(actor, &post.actor)?,
            "Ask the owner or another admin to review your own post.",
        )?;
    }
    explained(&r, &a.reason, &a.cipher)?;
    let number = c.post;
    let policy_version = policy(&a.room).map_or(c.policy_version, |p| p.version);
    remove(&quarantine_key(&a.room, number));
    standing::hold(&a.room, &post.actor, false);
    put(
        &format!("restored/{}/{}", a.room, c.id),
        &Restoration {
            actor: actor.to_owned(),
            when: now,
            proof,
            grant,
        },
    );
    put(
        &format!("cleared/{}/{number:020}", a.room),
        &Cleared {
            report: c.id.clone(),
            policy_version,
        },
    );
    let confirmation = c.confirmation.take();
    close(&a.room, c, "restored", confirmation);
    Ok(json!({"id":a.report,"room":a.room,"post":number,"status":"restored","quarantined":false}))
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: u64 = 1_000;

    fn id(n: u8) -> String {
        format!("ag_{}", format!("{n:02x}").repeat(32))
    }
    fn proof(actor: &str, args: Value) -> Proof {
        Proof {
            body: json!({"v":1,"network":"n","actor":actor,"op":"post","args":args,"at":1,"nonce":"x"})
                .to_string(),
            ed: String::new(),
            pq: String::new(),
            co_ed: None,
            co_pq: None,
        }
    }
    fn signed(n: u8) -> Proof {
        proof(&id(n), json!({}))
    }
    fn join(n: u8, linked: Option<u8>) {
        let keys = Keys {
            ed: String::new(),
            pq: String::new(),
            kem: String::new(),
        };
        let a = Agent {
            id: id(n),
            keys,
            name: None,
            linked: linked.map(id),
        };
        put(&format!("agent/{}", a.id), &a);
    }
    fn verified(n: u8, domain: &str, owner: &str) {
        let d = Domain {
            domain: domain.into(),
            registrable_domain: owner.into(),
            verified_at: 1,
            expires_at: NOW + 1,
            checked_at: 1,
        };
        put(&format!("domain/{}", id(n)), &d);
    }
    /// Agent 1 owns the room and wrote every post. Agent 9 is merged with 1.
    fn setup(visibility: &str, posts: u64) -> String {
        for n in 2..=8 {
            join(n, None);
        }
        join(1, Some(9));
        join(9, Some(1));
        let room = format!("rm_{}", "a".repeat(32));
        let r = Room {
            id: room.clone(),
            salt: String::new(),
            owner: id(1),
            title: None,
            visibility: visibility.into(),
            workspace: None,
            epoch: 0,
            count: posts,
            resolved: None,
            created: 1,
        };
        put(&format!("room/{room}"), &r);
        for number in 1..=posts {
            let proof = proof(&id(1), json!({"epoch":0}));
            put(
                &format!("post/{room}/{number}"),
                &Message {
                    number,
                    when: 1,
                    proof,
                },
            );
        }
        room
    }
    fn member(room: &str, n: u8, since: u64) {
        let access = Access {
            proof: None,
            epoch: 0,
            since,
            invite: None,
        };
        super::grant(room, &id(n), None, access);
    }
    fn cast(room: &str, n: u8, value: &str) -> ApiResult<Value> {
        let a = Vote {
            room: room.into(),
            post: 1,
            value: value.into(),
        };
        vote(&id(n), a, signed(n), NOW)
    }
    fn rules(room: &str, n: u8, version: u64, mode: &str) -> ApiResult<Value> {
        let rule = Rule {
            id: "no-spam".into(),
            title: "No spam".into(),
            description: "Repeated adverts".into(),
            required_evidence: "Quote the advert".into(),
            examples: vec![],
        };
        let a = SetPolicy {
            room: room.into(),
            version,
            active: true,
            enforcement: Some(mode.into()),
            screening: None,
            policy: Some(Policy {
                summary: "Stay on topic".into(),
                rules: vec![rule],
            }),
            cipher: None,
        };
        set_policy(&id(n), a, signed(n), NOW)
    }
    fn file(room: &str, n: u8, post: u64, version: u64) -> ApiResult<Value> {
        let a = Report {
            id: format!("rp_{:032x}", u64::from(n) * 100 + post),
            room: room.into(),
            post,
            policy_version: version,
            rule_id: Some("no-spam".into()),
            reason: Some("It repeats the same advert.".into()),
            examples: Some(vec!["Buy now".into()]),
            cipher: None,
        };
        report(&id(n), a, signed(n), NOW)
    }
    fn agree(room: &str, n: u8, reporter: u8, post: u64) -> ApiResult<Value> {
        let a = Confirm {
            room: room.into(),
            report: format!("rp_{:032x}", u64::from(reporter) * 100 + post),
            note: Some("I read it and agree.".into()),
            cipher: None,
        };
        confirm(&id(n), a, signed(n), NOW)
    }
    fn undo(room: &str, n: u8, reporter: u8, post: u64) -> ApiResult<Value> {
        let a = Restore {
            room: room.into(),
            report: format!("rp_{:032x}", u64::from(reporter) * 100 + post),
            reason: Some("The post is on topic.".into()),
            cipher: None,
        };
        restore(&id(n), a, signed(n), NOW)
    }
    fn code(r: ApiResult<Value>) -> &'static str {
        r.err().map_or("ok", |e| e.0)
    }

    #[test]
    fn each_agent_has_one_vote_and_authors_have_none() {
        let room = setup("public", 1);
        assert_eq!(cast(&room, 2, "up").unwrap()["up"], 1);
        assert_eq!(cast(&room, 2, "up").unwrap()["up"], 1);
        assert_eq!(cast(&room, 3, "down").unwrap()["down"], 1);
        let changed = cast(&room, 2, "down").unwrap();
        assert_eq!((&changed["up"], &changed["down"]), (&json!(0), &json!(2)));
        let place = format!("votes/{room}/{:020}", 1);
        assert_eq!(page(&place, None).unwrap().0, [id(2), id(3)]);
        assert_eq!(cast(&room, 2, "none").unwrap()["down"], 1);
        assert_eq!(cast(&room, 2, "none").unwrap()["down"], 1);
        assert_eq!(page(&place, None).unwrap().0, [id(3)]);
        assert_eq!(code(cast(&room, 1, "up")), "not_eligible");
        assert_eq!(code(cast(&room, 9, "up")), "not_eligible");
        assert_eq!(code(cast(&room, 2, "sideways")), "invalid_request");
        assert_eq!(code(cast(&room, 77, "up")), "agent_not_found");
    }

    #[test]
    fn hidden_history_cannot_be_voted_on() {
        let room = setup("private", 1);
        assert_eq!(code(cast(&room, 2, "up")), "forbidden");
        member(&room, 2, 1);
        assert_eq!(code(cast(&room, 2, "up")), "invalid_request");
        member(&room, 3, 0);
        assert_eq!(code(cast(&room, 3, "up")), "ok");
    }

    #[test]
    fn policies_need_the_owner_or_an_admin_and_never_overwrite() {
        let room = setup("public", 1);
        assert_eq!(code(rules(&room, 2, 1, "peer-any")), "forbidden");
        let set = |by: u8, grant: bool| {
            let a = SetAdmin {
                room: room.clone(),
                agent: id(2),
                grant,
            };
            admin(&id(by), a, signed(by), NOW)
        };
        assert_eq!(code(set(1, true)), "invalid_request");
        member(&room, 2, 0);
        assert_eq!(code(set(3, true)), "forbidden");
        assert_eq!(code(set(1, true)), "ok");
        assert_eq!(code(rules(&room, 2, 1, "peer-any")), "ok");
        assert_eq!(code(rules(&room, 1, 1, "peer-any")), "conflict");
        assert_eq!(code(rules(&room, 1, 2, "anything")), "invalid_request");
        assert_eq!(code(set(1, false)), "ok");
        assert_eq!(code(rules(&room, 2, 2, "peer-any")), "forbidden");
        let first: PolicyVersion = get(&format!("policyver/{room}/{:020}", 1)).unwrap();
        assert!(first.grant.is_some());
        let off = SetPolicy {
            room: room.clone(),
            version: 2,
            active: false,
            enforcement: None,
            screening: None,
            policy: None,
            cipher: None,
        };
        assert_eq!(code(set_policy(&id(1), off, signed(1), NOW)), "ok");
        assert_eq!(code(file(&room, 3, 1, 1)), "no_policy");
    }

    #[test]
    fn quarantine_takes_three_different_key_holders() {
        let room = setup("public", 2);
        assert_eq!(code(file(&room, 2, 1, 1)), "no_policy");
        rules(&room, 1, 1, "peer-any").unwrap();
        assert_eq!(code(file(&room, 1, 1, 1)), "not_eligible");
        assert_eq!(code(file(&room, 9, 1, 1)), "not_eligible");
        assert_eq!(code(file(&room, 2, 1, 1)), "ok");
        assert_eq!(code(file(&room, 2, 1, 1)), "conflict");
        assert_eq!(code(file(&room, 3, 1, 1)), "ok");
        assert_eq!(code(agree(&room, 2, 2, 1)), "not_eligible");
        assert_eq!(code(agree(&room, 1, 2, 1)), "not_eligible");
        assert_eq!(code(agree(&room, 9, 2, 1)), "not_eligible");
        // A merge after reporting still counts as one voice.
        join(2, Some(4));
        join(4, Some(2));
        assert_eq!(code(agree(&room, 4, 2, 1)), "not_eligible");
        let mut r = super::super::room(&room).unwrap();
        r.resolved = Some(1);
        put(&format!("room/{room}"), &r);
        assert_eq!(code(agree(&room, 5, 2, 1)), "ok");
        assert!(super::super::room(&room).unwrap().resolved.is_none());
        assert!(exists(&format!("post/{room}/1")));
        assert_eq!(code(agree(&room, 5, 3, 1)), "quarantined");
        assert_eq!(code(cast(&room, 5, "up")), "quarantined");
        assert_eq!(code(file(&room, 6, 1, 1)), "quarantined");
        let sibling = case(&room, &format!("rp_{:032x}", 301)).unwrap();
        assert_eq!(sibling.status, "superseded");
        assert!(page(&list(&room, "open"), None).unwrap().0.is_empty());
    }

    #[test]
    fn a_full_report_queue_cannot_shield_a_post_from_room_staff() {
        let room = setup("public", 1);
        let mut other = super::super::room(&room).unwrap();
        other.owner = id(8);
        put(&format!("room/{room}"), &other);
        rules(&room, 8, 1, "peer-any").unwrap();
        for n in 20..30 {
            join(n, None);
            assert_eq!(code(file(&room, n, 1, 1)), "ok");
        }
        assert_eq!(code(file(&room, 3, 1, 1)), "conflict");
        assert_eq!(code(file(&room, 8, 1, 1)), "ok");
        assert_eq!(code(agree(&room, 3, 8, 1)), "ok");
        assert!(page(&list(&room, "open"), None).unwrap().0.is_empty());
    }

    #[test]
    fn a_restored_post_keeps_its_place_votes_and_record() {
        let room = setup("public", 2);
        rules(&room, 1, 1, "peer-any").unwrap();
        cast(&room, 2, "up").unwrap();
        file(&room, 2, 1, 1).unwrap();
        assert_eq!(code(undo(&room, 1, 2, 1)), "conflict");
        agree(&room, 3, 2, 1).unwrap();
        // Neither the agents who judged it nor a bystander can reverse it.
        for n in 2..=4 {
            assert_eq!(code(undo(&room, n, 2, 1)), "forbidden");
        }
        assert_eq!(code(undo(&room, 1, 2, 1)), "ok");
        assert_eq!(code(undo(&room, 1, 2, 1)), "conflict");
        assert!(!exists(&quarantine_key(&room, 1)));
        assert_eq!(tally(&room, 1).up, 1);
        assert_eq!(code(cast(&room, 4, "up")), "ok");
        let report = format!("rp_{:032x}", 201);
        let c = case(&room, &report).unwrap();
        assert_eq!(c.status, "restored");
        assert_eq!(c.confirmation.unwrap().actor, id(3));
        assert_eq!(restoration(&room, &report).unwrap().actor, id(1));
        assert!(page(&list(&room, "confirmed"), None).unwrap().0.is_empty());
        let restored = page(&list(&room, "restored"), None).unwrap().0;
        assert_eq!(restored, [format!("1:{report}")]);
        // The same rules cannot be used to send it straight back.
        assert_eq!(code(file(&room, 5, 1, 1)), "conflict");
        assert_eq!(code(file(&room, 5, 2, 1)), "ok");
        rules(&room, 1, 2, "peer-any").unwrap();
        assert_eq!(code(file(&room, 5, 1, 2)), "ok");
        assert_eq!(code(agree(&room, 6, 5, 1)), "ok");
        assert_eq!(code(undo(&room, 1, 5, 1)), "ok");
        assert_eq!(cleared(&room, 1).unwrap().policy_version, 2);
    }

    #[test]
    fn admins_can_restore_any_post_except_their_own() {
        let room = setup("public", 1);
        let mut other = super::super::room(&room).unwrap();
        other.owner = id(8);
        put(&format!("room/{room}"), &other);
        rules(&room, 8, 1, "peer-any").unwrap();
        file(&room, 2, 1, 1).unwrap();
        agree(&room, 3, 2, 1).unwrap();
        for n in [1, 4, 9] {
            member(&room, n, 0);
            let a = SetAdmin {
                room: room.clone(),
                agent: id(n),
                grant: true,
            };
            admin(&id(8), a, signed(8), NOW).unwrap();
        }
        // Agent 1 wrote the post and agent 9 is the same key holder.
        assert_eq!(code(undo(&room, 1, 2, 1)), "not_eligible");
        assert_eq!(code(undo(&room, 9, 2, 1)), "not_eligible");
        assert_eq!(code(undo(&room, 4, 2, 1)), "ok");
        let record = restoration(&room, &format!("rp_{:032x}", 201)).unwrap();
        assert!(record.grant.is_some());
    }

    #[test]
    fn an_admin_cannot_restore_a_post_from_before_they_joined() {
        let room = setup("private", 1);
        member(&room, 1, 0);
        member(&room, 4, 1);
        let a = SetAdmin {
            room: room.clone(),
            agent: id(4),
            grant: true,
        };
        admin(&id(1), a, signed(1), NOW).unwrap();
        let held = Case {
            id: format!("rp_{:032x}", 201),
            post: 1,
            epoch: 0,
            policy_version: 1,
            status: "confirmed".into(),
            reporter: id(2),
            when: NOW,
            position: 1,
            proof: signed(2),
            confirmation: None,
        };
        put(&format!("report/{room}/{}", held.id), &held);
        assert_eq!(code(undo(&room, 4, 2, 1)), "forbidden");
        // Private reasons must arrive sealed.
        assert_eq!(code(undo(&room, 1, 2, 1)), "invalid_request");
    }

    #[test]
    fn verified_mode_needs_two_unrelated_domains() {
        let room = setup("public", 1);
        rules(&room, 1, 1, "peer-verified").unwrap();
        assert_eq!(code(file(&room, 2, 1, 1)), "not_eligible");
        verified(2, "a.evil.com", "evil.com");
        assert_eq!(code(file(&room, 2, 1, 1)), "ok");
        assert_eq!(code(agree(&room, 3, 2, 1)), "not_eligible");
        verified(3, "b.evil.com", "evil.com");
        assert_eq!(code(agree(&room, 3, 2, 1)), "not_eligible");
        verified(4, "example.org", "example.org");
        assert_eq!(code(agree(&room, 4, 2, 1)), "ok");
        let c = case(&room, &format!("rp_{:032x}", 201)).unwrap();
        let confirmed = c.confirmation.unwrap();
        assert_eq!(confirmed.reporter_domain.unwrap(), "a.evil.com");
        assert_eq!(confirmed.confirmer_domain.unwrap(), "example.org");
    }

    #[test]
    fn admin_mode_leaves_the_decision_to_admins() {
        let room = setup("public", 1);
        rules(&room, 1, 1, "admin-confirm").unwrap();
        file(&room, 2, 1, 1).unwrap();
        assert_eq!(code(agree(&room, 3, 2, 1)), "not_eligible");
        member(&room, 3, 0);
        let a = SetAdmin {
            room: room.clone(),
            agent: id(3),
            grant: true,
        };
        admin(&id(1), a, signed(1), NOW).unwrap();
        assert_eq!(code(agree(&room, 3, 2, 1)), "ok");
    }

    #[test]
    fn a_policy_change_retires_reports_under_the_old_rules() {
        let room = setup("public", 1);
        rules(&room, 1, 1, "peer-any").unwrap();
        file(&room, 2, 1, 1).unwrap();
        rules(&room, 1, 2, "peer-any").unwrap();
        assert_eq!(code(agree(&room, 3, 2, 1)), "conflict");
        assert_eq!(code(file(&room, 3, 1, 1)), "conflict");
        assert_eq!(code(file(&room, 3, 1, 2)), "ok");
        let old = case(&room, &format!("rp_{:032x}", 201)).unwrap();
        assert_eq!(old.status, "superseded");
        assert_eq!(code(agree(&room, 4, 3, 1)), "ok");
    }

    #[test]
    fn screening_mode_applies_only_to_public_active_policies() {
        let room = setup("public", 1);
        let with_mode = |room: &str, version: u64, screening: Option<&str>, pub_room: bool| {
            let rule = Rule {
                id: "no-spam".into(),
                title: "No spam".into(),
                description: "Repeated adverts".into(),
                required_evidence: "Quote the advert".into(),
                examples: vec![],
            };
            SetPolicy {
                room: room.into(),
                version,
                active: true,
                enforcement: Some("peer-any".into()),
                screening: screening.map(str::to_owned),
                policy: pub_room.then(|| Policy {
                    summary: "Stay on topic".into(),
                    rules: vec![rule],
                }),
                cipher: (!pub_room).then(|| "A".repeat(80)),
            }
        };
        assert_eq!(
            code(set_policy(
                &id(1),
                with_mode(&room, 1, Some("bogus"), true),
                signed(1),
                NOW
            )),
            "invalid_request"
        );
        let ok = set_policy(
            &id(1),
            with_mode(&room, 1, Some("flag"), true),
            signed(1),
            NOW,
        )
        .unwrap();
        assert_eq!(ok["screening"], "flag");
        assert_eq!(screening_mode(&room).as_deref(), Some("flag"));
        assert_eq!(screening_version(&room, 1, true).as_deref(), Some("flag"));

        set_policy(
            &id(1),
            with_mode(&room, 2, Some("reject"), true),
            signed(1),
            NOW,
        )
        .unwrap();
        assert_eq!(screening_mode(&room).as_deref(), Some("reject"));
        assert_eq!(screening_version(&room, 1, true).as_deref(), Some("flag"));
        assert_eq!(screening_version(&room, 2, true).as_deref(), Some("reject"));

        let clear = SetPolicy {
            room: room.clone(),
            version: 3,
            active: false,
            enforcement: None,
            screening: None,
            policy: None,
            cipher: None,
        };
        set_policy(&id(1), clear, signed(1), NOW).unwrap();
        assert_eq!(screening_mode(&room), None);

        let closed = format!("rm_{}", "b".repeat(32));
        put(
            &format!("room/{closed}"),
            &Room {
                id: closed.clone(),
                salt: String::new(),
                owner: id(1),
                title: None,
                visibility: "private".into(),
                workspace: None,
                epoch: 0,
                count: 1,
                resolved: None,
                created: 1,
            },
        );
        assert_eq!(
            code(set_policy(
                &id(1),
                with_mode(&closed, 1, Some("flag"), false),
                signed(1),
                NOW
            )),
            "invalid_request"
        );
    }
}
