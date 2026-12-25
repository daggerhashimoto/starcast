extern crate std;

use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, Events as _, IssuerFlags, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    xdr, Bytes, Event, InvokeError, String as SorobanString,
};
use starcast_deposits::{
    DepositsError, StarcastDeposits, StarcastDepositsClient as RealDepositsClient,
    MODULE_PROPOSAL_WINDOW_LEDGERS,
};
use std::{
    env as host_env, fs,
    ops::{Deref, DerefMut},
    path::PathBuf,
    println, vec,
    vec::Vec,
};

const USDC: i128 = 10_000_000;
const START_LEDGER: u32 = 1_000;
const TIMEOUT: u32 = DEFAULT_CLOSE_TIMEOUT_LEDGERS;
const MAX_TTL: u32 = DEFAULT_MAX_SESSION_TTL_LEDGERS;
const TESTNET_PASSPHRASE: &str = "Test SDF Network ; September 2015";
const PUBLIC_PASSPHRASE: &str = "Public Global Stellar Network ; September 2015";
/// An account that does not exist on the test ledger, so it cannot receive the token.
const UNFUNDED_ACCOUNT: &str = "GAL4W6P3FNASB4VR5RS6IGMNNYELFDUBH7VQDZFEACBZXBPBQCAM5QIF";

/// `Err(Some(e))` is a typed contract error; `Err(None)` is a host abort such as a failed
/// `ed25519_verify` or `require_auth`.
type Outcome<T, E = ChannelsError> = Result<T, Option<E>>;

fn outcome<T, C, E>(r: Result<Result<T, C>, Result<E, InvokeError>>) -> Outcome<T, E> {
    match r {
        Ok(Ok(v)) => Ok(v),
        Err(Ok(e)) => Err(Some(e)),
        _ => Err(None),
    }
}

fn fails_with<T>(e: ChannelsError) -> Outcome<T> {
    Err(Some(e))
}

fn network_id(env: &Env, passphrase: &str) -> [u8; 32] {
    env.crypto()
        .sha256(&Bytes::from_slice(env, passphrase.as_bytes()))
        .to_array()
}

fn sign(env: &Env, sk: &SigningKey, preimage: &Bytes) -> BytesN<64> {
    let raw: Vec<u8> = preimage.iter().collect();
    BytesN::from_array(env, &sk.sign(&raw).to_bytes())
}

struct Buyer {
    address: Address,
    sk: SigningKey,
}

/// What a buyer hands to a seller: the signed fields and the salt behind `channel_id`.
#[derive(Clone)]
struct Reserve {
    auth: ReserveAuth,
    salt: BytesN<16>,
}

impl Deref for Reserve {
    type Target = ReserveAuth;

    fn deref(&self) -> &ReserveAuth {
        &self.auth
    }
}

impl DerefMut for Reserve {
    fn deref_mut(&mut self) -> &mut ReserveAuth {
        &mut self.auth
    }
}

struct Harness {
    env: Env,
    custody: Address,
    deposits: RealDepositsClient<'static>,
    contract: Address,
    channels: StarcastChannelsClient<'static>,
    admin: Address,
    treasury: Address,
    asset: StellarAssetClient<'static>,
    token: TokenClient<'static>,
}

impl Harness {
    fn new() -> Self {
        Self::with_wasm(None).activated()
    }

    fn activated(self) -> Self {
        self.deposits.activate_channel_module(&self.contract);
        self
    }

    /// Real custody and channels contracts, native or from `(deposits, channels)` WASM. The
    /// channels contract is proposed but not yet activated.
    fn with_wasm(wasm: Option<(&[u8], &[u8])>) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.cost_estimate().disable_resource_limits();
        env.ledger().set_sequence_number(START_LEDGER);
        env.ledger()
            .set_network_id(network_id(&env, TESTNET_PASSPHRASE));
        let admin = Address::generate(&env);
        let treasury = Address::generate(&env);
        let token = env.register_stellar_asset_contract_v2(Address::generate(&env));
        // The issuer can block holders, as Circle can with USDC.
        token.issuer().set_flag(IssuerFlags::RevocableFlag);
        let token_id = token.address();

