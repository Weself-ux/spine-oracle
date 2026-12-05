/**
 * Locked Spine Corridor Oracle pricing ladder and integer money arithmetic.
 * Zero floating-point math in any money path — all USDC values are 6-decimal
 * bigint minor units.
 */

export const USDC_DECIMALS = 6;
export const BPS_DENOMINATOR = 10_000n;

/** Live quote x402 price: $0.01 = 10,000 units in 6-dp USDC. */
export const LIVE_QUOTE_PRICE_USDC_6 = 10_000n;

/** Indicative directory cache TTL ceiling (seconds). */
export const INDICATIVE_CACHE_TTL_S = 60;

/**
 * External routed settlement volume tiers (monthly volume in 6-dp USDC):
 *   - Up to $10M/mo:  30 bps
 *   - Above $10M/mo:  25 bps
 *   - Above $50M/mo:  20 bps
 * Internal WeSelf products are permanently 0 bps (free internally).
 */
export const TIER_10M_USDC_6 = 10_000_000_000_000n;
export const TIER_50M_USDC_6 = 50_000_000_000_000n;

export const SPINE_EXTERNAL_TIERS_BPS = Object.freeze({
  BASE: 30,
  ABOVE_10M: 25,
  ABOVE_50M: 20,
});

/**
 * Determine the Spine settlement fee in basis points from caller class and
 * trailing 30-day routed volume (6-dp USDC bigint).
 * @param {'internal'|'end_user'|'third_party_agent'} callerClass
 * @param {bigint} [monthlyVolumeUsdc6=0n]
 * @returns {number} 0 (internal) | 30 | 25 | 20
 */
export function resolveSpineFeeBps(callerClass, monthlyVolumeUsdc6 = 0n) {
  if (typeof monthlyVolumeUsdc6 !== 'bigint' || monthlyVolumeUsdc6 < 0n) {
    throw new Error('monthlyVolumeUsdc6 must be a non-negative bigint');
  }
  if (callerClass === 'internal') return 0;
  if (monthlyVolumeUsdc6 > TIER_50M_USDC_6) return SPINE_EXTERNAL_TIERS_BPS.ABOVE_50M;
  if (monthlyVolumeUsdc6 > TIER_10M_USDC_6) return SPINE_EXTERNAL_TIERS_BPS.ABOVE_10M;
  return SPINE_EXTERNAL_TIERS_BPS.BASE;
}

/**
 * Parse a non-negative decimal string into integer minor units (zero floats).
 * @param {string} value
 * @param {number} decimals
 * @returns {bigint}
 */
export function parseDecimalToMinor(value, decimals) {
  if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value.trim())) {
    throw new Error(`Invalid non-negative decimal string: ${value}`);
  }
  const [wholeStr, fracStr = ''] = value.trim().split('.');
  if (fracStr.length > decimals) {
    throw new Error(`Too many decimal places (max ${decimals}): ${value}`);
  }
  const scale = 10n ** BigInt(decimals);
  const paddedFrac = fracStr.padEnd(decimals, '0');
  return BigInt(wholeStr) * scale + (paddedFrac ? BigInt(paddedFrac) : 0n);
}

/**
 * Format integer minor units into a fixed-decimal string (zero floats).
 * @param {bigint} minor
 * @param {number} decimals
 * @returns {string}
 */
export function formatMinorToDecimal(minor, decimals) {
  if (typeof minor !== 'bigint') throw new Error('minor must be a bigint');
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  if (decimals === 0) return negative ? `-${abs}` : `${abs}`;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, '0');
  return negative ? `-${whole}.${frac}` : `${whole}.${frac}`;
}

/**
 * Format a 6-dp USDC bigint as a human-readable USD string (2dp minimum,
 * preserving sub-cent precision when present, zero floats).
 * @param {bigint} amount6
 * @returns {string}
 */
export function formatUsdc6Display(amount6) {
  const full = formatMinorToDecimal(amount6, USDC_DECIMALS);
  const [whole, frac] = full.split('.');
  const trimmed = frac.replace(/0+$/, '');
  const displayFrac = trimmed.length < 2 ? frac.slice(0, 2) : trimmed;
  return `${whole}.${displayFrac}`;
}
