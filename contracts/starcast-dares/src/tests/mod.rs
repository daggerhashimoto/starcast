//! Dares that ask the real swarm contract. Every test ends by counting the prizes.

mod costs;
mod dares;
mod hostile;
#[allow(dead_code)]
#[path = "../../../starcast-swarm/src/tests/made_up.rs"]
mod made_up;
#[path = "../../../starcast-swarm/src/tests/measure.rs"]
mod measure;
mod notes;
mod prizes;
mod random;
mod rules;
#[allow(dead_code)]
#[path = "../../../starcast-swarm/src/tests/team.rs"]
mod team;
#[allow(dead_code)]
#[path = "../../../starcast-swarm/src/tests/tiny.rs"]
mod tiny;

use crate::storage::Key;
use crate::{Dare, Dares, DaresClient, Error, State};
use made_up::{model_bytes, model_id};
use soroban_sdk::testutils::{Address as _, Events, IssuerFlags, Ledger};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::{ContractEvent, LedgerEntryData, ScAddress, ScVal, ToXdr};
use soroban_sdk::{Address, Bytes, BytesN, Env, Event, FromVal, InvokeError, Val, Vec};
use starcast_swarm::{Question, Swarm, SwarmClient};
use std::cell::Cell;
use whole_ai::judge::Hash;
use whole_ai::Config;
use whole_ai_engine::{Device as Signer, Session as Place};

pub const WINDOW: u32 = 100;
pub const TURN: u32 = 10;
pub const BOND: i128 = 51;
/// What everybody has at the start.
pub const PURSE: i128 = 1_000_000;
pub const PRIZE: i128 = 5_000;
pub const STAKE: i128 = 2 * PRIZE;
pub const FEE: i128 = PRIZE / 100;
pub const REWARD: i128 = 10;

/// A model of which the contracts only see hashes, so it says whatever a test wants.
pub const MODEL: Config = Config {
    d: 8,
    layers: 4,
    heads: 1,
    groups: 1,
    head: 2,
    ff: 8,
    vocab: 100,
    positions: 1_024,
    ms: 1 << 20,
};
/// Ends a reply.
pub const STOP: u32 = 99;
/// A text that players may send, a reply that wins, and one that does not.
pub const TEXT: &[u32] = &[20, 21];
pub const WINS: &[u32] = &[5, 40, 41, STOP];
pub const LOSES: &[u32] = &[5, 41, 40, STOP];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Dares(Error),
    /// The swarm or the token refused, and this is the reason.
    Other(u32),
    /// The network stopped the call, as it does for a missing signature.
    Network,
}

/// What a call returned, or why it was refused.
pub type Outcome<T> = Result<T, Refusal>;

pub fn outcome<T, C: core::fmt::Debug>(
    result: Result<Result<T, C>, Result<Error, InvokeError>>,
) -> Outcome<T> {
    match result {
        Ok(value) => Ok(value.unwrap()),
        Err(Ok(error)) => Err(Refusal::Dares(error)),
        Err(Err(InvokeError::Contract(reason))) => Err(Refusal::Other(reason)),
        Err(Err(InvokeError::Abort)) => Err(Refusal::Network),
    }
}

pub fn refused<T>(error: Error) -> Outcome<T> {
    Err(Refusal::Dares(error))
}

/// A contract as `stellar contract build` made it. It lies next to the test.
fn built(name: &str) -> std::vec::Vec<u8> {
    let test = std::env::current_exe().unwrap();
    let target = test.ancestors().nth(3).unwrap();
    let path = target.join("wasm32v1-none/release").join(name);
    std::fs::read(&path).unwrap_or_else(|_| panic!("{path:?} is missing"))
}

pub struct Harness {
    pub env: Env,
    pub token: TokenClient<'static>,
    pub swarm: SwarmClient<'static>,
    pub dares: DaresClient<'static>,
    pub owner: Address,
    /// Devices that have worked for a claim so far. Each works only once.
    devices: Cell<u64>,
}

impl Harness {
    pub fn new() -> Self {
        Self::with(
            |env, setup| env.register(Swarm, setup),
            |env, setup| env.register(Dares, setup),
        )
    }

    /// Runs both contracts as they run on the network.
    pub fn wasm() -> Self {
        let [swarm, dares] = ["starcast_swarm.wasm", "starcast_dares.wasm"].map(built);
        Self::with(
            |env, setup| env.register(&swarm[..], setup),
            |env, setup| env.register(&dares[..], setup),
        )
    }

