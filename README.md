# @weself/spine-oracle

Corridor comparison oracle and EIP-3009 x402 payment endpoint for WeSelf on Arc
Testnet (chain 5042002).

> **Testnet notice:** All upstream payout providers in this build are mocked
> testnet adapters (`isSimulated: true`) behind the `PayoutAdapter` interface
> pending live provider KYB and ToS sign-off.

## Components

- **Corridor Oracle (`src/oracle.js`, `src/adapters/mockAdapters.js`):**
  compares `NGN`, `KES`, `GHS`, `PHP`, and `ARS` routes with itemized fees
  (`spineFeeBps`, `partnerFeeUsd`, `partnerSpreadBps`) and `redistributable`
  filtering (`"none" | "attributed" | "cached"`).
- **x402 Seller API (`src/x402.js`, `src/server.js`):**
  - `GET /v1/corridors`: free indicative directory (cached <= 60s).
  - `GET /v1/quote`: returns HTTP `402 Payment Required` with an EIP-3009
    `receiveWithAuthorization` challenge for `$0.01` (`10000` 6-dp USDC on Arc
    Testnet `0x3600000000000000000000000000000000000000`) and replay
    protection via `idemKey`.
  - `GET /v1/mcp/tools`: MCP tool descriptors for the oracle endpoints.
  - `GET /v1/health`: liveness and chain config metadata.
- **Buyer Loop Harness (`src/buyer/buyerLoop.js`):** enforces a `$5.00`
  (`5_000_000` 6-dp USDC) wallet spend cap, no auto-refill, seller allowlist,
  3x rolling-median price guard, and verify-before-sign authorization checks.

## Pricing

| Tier | Rate |
| --- | --- |
| Indicative directory (`GET /v1/corridors`, cached <= 60s) | Free |
| Live ranked quote (`GET /v1/quote` via x402) | `$0.01` (`10000` 6-dp USDC) |
| Internal WeSelf apps | `0 bps` |
| External routed settlement (up to `$10M`/mo) | `30 bps` |
| External routed settlement (above `$10M`/mo) | `25 bps` |
| External routed settlement (above `$50M`/mo) | `20 bps` |

## Run and test

Zero runtime dependencies. Requires Node 20+.

```bash
npm test
npm start
```

## License

MIT. See [LICENSE](./LICENSE).
