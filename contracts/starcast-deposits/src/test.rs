extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Events as _, IssuerFlags, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    ContractExecutable, Event, InvokeError, String as SorobanString,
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

/// Stands in for a channel module: a contract that can replace its own code.
#[contract]
struct Module;

#[contractimpl]
impl Module {
    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(wasm_hash));
    }
}

struct Harness {
    env: Env,
    contract: Address,
    deposits: StarcastDepositsClient<'static>,
    admin: Address,
    treasury: Address,
    asset: StellarAssetClient<'static>,
    token: TokenClient<'static>,
    module: Address,
    buyer: Address,
}

impl Harness {
    /// Custody with one authorized module, approved by a buyer holding 100 USDC outside custody.
    fn new() -> Self {
        Self::with_delay(0).admitted()
    }

    fn admitted(self) -> Self {
        self.admit(&self.module);
        self.deposits.approve_module(&self.buyer, &self.module);
        self
    }

    /// The token's issuer can block holders, as Circle can with USDC.
    fn with_delay(delay: u32) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        let token = env.register_stellar_asset_contract_v2(Address::generate(&env));
        token.issuer().set_flag(IssuerFlags::RevocableFlag);
        Self::with_token(env, token.address(), delay)
    }

    fn with_token(env: Env, token_id: Address, delay: u32) -> Self {
        env.ledger().set_sequence_number(START_LEDGER);
        let admin = Address::generate(&env);
        let contract = env.register(StarcastDeposits, (admin.clone(), token_id.clone(), delay));
        let asset = StellarAssetClient::new(&env, &token_id);
        let buyer = Address::generate(&env);
        asset.mint(&buyer, &(100 * USDC));
        Self {
            deposits: StarcastDepositsClient::new(&env, &contract),
            token: TokenClient::new(&env, &token_id),
            treasury: Address::generate(&env),
            module: env.register(Module, ()),
            asset,
            contract,
            admin,
            buyer,
            env,
        }
    }

    /// Propose and activate a module. Needs a custody contract without a timelock.
    fn admit(&self, module: &Address) {
        self.deposits.propose_channel_module(module);
        self.deposits.activate_channel_module(module);
    }

    fn propose(&self, module: &Address) -> Outcome<u32> {
        outcome(self.deposits.try_propose_channel_module(module))
    }

    fn activate(&self) -> Outcome<()> {
        outcome(self.deposits.try_activate_channel_module(&self.module))
    }

    fn advance(&self, ledgers: u32) {
        let now = self.env.ledger().sequence();
        self.env.ledger().set_sequence_number(now + ledgers);
    }

    fn assert_events<const N: usize>(&self, events: [&dyn Event; N]) {
        assert_eq!(
            self.env.events().all().filter_by_contract(&self.contract),
            events.map(|e| e.to_xdr(&self.env, &self.contract))
        );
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

    fn increase(&self, channel: u8, delta: i128) -> Outcome<()> {
        outcome(self.deposits.try_increase_channel_lock(
            &self.module,
            &self.buyer,
            &self.id(channel),
            &delta,
        ))
    }

    fn release(&self, channel: u8) -> Outcome<i128> {
        outcome(
            self.deposits
                .try_release_channel(&self.module, &self.id(channel)),
        )
    }

    fn settle(&self, channel: u8, seller: &Address, spent: i128, fee: i128) -> Outcome<i128> {
        outcome(self.deposits.try_settle_channel(
            &self.module,
            &self.id(channel),
            seller,
            &spent,
            &fee,
            &self.treasury,
        ))
    }

    /// `(available, locked, active_channels)`, after checking the account and the real balance.
    fn balances(&self) -> (i128, i128, u32) {
        let a = self.deposits.get_buyer(&self.buyer);
        assert_eq!(a.check_solvency(), Ok(()));
        assert_eq!(
            self.token.balance(&self.contract),
            a.available + a.locked + self.deposits.get_unpaid_fee(&self.treasury)
        );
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
    h.assert_events([&Deposited {
        buyer: h.buyer.clone(),
        buyer_ed25519_pk: h.id(1),
        amount: 5 * USDC,
        available: 5 * USDC,
    }]);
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
    h.assert_events([&Withdrawn {
        buyer: h.buyer.clone(),
        amount: 2 * USDC,
        available: 6 * USDC,
    }]);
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
    // Changing the key has to raise the floor too, and cannot any more.
    assert_eq!(
        outcome(h.deposits.try_rotate_signing_key(&h.buyer, &h.id(2))),
        fails_with(DepositsError::ArithmeticOverflow)
    );
    assert_eq!(h.deposits.get_buyer(&h.buyer).buyer_ed25519_pk, h.id(1));
}

#[test]
fn only_a_changed_signing_key_raises_the_nonce_floor() {
    let h = Harness::new();
    let floor = || h.deposits.get_buyer(&h.buyer).reserve_nonce_floor;
    let deposit = |key: u8| h.deposits.deposit(&h.buyer, &h.id(key), &USDC);
    let bumped = |reserve_nonce_floor: u64| NonceFloorBumped {
        buyer: h.buyer.clone(),
        reserve_nonce_floor,
    };
    deposit(1);
    deposit(1);
    assert_eq!(floor(), 0);

    deposit(2);
    h.assert_events([
        &bumped(1),
        &Deposited {
            buyer: h.buyer.clone(),
            buyer_ed25519_pk: h.id(2),
            amount: USDC,
            available: 3 * USDC,
        },
    ]);
    assert_eq!(floor(), 1);

    let rotated = |key: u8| SigningKeyRotated {
        buyer: h.buyer.clone(),
        buyer_ed25519_pk: h.id(key),
    };
    h.deposits.rotate_signing_key(&h.buyer, &h.id(2));
    h.assert_events([&rotated(2)]);
    assert_eq!(floor(), 1);
    h.deposits.rotate_signing_key(&h.buyer, &h.id(1));
    h.assert_events([&bumped(2), &rotated(1)]);
    assert_eq!(floor(), 2);
}

// ---- Modules -------------------------------------------------------------------------------

/// Without an upper bound, a delay could make every proposal overflow and lock all modules out.
#[test]
fn the_constructor_bounds_the_module_delay() {
    let h = Harness::new();
    let construct = |delay: u32| {
        h.env.as_contract(&h.contract, || {
            let (admin, token) = (h.admin.clone(), h.token.address.clone());
            StarcastDeposits::__constructor(h.env.clone(), admin, token, delay)
        })
    };
    for delay in [0, DELAY, 518_400] {
        assert_eq!(construct(delay), Ok(()));
        assert_eq!(h.deposits.get_config().pending_module_delay, delay);
    }
    for delay in [518_401, u32::MAX] {
        assert_eq!(construct(delay), Err(DepositsError::InvalidConfig));
    }

    // The longest delay still admits a module.
    let h = Harness::with_delay(MAX_PENDING_MODULE_DELAY_LEDGERS);
    assert_eq!(h.propose(&h.module), Ok(START_LEDGER + 518_400));
    h.advance(518_400);
    assert_eq!(h.activate(), Ok(()));
}

#[test]
fn modules_are_admitted_only_after_the_timelock() {
    let h = Harness::with_delay(DELAY);
    h.deposit(USDC).unwrap();
    h.deposits.approve_module(&h.buyer, &h.module);
    assert_eq!(h.activate(), fails_with(DepositsError::ModuleNotPending));

    assert_eq!(h.propose(&h.module), Ok(START_LEDGER + DELAY));
    let pending = h.deposits.get_pending_module(&h.module).unwrap();
    assert_eq!(
        Some(Executable::Wasm(pending.wasm_hash.clone())),
        h.module.executable()
    );
    assert_eq!(
        (pending.activate_at_ledger, pending.expires_at_ledger),
        (START_LEDGER + DELAY, START_LEDGER + DELAY + 17_280)
    );
    h.propose(&h.module).unwrap();
    h.assert_events([&ChannelModuleProposed {
        channel_mod: h.module.clone(),
        activate_at_ledger: pending.activate_at_ledger,
        expires_at_ledger: pending.expires_at_ledger,
        wasm_hash: pending.wasm_hash,
    }]);
    h.advance(DELAY - 1);
    assert_eq!(
        h.activate(),
        fails_with(DepositsError::ModuleTimelockActive)
    );
    assert_eq!(
        h.lock(1, USDC),
        fails_with(DepositsError::ModuleNotAuthorized)
    );

    // Proposing again restarts the timelock.
    h.propose(&h.module).unwrap();
    h.advance(DELAY - 1);
    assert_eq!(
        h.activate(),
        fails_with(DepositsError::ModuleTimelockActive)
    );
    assert!(!h.deposits.is_authorized_module(&h.module));
    h.advance(1);
    assert_eq!(h.activate(), Ok(()));
    assert!(h.deposits.is_authorized_module(&h.module));
    assert_eq!(h.deposits.get_pending_module(&h.module), None);
    h.lock(1, USDC).unwrap();

    assert_eq!(h.activate(), fails_with(DepositsError::ModuleNotPending));
    assert_eq!(
        h.propose(&h.module),
        fails_with(DepositsError::ModuleAlreadyAuthorized)
    );
}

#[test]
fn only_deployed_wasm_can_be_proposed() {
    let h = Harness::new();
    let missing_account = Address::from_string(&SorobanString::from_str(&h.env, ACCOUNT));
    let existing_account = h
        .env
        .register_stellar_asset_contract_v2(h.admin.clone())
        .issuer()
        .address();
    assert_eq!(existing_account.executable(), Some(Executable::Account));
    let undeployed = Address::generate(&h.env);
    for bad in [
        missing_account,
        existing_account,
        undeployed,
        h.token.address.clone(),
    ] {
        assert_eq!(h.propose(&bad), fails_with(DepositsError::ModuleNotWasm));
        assert_eq!(h.deposits.get_pending_module(&bad), None);
    }
}

#[test]
fn proposals_expire_and_can_be_cancelled() {
    let h = Harness::with_delay(DELAY);
    h.propose(&h.module).unwrap();
    h.advance(DELAY + MODULE_PROPOSAL_WINDOW_LEDGERS + 1);
    assert_eq!(
        h.activate(),
        fails_with(DepositsError::ModuleProposalExpired)
    );
    assert!(!h.deposits.is_authorized_module(&h.module));

    let cancel = || outcome(h.deposits.try_cancel_channel_module(&h.module));
    h.propose(&h.module).unwrap();
    assert_eq!(cancel(), Ok(()));
    h.assert_events([&ChannelModuleCancelled {
        channel_mod: h.module.clone(),
    }]);
    assert_eq!(h.deposits.get_pending_module(&h.module), None);
    assert_eq!(cancel(), fails_with(DepositsError::ModuleNotPending));
    h.advance(DELAY);
    assert_eq!(h.activate(), fails_with(DepositsError::ModuleNotPending));

    // The last ledger of the window is still in time.
    h.propose(&h.module).unwrap();
    h.advance(DELAY + MODULE_PROPOSAL_WINDOW_LEDGERS);
    assert_eq!(h.activate(), Ok(()));
    assert_eq!(cancel(), fails_with(DepositsError::ModuleNotPending));
    assert!(h.deposits.is_authorized_module(&h.module));
}

#[test]
fn a_module_that_changes_its_code_must_be_proposed_again() {
    let h = Harness::with_delay(DELAY);
    h.propose(&h.module).unwrap();
    let new_code = h.env.upload(Module);
    ModuleClient::new(&h.env, &h.module).upgrade(&new_code);
    h.advance(DELAY);
    assert_eq!(h.activate(), fails_with(DepositsError::ModuleWasmMismatch));
    assert!(!h.deposits.is_authorized_module(&h.module));

    h.propose(&h.module).unwrap();
    let pending = h.deposits.get_pending_module(&h.module).unwrap();
    assert_eq!(pending.wasm_hash, new_code);
    assert_eq!(
        h.activate(),
        fails_with(DepositsError::ModuleTimelockActive)
    );
    h.advance(DELAY);
    assert_eq!(h.activate(), Ok(()));
}

#[test]
fn a_module_locks_only_the_funds_of_buyers_who_approved_it() {
    let h = Harness::with_delay(0);
    h.admit(&h.module);
    h.deposit(10 * USDC).unwrap();
    let approved = |buyer: &Address| h.deposits.is_module_approved(buyer, &h.module);
    let refused = || fails_with(DepositsError::ModuleNotApprovedByBuyer);
    assert!(!approved(&h.buyer));
    assert_eq!(h.lock(1, USDC), refused());

    // Neither another buyer's approval nor one for another module counts.
    let other = h.env.register(Module, ());
    h.deposits
        .approve_module(&Address::generate(&h.env), &h.module);
    h.deposits.approve_module(&h.buyer, &other);
    assert_eq!(h.lock(1, USDC), refused());
    let account = Address::from_string(&SorobanString::from_str(&h.env, ACCOUNT));
    assert_eq!(
        outcome(h.deposits.try_approve_module(&h.buyer, &account)),
        fails_with(DepositsError::InvalidModuleAddress)
    );

    h.deposits.approve_module(&h.buyer, &h.module);
    h.assert_events([&ModuleApproved {
        buyer: h.buyer.clone(),
        channel_mod: h.module.clone(),
    }]);
    assert!(approved(&h.buyer));
    for channel in 1..=2 {
        h.lock(channel, 2 * USDC).unwrap();
    }

    // Revoking stops new channels only.
    h.deposits.revoke_module_approval(&h.buyer, &h.module);
    h.assert_events([&ModuleApprovalRevoked {
        buyer: h.buyer.clone(),
        channel_mod: h.module.clone(),
    }]);
    assert!(!approved(&h.buyer));
    assert_eq!(h.lock(3, USDC), refused());
    h.increase(1, USDC).unwrap();
    assert_eq!(
        h.settle(1, &Address::generate(&h.env), USDC, 0),
        Ok(2 * USDC)
    );
    assert_eq!(h.release(2), Ok(2 * USDC));
    assert_eq!(h.balances(), (9 * USDC, 0, 0));

    h.deposits.approve_module(&h.buyer, &h.module);
    h.lock(3, USDC).unwrap();
}

/// An approval that is in use must not be archived, however long ago the buyer gave it.
#[test]
fn opening_channels_keeps_the_approval_alive() {
    let h = Harness::new();
    h.deposit(10 * USDC).unwrap();
    let approval_ttl = || {
        h.env.as_contract(&h.contract, || {
            let key = DepositKey::BuyerApprovedModule(h.buyer.clone(), h.module.clone());
            h.env.storage().persistent().get_ttl(&key)
        })
    };
    let given = approval_ttl();
    assert_eq!(given, 518_400);

    // Nothing to extend yet, and a refused lock extends nothing.
    h.advance(DELAY);
    h.lock(1, USDC).unwrap();
    assert_eq!(approval_ttl(), given - DELAY);
    h.advance(given - DELAY - TTL_THRESHOLD + 1);
    assert_eq!(approval_ttl(), TTL_THRESHOLD - 1);
    assert_eq!(
        h.lock(2, 100 * USDC),
        fails_with(DepositsError::InsufficientAvailable)
    );
    assert_eq!(approval_ttl(), TTL_THRESHOLD - 1);

    h.lock(2, USDC).unwrap();
    assert_eq!(approval_ttl(), given);

    // A channel a day for a hundred days, after a single approval.
    for day in 0..100 {
        h.advance(DELAY);
        h.lock(3 + day, 1).unwrap();
        h.release(3 + day).unwrap();
        assert!(approval_ttl() >= TTL_THRESHOLD);
    }
}

#[test]
fn a_frozen_module_can_only_wind_down() {
    let h = Harness::new();
    h.deposit(10 * USDC).unwrap();
    for channel in 1..=2 {
        h.lock(channel, 2 * USDC).unwrap();
    }
    let other = h.env.register(Module, ());
    let freeze = |module: &Address| outcome(h.deposits.try_freeze_channel_module(module));
    assert_eq!(
        freeze(&other),
        fails_with(DepositsError::ModuleNotAuthorized)
    );
    assert!(!h.deposits.is_module_frozen(&h.module));

    assert_eq!(freeze(&h.module), Ok(()));
    h.assert_events([&ChannelModuleFrozen {
        channel_mod: h.module.clone(),
    }]);
    assert!(h.deposits.is_module_frozen(&h.module));
    assert!(h.deposits.is_authorized_module(&h.module));
    assert_eq!(h.lock(3, USDC), fails_with(DepositsError::ModuleFrozen));
    assert_eq!(h.increase(1, USDC), fails_with(DepositsError::ModuleFrozen));
    assert_eq!(h.settle(1, &Address::generate(&h.env), USDC, 0), Ok(USDC));
    assert_eq!(h.release(2), Ok(2 * USDC));
    assert_eq!(h.balances(), (9 * USDC, 0, 0));

    // There is no way back, and other modules are unaffected.
    assert_eq!(freeze(&h.module), Ok(()));
    assert_eq!(
        h.propose(&h.module),
        fails_with(DepositsError::ModuleAlreadyAuthorized)
    );
    h.admit(&other);
    h.deposits.approve_module(&h.buyer, &other);
    h.deposits
        .lock_for_channel(&other, &h.buyer, &h.id(3), &USDC);
}

// ---- Locks and settlement ------------------------------------------------------------------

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
    assert_eq!(h.token.balance(&h.treasury), USDC / 4);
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

/// A treasury that cannot take the token must not keep sellers from being paid.
#[test]
fn a_refused_fee_is_kept_for_the_treasury() {
    let h = Harness::new();
    let seller = Address::generate(&h.env);
    h.deposit(10 * USDC).unwrap();
    for channel in 1..=4 {
        h.lock(channel, 2 * USDC).unwrap();
    }
    let claim = || outcome(h.deposits.try_claim_unpaid_fee(&h.treasury));
    assert_eq!(claim(), fails_with(DepositsError::NoUnpaidFee));

    h.asset.set_authorized(&h.treasury, &false);
    for (channel, fee) in [(1, 100), (2, 23)] {
        assert_eq!(h.settle(channel, &seller, USDC, fee), Ok(USDC));
        h.assert_events([&TreasuryFeeDeferred {
            channel_mod: h.module.clone(),
            channel_id: h.id(channel),
            treasury: h.treasury.clone(),
            amount: fee,
        }]);
    }
    // Nothing to defer when there is no fee.
    assert_eq!(h.settle(3, &seller, USDC, 0), Ok(USDC));
    h.assert_events([]);
    assert_eq!(h.token.balance(&seller), 3 * USDC - 123);
    assert_eq!(h.deposits.get_unpaid_fee(&h.treasury), 123);
    assert_eq!(h.balances(), (5 * USDC, 2 * USDC, 1));

    // A claim that is refused as well keeps the debt.
    assert_eq!(claim(), fails_with(DepositsError::TransferRefused));
    assert_eq!(h.deposits.get_unpaid_fee(&h.treasury), 123);

    h.asset.set_authorized(&h.treasury, &true);
    // Later fees arrive directly, and anyone may fetch the earlier ones, once.
    assert_eq!(h.settle(4, &seller, USDC, 7), Ok(USDC));
    assert_eq!(h.token.balance(&h.treasury), 7);
    h.env.set_auths(&[]);
    assert_eq!(claim(), Ok(123));
    h.assert_events([&UnpaidFeeClaimed {
        treasury: h.treasury.clone(),
        amount: 123,
    }]);
    assert_eq!(h.token.balance(&h.treasury), 130);
    assert_eq!(h.deposits.get_unpaid_fee(&h.treasury), 0);
    assert_eq!(claim(), fails_with(DepositsError::NoUnpaidFee));
    assert_eq!(h.balances(), (6 * USDC, 0, 0));
}

/// The seller's own payout still has to work, or the settlement would burn their voucher.
#[test]
fn a_refused_seller_payout_reverts_the_settlement() {
    let h = Harness::new();
    let seller = Address::generate(&h.env);
    h.deposit(2 * USDC).unwrap();
    h.lock(1, USDC).unwrap();
    h.asset.set_authorized(&seller, &false);
    assert_eq!(
        h.settle(1, &seller, USDC, 100),
        fails_with(DepositsError::TransferRefused)
    );
    assert_eq!(h.token.balance(&h.treasury), 0);
    assert_eq!(h.balances(), (USDC, USDC, 1));
}

mod broken_token {
    use soroban_sdk::{contract, contractimpl, Address, Env};

    /// Token that crashes, rather than refusing with an error, when it should pay `victim`.
    #[contract]
    pub struct BrokenToken;

    #[contractimpl]
    impl BrokenToken {
        pub fn set_victim(env: Env, victim: Address) {
            env.storage().instance().set(&0, &victim);
        }

        pub fn balance(env: Env, id: Address) -> i128 {
            env.storage().persistent().get(&id).unwrap_or(0)
        }

        pub fn mint(env: Env, to: Address, amount: i128) {
            let new = Self::balance(env.clone(), to.clone()) + amount;
            env.storage().persistent().set(&to, &new);
        }

        pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
            assert_ne!(env.storage().instance().get(&0), Some(to.clone()));
            Self::mint(env.clone(), from, -amount);
            Self::mint(env, to, amount);
        }
    }
}