        let deposits_args = (admin.clone(), token_id.clone(), 0u32);
        let custody = match wasm {
            Some((deposits_wasm, _)) => env.register(deposits_wasm, deposits_args),
            None => env.register(StarcastDeposits, deposits_args),
        };
        let channels_args = (
            admin.clone(),
            custody.clone(),
            treasury.clone(),
            DEFAULT_PROTOCOL_FEE_BPS,
            TIMEOUT,
            MAX_TTL,
        );
        let contract = match wasm {
            Some((_, channels_wasm)) => env.register(channels_wasm, channels_args),
            None => env.register(StarcastChannels, channels_args),
        };
        let deposits = RealDepositsClient::new(&env, &custody);
        deposits.propose_channel_module(&contract);
        Self {
            deposits,
            channels: StarcastChannelsClient::new(&env, &contract),
            asset: StellarAssetClient::new(&env, &token_id),
            token: TokenClient::new(&env, &token_id),
            custody,
            contract,
            admin,
            treasury,
            env,
        }
    }

    fn now(&self) -> u32 {
        self.env.ledger().sequence()
    }

    fn advance(&self, ledgers: u32) {
        self.env.ledger().set_sequence_number(self.now() + ledgers);
    }

    fn pk(&self, sk: &SigningKey) -> BytesN<32> {
        BytesN::from_array(&self.env, &sk.verifying_key().to_bytes())
    }

    fn hash(&self, fill: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[fill; 32])
    }

    /// A buyer whose signing key comes from `seed`, with `deposit` stroops in custody, who has
    /// approved the channels contract.
    fn buyer(&self, seed: u8, deposit: i128) -> Buyer {
        let buyer = Buyer {
            address: Address::generate(&self.env),
            sk: SigningKey::from_bytes(&[seed; 32]),
        };
        self.asset.mint(&buyer.address, &deposit);
        self.deposits
            .deposit(&buyer.address, &self.pk(&buyer.sk), &deposit);
        self.deposits.approve_module(&buyer.address, &self.contract);
        buyer
    }

    fn seller(&self) -> Address {
        Address::generate(&self.env)
    }

    fn domain(&self) -> WireDomain {
        WireDomain::for_contract(&self.env, &self.contract).unwrap()
    }

    fn reserve(&self, buyer: &Buyer, seller: &Address, salt: u8, amount: i128) -> Reserve {
        let salt = BytesN::from_array(&self.env, &[salt; 16]);
        Reserve {
            auth: ReserveAuth {
                buyer: buyer.address.clone(),
                seller: seller.clone(),
                channel_id: compute_channel_id(&self.env, &self.pk(&buyer.sk), seller, &salt),
                max_amount_stroops: amount,
                deadline_ledger: self.now() + 24,
                session_ttl_ledgers: MAX_TTL,
                reserve_nonce: 0,
            },
            salt,
        }
    }

    fn sign_reserve(&self, sk: &SigningKey, domain: &WireDomain, r: &ReserveAuth) -> BytesN<64> {
        sign(&self.env, sk, &build_reserve_preimage(&self.env, domain, r))
    }

    fn sign_top_up(&self, sk: &SigningKey, domain: &WireDomain, t: &TopUpAuth) -> BytesN<64> {
        sign(&self.env, sk, &build_top_up_preimage(&self.env, domain, t))
    }

    fn sign_spending(&self, sk: &SigningKey, domain: &WireDomain, s: &SpendingAuth) -> BytesN<64> {
        sign(
            &self.env,
            sk,
            &build_spending_preimage(&self.env, domain, s),
        )
    }

    fn try_open(&self, reserve: &Reserve, sig: &BytesN<64>) -> Outcome<ChannelRecord> {
        outcome(
            self.channels
                .try_open_channel(&reserve.auth, &reserve.salt, sig),
        )
    }

    /// Sign `reserve` correctly and submit it.
    fn open_signed(&self, buyer: &Buyer, reserve: &Reserve) -> Outcome<ChannelRecord> {
        self.try_open(
            reserve,
            &self.sign_reserve(&buyer.sk, &self.domain(), reserve),
        )
    }

    fn open(&self, buyer: &Buyer, seller: &Address, salt: u8, amount: i128) -> ChannelRecord {
        self.open_signed(buyer, &self.reserve(buyer, seller, salt, amount))
            .unwrap()
    }

    fn raise(&self, channel: &ChannelRecord, total: i128) -> TopUpAuth {
        TopUpAuth {
            channel_id: channel.channel_id.clone(),
            new_reserved_stroops: total,
            deadline_ledger: self.now() + 24,
            seller: channel.seller.clone(),
        }
    }

    fn top_up_signed(&self, sk: &SigningKey, topup: &TopUpAuth) -> Outcome<ChannelRecord> {
        outcome(
            self.channels
                .try_top_up_channel(topup, &self.sign_top_up(sk, &self.domain(), topup)),
        )
    }

    fn voucher(&self, channel: &ChannelRecord, seq: u64, amount: i128) -> SpendingAuth {
        SpendingAuth {
            channel_id: channel.channel_id.clone(),
            seq,
            cumulative_amount_stroops: amount,
            usage_hash: self.hash(0xAA),
            receipt_hash: self.hash(0x55),
        }
    }

    fn try_close(&self, spending: &SpendingAuth, sig: &BytesN<64>) -> Outcome<ChannelRecord> {
        outcome(self.channels.try_close_channel(spending, sig))
    }

    fn try_verify(&self, spending: &SpendingAuth, sig: &BytesN<64>) -> Outcome<bool> {
        outcome(self.channels.try_verify_spending_readonly(spending, sig))
    }

    fn close_signed(&self, sk: &SigningKey, spending: &SpendingAuth) -> Outcome<ChannelRecord> {
        self.try_close(spending, &self.sign_spending(sk, &self.domain(), spending))
    }

    fn request_close(&self, channel: &ChannelRecord) -> Outcome<ChannelRecord> {
        outcome(self.channels.try_request_close(&channel.channel_id))
    }

    fn finalize(&self, channel: &ChannelRecord) -> Outcome<ChannelRecord> {
        outcome(
            self.channels
                .try_finalize_timeout_close(&channel.channel_id),
        )
    }

    /// The single event the channels contract published in the last invocation.
    fn assert_event(&self, event: impl Event) {
        assert_eq!(
            self.env.events().all().filter_by_contract(&self.contract),
            [event.to_xdr(&self.env, &self.contract)] as [xdr::ContractEvent; 1]
        );
    }

    fn signers(&self) -> Vec<Address> {
        self.env.auths().into_iter().map(|(who, _)| who).collect()
    }

    /// `(available, locked, active_channels)` of one buyer.
    fn balances(&self, buyer: &Buyer) -> (i128, i128, u32) {
        let a = self.deposits.get_buyer(&buyer.address);
        (a.available, a.locked, a.active_channels)
    }

    fn unpaid_fee(&self) -> i128 {
        self.deposits.get_unpaid_fee(&self.treasury)
    }

    /// Every account balances, custody holds exactly what it owes to buyers and the treasury, each
    /// buyer's `locked` equals the reserves of their open channels, and the channels contract holds
    /// nothing.
    fn assert_solvent(&self, buyers: &[&Buyer], open: &[&ChannelRecord]) {
        let mut owed = 0;
        for buyer in buyers {
            let a = self.deposits.get_buyer(&buyer.address);
            assert_eq!(
                a.total_deposited,
                a.available + a.locked + a.total_settled + a.total_withdrawn
            );
            assert!([a.available, a.locked, a.total_settled, a.total_withdrawn]
                .iter()
                .all(|v| *v >= 0));
            let mine = open.iter().filter(|c| c.buyer == buyer.address);
            assert_eq!(a.active_channels as usize, mine.clone().count());
            let reserved: i128 = mine
                .map(|c| {
                    let c = self.channels.get_channel(&c.channel_id);
                    assert_ne!(c.status, ChannelStatus::Closed);
                    let lock = self
                        .deposits
                        .get_channel_lock(&self.contract, &c.channel_id);
                    assert_eq!(lock.locked_stroops, c.reserved_stroops);
                    assert_eq!(lock.buyer, c.buyer);
                    c.reserved_stroops
                })
                .sum();
            assert_eq!(a.locked, reserved);
            owed += a.available + a.locked;
        }
        assert_eq!(self.token.balance(&self.custody), owed + self.unpaid_fee());
        assert_eq!(self.token.balance(&self.contract), 0);
    }
}

// ---- Configuration and authorization -------------------------------------------------------

#[test]
fn constructor_enforces_its_bounds() {
    let h = Harness::new();
    let construct = |custody: &Address, treasury: &Address, fee: u32, timeout: u32, ttl: u32| {
        h.env.as_contract(&h.contract, || {
            StarcastChannels::__constructor(
                h.env.clone(),
                h.admin.clone(),
                custody.clone(),
                treasury.clone(),
                fee,
                timeout,
                ttl,
            )
        })
    };
    for (fee, timeout, ttl) in [(500, 720, 1), (0, 60, 51_840)] {
        assert_eq!(
            construct(&h.custody, &h.treasury, fee, timeout, ttl),
            Ok(())
        );
    }
    for (fee, timeout, ttl) in [
        (501, 180, 1),
        (250, 0, 1),
        (250, 59, 1),
        (250, 721, 1),
        (250, 180, 0),
        (250, 180, 51_841),
        (250, 180, u32::MAX),
    ] {
        assert_eq!(
            construct(&h.custody, &h.treasury, fee, timeout, ttl),
            Err(ChannelsError::InvalidConfig)
        );
    }
    // Neither contract could ever pay out a fee that it was sent.
    for treasury in [&h.custody, &h.contract] {
        assert_eq!(
            construct(&h.custody, treasury, 250, 180, 1),
            Err(ChannelsError::InvalidConfig)
        );
    }
    let account = Address::from_string(&SorobanString::from_str(&h.env, UNFUNDED_ACCOUNT));
    assert_eq!(
        construct(&account, &h.treasury, 250, 180, 1),
        Err(ChannelsError::InvalidContractAddress)
    );
}

