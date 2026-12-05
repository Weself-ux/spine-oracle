import http from 'node:http';
import { CALLER_CLASS } from './adapters/mockAdapters.js';
import { getMcpToolsDescriptor } from './mcp.js';
import { createCorridorOracle } from './oracle.js';
import {
  INDICATIVE_CACHE_TTL_S,
  LIVE_QUOTE_PRICE_USDC_6,
  SPINE_EXTERNAL_TIERS_BPS,
} from './pricing.js';
import {
  ARC_TESTNET_CHAIN_ID,
  ARC_TESTNET_NETWORK,
  ARC_USDC_ADDRESS,
  DEFAULT_PAY_TO,
  EIP3009_SETTLEMENT_METHOD,
  buildX402Challenge,
  createReplayStore,
  verifyX402Payment,
} from './x402.js';

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

/**
 * Bind caller class strictly to the caller's credential — NEVER self-declared
 * via query parameters or request bodies.
 */
function resolveCallerIdentity(req, { internalApiKey, endUserApiKey }) {
  const auth = req.headers.authorization || '';
  if (internalApiKey && auth === `Bearer ${internalApiKey}`) {
    return { callerClass: CALLER_CLASS.INTERNAL, bypassX402: true };
  }
  if (endUserApiKey && auth === `Bearer ${endUserApiKey}`) {
    return { callerClass: CALLER_CLASS.END_USER, bypassX402: true };
  }
  return { callerClass: CALLER_CLASS.THIRD_PARTY_AGENT, bypassX402: false };
}

/**
 * Create the Weself Spine Corridor Oracle HTTP server.
 * All external payment verifiers, clocks, and keys are cleanly injectable for
 * deterministic offline testing.
 */
export function createOracleServer({
  oracle = createCorridorOracle(),
  replayStore = createReplayStore(),
  payTo = DEFAULT_PAY_TO,
  internalApiKey = process.env.SPINE_INTERNAL_API_KEY || '',
  endUserApiKey = process.env.SPINE_END_USER_API_KEY || '',
  verifyPayment,
  nowSecFn = () => Math.floor(Date.now() / 1000),
} = {}) {
  const paymentVerifier =
    verifyPayment ||
    (async ({ authorization, signature }) => {
      // Default testnet verifier requires an explicit cryptographic facilitator
      // or injected verifier in production; reject placeholder/zero signatures.
      if (!signature || /^0x0+$/.test(signature)) {
        return { valid: false, reason: 'Zero or placeholder signature rejected' };
      }
      return {
        valid: true,
        settlementReceipt: `simulated-eip3009:${authorization.nonce}`,
      };
    });

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method || 'GET';
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      if (method !== 'GET') {
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }

      if (pathname === '/v1/health') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'weself-spine-corridor-oracle',
          network: ARC_TESTNET_NETWORK,
          chainId: ARC_TESTNET_CHAIN_ID,
          asset: ARC_USDC_ADDRESS,
          x402: {
            version: 1,
            liveQuotePriceUsdcMinor: LIVE_QUOTE_PRICE_USDC_6.toString(),
            liveQuotePriceUsd: '0.01',
            settlementMethod: EIP3009_SETTLEMENT_METHOD,
            payTo,
          },
          settlementTiersBps: {
            internal: 0,
            externalBase: SPINE_EXTERNAL_TIERS_BPS.BASE,
            externalAbove10M: SPINE_EXTERNAL_TIERS_BPS.ABOVE_10M,
            externalAbove50M: SPINE_EXTERNAL_TIERS_BPS.ABOVE_50M,
          },
          adapterCount: oracle.adapters.length,
          isSimulated: true,
        });
      }

      if (pathname === '/v1/mcp/tools') {
        const baseUrl = `http://${req.headers.host || 'localhost:8787'}`;
        return sendJson(res, 200, getMcpToolsDescriptor({ baseUrl }));
      }

      const identity = resolveCallerIdentity(req, { internalApiKey, endUserApiKey });

      if (pathname === '/v1/corridors') {
        const dir = await oracle.getIndicativeDirectory({
          callerClass: identity.callerClass,
        });
        return sendJson(res, 200, dir, {
          'Cache-Control': `public, max-age=${INDICATIVE_CACHE_TTL_S}`,
        });
      }

      if (pathname === '/v1/quote') {
        const to = url.searchParams.get('to');
        const amount = url.searchParams.get('amount') || '100.00';
        const rail = url.searchParams.get('rail') || undefined;
        const country = url.searchParams.get('country') || undefined;
        const rawMonthlyVol = url.searchParams.get('monthlyVolumeUsdc');

        let monthlyVolumeUsdc6 = 0n;
        if (rawMonthlyVol !== null && rawMonthlyVol !== '') {
          if (!/^\d+$/.test(rawMonthlyVol)) {
            return sendJson(res, 400, {
              error: 'monthlyVolumeUsdc must be a non-negative 6-dp integer string',
            });
          }
          monthlyVolumeUsdc6 = BigInt(rawMonthlyVol);
        }

        // Validate corridor request parameters before issuing payment challenge
        if (!to) {
          return sendJson(res, 400, { error: 'Query parameter "to" (currency) is required' });
        }

        let paymentReceipt = null;
        if (!identity.bypassX402) {
          const challenge = buildX402Challenge({
            resource: `${pathname}${url.search}`,
            payTo,
            amountUsdc6: LIVE_QUOTE_PRICE_USDC_6,
          });

          const paymentHeader = req.headers['x-payment'];
          if (!paymentHeader) {
            return sendJson(res, 402, challenge, {
              'X-Payment-Required': 'x402',
            });
          }

          const check = await verifyX402Payment({
            headerValue: Array.isArray(paymentHeader) ? paymentHeader[0] : paymentHeader,
            challenge,
            replayStore,
            verifySignature: paymentVerifier,
            nowSecFn,
          });

          if (!check.ok) {
            return sendJson(res, check.statusCode, {
              ...challenge,
              error: check.error,
              code: check.code,
              idemKey: check.idemKey || undefined,
            });
          }

          paymentReceipt = {
            idemKey: check.idemKey,
            payer: check.payer,
            amountUsdcMinor: check.amountUsdcMinor,
            settlementMethod: check.settlementMethod,
            settlementReceipt: check.settlementReceipt,
          };
        }

        const quoteResponse = await oracle.getLiveQuote({
          to,
          amount,
          rail,
          destinationCountry: country,
          callerClass: identity.callerClass,
          monthlyVolumeUsdc6,
        });

        return sendJson(
          res,
          200,
          {
            ...quoteResponse,
            payment: paymentReceipt || {
              waived: true,
              reason:
                identity.callerClass === CALLER_CLASS.INTERNAL
                  ? 'internal_weself_free'
                  : 'end_user_session',
            },
          },
          paymentReceipt
            ? { 'X-Payment-Response': Buffer.from(JSON.stringify(paymentReceipt)).toString('base64') }
            : {},
        );
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const status = err.statusCode || 500;
      return sendJson(res, status, { error: err.message || 'Internal Server Error' });
    }
  });

  return server;
}
