// Entrypoint: the grader runs `node /bot/main.ts`. The hello handshake opens
// the run, then every batch of the replay gets its orders from the strategy
// in strategy.ts, one reply per batch, until the done message ends the run.

import { runBot } from './vendor/makefun-bot.ts';
import { decideOrders } from './strategy.ts';

await runBot({
  onBatch(state, batch) {
    return decideOrders(state, batch);
  },
});
