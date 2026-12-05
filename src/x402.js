import crypto from 'node:crypto';
import { LIVE_QUOTE_PRICE_USDC_6 } from './pricing.js';

export const ARC_TESTNET_CHAIN_ID = 5042002;
export const ARC_TESTNET_NETWORK = 'eip155:5042002';
export const ARC_USDC_ADDRESS = '0x3600000000000000000000000000000000000000';
export const DEFAULT_PAY_TO = '0x40C7329C3B39EBece3e0883DaF0dd1Eab6F504b7';
export const EIP3009_SETTLEMENT_METHOD = 'receiveWithAuthorization';

const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_SIG_RE = /^0x[0-9a-fA-F]{130,}$/;

/**
 * Build a protocol-native x402 payment challenge for Arc Testnet USDC using
 * EIP-3009 `receiveWithAuthorization` (un-front-runnable: requires msg.sender == to).
 */
export function buildX402Challenge({
  resource,
  payTo = DEFAULT_PAY_TO,
  amountUsdc6 = LIVE_QUOTE_PRICE_USDC_6,
  description = 'Live ranked corridor quote (Arc Testnet simulated adapters)',
  maxTimeoutSeconds = 60,
} = {}) {
  return {
    x402Version: 1,
    error: 'Payment Required',
    accepts: [
      {
        scheme: 'exact',
        network: ARC_TESTNET_NETWORK,
        asset: ARC_USDC_ADDRESS,
        maxAmountRequired: amountUsdc6.toString(),
        payTo,
        resource,
        description,
        mimeType: 'application/json',
        maxTimeoutSeconds,
        settlementMethod: EIP3009_SETTLEMENT_METHOD,
        extra: {
          name: 'USDC',
          version: '2',
          chainId: ARC_TESTNET_CHAIN_ID,
          settlementMethod: EIP3009_SETTLEMENT_METHOD,
          isSimulated: true,
        },
      },
    ],
  };
}

/**
 * Decode an X-PAYMENT HTTP header (base64-encoded JSON or raw JSON).
 * @param {string} headerValue
 */
export function decodeXPaymentHeader(headerValue) {
  if (typeof headerValue !== 'string' || headerValue.trim() === '') {
    throw new Error('Missing X-PAYMENT header');
  }
  const trimmed = headerValue.trim();
  let jsonStr = trimmed;
  if (!trimmed.startsWith('{')) {
    jsonStr = Buffer.from(trimmed, 'base64').toString('utf8');
  }
  try {
    return JSON.parse(jsonStr);
  } catch {
    throw new Error('Malformed X-PAYMENT payload');
  }
}

/**
 * Encode an x402 payment payload into a base64 X-PAYMENT header value.
 * @param {object} payload
 * @returns {string}
 */
