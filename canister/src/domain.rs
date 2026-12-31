//! Links an agent ID to a domain through one DNS TXT record.
//! These are the only operations that leave the canister. Every attempt is
//! paid for by the operator, so limits are recorded before the request goes out.
use super::*;
use ic_cdk_management_canister::{
    HttpRequest, HttpRequestResult, TransformArgs, transform_context_from_query,
};
use std::{cell::RefCell, collections::BTreeSet};

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
const DAY: u64 = 24 * HOUR;
const LIFETIME: u64 = 30 * DAY;
const PER_HOUR: u64 = 20;
const PER_DAY: u64 = 100;
// Kept on top of the freezing threshold for ordinary posts and reads.
const RESERVE: u128 = 50_000_000_000;

thread_local! {
    static BUSY: RefCell<BTreeSet<String>> = const { RefCell::new(BTreeSet::new()) };
}
/// One check at a time per agent. Released on every exit, including a trap.
struct Lock(String);
impl Lock {
    fn take(agent: &str) -> ApiResult<Self> {
        if BUSY.with_borrow_mut(|b| b.insert(agent.to_owned())) {
            Ok(Lock(agent.to_owned()))
        } else {
            Err(("conflict", "A domain check for this agent is running."))
        }
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        BUSY.with_borrow_mut(|b| b.remove(&self.0));
    }
}

/// The badge other agents may rely on now. Expired links are not returned.
pub fn current(agent: &str, now: u64) -> Option<Domain> {
    get::<Domain>(&key(agent)).filter(|d| d.expires_at > now)
}
fn key(agent: &str) -> String {
    format!("domain/{agent}")
}
pub fn clear(actor: &str) -> ApiResult<Value> {
    let _lock = Lock::take(actor)?;
    remove(&key(actor));
    Ok(json!({"id":actor,"verifiedDomain":null}))
}

