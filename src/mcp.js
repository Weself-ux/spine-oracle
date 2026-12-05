import { SUPPORTED_CURRENCIES } from './adapters/mockAdapters.js';
import { INDICATIVE_CACHE_TTL_S, LIVE_QUOTE_PRICE_USDC_6 } from './pricing.js';
import { ARC_TESTNET_NETWORK, ARC_USDC_ADDRESS, EIP3009_SETTLEMENT_METHOD } from './x402.js';

/**
 * Thin MCP tool descriptor wrapping the Corridor Oracle HTTP endpoints so any
 * MCP-compatible agent or developer client can discover and invoke them.
 */
export function getMcpToolsDescriptor({ baseUrl = 'http://localhost:8787' } = {}) {
  return {
    protocol: 'mcp',
    schemaVersion: '1.0',
    server: {
      name: 'weself-spine-corridor-oracle',
      version: '0.1.0',
      baseUrl,
      isSimulated: true,
    },
    tools: [
      {
        name: 'weself_oracle_health',
        description: 'Check liveness, Arc Testnet metadata, and x402 quote pricing.',
        http: { method: 'GET', path: '/v1/health' },
        pricing: { free: true },
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: 'weself_list_corridors',
        description: `Fetch the free indicative corridor directory (cached up to ${INDICATIVE_CACHE_TTL_S}s) across ${SUPPORTED_CURRENCIES.join(', ')}.`,
        http: { method: 'GET', path: '/v1/corridors' },
        pricing: { free: true, cacheTtlSeconds: INDICATIVE_CACHE_TTL_S },
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: 'weself_get_corridor_quote',
        description:
          'Fetch live ranked, strictly itemised off-ramp corridor quotes separating spineFeeBps (30/25/20 external; 0 internal), partnerFeeUsd, and partnerSpreadBps.',
        http: { method: 'GET', path: '/v1/quote' },
        pricing: {
          free: false,
          protocol: 'x402',
          network: ARC_TESTNET_NETWORK,
          asset: ARC_USDC_ADDRESS,
          amountUsdcMinor: LIVE_QUOTE_PRICE_USDC_6.toString(),
          amountUsd: '0.01',
          settlementMethod: EIP3009_SETTLEMENT_METHOD,
        },
        inputSchema: {
          type: 'object',
          required: ['to', 'amount'],
          properties: {
            to: {
              type: 'string',
              enum: [...SUPPORTED_CURRENCIES],
              description: 'Destination ISO-4217 currency code.',
            },
            amount: {
              type: 'string',
              pattern: '^\\d+(\\.\\d{1,6})?$',
              description: 'USDC source amount as decimal string (e.g. "500.00").',
            },
            rail: {
              type: 'string',
              enum: ['bank', 'mobile_money'],
              description: 'Payout rail.',
            },
            country: {
              type: 'string',
              pattern: '^[A-Z]{2}$',
              description: 'Optional ISO-3166-1 alpha-2 destination country override.',
            },
          },
          additionalProperties: false,
        },
      },
    ],
  };
}
