#![cfg(test)]
extern crate std;

use crate::{BlinkFactory, BlinkFactoryClient};
use blink_types::{AgreementType, EscrowConfig, YieldPolicy};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::token::{Client as TokenClient, StellarAssetClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Val, Vec,
};

#[soroban_sdk::contract]
pub struct MockDeFindex;

#[soroban_sdk::contractimpl]
impl MockDeFindex {
    pub fn init_mock(env: Env, asset: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("ASSET"), &asset);
    }

    pub fn deposit(
        env: Env,
        amounts_desired: Vec<i128>,
        amounts_min: Vec<i128>,
        to: Address,
        _invest: bool,
    ) -> (Vec<i128>, i128, Val) {
        let amount = amounts_desired.get(0).unwrap();
        let min_amount = amounts_min.get(0).unwrap_or(0);
        assert!(amount >= min_amount, "MockDeFindex: slippage on deposit");

        let asset: Address = env
            .storage()
            .instance()
            .get(&symbol_short!("ASSET"))
            .unwrap();
        TokenClient::new(&env, &asset).transfer(&to, &env.current_contract_address(), &amount);

        (amounts_desired, amount, 0u32.into_val(&env))
    }

    pub fn withdraw(
        env: Env,
        _withdraw_shares: i128,
        min_amounts_out: Vec<i128>,
        from: Address,
    ) -> Vec<i128> {
        let asset: Address = env
            .storage()
            .instance()
            .get(&symbol_short!("ASSET"))
            .unwrap();
        let token = TokenClient::new(&env, &asset);
        let payout = token.balance(&env.current_contract_address());
        let min_out = min_amounts_out.get(0).unwrap_or(0);
        assert!(payout >= min_out, "MockDeFindex: slippage on withdraw");

        if payout > 0 {
            token.transfer(&env.current_contract_address(), &from, &payout);
        }
        vec![&env, payout]
    }
}

mod vault_wasm {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/blink_protocol.wasm");
}

struct TestHarness<'a> {
    env: &'a Env,
    sender: Address,
    recipient: Address,
    treasury: Address,
    arbitrator: Address,
    usdc_id: Address,
    usdc: TokenClient<'a>,
    usdc_admin: StellarAssetClient<'a>,
    factory: BlinkFactoryClient<'a>,
    defindex_id: Address,
    vault_wasm_hash: BytesN<32>,
}

fn setup<'a>(env: &'a Env) -> TestHarness<'a> {
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.timestamp = 10_000;
        li.sequence_number = 100;
    });

    let sender = Address::generate(env);
    let recipient = Address::generate(env);
    let treasury = Address::generate(env);
    let arbitrator = Address::generate(env);
    let token_admin = Address::generate(env);

    let usdc_id = env
        .register_stellar_asset_contract_v2(token_admin)
        .address();
    let usdc = TokenClient::new(env, &usdc_id);
    let usdc_admin = StellarAssetClient::new(env, &usdc_id);
    usdc_admin.mint(&sender, &100_000);

    let defindex_id = env.register(MockDeFindex, ());
    MockDeFindexClient::new(env, &defindex_id).init_mock(&usdc_id);

    let vault_wasm_hash = env.deployer().upload_contract_wasm(vault_wasm::WASM);

    let factory_id = env.register(
        BlinkFactory,
        (
            &treasury,
            &arbitrator,
            &vault_wasm_hash,
            &defindex_id,
            &10_i128,
            &50_i128,
            &500_u32,
        ),
    );
    let factory = BlinkFactoryClient::new(env, &factory_id);

    TestHarness {
        env,
        sender,
        recipient,
        treasury,
        arbitrator,
        usdc_id,
        usdc,
        usdc_admin,
        factory,
        defindex_id,
        vault_wasm_hash,
    }
}

fn sign_claim(
    env: &Env,
    signing_key: &SigningKey,
    vault_addr: &Address,
    recipient: &Address,
    amount: i128,
) -> Bytes {
    let mut payload = Bytes::new(env);
    payload.append(&vault_addr.clone().to_xdr(env));
    payload.append(&recipient.clone().to_xdr(env));
    payload.append(&Bytes::from_slice(env, &amount.to_be_bytes()));

    let mut raw = std::vec![0u8; payload.len() as usize];
    payload.copy_into_slice(&mut raw);
    let sig = signing_key.sign(&raw).to_bytes();
    Bytes::from_slice(env, &sig)
}