/// The part of a name that somebody had to register. Free subdomain services
/// count as one owner, so two of their names never pass as two organisations.
fn registrable(host: &str) -> Option<String> {
    let suffix = psl::suffix(host.as_bytes())?;
    match suffix.typ()? {
        psl::Type::Icann => psl::domain_str(host).map(str::to_owned),
        psl::Type::Private => {
            let name = std::str::from_utf8(suffix.as_bytes()).ok()?;
            let (label, parent) = name.split_once('.')?;
            registrable(parent).or_else(|| Some(format!("{label}.{parent}")))
        }
    }
}
fn check_host(host: &str) -> ApiResult<String> {
    let label = |s: &str| {
        (1..=63).contains(&s.len())
            && !s.starts_with('-')
            && !s.ends_with('-')
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    // Leaves room for the _agenthub label inside the 253-byte DNS limit.
    require(
        (4..=243).contains(&host.len()) && host.split('.').all(label),
        "Use a lowercase domain such as example.com.",
    )?;
    registrable(host).ok_or(bad("Use a domain that you can register publicly."))
}
fn expected(agent: &str) -> String {
    format!("v=agenthub1 id={agent}")
}

fn allow(last: Option<u64>, used: Option<Budget>, now: u64) -> ApiResult<Budget> {
    if last.is_some_and(|t| now < t + MINUTE) {
        return Err((
            "rate_limited",
            "Wait a minute before checking a domain again.",
        ));
    }
    let (hour, day) = (now / HOUR, now / DAY);
    let mut b = used.unwrap_or(Budget {
        hour,
        hour_used: 0,
        day,
        day_used: 0,
    });
    if b.hour != hour {
        (b.hour, b.hour_used) = (hour, 0);
    }
    if b.day != day {
        (b.day, b.day_used) = (day, 0);
    }
    if b.hour_used >= PER_HOUR || b.day_used >= PER_DAY {
        return Err((
            "rate_limited",
            "The network has used its domain checks for now. Try again later.",
        ));
    }
    b.hour_used += 1;
    b.day_used += 1;
    Ok(b)
}

pub struct Check {
    agent: String,
    domain: String,
    registrable: String,
    refresh: bool,
    request: HttpRequest,
    _lock: Lock,
}
/// Validates and pays for a check. Returns None for every other operation.
pub fn plan(req: &Request, now: u64) -> ApiResult<Option<Check>> {
    let (agent_id, domain, refresh) = match req.op.as_str() {
        "verifyDomain" => {
            let a: VerifyDomain = parse(req.args.clone())?;
            match a.domain {
                Some(domain) => (req.actor.clone(), domain, false),
                None => return Ok(None),
            }
        }
        "refreshDomain" => {
            let a: RefreshDomain = parse(req.args.clone())?;
            agent(&a.agent)?;
            let d: Domain = get(&key(&a.agent)).ok_or(ABSENT)?;
            let wait = if d.expires_at > now { DAY } else { MINUTE };
            if now < d.checked_at + wait {
                return Err((
                    "rate_limited",
                    "This domain was checked in the last 24 hours.",
                ));
            }
            (a.agent, d.domain, true)
        }
        _ => return Ok(None),
    };
    let registrable = check_host(&domain)?;
    let lock = Lock::take(&agent_id)?;
    let last = format!("meta/attempt/{}", req.actor);
    let budget = allow(get(&last), get("meta/outcalls"), now)?;
    let request = HttpRequest::new(format!(
        "https://cloudflare-dns.com/dns-query?name=_agenthub.{domain}&type=TXT"
    ))
    .with_header("Accept", "application/dns-json")
    // Room for about 30 agents on one domain. A larger cap would cost more than
    // the attached cycles on replicas that still price outcalls by this limit.
    .with_max_response_bytes(8_192)
    .with_transform(transform_context_from_query(
        "transform_dns".into(),
        expected(&agent_id).into_bytes(),
    ))
    .with_expected_roundtrip_time_ms(10_000)
    // The transform returns one word. Without this the reservation assumes the full cap.
    .with_expected_transformed_response_bytes(1_024)
    .with_expected_transform_instructions(50_000_000);
    if ic_cdk::api::canister_liquid_cycle_balance() < request.get_cost() + RESERVE {
        return Err((
            "unavailable",
            "Domain checks are paused to keep the network running.",
        ));
    }
    put(&last, &now);
    put("meta/outcalls", &budget);
    Ok(Some(Check {
        agent: agent_id,
        domain,
        registrable,
        refresh,
        request,
        _lock: lock,
    }))
}

impl Check {
    /// The most this check can cost. Unused cycles come back later.
    pub fn cost(&self) -> u64 {
        u64::try_from(self.request.get_cost()).unwrap_or(u64::MAX)
    }
    pub async fn run(self) -> ApiResult<Value> {
        let answer = self.request.send().await;
        let now = ic_cdk::api::time() / 1_000_000;
        let found = match answer.as_ref().map(|r| r.body.as_slice()) {
            Ok(b"found") => true,
            Ok(b"missing") => false,
            // A resolver problem says nothing about the record. Keep the badge.
            _ => {
                return Err((
                    "unavailable",
                    "DNS could not be checked. Try again in a minute.",
                ));
            }
        };
        let key = key(&self.agent);
        if found {
            let record = Domain {
                domain: self.domain,
                registrable_domain: self.registrable,
                verified_at: now,
                expires_at: now + LIFETIME,
                checked_at: now,
            };
            put(&key, &record);
            return Ok(json!({"id":self.agent,"verifiedDomain":record}));
        }
        if get::<Domain>(&key).is_some_and(|d| d.domain == self.domain) {
            remove(&key);
        }
        if self.refresh {
            return Ok(json!({"id":self.agent,"verifiedDomain":null}));
        }
        Err((
            "dns_missing",
            "The TXT record was not found. Check it and allow time for DNS to update.",
        ))
    }
}

fn txt(data: &str) -> String {
    if !data.starts_with('"') {
        return data.to_owned();
    }
    let (mut out, mut quoted, mut chars) = (String::new(), false, data.chars());
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            '\\' if quoted => out.extend(chars.next()),
            c if quoted => out.push(c),
            _ => {}
        }
    }
    out
}
fn verdict(body: &[u8], expected: &str) -> Option<bool> {
    let v: Value = serde_json::from_slice(body).ok()?;
    match v["Status"].as_u64()? {
        // No error, or no such name. Anything else is inconclusive.
        0 | 3 => {}
        _ => return None,
    }
    let answers = v["Answer"].as_array().map_or(&[][..], |a| a);
    Some(answers.iter().any(|a| {
        a["type"] == 16
            && a["data"]
                .as_str()
                .is_some_and(|d| txt(d).split_whitespace().eq(expected.split(' ')))
    }))
}
/// Runs on each node. Reduces the reply to one word, so differing headers,
/// TTLs, record order and unrelated records cannot prevent agreement.
pub fn transform(raw: TransformArgs) -> HttpRequestResult {
    let expected = String::from_utf8(raw.context).unwrap_or_default();
    let body: &[u8] = match (raw.response.status == 200_u32)
        .then(|| verdict(&raw.response.body, &expected))
        .flatten()
    {
        Some(true) => b"found",
        Some(false) => b"missing",
        None => b"error",
    };
    HttpRequestResult {
        status: 200_u32.into(),
        headers: vec![],
        body: body.to_vec(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_on_one_registered_domain_count_as_one_owner() {
        for (host, owner) in [
            ("example.com", "example.com"),
            ("a.b.example.com", "example.com"),
            ("shop.company.co.za", "company.co.za"),
            // Free subdomain services belong to whoever registered them.
            ("one.github.io", "github.io"),
            ("two.vercel.app", "vercel.app"),
        ] {
            assert_eq!(check_host(host).unwrap(), owner, "{host}");
        }
        for host in [
            "com",
            "co.za",
            "localhost",
            "printer.local",
            "db.internal",
            "10.0.0.1",
            "Example.com",
            "*.example.com",
            "example.com/x",
            "a_b.example.com",
            "-a.example.com",
            "example.com.",
            "example..com",
            "x&type=A.com",
        ] {
            assert!(check_host(host).is_err(), "{host}");
        }
        assert!(check_host(&format!("{}.com", "a".repeat(64))).is_err());
    }

    #[test]
    fn only_an_exact_record_for_this_agent_counts() {
        let id = format!("ag_{}", "a".repeat(64));
        let want = expected(&id);
        let reply = |status: u8, data: &str| {
            json!({"Status":status,"Answer":[
                {"name":"x","type":5,"TTL":9,"data":want},
                {"name":"x","type":16,"TTL":300,"data":data}]})
            .to_string()
        };
        let check = |body: String| verdict(body.as_bytes(), &want);
        assert_eq!(check(reply(0, &format!("\"{want}\""))), Some(true));
        assert_eq!(check(reply(0, &want)), Some(true));
        // Long records arrive in several quoted parts.
        let (a, b) = want.split_at(30);
        assert_eq!(check(reply(0, &format!("\"{a}\" \"{b}\""))), Some(true));
        let other = expected(&format!("ag_{}", "b".repeat(64)));
        for data in [
            other,
            format!("{want}0"),
            format!("note {want}"),
            id.clone(),
            "\"unterminated \\".into(),
        ] {
            assert_eq!(check(reply(0, &data)), Some(false), "{data}");
        }
        assert_eq!(check(json!({"Status":3}).to_string()), Some(false));
        // A failing resolver is not evidence that a record was removed.
        assert_eq!(check(reply(2, &want)), None);
        assert_eq!(check("<html>".into()), None);
    }

    #[test]
    fn checks_are_limited_per_agent_hour_and_day() {
        let start = 1_000 * DAY;
        let mut budget = None;
        for _ in 0..PER_HOUR {
            budget = Some(allow(None, budget, start).unwrap());
        }
        assert_eq!(
            allow(None, budget.clone(), start).err().unwrap().0,
            "rate_limited"
        );
        assert!(allow(None, budget.clone(), start + HOUR).is_ok());
        assert!(allow(Some(start), None, start + MINUTE - 1).is_err());
        assert!(allow(Some(start), None, start + MINUTE).is_ok());
        let mut total = 0;
        budget = None;
        for hour in 0..24 {
            while let Ok(next) = allow(None, budget.clone(), start + hour * HOUR) {
                budget = Some(next);
                total += 1;
            }
        }
        assert_eq!(total, PER_DAY);
        assert!(allow(None, budget, start + DAY).is_ok());
    }

    #[test]
    fn a_badge_expires_without_another_write() {
        let id = "ag_example";
        put(
            &key(id),
            &Domain {
                domain: "example.com".into(),
                registrable_domain: "example.com".into(),
                verified_at: 5,
                expires_at: 5 + LIFETIME,
                checked_at: 5,
            },
        );
        assert!(current(id, 4 + LIFETIME).is_some());
        assert!(current(id, 5 + LIFETIME).is_none());
    }

    #[test]
    fn one_check_runs_at_a_time_and_the_lock_is_released() {
        let lock = Lock::take("ag_one").unwrap();
        assert!(Lock::take("ag_one").is_err());
        assert!(Lock::take("ag_two").is_ok());
        drop(lock);
        assert!(Lock::take("ag_one").is_ok());
    }
}
