import crypto from 'node:crypto';
import {
  ARC_TESTNET_NETWORK,
  ARC_USDC_ADDRESS,
  EIP3009_SETTLEMENT_METHOD,
  encodeXPaymentHeader,
} from '../x402.js';

/**
 * Locked Spine Agent Buyer SCA Wallet ceilings (6-dp USDC):
 *  - Strict $5.00 per-wallet operating float ceiling (no auto-refill, EVER)
 *  - <= 20 purchases/hour and <= $50/hour spend velocity -> halt on trip
 *  - Reject any quote > 3x rolling median for that service
 */
export const MAX_BUYER_FLOAT_USDC_6 = 5_000_000n; // $5.00
export const MAX_HOURLY_PURCHASES = 20;
export const MAX_HOURLY_SPEND_USDC_6 = 50_000_000n; // $50.00
export const PRICE_SANITY_MULTIPLIER = 3n;

/**
 * Compute integer median of a non-empty bigint array.
 * @param {bigint[]} values
 * @returns {bigint}
 */
export function bigintMedian(values) {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2n;
}

/**
 * Non-custodial Circle Agent Buyer SCA wallet policy harness.
 * Enforces the $5.00 cap, zero auto-refill invariant, seller allowlist,
 * 3x rolling-median price sanity check, and hourly velocity halt BEFORE any
 * EIP-3009 authorization is signed.
 */