#[test]
fn every_state_change_requires_the_right_authorization() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let a = h.open(&buyer, &seller, 1, USDC);
    assert_eq!(h.signers(), vec![seller.clone()]);
    let b = h.open(&buyer, &seller, 2, USDC);
    let c = h.open(&buyer, &seller, 3, USDC);

    let fresh = h.reserve(&buyer, &seller, 4, USDC);
    let fresh_sig = h.sign_reserve(&buyer.sk, &h.domain(), &fresh);
    let raise = h.raise(&a, 2 * USDC);
    let voucher = h.voucher(&a, 1, USDC);
    let voucher_sig = h.sign_spending(&buyer.sk, &h.domain(), &voucher);

    // A valid buyer signature is not enough: the seller has to submit it.
    h.env.set_auths(&[]);
    assert_eq!(h.try_open(&fresh, &fresh_sig), Err(None));
    assert_eq!(h.top_up_signed(&buyer.sk, &raise), Err(None));
    assert_eq!(h.try_close(&voucher, &voucher_sig), Err(None));
    assert_eq!(
        outcome(h.channels.try_cancel_channel(&b.channel_id)),
        Err(None)
    );
    assert_eq!(h.request_close(&c), Err(None));
    assert_eq!(h.try_verify(&voucher, &voucher_sig), Ok(true));
    // Nobody can drive custody directly in the name of the channels contract.
    assert!(h
        .deposits
        .try_release_channel(&h.contract, &a.channel_id)
        .is_err());
    assert!(h
        .deposits
        .try_settle_channel(&h.contract, &a.channel_id, &seller, &USDC, &0, &seller)
        .is_err());
    h.assert_solvent(&[&buyer], &[&a, &b, &c]);

    h.env.mock_all_auths();
    h.top_up_signed(&buyer.sk, &raise).unwrap();
    assert_eq!(h.signers(), vec![seller.clone()]);
    h.try_close(&voucher, &voucher_sig).unwrap();
    assert_eq!(h.signers(), vec![seller.clone()]);
    h.channels.cancel_channel(&b.channel_id);
    assert_eq!(h.signers(), vec![seller.clone()]);
    h.request_close(&c).unwrap();
    assert_eq!(h.signers(), vec![buyer.address.clone()]);

    // The timeout refund is permissionless. It also proves that custody accepts the channels
    // contract as a direct caller, without mocked authorization.
    h.advance(TIMEOUT);
    h.env.set_auths(&[]);
    h.finalize(&c).unwrap();
    h.assert_solvent(&[&buyer], &[]);
}

// ---- Opening and concurrent channels -------------------------------------------------------

#[test]
fn open_locks_the_reserve_and_records_the_channel() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let reserve = h.reserve(&buyer, &seller, 1, 4 * USDC);
    let channel = h.open_signed(&buyer, &reserve).unwrap();
    h.assert_event(ChannelOpened {
        channel_id: reserve.channel_id.clone(),
        buyer: buyer.address.clone(),
        seller: seller.clone(),
        reserved_stroops: 4 * USDC,
        expiry_ledger: START_LEDGER + MAX_TTL,
    });
    assert_eq!(
        channel,
        ChannelRecord {
            channel_id: reserve.channel_id.clone(),
            buyer: buyer.address.clone(),
            buyer_ed25519_pk: h.pk(&buyer.sk),
            seller,
            reserved_stroops: 4 * USDC,
            highest_seq: 0,
            status: ChannelStatus::Active,
            opened_ledger: START_LEDGER,
            expiry_ledger: START_LEDGER + MAX_TTL,
            close_requested_ledger: 0,
        }
    );
    assert_eq!(h.channels.get_channel(&channel.channel_id), channel);
    assert_eq!(h.balances(&buyer), (6 * USDC, 4 * USDC, 1));
    h.assert_solvent(&[&buyer], &[&channel]);
}

#[test]
fn open_rejects_out_of_bounds_reserves() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let good = h.reserve(&buyer, &h.seller(), 1, USDC);
    type Edit<'a> = &'a dyn Fn(&mut ReserveAuth);
    let edits: [(Edit, ChannelsError); 6] = [
        (
            &|r| r.deadline_ledger = START_LEDGER - 1,
            ChannelsError::DeadlinePassed,
        ),
        (
            &|r| r.session_ttl_ledgers = 0,
            ChannelsError::InvalidSessionTtl,
        ),
        (
            &|r| r.session_ttl_ledgers = MAX_TTL + 1,
            ChannelsError::InvalidSessionTtl,
        ),
        (
            &|r| r.max_amount_stroops = 0,
            ChannelsError::InvalidReserveAmount,
        ),
        (
            &|r| r.max_amount_stroops = -USDC,
            ChannelsError::InvalidReserveAmount,
        ),
        (
            &|r| r.seller = r.buyer.clone(),
            ChannelsError::SelfChannelNotAllowed,
        ),
    ];
    for (edit, error) in edits {
        let mut bad = good.clone();
        edit(&mut bad);
        assert_eq!(h.open_signed(&buyer, &bad), fails_with(error));
    }
    let stranger = Buyer {
        address: Address::generate(&h.env),
        sk: buyer.sk.clone(),
    };
    assert_eq!(
        h.open_signed(&stranger, &h.reserve(&stranger, &h.seller(), 1, USDC)),
        fails_with(ChannelsError::BuyerNotFound)
    );
    assert_eq!(
        outcome(h.channels.try_get_channel(&good.channel_id)),
        fails_with(ChannelsError::ChannelNotFound)
    );

    // The deadline itself is still in time.
    h.advance(24);
    assert_eq!(h.now(), good.deadline_ledger);
    let channel = h.open_signed(&buyer, &good).unwrap();
    h.assert_solvent(&[&buyer], &[&channel]);
}

#[test]
fn one_deposit_funds_concurrent_channels_without_double_spending() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let (s1, s2, s3) = (h.seller(), h.seller(), h.seller());
    let a = h.open(&buyer, &s1, 1, 4 * USDC);
    let b = h.open(&buyer, &s2, 1, 4 * USDC);
    assert_eq!(h.balances(&buyer), (2 * USDC, 8 * USDC, 2));

    // A third seller holds a valid signature for funds that are already locked elsewhere.
    let greedy = h.reserve(&buyer, &s3, 1, 2 * USDC + 1);
    assert_eq!(
        h.open_signed(&buyer, &greedy),
        fails_with(ChannelsError::InsufficientAvailable)
    );
    assert_eq!(
        outcome(h.deposits.try_withdraw(&buyer.address, &(2 * USDC + 1))),
        Err(Some(DepositsError::InsufficientAvailable))
    );
    let c = h.open(&buyer, &s3, 2, 2 * USDC);
    assert_eq!(h.balances(&buyer), (0, 10 * USDC, 3));
    h.assert_solvent(&[&buyer], &[&a, &b, &c]);

    // Each seller settles independently, and the freed remainder is reusable at once.
    h.close_signed(&buyer.sk, &h.voucher(&a, 1, USDC)).unwrap();
    assert_eq!(h.balances(&buyer), (3 * USDC, 6 * USDC, 2));
    h.open_signed(&buyer, &greedy).unwrap();
    h.close_signed(&buyer.sk, &h.voucher(&b, 9, 4 * USDC))
        .unwrap();
    h.channels.cancel_channel(&c.channel_id);
    let d = h.channels.get_channel(&greedy.channel_id);
    h.assert_solvent(&[&buyer], &[&d]);
    assert_eq!(h.token.balance(&s1), USDC * 975 / 1000);
    assert_eq!(h.token.balance(&s2), 4 * USDC * 975 / 1000);
    assert_eq!(h.token.balance(&s3), 0);
}

#[test]
fn channels_open_only_after_custody_activates_the_contract() {
    let h = Harness::with_wasm(None);
    let buyer = h.buyer(1, USDC);
    let reserve = h.reserve(&buyer, &h.seller(), 1, USDC);
    assert_eq!(
        h.open_signed(&buyer, &reserve),
        fails_with(ChannelsError::ModuleNotAuthorized)
    );
    h.assert_solvent(&[&buyer], &[]);
    let h = h.activated();
    let channel = h.open_signed(&buyer, &reserve).unwrap();
    h.assert_solvent(&[&buyer], &[&channel]);
}

