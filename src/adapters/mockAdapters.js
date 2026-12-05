import {
  BPS_DENOMINATOR,
  formatMinorToDecimal,
  formatUsdc6Display,
  resolveSpineFeeBps,
} from '../pricing.js';

/**
 * Contractual quote redistribution policy — applied to both HTTP responses and
 * storage from day one.
 * @readonly
 * @enum {string}
 */
export const REDISTRIBUTABLE = Object.freeze({
  NONE: 'none',
  ATTRIBUTED: 'attributed',
  CACHED: 'cached',
});

/**
 * Caller class — ALWAYS derived from the caller's credential, never trusted
 * from request query parameters or bodies.
 * @readonly
 * @enum {string}
 */
export const CALLER_CLASS = Object.freeze({
  INTERNAL: 'internal',
  END_USER: 'end_user',
  THIRD_PARTY_AGENT: 'third_party_agent',
});

export const SIMULATION_NOTICE =
  'Testnet simulated quote — mocked PayoutAdapter data pending provider KYB and live API agreements.';

/**
 * Simulated corridor reference parameters (mid-market rate stored as 4-dp
 * integer scaled by 10_000, destination minor-unit decimals = 2).
 * Clearly disclosed as testnet fixtures — NOT live provider pricing.
 */
export const CORRIDOR_FIXTURES = Object.freeze({
  NGN: Object.freeze({
    currency: 'NGN',
    country: 'NG',
    decimals: 2,
    midMarketRateScaled4: 15_800_000n, // 1580.0000 NGN per USDC
    rails: Object.freeze(['bank', 'mobile_money']),
  }),
  KES: Object.freeze({
    currency: 'KES',
    country: 'KE',
    decimals: 2,
    midMarketRateScaled4: 1_295_000n, // 129.5000 KES per USDC
    rails: Object.freeze(['mobile_money', 'bank']),
  }),
  GHS: Object.freeze({
    currency: 'GHS',
    country: 'GH',
    decimals: 2,
    midMarketRateScaled4: 154_000n, // 15.4000 GHS per USDC
    rails: Object.freeze(['mobile_money', 'bank']),
  }),
  PHP: Object.freeze({
    currency: 'PHP',
    country: 'PH',
    decimals: 2,
    midMarketRateScaled4: 584_200n, // 58.4200 PHP per USDC
    rails: Object.freeze(['mobile_money', 'bank']),
  }),
  ARS: Object.freeze({
    currency: 'ARS',
    country: 'AR',
    decimals: 2,
    midMarketRateScaled4: 11_400_000n, // 1140.0000 ARS per USDC
    rails: Object.freeze(['bank']),
  }),
});

export const SUPPORTED_CURRENCIES = Object.freeze(Object.keys(CORRIDOR_FIXTURES));

const RATE_SCALE = 10_000n;

/**
 * Build a mocked testnet PayoutAdapter behind the canonical PayoutAdapter
 * contract. Every quote strictly separates spineFeeBps, partnerFeeUsd, and
 * partnerSpreadBps and discloses `isSimulated: true`.
 */
