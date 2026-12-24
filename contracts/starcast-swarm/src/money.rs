//! Moves tokens. Money that comes in is credited after it arrived, and money that goes out is taken
//! off the books before it is sent.

use crate::error::Error;
use crate::storage::{setup, stay_alive};
use soroban_sdk::{token::TokenClient, Address, Env};

fn token(env: &Env) -> TokenClient<'_> {
    TokenClient::new(env, &setup(env).token)
}

/// Takes tokens in and makes sure that all of them arrive.
pub fn receive(env: &Env, from: &Address, amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Err(Error::BadAmount);
    }
    stay_alive(env);
    let (token, here) = (token(env), env.current_contract_address());
    let before = token.balance(&here);
    token.transfer(from, &here, &amount);
    if token.balance(&here).checked_sub(before) != Some(amount) {
        return Err(Error::BadTransfer);
    }
    Ok(())
}

pub fn send(env: &Env, to: &Address, amount: i128) {
    token(env).transfer(&env.current_contract_address(), to, &amount);
}

pub fn burn(env: &Env, amount: i128) {
    if amount > 0 {
        token(env).burn(&env.current_contract_address(), &amount);
    }
}
