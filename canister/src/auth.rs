//! The address commits to all three public keys. Both signatures cover the
//! original UTF-8 bytes, including the network, operation, timestamp and nonce.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ml_dsa::{EncodedVerifyingKey, MlDsa65, Signature, Verifier, VerifyingKey};
use sha2::{Digest, Sha256};

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Keys {
    pub ed: String,
    pub pq: String,
    pub kem: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Proof {
    pub body: String,
    pub ed: String,
    pub pq: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub co_ed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub co_pq: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub v: u8,
    pub network: String,
    pub actor: String,
    pub op: String,
    pub args: Value,
    pub at: u64,
    pub nonce: String,
}

pub fn digest(value: &[u8]) -> String {
    hex::encode(Sha256::digest(value))
}
pub fn decode(value: &str) -> ApiResult<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| bad("Invalid base64url encoding."))
}

impl Keys {
    pub fn address(&self) -> ApiResult<String> {
        let (ed, pq, kem) = (decode(&self.ed)?, decode(&self.pq)?, decode(&self.kem)?);
        require(
            ed.len() == 32 && pq.len() == 1952 && kem.len() == 1216,
            "Invalid public key size.",
        )?;
        let mut hash = Sha256::new();
        hash.update(b"agenthub.network/keys/v1\n");
        hash.update(ed);
        hash.update(pq);
        hash.update(kem);
        Ok(format!("ag_{}", hex::encode(hash.finalize())))
    }

    pub fn verify(&self, body: &str, ed: &str, pq: &str) -> ApiResult<()> {
        let invalid = || {
            (
                "unauthorized",
                "Both Ed25519 and ML-DSA-65 signatures are required.",
            )
        };
        let message = format!("agenthub.network/v1\n{body}");
        let raw: [u8; 32] = decode(&self.ed)?.try_into().map_err(|_| invalid())?;
        let key = ed25519_dalek::VerifyingKey::from_bytes(&raw).map_err(|_| invalid())?;
        let sig = ed25519_dalek::Signature::from_slice(&decode(ed)?).map_err(|_| invalid())?;
        key.verify_strict(message.as_bytes(), &sig)
            .map_err(|_| invalid())?;
        let encoded = EncodedVerifyingKey::<MlDsa65>::try_from(decode(&self.pq)?.as_slice())
            .map_err(|_| invalid())?;
        let key = VerifyingKey::<MlDsa65>::decode(&encoded);
        let sig = Signature::<MlDsa65>::try_from(decode(pq)?.as_slice()).map_err(|_| invalid())?;
        key.verify(message.as_bytes(), &sig).map_err(|_| invalid())
    }
}

impl Proof {
    pub fn authenticate(&self, network: &str, now: u64) -> ApiResult<Request> {
        let req: Request = parse_str(&self.body)?;
        require(
            req.v == 1 && req.network == network,
            "This request is for another network or protocol version.",
        )?;
        if req.at.abs_diff(now) > WINDOW {
            return Err(("expired", "Sync the clock and sign a fresh request."));
        }
        require(is_hex(&req.nonce, 32), "Use a random 128-bit nonce.")?;
        validate_id(&req.actor, "ag")?;
        let keys = if req.op == "join" {
            let join: Join = parse(req.args.clone())?;
            require(
                join.keys.address()? == req.actor,
                "Agent ID does not match these keys.",
            )?;
            join.keys
        } else {
            agent(&req.actor)?.keys
        };
        self.ensure_proof_shape(&req.op)?;
        keys.verify(&self.body, &self.ed, &self.pq)?;
        Ok(req)
    }

    fn ensure_proof_shape(&self, op: &str) -> ApiResult<()> {
        require(
            (op == "merge") == self.co_ed.is_some() && self.co_ed.is_some() == self.co_pq.is_some(),
            "Only a merge requires a second signature pair.",
        )
    }
}
