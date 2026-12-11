//! Protocol-compatible cryptography; use standard crates, not custom crypto.
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ed25519_dalek::{SigningKey, VerifyingKey, Signature, Signer, Verifier};
use ed25519_dalek::pkcs8::{EncodePrivateKey, EncodePublicKey, DecodePrivateKey, DecodePublicKey};
use pkcs8::LineEnding;
#[cfg(feature = "node")]
use pkcs8::{PrivateKeyInfo, SecretDocument};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use serde_json::{Value, json};
use crate::{Error, Result};

pub fn digest(bytes: impl AsRef<[u8]>) -> String { format!("{:x}", Sha256::digest(bytes)) }
pub fn challenge(verifier: &str) -> String { URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())) }
pub fn random_secret() -> Result<String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|_| Error::Code("hub_entropy_unavailable"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}
pub fn key_pair() -> Result<Value> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|_| Error::Code("hub_entropy_unavailable"))?;
    let key = SigningKey::from_bytes(&seed);
    let private = key.to_pkcs8_pem(LineEnding::LF).map_err(|_| Error::Code("invalid_hub_key"))?;
    let public = key.verifying_key().to_public_key_der().map_err(|_| Error::Code("invalid_hub_key"))?;
    Ok(json!({"private": private.as_str(), "public": URL_SAFE_NO_PAD.encode(public.as_bytes())}))
}
// Node/OpenSSL reads PKCS#8 PrivateKeyInfo (v1). Existing Rust-written
// records can be OneAsymmetricKey (v2); keep the stored bytes for HMACs.
#[cfg(feature = "node")]
pub fn node_private_key(pem: &str) -> Result<String> {
    let invalid = |_| Error::Code("invalid_hub_key");
    let (_, document) = SecretDocument::from_pem(pem).map_err(invalid)?;
    let mut info = PrivateKeyInfo::try_from(document.as_bytes()).map_err(|_| Error::Code("invalid_hub_key"))?;
    if info.public_key.take().is_none() {
        return Ok(pem.to_owned());
    }
    let encoded = SecretDocument::try_from(&info).map_err(|_| Error::Code("invalid_hub_key"))?;
    Ok(encoded.to_pem("PRIVATE KEY", LineEnding::LF).map_err(invalid)?.to_string())
}
fn mac(key: &str, text: &str) -> Hmac<Sha256> {
    let mut m = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC accepts any key length");
    m.update(text.as_bytes()); m
}
pub fn hmac_hex(key: &str, text: &str) -> String { format!("{:x}", mac(key,text).finalize().into_bytes()) }
pub fn hmac_code(key: &str, text: &str) -> String { URL_SAFE_NO_PAD.encode(mac(key,text).finalize().into_bytes()) }
pub fn verify_code(key: &str, text: &str, code: &str) -> bool {
    URL_SAFE_NO_PAD.decode(code).is_ok_and(|v| mac(key,text).verify_slice(&v).is_ok())
}
// Compare fixed-size digests with constant-time verification rather than byte equality.
pub fn equal_secret_digest(left: &str, right: &str) -> bool {
    let tag = mac(left,"ra-hub-recovery").finalize().into_bytes();
    mac(right,"ra-hub-recovery").verify_slice(&tag).is_ok()
}
pub fn secret(s: &str) -> bool { s.len()==32 && s.bytes().all(|c| c.is_ascii_alphanumeric()||c==b'_'||c==b'-') }
pub fn valid_computer(s: &str) -> bool { s.len()==16 && s.bytes().all(|c| c.is_ascii_digit()||(b'a'..=b'f').contains(&c)) }
pub fn valid_challenge(s: &str) -> bool { s.len()==43 && s.bytes().all(|c| c.is_ascii_alphanumeric()||c==b'_'||c==b'-') }
pub fn valid_verifier(s: &str) -> bool { (43..=128).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric()||b"._~-".contains(&c)) }
pub fn sign_frame(purpose:&str, nonce:&str, payload:&Value, private:&str) -> Result<String> {
    let key = SigningKey::from_pkcs8_pem(private).map_err(|_| Error::Code("invalid_hub_key"))?;
    Ok(URL_SAFE_NO_PAD.encode(key.sign(json!([3,purpose,nonce,payload]).to_string().as_bytes()).to_bytes()))
}
pub fn verify_frame(purpose:&str, nonce:&str, payload:&Value, proof:&str, public:&str) -> bool {
    (|| {
        let pub_der=URL_SAFE_NO_PAD.decode(public).ok()?;
        let key=VerifyingKey::from_public_key_der(&pub_der).ok()?;
        let signature=Signature::from_slice(&URL_SAFE_NO_PAD.decode(proof).ok()?).ok()?;
        key.verify(json!([3,purpose,nonce,payload]).to_string().as_bytes(),&signature).ok()
    })().is_some()
}
pub fn encode(v:&Value)->String { URL_SAFE_NO_PAD.encode(v.to_string()) }
pub fn decode(v:&str)->Option<Value> { serde_json::from_slice(&URL_SAFE_NO_PAD.decode(v).ok()?).ok() }
