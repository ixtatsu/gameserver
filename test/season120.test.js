const { test } = require('node:test');
const assert = require('node:assert/strict');
const {seasonSnapshot120} = require('../season120');
test('UTC month closes exactly at midnight on first of next month', () => {
 const before = seasonSnapshot120(Date.UTC(2026,11,31,23,59,59));
 assert.equal(before.resetInSeconds,1);
 assert.equal(before.season,2026*12+11);
 const after = seasonSnapshot120(Date.UTC(2027,0,1,0,0,0));
 assert.equal(after.season,2027*12);
 assert.equal(after.resetUtcMillis,Date.UTC(2027,1,1));
});
test('leap February and month-end dates', () => {
 const feb = seasonSnapshot120(Date.UTC(2028,1,29,23,30));
 assert.equal(feb.resetInSeconds,1800);
 assert.equal(feb.resetUtcMillis,Date.UTC(2028,2,1));
});
