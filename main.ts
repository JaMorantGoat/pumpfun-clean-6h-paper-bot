// Clean Pump.fun 6H Paper Trading Benchmark (Dec 24) entry.
// Second-wave confirmation bot: see strategy.ts and README.md.
// The grader runs `node /bot/main.ts`; the SDK shim is vendored byte for
// byte from the official kit (sdk/ts/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot({ onBatch: createStrategy(DEFAULT_PARAMS) });
