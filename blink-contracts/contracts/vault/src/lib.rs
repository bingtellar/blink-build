#![no_std]
use blink_types::*;
use soroban_sdk::{
    contract, contractevent, contractimpl, panic_with_error, symbol_short, token, xdr::ToXdr,
    Address, Bytes, BytesN, Env, Symbol,
};

mod router;
use router::BlinkRouter;

const STATE: Symbol = symbol_short!("STATE");
const BPS_DENOMINATOR: i128 = 10_000;
const MAX_BPS: u32 = 10_000;

const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_LIFETIME_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const INSTANCE_BUMP_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;

const DISPUTE_CLAIM_WINDOW_SECS: u64 = 7 * 24 * 60 * 60;

#[contractevent]
pub struct VaultInitialized {
    #[topic]
    pub sender: Address,
    pub principal: i128,
    pub strategy_shares: i128,
}

#[contractevent]
pub struct MilestoneApproved {
    #[topic]
    pub sender: Address,
}

#[contractevent]
pub struct DisputeResolved {
    #[topic]
    pub arbitrator: Address,
    pub favor_recipient: bool,
}

#[contractevent]
pub struct AdminCancelled {
    #[topic]
    pub sender: Address,
    pub refunded: i128,
}

#[contractevent]
pub struct AdminClawback {
    #[topic]
    pub platform_address: Address,
    pub recovered: i128,
}

#[contractevent]
pub struct VaultPaused {
    #[topic]
    pub arbitrator: Address,
    pub paused: bool,
}

#[contractevent]
pub struct VaultUpgraded {
    #[topic]
    pub arbitrator: Address,
    pub new_wasm_hash: BytesN<32>,
}

#[contractevent]
pub struct EscrowClaimed {
    #[topic]
    pub recipient: Address,
    pub recipient_total: i128,
    pub platform_share: i128,
    pub sender_yield: i128,
}

#[contractevent]
pub struct EscrowCancelled {
    #[topic]
    pub sender: Address,
    pub user_refund: i128,
    pub platform_revenue: i128,
}

#[contractevent]
pub struct EscrowReclaimed {
    #[topic]
    pub sender: Address,
    pub sender_refund: i128,
    pub platform_share: i128,
}

#[contractevent]
pub struct VaultReady {
    #[topic]
    pub sender: Address,
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
}

fn is_terminal(status: &EscrowStatus) -> bool {
    matches!(
        status,
        EscrowStatus::Claimed | EscrowStatus::Refunded | EscrowStatus::Cancelled
    )
}

#[contract]
pub struct BlinkVault;

