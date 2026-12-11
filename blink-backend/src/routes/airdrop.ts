import { Router } from 'express';
import { Keypair, TransactionBuilder, Operation } from '@stellar/stellar-sdk';
import {
  IS_MAINNET,
  NETWORK_PASSPHRASE,
  createHorizonServer,
  getUsdcAsset,
} from '../config/stellar';

const router = Router();

// Hard block faucet/airdrop on Mainnet or production environments
router.use((_req, res, next) => {
  if (IS_MAINNET || process.env.NODE_ENV === 'production') {
    return res.status(403).json({ error: "Forbidden: Faucet/airdrop is disabled on Mainnet." });
  }
  return next();
});

router.get('/mint-usdc/:address', async (req, res) => {
  try {
    const targetAddress = req.params.address;
    const funderSecret = process.env.PLATFORM_FUNDING_SECRET;

    if (!funderSecret) throw new Error("Missing PLATFORM_FUNDING_SECRET");

    const horizonServer = createHorizonServer();
    const funderKeypair = Keypair.fromSecret(funderSecret);
    const funderAccount = await horizonServer.loadAccount(funderKeypair.publicKey());
    const usdcAsset = getUsdcAsset();

    const tx = new TransactionBuilder(funderAccount, {
      fee: "10000",
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(
        Operation.payment({
          destination: targetAddress,
          asset: usdcAsset,
          amount: "5000.00",
        })
      )
      .setTimeout(30)
      .build();

    tx.sign(funderKeypair);
    const response = await horizonServer.submitTransaction(tx);

    res.json({
      success: true,
      message: `Successfully sent 5,000 Testnet USDC to ${targetAddress}`,
      hash: response.hash,
    });
  } catch (error: any) {
    console.error("Airdrop failed:", error?.response?.data || error.message);
    res.status(500).json({ error: "Airdrop failed. Did the user establish a USDC trustline first?" });
  }
});

export default router;