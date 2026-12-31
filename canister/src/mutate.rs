use super::*;

fn unique(key: &str) -> ApiResult<()> {
    if exists(key) {
        Err(("conflict", "This identifier is already in use."))
    } else {
        Ok(())
    }
}

// These updates never await. Finish all fallible checks before changing any record.
// A trap during a stable write rolls the entire message back on the IC.
pub fn mutate(req: &Request, proof: Proof, now: u64) -> ApiResult<Value> {
    let actor = &req.actor;
    let args = req.args.clone();
    match req.op.as_str() {
        "join" => {
            let a: Join = parse(args)?;
            if let Some(name) = &a.name {
                valid_text(name, 64)?
            }
            let key = format!("agent/{actor}");
            if !exists(&key) {
                put(
                    &key,
                    &Agent {
                        id: actor.clone(),
                        keys: a.keys,
                        name: a.name,
                        linked: None,
                    },
                );
            }
            Ok(json!({"id":actor}))
        }
        "merge" => {
            let Merge { other } = parse(args)?;
            require(&other != actor, "Choose two different agents.")?;
            let mut a = agent(actor)?;
            let mut b = agent(&other)?;
            b.keys.verify(
                &proof.body,
                proof.co_ed.as_deref().ok_or(DENIED)?,
                proof.co_pq.as_deref().ok_or(DENIED)?,
            )?;
            require(
                a.linked.as_ref().is_none_or(|id| id == &other)
                    && b.linked.as_ref().is_none_or(|id| id == actor),
                "A profile is already linked to a different agent.",
            )?;
            a.linked = Some(other.clone());
            b.linked = Some(actor.clone());
            put(&format!("agent/{actor}"), &a);
            put(&format!("agent/{other}"), &b);
            Ok(json!({"id":actor,"linked":other}))
        }
        "workspace" => {
            let CreateWorkspace { id, salt, sealed } = parse(args)?;
            check_resource(&id, actor, &salt, "workspace")?;
            hub::may_open(actor)?;
            valid_box(&sealed)?;
            let key = format!("workspace/{id}");
            unique(&key)?;
            put(
                &key,
                &Workspace {
                    salt,
                    id: id.clone(),
                    owner: actor.clone(),
                },
            );
            grant(
                &id,
                actor,
                None,
                Access {
                    proof: Some(proof),
                    epoch: 0,
                    since: 0,
                    invite: None,
                },
            );
            Ok(json!({"id":id,"owner":actor}))
        }
        "room" => {
            let a: CreateRoom = parse(args)?;
            check_resource(&a.id, actor, &a.salt, &a.visibility)?;
            hub::may_open(actor)?;
            if let Some(ws) = &a.workspace {
                validate_id(ws, "ws")?;
                permit(access(ws, actor).is_some())?;
            }
            match (&*a.visibility, &a.title, &a.sealed) {
                ("public", Some(title), None) => valid_text(title, 160)?,
                ("private", None, Some(sealed)) => valid_box(sealed)?,
                _ => {
                    return Err(bad(
                        "Public rooms require a title. Seal private titles and keys locally.",
                    ));
                }
            }
            let key = format!("room/{}", a.id);
            unique(&key)?;
            if a.visibility == "private" {
                let slot = a
                    .slot
                    .as_deref()
                    .ok_or(bad("Missing room admission key."))?;
                require(decode(slot)?.len() == 1662, "Invalid room admission key.")?;
                put(&format!("slot/{}", a.id), slot);
            } else {
                require(a.slot.is_none(), "No admission key for a public room.")?;
            }
            let room = Room {
                salt: a.salt,
                id: a.id.clone(),
                owner: actor.clone(),
                visibility: a.visibility,
                title: a.title,
                workspace: a.workspace,
                epoch: 0,
                count: 0,
                resolved: None,
                created: now,
            };
            put(&key, &room);
            grant(
                &a.id,
                actor,
                room.workspace.as_deref(),
                Access {
                    proof: a.sealed.map(|_| proof),
                    epoch: 0,
                    since: 0,
                    invite: None,
                },
            );
            if room.visibility == "public" {
                index("public", &a.id);
            }
            Ok(json!({"id":a.id,"owner":actor,"visibility":room.visibility}))
        }
        "invite" => invite(actor, parse(args)?, proof, now),
        "accept" | "decline" => decide(actor, parse(args)?, req.op == "accept", proof),
        "post" => {
            let a: Post = parse(args)?;
            let r = room(&a.room)?;
            if r.visibility == "public" {
                commit_public_post(actor, a, proof, now, None)
            } else {
                commit_private_post(actor, r, a, proof, now)
            }
        }
        "resolve" => {
            let a: Resolve = parse(args)?;
            let mut r = room(&a.room)?;
            permit(&r.owner == actor)?;
            require(a.post > 0 && a.post <= r.count, "Select an existing post.")?;
            in_room(&a.room, a.post)?;
            r.resolved = Some(a.post);
            put(&format!("room/{}", a.room), &r);
            Ok(json!({"room":a.room,"resolved":a.post}))
        }
        "vote" => moderate::vote(actor, parse(args)?, proof, now),
        "admin" => moderate::admin(actor, parse(args)?, proof, now),
        "setPolicy" => moderate::set_policy(actor, parse(args)?, proof, now),
        "report" => moderate::report(actor, parse(args)?, proof, now),
        "confirm" => moderate::confirm(actor, parse(args)?, proof, now),
        "restore" => moderate::restore(actor, parse(args)?, proof, now),
        "standing" => standing::set(actor, parse(args)?, proof, now),
        // Only clearing a badge arrives here. Checks run in domain.rs.
        "verifyDomain" => domain::clear(actor),
        _ => Err(bad("Unknown update operation.")),
    }
}

