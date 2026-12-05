import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CALLER_CLASS,
  REDISTRIBUTABLE,
  SUPPORTED_CURRENCIES,
} from './adapters/mockAdapters.js';
import {
  MAX_BUYER_FLOAT_USDC_6,
  createAgentBuyerWallet,
  executeBuyerQuote,
} from './buyer/buyerLoop.js';
import {
  LIVE_QUOTE_PRICE_USDC_6,
  TIER_10M_USDC_6,
  TIER_50M_USDC_6,
  resolveSpineFeeBps,
} from './pricing.js';
import { createOracleServer } from './server.js';
import {
  ARC_TESTNET_NETWORK,
  ARC_USDC_ADDRESS,
  DEFAULT_PAY_TO,
  EIP3009_SETTLEMENT_METHOD,
  encodeXPaymentHeader,
} from './x402.js';

const BUYER_SCA = '0xed8c59c10f11c5ed69abcd14765fc8e53846cc41';
const INTERNAL_KEY = 'internal-weself-test-key';
const END_USER_KEY = 'end-user-weself-test-key';

async function startTestServer(opts = {}) {
  const server = createOracleServer({
    internalApiKey: INTERNAL_KEY,
    endUserApiKey: END_USER_KEY,
    ...opts,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// --- 1. Pricing tier math (30/25/20 external; 0 internal; ZERO 15 bps) -------

test('resolveSpineFeeBps enforces 0 bps internal and 30/25/20 bps external tiers', () => {
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.INTERNAL, 0n), 0);
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.INTERNAL, TIER_50M_USDC_6 + 1n), 0);

  // External: up to $10M -> 30 bps (including exact $10M boundary and below $1M)
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.THIRD_PARTY_AGENT, 0n), 30);
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.THIRD_PARTY_AGENT, 500_000_000_000n), 30);
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.THIRD_PARTY_AGENT, TIER_10M_USDC_6), 30);

  // Above $10M up to $50M -> 25 bps
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.THIRD_PARTY_AGENT, TIER_10M_USDC_6 + 1n), 25);
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.THIRD_PARTY_AGENT, TIER_50M_USDC_6), 25);

  // Above $50M -> 20 bps (never lower)
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.THIRD_PARTY_AGENT, TIER_50M_USDC_6 + 1n), 20);
  assert.equal(resolveSpineFeeBps(CALLER_CLASS.THIRD_PARTY_AGENT, 500_000_000_000_000n), 20);
});

// --- 2. HTTP: /v1/health, /v1/mcp/tools, /v1/corridors -----------------------

test('GET /v1/health and GET /v1/mcp/tools expose Arc Testnet x402 metadata and MCP schemas', async () => {
  const srv = await startTestServer();
  try {
    const hRes = await fetch(`${srv.baseUrl}/v1/health`);
    assert.equal(hRes.status, 200);
    const health = await hRes.json();
    assert.equal(health.chainId, 5042002);
    assert.equal(health.asset, ARC_USDC_ADDRESS);
    assert.equal(health.x402.liveQuotePriceUsdcMinor, '10000');
    assert.equal(health.x402.settlementMethod, EIP3009_SETTLEMENT_METHOD);
    assert.equal(health.isSimulated, true);
    assert.deepEqual(health.settlementTiersBps, {
      internal: 0,
      externalBase: 30,
      externalAbove10M: 25,
      externalAbove50M: 20,
    });

    const mRes = await fetch(`${srv.baseUrl}/v1/mcp/tools`);
    assert.equal(mRes.status, 200);
    const mcp = await mRes.json();
    assert.equal(mcp.protocol, 'mcp');
    const names = mcp.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'weself_oracle_health',
      'weself_list_corridors',
      'weself_get_corridor_quote',
    ]);
  } finally {
    await srv.close();
  }
});

