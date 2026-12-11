const config = require('./config');

async function registerTelegramUser(client, tgUser) {
  const telegramId = String(tgUser.id);
  const inserted = await client.query(
    `INSERT INTO users(telegram_id, first_name, last_name, username, language_code, balance)
     VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(telegram_id) DO NOTHING
     RETURNING id, telegram_id, balance`,
    [telegramId, tgUser.first_name || '', tgUser.last_name || '', tgUser.username || null,
      tgUser.language_code || null, config.initialBalance]
  );
  if (inserted.rowCount) {
    await client.query(
      `INSERT INTO transactions(user_id,amount,reason,details) VALUES($1,$2,'welcome','Стартовый баланс')`,
      [inserted.rows[0].id, config.initialBalance]
    );
  }
  const updated = await client.query(
    `UPDATE users SET first_name=$2,last_name=$3,username=$4,language_code=$5,updated_at=NOW()
     WHERE telegram_id=$1 RETURNING id,telegram_id,first_name,last_name,username,balance,is_blocked,created_at`,
    [telegramId, tgUser.first_name || '', tgUser.last_name || '', tgUser.username || null, tgUser.language_code || null]
  );
  return updated.rows[0];
}

async function attachReferral(client, invitedUserId, inviterTelegramId) {
  if (!/^\d+$/.test(String(inviterTelegramId || ''))) return false;
  const inviter = await client.query('SELECT id FROM users WHERE telegram_id=$1', [String(inviterTelegramId)]);
  if (!inviter.rowCount || String(inviter.rows[0].id) === String(invitedUserId)) return false;
  // Referrals must be attached before the invited user makes their first purchase.
  const priorPurchase = await client.query(
    'SELECT 1 FROM purchases WHERE buyer_id=$1 LIMIT 1', [invitedUserId]
  );
  if (priorPurchase.rowCount) return false;
  const result = await client.query(
    `INSERT INTO referrals(inviter_id,invited_id) VALUES($1,$2)
     ON CONFLICT(invited_id) DO NOTHING RETURNING id`,
    [inviter.rows[0].id, invitedUserId]
  );
  return result.rowCount > 0;
}

module.exports = { registerTelegramUser, attachReferral };
