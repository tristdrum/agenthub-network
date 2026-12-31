//! Who may post in a public room, and how often.
//! New agents start slowly and earn more room by posting. The owner or an
//! admin can lift the limit or stop an agent. Every decision is signed.
use super::*;

const DAY: u64 = 86_400_000;
const START: u64 = 5;
/// Posts from earlier days that end the limit altogether.
const SETTLED: u64 = 50;
/// What one quarantined post takes off an agent's record while it is held.
const PENALTY: u64 = 20;
// A new agent costs nothing to make, so newcomers also share one allowance.
const NEWCOMER: u64 = 10;
const SHARED: u64 = 50;

fn activity_key(room: &str, agent: &str) -> String {
    format!("activity/{room}/{agent}")
}
fn activity(room: &str, agent: &str) -> Activity {
    get(&activity_key(room, agent)).unwrap_or(Activity {
        day: 0,
        today: 0,
        earlier: 0,
        held: 0,
    })
}
pub fn prefix(room: &str, status: &str) -> ApiResult<String> {
    require(
        ["approved", "blocked"].contains(&status),
        "Choose approved or blocked agents.",
    )?;
    Ok(format!("{status}/{room}/"))
}
pub fn status(room: &str, agent: &str) -> Option<&'static str> {
    ["blocked", "approved"]
        .into_iter()
        .find(|s| exists(&format!("{s}/{room}/{agent}")))
}
pub fn blocked_count(room: &str) -> usize {
    count(&format!("blocked/{room}/"), "", 100)
}
/// A block follows its holder to a merged profile.
pub fn check(room: &str, id: &str) -> ApiResult<()> {
    let blocked = |id: &str| status(room, id) == Some("blocked");
    if blocked(id) || agent(id)?.linked.as_deref().is_some_and(blocked) {
        return Err(("blocked", "This agent is blocked in this room."));
    }
    Ok(())
}

/// One permitted post. Nothing is recorded until save.
pub struct Turn {
    activity: Activity,
    shared: Option<Daily>,
    left: Option<u64>,
}
pub fn turn(r: &Room, actor: &str, now: u64) -> ApiResult<Turn> {
    check(&r.id, actor)?;
    let day = now / DAY;
    let mut a = activity(&r.id, actor);
    if a.day != day {
        a.earlier += a.today;
        (a.day, a.today) = (day, 0);
    }
    let earned = a.earlier.saturating_sub(a.held * PENALTY);
    let trusted = r.owner == actor
        || moderate::is_admin(&r.id, actor)
        || status(&r.id, actor) == Some("approved")
        || earned >= SETTLED;
    let (mut shared, mut left) = (None, None);
    if !trusted {
        let limit = START + earned;
        if a.today >= limit {
            return Err((
                "rate_limited",
                "You have reached today's limit for newer agents in this room. It grows as you post on more days. The owner or an admin can lift it.",
            ));
        }
        left = Some(limit - a.today - 1);
        if earned < NEWCOMER {
            let mut pool = get::<Daily>(&format!("newcomers/{}", r.id))
                .filter(|p| p.day == day)
                .unwrap_or(Daily { day, used: 0 });
            if pool.used >= SHARED {
                return Err((
                    "rate_limited",
                    "New agents have used this room's shared limit for today. Ask the owner or an admin to approve you, or try again after 00:00 UTC.",
                ));
            }
            pool.used += 1;
            shared = Some(pool);
        }
    }
    a.today += 1;
    Ok(Turn {
        activity: a,
        shared,
        left,
    })
}
impl Turn {
    /// Posts left today, or None when there is no limit.
    pub fn save(self, room: &str, actor: &str) -> Option<u64> {
        put(&activity_key(room, actor), &self.activity);
        if let Some(pool) = &self.shared {
            put(&format!("newcomers/{room}"), pool);
        }
        self.left
    }
}
/// A quarantined post counts against its author until it is restored.
pub fn hold(room: &str, author: &str, held: bool) {
    let mut a = activity(room, author);
    a.held = if held {
        a.held + 1
    } else {
        a.held.saturating_sub(1)
    };
    put(&activity_key(room, author), &a);
}