fn make_config(
    h: &TestHarness,
    seed_byte: u8,
    agreement_type: AgreementType,
) -> (SigningKey, EscrowConfig) {
    let signing_key = SigningKey::from_bytes(&[seed_byte; 32]);
    let claim_pubkey = BytesN::from_array(h.env, &signing_key.verifying_key().to_bytes());
    let config = EscrowConfig {
        principal: 1_000,
        base_fee: 10,
        cancellation_fee: 50,
        asset: h.usdc_id.clone(),
        sender: h.sender.clone(),
        platform_address: h.treasury.clone(),
        arbitrator: h.arbitrator.clone(),
        defindex_address: h.defindex_id.clone(),
        share_token_address: h.defindex_id.clone(),
        platform_fee_bps: 500,
        reserve_ratio_bps: 1_000,
        claim_hash: claim_pubkey,
        agreement_type,
        claimable_at: None,
        expiry_timestamp: Some(h.env.ledger().timestamp() + 100_000),
        yield_policy: YieldPolicy::Split,
    };
    (signing_key, config)
}

#[test]
fn test_lock_cpi_yield_split_and_gasless_ed25519_claim() {
    let env = Env::default();
    let h = setup(&env);

    let (claim_key, config) = make_config(&h, 1, AgreementType::Lock);
    let salt = BytesN::from_array(&env, &[1; 32]);
    let vault_addr = h.factory.deploy_escrow(&h.vault_wasm_hash, &salt, &config);

    assert_eq!(h.usdc.balance(&vault_addr), 100);
    assert_eq!(h.usdc.balance(&h.defindex_id), 900);
    assert_eq!(h.usdc.balance(&h.treasury), 10);

    h.usdc_admin.mint(&h.defindex_id, &50);

    let sig = sign_claim(&env, &claim_key, &vault_addr, &h.recipient, 1_000);
    let vault = vault_wasm::Client::new(&env, &vault_addr);
    vault.claim(&sig, &h.recipient, &1_000);

    assert_eq!(h.usdc.balance(&h.treasury), 12);
    assert_eq!(h.usdc.balance(&h.recipient), 1_024);
    assert_eq!(h.usdc.balance(&vault_addr), 0);
    assert_eq!(h.usdc.balance(&h.sender), 99_014);
}

#[test]
fn test_sc05_frontrunning_attacker_swap_rejected() {
    let env = Env::default();
    let h = setup(&env);

    let (claim_key, config) = make_config(&h, 7, AgreementType::Instant);
    let salt = BytesN::from_array(&env, &[7; 32]);
    let vault_addr = h.factory.deploy_escrow(&h.vault_wasm_hash, &salt, &config);

    // Backend signs claim specifically for `h.recipient`
    let sig_for_recipient = sign_claim(&env, &claim_key, &vault_addr, &h.recipient, 1_000);
    let attacker = Address::generate(&env);

    // Mempool attacker copies the 64-byte signature and swaps recipient -> attacker
    let vault = vault_wasm::Client::new(&env, &vault_addr);
    assert!(vault
        .try_claim(&sig_for_recipient, &attacker, &1_000)
        .is_err());

    // Original recipient claim still succeeds
    vault.claim(&sig_for_recipient, &h.recipient, &1_000);
    assert_eq!(h.usdc.balance(&h.recipient), 1_000);
}

#[test]
fn test_sc01_reject_zero_and_negative_claim() {
    let env = Env::default();
    let h = setup(&env);

    let (claim_key, config) = make_config(&h, 2, AgreementType::Instant);
    let salt = BytesN::from_array(&env, &[2; 32]);
    let vault_addr = h.factory.deploy_escrow(&h.vault_wasm_hash, &salt, &config);
    let vault = vault_wasm::Client::new(&env, &vault_addr);

    let sig_zero = sign_claim(&env, &claim_key, &vault_addr, &h.recipient, 0);
    let sig_neg = sign_claim(&env, &claim_key, &vault_addr, &h.recipient, -500);
    assert!(vault.try_claim(&sig_zero, &h.recipient, &0).is_err());
    assert!(vault.try_claim(&sig_neg, &h.recipient, &-500).is_err());
}

