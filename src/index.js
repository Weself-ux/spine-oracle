import { createOracleServer } from './server.js';

const PORT = Number(process.env.PORT || 8787);
const server = createOracleServer();

server.listen(PORT, () => {
  console.log(`[spine-oracle] listening on http://127.0.0.1:${PORT} (Arc Testnet 5042002, simulated adapters)`);
});
