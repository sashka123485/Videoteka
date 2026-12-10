const test = require('node:test');
const assert = require('node:assert/strict');
const { attachReferral } = require('../src/users');

function mockClient({ priorPurchase = false } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('SELECT id FROM users WHERE telegram_id')) {
        return { rowCount: 1, rows: [{ id: 20 }] };
      }
      if (sql.includes('SELECT 1 FROM purchases')) {
        return { rowCount: priorPurchase ? 1 : 0, rows: priorPurchase ? [{ '?column?': 1 }] : [] };
      }
      if (sql.includes('INSERT INTO referrals')) return { rowCount: 1, rows: [{ id: 5 }] };
      throw new Error(`Unexpected SQL in referral test: ${sql}`);
    }
  };
}

test('referral cannot be attached after the invited user has purchased', async () => {
  const client = mockClient({ priorPurchase: true });
  const attached = await attachReferral(client, 30, '123456');
  assert.equal(attached, false);
  assert.equal(client.calls.some(call => call.sql.includes('INSERT INTO referrals')), false);
});

test('referral can be attached before the invited user makes a purchase', async () => {
  const client = mockClient({ priorPurchase: false });
  const attached = await attachReferral(client, 30, '123456');
  assert.equal(attached, true);
  assert.equal(client.calls.some(call => call.sql.includes('INSERT INTO referrals')), true);
});