function createMockPayoutAdapter(spec) {
  return Object.freeze({
    provider: spec.provider,
    redistributable: spec.redistributable,
    cacheTtlSeconds: spec.cacheTtlSeconds,
    isSimulated: true,
    supportedCorridors: Object.freeze(Object.keys(spec.corridors)),

    supports(currency, rail) {
      const c = spec.corridors[currency];
      return Boolean(c && c.rails.includes(rail));
    },

    /**
     * Produce an itemised quote in pure bigint arithmetic.
     * @param {{
     *   amountUsdc6: bigint,
     *   to: string,
     *   rail: string,
     *   destinationCountry?: string,
     *   callerClass: 'internal'|'end_user'|'third_party_agent',
     *   monthlyVolumeUsdc6?: bigint,
     * }} req
     */
    async quote(req) {
      const currency = String(req.to || '').toUpperCase();
      const fixture = CORRIDOR_FIXTURES[currency];
      const cfg = spec.corridors[currency];
      if (!fixture || !cfg) return null;
      if (!cfg.rails.includes(req.rail)) return null;

      const amountUsdc6 = req.amountUsdc6;
      if (typeof amountUsdc6 !== 'bigint' || amountUsdc6 <= 0n) {
        throw new Error('amountUsdc6 must be a positive bigint');
      }

      const spineFeeBps = resolveSpineFeeBps(req.callerClass, req.monthlyVolumeUsdc6 ?? 0n);
      const spineFeeUsdc6 = (amountUsdc6 * BigInt(spineFeeBps)) / BPS_DENOMINATOR;
      const partnerFeeUsdc6 = cfg.partnerFeeUsdc6;
      const partnerSpreadBps = cfg.partnerSpreadBps;

      // Quoted rate applies the partner's FX spread against mid-market.
      const quotedRateScaled4 =
        (fixture.midMarketRateScaled4 * (BPS_DENOMINATOR - BigInt(partnerSpreadBps))) /
        BPS_DENOMINATOR;

      // Net USDC converted after explicit fees (clamped at 0n if tiny order).
      const explicitFeesUsdc6 = spineFeeUsdc6 + partnerFeeUsdc6;
      const netConvertedUsdc6 =
        amountUsdc6 > explicitFeesUsdc6 ? amountUsdc6 - explicitFeesUsdc6 : 0n;

      // Spread cost measured on the converted USDC leg in 6-dp USDC minor units.
      const spreadCostUsdc6 =
        (netConvertedUsdc6 * BigInt(partnerSpreadBps)) / BPS_DENOMINATOR;

      const allInCostUsdc6 = explicitFeesUsdc6 + spreadCostUsdc6;

      // Recipient receives = netConvertedUsdc6 * quotedRateScaled4 / (10^6 * 10^4) * 10^destDecimals
      const destScale = 10n ** BigInt(fixture.decimals);
      const recipientReceivesMinor =
        (netConvertedUsdc6 * quotedRateScaled4 * destScale) / (1_000_000n * RATE_SCALE);

      const quoteObj = {
        provider: spec.provider,
        corridor: `USDC->${currency}:${req.rail}`,
        rail: req.rail,
        destinationCountry: req.destinationCountry || fixture.country,
        destinationCurrency: currency,
        midMarketRate: formatMinorToDecimal(fixture.midMarketRateScaled4, 4),
        rate: formatMinorToDecimal(quotedRateScaled4, 4),
        spineFeeBps,
        spineFeeUsdcMinor: spineFeeUsdc6.toString(),
        spineFeeUsd: formatUsdc6Display(spineFeeUsdc6),
        partnerFeeUsdcMinor: partnerFeeUsdc6.toString(),
        partnerFeeUsd: formatUsdc6Display(partnerFeeUsdc6),
        partnerSpreadBps,
        spreadCostUsdcMinor: spreadCostUsdc6.toString(),
        spreadCostUsd: formatUsdc6Display(spreadCostUsdc6),
        allInCostUsdcMinor: allInCostUsdc6.toString(),
        allInCostUsd: formatUsdc6Display(allInCostUsdc6),
        recipientReceivesMinor: recipientReceivesMinor.toString(),
        recipientReceives: formatMinorToDecimal(recipientReceivesMinor, fixture.decimals),
        settlement: cfg.settlement,
        confidence: cfg.confidence,
        quoteExpiresInS: cfg.quoteExpiresInS,
        redistributable: spec.redistributable,
        isSimulated: true,
        simulationNotice: SIMULATION_NOTICE,
      };

      if (spec.redistributable === REDISTRIBUTABLE.CACHED) {
        quoteObj.cacheTtlSeconds = spec.cacheTtlSeconds;
      }

      return quoteObj;
    },

    async execute() {
      throw new Error(
        `Adapter ${spec.provider} is a testnet mock (isSimulated=true); live settlement requires KYB credentials.`,
      );
    },

    async status() {
      return { status: 'simulated_not_executed', isSimulated: true };
    },
  });
}

/**
 * Default set of three clearly disclosed mocked testnet corridor adapters:
 *  - mock_yellow_card: attributed redistribution (NGN, KES, GHS)
 *  - mock_conduit:     restrictive redistribution ("none") — excluded for third-party agents (all 5)
 *  - mock_bridge:      cached redistribution (60s TTL; zero explicit fee + wider spread on PHP/NGN)
 */
