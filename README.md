# @weself/spine-oracle

The **Weself Spine Seller & Buyer** surface on Arc Testnet (`5042002`):

1. **Corridor Oracle (`src/oracle.js`, `src/adapters/mockAdapters.js`):** Neutral cross-provider comparison layer across `NGN`, `KES`, `GHS`, `PHP`, and `ARS` with mandatory **itemised quotes** (separating `spineFeeBps`, `partnerFeeUsd`, and `partnerSpreadBps`) and contractual **`redistributable`** filtering (`"none" | "attributed" | "cached"`).
   > **Testnet Disclosure:** All upstream payout providers in this build are **disclosed mocked testnet adapters (`isSimulated: true`)** behind the real `PayoutAdapter` interface pending provider KYB and ToS sign-off.
2. **Protocol-Native x402 Seller Endpoint (`src/x402.js`, `src/server.js`):**
   - `GET /v1/corridors` — Free indicative directory (cached ≤ 60s).
   - `GET /v1/quote` — Protected by HTTP `402 Payment Required` returning an EIP-3009 `receiveWithAuthorization` payment challenge for **$0.01 (`10000` 6-dp USDC)** on Arc Testnet (`0x3600000000000000000000000000000000000000`), with deterministic `idemKey` replay protection.
   - `GET /v1/mcp/tools` — Thin MCP tool descriptor wrapping the oracle endpoints.
   - `GET /v1/health` — Service liveness and chain/pricing metadata.
3. **Agent Buyer Loop Harness (`src/buyer/buyerLoop.js`):** Enforces the locked **$5.00 (`5_000_000` 6-dp USDC)** per-wallet spend ceiling, **zero auto-refill** invariant, seller allowlist, `3x` rolling-median price sanity check, hourly velocity halt, and verify-before-sign x402 authorization flow.

## Pricing Ladder (Locked)

| Tier | Rate / Price |
|---|---|
| Indicative directory (`GET /v1/corridors`, cached ≤ 60s) | **Free** |
| Live ranked quote (`GET /v1/quote` via x402) | **$0.01 (`10000` 6-dp USDC)** |
| Internal WeSelf callers (credential-bound) | **0 bps (Free forever internally)** |
| External routed settlement — up to $10M / month | **30 bps** |
| External routed settlement — above $10M / month | **25 bps** |
| External routed settlement — above $50M / month | **20 bps** |

## Running & Testing

```bash
npm test
npm start
```
