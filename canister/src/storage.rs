//! Every lookup is a key lookup or a bounded range. No heap snapshot on upgrade.
use super::*;
use ic_stable_structures::{DefaultMemoryImpl, StableBTreeMap};
use std::{cell::RefCell, ops::Bound};

thread_local! {
    static DB: RefCell<StableBTreeMap<String, Vec<u8>, DefaultMemoryImpl>> =
        RefCell::new(StableBTreeMap::init(DefaultMemoryImpl::default()));
}

pub fn get<T: serde::de::DeserializeOwned>(key: &str) -> Option<T> {
    DB.with_borrow(|db| db.get(&key.to_owned()))
        .map(|v| serde_json::from_slice(&v).expect("stable record incompatible"))
}

pub fn put<T: Serialize + ?Sized>(key: &str, value: &T) {
    let data = serde_json::to_vec(value).expect("serializable record");
    DB.with_borrow_mut(|db| {
        db.insert(key.to_owned(), data);
    });
}

pub fn remove(key: &str) {
    DB.with_borrow_mut(|db| {
        db.remove(&key.to_owned());
    });
}

pub fn exists(key: &str) -> bool {
    DB.with_borrow(|db| db.contains_key(&key.to_owned()))
}

pub fn index(scope: &str, value: &str) -> u64 {
    let counter = format!("seq/{scope}");
    let next = get::<u64>(&counter).unwrap_or(0) + 1;
    put(&counter, &next);
    put(&format!("idx/{scope}/{next:020}"), value);
    next
}

pub fn page(scope: &str, cursor: Option<String>) -> ApiResult<(Vec<String>, Option<String>)> {
    let prefix = format!("idx/{scope}/");
    let before = match cursor {
        None => u64::MAX,
        Some(c) => c
            .parse::<u64>()
            .map_err(|_| bad("Use the cursor returned by the previous page."))?,
    };
    let to = format!("{prefix}{before:020}");
    let mut entries = DB.with_borrow(|db| {
        db.range(prefix.clone()..to)
            .rev()
            .take(PAGE + 1)
            .map(|item| {
                let pos = item.key()[prefix.len()..].parse::<u64>().expect("index");
                let id = serde_json::from_slice::<String>(&item.value()).expect("id");
                (pos, id)
            })
            .collect::<Vec<_>>()
    });
    let next = (entries.len() > PAGE).then(|| entries[PAGE - 1].0.to_string());
    entries.truncate(PAGE);
    Ok((entries.into_iter().map(|(_, id)| id).collect(), next))
}

// A signed update can be retried verbatim during its clock window. Its receipt
// lives until that exact request is too old to be accepted by any replica.
pub fn receipt_key(actor: &str, nonce: &str) -> String {
    format!("seen/{actor}/{nonce}")
}
pub fn remember(id: &str, at: u64, digest: &str, result: &Value, now: u64) {
    let stale = DB.with_borrow(|db| {
        db.range((
            Bound::Included("expiry/".to_owned()),
            Bound::Excluded(format!("expiry/{now:020}/")),
        ))
        .take(4)
        .map(|e| e.key().clone())
        .collect::<Vec<_>>()
    });
    for key in stale {
        remove(key.splitn(3, '/').nth(2).expect("receipt key"));
        remove(&key);
    }
    put(id, &(digest, result));
    put(&format!("expiry/{:020}/{id}", at + WINDOW), &true);
}
