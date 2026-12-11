#![no_std]
#![allow(clippy::too_many_arguments)]
use blink_types::{Error, EscrowConfig};
use soroban_sdk::{
    contract, contractevent, contractimpl, panic_with_error, symbol_short, token, Address, BytesN,
    Env, Symbol,
};

const KEY_TREASURY: Symbol = symbol_short!("TREASURY");
const KEY_PENDING_TREASURY: Symbol = symbol_short!("PEND_TRS");
const KEY_ARBITRATOR: Symbol = symbol_short!("ARBITR");
const KEY_VAULT_WASM: Symbol = symbol_short!("VWASM");
const KEY_DEFINDEX: Symbol = symbol_short!("DEFINDX");
const KEY_PAUSED: Symbol = symbol_short!("PAUSED");
const KEY_MIN_BASE_FEE: Symbol = symbol_short!("MIN_BFEE");
const KEY_MIN_CANCEL_FEE: Symbol = symbol_short!("MIN_CFEE");
const KEY_FEE_BPS: Symbol = symbol_short!("FEE_BPS");

const MAX_BPS: u32 = 10_000;
const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_LIFETIME_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const INSTANCE_BUMP_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;

#[contractevent]
pub struct FactoryInitialized {
    #[topic]
    pub treasury: Address,
    pub arbitrator: Address,
    pub vault_wasm_hash: BytesN<32>,
    pub defindex_address: Address,
    pub platform_fee_bps: u32,
}

#[contractevent]
pub struct FactoryPaused {
    #[topic]
    pub treasury: Address,
    pub paused: bool,
}

#[contractevent]
pub struct TreasuryProposed {
    #[topic]
    pub current_treasury: Address,
    pub pending_treasury: Address,
}

#[contractevent]
pub struct TreasuryAccepted {
    #[topic]
    pub new_treasury: Address,
}

#[contractevent]
pub struct FactoryConfigUpdated {
    #[topic]
    pub treasury: Address,
    pub arbitrator: Address,
    pub vault_wasm_hash: BytesN<32>,
    pub defindex_address: Address,
    pub min_base_fee: i128,
    pub min_cancellation_fee: i128,
    pub platform_fee_bps: u32,
}

#[contractevent]
pub struct EscrowDeployed {
    #[topic]
    pub sender: Address,
    pub vault: Address,
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
}

#[contract]
pub struct BlinkFactory;

#[contractimpl]
impl BlinkFactory {
    pub fn __constructor(
        env: Env,
        true_treasury: Address,
        arbitrator: Address,
        vault_wasm_hash: BytesN<32>,
        defindex_address: Address,
        min_base_fee: i128,
        min_cancellation_fee: i128,
        platform_fee_bps: u32,
    ) {
        if min_base_fee < 0 || min_cancellation_fee < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if platform_fee_bps > MAX_BPS {
            panic_with_error!(&env, Error::InvalidAgreementConfiguration);
        }

        let store = env.storage().instance();
        store.set(&KEY_TREASURY, &true_treasury);
        store.set(&KEY_ARBITRATOR, &arbitrator);
        store.set(&KEY_VAULT_WASM, &vault_wasm_hash);
        store.set(&KEY_DEFINDEX, &defindex_address);
        store.set(&KEY_MIN_BASE_FEE, &min_base_fee);
        store.set(&KEY_MIN_CANCEL_FEE, &min_cancellation_fee);
        store.set(&KEY_FEE_BPS, &platform_fee_bps);
        store.set(&KEY_PAUSED, &false);

        bump_instance(&env);

        FactoryInitialized {
            treasury: true_treasury,
            arbitrator,
            vault_wasm_hash,
            defindex_address,
            platform_fee_bps,
        }
        .publish(&env);
    }

    pub fn admin_pause_factory(env: Env, pause: bool) -> Result<(), Error> {
        let true_treasury: Address = env
            .storage()
            .instance()
            .get(&KEY_TREASURY)
            .ok_or(Error::NotInitialized)?;

        true_treasury.require_auth();

        env.storage().instance().set(&KEY_PAUSED, &pause);
        bump_instance(&env);

        FactoryPaused {
            treasury: true_treasury,
            paused: pause,
        }
        .publish(&env);
        Ok(())
    }

    pub fn admin_propose_treasury(env: Env, new_treasury: Address) -> Result<(), Error> {
        let current_treasury: Address = env
            .storage()
            .instance()
            .get(&KEY_TREASURY)
            .ok_or(Error::NotInitialized)?;

        current_treasury.require_auth();

        env.storage()
            .instance()
            .set(&KEY_PENDING_TREASURY, &new_treasury);
        bump_instance(&env);

        TreasuryProposed {
            current_treasury,
            pending_treasury: new_treasury,
        }
        .publish(&env);
        Ok(())
    }

