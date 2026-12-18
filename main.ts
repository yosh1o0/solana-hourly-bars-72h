// Entrypoint for the seventy-two-hour Solana bar bot.
//
// The harness drives this process through stdin and stdout
// using hourly bar frames, so the entrypoint has exactly one
// job: sanity-check the documented risk posture, then pass
// control to strategy.ts where the trading decisions live.
// Splitting wiring from logic keeps the strategy readable on
// its own and makes this file trivial to audit at a glance.
//
// Stdout belongs to the protocol. Any diagnostic chatter on
// that channel would be parsed as a frame and break the run,
// so the only logging here goes to stderr, and only when the
// operator opts in through an environment flag.

import { run } from './strategy.ts';
import { RISK_NOTES } from './risk-notes.ts';

if (RISK_NOTES.horizonHours !== 72 || RISK_NOTES.barInterval !== 'one-hour') {
  throw new Error('risk notes out of sync with the bar horizon');
}

if (process.env.BOT_DEBUG === '1') {
  console.error(`starting bar bot: ${RISK_NOTES.objective}`);
}

await run();