#[contractimpl]
impl BlinkVault {
    pub fn __constructor(env: Env, config: EscrowConfig) {
        if env.storage().instance().has(&STATE) {
            panic_with_error!(&env, Error::AlreadyInitialized);
        }

        if config.principal <= 0 || config.base_fee < 0 || config.cancellation_fee < 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        if config.platform_fee_bps > MAX_BPS || config.reserve_ratio_bps > MAX_BPS {
            panic_with_error!(&env, Error::InvalidAgreementConfiguration);
        }

        let now = env.ledger().timestamp();
        if let Some(expiry) = config.expiry_timestamp {
            if expiry <= now {
                panic_with_error!(&env, Error::InvalidAgreementConfiguration);
            }
            if let Some(claimable) = config.claimable_at {
                if claimable >= expiry {
                    panic_with_error!(&env, Error::InvalidAgreementConfiguration);
                }
            }
        }

        let token_client = token::Client::new(&env, &config.asset);
        let current_balance = token_client.balance(&env.current_contract_address());

        if current_balance < config.principal {
            panic_with_error!(&env, Error::InvalidAmount);
        }

        let buffer_amount = match config
            .principal
            .checked_mul(config.reserve_ratio_bps as i128)
        {
            Some(v) => v / BPS_DENOMINATOR,
            None => panic_with_error!(&env, Error::ArithmeticOverflow),
        };

        let mut strategy_shares = 0;

        match config.agreement_type {
            AgreementType::Instant => {
                if config.claimable_at.is_some() {
                    panic_with_error!(&env, Error::InvalidAgreementConfiguration);
                }
            }
            AgreementType::Lock => {
                if config.expiry_timestamp.is_none() {
                    panic_with_error!(&env, Error::InvalidAgreementConfiguration);
                }

                let deploy = match config.principal.checked_sub(buffer_amount) {
                    Some(v) => v,
                    None => panic_with_error!(&env, Error::ArithmeticOverflow),
                };

                if deploy > 0 {
                    strategy_shares = match BlinkRouter::deposit_to_pipe(
                        &env,
                        &config.defindex_address,
                        &config.asset,
                        deploy,
                    ) {
                        Ok(shares) => shares,
                        Err(e) => panic_with_error!(&env, e),
                    };
                }
            }
            _ => panic_with_error!(&env, Error::InvalidAgreementConfiguration),
        }

        let state = EscrowState {
            principal: config.principal,
            cancellation_fee: config.cancellation_fee,
            amount_claimed: 0,
            buffer_amount,
            strategy_shares,
            asset: config.asset,
            sender: config.sender.clone(),
            platform_address: config.platform_address,
            arbitrator: config.arbitrator,
            platform_fee_bps: config.platform_fee_bps,
            claim_hash: config.claim_hash,
            created_at: now,
            claimable_at: config.claimable_at,
            expiry_timestamp: config.expiry_timestamp,
            agreement_type: config.agreement_type,
            yield_policy: config.yield_policy,
            status: EscrowStatus::Active,
            defindex_address: config.defindex_address,
            share_token_address: config.share_token_address,
            is_paused: false,
            milestone_approved: false,
        };

        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        VaultInitialized {
            sender: config.sender,
            principal: config.principal,
            strategy_shares,
        }
        .publish(&env);
    }

    pub fn get_state(env: Env) -> Result<EscrowState, Error> {
        let state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;
        bump_instance(&env);
        Ok(state)
    }

    pub fn approve_milestone(env: Env) -> Result<(), Error> {
        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        if state.is_paused {
            return Err(Error::ProtocolPaused);
        }

        state.sender.require_auth();

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        state.milestone_approved = true;
        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        MilestoneApproved {
            sender: state.sender,
        }
        .publish(&env);

        Ok(())
    }

    pub fn resolve_dispute(env: Env, favor_recipient: bool) -> Result<(), Error> {
        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        if state.is_paused {
            return Err(Error::ProtocolPaused);
        }

        state.arbitrator.require_auth();

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        let now = env.ledger().timestamp();

        if favor_recipient {
            state.milestone_approved = true;
            if let Some(expiry) = state.expiry_timestamp {
                if now >= expiry {
                    state.expiry_timestamp = Some(now.saturating_add(DISPUTE_CLAIM_WINDOW_SECS));
                }
            }
        } else {
            state.expiry_timestamp = Some(now.saturating_sub(1));
        }

        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        DisputeResolved {
            arbitrator: state.arbitrator,
            favor_recipient,
        }
        .publish(&env);

        Ok(())
    }