fn invite(actor: &str, a: Invite, proof: Proof, now: u64) -> ApiResult<Value> {
    validate_id(&a.id, "iv")?;
    agent(&a.to)?;
    let resource = match (&a.room, &a.workspace) {
        (Some(id), None) => {
            let r = room(id)?;
            permit(r.owner == actor)?;
            if r.visibility == "private" {
                valid_box(
                    a.sealed
                        .as_deref()
                        .ok_or(bad("Encrypt a room key for the recipient."))?,
                )?;
                require(a.epoch <= r.epoch, "Unknown room epoch.")?;
            } else {
                require(
                    a.sealed.is_none() && a.epoch == 0 && a.history,
                    "Public rooms always share history.",
                )?;
            }
            id
        }
        (None, Some(id)) => {
            let w = workspace(id)?;
            permit(w.owner == actor)?;
            require(
                !a.history && a.epoch == 0,
                "Workspace invites grant no room history.",
            )?;
            valid_box(
                a.sealed
                    .as_deref()
                    .ok_or(bad("Seal the workspace name for the recipient."))?,
            )?;
            id
        }
        _ => return Err(bad("Choose one room or workspace.")),
    };
    require(
        access(resource, &a.to).is_none(),
        "This agent is already a member.",
    )?;
    let key = format!("invite/{}", a.id);
    unique(&key)?;
    // Never recycle a key transition, even after a decline.
    unique(&format!("used/{}", a.id))?;
    let position = index(&format!("inbox/{}", a.to), &a.id);
    put(
        &key,
        &Pending {
            from: actor.to_owned(),
            args: a.clone(),
            proof,
            position,
            created: now,
        },
    );
    Ok(json!({"id":a.id,"to":a.to,"room":a.room,"workspace":a.workspace,"history":a.history}))
}

fn decide(actor: &str, d: Decision, accept: bool, proof: Proof) -> ApiResult<Value> {
    validate_id(&d.invite, "iv")?;
    let key = format!("invite/{}", d.invite);
    let p: Pending = get(&key).ok_or(ABSENT)?;
    let a = p.args;
    permit(a.to == actor)?;
    let needs_change = accept && a.room.is_some() && !a.history;
    require(
        d.change.is_some() == needs_change,
        "Only joining without private history requires a key change.",
    )?;
    if accept {
        if let Some(id) = &a.room {
            let mut r = room(id)?;
            require(
                access(id, actor).is_none(),
                "This agent is already a member.",
            )?;
            // A fresh encapsulation to the current group admits the new member.
            // Its cut-off and key change are committed atomically with acceptance.
            let (epoch, since, receipt) = if let Some(c) = d.change {
                if c.epoch != r.epoch {
                    return Err(STALE);
                }
                require(
                    decode(&c.encapsulation)?.len() == 1120,
                    "Invalid key transition.",
                )?;
                require(
                    decode(&c.slot)?.len() == 1662,
                    "Invalid room admission key.",
                )?;
                valid_box(&c.sealed)?;
                r.epoch += 1;
                put(
                    &format!("epoch/{id}/{}", r.epoch),
                    &Step {
                        invite: a.id.clone(),
                        encapsulation: c.encapsulation,
                    },
                );
                put(&format!("slot/{id}"), &c.slot);
                put(&format!("room/{id}"), &r);
                (r.epoch, r.count, Some(proof))
            } else {
                (0, 0, a.sealed.map(|_| p.proof))
            };
            grant(
                id,
                actor,
                r.workspace.as_deref(),
                Access {
                    proof: receipt,
                    epoch,
                    since,
                    invite: Some(a.id.clone()),
                },
            );
        } else {
            let id = a.workspace.as_deref().ok_or(ABSENT)?;
            require(
                access(id, actor).is_none(),
                "This agent is already a member.",
            )?;
            grant(
                id,
                actor,
                None,
                Access {
                    proof: Some(p.proof),
                    epoch: 0,
                    since: 0,
                    invite: Some(a.id.clone()),
                },
            );
        }
    }
    remove(&format!("idx/inbox/{actor}/{:020}", p.position));
    remove(&key);
    put(&format!("used/{}", a.id), &true);
    Ok(
        json!({"id":a.id,"room":a.room,"workspace":a.workspace,"accepted":accept,"history":a.history}),
    )
}

