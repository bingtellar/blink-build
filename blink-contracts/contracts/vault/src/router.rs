use blink_types::Error;
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contractclient, Address, Env, IntoVal, Symbol, Val,
};

const BPS_DENOMINATOR: i128 = 10_000;
const DEFAULT_MAX_SLIPPAGE_BPS: i128 = 50; // 0.50% max slippage

#[contractclient(name = "DeFindexClient")]
#[allow(dead_code)]
pub trait DeFindexTrait {
    fn deposit(
        amounts_desired: soroban_sdk::Vec<i128>,
        amounts_min: soroban_sdk::Vec<i128>,
        to: Address,
        invest: bool,
    ) -> (soroban_sdk::Vec<i128>, i128, Val);

    fn withdraw(
        withdraw_shares: i128,
        min_amounts_out: soroban_sdk::Vec<i128>,
        from: Address,
    ) -> soroban_sdk::Vec<i128>;
}

pub struct BlinkRouter;

impl BlinkRouter {
    pub fn deposit_to_pipe(
        env: &Env,
        defindex: &Address,
        asset: &Address,
        amount: i128,
    ) -> Result<i128, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let min_deposit = amount
            .checked_mul(BPS_DENOMINATOR - DEFAULT_MAX_SLIPPAGE_BPS)
            .ok_or(Error::ArithmeticOverflow)?
            / BPS_DENOMINATOR;

        env.authorize_as_current_contract(soroban_sdk::vec![
            env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: asset.clone(),
                    fn_name: Symbol::new(env, "transfer"),
                    args: soroban_sdk::vec![
                        env,
                        env.current_contract_address().into_val(env),
                        defindex.clone().into_val(env),
                        amount.into_val(env),
                    ],
                },
                sub_invocations: soroban_sdk::vec![env],
            }),
        ]);

        let df_client = DeFindexClient::new(env, defindex);

        let res = df_client.deposit(
            &soroban_sdk::vec![env, amount],
            &soroban_sdk::vec![env, min_deposit],
            &env.current_contract_address(),
            &true,
        );

        let shares = res.1;
        if shares <= 0 {
            return Err(Error::SlippageExceeded);
        }

        Ok(shares)
    }

    pub fn unwind_and_settle(
        env: &Env,
        defindex: &Address,
        _share_token: &Address,
        shares: i128,
        min_out: i128,
    ) {
        if shares <= 0 {
            return;
        }

        let safe_min_out = if min_out < 0 { 0 } else { min_out };
        let df_client = DeFindexClient::new(env, defindex);

        df_client.withdraw(
            &shares,
            &soroban_sdk::vec![env, safe_min_out],
            &env.current_contract_address(),
        );
    }
}