#[test]
fn a_fee_transfer_that_crashes_reverts_the_settlement() {
    let env = Env::default();
    env.mock_all_auths();
    let token = env.register(broken_token::BrokenToken, ());
    let h = Harness::with_token(env, token.clone(), 0).admitted();
    broken_token::BrokenTokenClient::new(&h.env, &token).set_victim(&h.treasury);
    let seller = Address::generate(&h.env);
    h.deposit(2 * USDC).unwrap();
    h.lock(1, USDC).unwrap();
    assert_eq!(
        h.settle(1, &seller, USDC, 100),
        fails_with(DepositsError::ExternalCallFailed)
    );
    assert_eq!(h.token.balance(&seller), 0);
    assert_eq!(h.deposits.get_unpaid_fee(&h.treasury), 0);
    assert_eq!(h.balances(), (USDC, USDC, 1));
}

#[test]
fn a_module_cannot_touch_another_modules_locks() {
    let h = Harness::new();
    h.deposit(3 * USDC).unwrap();
    h.lock(1, USDC).unwrap();
    let other = h.env.register(Module, ());
    h.admit(&other);
    h.deposits.approve_module(&h.buyer, &other);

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
    let rogue = h.env.register(Module, ());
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
    assert_eq!(outcome(d.try_cancel_channel_module(&rogue)), Err(None));
    assert_eq!(outcome(d.try_freeze_channel_module(&h.module)), Err(None));
    assert_eq!(outcome(d.try_approve_module(&h.buyer, &rogue)), Err(None));
    assert_eq!(
        outcome(d.try_revoke_module_approval(&h.buyer, &h.module)),
        Err(None)
    );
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
    d.bump_nonce_floor(&h.buyer, &2);
    assert_eq!(h.signers(), vec![h.buyer.clone()]);
    d.approve_module(&h.buyer, &rogue);
    assert_eq!(h.signers(), vec![h.buyer.clone()]);
    d.revoke_module_approval(&h.buyer, &rogue);
    assert_eq!(h.signers(), vec![h.buyer.clone()]);
    for step in [
        StarcastDepositsClient::cancel_channel_module,
        StarcastDepositsClient::activate_channel_module,
        StarcastDepositsClient::freeze_channel_module,
    ] {
        if !d.is_authorized_module(&rogue) {
            d.propose_channel_module(&rogue);
            assert_eq!(h.signers(), vec![h.admin.clone()]);
        }
        step(d, &rogue);
        assert_eq!(h.signers(), vec![h.admin.clone()]);
    }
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