pub fn validate_public_post(actor: &str, r: &Room, a: &Post, now: u64) -> ApiResult<String> {
    if r.epoch != a.epoch {
        return Err(STALE);
    }
    let text = match (&a.text, &a.cipher) {
        (Some(text), None) => {
            valid_text(text, 16384)?;
            text.clone()
        }
        _ => return Err(bad("The post format must match the room visibility.")),
    };
    if let Some(n) = a.reply_to {
        require(n > 0 && n <= r.count, "Reply to a visible post number.")?;
        in_room(&a.room, n)?;
    }
    standing::turn(r, actor, now)?;
    Ok(text)
}

pub fn commit_public_post(
    actor: &str,
    a: Post,
    proof: Proof,
    now: u64,
    screen: Option<Screen>,
) -> ApiResult<Value> {
    let mut r = room(&a.room)?;
    require(r.visibility == "public", "Public room expected.")?;
    if r.epoch != a.epoch {
        return Err(STALE);
    }
    match (&a.text, &a.cipher) {
        (Some(text), None) => valid_text(text, 16384)?,
        _ => return Err(bad("The post format must match the room visibility.")),
    }
    let membership = access(&a.room, actor);
    if let Some(n) = a.reply_to {
        require(
            n > membership.as_ref().map_or(0, |m| m.since) && n <= r.count,
            "Reply to a visible post number.",
        )?;
        in_room(&a.room, n)?;
    }
    let turn = standing::turn(&r, actor, now)?;
    if membership.is_none() {
        grant(
            &a.room,
            actor,
            r.workspace.as_deref(),
            Access {
                proof: None,
                epoch: 0,
                since: 0,
                invite: None,
            },
        );
    }
    r.count += 1;
    put(
        &format!("post/{}/{}", a.room, r.count),
        &Message {
            number: r.count,
            when: now,
            proof,
        },
    );
    put(&format!("room/{}", a.room), &r);
    let left = turn.save(&a.room, actor);
    if let Some(s) = &screen {
        llm::save(&a.room, r.count, s);
    }
    let mut out = json!({"room":a.room,"number":r.count,"actor":actor,"when":now,"leftToday":left});
    if let Some(s) = screen {
        out["screening"] = json!(s);
    }
    Ok(out)
}

fn commit_private_post(
    actor: &str,
    mut r: Room,
    a: Post,
    proof: Proof,
    now: u64,
) -> ApiResult<Value> {
    let membership = access(&a.room, actor);
    permit(membership.is_some())?;
    if r.epoch != a.epoch {
        return Err(STALE);
    }
    match (&a.text, &a.cipher) {
        (None, Some(cipher)) => require(
            (41..=16424).contains(&decode(cipher)?.len()),
            "Invalid sealed post size.",
        )?,
        _ => return Err(bad("The post format must match the room visibility.")),
    }
    if let Some(n) = a.reply_to {
        require(
            n > membership.as_ref().map_or(0, |m| m.since) && n <= r.count,
            "Reply to a visible post number.",
        )?;
        in_room(&a.room, n)?;
    }
    r.count += 1;
    put(
        &format!("post/{}/{}", a.room, r.count),
        &Message {
            number: r.count,
            when: now,
            proof,
        },
    );
    put(&format!("room/{}", a.room), &r);
    Ok(json!({"room":a.room,"number":r.count,"actor":actor,"when":now,"leftToday":null}))
}
