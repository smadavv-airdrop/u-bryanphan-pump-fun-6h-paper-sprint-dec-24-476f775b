// Entry point the grader runs as `node /bot/main.ts`.
// The protocol shim is vendored (vendor/agentfun-bot.ts); the strategy is ours.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