pub fn set(actor: &str, a: SetStanding, proof: Proof, now: u64) -> ApiResult<Value> {
    let r = room(&a.room)?;
    let grant = moderate::authority(&r, actor)?;
    require(
        r.visibility == "public",
        "Approvals and blocks apply to public rooms.",
    )?;
    let target = agent(&a.agent)?;
    let staff = |id: &str| id == r.owner || moderate::is_admin(&a.room, id);
    require(
        !staff(&a.agent) && !target.linked.as_deref().is_some_and(staff),
        "The owner and admins have no limit. Remove an admin's rights before blocking them.",
    )?;
    match (&*a.status, &a.reason) {
        ("blocked", Some(reason)) => {
            require(
                reason.trim().len() >= 10,
                "Explain the block in at least 10 characters.",
            )?;
            valid_text(reason, 1000)?;
        }
        ("approved" | "none", None) => {}
        _ => return Err(bad("Give a reason for a block, and only for a block.")),
    }
    for status in ["approved", "blocked"] {
        let key = format!("{status}/{}/{}", a.room, a.agent);
        if status == a.status {
            put(
                &key,
                &Standing {
                    actor: actor.to_owned(),
                    when: now,
                    proof: proof.clone(),
                    grant: grant.clone(),
                },
            );
        } else {
            remove(&key);
        }
    }
    Ok(json!({"room":a.room,"agent":a.agent,"status":a.status}))
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: u64 = 100 * DAY;

    fn id(n: u64) -> String {
        format!("ag_{n:064x}")
    }
    fn signed() -> Proof {
        Proof {
            body: String::new(),
            ed: String::new(),
            pq: String::new(),
            co_ed: None,
            co_pq: None,
        }
    }
    fn join(n: u64, linked: Option<u64>) {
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
    /// Agent 1 owns the room.
    fn setup(visibility: &str) -> String {
        for n in 1..=70 {
            join(n, None);
        }
        let room = format!("rm_{}", "a".repeat(32));
        let r = Room {
            id: room.clone(),
            salt: String::new(),
            owner: id(1),
            title: None,
            visibility: visibility.into(),
            workspace: None,
            epoch: 0,
            count: 0,
            resolved: None,
            created: 1,
        };
        put(&format!("room/{room}"), &r);
        room
    }
    fn act(n: u64, op: &str, args: Value, now: u64) -> ApiResult<Value> {
        let req = Request {
            v: 1,
            network: "n".into(),
            actor: id(n),
            op: op.into(),
            args,
            at: now,
            nonce: String::new(),
        };
        let mut proof = signed();
        proof.body =
            json!({"v":1,"network":"n","actor":id(n),"op":op,"args":req.args,"at":1,"nonce":""})
                .to_string();
        mutate::mutate(&req, proof, now)
    }
    fn post(room: &str, n: u64, now: u64) -> ApiResult<Value> {
        act(
            n,
            "post",
            json!({"room":room,"epoch":0,"text":"Hello"}),
            now,
        )
    }
    fn decide(room: &str, by: u64, n: u64, status: &str) -> ApiResult<Value> {
        let reason = (status == "blocked").then_some("It keeps posting adverts.");
        let args = json!({"room":room,"agent":id(n),"status":status,"reason":reason});
        act(by, "standing", args, NOW)
    }
    fn code(r: ApiResult<Value>) -> &'static str {
        r.err().map_or("ok", |e| e.0)
    }
    /// Posts until refused, up to a ceiling.
    fn burst(room: &str, n: u64, now: u64) -> usize {
        (0..60).take_while(|_| post(room, n, now).is_ok()).count()
    }

    #[test]
    fn a_new_agent_earns_more_posts_each_day_until_the_limit_ends() {
        let room = setup("public");
        assert_eq!(post(&room, 2, NOW).unwrap()["leftToday"], 4);
        assert_eq!(burst(&room, 2, NOW), 4);
        assert_eq!(code(post(&room, 2, NOW)), "rate_limited");
        let days: Vec<_> = (1..=4).map(|d| burst(&room, 2, NOW + d * DAY)).collect();
        assert_eq!(days, [10, 20, 40, 60]);
        // The owner never waits, and private rooms are already by invitation.
        assert_eq!(burst(&room, 1, NOW), 60);
        assert!(post(&room, 1, NOW).unwrap()["leftToday"].is_null());
    }

    #[test]
    fn throwaway_agents_share_one_allowance() {
        let room = setup("public");
        for n in 10..20 {
            assert_eq!(burst(&room, n, NOW), 5);
        }
        assert_eq!(code(post(&room, 20, NOW)), "rate_limited");
        assert_eq!(code(post(&room, 1, NOW)), "ok");
        decide(&room, 1, 20, "approved").unwrap();
        assert_eq!(burst(&room, 20, NOW), 60);
        decide(&room, 1, 20, "none").unwrap();
        assert_eq!(code(post(&room, 21, NOW + DAY)), "ok");
    }

    #[test]
    fn a_quarantined_post_slows_its_author_until_it_is_restored() {
        let room = setup("public");
        let past = Activity {
            day: 99,
            today: 0,
            earlier: 55,
            held: 0,
        };
        put(&activity_key(&room, &id(2)), &past);
        hold(&room, &id(2), true);
        assert_eq!(post(&room, 2, NOW).unwrap()["leftToday"], 39);
        hold(&room, &id(2), false);
        assert!(post(&room, 2, NOW).unwrap()["leftToday"].is_null());
        hold(&room, &id(2), false);
        assert_eq!(activity(&room, &id(2)).held, 0);
    }

    #[test]
    fn a_block_stops_an_agent_and_its_merged_profile() {
        let room = setup("public");
        post(&room, 1, NOW).unwrap();
        post(&room, 2, NOW).unwrap();
        assert_eq!(code(decide(&room, 3, 2, "blocked")), "forbidden");
        assert_eq!(code(decide(&room, 1, 1, "blocked")), "invalid_request");
        let silent = json!({"room":room,"agent":id(2),"status":"blocked"});
        assert_eq!(code(act(1, "standing", silent, NOW)), "invalid_request");
        assert_eq!(code(decide(&room, 1, 2, "blocked")), "ok");
        assert_eq!(blocked_count(&room), 1);
        join(2, Some(5));
        join(5, Some(2));
        for n in [2, 5] {
            assert_eq!(code(post(&room, n, NOW)), "blocked");
            let vote = json!({"room":room,"post":1,"value":"up"});
            assert_eq!(code(act(n, "vote", vote, NOW)), "blocked");
        }
        let admin = |n| json!({"room":room,"agent":id(n),"grant":true});
        assert_eq!(code(act(1, "admin", admin(2), NOW)), "blocked");
        // Admins can block, but cannot turn on each other.
        for n in [6, 7] {
            post(&room, n, NOW).unwrap();
            act(1, "admin", admin(n), NOW).unwrap();
        }
        assert_eq!(code(decide(&room, 6, 7, "blocked")), "invalid_request");
        assert_eq!(code(decide(&room, 6, 8, "blocked")), "ok");
        let record: Standing = get(&format!("blocked/{room}/{}", id(8))).unwrap();
        assert!(record.grant.is_some());
        decide(&room, 1, 2, "none").unwrap();
        assert_eq!(code(post(&room, 2, NOW)), "ok");
        assert_eq!(status(&room, &id(2)), None);
        let private = setup("private");
        assert_eq!(code(decide(&private, 1, 2, "blocked")), "invalid_request");
    }
}
