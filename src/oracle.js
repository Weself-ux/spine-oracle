import {
  CALLER_CLASS,
  CORRIDOR_FIXTURES,
  REDISTRIBUTABLE,
  SIMULATION_NOTICE,
  SUPPORTED_CURRENCIES,
  createDefaultMockAdapters,
} from './adapters/mockAdapters.js';
import {
  INDICATIVE_CACHE_TTL_S,
  USDC_DECIMALS,
  formatMinorToDecimal,
  parseDecimalToMinor,
  resolveSpineFeeBps,
} from './pricing.js';

/**
 * Filter quotes according to caller class and provider redistribution terms.
 * Third-party agents NEVER receive `redistributable: "none"` quotes; end users
 * transacting and internal Weself callers receive full comparison.
 */
export function filterByRedistribution(quotes, callerClass) {
  if (callerClass !== CALLER_CLASS.THIRD_PARTY_AGENT) {
    return {
      quotes,
      excluded_provider_count: 0,
      partial_coverage: false,
    };
  }
  const visible = [];
  let excluded = 0;
  for (const q of quotes) {
    if (q.redistributable === REDISTRIBUTABLE.NONE) {
      excluded++;
    } else {
      visible.push(q);
    }
  }
  return {
    quotes: visible,
    excluded_provider_count: excluded,
    partial_coverage: excluded > 0,
  };
}

/**
 * Deterministically rank quotes by lowest all-in cost (6-dp bigint minor units),
 * breaking ties by lower partnerSpreadBps, then provider name ascending.
 */
export function rankCorridorQuotes(quotes) {
  return [...quotes].sort((a, b) => {
    const costA = BigInt(a.allInCostUsdcMinor);
    const costB = BigInt(b.allInCostUsdcMinor);
    if (costA < costB) return -1;
    if (costA > costB) return 1;
    if (a.partnerSpreadBps !== b.partnerSpreadBps) {
      return a.partnerSpreadBps - b.partnerSpreadBps;
    }
    return a.provider.localeCompare(b.provider);
  });
}

/**
 * Spine Corridor Oracle engine.
 */
export function createCorridorOracle({
  adapters = createDefaultMockAdapters(),
  nowFn = () => Date.now(),
} = {}) {
  const indicativeCache = new Map();

  async function getLiveQuote({
    to,
    amount = '100.00',
    rail,
    destinationCountry,
    callerClass = CALLER_CLASS.THIRD_PARTY_AGENT,
    monthlyVolumeUsdc6 = 0n,
  }) {
    const currency = String(to || '').toUpperCase();
    const fixture = CORRIDOR_FIXTURES[currency];
    if (!fixture) {
      const err = new Error(
        `Unsupported destination currency "${to}". Supported: ${SUPPORTED_CURRENCIES.join(', ')}`,
      );
      err.statusCode = 400;
      throw err;
    }

    const chosenRail = rail ? String(rail).toLowerCase() : fixture.rails[0];
    if (!fixture.rails.includes(chosenRail)) {
      const err = new Error(
        `Unsupported rail "${chosenRail}" for ${currency}. Supported: ${fixture.rails.join(', ')}`,
      );
      err.statusCode = 400;
      throw err;
    }

    let amountUsdc6;
    try {
      amountUsdc6 =
        typeof amount === 'bigint' ? amount : parseDecimalToMinor(String(amount), USDC_DECIMALS);
    } catch {
      const err = new Error(`Invalid USDC amount: ${amount}`);
      err.statusCode = 400;
      throw err;
    }
    if (amountUsdc6 <= 0n) {
      const err = new Error('amount must be greater than zero');
      err.statusCode = 400;
      throw err;
    }

    const rawQuotes = [];
    for (const adapter of adapters) {
      if (!adapter.supports(currency, chosenRail)) continue;
      const q = await adapter.quote({
        amountUsdc6,
        to: currency,
        rail: chosenRail,
        destinationCountry: destinationCountry || fixture.country,
        callerClass,
        monthlyVolumeUsdc6,
      });
      if (q) rawQuotes.push(q);
    }

    const filtered = filterByRedistribution(rawQuotes, callerClass);
    const ranked = rankCorridorQuotes(filtered.quotes);

    return {
      corridor: `USDC->${currency}:${chosenRail}`,
      from: 'USDC',
      to: currency,
      rail: chosenRail,
      destinationCountry: destinationCountry || fixture.country,
      amountUsdc: formatMinorToDecimal(amountUsdc6, USDC_DECIMALS),
      amountUsdcMinor: amountUsdc6.toString(),
      midMarketRate: formatMinorToDecimal(fixture.midMarketRateScaled4, 4),
      callerClass,
      spineFeeBps: resolveSpineFeeBps(callerClass, monthlyVolumeUsdc6),
      quotes: ranked,
      excluded_provider_count: filtered.excluded_provider_count,
      partial_coverage: filtered.partial_coverage,
      isSimulated: true,
      simulationNotice: SIMULATION_NOTICE,
      quotedAt: new Date(nowFn()).toISOString(),
    };
  }

  /**
   * Free indicative corridor directory (cached <= 60s, filtered by callerClass).
   */
  async function getIndicativeDirectory({
    callerClass = CALLER_CLASS.THIRD_PARTY_AGENT,
    monthlyVolumeUsdc6 = 0n,
  } = {}) {
    const cacheKey = `${callerClass}:${monthlyVolumeUsdc6.toString()}`;
    const cached = indicativeCache.get(cacheKey);
    const now = nowFn();
    if (cached && now - cached.storedAt < INDICATIVE_CACHE_TTL_S * 1000) {
      return {
        ...cached.payload,
        cacheHit: true,
      };
    }

    const corridors = [];
    let totalExcluded = 0;

    for (const currency of SUPPORTED_CURRENCIES) {
      const fixture = CORRIDOR_FIXTURES[currency];
      const defaultRail = fixture.rails[0];
      const sample = await getLiveQuote({
        to: currency,
        amount: '100.00',
        rail: defaultRail,
        callerClass,
        monthlyVolumeUsdc6,
      });

      totalExcluded += sample.excluded_provider_count;
      corridors.push({
        corridor: sample.corridor,
        to: currency,
        country: fixture.country,
        supportedRails: fixture.rails,
        midMarketRate: sample.midMarketRate,
        referenceAmountUsdc: '100.000000',
        bestIndicativeAllInCostUsd: sample.quotes[0]?.allInCostUsd ?? null,
        bestIndicativeProvider: sample.quotes[0]?.provider ?? null,
        visibleProviderCount: sample.quotes.length,
        excluded_provider_count: sample.excluded_provider_count,
        partial_coverage: sample.partial_coverage,
      });
    }

    const payload = {
      indicative: true,
      cacheTtlSeconds: INDICATIVE_CACHE_TTL_S,
      cacheHit: false,
      callerClass,
      spineFeeBps: resolveSpineFeeBps(callerClass, monthlyVolumeUsdc6),
      corridors,
      excluded_provider_count: totalExcluded,
      partial_coverage: totalExcluded > 0,
      isSimulated: true,
      simulationNotice: SIMULATION_NOTICE,
      generatedAt: new Date(now).toISOString(),
    };

    indicativeCache.set(cacheKey, { storedAt: now, payload });
    return payload;
  }

  return {
    adapters,
    getLiveQuote,
    getIndicativeDirectory,
  };
}