/// Someone who sees a reserve before it is submitted must not be able to use up its channel id.
#[test]
fn a_channel_id_belongs_to_one_buyer_key_seller_and_salt() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let seller = h.seller();
    let seen = h.reserve(&buyer, &seller, 1, USDC);

    let thief = h.buyer(2, 5 * USDC);
    let accomplice = h.seller();
    let mut squat = h.reserve(&thief, &accomplice, 1, USDC);
    squat.channel_id = seen.channel_id.clone();
    assert_eq!(
        h.open_signed(&thief, &squat),
        fails_with(ChannelsError::InvalidChannelId)
    );
    // Claiming the buyer's public key does not help either: the seller is part of the id.
    h.deposits
        .rotate_signing_key(&thief.address, &h.pk(&buyer.sk));
    squat.reserve_nonce = 1;
    assert_eq!(
        h.open_signed(&thief, &squat),
        fails_with(ChannelsError::InvalidChannelId)
    );

    let mut wrong_salt = seen.clone();
    wrong_salt.salt = BytesN::from_array(&h.env, &[2; 16]);
    assert_eq!(
        h.open_signed(&buyer, &wrong_salt),
        fails_with(ChannelsError::InvalidChannelId)
    );
    let channel = h.open_signed(&buyer, &seen).unwrap();
    assert_eq!(
        h.open_signed(&buyer, &wrong_salt),
        fails_with(ChannelsError::InvalidChannelId)
    );
    h.assert_solvent(&[&buyer, &thief], &[&channel]);
}

#[test]
fn channels_need_the_buyers_approval_to_open_but_not_to_go_on() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let seller = h.seller();
    let channel = h.open(&buyer, &seller, 1, USDC);
    let reserve = h.reserve(&buyer, &seller, 2, USDC);
    h.deposits
        .revoke_module_approval(&buyer.address, &h.contract);
    assert_eq!(
        h.open_signed(&buyer, &reserve),
        fails_with(ChannelsError::ModuleNotApprovedByBuyer)
    );
    assert_eq!(
        outcome(h.channels.try_get_channel(&reserve.channel_id)),
        fails_with(ChannelsError::ChannelNotFound)
    );
    h.top_up_signed(&buyer.sk, &h.raise(&channel, 2 * USDC))
        .unwrap();
    h.close_signed(&buyer.sk, &h.voucher(&channel, 1, 2 * USDC))
        .unwrap();
    h.assert_solvent(&[&buyer], &[]);

    h.deposits.approve_module(&buyer.address, &h.contract);
    let channel = h.open_signed(&buyer, &reserve).unwrap();
    h.assert_solvent(&[&buyer], &[&channel]);
}

#[test]
fn a_frozen_contract_can_only_close_its_channels() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let [a, b, c] = [1, 2, 3].map(|salt| h.open(&buyer, &seller, salt, USDC));
    h.deposits.freeze_channel_module(&h.contract);
    let frozen = || fails_with(ChannelsError::ModuleFrozen);
    assert_eq!(
        h.open_signed(&buyer, &h.reserve(&buyer, &seller, 4, USDC)),
        frozen()
    );
    assert_eq!(h.top_up_signed(&buyer.sk, &h.raise(&a, 2 * USDC)), frozen());
    h.assert_solvent(&[&buyer], &[&a, &b, &c]);

    h.close_signed(&buyer.sk, &h.voucher(&a, 1, USDC)).unwrap();
    h.channels.cancel_channel(&b.channel_id);
    h.request_close(&c).unwrap();
    h.advance(TIMEOUT);
    h.finalize(&c).unwrap();
    assert_eq!(h.token.balance(&seller), USDC * 975 / 1000);
    assert_eq!(h.balances(&buyer), (9 * USDC, 0, 0));
    h.assert_solvent(&[&buyer], &[]);
}

#[test]
fn a_withdrawal_before_the_open_wins() {
    let h = Harness::new();
    let buyer = h.buyer(1, USDC);
    let reserve = h.reserve(&buyer, &h.seller(), 1, USDC);
    h.deposits.withdraw(&buyer.address, &1);
    assert_eq!(
        h.open_signed(&buyer, &reserve),
        fails_with(ChannelsError::InsufficientAvailable)
    );
    h.assert_solvent(&[&buyer], &[]);
}

// ---- Top-ups -------------------------------------------------------------------------------

#[test]
fn top_up_raises_the_lock_to_the_signed_total() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let channel = h.open(&buyer, &h.seller(), 1, 2 * USDC);
    let raise = h.raise(&channel, 5 * USDC);
    let topped = h.top_up_signed(&buyer.sk, &raise).unwrap();
    h.assert_event(ChannelToppedUp {
        channel_id: channel.channel_id.clone(),
        buyer: buyer.address.clone(),
        seller: channel.seller.clone(),
        added_stroops: 3 * USDC,
        reserved_stroops: 5 * USDC,
    });
    assert_eq!(topped.reserved_stroops, 5 * USDC);
    assert_eq!(h.balances(&buyer), (5 * USDC, 5 * USDC, 1));
    h.assert_solvent(&[&buyer], &[&channel]);

    // Replaying it, or submitting an older and smaller one, changes nothing.
    for total in [5 * USDC, 4 * USDC, 0, -1] {
        assert_eq!(
            h.top_up_signed(&buyer.sk, &h.raise(&channel, total)),
            fails_with(ChannelsError::InvalidReserveAmount)
        );
    }
    assert_eq!(
        h.top_up_signed(&buyer.sk, &h.raise(&channel, 10 * USDC + 1)),
        fails_with(ChannelsError::InsufficientAvailable)
    );
    let mut redirected = h.raise(&channel, 6 * USDC);
    redirected.seller = h.seller();
    assert_eq!(
        h.top_up_signed(&buyer.sk, &redirected),
        fails_with(ChannelsError::SellerMismatch)
    );
    let mut late = h.raise(&channel, 6 * USDC);
    late.deadline_ledger = h.now() - 1;
    assert_eq!(
        h.top_up_signed(&buyer.sk, &late),
        fails_with(ChannelsError::DeadlinePassed)
    );

    // The raised lock is spendable.
    h.close_signed(&buyer.sk, &h.voucher(&channel, 1, 5 * USDC))
        .unwrap();
    assert_eq!(h.balances(&buyer), (5 * USDC, 0, 0));
    h.assert_solvent(&[&buyer], &[]);
}

#[test]
fn top_up_needs_an_active_unexpired_channel() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let closing = h.open(&buyer, &seller, 1, USDC);
    let expiring = h.open(&buyer, &seller, 2, USDC);
    h.request_close(&closing).unwrap();
    assert_eq!(
        h.top_up_signed(&buyer.sk, &h.raise(&closing, 2 * USDC)),
        fails_with(ChannelsError::InvalidChannelStatus)
    );
    h.advance(MAX_TTL);
    h.top_up_signed(&buyer.sk, &h.raise(&expiring, 2 * USDC))
        .unwrap();
    h.advance(1);
    assert_eq!(
        h.top_up_signed(&buyer.sk, &h.raise(&expiring, 3 * USDC)),
        fails_with(ChannelsError::ChannelExpired)
    );
    h.assert_solvent(&[&buyer], &[&closing, &expiring]);
}

// ---- Settlement ----------------------------------------------------------------------------

#[test]
fn close_splits_the_fee_and_unlocks_the_rest() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let channel = h.open(&buyer, &h.seller(), 1, 4 * USDC);
    // 2.5% of 1_234_567 is 30_864.175, rounded down in the seller's favour.
    let voucher = h.voucher(&channel, 12, 1_234_567);
    let closed = h.close_signed(&buyer.sk, &voucher).unwrap();
    h.assert_event(ChannelSettled {
        channel_id: channel.channel_id.clone(),
        buyer: buyer.address.clone(),
        seller: channel.seller.clone(),
        seq: 12,
        spent_stroops: 1_234_567,
        seller_payout: 1_203_703,
        protocol_fee: 30_864,
        usage_hash: voucher.usage_hash.clone(),
        receipt_hash: voucher.receipt_hash.clone(),
    });
    assert_eq!(closed.status, ChannelStatus::Closed);
    assert_eq!(closed.highest_seq, 12);
    assert_eq!(h.token.balance(&channel.seller), 1_203_703);
    assert_eq!(h.token.balance(&h.treasury), 30_864);
    assert_eq!(h.balances(&buyer), (10 * USDC - 1_234_567, 0, 0));
    h.assert_solvent(&[&buyer], &[]);

    // The unspent rest is withdrawable at once.
    h.deposits
        .withdraw(&buyer.address, &(10 * USDC - 1_234_567));
    h.assert_solvent(&[&buyer], &[]);
}