export function createDefaultMockAdapters() {
  return [
    createMockPayoutAdapter({
      provider: 'mock_yellow_card',
      redistributable: REDISTRIBUTABLE.ATTRIBUTED,
      corridors: {
        NGN: {
          rails: ['bank', 'mobile_money'],
          partnerSpreadBps: 52,
          partnerFeeUsdc6: 1_000_000n, // $1.00
          settlement: 'minutes',
          confidence: 'high',
          quoteExpiresInS: 45,
        },
        KES: {
          rails: ['mobile_money', 'bank'],
          partnerSpreadBps: 48,
          partnerFeeUsdc6: 750_000n, // $0.75
          settlement: 'minutes',
          confidence: 'high',
          quoteExpiresInS: 45,
        },
        GHS: {
          rails: ['mobile_money', 'bank'],
          partnerSpreadBps: 60,
          partnerFeeUsdc6: 900_000n, // $0.90
          settlement: 'minutes',
          confidence: 'high',
          quoteExpiresInS: 45,
        },
      },
    }),
    createMockPayoutAdapter({
      provider: 'mock_conduit',
      redistributable: REDISTRIBUTABLE.NONE,
      corridors: {
        NGN: {
          rails: ['bank'],
          partnerSpreadBps: 38,
          partnerFeeUsdc6: 1_250_000n, // $1.25
          settlement: 'minutes',
          confidence: 'high',
          quoteExpiresInS: 30,
        },
        KES: {
          rails: ['mobile_money', 'bank'],
          partnerSpreadBps: 40,
          partnerFeeUsdc6: 1_000_000n, // $1.00
          settlement: 'minutes',
          confidence: 'high',
          quoteExpiresInS: 30,
        },
        GHS: {
          rails: ['mobile_money', 'bank'],
          partnerSpreadBps: 45,
          partnerFeeUsdc6: 1_000_000n, // $1.00
          settlement: 'minutes',
          confidence: 'high',
          quoteExpiresInS: 30,
        },
        PHP: {
          rails: ['mobile_money', 'bank'],
          partnerSpreadBps: 55,
          partnerFeeUsdc6: 1_500_000n, // $1.50
          settlement: 'minutes',
          confidence: 'high',
          quoteExpiresInS: 45,
        },
        ARS: {
          rails: ['bank'],
          partnerSpreadBps: 65,
          partnerFeeUsdc6: 1_200_000n, // $1.20
          settlement: '15-30 minutes',
          confidence: 'medium',
          quoteExpiresInS: 30,
        },
      },
    }),
    createMockPayoutAdapter({
      provider: 'mock_bridge',
      redistributable: REDISTRIBUTABLE.CACHED,
      cacheTtlSeconds: 60,
      corridors: {
        NGN: {
          rails: ['bank', 'mobile_money'],
          partnerSpreadBps: 98,
          partnerFeeUsdc6: 0n, // $0.00 headline fee, wider FX spread -> demonstrates why itemisation is law
          settlement: '1-2 hours',
          confidence: 'high',
          quoteExpiresInS: 60,
        },
        KES: {
          rails: ['mobile_money', 'bank'],
          partnerSpreadBps: 85,
          partnerFeeUsdc6: 0n,
          settlement: '1-2 hours',
          confidence: 'high',
          quoteExpiresInS: 60,
        },
        GHS: {
          rails: ['mobile_money', 'bank'],
          partnerSpreadBps: 95,
          partnerFeeUsdc6: 0n,
          settlement: '1-2 hours',
          confidence: 'high',
          quoteExpiresInS: 60,
        },
        PHP: {
          rails: ['mobile_money', 'bank'],
          partnerSpreadBps: 106,
          partnerFeeUsdc6: 0n,
          settlement: '1-2 hours',
          confidence: 'high',
          quoteExpiresInS: 60,
        },
        ARS: {
          rails: ['bank'],
          partnerSpreadBps: 112,
          partnerFeeUsdc6: 0n,
          settlement: '1-2 hours',
          confidence: 'medium',
          quoteExpiresInS: 60,
        },
      },
    }),
  ];
}
