extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Event, InvokeError, String as SorobanString,
};
use std::{vec, vec::Vec};

const USDC: i128 = 10_000_000;
const START_LEDGER: u32 = 1_000;
const DELAY: u32 = 17_280;
const ACCOUNT: &str = "GAL4W6P3FNASB4VR5RS6IGMNNYELFDUBH7VQDZFEACBZXBPBQCAM5QIF";

/// `Err(Some(e))` is a typed contract error; `Err(None)` is a host abort such as a failed
/// `require_auth`.
type Outcome<T> = Result<T, Option<DepositsError>>;

fn outcome<T, C>(r: Result<Result<T, C>, Result<DepositsError, InvokeError>>) -> Outcome<T> {
    match r {
        Ok(Ok(v)) => Ok(v),
        Err(Ok(e)) => Err(Some(e)),
        _ => Err(None),
    }
}

fn fails_with<T>(e: DepositsError) -> Outcome<T> {
    Err(Some(e))
}

struct Harness {
    env: Env,
    contract: Address,
    deposits: StarcastDepositsClient<'static>,
    admin: Address,
    token: TokenClient<'static>,
    module: Address,
    buyer: Address,
}

impl Harness {
    /// Custody with one authorized module and a buyer holding 100 USDC outside it.
    fn new() -> Self {
        let h = Self::with_delay(0);
        h.deposits.propose_channel_module(&h.module);
        h.deposits.activate_channel_module(&h.module);
        h
    }

    fn with_delay(delay: u32) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(START_LEDGER);
        let admin = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let contract = env.register(StarcastDeposits, (admin.clone(), token_id.clone(), delay));
        let buyer = Address::generate(&env);
        StellarAssetClient::new(&env, &token_id).mint(&buyer, &(100 * USDC));
        Self {
            deposits: StarcastDepositsClient::new(&env, &contract),
            token: TokenClient::new(&env, &token_id),
            module: Address::generate(&env),
            contract,
            admin,
            buyer,
            env,
        }
    }

    fn id(&self, fill: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[fill; 32])
    }

    fn deposit(&self, amount: i128) -> Outcome<BuyerAccount> {
        outcome(self.deposits.try_deposit(&self.buyer, &self.id(1), &amount))
    }

    fn lock(&self, channel: u8, amount: i128) -> Outcome<()> {
        outcome(self.deposits.try_lock_for_channel(
            &self.module,
            &self.buyer,
            &self.id(channel),
            &amount,
        ))
    }

    fn settle(&self, channel: u8, seller: &Address, spent: i128, fee: i128) -> Outcome<i128> {
        outcome(self.deposits.try_settle_channel(
            &self.module,
            &self.id(channel),
            seller,
            &spent,
            &fee,
            &self.admin,
        ))
    }

    /// `(available, locked, active_channels)`, after checking the account and the real balance.
    fn balances(&self) -> (i128, i128, u32) {
        let a = self.deposits.get_buyer(&self.buyer);
        assert_eq!(a.check_solvency(), Ok(()));
        assert_eq!(self.token.balance(&self.contract), a.available + a.locked);
        (a.available, a.locked, a.active_channels)
    }

    fn signers(&self) -> Vec<Address> {
        self.env.auths().into_iter().map(|(who, _)| who).collect()
    }
}

#[test]
fn deposits_and_withdrawals_track_exact_balances() {
    let h = Harness::new();
    assert_eq!(
        outcome(h.deposits.try_get_buyer(&h.buyer)),
        fails_with(DepositsError::BuyerNotFound)
    );
    assert_eq!(
        outcome(h.deposits.try_withdraw(&h.buyer, &1)),
        fails_with(DepositsError::BuyerNotFound)
    );
    for bad in [0, -1] {
        assert_eq!(h.deposit(bad), fails_with(DepositsError::InvalidAmount));
    }
    // More than the buyer owns: reported as our own error, not the token's number.
    assert_eq!(
        h.deposit(100 * USDC + 1),
        fails_with(DepositsError::TransferRefused)
    );

    h.deposit(5 * USDC).unwrap();
    assert_eq!(
        h.env.events().all().filter_by_contract(&h.contract),
        [Deposited {
            buyer: h.buyer.clone(),
            buyer_ed25519_pk: h.id(1),
            amount: 5 * USDC,
            available: 5 * USDC,
        }
        .to_xdr(&h.env, &h.contract)]
    );
    assert_eq!(h.deposit(3 * USDC).unwrap().total_deposited, 8 * USDC);
    assert_eq!(h.balances(), (8 * USDC, 0, 0));

    for (amount, error) in [
        (0, DepositsError::InvalidAmount),
        (-1, DepositsError::InvalidAmount),
        (8 * USDC + 1, DepositsError::InsufficientAvailable),
    ] {
        assert_eq!(
            outcome(h.deposits.try_withdraw(&h.buyer, &amount)),
            fails_with(error)
        );
    }
    h.deposits.withdraw(&h.buyer, &(2 * USDC));
    assert_eq!(
        h.env.events().all().filter_by_contract(&h.contract),
        [Withdrawn {
            buyer: h.buyer.clone(),
            amount: 2 * USDC,
            available: 6 * USDC,
        }
        .to_xdr(&h.env, &h.contract)]
    );
    assert_eq!(h.balances(), (6 * USDC, 0, 0));
    let account = h.deposits.withdraw(&h.buyer, &(6 * USDC));
    assert_eq!(account.total_withdrawn, 8 * USDC);
    assert_eq!(h.balances(), (0, 0, 0));
    assert_eq!(h.token.balance(&h.buyer), 100 * USDC);
}