test('GET /v1/corridors is free, cached <= 60s, and filters redistributable=none by caller class', async () => {
  const srv = await startTestServer();
  try {
    // Third-party agent view: excludes mock_conduit (redistributable="none")
    const agentRes = await fetch(`${srv.baseUrl}/v1/corridors`);
    assert.equal(agentRes.status, 200);
    assert.equal(agentRes.headers.get('cache-control'), 'public, max-age=60');
    const agentBody = await agentRes.json();
    assert.equal(agentBody.indicative, true);
    assert.equal(agentBody.cacheTtlSeconds, 60);
    assert.equal(agentBody.isSimulated, true);
    assert.equal(agentBody.corridors.length, SUPPORTED_CURRENCIES.length);
    assert.equal(agentBody.excluded_provider_count, 5); // 1 restrictive adapter across 5 corridors
    assert.equal(agentBody.partial_coverage, true);
    assert.ok(agentBody.corridors.every((c) => c.bestIndicativeProvider !== 'mock_conduit'));

    // Second hit returns cached copy
    const cachedRes = await fetch(`${srv.baseUrl}/v1/corridors`);
    const cachedBody = await cachedRes.json();
    assert.equal(cachedBody.cacheHit, true);

    // Internal Weself caller sees full comparison + 0 bps
    const intRes = await fetch(`${srv.baseUrl}/v1/corridors`, {
      headers: { Authorization: `Bearer ${INTERNAL_KEY}` },
    });
    const intBody = await intRes.json();
    assert.equal(intBody.callerClass, CALLER_CLASS.INTERNAL);
    assert.equal(intBody.spineFeeBps, 0);
    assert.equal(intBody.excluded_provider_count, 0);
    assert.equal(intBody.partial_coverage, false);
  } finally {
    await srv.close();
  }
});

// --- 3. x402 Paywall: 402 challenge -> 200 unlock -> 409 replay --------------

test('GET /v1/quote returns 402 EIP-3009 challenge, unlocks 200 on valid X-PAYMENT, and blocks replay with 409', async () => {
  const srv = await startTestServer();
  try {
    const quoteUrl = `${srv.baseUrl}/v1/quote?to=NGN&amount=500.00&rail=bank`;

    // 1. Unauthenticated call -> 402 Payment Required
    const res402 = await fetch(quoteUrl);
    assert.equal(res402.status, 402);
    const challenge = await res402.json();
    assert.equal(challenge.x402Version, 1);
    assert.equal(challenge.accepts.length, 1);
    const accept = challenge.accepts[0];
    assert.equal(accept.scheme, 'exact');
    assert.equal(accept.network, ARC_TESTNET_NETWORK);
    assert.equal(accept.asset, ARC_USDC_ADDRESS);
    assert.equal(accept.maxAmountRequired, LIVE_QUOTE_PRICE_USDC_6.toString());
    assert.equal(accept.payTo, DEFAULT_PAY_TO);
    assert.equal(accept.settlementMethod, EIP3009_SETTLEMENT_METHOD);

    // 2. Paid unlock via Buyer Loop harness -> 200 OK
    const buyer = createAgentBuyerWallet({
      walletAddress: BUYER_SCA,
      allowedSellers: [DEFAULT_PAY_TO],
    });
    const unlocked = await executeBuyerQuote({ url: quoteUrl, buyerWallet: buyer });
    assert.equal(unlocked.status, 200);
    assert.equal(unlocked.paid, true);

    const body = unlocked.body;
    assert.equal(body.corridor, 'USDC->NGN:bank');
    assert.equal(body.spineFeeBps, 30);
    assert.equal(body.isSimulated, true);
    assert.equal(body.excluded_provider_count, 1); // mock_conduit excluded for third-party agent
    assert.equal(body.partial_coverage, true);
    assert.equal(body.quotes.length, 2); // mock_yellow_card + mock_bridge
    assert.ok(body.quotes.every((q) => q.redistributable !== REDISTRIBUTABLE.NONE));

    // Itemised separation check: spineFeeBps, partnerFeeUsd, partnerSpreadBps separate
    const top = body.quotes[0];
    assert.equal(top.provider, 'mock_yellow_card');
    assert.equal(top.spineFeeBps, 30);
    assert.equal(top.spineFeeUsd, '1.50'); // 30 bps of $500 = $1.50
    assert.equal(top.partnerFeeUsd, '1.00');
    assert.equal(top.partnerSpreadBps, 52);
    assert.equal(top.isSimulated, true);

    // Confirm $0.00 headline-fee provider (mock_bridge) ranks WORSE because of wider FX spread
    const second = body.quotes[1];
    assert.equal(second.provider, 'mock_bridge');
    assert.equal(second.partnerFeeUsd, '0.00');
    assert.equal(second.partnerSpreadBps, 98);
    assert.ok(BigInt(top.allInCostUsdcMinor) < BigInt(second.allInCostUsdcMinor));

    // 3. Replaying the exact same X-PAYMENT header -> 409 Conflict (PAYMENT_REPLAY)
    const replayRes = await fetch(quoteUrl, {
      headers: { 'X-PAYMENT': unlocked.paymentHeader },
    });
    assert.equal(replayRes.status, 409);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.code, 'PAYMENT_REPLAY');
    assert.ok(replayBody.idemKey);
  } finally {
    await srv.close();
  }
});