    pub fn admin_accept_treasury(env: Env) -> Result<(), Error> {
        let pending: Address = env
            .storage()
            .instance()
            .get(&KEY_PENDING_TREASURY)
            .ok_or(Error::NoPendingHandover)?;

        pending.require_auth();

        env.storage().instance().set(&KEY_TREASURY, &pending);
        env.storage().instance().remove(&KEY_PENDING_TREASURY);
        bump_instance(&env);

        TreasuryAccepted {
            new_treasury: pending,
        }
        .publish(&env);
        Ok(())
    }

    pub fn admin_update_config(
        env: Env,
        arbitrator: Address,
        vault_wasm_hash: BytesN<32>,
        defindex_address: Address,
        min_base_fee: i128,
        min_cancellation_fee: i128,
        platform_fee_bps: u32,
    ) -> Result<(), Error> {
        let true_treasury: Address = env
            .storage()
            .instance()
            .get(&KEY_TREASURY)
            .ok_or(Error::NotInitialized)?;

        true_treasury.require_auth();

        if min_base_fee < 0 || min_cancellation_fee < 0 {
            return Err(Error::InvalidAmount);
        }
        if platform_fee_bps > MAX_BPS {
            return Err(Error::InvalidAgreementConfiguration);
        }

        let store = env.storage().instance();
        store.set(&KEY_ARBITRATOR, &arbitrator);
        store.set(&KEY_VAULT_WASM, &vault_wasm_hash);
        store.set(&KEY_DEFINDEX, &defindex_address);
        store.set(&KEY_MIN_BASE_FEE, &min_base_fee);
        store.set(&KEY_MIN_CANCEL_FEE, &min_cancellation_fee);
        store.set(&KEY_FEE_BPS, &platform_fee_bps);

        bump_instance(&env);

        FactoryConfigUpdated {
            treasury: true_treasury,
            arbitrator,
            vault_wasm_hash,
            defindex_address,
            min_base_fee,
            min_cancellation_fee,
            platform_fee_bps,
        }
        .publish(&env);
        Ok(())
    }

    pub fn deploy_escrow(
        env: Env,
        wasm_hash: BytesN<32>,
        salt: BytesN<32>,
        config: EscrowConfig,
    ) -> Result<Address, Error> {
        let store = env.storage().instance();

        let is_paused: bool = store.get(&KEY_PAUSED).unwrap_or(false);
        if is_paused {
            return Err(Error::ProtocolPaused);
        }

        let true_treasury: Address = store.get(&KEY_TREASURY).ok_or(Error::NotInitialized)?;
        let true_arbitrator: Address = store.get(&KEY_ARBITRATOR).ok_or(Error::NotInitialized)?;
        let approved_wasm: BytesN<32> = store.get(&KEY_VAULT_WASM).ok_or(Error::NotInitialized)?;
        let approved_defindex: Address = store.get(&KEY_DEFINDEX).ok_or(Error::NotInitialized)?;
        let min_base_fee: i128 = store.get(&KEY_MIN_BASE_FEE).unwrap_or(0);
        let min_cancel_fee: i128 = store.get(&KEY_MIN_CANCEL_FEE).unwrap_or(0);
        let locked_fee_bps: u32 = store.get(&KEY_FEE_BPS).unwrap_or(0);

        if wasm_hash != approved_wasm {
            return Err(Error::InvalidWasmHash);
        }
        if config.agreement_type == blink_types::AgreementType::Lock
            && config.defindex_address != approved_defindex
        {
            return Err(Error::InvalidStrategy);
        }

        config.sender.require_auth();

        if config.principal <= 0
            || config.base_fee < min_base_fee
            || config.cancellation_fee < min_cancel_fee
        {
            return Err(Error::InvalidAmount);
        }
        if config.reserve_ratio_bps > MAX_BPS {
            return Err(Error::InvalidAgreementConfiguration);
        }

        let mut secure_config = config.clone();
        secure_config.platform_address = true_treasury.clone();
        secure_config.arbitrator = true_arbitrator;
        secure_config.platform_fee_bps = locked_fee_bps;

        let token_client = token::Client::new(&env, &secure_config.asset);
        let factory_address = env.current_contract_address();

        if secure_config.base_fee > 0 {
            token_client.transfer(
                &secure_config.sender,
                &true_treasury,
                &secure_config.base_fee,
            );
        }

        token_client.transfer(
            &secure_config.sender,
            &factory_address,
            &secure_config.principal,
        );

        // Pre-compute deterministic vault address, fund it, then atomically deploy + run __constructor
        let deployer = env.deployer().with_current_contract(salt);
        let predicted_vault = deployer.deployed_address();

        token_client.transfer(&factory_address, &predicted_vault, &secure_config.principal);

        let vault_address = deployer.deploy_v2(approved_wasm, (secure_config.clone(),));
        bump_instance(&env);

        EscrowDeployed {
            sender: secure_config.sender,
            vault: vault_address.clone(),
        }
        .publish(&env);

        Ok(vault_address)
    }
}

#[cfg(test)]
mod test;
