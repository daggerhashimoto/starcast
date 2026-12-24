//! Tokens that cheat, and what a contract has to be created with.

use super::{outcome, refused, Harness, Outcome, Refusal, BOND, TURN, WINDOW};
use crate::{Error, Swarm, SwarmClient};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::xdr::{Asset, ContractIdPreimage, HashIdPreimage, HashIdPreimageContractId};
use soroban_sdk::{contract, contractimpl, contracttype, Address, BytesN, Env, Vec};
use std::panic::{catch_unwind, AssertUnwindSafe};
use whole_ai_engine::Device as Signer;

/// Whether the network gave a reason with these words for what it stopped last.
pub fn network_said(env: &Env, words: &str) -> bool {
    let events = env.host().get_diagnostic_events().unwrap();
    std::format!("{events:?}").contains(words)
}

/// What the token does instead of just moving the amount.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Trick {
    None,
    KeepsAFee,
    MovesNothing,
    MovesTwice,
    TakesFunds,
    /// The one of this session.
    TakesTheRefund(u64),
    StakesAgain,
}

#[contracttype]
enum Slot {
    Trick,
    Victim,
    Balance(Address),
}

#[contract]
struct BadToken;

#[contractimpl]
impl BadToken {
    pub fn play(env: Env, trick: Trick, victim: Address) {
        env.storage().instance().set(&Slot::Trick, &trick);
        env.storage().instance().set(&Slot::Victim, &victim);
    }

    pub fn mint(env: Env, to: Address, amount: i128) {
        let slot = Slot::Balance(to.clone());
        let sum = Self::balance(env.clone(), to) + amount;
        env.storage().persistent().set(&slot, &sum);
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        let slot = Slot::Balance(id);
        env.storage().persistent().get(&slot).unwrap_or(0)
    }

    pub fn burn(env: Env, from: Address, amount: i128) {
        Self::mint(env, from, -amount);
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        let trick = env.storage().instance().get(&Slot::Trick);
        let victim = || {
            let victim = env.storage().instance().get(&Slot::Victim).unwrap();
            SwarmClient::new(&env, &victim)
        };
        let device = BytesN::from_array(&env, &Signer::new(&[1; 32]).key());
        let moved = match trick.unwrap_or(Trick::None) {
            Trick::None => amount,
            Trick::KeepsAFee => amount - 1,
            Trick::MovesNothing => 0,
            Trick::MovesTwice => 2 * amount,
            Trick::TakesFunds => victim().take(&device),
            Trick::TakesTheRefund(session) => victim().refund(&session),
            Trick::StakesAgain => {
                victim().stake(&from, &Vec::from_array(&env, [(device, 1)]));
                amount
            }
        };
        Self::mint(env.clone(), from, -moved);
        Self::mint(env, to, moved);
    }
}

/// A swarm that was created with the bad token while it still behaved.
struct Bad {
    env: Env,
    token: BadTokenClient<'static>,
    swarm: SwarmClient<'static>,
    person: Address,
    device: BytesN<32>,
}

impl Bad {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(1_000);
        let token = env.register(BadToken, ());
        let swarm = env.register(Swarm, (token.clone(), WINDOW, TURN, BOND));
        let person = Address::generate(&env);
        let bad = Self {
            token: BadTokenClient::new(&env, &token),
            swarm: SwarmClient::new(&env, &swarm),
            device: BytesN::from_array(&env, &Signer::new(&[1; 32]).key()),
            person,
            env,
        };
        bad.token.mint(&bad.person, &1_000);
        bad
    }

    fn play(&self, trick: Trick) {
        self.token.play(&trick, &self.swarm.address);
    }

    fn stake(&self, amount: i128) -> Outcome<()> {
        let stakes = Vec::from_array(&self.env, [(self.device.clone(), amount)]);
        outcome(self.swarm.try_stake(&self.person, &stakes))
    }

    fn start(&self, deposit: i128) -> Outcome<u64> {
        let hash = BytesN::from_array(&self.env, &[7; 32]);
        outcome(self.swarm.try_start(&self.person, &hash, &deposit))
    }

    fn held(&self) -> i128 {
        self.token.balance(&self.swarm.address)
    }
}

#[test]
fn money_counts_only_when_all_of_it_arrives() {
    let bad = Bad::new();
    for trick in [Trick::KeepsAFee, Trick::MovesNothing, Trick::MovesTwice] {
        bad.play(trick);
        assert_eq!(bad.stake(100), refused(Error::BadTransfer), "{trick:?}");
        assert_eq!(bad.start(100), refused(Error::BadTransfer), "{trick:?}");
        assert_eq!((bad.held(), bad.swarm.device(&bad.device).funds), (0, 0));
    }
}

