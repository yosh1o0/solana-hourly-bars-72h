// Parameter rationale for the seventy-two-hour Solana bar bot.
//
// Hourly bars over three days give roughly seventy-two decision
// points, which is enough to ride a trend but far too few to
// recover from repeated whipsaws. That arithmetic drives every
// choice in strategy.ts: fewer, better-confirmed trades beat a
// busy bot that churns through chop and pays spread each time.
//
// The guiding ideas are:
//
// 1. Trend first, timing second. The bot only looks for entries
//    in the direction of the prevailing hourly drift, because
//    counter-trend trades on this timeframe tend to be run over
//    by the next leg of the move they are fading.
//
// 2. Volatility sets the leash. Stop distances scale with recent
//    bar ranges instead of a fixed percentage, so a quiet market
//    gets tight invalidation and a wild market is not shaken out
//    by ordinary noise.
//
// 3. Time is a risk budget. As the seventy-two hours run down,
//    new entries need progressively stronger evidence, since a
//    late position has fewer bars left to prove itself and an
//    open trade at the deadline is settled on someone else's
//    terms rather than the strategy's own.
//
// These constants record the intent for reviewers. They do not
// drive execution; strategy.ts holds the live parameters, and
// this file keeps the reasoning beside the code it describes.

export const RISK_NOTES = {
  horizonHours: 72,
  barInterval: 'one-hour',
  objective: 'ride-confirmed-trend-avoid-whipsaw',
  entryPrinciple: 'trend-direction-only',
  exitPrinciple: 'volatility-scaled-invalidation',
  lateWindowPrinciple: 'raise-the-entry-bar-as-time-runs-out',
} as const;

export type RiskNotes = typeof RISK_NOTES;
