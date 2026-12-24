//! A swarm with its token, its people and its devices. Every test ends by counting all money.

mod big;
mod costs;
mod court;
mod devices;
mod disputes;
mod hostile;
mod limits;
mod made_up;
mod measure;
mod questions;
mod random;
mod sessions;
mod team;
mod tiny;

use crate::crypto::Here;
use crate::storage::Key;
use crate::{Device, Dispute, Error, Question, Session, Swarm, SwarmClient};
use soroban_sdk::testutils::{Address as _, Events, Ledger};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::{ContractEvent, LedgerEntryData, ScAddress, ScVal, ToXdr};
use soroban_sdk::{Address, BytesN, Env, Event, FromVal, InvokeError, Val, Vec};
use std::collections::BTreeMap;
use whole_ai::judge::Hash;
use whole_ai_engine::{pay_message, Device as Signer, Session as Place};

pub const WINDOW: u32 = 100;
pub const TURN: u32 = 10;
/// An odd number, so that wrong rounding shows.
pub const BOND: i128 = 51;
/// What a device gets if its accuser gives up. The rest of the bond is burned.
pub const WON: i128 = 26;
/// What everybody has at the start.
pub const PURSE: i128 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Swarm(Error),
    /// The payment token refused, and this is its reason.
    Token(u32),
    /// The network stopped the call, as it does for a wrong or missing signature.
    Network,
}

pub const TOO_POOR: Refusal = Refusal::Token(10);
pub const NO_TRUSTLINE: Refusal = Refusal::Token(13);

/// What a call returned, or why it was refused.
pub type Outcome<T> = Result<T, Refusal>;

pub fn outcome<T, C: core::fmt::Debug>(
    result: Result<Result<T, C>, Result<Error, InvokeError>>,
) -> Outcome<T> {
    match result {
        Ok(value) => Ok(value.unwrap()),
        Err(Ok(error)) => Err(Refusal::Swarm(error)),
        Err(Err(InvokeError::Contract(reason))) => Err(Refusal::Token(reason)),
        Err(Err(InvokeError::Abort)) => Err(Refusal::Network),
    }
}

pub fn refused<T>(error: Error) -> Outcome<T> {
    Err(Refusal::Swarm(error))
}

/// Everything the contract owes, added up from the ledger.
#[derive(Default)]
pub struct Books {
    pub funds: BTreeMap<Hash, i128>,
    /// What is left in the sessions and questions.
    pub deposits: BTreeMap<u64, i128>,
    /// The disputes that are still open. For each, the contract keeps a bond.
    pub disputes: BTreeMap<u64, Dispute>,
}

impl Books {
    pub fn sum(&self) -> i128 {
        let bonds = BOND * self.disputes.len() as i128;
        self.funds.values().sum::<i128>() + self.deposits.values().sum::<i128>() + bonds
    }
}

pub struct Harness {
    pub env: Env,
    pub token: TokenClient<'static>,
    pub swarm: SwarmClient<'static>,
    pub buyer: Address,
    /// Signs the lists that pay the devices.
    pub purse: Signer,
    /// The device that notices when another one is wrong.
    pub finder: Signer,
}

impl Harness {
    pub fn new() -> Self {
        Self::with(|env, setup| env.register(Swarm, setup))
    }

    /// Runs the contract as it runs on the network.
    pub fn wasm(code: &[u8]) -> Self {
        Self::with(|env, setup| env.register(code, setup))
    }

    fn with(register: impl FnOnce(&Env, (Address, u32, u32, i128)) -> Address) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(1_000);
        let issuer = Address::generate(&env);
        let token = env.register_stellar_asset_contract_v2(issuer).address();
        let swarm = register(&env, (token.clone(), WINDOW, TURN, BOND));
        let harness = Self {
            token: TokenClient::new(&env, &token),
            swarm: SwarmClient::new(&env, &swarm),
            buyer: Address::generate(&env),
            purse: Signer::new(&[200; 32]),
            finder: Signer::new(&[201; 32]),
            env,
        };
        harness.fund(&harness.buyer);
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

    pub fn now(&self) -> u32 {
        self.env.ledger().sequence()
    }

    pub fn wait(&self, ledgers: u32) {
        self.env.ledger().set_sequence_number(self.now() + ledgers);
    }

    pub fn wait_until(&self, ledger: u32) {
        self.env.ledger().set_sequence_number(ledger);
    }

    /// Somebody with an account that has no trustline for the token. The issuer of another token is
    /// one.
    pub fn outsider(&self) -> Address {
        let admin = Address::generate(&self.env);
        let other = self.env.register_stellar_asset_contract_v2(admin);
        other.issuer().address()
    }

    pub fn hash(&self, bytes: Hash) -> BytesN<32> {
        BytesN::from_array(&self.env, &bytes)
    }