#[test]
fn close_accepts_the_whole_range_from_nothing_to_the_full_reserve() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    // 39 stroops owe a fee below one stroop.
    for (salt, spent, fee) in [(1, 0, 0), (2, 39, 0), (3, 40, 1), (4, USDC, USDC / 40)] {
        let before = (h.token.balance(&seller), h.token.balance(&h.treasury));
        let channel = h.open(&buyer, &seller, salt, USDC);
        for bad in [-1, USDC + 1] {
            assert_eq!(
                h.close_signed(&buyer.sk, &h.voucher(&channel, 1, bad)),
                fails_with(ChannelsError::InvalidSpentAmount)
            );
        }
        assert_eq!(
            h.close_signed(&buyer.sk, &h.voucher(&channel, 0, spent)),
            fails_with(ChannelsError::InvalidVoucherSeq)
        );
        h.close_signed(&buyer.sk, &h.voucher(&channel, 1, spent))
            .unwrap();
        assert_eq!(h.token.balance(&seller) - before.0, spent - fee);
        assert_eq!(h.token.balance(&h.treasury) - before.1, fee);
        h.assert_solvent(&[&buyer], &[]);
    }
}

#[test]
fn cancel_refunds_everything() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let seller = h.seller();
    let a = h.open(&buyer, &seller, 1, 2 * USDC);
    let b = h.open(&buyer, &seller, 2, USDC);
    h.channels.cancel_channel(&a.channel_id);
    h.assert_event(ChannelCancelled {
        channel_id: a.channel_id.clone(),
        buyer: buyer.address.clone(),
        seller: seller.clone(),
        refunded_stroops: 2 * USDC,
    });
    h.request_close(&b).unwrap();
    h.channels.cancel_channel(&b.channel_id);
    assert_eq!(h.balances(&buyer), (5 * USDC, 0, 0));
    assert_eq!(
        outcome(h.channels.try_cancel_channel(&a.channel_id)),
        fails_with(ChannelsError::InvalidChannelStatus)
    );
    assert_eq!(h.token.balance(&seller), 0);
    h.assert_solvent(&[&buyer], &[]);
}

// ---- Timeouts ------------------------------------------------------------------------------

#[test]
fn timeout_refund_waits_exactly_180_ledgers() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let channel = h.open(&buyer, &h.seller(), 1, 2 * USDC);
    assert_eq!(
        h.finalize(&channel),
        fails_with(ChannelsError::CloseTimeoutActive)
    );
    h.advance(10);
    h.request_close(&channel).unwrap();
    h.assert_event(ChannelCloseRequested {
        channel_id: channel.channel_id.clone(),
        buyer: buyer.address.clone(),
        seller: channel.seller.clone(),
        unlock_ledger: START_LEDGER + 10 + 180,
    });
    assert_eq!(
        h.finalize(&channel),
        fails_with(ChannelsError::CloseTimeoutActive)
    );
    h.advance(100);
    // Asking again must not move the deadline in either direction.
    assert_eq!(
        h.request_close(&channel),
        fails_with(ChannelsError::InvalidChannelStatus)
    );
    h.advance(79);
    assert_eq!(
        h.finalize(&channel),
        fails_with(ChannelsError::CloseTimeoutActive)
    );
    h.advance(1);
    let closed = h.finalize(&channel).unwrap();
    h.assert_event(ChannelTimeoutRefunded {
        channel_id: channel.channel_id.clone(),
        buyer: buyer.address.clone(),
        seller: channel.seller.clone(),
        refunded_stroops: 2 * USDC,
    });
    assert_eq!(closed.status, ChannelStatus::Closed);
    assert_eq!(h.balances(&buyer), (5 * USDC, 0, 0));

    // A late voucher finds the channel closed, and nothing can be refunded twice.
    assert_eq!(
        h.close_signed(&buyer.sk, &h.voucher(&channel, 1, USDC)),
        fails_with(ChannelsError::InvalidChannelStatus)
    );
    assert_eq!(
        h.finalize(&channel),
        fails_with(ChannelsError::InvalidChannelStatus)
    );
    h.assert_solvent(&[&buyer], &[]);
}

#[test]
fn seller_can_settle_during_and_after_the_close_window() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let seller = h.seller();
    for (salt, wait) in [(1, 0), (2, 179), (3, 180), (4, MAX_TTL + 50)] {
        let channel = h.open(&buyer, &seller, salt, USDC);
        h.request_close(&channel).unwrap();
        h.advance(wait);
        h.close_signed(&buyer.sk, &h.voucher(&channel, 1, USDC))
            .unwrap();
        assert_eq!(
            h.finalize(&channel),
            fails_with(ChannelsError::InvalidChannelStatus)
        );
        h.assert_solvent(&[&buyer], &[]);
    }
    assert_eq!(h.balances(&buyer), (USDC, 0, 0));
}

#[test]
fn expired_channels_are_refundable_without_a_close_request() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let seller = h.seller();
    let mut short = h.reserve(&buyer, &seller, 1, USDC);
    short.session_ttl_ledgers = 100;
    let silent = h.open_signed(&buyer, &short).unwrap();
    let mut other = h.reserve(&buyer, &seller, 2, USDC);
    other.session_ttl_ledgers = 100;
    let requested = h.open_signed(&buyer, &other).unwrap();

    // Expiry comes before the close timeout would end, and the event says so.
    h.advance(50);
    h.request_close(&requested).unwrap();
    h.assert_event(ChannelCloseRequested {
        channel_id: requested.channel_id.clone(),
        buyer: buyer.address.clone(),
        seller: seller.clone(),
        unlock_ledger: START_LEDGER + 101,
    });
    h.advance(50);
    assert_eq!(h.now(), silent.expiry_ledger);
    for channel in [&silent, &requested] {
        assert_eq!(
            h.finalize(channel),
            fails_with(ChannelsError::CloseTimeoutActive)
        );
    }
    h.advance(1);
    for channel in [&silent, &requested] {
        h.finalize(channel).unwrap();
    }
    assert_eq!(h.balances(&buyer), (5 * USDC, 0, 0));
    h.assert_solvent(&[&buyer], &[]);
}

/// The constructor caps the session TTL, but the close timeout must not depend on that.
#[test]
fn the_latest_possible_expiry_cannot_block_the_close_timeout() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let channel = h.open(&buyer, &h.seller(), 1, USDC);
    h.env.as_contract(&h.contract, || {
        save_channel(
            &h.env,
            &ChannelRecord {
                expiry_ledger: u32::MAX,
                ..channel.clone()
            },
        );
    });
    assert_eq!(
        h.finalize(&channel),
        fails_with(ChannelsError::CloseTimeoutActive)
    );
    h.request_close(&channel).unwrap();
    h.advance(TIMEOUT);
    h.finalize(&channel).unwrap();
    assert_eq!(h.balances(&buyer), (5 * USDC, 0, 0));
    h.assert_solvent(&[&buyer], &[]);
}

/// A seller that cannot receive the token must not be able to trap the buyer's lock.
#[test]
fn unpayable_seller_cannot_block_the_refund() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let seller = Address::from_string(&SorobanString::from_str(&h.env, UNFUNDED_ACCOUNT));
    let channel = h.open(&buyer, &seller, 1, USDC);
    // Reported as what it is, not as the token's own error number 13.
    assert_eq!(
        h.close_signed(&buyer.sk, &h.voucher(&channel, 1, USDC)),
        fails_with(ChannelsError::PayoutRefused)
    );
    h.assert_solvent(&[&buyer], &[&channel]);
    h.request_close(&channel).unwrap();
    h.advance(TIMEOUT);
    h.finalize(&channel).unwrap();
    assert_eq!(h.balances(&buyer), (5 * USDC, 0, 0));
    h.assert_solvent(&[&buyer], &[]);
}