/// Token that keeps one stroop of every transfer.
#[contract]
struct SkimToken;

#[contractimpl]
impl SkimToken {
    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&id).unwrap_or(0)
    }

    pub fn transfer(env: Env, _from: Address, to: Address, amount: i128) {
        let new = Self::balance(env.clone(), to.clone()) + amount - 1;
        env.storage().persistent().set(&to, &new);
    }
}

#[test]
fn deposit_rejects_a_token_that_delivers_less() {
    let h = Harness::new();
    let skim = h.env.register(SkimToken, ());
    let contract = h
        .env
        .register(StarcastDeposits, (h.admin.clone(), skim, 0u32));
    assert_eq!(
        outcome(StarcastDepositsClient::new(&h.env, &contract).try_deposit(
            &h.buyer,
            &h.id(1),
            &USDC
        )),
        fails_with(DepositsError::InexactTransfer)
    );
}

#[test]
fn signing_key_changes_need_an_idle_account_or_an_explicit_rotation() {
    let h = Harness::new();
    let deposit = |key: u8| {
        outcome(h.deposits.try_deposit(&h.buyer, &h.id(key), &USDC)).map(|a| a.buyer_ed25519_pk)
    };
    let rotate = |key: u8| {
        outcome(h.deposits.try_rotate_signing_key(&h.buyer, &h.id(key))).map(|a| a.buyer_ed25519_pk)
    };
    assert_eq!(deposit(0), fails_with(DepositsError::InvalidSigningKey));
    assert_eq!(rotate(1), fails_with(DepositsError::BuyerNotFound));
    assert_eq!(deposit(1), Ok(h.id(1)));
    assert_eq!(deposit(2), Ok(h.id(2)));

    h.lock(9, USDC).unwrap();
    assert_eq!(deposit(3), fails_with(DepositsError::SigningKeyMismatch));
    assert_eq!(deposit(2), Ok(h.id(2)));
    assert_eq!(rotate(0), fails_with(DepositsError::InvalidSigningKey));
    assert_eq!(rotate(3), Ok(h.id(3)));
    assert_eq!(h.balances(), (2 * USDC, USDC, 1));
}

#[test]
fn nonce_floor_only_rises() {
    let h = Harness::new();
    let bump = |floor: u64| {
        outcome(h.deposits.try_bump_nonce_floor(&h.buyer, &floor)).map(|a| a.reserve_nonce_floor)
    };
    assert_eq!(bump(1), fails_with(DepositsError::BuyerNotFound));
    h.deposit(USDC).unwrap();
    assert_eq!(bump(0), fails_with(DepositsError::InvalidNonceFloor));
    assert_eq!(bump(7), Ok(7));
    for stale in [6, 7] {
        assert_eq!(bump(stale), fails_with(DepositsError::InvalidNonceFloor));
    }
    assert_eq!(bump(u64::MAX), Ok(u64::MAX));
}

