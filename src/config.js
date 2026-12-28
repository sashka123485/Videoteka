const crypto = require('crypto');

const int = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

const config = {
  port: int(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  appUrl: (process.env.APP_URL || '').replace(/\/$/, ''),
  botToken: process.env.BOT_TOKEN || '',
  botUsername: (process.env.BOT_USERNAME || '').replace(/^@/, ''),
  webhookSecret: process.env.WEBHOOK_SECRET || '',
  telegramWebhookSecret: process.env.WEBHOOK_SECRET ? crypto.createHash('sha256').update(process.env.WEBHOOK_SECRET).digest('hex') : '',
  adminIds: new Set((process.env.ADMIN_TG_IDS || '')
    .split(/[ ,;]+/).map(x => x.trim()).filter(x => /^\d+$/.test(x))),
  databaseUrl: process.env.DATABASE_URL || '',
  megaEmail: process.env.MEGA_EMAIL || '',
  megaPassword: process.env.MEGA_PASSWORD || '',
  megaFolderPath: process.env.MEGA_FOLDER_PATH || 'Videoteka',
  megaPublicFolderUrl: process.env.MEGA_PUBLIC_FOLDER_URL || '',
  maxUserVideoBytes: Math.min(int(process.env.MAX_USER_VIDEO_BYTES, 1024 * 1024 * 1024), 1024 * 1024 * 1024),
  maxAdminVideoBytes: Math.min(int(process.env.MAX_ADMIN_VIDEO_BYTES, 5 * 1024 * 1024 * 1024), 5 * 1024 * 1024 * 1024),
  keepAlive: process.env.KEEP_ALIVE !== '0',
  keepAliveIntervalSeconds: int(process.env.KEEP_ALIVE_INTERVAL_SECONDS, 600),
  videoPrice: int(process.env.VIDEO_PRICE, 1),
  bonusAmount: int(process.env.BONUS_AMOUNT, 2),
  bonusIntervalSeconds: int(process.env.BONUS_INTERVAL_SECONDS, 7200),
  referralReward: int(process.env.REFERRAL_REWARD, 4),
  initialBalance: int(process.env.INITIAL_BALANCE, 2)
};

module.exports = config;