/// A treasury that cannot take its fee must not keep the seller from being paid.
#[test]
fn unpayable_treasury_cannot_block_a_settlement() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let channel = h.open(&buyer, &h.seller(), 1, 4 * USDC);
    h.asset.set_authorized(&h.treasury, &false);
    let voucher = h.voucher(&channel, 1, 4 * USDC);
    h.close_signed(&buyer.sk, &voucher).unwrap();
    // The fee is reported as usual, wherever it is kept.
    h.assert_event(ChannelSettled {
        channel_id: channel.channel_id.clone(),
        buyer: buyer.address.clone(),
        seller: channel.seller.clone(),
        seq: 1,
        spent_stroops: 4 * USDC,
        seller_payout: 39 * USDC / 10,
        protocol_fee: USDC / 10,
        usage_hash: voucher.usage_hash.clone(),
        receipt_hash: voucher.receipt_hash.clone(),
    });
    assert_eq!(h.token.balance(&channel.seller), 39 * USDC / 10);
    assert_eq!(h.unpaid_fee(), USDC / 10);
    h.assert_solvent(&[&buyer], &[]);

    h.asset.set_authorized(&h.treasury, &true);
    assert_eq!(h.deposits.claim_unpaid_fee(&h.treasury), USDC / 10);
    assert_eq!(h.token.balance(&h.treasury), USDC / 10);
    h.assert_solvent(&[&buyer], &[]);
}

// ---- Replay, tampering and key changes -----------------------------------------------------

#[test]
fn nonce_floor_voids_older_reserves() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let seller = h.seller();
    let with_nonce = |salt: u8, nonce: u64| {
        let mut reserve = h.reserve(&buyer, &seller, salt, USDC);
        reserve.reserve_nonce = nonce;
        reserve
    };
    let open = h.open_signed(&buyer, &with_nonce(1, 4)).unwrap();
    h.deposits.bump_nonce_floor(&buyer.address, &5);
    assert_eq!(
        h.open_signed(&buyer, &with_nonce(2, 4)),
        fails_with(ChannelsError::ReserveNonceTooLow)
    );
    let at_floor = h.open_signed(&buyer, &with_nonce(3, 5)).unwrap();
    // Channels that are already open are unaffected.
    h.close_signed(&buyer.sk, &h.voucher(&open, 1, USDC))
        .unwrap();
    h.assert_solvent(&[&buyer], &[&at_floor]);
}

#[test]
fn used_authorizations_cannot_be_replayed() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let reserve = h.reserve(&buyer, &seller, 1, USDC);
    let first = h.open_signed(&buyer, &reserve).unwrap();
    let second = h.open(&buyer, &seller, 2, USDC);
    let voucher = h.voucher(&first, 1, USDC);
    let sig = h.sign_spending(&buyer.sk, &h.domain(), &voucher);
    let reopen = || h.open_signed(&buyer, &reserve);

    assert_eq!(reopen(), fails_with(ChannelsError::ChannelAlreadyExists));
    h.try_close(&voucher, &sig).unwrap();
    assert_eq!(reopen(), fails_with(ChannelsError::ChannelAlreadyExists));
    assert_eq!(
        h.try_close(&voucher, &sig),
        fails_with(ChannelsError::InvalidChannelStatus)
    );
    assert_eq!(h.try_verify(&voucher, &sig), Ok(false));

    // The same voucher pointed at the buyer's other channel with this seller.
    let moved = SpendingAuth {
        channel_id: second.channel_id.clone(),
        ..voucher
    };
    assert_eq!(h.try_close(&moved, &sig), Err(None));
    assert_eq!(h.token.balance(&seller), USDC * 975 / 1000);
    h.assert_solvent(&[&buyer], &[&second]);
}

#[test]
fn tampered_authorizations_abort() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let victim = h.buyer(2, 10 * USDC);
    let seller = h.seller();
    let domain = h.domain();

    let reserve = h.reserve(&buyer, &seller, 1, USDC);
    let sig = h.sign_reserve(&buyer.sk, &domain, &reserve);
    let edits: [&dyn Fn(&mut ReserveAuth); 4] = [
        &|r| r.max_amount_stroops += 1,
        &|r| r.deadline_ledger += 1,
        &|r| r.session_ttl_ledgers -= 1,
        &|r| r.reserve_nonce += 1,
    ];
    for edit in edits {
        let mut bad = reserve.clone();
        edit(&mut bad);
        assert_eq!(h.try_open(&bad, &sig), Err(None));
    }
    // The channel id commits to these fields. With an id that fits, the signature does not.
    let edits: [&dyn Fn(&mut ReserveAuth); 3] = [
        &|r| r.buyer = victim.address.clone(),
        &|r| r.seller = h.seller(),
        &|r| r.channel_id = h.hash(9),
    ];
    for edit in edits {
        let mut bad = reserve.clone();
        edit(&mut bad);
        assert_eq!(
            h.try_open(&bad, &sig),
            fails_with(ChannelsError::InvalidChannelId)
        );
    }
    for (signer, seller, salt) in [
        (&victim, &seller, 1),
        (&buyer, &h.seller(), 1),
        (&buyer, &seller, 2),
    ] {
        let bad = h.reserve(signer, seller, salt, USDC);
        assert_eq!(h.try_open(&bad, &sig), Err(None));
    }
    assert_eq!(
        h.try_open(&reserve, &h.sign_reserve(&victim.sk, &domain, &reserve)),
        Err(None)
    );
    let channel = h.try_open(&reserve, &sig).unwrap();

    let raise = h.raise(&channel, 2 * USDC);
    let sig = h.sign_top_up(&buyer.sk, &domain, &raise);
    let edits: [&dyn Fn(&mut TopUpAuth); 2] = [&|t| t.new_reserved_stroops += 1, &|t| {
        t.deadline_ledger += 1
    }];
    for edit in edits {
        let mut bad = raise.clone();
        edit(&mut bad);
        assert_eq!(
            outcome(h.channels.try_top_up_channel(&bad, &sig)),
            Err(None)
        );
    }
    assert_eq!(h.top_up_signed(&victim.sk, &raise), Err(None));

    let voucher = h.voucher(&channel, 5, USDC / 2);
    let sig = h.sign_spending(&buyer.sk, &domain, &voucher);
    let edits: [&dyn Fn(&mut SpendingAuth); 4] = [
        &|s| s.seq += 1,
        &|s| s.cumulative_amount_stroops += 1,
        &|s| s.usage_hash = h.hash(9),
        &|s| s.receipt_hash = h.hash(9),
    ];
    for edit in edits {
        let mut bad = voucher.clone();
        edit(&mut bad);
        assert_eq!(h.try_verify(&bad, &sig), Err(None));
        assert_eq!(h.try_close(&bad, &sig), Err(None));
    }
    assert_eq!(h.close_signed(&victim.sk, &voucher), Err(None));
    assert_eq!(h.try_verify(&voucher, &sig), Ok(true));
    h.assert_solvent(&[&buyer, &victim], &[&channel]);
}

