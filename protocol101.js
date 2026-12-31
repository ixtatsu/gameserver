'use strict';

// Transport validation is deliberately separate from simulation authority. Legacy
// clients remain supported; protocol101 advertises the strengthened transport.
const PROTOCOL_VERSION = 1;
const HEROES = new Set(require('./heroes101.json'));
const MODES = new Set(['pvp', 'coop', 'ranked']);
const SIMPLE = new Set(['cancel', 'began', 'forfeit', 'peerGoneAck', 'heartbeat97']);
const CAPABILITIES = ['skillRules','rarityRules','ascendantRules','heroRules','pixelRules','mythicRules'];
const integer = (v, min = 0, max = 10_000_000) => Number.isSafeInteger(v) && v >= min && v <= max;
const text = (v, max, min = 0) => typeof v === 'string' && v.length >= min && v.length <= max;
const optional = (o, key, check) => !Object.hasOwn(o, key) || check(o[key]);
const hero = value => typeof value === 'string' && HEROES.has(value);

function validateMessage101(m) {
  if (!m || Array.isArray(m) || typeof m !== 'object' || !text(m.t, 32, 1)) return 'invalid_message';
  if (Object.keys(m).length > 28 || Object.hasOwn(m, '__proto__')) return 'invalid_message';
  if (!optional(m, 'protocol101', v => v === PROTOCOL_VERSION)) return 'protocol_version';
  if (SIMPLE.has(m.t)) return null;
  if (m.t === 'find' || m.t === 'create' || m.t === 'join') {
    if (!MODES.has(m.mode) || (m.t !== 'find' && m.mode === 'ranked')) return 'invalid_mode';
    if (m.mode === 'ranked' && !text(m.token, 7000, 1)) return 'invalid_token';
    if (!optional(m, 'appCheck101', v => text(v, 7000))) return 'invalid_app_check';
    if (!optional(m, 'reconnect97', v => v === 0 || v === 1)) return 'invalid_reconnect';
    if (m.t === 'join' && !(text(m.code, 4, 4) && /^[A-Z0-9]{4}$/i.test(m.code))) return 'invalid_room';
    if (!optional(m, 'boss', v => v === '' || hero(v))) return 'invalid_hero';
    return null;
  }
  if (m.t === 'result') return ['me', 'them', 'draw'].includes(m.w) ? null : 'invalid_result';
  if (m.t === 'resume97') return text(m.token, 64, 64) && /^[a-f0-9]{64}$/.test(m.token) &&
    optional(m, 'received', v => integer(v)) ? null : 'invalid_resume';
  if (m.t === 'inputReceived97') return integer(m.seq) ? null : 'invalid_sequence';
  if (m.t === 'resumeReady97') return integer(m.sent) && integer(m.received) ? null : 'invalid_sequence';
  if (m.t !== 'relay' || !text(m.k, 24, 1)) return 'invalid_type';
  if (CAPABILITIES.some(k => !optional(m, k, v => integer(v, 0, 1000)))) return 'invalid_rules';
  if (['rk','preciseSwap','fastSwap'].some(k => !optional(m, k, v => typeof v === 'boolean'))) return 'invalid_rules';
  if (!optional(m, 'pid', v => text(v, 32)) || !optional(m, 'pname', v => text(v, 64))) return 'invalid_profile';
  switch (m.k) {
    case 'capabilities': case 'rematch': return null;
    case 'ping': case 'pong': return typeof m.ts === 'number' && Number.isFinite(m.ts) && m.ts >= 0 ? null : 'invalid_time';
    case 'ready': return hero(m.hero) && optional(m, 'boss', v => v === '' || hero(v)) ? null : 'invalid_hero';
    case 'start':
      return integer(m.seed, 1, Number.MAX_SAFE_INTEGER) && hero(m.hh) && hero(m.gh) &&
        optional(m, 'bh', hero) ? null : 'invalid_start';
    case 'in':
      if (!integer(m.u) || !optional(m, 'seq97', v => integer(v, 1)) || !Array.isArray(m.c) || m.c.length > 64) return 'invalid_input';
      return m.c.every(c => Array.isArray(c) && c.length === 5 && c.every(v => integer(v)) &&
        c[0] < m.u && c[1] <= 2 && c[2] <= 15 && c[3] <= 5) ? null : 'invalid_input';
    default: return 'invalid_relay';
  }
}

/** Bounded token bucket. A clock rollback never creates additional credit. */
class TokenBucket101 {
  constructor(capacity, perSecond, now = Date.now) {
    this.capacity = capacity; this.perMs = perSecond / 1000; this.now = now;
    this.tokens = capacity; this.updatedAt = now();
  }
  take(cost = 1) {
    const current = Math.max(this.updatedAt, this.now());
    this.tokens = Math.min(this.capacity, this.tokens + (current - this.updatedAt) * this.perMs);
    this.updatedAt = current;
    if (cost > this.tokens) return false;
    this.tokens -= cost; return true;
  }
}

class AccountQuota101 {
  constructor({ capacity = 12, perMinute = 12, maxEntries = 4096, now = Date.now } = {}) {
    this.options = {capacity, perMinute, maxEntries}; this.now = now; this.accounts = new Map();
  }
  take(uid) {
    const t = this.now();
    for (const [key, value] of this.accounts) if (t - value.last > 10 * 60_000) this.accounts.delete(key);
    let entry = this.accounts.get(uid);
    if (!entry) {
      if (this.accounts.size >= this.options.maxEntries) return false;
      entry = {last:t, bucket:new TokenBucket101(this.options.capacity, this.options.perMinute / 60, this.now)};
      this.accounts.set(uid, entry);
    }
    entry.last = t; return entry.bucket.take();
  }
}

module.exports = {PROTOCOL_VERSION, HEROES, validateMessage101, TokenBucket101, AccountQuota101};