    pub fn admin_cancel(env: Env) -> Result<(), Error> {
        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        if state.is_paused {
            return Err(Error::ProtocolPaused);
        }

        state.arbitrator.require_auth();

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        if state.strategy_shares > 0 {
            BlinkRouter::unwind_and_settle(
                &env,
                &state.defindex_address,
                &state.share_token_address,
                state.strategy_shares,
                0,
            );
            state.strategy_shares = 0;
        }

        let token_client = token::Client::new(&env, &state.asset);
        let total_balance = token_client.balance(&env.current_contract_address());

        state.status = EscrowStatus::Cancelled;
        state.amount_claimed = state.principal;
        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        if total_balance > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &state.sender,
                &total_balance,
            );
        }

        AdminCancelled {
            sender: state.sender,
            refunded: total_balance,
        }
        .publish(&env);

        Ok(())
    }

    pub fn admin_clawback(env: Env) -> Result<(), Error> {
        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        if state.is_paused {
            return Err(Error::ProtocolPaused);
        }

        state.arbitrator.require_auth();
        state.sender.require_auth();

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        if state.strategy_shares > 0 {
            BlinkRouter::unwind_and_settle(
                &env,
                &state.defindex_address,
                &state.share_token_address,
                state.strategy_shares,
                0,
            );
            state.strategy_shares = 0;
        }

        let token_client = token::Client::new(&env, &state.asset);
        let total_balance = token_client.balance(&env.current_contract_address());

        state.status = EscrowStatus::Cancelled;
        state.amount_claimed = state.principal;
        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        if total_balance > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &state.platform_address,
                &total_balance,
            );
        }

        AdminClawback {
            platform_address: state.platform_address,
            recovered: total_balance,
        }
        .publish(&env);

        Ok(())
    }

    pub fn admin_toggle_pause(env: Env, pause: bool) -> Result<(), Error> {
        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        state.arbitrator.require_auth();

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        state.is_paused = pause;
        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        VaultPaused {
            arbitrator: state.arbitrator,
            paused: pause,
        }
        .publish(&env);

        Ok(())
    }

    pub fn admin_upgrade_vault(env: Env, new_wasm_hash: BytesN<32>) -> Result<(), Error> {
        let state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        state.arbitrator.require_auth();

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        bump_instance(&env);
        env.deployer()
            .update_current_contract_wasm(new_wasm_hash.clone());

        VaultUpgraded {
            arbitrator: state.arbitrator,
            new_wasm_hash,
        }
        .publish(&env);

        Ok(())
    }

    pub fn claim(env: Env, secret: Bytes, recipient: Address, amount: i128) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        if state.is_paused {
            return Err(Error::ProtocolPaused);
        }

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        if let Some(expiry) = state.expiry_timestamp {
            if env.ledger().timestamp() > expiry {
                return Err(Error::EscrowExpired);
            }
        }

        if secret.len() != 64 {
            return Err(Error::InvalidSecret);
        }
        let mut sig_arr = [0u8; 64];
        secret.copy_into_slice(&mut sig_arr);
        let sig = BytesN::from_array(&env, &sig_arr);

        let mut claim_payload = Bytes::new(&env);
        claim_payload.append(&env.current_contract_address().to_xdr(&env));
        claim_payload.append(&recipient.clone().to_xdr(&env));
        claim_payload.append(&Bytes::from_slice(&env, &amount.to_be_bytes()));

        env.crypto()
            .ed25519_verify(&state.claim_hash, &claim_payload, &sig);

        if state.agreement_type == AgreementType::Lock && state.status == EscrowStatus::Active {
            let claimable = state.claimable_at.unwrap_or(0);
            if env.ledger().timestamp() < claimable && !state.milestone_approved {
                return Err(Error::VaultNotReady);
            }

            if state.strategy_shares > 0 {
                BlinkRouter::unwind_and_settle(
                    &env,
                    &state.defindex_address,
                    &state.share_token_address,
                    state.strategy_shares,
                    0,
                );
                state.strategy_shares = 0;
            }
            state.status = EscrowStatus::Ready;
        } else if state.status != EscrowStatus::Ready
            && state.agreement_type != AgreementType::Instant
        {
            return Err(Error::VaultNotReady);
        }

        let new_claimed = state
            .amount_claimed
            .checked_add(amount)
            .ok_or(Error::ArithmeticOverflow)?;

        if new_claimed > state.principal {
            return Err(Error::InvalidAmount);
        }

        let token_client = token::Client::new(&env, &state.asset);
        let remaining_principal = state
            .principal
            .checked_sub(state.amount_claimed)
            .ok_or(Error::ArithmeticOverflow)?;
        let total_balance = token_client.balance(&env.current_contract_address());

        let is_full_claim = amount == remaining_principal;

        let mut platform_share: i128 = 0;
        let mut sender_yield: i128 = 0;
        let mut recipient_yield: i128 = 0;
        let mut actual_payout: i128 = amount;

        if total_balance > remaining_principal {
            let total_yield = total_balance
                .checked_sub(remaining_principal)
                .ok_or(Error::ArithmeticOverflow)?;

            let (prop_yield, fee) = if is_full_claim {
                let fee = total_yield
                    .checked_mul(state.platform_fee_bps as i128)
                    .ok_or(Error::ArithmeticOverflow)?
                    / BPS_DENOMINATOR;
                (total_yield, fee)
            } else {
                let gross_num = amount
                    .checked_mul(total_yield)
                    .ok_or(Error::ArithmeticOverflow)?;
                let prop = gross_num
                    .checked_div(remaining_principal)
                    .ok_or(Error::ArithmeticOverflow)?;
                let fee_den = remaining_principal
                    .checked_mul(BPS_DENOMINATOR)
                    .ok_or(Error::ArithmeticOverflow)?;
                let fee = gross_num
                    .checked_mul(state.platform_fee_bps as i128)
                    .ok_or(Error::ArithmeticOverflow)?
                    .checked_div(fee_den)
                    .ok_or(Error::ArithmeticOverflow)?;
                (prop, fee)
            };

            platform_share = fee;
            let net_yield = prop_yield
                .checked_sub(platform_share)
                .ok_or(Error::ArithmeticOverflow)?;

            match state.yield_policy {
                YieldPolicy::Split => {
                    sender_yield = net_yield / 2;
                    recipient_yield = net_yield
                        .checked_sub(sender_yield)
                        .ok_or(Error::ArithmeticOverflow)?;
                }
                YieldPolicy::Recipient => {
                    recipient_yield = net_yield;
                }
                YieldPolicy::Sender => {
                    sender_yield = net_yield;
                }
            }
        } else if total_balance < remaining_principal {
            actual_payout = if is_full_claim {
                total_balance
            } else {
                amount
                    .checked_mul(total_balance)
                    .ok_or(Error::ArithmeticOverflow)?
                    .checked_div(remaining_principal)
                    .ok_or(Error::ArithmeticOverflow)?
            };
        }

        state.amount_claimed = new_claimed;
        if state.amount_claimed >= state.principal {
            state.status = EscrowStatus::Claimed;
        }
        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        let recipient_total = actual_payout
            .checked_add(recipient_yield)
            .ok_or(Error::ArithmeticOverflow)?;

        if platform_share > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &state.platform_address,
                &platform_share,
            );
        }

        if recipient_total > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &recipient,
                &recipient_total,
            );
        }

        if sender_yield > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &state.sender,
                &sender_yield,
            );
        }

        EscrowClaimed {
            recipient,
            recipient_total,
            platform_share,
            sender_yield,
        }
        .publish(&env);

        Ok(())
    }

    pub fn cancel(env: Env) -> Result<(), Error> {
        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        if state.is_paused {
            return Err(Error::ProtocolPaused);
        }

        state.sender.require_auth();

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        if state.strategy_shares > 0 {
            BlinkRouter::unwind_and_settle(
                &env,
                &state.defindex_address,
                &state.share_token_address,
                state.strategy_shares,
                0,
            );
            state.strategy_shares = 0;
        }

        let token_client = token::Client::new(&env, &state.asset);
        let total_balance = token_client.balance(&env.current_contract_address());

        let remaining_principal = state
            .principal
            .checked_sub(state.amount_claimed)
            .ok_or(Error::ArithmeticOverflow)?;

        let penalty_fee = if state.cancellation_fee > 0 {
            state.cancellation_fee
        } else {
            0
        };

        let (gross_yield, available_principal) = if total_balance > remaining_principal {
            (
                total_balance
                    .checked_sub(remaining_principal)
                    .ok_or(Error::ArithmeticOverflow)?,
                remaining_principal,
            )
        } else {
            (0, total_balance)
        };

        let platform_yield_fee = gross_yield
            .checked_mul(state.platform_fee_bps as i128)
            .ok_or(Error::ArithmeticOverflow)?
            / BPS_DENOMINATOR;
        let net_yield = gross_yield
            .checked_sub(platform_yield_fee)
            .ok_or(Error::ArithmeticOverflow)?;

        let actual_penalty = if available_principal >= penalty_fee {
            penalty_fee
        } else {
            available_principal
        };

        let net_principal_refund = available_principal
            .checked_sub(actual_penalty)
            .ok_or(Error::ArithmeticOverflow)?;
        let final_user_refund = net_principal_refund
            .checked_add(net_yield)
            .ok_or(Error::ArithmeticOverflow)?;
        let total_platform_revenue = platform_yield_fee
            .checked_add(actual_penalty)
            .ok_or(Error::ArithmeticOverflow)?;

        state.status = EscrowStatus::Cancelled;
        state.amount_claimed = state.principal;
        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        if total_platform_revenue > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &state.platform_address,
                &total_platform_revenue,
            );
        }

        if final_user_refund > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &state.sender,
                &final_user_refund,
            );
        }

        EscrowCancelled {
            sender: state.sender,
            user_refund: final_user_refund,
            platform_revenue: total_platform_revenue,
        }
        .publish(&env);

        Ok(())
    }

    pub fn reclaim(env: Env) -> Result<(), Error> {
        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        if state.is_paused {
            return Err(Error::ProtocolPaused);
        }

        if is_terminal(&state.status) {
            return Err(Error::VaultNotReady);
        }

        let expiry = state
            .expiry_timestamp
            .ok_or(Error::InvalidAgreementConfiguration)?;
        if env.ledger().timestamp() <= expiry {
            return Err(Error::EscrowNotExpired);
        }

        if state.strategy_shares > 0 {
            BlinkRouter::unwind_and_settle(
                &env,
                &state.defindex_address,
                &state.share_token_address,
                state.strategy_shares,
                0,
            );
            state.strategy_shares = 0;
        }

        let token_client = token::Client::new(&env, &state.asset);
        let remaining_principal = state
            .principal
            .checked_sub(state.amount_claimed)
            .ok_or(Error::ArithmeticOverflow)?;
        let total_balance = token_client.balance(&env.current_contract_address());

        let (platform_share, sender_refund) = if total_balance > remaining_principal {
            let total_yield = total_balance
                .checked_sub(remaining_principal)
                .ok_or(Error::ArithmeticOverflow)?;
            let fee = total_yield
                .checked_mul(state.platform_fee_bps as i128)
                .ok_or(Error::ArithmeticOverflow)?
                / BPS_DENOMINATOR;
            let refund = total_balance
                .checked_sub(fee)
                .ok_or(Error::ArithmeticOverflow)?;
            (fee, refund)
        } else {
            (0, total_balance)
        };

        state.status = EscrowStatus::Refunded;
        state.amount_claimed = state.principal;
        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        if platform_share > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &state.platform_address,
                &platform_share,
            );
        }

        if sender_refund > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &state.sender,
                &sender_refund,
            );
        }

        EscrowReclaimed {
            sender: state.sender,
            sender_refund,
            platform_share,
        }
        .publish(&env);

        Ok(())
    }

    pub fn prepare_for_settlement(env: Env) -> Result<(), Error> {
        let mut state: EscrowState = env
            .storage()
            .instance()
            .get(&STATE)
            .ok_or(Error::NotInitialized)?;

        if state.is_paused {
            return Err(Error::ProtocolPaused);
        }
        if state.status != EscrowStatus::Active || state.agreement_type != AgreementType::Lock {
            return Err(Error::VaultNotReady);
        }

        let claimable = state.claimable_at.ok_or(Error::TimeLockNotExpired)?;

        if env.ledger().timestamp() < claimable.saturating_sub(14_400) {
            return Err(Error::TimeLockNotExpired);
        }

        if state.strategy_shares > 0 {
            BlinkRouter::unwind_and_settle(
                &env,
                &state.defindex_address,
                &state.share_token_address,
                state.strategy_shares,
                0,
            );
            state.strategy_shares = 0;
        }

        state.status = EscrowStatus::Ready;
        env.storage().instance().set(&STATE, &state);
        bump_instance(&env);

        VaultReady {
            sender: state.sender,
        }
        .publish(&env);

        Ok(())
    }
}
