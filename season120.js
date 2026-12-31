"use strict";
/** UTC month and reset supplied by the server, never trusted from a query string. */
function seasonSnapshot120(now = Date.now()) {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const monthZeroBased = date.getUTCMonth();
  const resetUtcMillis = Date.UTC(year, monthZeroBased + 1, 1, 0, 0, 0);
  return {
    version: 120,
    serverUtcMillis: now,
    season: year * 12 + monthZeroBased,
    resetUtcMillis,
    resetInSeconds: Math.max(0, Math.ceil((resetUtcMillis - now) / 1000)),
    timezone: 'UTC'
  };
}
module.exports = {seasonSnapshot120};
