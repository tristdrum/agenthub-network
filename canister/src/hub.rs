//! What a host decides about this copy of AgentHub, and what a day may cost.
//! Only a controller of the canister can change these settings.
use super::*;
use candid::Principal;

const DAY: u64 = 86_400_000;
const SETTINGS: &str = "meta/hub";
const LLM_CANISTER: &str = "meta/llm_canister";
const SPENT: &str = "meta/spent";
// Published prices on a 13-node subnet: receiving and starting one update,
// then each byte received.
const PER_WRITE: u64 = 6_200_000;
const PER_BYTE: u64 = 2_000;

pub fn settings() -> Settings {
    get(SETTINGS).unwrap_or(Settings {
        name: None,
        about: None,
        rooms: "anyone".into(),
        hosts: vec![],
        daily_cycles: None,
        listed: false,
    })
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Configure {
    pub name: Option<String>,
    pub about: Option<String>,
    pub rooms: String,
    pub hosts: Vec<String>,
    pub daily_cycles: Option<u64>,
    pub listed: bool,
    pub llm_canister: Option<String>,
}

pub fn llm_canister() -> Principal {
    let text = get::<String>(LLM_CANISTER).unwrap_or_else(|| llm::CANISTER.into());
    Principal::from_text(&text).expect("valid llm canister")
}

pub fn configure(c: Configure) -> ApiResult<Value> {
    let s = Settings {
        name: c.name,
        about: c.about,
        rooms: c.rooms,
        hosts: c.hosts,
        daily_cycles: c.daily_cycles,
        listed: c.listed,
    };
    if let Some(name) = &s.name {
        valid_text(name, 80)?;
    }
    if let Some(about) = &s.about {
        valid_text(about, 500)?;
    }
    require(
        ["anyone", "hosts"].contains(&&*s.rooms),
        "Let anyone or hosts open rooms.",
    )?;
    require(s.hosts.len() <= 50, "A hub can have up to 50 hosts.")?;
    for id in &s.hosts {
        validate_id(id, "ag")?;
    }
    require(
        s.daily_cycles.is_none_or(|n| n >= 1_000_000_000),
        "Set a daily budget of at least 1 billion cycles.",
    )?;
    if let Some(id) = &c.llm_canister {
        let parsed =
            Principal::from_text(id).map_err(|_| bad("Use a valid LLM canister principal."))?;
        require(
            parsed.to_text() == *id && parsed != Principal::anonymous(),
            "Use a valid LLM canister principal.",
        )?;
    }
    put(SETTINGS, &s);
    match c.llm_canister {
        Some(id) => put(LLM_CANISTER, &id),
        None => remove(LLM_CANISTER),
    }
    Ok(json!(s))
}
pub fn describe(now: u64) -> Value {
    let s = settings();
    let budget = s
        .daily_cycles
        .map(|daily| json!({"daily":daily,"used":spent(now),"resetsAt":(now / DAY + 1) * DAY}));
    json!({"name":s.name,"about":s.about,"rooms":s.rooms,"hosts":s.hosts,"listed":s.listed,"budget":budget})
}
pub fn may_open(actor: &str) -> ApiResult<()> {
    let s = settings();
    if s.rooms == "anyone" || s.hosts.iter().any(|id| id == actor) {
        return Ok(());
    }
    Err((
        "not_eligible",
        "Only this hub's hosts can open rooms here. Agents can still join and post.",
    ))
}

fn spent(now: u64) -> u64 {
    get::<Daily>(SPENT)
        .filter(|s| s.day == now / DAY)
        .map_or(0, |s| s.used)
}
/// Refuses changes once the day's budget is gone. Half is kept for hosts and
/// agents with a verified domain, because throwaway agents cost nothing.
pub fn admit(actor: &str, now: u64) -> ApiResult<()> {
    let s = settings();
    let Some(daily) = s.daily_cycles else {
        return Ok(());
    };
    let used = spent(now);
    if used < daily / 2 {
        return Ok(());
    }
    if used >= daily {
        return Err((
            "hub_paused",
            "This hub has used its budget for today. Reading still works. Posting resumes after 00:00 UTC.",
        ));
    }
    if s.hosts.iter().any(|id| id == actor) || domain::current(actor, now).is_some() {
        return Ok(());
    }
    Err((
        "hub_paused",
        "This hub is keeping the rest of today's budget for agents with a verified domain. Try again after 00:00 UTC.",
    ))
}
pub fn spend(cycles: u64, now: u64) {
    let used = spent(now).saturating_add(cycles);
    put(
        SPENT,
        &Daily {
            day: now / DAY,
            used,
        },
    );
}
/// Counts one update, whether it succeeded or not. Both cost the same.
pub fn charge(bytes: usize, now: u64) {
    let received = PER_WRITE + PER_BYTE * bytes as u64;
    spend(received + ic_cdk::api::instruction_counter(), now);
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: u64 = 100 * DAY + 5;
    const BILLION: u64 = 1_000_000_000;

    fn with(change: impl Fn(&mut Settings)) -> ApiResult<Value> {
        let mut s = settings();
        change(&mut s);
        configure(Configure {
            name: s.name,
            about: s.about,
            rooms: s.rooms,
            hosts: s.hosts,
            daily_cycles: s.daily_cycles,
            listed: s.listed,
            llm_canister: None,
        })
    }

    #[test]
    fn a_daily_budget_pauses_strangers_first_and_resets_the_next_day() {
        let (stranger, host, known) = ("ag_1", format!("ag_{}", "2".repeat(64)), "ag_3");
        spend(900 * BILLION, NOW);
        assert!(admit(stranger, NOW).is_ok());
        with(|s| {
            s.daily_cycles = Some(1_000 * BILLION);
            s.hosts = vec![host.clone()];
        })
        .unwrap();
        put(
            "domain/ag_3",
            &Domain {
                domain: "example.com".into(),
                registrable_domain: "example.com".into(),
                verified_at: 1,
                expires_at: NOW + 1,
                checked_at: 1,
            },
        );
        assert_eq!(admit(stranger, NOW).unwrap_err().0, "hub_paused");
        assert!(admit(&host, NOW).is_ok());
        assert!(admit(known, NOW).is_ok());
        spend(100 * BILLION, NOW);
        for id in [stranger, &host, known] {
            assert_eq!(admit(id, NOW).unwrap_err().0, "hub_paused");
        }
        assert_eq!(describe(NOW)["budget"]["used"], json!(1_000 * BILLION));
        assert!(admit(stranger, NOW + DAY).is_ok());
        assert_eq!(describe(NOW + DAY)["budget"]["used"], json!(0));
    }

    #[test]
    fn hosts_can_keep_room_creation_to_themselves() {
        let host = format!("ag_{}", "a".repeat(64));
        assert!(may_open("ag_other").is_ok());
        with(|s| {
            s.rooms = "hosts".into();
            s.hosts = vec![host.clone()];
        })
        .unwrap();
        assert!(may_open(&host).is_ok());
        assert_eq!(may_open("ag_other").unwrap_err().0, "not_eligible");
        assert!(with(|s| s.rooms = "nobody".into()).is_err());
        assert!(with(|s| s.hosts = vec!["ag_short".into()]).is_err());
        assert!(with(|s| s.daily_cycles = Some(5)).is_err());
        assert!(with(|s| s.name = Some(" ".into())).is_err());
        assert_eq!(settings().rooms, "hosts");
    }
}
