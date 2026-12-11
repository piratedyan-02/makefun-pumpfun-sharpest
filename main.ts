// Entrypoint the grader runs: node /bot/main.ts
// Speaks agent-fun/replay/v2 on stdin/stdout via the vendored SDK shim;
// the trading logic lives in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
