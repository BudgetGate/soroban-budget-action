#![no_std]
use soroban_sdk::{contract, contractimpl, symbol_short, Env};

#[contract]
pub struct HelloContract;

#[contractimpl]
impl HelloContract {
    // Stores and returns the next counter value.
    pub fn increment(env: Env, count: u32) -> u32 {
        let next = count + 1;
        env.storage().instance().set(&symbol_short!("count"), &next);
        next
    }
}
