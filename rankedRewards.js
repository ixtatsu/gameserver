// V18: all amounts and eligibility are server rules, never client input.
// UTC day/month; points and tiers retain V17 rules.
const { TIERS } = require('./ranked');
const RULES_VERSION = 1;
const MIN_COMPLETED_MS = 30_000;
const MIN_INTERRUPTED_MS = 45_000;
const DAILY_LIMIT = 10;
const PAIR_LIMIT = 2;
const BASE = { win: 80, loss: 20, draw: 30, interrupted: 40 };
const FIRST_WIN = { gold: 60, crystals: 2 };
const STREAKS = [{ wins: 3, gold: 50, crystals: 1 }, { wins: 5, gold: 100, crystals: 3 }];
const MILESTONES = [{ wins: 5, gold: 150, crystals: 3 }, { wins: 15, gold: 350, crystals: 8 }, { wins: 30, gold: 750, crystals: 18 }];
const PROMOTIONS = [
  { points: 500, gold: 200, crystals: 5 },
  { points: 1000, gold: 350, crystals: 8 },
  { points: 1500, gold: 500, crystals: 12 },
  { points: 2000, gold: 750, crystals: 20 },
  { points: 2500, gold: 1000, crystals: 30 },
  { points: 3000, gold: 1500, crystals: 45 },
];
const natural = x => Math.max(0, Math.floor(Number(x) || 0));
const dayKey = at => new Date(at).toISOString().slice(0, 10);
const monthKey = at => dayKey(at).slice(0, 7);
const newDay = () => ({ matches: 0, wins: 0, streak: 0, pairs: {}, bonuses: {} });
const newMonth = () => ({ wins: 0, bonuses: {} });
const tierFloor = points => [...TIERS].reverse().find(t => points >= t.min)?.min || 0;

function emptyReward(status = 'not_eligible') {
  return { gold: 0, crystals: 0, items: [], status };
}

/** Data is constructed by rankedService from a server-side match, not the client message.
 * Old pending V17 matches (no versioned metadata) still deliver points, not V18 rewards.
 * Preserve every UTC bucket so a late repair cannot roll back another day's/season's limits.
 */
function applyRewards(state, meta, oldPoints, newPoints) {
  const src = state.rewards || {};
  const rewards = {
    gold: natural(src.gold), crystals: natural(src.crystals),
    highestPromotion: src.highestPromotion === undefined ? tierFloor(oldPoints) : natural(src.highestPromotion),
    days: { ...(src.days || {}) }, seasons: { ...(src.seasons || {}) },
    latestDay: src.latestDay || '', latestSeason: src.latestSeason || ''
  };
  if (!meta || meta.version !== RULES_VERSION || !Number.isFinite(meta.at)) {
    return { rewards, receipt: emptyReward('legacy') };
  }
  const day = dayKey(meta.at), season = monthKey(meta.at);
  const d = { ...newDay(), ...(rewards.days[day] || {}) };
  d.pairs = { ...(d.pairs || {}) }; d.bonuses = { ...(d.bonuses || {}) };
  const s = { ...newMonth(), ...(rewards.seasons[season] || {}) };
  s.bonuses = { ...(s.bonuses || {}) };
  rewards.latestDay = [rewards.latestDay, day].sort().pop();
  rewards.latestSeason = [rewards.latestSeason, season].sort().pop();

  let receipt = emptyReward('unconfirmed');
  const add = (id, label, gold, crystals = 0) => {
    receipt.gold += gold; receipt.crystals += crystals;
    receipt.items.push({ id, label, gold, crystals });
  };
  const normal = meta.kind === 'completed' && ['win', 'loss', 'draw'].includes(meta.outcome);
  const interrupted = meta.kind === 'interrupted' && meta.outcome === 'win';
  const qualified = normal || interrupted;
  const elapsed = natural(meta.elapsed);
  // One credit per server match; a player cannot earn for quitting or losing connection.
  if (['abandon','disconnect'].includes(meta.outcome)) receipt.status = 'abandoned';
  else if (!qualified) receipt.status = 'unconfirmed';
  else if (elapsed < (interrupted ? MIN_INTERRUPTED_MS : MIN_COMPLETED_MS)) receipt.status = 'too_short';
  else if (d.matches >= DAILY_LIMIT) receipt.status = 'daily_limit';
  else if (!meta.opponent || natural(d.pairs[meta.opponent]) >= PAIR_LIMIT) receipt.status = 'repeat_opponent';
  else {
    receipt.status = 'awarded';
    d.matches = natural(d.matches) + 1;
    d.pairs[meta.opponent] = natural(d.pairs[meta.opponent]) + 1;
    const base = interrupted ? 'interrupted' : meta.outcome;
    add('base', { win:'Victoria', loss:'Partida completada', draw:'Empate', interrupted:'Victoria por salida del rival' }[base], BASE[base]);
    if (normal && meta.outcome === 'win') {
      d.wins = natural(d.wins) + 1; d.streak = natural(d.streak) + 1;
      s.wins = natural(s.wins) + 1;
      if (!d.bonuses.first) {
        d.bonuses.first = true; add('first_win', 'Primera victoria del día', FIRST_WIN.gold, FIRST_WIN.crystals);
      }
      for (const b of STREAKS) if (d.streak >= b.wins && !d.bonuses['streak'+b.wins]) {
        d.bonuses['streak'+b.wins] = true; add('streak_'+b.wins, 'Racha de '+b.wins, b.gold, b.crystals);
      }
      for (const b of MILESTONES) if (s.wins >= b.wins && !s.bonuses[b.wins]) {
        s.bonuses[b.wins] = true; add('month_'+b.wins, b.wins+' victorias del mes', b.gold, b.crystals);
      }
      for (const p of PROMOTIONS) if (newPoints >= p.points && rewards.highestPromotion < p.points) {
        rewards.highestPromotion = p.points;
        add('promotion_'+p.points, 'Ascenso a '+TIERS.find(t => t.min === p.points).name, p.gold, p.crystals);
      }
    }
  }
  if (!(receipt.status === 'awarded' && normal && meta.outcome === 'win')) d.streak = 0;

  rewards.gold += receipt.gold; rewards.crystals += receipt.crystals;
  rewards.days[day] = d; rewards.seasons[season] = s;
  return { rewards, receipt };
}

/** This is the only private subpath the authenticated owner can read. No opponent history/receipts exposed. */
function progressOf(state) {
  const r = state.rewards || {};
  const d = r.days?.[r.latestDay] || newDay(), s = r.seasons?.[r.latestSeason] || newMonth();
  return {
    version: RULES_VERSION,
    points: natural(state.points), wins: natural(state.wins), games: natural(state.games),
    totalGold: natural(r.gold), totalCrystals: natural(r.crystals),
    highestPromotion: natural(r.highestPromotion),
    day: r.latestDay || '', season: r.latestSeason || '', dailyMatches: natural(d.matches),
    dailyWins: natural(d.wins), streak: natural(d.streak), seasonWins: natural(s.wins),
    firstWin: !!d.bonuses?.first, streak3: !!d.bonuses?.streak3, streak5: !!d.bonuses?.streak5,
    dailyLimit: DAILY_LIMIT
  };
}

module.exports = { RULES_VERSION, MIN_COMPLETED_MS, MIN_INTERRUPTED_MS, DAILY_LIMIT, PAIR_LIMIT, BASE,
  FIRST_WIN, STREAKS, MILESTONES, PROMOTIONS, applyRewards, progressOf, emptyReward };
