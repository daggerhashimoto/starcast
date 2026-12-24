//! Moves tokens. The contract only ever holds prizes.

use crate::error::Error;
use crate::storage::{setup, stay_alive};
use crate::types::{Dare, State};
use soroban_sdk::{token::TokenClient, Address, Env};

fn token(env: &Env) -> TokenClient<'_> {
    TokenClient::new(env, &setup(env).token)
}

/// Takes in tokens for the prize and makes sure that all of them arrive.
pub fn raise(
    env: &Env,
    dare: &Dare,
    state: &mut State,
    from: &Address,
    amount: i128,
) -> Result<(), Error> {
    if amount <= 0 {
        return Err(Error::BadAmount);
    }
    if amount > dare.most_prize() - state.prize {
        return Err(Error::TooMuch);
    }
    stay_alive(env);
    let (token, here) = (token(env), env.current_contract_address());
    let before = token.balance(&here);
    token.transfer(from, &here, &amount);
    if token.balance(&here) - before != amount {
        return Err(Error::BadTransfer);
    }
    state.prize += amount;
    Ok(())
}

pub fn send(env: &Env, to: &Address, amount: i128) {
    token(env).transfer(&env.current_contract_address(), to, &amount);
}

/// Destroys tokens of somebody who agreed to that.
pub fn burn(env: &Env, from: &Address, amount: i128) {
    stay_alive(env);
    token(env).burn(from, &amount);
}
