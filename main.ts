// Solana sprint bot — entrypoint run by the grader as `node /bot/main.ts`.
//
// The wire protocol (hello / batch / orders / slot) lives in the vendored SDK
// shim; the trading logic lives in strategy.ts. This file only wires the two
// together with the default parameters, so the graded behaviour is exactly
// what strategy.ts decides on each batch.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