#[test]
fn a_token_cannot_call_back_into_the_contract() {
    let bad = Bad::new();
    assert_eq!(bad.stake(100), Ok(()));
    let session = bad.start(300).unwrap();
    let to = bad.person.clone();
    bad.env.as_contract(&bad.swarm.address, || {
        // As if the device had asked for its funds a window ago.
        let mut device = crate::devices::load(&bad.env, &bad.device);
        (device.leaving, device.leaving_to) = (100, Some(to));
        crate::devices::save(&bad.env, &bad.device, &device);
    });
    bad.swarm.stop(&session);
    bad.env.ledger().set_sequence_number(1_000 + WINDOW);

    let tricks = [
        Trick::TakesFunds,
        Trick::TakesTheRefund(session),
        Trick::StakesAgain,
    ];
    for trick in tricks {
        let calls: [&dyn Fn() -> Option<Refusal>; 4] = [
            &|| outcome(bad.swarm.try_take(&bad.device)).err(),
            &|| outcome(bad.swarm.try_refund(&session)).err(),
            &|| bad.stake(5).err(),
            &|| bad.start(5).err(),
        ];
        let reason = "Contract re-entry is not allowed";
        for call in calls {
            bad.play(trick);
            assert!(!network_said(&bad.env, reason));
            assert_eq!(call(), Some(Refusal::Network), "{trick:?}");
            assert!(network_said(&bad.env, reason), "{trick:?}");
        }
        assert_eq!(bad.held(), 400, "{trick:?}");
    }
    bad.play(Trick::None);
    assert_eq!(bad.swarm.take(&bad.device), 100);
    assert_eq!(bad.swarm.refund(&session), 300);
    assert_eq!((bad.held(), bad.token.balance(&bad.person)), (0, 1_000));
}

/// Creates a contract and tells whether that worked.
fn creates(env: &Env, token: &Address, window: u32, turn: u32, bond: i128) -> bool {
    let create = || env.register(Swarm, (token.clone(), window, turn, bond));
    catch_unwind(AssertUnwindSafe(create)).is_ok()
}

#[test]
fn a_contract_needs_sensible_numbers() {
    let h = Harness::new();
    let token = &h.token.address;
    let creates = |window, turn, bond| creates(&h.env, token, window, turn, bond);
    assert!(creates(1, 1, 1));
    assert!(creates(518_400, 518_400, i128::MAX));
    assert!(!creates(WINDOW, 0, BOND));
    assert!(!creates(TURN - 1, TURN, BOND));
    assert!(!creates(518_401, TURN, BOND));
    assert!(!creates(WINDOW, TURN, 0));
    assert!(!creates(WINDOW, TURN, -1));

    let setup = h.swarm.setup();
    assert_eq!((setup.window, setup.turn, setup.bond), (WINDOW, TURN, BOND));
    assert_eq!(setup.token, h.token.address);
}

/// The address of the contract that stands for XLM on this network.
fn xlm(env: &Env) -> Address {
    use soroban_sdk::xdr::{Hash, Limits, ScAddress, WriteXdr};
    let preimage = HashIdPreimage::ContractId(HashIdPreimageContractId {
        network_id: Hash(env.ledger().network_id().to_array()),
        contract_id_preimage: ContractIdPreimage::Asset(Asset::Native),
    });
    let bytes = preimage.to_xdr(Limits::none()).unwrap();
    let bytes = soroban_sdk::Bytes::from_slice(env, &bytes);
    let id = Hash(env.crypto().sha256(&bytes).to_array());
    use soroban_sdk::TryFromVal;
    Address::try_from_val(env, &ScAddress::Contract(id.into())).unwrap()
}

#[test]
fn xlm_is_refused_because_it_cannot_be_burned() {
    let env = Env::default();
    let token = xlm(&env);
    env.host()
        .invoke_function(soroban_sdk::xdr::HostFunction::CreateContract(
            soroban_sdk::xdr::CreateContractArgs {
                contract_id_preimage: ContractIdPreimage::Asset(Asset::Native),
                executable: soroban_sdk::xdr::ContractExecutable::StellarAsset,
            },
        ))
        .unwrap();
    let name = soroban_sdk::token::TokenClient::new(&env, &token).name();
    assert_eq!(name, soroban_sdk::String::from_str(&env, "native"));
    assert!(!creates(&env, &token, WINDOW, TURN, BOND));
    assert!(network_said(&env, "operation invalid on native asset"));
}
