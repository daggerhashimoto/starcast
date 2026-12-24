//! Judges single numbers. Section 6 of `docs/SWARM.md`.

use crate::crypto::{verify, Hasher, Here};
use crate::error::Error;
use crate::events::Checked;
use crate::types::{Finding, Loss};
use crate::{devices, sessions};
use soroban_sdk::{Bytes, BytesN, Env};
use whole_ai::judge::examine;
use whole_ai::Verdict;

/// Works a number out again, and makes sure that the device signed the one it is compared with.
fn look(env: &Env, case: &Bytes) -> Result<Verdict, Error> {
    let Here { network, contract } = Here::new(env);
    let verdict = examine(&Hasher(env), &network, &contract, &case.to_alloc_vec())?;
    verify(env, &verdict.device, &verdict.message, &verdict.signature);
    Ok(verdict)
}

pub fn check(env: &Env, case: &Bytes) -> Result<Finding, Error> {
    let finding = Finding::new(env, &look(env, case)?);
    Checked {
        session: finding.session,
        device: finding.device.clone(),
        finding: finding.clone(),
    }
    .publish(env);
    Ok(finding)
}

pub fn prove(env: &Env, finder: BytesN<32>, case: &Bytes) -> Result<Loss, Error> {
    let verdict = look(env, case)?;
    if !verdict.guilty {
        return Err(Error::NoFault);
    }
    sessions::expect_model(env, verdict.session, &verdict.model)?;
    let finding = Finding::new(env, &verdict);
    let device = finding.device.clone();
    if finder == device || devices::load(env, &finder).caught {
        return Err(Error::BadFinder);
    }
    devices::punish(env, verdict.session, device, Some((finder, finding)))
}