#[test]
fn signatures_for_another_domain_abort() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let home = h.domain();
    let foreign = [
        WireDomain {
            network_id: network_id(&h.env, PUBLIC_PASSPHRASE),
            ..home.clone()
        },
        WireDomain {
            channels_contract_id_32: extract_contract_id_32(&h.env, &h.custody).unwrap(),
            ..home.clone()
        },
    ];
    let channel = h.open(&buyer, &seller, 1, USDC);
    let reserve = h.reserve(&buyer, &seller, 2, USDC);
    let raise = h.raise(&channel, 2 * USDC);
    let voucher = h.voucher(&channel, 1, USDC);
    for domain in &foreign {
        assert_eq!(
            h.try_open(&reserve, &h.sign_reserve(&buyer.sk, domain, &reserve)),
            Err(None)
        );
        assert_eq!(
            outcome(
                h.channels
                    .try_top_up_channel(&raise, &h.sign_top_up(&buyer.sk, domain, &raise))
            ),
            Err(None)
        );
        let sig = h.sign_spending(&buyer.sk, domain, &voucher);
        assert_eq!(h.try_verify(&voucher, &sig), Err(None));
        assert_eq!(h.try_close(&voucher, &sig), Err(None));
    }
    // A signature over one message type is worthless as another.
    let reserve_sig = h.sign_reserve(&buyer.sk, &home, &reserve);
    let raise_sig = h.sign_top_up(&buyer.sk, &home, &raise);
    let voucher_sig = h.sign_spending(&buyer.sk, &home, &voucher);
    assert_eq!(h.try_open(&reserve, &voucher_sig), Err(None));
    assert_eq!(
        outcome(h.channels.try_top_up_channel(&raise, &reserve_sig)),
        Err(None)
    );
    assert_eq!(h.try_close(&voucher, &raise_sig), Err(None));
    h.assert_solvent(&[&buyer], &[&channel]);
}

/// Rotating mid-channel must not void vouchers the seller already earned, and must stop a leaked
/// key from reaching funds that are not locked yet.
#[test]
fn key_rotation_keeps_vouchers_payable_and_free_funds_safe() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let channel = h.open(&buyer, &seller, 1, USDC);
    let new_sk = SigningKey::from_bytes(&[0x77; 32]);
    let unsubmitted = h.reserve(&buyer, &seller, 2, USDC);
    h.deposits
        .rotate_signing_key(&buyer.address, &h.pk(&new_sk));

    assert_eq!(
        h.open_signed(&buyer, &unsubmitted),
        fails_with(ChannelsError::InvalidChannelId)
    );
    let raise = h.raise(&channel, 2 * USDC);
    assert_eq!(h.top_up_signed(&buyer.sk, &raise), Err(None));
    h.top_up_signed(&new_sk, &raise).unwrap();

    let voucher = h.voucher(&channel, 1, 2 * USDC);
    assert_eq!(h.close_signed(&new_sk, &voucher), Err(None));
    h.request_close(&channel).unwrap();
    h.close_signed(&buyer.sk, &voucher).unwrap();
    assert_eq!(h.token.balance(&seller), 2 * USDC * 975 / 1000);
    h.assert_solvent(&[&buyer], &[]);
}

/// Going back to an old key must not bring back the reserves it signed.
#[test]
fn returning_to_an_old_key_keeps_its_reserves_void() {
    let h = Harness::new();
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let mut reserve = h.reserve(&buyer, &seller, 1, USDC);
    for key in [[0x77; 32], [1; 32]] {
        h.deposits
            .rotate_signing_key(&buyer.address, &h.pk(&SigningKey::from_bytes(&key)));
    }
    assert_eq!(
        h.open_signed(&buyer, &reserve),
        fails_with(ChannelsError::ReserveNonceTooLow)
    );
    reserve.reserve_nonce = h.deposits.get_buyer(&buyer.address).reserve_nonce_floor;
    let channel = h.open_signed(&buyer, &reserve).unwrap();
    h.assert_solvent(&[&buyer], &[&channel]);
}

#[test]
fn readonly_check_agrees_with_close() {
    let h = Harness::new();
    let buyer = h.buyer(1, 5 * USDC);
    let channel = h.open(&buyer, &h.seller(), 1, USDC);
    let check = |channel: &ChannelRecord, seq: u64, amount: i128| {
        let voucher = h.voucher(channel, seq, amount);
        h.try_verify(&voucher, &h.sign_spending(&buyer.sk, &h.domain(), &voucher))
    };
    let unknown = ChannelRecord {
        channel_id: h.hash(9),
        ..channel.clone()
    };
    assert_eq!(check(&channel, 1, 0), Ok(true));
    assert_eq!(check(&channel, u64::MAX, USDC), Ok(true));
    assert_eq!(check(&channel, 0, USDC), Ok(false));
    assert_eq!(check(&channel, 1, USDC + 1), Ok(false));
    assert_eq!(check(&channel, 1, -1), Ok(false));
    assert_eq!(check(&unknown, 1, USDC), Ok(false));
    h.request_close(&channel).unwrap();
    assert_eq!(check(&channel, 1, USDC), Ok(true));
    h.advance(TIMEOUT);
    h.finalize(&channel).unwrap();
    assert_eq!(check(&channel, 1, USDC), Ok(false));
}

// ---- Conservation --------------------------------------------------------------------------

#[test]
fn random_operations_conserve_funds_a() {
    run_random_operations(0x5EED_CAFE, true);
}

#[test]
fn random_operations_conserve_funds_b() {
    run_random_operations(0xBAD_C0DE, true);
}

#[test]
fn random_operations_conserve_funds_c() {
    run_random_operations(0x0DD_BA11, true);
}

#[test]
fn random_operations_conserve_funds_while_the_treasury_is_blocked() {
    run_random_operations(0x5EED_CAFE, false);
}

/// Drive three buyers and two sellers through a fixed pseudo-random mix of every operation,
/// including ones that must fail, and check conservation after each step.
fn run_random_operations(seed: u64, treasury_can_receive: bool) {
    let h = Harness::new();
    h.asset.set_authorized(&h.treasury, &treasury_can_receive);
    let buyers: Vec<Buyer> = (1..=3).map(|seed| h.buyer(seed, 20 * USDC)).collect();
    let refs: Vec<&Buyer> = buyers.iter().collect();
    let sellers = [h.seller(), h.seller()];
    let mut open: Vec<(ChannelRecord, usize)> = Vec::new();
    let mut state = seed;
    let mut next = |bound: u64| {
        // xorshift64
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state % bound
    };
    let mut done = [0u32; 8];
    let mut spent_total = 0i128;
    for step in 0..120u32 {
        let who = next(3) as usize;
        let buyer = &buyers[who];
        let amount = next(6 * USDC as u64) as i128;
        let pick = (!open.is_empty()).then(|| next(open.len() as u64) as usize);
        let op = next(8) as usize;
        let ok = match (op, pick) {
            (0 | 1, _) => {
                let mut reserve = h.reserve(buyer, &sellers[who % 2], step as u8, amount);
                reserve.session_ttl_ledgers = 200 + next(400) as u32;
                let opened = h.open_signed(buyer, &reserve);
                if let Ok(channel) = &opened {
                    open.push((channel.clone(), who));
                }
                opened.is_ok()
            }
            (2, _) => {
                h.asset.mint(&buyer.address, &(amount + 1));
                let pk = h.pk(&buyer.sk);
                h.deposits.deposit(&buyer.address, &pk, &(amount + 1));
                true
            }
            (3, _) => h.deposits.try_withdraw(&buyer.address, &amount).is_ok(),
            (4, Some(i)) => {
                let (channel, owner) = &open[i];
                h.top_up_signed(&buyers[*owner].sk, &h.raise(channel, amount))
                    .is_ok()
            }
            (5, Some(i)) => {
                let (channel, owner) = &open[i];
                let closed = h.close_signed(&buyers[*owner].sk, &h.voucher(channel, 1, amount));
                if closed.is_ok() {
                    spent_total += amount;
                    open.remove(i);
                }
                closed.is_ok()
            }
            (6, Some(i)) => h.request_close(&open[i].0).is_ok(),
            (7, Some(i)) => {
                let closed = if next(4) == 0 {
                    outcome(h.channels.try_cancel_channel(&open[i].0.channel_id))
                } else {
                    h.finalize(&open[i].0)
                };
                if closed.is_ok() {
                    open.remove(i);
                }
                closed.is_ok()
            }
            _ => false,
        };
        done[op] += u32::from(ok);
        h.advance(next(40) as u32);
        h.assert_solvent(&refs, &open.iter().map(|(c, _)| c).collect::<Vec<_>>());
    }
    assert!(
        done.iter().all(|n| *n > 0),
        "unexercised operation: {done:?}"
    );
    if !treasury_can_receive {
        assert_eq!(h.token.balance(&h.treasury), 0);
        h.asset.set_authorized(&h.treasury, &true);
        assert!(h.deposits.claim_unpaid_fee(&h.treasury) > 0);
    }
    assert_eq!(h.unpaid_fee(), 0);
    let paid: i128 = sellers.iter().map(|s| h.token.balance(s)).sum();
    assert_eq!(paid + h.token.balance(&h.treasury), spent_total);
}

