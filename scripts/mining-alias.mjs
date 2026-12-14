import { miningAlias } from '../src/mining-login.mjs';

try {
  console.log(miningAlias(process.argv[2]));
} catch {
  console.error('Usage: npm run -s mining-alias -- YOUR_BSC_PAYOUT_ADDRESS');
  process.exitCode = 1;
}