test('GET /v1/quote gives internal WeSelf callers 0 bps + full provider visibility across all 5 corridors', async () => {
  const srv = await startTestServer();
  try {
    for (const currency of SUPPORTED_CURRENCIES) {
      const res = await fetch(`${srv.baseUrl}/v1/quote?to=${currency}&amount=500.00`, {
        headers: { Authorization: `Bearer ${INTERNAL_KEY}` },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.callerClass, CALLER_CLASS.INTERNAL);
      assert.equal(body.spineFeeBps, 0);
      assert.equal(body.excluded_provider_count, 0);
      assert.equal(body.partial_coverage, false);
      assert.ok(body.quotes.some((q) => q.provider === 'mock_conduit'));
      assert.ok(body.quotes.every((q) => q.spineFeeBps === 0 && q.spineFeeUsdcMinor === '0'));
    }

    // External > $50M volume tier -> 20 bps
    const bigUrl = `${srv.baseUrl}/v1/quote?to=PHP&amount=1000.00&monthlyVolumeUsdc=60000000000000`;
    const buyer = createAgentBuyerWallet({
      walletAddress: BUYER_SCA,
      allowedSellers: [DEFAULT_PAY_TO],
    });
    const bigRes = await executeBuyerQuote({ url: bigUrl, buyerWallet: buyer });
    assert.equal(bigRes.status, 200);
    assert.equal(bigRes.body.spineFeeBps, 20);
    assert.equal(bigRes.body.quotes[0].spineFeeUsd, '2.00'); // 20 bps of $1,000
  } finally {
    await srv.close();
  }
});

test('x402 rejects wrong recipient, insufficient payment, and invalid signatures', async () => {
  const srv = await startTestServer({
    verifyPayment: async ({ signature }) => ({
      valid: signature.endsWith('1b'),
      reason: 'mock signature mismatch',
    }),
  });
  try {
    const url = `${srv.baseUrl}/v1/quote?to=KES&amount=100.00`;
    const nowSec = Math.floor(Date.now() / 1000);
    const makeHeader = (overrides = {}) =>
      encodeXPaymentHeader({
        x402Version: 1,
        scheme: 'exact',
        network: ARC_TESTNET_NETWORK,
        asset: ARC_USDC_ADDRESS,
        settlementMethod: EIP3009_SETTLEMENT_METHOD,
        payload: {
          authorization: {
            from: BUYER_SCA,
            to: DEFAULT_PAY_TO,
            value: '10000',
            validAfter: nowSec - 10,
            validBefore: nowSec + 60,
            nonce: '0x' + '11'.repeat(32),
            ...overrides.authorization,
          },
          signature: overrides.signature || '0x' + 'ab'.repeat(64) + '1b',
        },
      });

    // Wrong recipient
    const r1 = await fetch(url, {
      headers: {
        'X-PAYMENT': makeHeader({
          authorization: { to: '0x000000000000000000000000000000000000dEaD' },
        }),
      },
    });
    assert.equal(r1.status, 402);
    assert.equal((await r1.json()).code, 'WRONG_RECIPIENT');

    // Insufficient payment ($0.005 < $0.01)
    const r2 = await fetch(url, {
      headers: { 'X-PAYMENT': makeHeader({ authorization: { value: '5000' } }) },
    });
    assert.equal(r2.status, 402);
    assert.equal((await r2.json()).code, 'INSUFFICIENT_PAYMENT');

    // Bad signature
    const r3 = await fetch(url, {
      headers: { 'X-PAYMENT': makeHeader({ signature: '0x' + 'cd'.repeat(64) + '00' }) },
    });
    assert.equal(r3.status, 402);
    assert.equal((await r3.json()).code, 'INVALID_SIGNATURE');
  } finally {
    await srv.close();
  }
});

// --- 4. Buyer Loop Harness: $5 cap, zero auto-refill, seller allowlist, 3x sanity

test('Buyer wallet enforces strict $5.00 cap, zero auto-refill, seller allowlist, and 3x price sanity', async () => {
  // Rejects float/cap above $5.00 at construction
  assert.throws(() =>
    createAgentBuyerWallet({
      walletAddress: BUYER_SCA,
      spendCeilingUsdc6: MAX_BUYER_FLOAT_USDC_6 + 1n,
    }),
  );

  const buyer = createAgentBuyerWallet({
    walletAddress: BUYER_SCA,
    initialBalanceUsdc6: 25_000n, // $0.025 remaining float
    spendCeilingUsdc6: MAX_BUYER_FLOAT_USDC_6,
    allowedSellers: [DEFAULT_PAY_TO],
  });

  // Zero auto-refill invariant
  assert.equal(buyer.autoRefillEnabled, false);
  assert.throws(() => buyer.requestAutoRefill(), /AUTO_REFILL_FORBIDDEN/);

  const mkChallenge = (amount, payTo = DEFAULT_PAY_TO) => ({
    x402Version: 1,
    accepts: [
      {
        scheme: 'exact',
        network: ARC_TESTNET_NETWORK,
        asset: ARC_USDC_ADDRESS,
        maxAmountRequired: String(amount),
        payTo,
        maxTimeoutSeconds: 60,
        settlementMethod: EIP3009_SETTLEMENT_METHOD,
      },
    ],
  });

  // Unknown seller rejected BEFORE signing
  await assert.rejects(
    () =>
      buyer.authorizeX402Challenge({
        challenge: mkChallenge(10_000, '0x000000000000000000000000000000000000dead'),
      }),
    /SELLER_NOT_ALLOWLISTED|not on the buyer allowlist/,
  );

  // Valid $0.01 payment #1 succeeds -> remaining $0.015
  await buyer.authorizeX402Challenge({ challenge: mkChallenge(10_000) });
  assert.equal(buyer.getState().balanceUsdc6, 15_000n);

  // Price sanity check: 4x median ($0.04 > 3 * $0.01) rejected BEFORE signing
  await assert.rejects(
    () => buyer.authorizeX402Challenge({ challenge: mkChallenge(40_000) }),
    /3x rolling median/,
  );

  // Valid $0.01 payment #2 succeeds -> remaining $0.005
  await buyer.authorizeX402Challenge({ challenge: mkChallenge(10_000) });
  assert.equal(buyer.getState().balanceUsdc6, 5_000n);

  // Payment #3 ($0.01 > remaining $0.005) fails with NO auto-refill
  await assert.rejects(
    () => buyer.authorizeX402Challenge({ challenge: mkChallenge(10_000) }),
    /auto-refill is permanently disabled/,
  );

  // Hard $5.00 ceiling enforcement even with high single spend ceiling check
  const capBuyer = createAgentBuyerWallet({
    walletAddress: BUYER_SCA,
    initialBalanceUsdc6: MAX_BUYER_FLOAT_USDC_6,
    spendCeilingUsdc6: MAX_BUYER_FLOAT_USDC_6,
    allowedSellers: [DEFAULT_PAY_TO],
  });
  await capBuyer.authorizeX402Challenge({ challenge: mkChallenge(5_000_000) });
  await assert.rejects(
    () => capBuyer.authorizeX402Challenge({ challenge: mkChallenge(10_000) }),
    /Spend ceiling exceeded/,
  );
});

// --- 5. Zero "15 bps" invariant across spine-oracle source -------------------

test('spine-oracle source contains zero references to the phantom 15 bps tier', () => {
  const srcDir = path.dirname(fileURLToPath(import.meta.url));
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) {
        files.push(full);
      }
    }
  }
  walk(srcDir);
  assert.ok(files.length >= 6);
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      /\b15\s*bps\b/i.test(content),
      false,
      `Found prohibited phantom tier reference in ${file}`,
    );
  }
});