#[test]
fn modules_are_admitted_only_after_the_timelock() {
    let h = Harness::with_delay(DELAY);
    h.deposit(USDC).unwrap();
    let activate = || outcome(h.deposits.try_activate_channel_module(&h.module));
    let advance = |by: u32| {
        h.env
            .ledger()
            .set_sequence_number(h.env.ledger().sequence() + by)
    };

    assert_eq!(activate(), fails_with(DepositsError::ModuleNotPending));
    let account = Address::from_string(&SorobanString::from_str(&h.env, ACCOUNT));
    assert_eq!(
        outcome(h.deposits.try_propose_channel_module(&account)),
        fails_with(DepositsError::InvalidModuleAddress)
    );

    assert_eq!(
        h.deposits.propose_channel_module(&h.module),
        START_LEDGER + DELAY
    );
    assert_eq!(
        h.env.events().all().filter_by_contract(&h.contract),
        [ChannelModuleProposed {
            channel_mod: h.module.clone(),
            activate_at_ledger: START_LEDGER + DELAY,
        }
        .to_xdr(&h.env, &h.contract)]
    );
    advance(DELAY - 1);
    assert_eq!(activate(), fails_with(DepositsError::ModuleTimelockActive));
    assert_eq!(
        h.lock(1, USDC),
        fails_with(DepositsError::ModuleNotAuthorized)
    );

    // Proposing again restarts the timelock.
    h.deposits.propose_channel_module(&h.module);
    advance(DELAY - 1);
    assert_eq!(activate(), fails_with(DepositsError::ModuleTimelockActive));
    assert!(!h.deposits.is_authorized_module(&h.module));
    advance(1);
    assert_eq!(activate(), Ok(()));
    assert!(h.deposits.is_authorized_module(&h.module));
    assert_eq!(h.deposits.get_pending_module(&h.module), None);
    h.lock(1, USDC).unwrap();

    assert_eq!(activate(), fails_with(DepositsError::ModuleNotPending));
    assert_eq!(
        outcome(h.deposits.try_propose_channel_module(&h.module)),
        fails_with(DepositsError::ModuleAlreadyAuthorized)
    );
}

#[test]
fn locks_move_settle_and_release_exact_amounts() {
    let h = Harness::new();
    let seller = Address::generate(&h.env);
    h.deposit(10 * USDC).unwrap();

    for bad in [0, -1] {
        assert_eq!(h.lock(1, bad), fails_with(DepositsError::InvalidAmount));
    }
    assert_eq!(
        h.lock(1, 10 * USDC + 1),
        fails_with(DepositsError::InsufficientAvailable)
    );
    h.lock(1, 4 * USDC).unwrap();
    assert_eq!(h.lock(1, 1), fails_with(DepositsError::LockAlreadyExists));
    h.lock(2, 3 * USDC).unwrap();
    assert_eq!(h.balances(), (3 * USDC, 7 * USDC, 2));
    // Locked funds are out of reach of `withdraw`; the rest is not.
    assert_eq!(
        outcome(h.deposits.try_withdraw(&h.buyer, &(3 * USDC + 1))),
        fails_with(DepositsError::InsufficientAvailable)
    );
    h.deposits.withdraw(&h.buyer, &USDC);

    let increase = |buyer: &Address, channel: u8, delta: i128| {
        outcome(
            h.deposits
                .try_increase_channel_lock(&h.module, buyer, &h.id(channel), &delta),
        )
    };
    assert_eq!(
        increase(&h.buyer, 3, 1),
        fails_with(DepositsError::LockNotFound)
    );
    assert_eq!(
        increase(&seller, 1, 1),
        fails_with(DepositsError::LockNotFound)
    );
    assert_eq!(
        increase(&h.buyer, 1, 0),
        fails_with(DepositsError::InvalidAmount)
    );
    assert_eq!(
        increase(&h.buyer, 1, 2 * USDC + 1),
        fails_with(DepositsError::InsufficientAvailable)
    );
    increase(&h.buyer, 1, USDC).unwrap();
    assert_eq!(
        h.deposits.get_channel_lock(&h.module, &h.id(1)),
        ChannelLock {
            buyer: h.buyer.clone(),
            locked_stroops: 5 * USDC,
        }
    );
    assert_eq!(h.balances(), (USDC, 8 * USDC, 2));

    for (spent, fee) in [(5 * USDC + 1, 0), (-1, -1), (USDC, -1), (USDC, USDC + 1)] {
        assert_eq!(
            h.settle(1, &seller, spent, fee),
            fails_with(DepositsError::InvalidSettlement)
        );
    }
    assert_eq!(h.settle(1, &seller, 2 * USDC, USDC / 4), Ok(3 * USDC));
    assert_eq!(h.token.balance(&seller), 2 * USDC - USDC / 4);
    assert_eq!(h.token.balance(&h.admin), USDC / 4);
    assert_eq!(h.balances(), (4 * USDC, 3 * USDC, 1));
    assert_eq!(
        h.settle(1, &seller, 0, 0),
        fails_with(DepositsError::LockNotFound)
    );

    assert_eq!(h.deposits.release_channel(&h.module, &h.id(2)), 3 * USDC);
    assert_eq!(h.balances(), (7 * USDC, 0, 0));
    assert_eq!(
        outcome(h.deposits.try_release_channel(&h.module, &h.id(2))),
        fails_with(DepositsError::LockNotFound)
    );
    assert_eq!(h.deposits.get_buyer(&h.buyer).total_settled, 2 * USDC);
}

