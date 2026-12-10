const config = require('./config');
const { requirePool, transaction } = require('./db');
const { verifyTelegramInitData } = require('./security');
const { registerTelegramUser } = require('./users');

async function telegramAuth(req, res, next) {
  try {
    const raw = req.get('X-Telegram-Init-Data') || '';
    const tgUser = verifyTelegramInitData(raw, config.botToken);
    if (!tgUser) return res.status(401).json({ ok:false, error:'Не удалось подтвердить Telegram. Закройте приложение и откройте его через бота.' });
    req.telegramUser = tgUser;
    req.user = await transaction(client => registerTelegramUser(client, tgUser));
    if (req.user.is_blocked) return res.status(403).json({ ok:false, error:'Доступ к приложению ограничен.' });
    next();
  } catch (error) { next(error); }
}

function adminOnly(req, res, next) {
  if (!req.user || !config.adminIds.has(String(req.user.telegram_id))) {
    return res.status(403).json({ ok:false, error:'Доступ только для администратора.' });
  }
  next();
}

module.exports = { telegramAuth, adminOnly };