#[test]
fn test_sc02_reclaim_succeeds_under_strategy_loss() {
    let env = Env::default();
    let h = setup(&env);

    let (_claim_key, config) = make_config(&h, 3, AgreementType::Lock);
    let salt = BytesN::from_array(&env, &[3; 32]);
    let vault_addr = h.factory.deploy_escrow(&h.vault_wasm_hash, &salt, &config);

    let burn_sink = Address::generate(&env);
    h.usdc.transfer(&h.defindex_id, &burn_sink, &20);

    env.ledger().with_mut(|li| {
        li.timestamp += 100_001;
    });

    let vault = vault_wasm::Client::new(&env, &vault_addr);
    vault.reclaim();

    assert_eq!(h.usdc.balance(&vault_addr), 0);
    assert_eq!(h.usdc.balance(&h.sender), 100_000 - 1_000 - 10 + 980);
}

#[test]
fn test_sc03_factory_blocks_spoofed_wasm_strategy_and_zero_fees() {
    let env = Env::default();
    let h = setup(&env);

    let bad_wasm = BytesN::from_array(&env, &[9; 32]);
    let salt = BytesN::from_array(&env, &[4; 32]);

    let (_, cfg1) = make_config(&h, 4, AgreementType::Instant);
    assert!(h
        .factory
        .try_deploy_escrow(&bad_wasm, &salt, &cfg1)
        .is_err());

    let (_, mut cfg2) = make_config(&h, 4, AgreementType::Lock);
    cfg2.defindex_address = Address::generate(&env);
    assert!(h
        .factory
        .try_deploy_escrow(&h.vault_wasm_hash, &salt, &cfg2)
        .is_err());

    let (_, mut cfg3) = make_config(&h, 4, AgreementType::Instant);
    cfg3.base_fee = 0;
    assert!(h
        .factory
        .try_deploy_escrow(&h.vault_wasm_hash, &salt, &cfg3)
        .is_err());
}

#[test]
fn test_sc04_partial_claim_then_cancel_accounting() {
    let env = Env::default();
    let h = setup(&env);

    let (claim_key, config) = make_config(&h, 5, AgreementType::Instant);
    let salt = BytesN::from_array(&env, &[5; 32]);
    let vault_addr = h.factory.deploy_escrow(&h.vault_wasm_hash, &salt, &config);
    let vault = vault_wasm::Client::new(&env, &vault_addr);

    let sig = sign_claim(&env, &claim_key, &vault_addr, &h.recipient, 400);
    vault.claim(&sig, &h.recipient, &400);
    assert_eq!(h.usdc.balance(&h.recipient), 400);

    h.usdc_admin.mint(&vault_addr, &100);

    vault.cancel();
    assert_eq!(h.usdc.balance(&h.treasury), 65);
    assert_eq!(h.usdc.balance(&vault_addr), 0);
    assert_eq!(h.usdc.balance(&h.sender), 100_000 - 1_000 - 10 + 645);
}

#[test]
fn test_sc09_sc11_sc12_pause_dispute_and_two_step_treasury() {
    let env = Env::default();
    let h = setup(&env);

    let (_claim_key, config) = make_config(&h, 6, AgreementType::Lock);
    let salt = BytesN::from_array(&env, &[6; 32]);
    let vault_addr = h.factory.deploy_escrow(&h.vault_wasm_hash, &salt, &config);
    let vault = vault_wasm::Client::new(&env, &vault_addr);

    assert!(vault.try_prepare_for_settlement().is_err());

    vault.resolve_dispute(&false);
    vault.reclaim();
    assert_eq!(h.usdc.balance(&vault_addr), 0);

    let new_treasury = Address::generate(&env);
    h.factory.admin_propose_treasury(&new_treasury);
    h.factory.admin_accept_treasury();
    h.factory.admin_pause_factory(&true);
}