#[test]
fn a_module_cannot_touch_another_modules_locks() {
    let h = Harness::new();
    h.deposit(3 * USDC).unwrap();
    h.lock(1, USDC).unwrap();
    let other = Address::generate(&h.env);
    h.deposits.propose_channel_module(&other);
    h.deposits.activate_channel_module(&other);

    assert_eq!(
        outcome(h.deposits.try_release_channel(&other, &h.id(1))),
        fails_with(DepositsError::LockNotFound)
    );
    assert_eq!(
        outcome(
            h.deposits
                .try_settle_channel(&other, &h.id(1), &other, &USDC, &0, &other)
        ),
        fails_with(DepositsError::LockNotFound)
    );
    // The same channel id under another module is a separate lock.
    h.deposits
        .lock_for_channel(&other, &h.buyer, &h.id(1), &USDC);
    assert_eq!(h.balances(), (USDC, 2 * USDC, 2));
    h.deposits.release_channel(&other, &h.id(1));
    assert_eq!(h.balances(), (2 * USDC, USDC, 1));
}

#[test]
fn every_state_change_requires_the_right_authorization() {
    let h = Harness::new();
    h.deposit(5 * USDC).unwrap();
    assert_eq!(h.signers(), vec![h.buyer.clone()]);
    h.lock(1, USDC).unwrap();
    assert_eq!(h.signers(), vec![h.module.clone()]);
    let d = &h.deposits;
    let (one, two) = (h.id(1), h.id(2));

    // An unauthorized module is refused even when it signs for itself.
    let rogue = Address::generate(&h.env);
    let refused = Some(DepositsError::ModuleNotAuthorized);
    assert_eq!(
        outcome(d.try_lock_for_channel(&rogue, &h.buyer, &two, &1)),
        Err(refused)
    );
    assert_eq!(
        outcome(d.try_increase_channel_lock(&rogue, &h.buyer, &one, &1)),
        Err(refused)
    );
    assert_eq!(
        outcome(d.try_settle_channel(&rogue, &one, &rogue, &1, &0, &rogue)),
        Err(refused)
    );
    assert_eq!(outcome(d.try_release_channel(&rogue, &one)), Err(refused));

    // Without signatures nobody can act, including in the name of the authorized module.
    h.env.set_auths(&[]);
    assert_eq!(h.deposit(1), Err(None));
    assert_eq!(outcome(d.try_withdraw(&h.buyer, &1)), Err(None));
    assert_eq!(outcome(d.try_rotate_signing_key(&h.buyer, &two)), Err(None));
    assert_eq!(outcome(d.try_bump_nonce_floor(&h.buyer, &1)), Err(None));
    assert_eq!(outcome(d.try_propose_channel_module(&rogue)), Err(None));
    assert_eq!(outcome(d.try_activate_channel_module(&rogue)), Err(None));
    assert_eq!(h.lock(2, 1), Err(None));
    assert_eq!(
        outcome(d.try_increase_channel_lock(&h.module, &h.buyer, &one, &1)),
        Err(None)
    );
    assert_eq!(h.settle(1, &rogue, 1, 0), Err(None));
    assert_eq!(outcome(d.try_release_channel(&h.module, &one)), Err(None));
    assert_eq!(h.balances(), (4 * USDC, USDC, 1));

    h.env.mock_all_auths();
    d.withdraw(&h.buyer, &USDC);
    assert_eq!(h.signers(), vec![h.buyer.clone()]);
    d.rotate_signing_key(&h.buyer, &two);
    assert_eq!(h.signers(), vec![h.buyer.clone()]);
    d.bump_nonce_floor(&h.buyer, &1);
    assert_eq!(h.signers(), vec![h.buyer.clone()]);
    d.propose_channel_module(&rogue);
    assert_eq!(h.signers(), vec![h.admin.clone()]);
    d.activate_channel_module(&rogue);
    assert_eq!(h.signers(), vec![h.admin.clone()]);
}

#[test]
fn solvency_check_rejects_inconsistent_accounts() {
    let h = Harness::new();
    let good = h.deposit(5 * USDC).unwrap();
    let edits: [&dyn Fn(&mut BuyerAccount); 4] = [
        &|a| a.available += 1,
        &|a| a.total_deposited += 1,
        &|a| {
            a.available += 1;
            a.locked -= 1;
        },
        &|a| {
            a.total_settled -= 1;
            a.available += 1;
        },
    ];
    for edit in edits {
        let mut bad = good.clone();
        edit(&mut bad);
        assert_eq!(bad.check_solvency(), Err(DepositsError::SolvencyViolation));
        h.env.as_contract(&h.contract, || {
            assert_eq!(
                save_buyer(&h.env, &bad),
                Err(DepositsError::SolvencyViolation)
            );
        });
    }
}