// ---- Compiled WASM -------------------------------------------------------------------------

/// The compiled `(deposits, channels)` contracts. If they are not built, this is `None`, or a
/// failure when `STARCAST_REQUIRE_WASM=1` is set.
fn compiled_wasm() -> Option<(Vec<u8>, Vec<u8>)> {
    let target = host_env::var_os("CARGO_TARGET_DIR").map_or_else(
        || PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target"),
        PathBuf::from,
    );
    let read = |name: &str| fs::read(target.join("wasm32v1-none/release").join(name));
    let (Ok(deposits_wasm), Ok(channels_wasm)) = (
        read("starcast_deposits.wasm"),
        read("starcast_channels.wasm"),
    ) else {
        let note = std::format!(
            "WASM not built under {}; run `stellar contract build` and re-run this test.",
            target.display()
        );
        let required = host_env::var("STARCAST_REQUIRE_WASM").is_ok_and(|v| v == "1");
        assert!(!required, "{note}");
        println!("Note: {note}");
        return None;
    };
    assert!(deposits_wasm.len() < 128 * 1024 && channels_wasm.len() < 128 * 1024);
    Some((deposits_wasm, channels_wasm))
}

#[test]
fn compiled_wasm_proposals_are_pinned_cancellable_and_expire() {
    let Some((deposits_wasm, channels_wasm)) = compiled_wasm() else {
        return;
    };
    let h = Harness::with_wasm(Some((&deposits_wasm, &channels_wasm)));
    let pending = h.deposits.get_pending_module(&h.contract).unwrap();
    let code = Bytes::from_slice(&h.env, &channels_wasm);
    assert_eq!(pending.wasm_hash, h.env.crypto().sha256(&code).to_bytes());
    let activate = || outcome(h.deposits.try_activate_channel_module(&h.contract));

    h.deposits.cancel_channel_module(&h.contract);
    assert_eq!(activate(), Err(Some(DepositsError::ModuleNotPending)));
    h.deposits.propose_channel_module(&h.contract);
    h.advance(MODULE_PROPOSAL_WINDOW_LEDGERS + 1);
    assert_eq!(activate(), Err(Some(DepositsError::ModuleProposalExpired)));

    // Other code at the proposed address.
    h.deposits.propose_channel_module(&h.contract);
    h.env.register_at(
        &h.contract,
        deposits_wasm.as_slice(),
        (h.admin.clone(), h.token.address.clone(), 0u32),
    );
    assert_eq!(activate(), Err(Some(DepositsError::ModuleWasmMismatch)));
    assert_eq!(
        outcome(h.deposits.try_propose_channel_module(&h.token.address)),
        Err(Some(DepositsError::ModuleNotWasm))
    );
}

/// Run a whole session through the compiled contracts and report its metered cost.
#[test]
fn compiled_wasm_runs_a_full_session() {
    let Some((deposits_wasm, channels_wasm)) = compiled_wasm() else {
        return;
    };
    let h = Harness::with_wasm(Some((&deposits_wasm, &channels_wasm))).activated();
    fn metered<T>(h: &Harness, name: &str, f: impl FnOnce() -> T) -> T {
        h.env.cost_estimate().budget().reset_unlimited();
        let out = f();
        let cpu = h.env.cost_estimate().budget().cpu_instruction_cost();
        println!("[WASMI] {name:<26} | cpu={cpu:>9}");
        assert!(cpu < 100_000_000);
        out
    }
    let buyer = h.buyer(1, 10 * USDC);
    let seller = h.seller();
    let a = metered(&h, "open_channel", || h.open(&buyer, &seller, 1, USDC));
    let b = h.open(&buyer, &seller, 2, USDC);
    let c = h.open(&buyer, &seller, 3, USDC);
    let raise = h.raise(&a, 4 * USDC);
    metered(&h, "top_up_channel", || h.top_up_signed(&buyer.sk, &raise)).unwrap();
    let voucher = h.voucher(&a, 3, 3 * USDC);
    let sig = h.sign_spending(&buyer.sk, &h.domain(), &voucher);
    assert_eq!(
        metered(&h, "verify_spending_readonly", || h
            .try_verify(&voucher, &sig)),
        Ok(true)
    );
    h.assert_solvent(&[&buyer], &[&a, &b, &c]);
    metered(&h, "close_channel", || h.try_close(&voucher, &sig)).unwrap();
    metered(&h, "cancel_channel", || {
        h.channels.cancel_channel(&b.channel_id)
    });
    metered(&h, "request_close", || h.request_close(&c)).unwrap();
    h.advance(TIMEOUT - 1);
    assert_eq!(
        h.finalize(&c),
        fails_with(ChannelsError::CloseTimeoutActive)
    );
    h.advance(1);
    h.env.set_auths(&[]);
    metered(&h, "finalize_timeout_close", || h.finalize(&c)).unwrap();
    h.env.mock_all_auths();

    assert_eq!(h.token.balance(&seller), 3 * USDC * 975 / 1000);
    assert_eq!(h.token.balance(&h.treasury), 3 * USDC * 25 / 1000);
    assert_eq!(h.balances(&buyer), (7 * USDC, 0, 0));

    // A blocked treasury, a revoked approval and a frozen module.
    let d = h.open(&buyer, &seller, 4, USDC);
    h.asset.set_authorized(&h.treasury, &false);
    h.deposits
        .revoke_module_approval(&buyer.address, &h.contract);
    let late = h.reserve(&buyer, &seller, 5, USDC);
    assert_eq!(
        h.open_signed(&buyer, &late),
        fails_with(ChannelsError::ModuleNotApprovedByBuyer)
    );
    h.deposits.freeze_channel_module(&h.contract);
    assert_eq!(
        h.open_signed(&buyer, &late),
        fails_with(ChannelsError::ModuleFrozen)
    );
    metered(&h, "close_channel (fee kept)", || {
        h.close_signed(&buyer.sk, &h.voucher(&d, 1, USDC))
    })
    .unwrap();
    assert_eq!(h.unpaid_fee(), USDC * 25 / 1000);
    h.assert_solvent(&[&buyer], &[]);
    h.asset.set_authorized(&h.treasury, &true);
    metered(&h, "claim_unpaid_fee", || {
        h.deposits.claim_unpaid_fee(&h.treasury)
    });
    assert_eq!(h.token.balance(&h.treasury), 4 * USDC * 25 / 1000);

    metered(&h, "withdraw", || {
        h.deposits.withdraw(&buyer.address, &(6 * USDC))
    });
    h.assert_solvent(&[&buyer], &[]);
}