export function encodeXPaymentHeader(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

/**
 * Derive a deterministic replay-protection idempotency key from an EIP-3009
 * authorization tuple (chainId, asset, from, to, nonce).
 */
export function derivePaymentIdemKey({
  network = ARC_TESTNET_NETWORK,
  asset = ARC_USDC_ADDRESS,
  from,
  to,
  nonce,
}) {
  const preimage = [
    String(network).toLowerCase(),
    String(asset).toLowerCase(),
    String(from).toLowerCase(),
    String(to).toLowerCase(),
    String(nonce).toLowerCase(),
  ].join(':');
  return '0x' + crypto.createHash('sha256').update(preimage).digest('hex');
}

/**
 * Create an in-memory replay-protection store for consumed x402 idemKeys.
 */
export function createReplayStore() {
  const consumed = new Map();
  return {
    has(idemKey) {
      return consumed.has(idemKey);
    },
    mark(idemKey, meta) {
      consumed.set(idemKey, meta);
    },
    size() {
      return consumed.size;
    },
  };
}

/**
 * Verify an X-PAYMENT header against the active x402 challenge, enforcing:
 *  - exact scheme, Arc Testnet network, Arc USDC asset, receiveWithAuthorization
 *  - exact payTo recipient, value >= required amount (6-dp bigint)
 *  - validAfter <= nowSec < validBefore window
 *  - deterministic replay protection via idemKey (returns 409 on replay)
 *  - injectable cryptographic verifier (`verifySignature`) for test & live facilitator wiring
 */
export async function verifyX402Payment({
  headerValue,
  challenge,
  replayStore,
  verifySignature,
  nowSecFn = () => Math.floor(Date.now() / 1000),
}) {
  let payload;
  try {
    payload = decodeXPaymentHeader(headerValue);
  } catch (err) {
    return { ok: false, statusCode: 402, code: 'MALFORMED_PAYMENT', error: err.message };
  }

  const requirement = challenge.accepts[0];
  if (payload.x402Version !== 1 || payload.scheme !== 'exact') {
    return {
      ok: false,
      statusCode: 402,
      code: 'UNSUPPORTED_SCHEME',
      error: 'Expected x402Version=1 and scheme="exact"',
    };
  }
  if (payload.network !== requirement.network) {
    return {
      ok: false,
      statusCode: 402,
      code: 'WRONG_NETWORK',
      error: `Expected network ${requirement.network}`,
    };
  }
  if (
    typeof payload.asset !== 'string' ||
    payload.asset.toLowerCase() !== requirement.asset.toLowerCase()
  ) {
    return {
      ok: false,
      statusCode: 402,
      code: 'WRONG_ASSET',
      error: `Expected asset ${requirement.asset}`,
    };
  }
  if (payload.settlementMethod && payload.settlementMethod !== EIP3009_SETTLEMENT_METHOD) {
    return {
      ok: false,
      statusCode: 402,
      code: 'WRONG_SETTLEMENT_METHOD',
      error: `Expected settlementMethod=${EIP3009_SETTLEMENT_METHOD}`,
    };
  }

  const auth = payload.payload?.authorization;
  const signature = payload.payload?.signature;
  if (!auth || typeof auth !== 'object' || typeof signature !== 'string' || !HEX_SIG_RE.test(signature)) {
    return {
      ok: false,
      statusCode: 402,
      code: 'MISSING_AUTHORIZATION',
      error: 'Missing EIP-3009 authorization or signature',
    };
  }

  if (!HEX_ADDRESS_RE.test(String(auth.from || '')) || !HEX_ADDRESS_RE.test(String(auth.to || ''))) {
    return { ok: false, statusCode: 402, code: 'INVALID_ADDRESS', error: 'Invalid from/to address' };
  }
  if (!HEX_BYTES32_RE.test(String(auth.nonce || ''))) {
    return { ok: false, statusCode: 402, code: 'INVALID_NONCE', error: 'EIP-3009 nonce must be bytes32 hex' };
  }
  if (auth.to.toLowerCase() !== requirement.payTo.toLowerCase()) {
    return {
      ok: false,
      statusCode: 402,
      code: 'WRONG_RECIPIENT',
      error: `Authorization recipient must equal payTo (${requirement.payTo})`,
    };
  }

  let value6;
  try {
    if (!/^\d+$/.test(String(auth.value))) throw new Error('non-integer value');
    value6 = BigInt(auth.value);
  } catch {
    return { ok: false, statusCode: 402, code: 'INVALID_AMOUNT', error: 'Authorization value must be 6-dp integer' };
  }
  if (value6 < BigInt(requirement.maxAmountRequired)) {
    return {
      ok: false,
      statusCode: 402,
      code: 'INSUFFICIENT_PAYMENT',
      error: `Expected at least ${requirement.maxAmountRequired} 6-dp USDC`,
    };
  }

  const nowSec = nowSecFn();
  const validAfter = Number(auth.validAfter);
  const validBefore = Number(auth.validBefore);
  if (!Number.isInteger(validAfter) || !Number.isInteger(validBefore)) {
    return { ok: false, statusCode: 402, code: 'INVALID_WINDOW', error: 'validAfter/validBefore must be unix seconds' };
  }
  if (nowSec < validAfter || nowSec >= validBefore) {
    return {
      ok: false,
      statusCode: 402,
      code: 'AUTHORIZATION_EXPIRED',
      error: 'EIP-3009 authorization outside validAfter..validBefore window',
    };
  }

  const idemKey = payload.idemKey || derivePaymentIdemKey({
    network: payload.network,
    asset: payload.asset,
    from: auth.from,
    to: auth.to,
    nonce: auth.nonce,
  });

  if (replayStore.has(idemKey)) {
    return {
      ok: false,
      statusCode: 409,
      code: 'PAYMENT_REPLAY',
      idemKey,
      error: 'Payment authorization already consumed (replay rejected)',
    };
  }

  if (typeof verifySignature !== 'function') {
    return {
      ok: false,
      statusCode: 500,
      code: 'VERIFIER_NOT_CONFIGURED',
      error: 'No EIP-3009 payment verifier configured',
    };
  }

  const verified = await verifySignature({
    authorization: auth,
    signature,
    idemKey,
    requirement,
    payload,
  });
  if (!verified || verified.valid !== true) {
    return {
      ok: false,
      statusCode: 402,
      code: 'INVALID_SIGNATURE',
      error: verified?.reason || 'EIP-3009 signature verification failed',
    };
  }

  replayStore.mark(idemKey, {
    from: auth.from.toLowerCase(),
    value: value6.toString(),
    consumedAt: nowSec,
  });

  return {
    ok: true,
    statusCode: 200,
    idemKey,
    payer: auth.from,
    amountUsdcMinor: value6.toString(),
    settlementMethod: EIP3009_SETTLEMENT_METHOD,
    settlementReceipt: verified.settlementReceipt || null,
  };
}