    pub fn signature(&self, bytes: [u8; 64]) -> BytesN<64> {
        BytesN::from_array(&self.env, &bytes)
    }

    pub fn key(&self, signer: &Signer) -> BytesN<32> {
        self.hash(signer.key())
    }

    pub fn list(&self, amounts: &[(&Signer, i128)]) -> Vec<(BytesN<32>, i128)> {
        let amounts = amounts.iter().map(|(who, amount)| (self.key(who), *amount));
        Vec::from_iter(&self.env, amounts)
    }

    pub fn device(&self, signer: &Signer) -> Device {
        self.swarm.device(&self.key(signer))
    }

    /// Gives devices funds without a session.
    pub fn stake(&self, amounts: &[(&Signer, i128)]) {
        self.swarm.stake(&self.person(), &self.list(amounts));
    }

    /// Punishes a device as if it had missed a deadline.
    pub fn silence(&self, signer: &Signer) {
        let punish = || crate::devices::punish(&self.env, 0, self.key(signer), None);
        self.env.as_contract(&self.swarm.address, punish).unwrap();
    }

    pub fn start(&self, deposit: i128) -> u64 {
        self.swarm
            .start(&self.buyer, &self.key(&self.purse), &deposit)
    }

    /// The number that follows from the arguments of a call, worked out as a page does it.
    pub fn number(&self, arguments: impl ToXdr) -> u64 {
        let bytes = arguments.to_xdr(&self.env);
        let hash = self.env.crypto().sha256(&bytes).to_array();
        u64::from_be_bytes(*hash.first_chunk().unwrap())
    }

    /// What signatures for a session have to name.
    pub fn place(&self, session: u64) -> Place {
        let here = self
            .env
            .as_contract(&self.swarm.address, || Here::new(&self.env));
        Place {
            network: here.network,
            contract: here.contract,
            id: session,
        }
    }

    /// Sends in a list that the buyer signed.
    pub fn pay(&self, session: u64, number: u64, totals: &[(&Signer, i128)]) -> Outcome<i128> {
        let signed = totals.iter().map(|(who, total)| (who.key(), *total));
        let signed: std::vec::Vec<_> = signed.collect();
        let message = pay_message(&self.place(session), number, &signed);
        let signature = self.signature(self.purse.sign(&message));
        outcome(
            self.swarm
                .try_pay(&session, &number, &self.list(totals), &signature),
        )
    }

    /// What the swarm told everyone in the last call.
    pub fn events(&self) -> std::vec::Vec<ContractEvent> {
        let all = self.env.events().all();
        let all = all.filter_by_contract(&self.swarm.address);
        all.events().to_vec()
    }

    /// An event of the swarm as the network hands it out.
    pub fn event(&self, event: &impl Event) -> ContractEvent {
        event.to_xdr(&self.env, &self.swarm.address)
    }

    /// Everything the contract keeps in the ledger, except for its own instance.
    fn records(&self) -> std::vec::Vec<(Key, Val)> {
        let here = ScAddress::from(&self.swarm.address);
        let entries = self.env.to_ledger_snapshot().ledger_entries;
        let records = entries
            .into_iter()
            .filter_map(|(_, (entry, _))| match entry.data {
                LedgerEntryData::ContractData(data) if data.contract == here => Some(data),
                _ => None,
            });
        records
            .filter(|data| data.key != ScVal::LedgerKeyContractInstance)
            .map(|data| {
                let [key, value] = [&data.key, &data.val].map(|v| Val::from_val(&self.env, v));
                (Key::from_val(&self.env, &key), value)
            })
            .collect()
    }

    /// Adds up what the contract owes to everybody and compares it with what it holds.
    pub fn count_money(&self) -> Books {
        let mut books = Books::default();
        let (mut open, mut disputes) = (BTreeMap::new(), BTreeMap::new());
        for (key, value) in self.records() {
            match key {
                Key::Device(key) => {
                    let device = Device::from_val(&self.env, &value);
                    let is_sound = 0 <= device.leaving && device.leaving <= device.funds;
                    assert!(
                        is_sound && !(device.caught && device.funds > 0),
                        "{device:?}"
                    );
                    books.funds.insert(key.to_array(), device.funds);
                    if device.disputes > 0 {
                        open.insert(key.to_array(), device.disputes);
                    }
                }
                Key::Session(id) => {
                    let session = Session::from_val(&self.env, &value);
                    assert!(session.left >= 0, "{session:?}");
                    books.deposits.insert(id, session.left);
                }
                Key::Dispute(id) => {
                    let dispute = Dispute::from_val(&self.env, &value);
                    *disputes.entry(dispute.device.to_array()).or_insert(0) += 1;
                    books.disputes.insert(id, dispute);
                }
                _ => {}
            }
        }
        assert_eq!(open, disputes, "open disputes");
        assert_eq!(self.token.balance(&self.swarm.address), books.sum());
        books
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            self.count_money();
        }
    }
}