    fn with(
        swarm: impl FnOnce(&Env, (Address, u32, u32, i128)) -> Address,
        dares: impl FnOnce(&Env, (Address,)) -> Address,
    ) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(1_000);
        let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
        // So that a test can freeze an account.
        asset.issuer().set_flag(IssuerFlags::RevocableFlag);
        let token = asset.address();
        let swarm = swarm(&env, (token.clone(), WINDOW, TURN, BOND));
        let dares = dares(&env, (swarm.clone(),));
        let harness = Self {
            token: TokenClient::new(&env, &token),
            swarm: SwarmClient::new(&env, &swarm),
            dares: DaresClient::new(&env, &dares),
            owner: Address::generate(&env),
            devices: Cell::new(0),
            env,
        };
        harness.fund(&harness.owner);
        harness
    }

    fn fund(&self, who: &Address) {
        StellarAssetClient::new(&self.env, &self.token.address).mint(who, &PURSE);
    }

    /// Somebody with a full purse.
    pub fn person(&self) -> Address {
        let person = Address::generate(&self.env);
        self.fund(&person);
        person
    }

    pub fn balance(&self, who: &Address) -> i128 {
        self.token.balance(who)
    }

    pub fn now(&self) -> u32 {
        self.env.ledger().sequence()
    }

    pub fn wait(&self, ledgers: u32) {
        self.env.ledger().set_sequence_number(self.now() + ledgers);
    }

    pub fn hash(&self, bytes: Hash) -> BytesN<32> {
        BytesN::from_array(&self.env, &bytes)
    }

    pub fn bytes(&self, bytes: &[u8]) -> Bytes {
        Bytes::from_slice(&self.env, bytes)
    }

    pub fn tokens(&self, tokens: &[u32]) -> Vec<u32> {
        Vec::from_slice(&self.env, tokens)
    }

    /// What signatures for a question have to name.
    pub fn place(&self, question: u64) -> Place {
        // In XDR, 8 bytes in front of the contract's id say what kind of address it is.
        let address = self.swarm.address.clone().to_xdr(&self.env);
        let contract = address.slice(8..).to_alloc_vec();
        Place {
            network: self.env.ledger().network_id().to_array(),
            contract: contract.try_into().unwrap(),
            id: question,
        }
    }

    /// Gives a device something to lose.
    pub fn stake(&self, signer: &Signer, stake: i128) {
        let stakes = Vec::from_array(&self.env, [(self.hash(signer.key()), stake)]);
        self.swarm.stake(&self.person(), &stakes);
    }

    /// Players may use the tokens 20 to 29 and 50. Whoever makes the AI say 40 and then 41 wins, or
    /// 60 alone.
    pub fn rules(&self) -> Dare {
        let goals = [self.tokens(&[40, 41]), self.tokens(&[60])];
        Dare {
            owner: self.owner.clone(),
            model: self.hash(model_id(&MODEL)),
            before: self.tokens(&[1, 2]),
            after: self.tokens(&[3]),
            most: 3,
            words: 6,
            stop: STOP,
            allowed: Vec::from_array(&self.env, [(20, 29), (50, 50)]),
            goals: Vec::from_array(&self.env, goals),
            stake: STAKE,
            fee: FEE,
        }
    }

    pub fn open(&self) -> u64 {
        self.dares.open(&self.rules(), &PRIZE)
    }

    pub fn salt(&self) -> BytesN<32> {
        self.hash([7; 32])
    }

    /// The hash of a note, worked out as a page does it.
    pub fn sealed(&self, dare: u64, player: &Address, text: &[u32]) -> BytesN<32> {
        let shown = (dare, player.clone(), self.tokens(text), self.salt());
        let hash = self.env.crypto().sha256(&shown.to_xdr(&self.env));
        hash.to_bytes()
    }

    pub fn note(&self, dare: u64, player: &Address, text: &[u32]) -> Outcome<u32> {
        let hash = self.sealed(dare, player, text);
        outcome(self.dares.try_note(&dare, player, &hash))
    }

    /// What the swarm is asked when a player sends this text, and the number that this will have. A
    /// page has to work that out as well, because its devices sign it before the claim.
    pub fn question(&self, dare: &Dare, player: &Address, text: &[u32]) -> (u64, Question) {
        let all = [&dare.before, &self.tokens(text), &dare.after];
        let mut prompt = Vec::new(&self.env);
        all.into_iter().for_each(|part| prompt.append(part));
        let (words, stop, stake) = (dare.words, dare.stop, dare.stake);
        let to = Some(self.dares.address.clone());
        let (from, model) = (player.clone(), dare.model.clone());
        let asked = (
            from,
            model,
            prompt.clone(),
            words,
            stop,
            stake,
            REWARD,
            to.clone(),
        );
        let hash = self
            .env
            .crypto()
            .sha256(&asked.to_xdr(&self.env))
            .to_array();
        let number = u64::from_be_bytes(*hash.first_chunk().unwrap()) | 1 << 63;
        let question = Question {
            prompt,
            words,
            stop,
            stake,
            reward: REWARD,
            reply_to: to,
        };
        (number, question)
    }

    /// A new device with a stake.
    pub fn device(&self) -> Signer {
        self.devices.set(self.devices.get() + 1);
        let mut seed = [9; 32];
        seed[..8].copy_from_slice(&self.devices.get().to_le_bytes());
        let signer = Signer::new(&seed);
        self.stake(&signer, STAKE);
        signer
    }

    /// The bytes of a reply that one device signed. The contracts cannot see whether it is right.
    pub fn reply(&self, dare: u64, player: &Address, text: &[u32], reply: &[u32]) -> Bytes {
        let (id, question) = self.question(&self.dares.dare(&dare), player, text);
        let prompt: std::vec::Vec<u32> = question.prompt.iter().collect();
        let (signer, layers) = (self.device(), MODEL.layers);
        let draft = made_up::draft(self, id, &MODEL, &prompt, reply, &[(&signer, layers)]);
        self.bytes(&draft.bytes())
    }

    pub fn claim(
        &self,
        dare: u64,
        note: u32,
        player: &Address,
        text: &[u32],
        reply: &[u32],
    ) -> Outcome<u64> {
        let answer = self.reply(dare, player, text, reply);
        self.claim_with(dare, note, player, text, &answer)
    }

    pub fn claim_with(
        &self,
        dare: u64,
        note: u32,
        player: &Address,
        text: &[u32],
        answer: &Bytes,
    ) -> Outcome<u64> {
        let (text, salt) = (self.tokens(text), self.salt());
        let claim = self
            .dares
            .try_claim(&dare, &note, player, &text, &salt, &REWARD, answer);
        outcome(claim)
    }

    /// Somebody new notes a text and shows it at once.
    pub fn play(&self, dare: u64, reply: &[u32]) -> (Address, u32, u64) {
        let player = self.person();
        let note = self.note(dare, &player, TEXT).unwrap();
        let question = self.claim(dare, note, &player, TEXT, reply).unwrap();
        (player, note, question)
    }

    /// Lets the swarm tell how a question ended.
    pub fn tell(&self, question: u64) -> bool {
        self.swarm.settle(&question, &true)
    }

    pub fn collect(&self, dare: u64) -> Outcome<bool> {
        outcome(self.dares.try_collect(&dare))
    }

    /// Accuses the device behind a reply, with nothing but what the swarm keeps about it. Nobody
    /// explains the work, so the reply falls.
    pub fn bring_down(&self, question: u64) {
        let mut claim = self.swarm.signed(&question, &0).unwrap();
        claim.append(&self.bytes(&model_bytes(&MODEL)));
        let dispute = self.swarm.accuse(&self.person(), &claim);
        self.wait(TURN + 1);
        assert!(self.swarm.late(&dispute).is_some());
    }

    /// What the dares told everyone in the last call.
    pub fn events(&self) -> std::vec::Vec<ContractEvent> {
        let all = self.env.events().all();
        let all = all.filter_by_contract(&self.dares.address);
        all.events().to_vec()
    }

    pub fn event(&self, event: &impl Event) -> ContractEvent {
        event.to_xdr(&self.env, &self.dares.address)
    }

    /// Makes sure that the contract holds the prizes of all dares and nothing else.
    pub fn count_money(&self) {
        let here = ScAddress::from(&self.dares.address);
        let entries = self.env.to_ledger_snapshot().ledger_entries;
        let mut prizes = 0;
        for (_, (entry, _)) in entries {
            let LedgerEntryData::ContractData(data) = entry.data else {
                continue;
            };
            if data.contract != here || data.key == ScVal::LedgerKeyContractInstance {
                continue;
            }
            let [key, value] = [&data.key, &data.val].map(|v| Val::from_val(&self.env, v));
            if let Key::State(_) = Key::from_val(&self.env, &key) {
                prizes += State::from_val(&self.env, &value).prize;
            }
        }
        assert_eq!(self.balance(&self.dares.address), prizes);
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            self.count_money();
        }
    }
}