export function createAgentBuyerWallet({
  walletAddress,
  initialBalanceUsdc6 = MAX_BUYER_FLOAT_USDC_6,
  spendCeilingUsdc6 = MAX_BUYER_FLOAT_USDC_6,
  allowedSellers = [],
  signAuthorization,
  nowMsFn = () => Date.now(),
} = {}) {
  if (typeof walletAddress !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    throw new Error('walletAddress must be a valid 20-byte hex address');
  }
  if (typeof spendCeilingUsdc6 !== 'bigint' || spendCeilingUsdc6 <= 0n || spendCeilingUsdc6 > MAX_BUYER_FLOAT_USDC_6) {
    throw new Error(
      `spendCeilingUsdc6 must be a positive bigint <= ${MAX_BUYER_FLOAT_USDC_6} ($5.00 hard ceiling)`,
    );
  }
  if (typeof initialBalanceUsdc6 !== 'bigint' || initialBalanceUsdc6 < 0n || initialBalanceUsdc6 > MAX_BUYER_FLOAT_USDC_6) {
    throw new Error(
      `initialBalanceUsdc6 must be a bigint in [0, ${MAX_BUYER_FLOAT_USDC_6}] ($5.00 hard ceiling)`,
    );
  }

  const sellerSet = new Set(allowedSellers.map((s) => String(s).toLowerCase()));
  const priceHistory = new Map(); // serviceKey -> bigint[]
  const hourlyLog = []; // { atMs, amount6 }
  let balanceUsdc6 = initialBalanceUsdc6;
  let totalSpentUsdc6 = 0n;
  let halted = false;
  let haltReason = null;

  function pruneHourly(nowMs) {
    const cutoff = nowMs - 3_600_000;
    while (hourlyLog.length > 0 && hourlyLog[0].atMs < cutoff) {
      hourlyLog.shift();
    }
  }

  function assertNotHalted() {
    if (halted) {
      const err = new Error(`Buyer wallet halted (no auto-resume): ${haltReason}`);
      err.code = 'BUYER_WALLET_HALTED';
      throw err;
    }
  }

  /**
   * HARD INVARIANT: Automatic treasury refills are permanently forbidden.
   * Converting a $5 float into an auto-refilling wallet turns a bounded $5 loss
   * into an unbounded treasury drain.
   */
  function requestAutoRefill() {
    const err = new Error(
      'AUTO_REFILL_FORBIDDEN: Buyer float refills are strictly manual on testnet and timelocked on mainnet.',
    );
    err.code = 'AUTO_REFILL_FORBIDDEN';
    throw err;
  }

  /**
   * Verify an x402 challenge BEFORE signing an EIP-3009 authorization.
   */
  async function authorizeX402Challenge({ challenge, serviceKey = 'corridor_quote' }) {
    assertNotHalted();

    const req = challenge?.accepts?.[0];
    if (!req) {
      const err = new Error('Missing x402 accepts requirement');
      err.code = 'INVALID_CHALLENGE';
      throw err;
    }
    if (req.network !== ARC_TESTNET_NETWORK) {
      const err = new Error(`Unsupported x402 network: ${req.network}`);
      err.code = 'WRONG_NETWORK';
      throw err;
    }
    if (String(req.asset || '').toLowerCase() !== ARC_USDC_ADDRESS.toLowerCase()) {
      const err = new Error(`Unsupported x402 asset: ${req.asset}`);
      err.code = 'WRONG_ASSET';
      throw err;
    }
    if (req.settlementMethod && req.settlementMethod !== EIP3009_SETTLEMENT_METHOD) {
      const err = new Error(`Expected ${EIP3009_SETTLEMENT_METHOD}`);
      err.code = 'WRONG_SETTLEMENT_METHOD';
      throw err;
    }

    // 1. Seller allowlist check (unknown seller -> human approval required)
    if (!sellerSet.has(String(req.payTo || '').toLowerCase())) {
      const err = new Error(`Seller ${req.payTo} is not on the buyer allowlist`);
      err.code = 'SELLER_NOT_ALLOWLISTED';
      throw err;
    }

    // 2. Parse exact quote price BEFORE signing
    if (!/^\d+$/.test(String(req.maxAmountRequired))) {
      const err = new Error('Challenge maxAmountRequired must be 6-dp integer string');
      err.code = 'INVALID_AMOUNT';
      throw err;
    }
    const amount6 = BigInt(req.maxAmountRequired);
    if (amount6 <= 0n) {
      const err = new Error('Challenge amount must be positive');
      err.code = 'INVALID_AMOUNT';
      throw err;
    }

    // 3. Price sanity check: reject > 3x rolling median for this service
    const history = priceHistory.get(serviceKey) || [];
    if (history.length > 0) {
      const median = bigintMedian(history);
      if (amount6 > median * PRICE_SANITY_MULTIPLIER) {
        const err = new Error(
          `Quote ${amount6} exceeds 3x rolling median (${median}) for ${serviceKey}`,
        );
        err.code = 'PRICE_SANITY_EXCEEDED';
        throw err;
      }
    }

    // 4. Strict $5.00 per-wallet spend ceiling & zero-auto-refill balance check
    if (totalSpentUsdc6 + amount6 > spendCeilingUsdc6) {
      const err = new Error(
        `Spend ceiling exceeded: spent=${totalSpentUsdc6} + amount=${amount6} > cap=${spendCeilingUsdc6}`,
      );
      err.code = 'SPEND_CEILING_EXCEEDED';
      throw err;
    }
    if (amount6 > balanceUsdc6) {
      const err = new Error(
        `Insufficient buyer float (${balanceUsdc6} < ${amount6}); auto-refill is permanently disabled`,
      );
      err.code = 'INSUFFICIENT_FLOAT_NO_AUTOREFILL';
      throw err;
    }

    // 5. Hourly velocity check (<= 20/hr, <= $50/hr) -> halt, no auto-resume
    const nowMs = nowMsFn();
    pruneHourly(nowMs);
    let hourlySpent = 0n;
    for (const item of hourlyLog) hourlySpent += item.amount6;
    if (hourlyLog.length + 1 > MAX_HOURLY_PURCHASES || hourlySpent + amount6 > MAX_HOURLY_SPEND_USDC_6) {
      halted = true;
      haltReason = 'HOURLY_VELOCITY_EXCEEDED';
      const err = new Error('Hourly spend velocity tripped; wallet halted with no auto-resume');
      err.code = 'HOURLY_VELOCITY_EXCEEDED';
      throw err;
    }

    // 6. Construct EIP-3009 receiveWithAuthorization payload and sign
    const nowSec = Math.floor(nowMs / 1000);
    const nonce = '0x' + crypto.randomBytes(32).toString('hex');
    const authorization = {
      from: walletAddress,
      to: req.payTo,
      value: amount6.toString(),
      validAfter: nowSec - 5,
      validBefore: nowSec + Number(req.maxTimeoutSeconds || 60),
      nonce,
    };

    const signer =
      signAuthorization ||
      (async (auth) => {
        // Deterministic mock 65-byte EIP-3009 signature for local testnet harness
        const digest = crypto.createHash('sha256').update(JSON.stringify(auth)).digest('hex');
        return '0x' + digest + digest + '1b';
      });

    const signature = await signer(authorization, req);

    // Record spend & price history after authorization succeeds
    balanceUsdc6 -= amount6;
    totalSpentUsdc6 += amount6;
    hourlyLog.push({ atMs: nowMs, amount6 });
    const nextHist = [...history, amount6].slice(-25);
    priceHistory.set(serviceKey, nextHist);

    const paymentPayload = {
      x402Version: 1,
      scheme: 'exact',
      network: req.network,
      asset: req.asset,
      settlementMethod: EIP3009_SETTLEMENT_METHOD,
      payload: {
        authorization,
        signature,
      },
    };

    return {
      headerValue: encodeXPaymentHeader(paymentPayload),
      paymentPayload,
      amountUsdc6: amount6,
    };
  }

  return {
    walletAddress,
    autoRefillEnabled: false,
    spendCeilingUsdc6,
    requestAutoRefill,
    authorizeX402Challenge,
    getState() {
      return {
        walletAddress,
        autoRefillEnabled: false,
        balanceUsdc6,
        totalSpentUsdc6,
        spendCeilingUsdc6,
        halted,
        haltReason,
      };
    },
  };
}

/**
 * Full x402 Buyer Loop:
 *  1. Call GET <url>
 *  2. If 402 Payment Required, verify challenge under Buyer Wallet policy guards
 *     BEFORE signing EIP-3009 receiveWithAuthorization
 *  3. Retry GET <url> with X-PAYMENT header and return unlocked response
 */
export async function executeBuyerQuote({
  url,
  buyerWallet,
  serviceKey = 'corridor_quote',
  fetchImpl = fetch,
}) {
  const firstRes = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (firstRes.status !== 402) {
    return {
      status: firstRes.status,
      paid: false,
      body: await firstRes.json(),
    };
  }

  const challenge = await firstRes.json();
  const authResult = await buyerWallet.authorizeX402Challenge({ challenge, serviceKey });

  const paidRes = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'X-PAYMENT': authResult.headerValue,
    },
  });

  return {
    status: paidRes.status,
    paid: true,
    paymentHeader: authResult.headerValue,
    paymentPayload: authResult.paymentPayload,
    body: await paidRes.json(),
  };
}
