
const express = require('express');
const config = require('../config');
const { pool, transaction } = require('../db');
const { registerTelegramUser, attachReferral } = require('../users');
const { telegramAuth, adminOnly } = require('../auth');
const { telegramCall } = require('../telegram');

const router = express.Router();

// ==========================================
// СТАТИСТИКА КАТАЛОГА
// ==========================================

async function getCatalogStats() {
  const fallback = {
    categories: 0,
    videos: 0,
    bytes: 0
  };

  if (!pool) return fallback;

  try {
    const result = await pool.query(`
      SELECT
        (SELECT COUNT(*)
         FROM categories
         WHERE is_active = true)::int AS categories,

        (SELECT COUNT(*)
         FROM videos
         WHERE status = 'published')::int AS videos,

        COALESCE(
          (SELECT SUM(file_size)
           FROM videos
           WHERE status = 'published'),
          0
        )::bigint AS bytes
    `);

    return result.rows[0] || fallback;
  } catch (error) {
    console.error('[bot catalog stats]', error.message);
    return fallback;
  }
}

// ==========================================
// ФОРМАТИРОВАНИЕ РАЗМЕРА
// ==========================================

function formatStorage(bytes) {
  const gb = Number(bytes || 0) / (1024 ** 3);

  if (gb >= 1) {
    return `${gb.toFixed(1)} ГБ`;
  }

  return `${Math.round(gb * 1024)} МБ`;
}

// ==========================================
// ГЛАВНОЕ ПРИВЕТСТВИЕ
// ==========================================

async function sendWelcome(chatId, telegramUser, isAdmin = false) {
  const stats = await getCatalogStats();

  const firstName = String(
    telegramUser.first_name || 'друг'
  ).slice(0, 80);

  const text =
    `Главное меню\n\n` +
    `Привет, ${firstName}! 👋\n\n` +
    `📂 ${stats.categories} жанров на любой вкус\n` +
    `🎬 ${Number(stats.videos).toLocaleString('ru-RU')} видео в каталоге\n` +
    `💾 Более ${formatStorage(stats.bytes)} контента\n\n` +
    `🍬 Очень низкие цены\n\n` +
    `Покупай видео, получай конфетки, ` +
    `собирай свою коллекцию и открывай новые жанры!`;

  const keyboard = [];

  if (config.appUrl) {
    keyboard.push([
      {
        text: '🎬 Открыть Видеотеку',
        web_app: {
          url: config.appUrl
        }
      }
    ]);

    if (isAdmin) {
      keyboard.push([
        {
          text: '🛡 Модерация и управление жанрами',
          web_app: {
            url: config.appUrl
          }
        }
      ]);
    }
  }

  keyboard.push([
    { text: '❓ Помощь', }
  ]);

  await telegramCall('sendMessage', {
    chat_id: chatId,
    text,
    reply_markup: {
      keyboard,
      resize_keyboard: true,
      is_persistent: true
    }
  });
}

// ==========================================
// WEBHOOK
// ==========================================

router.post('/webhook', async (req, res) => {
  if (
    config.webhookSecret &&
    req.get('x-telegram-bot-api-secret-token') !==
      config.telegramWebhookSecret
  ) {
    return res.sendStatus(403);
  }

  res.sendStatus(200);

  try {
    const message = req.body &&
      (req.body.message || req.body.edited_message);

    if (
      !message ||
      !message.chat ||
      !message.from ||
      !message.text
    ) {
      return;
    }

    const text = message.text.trim();

    // ======================================
    // START
    // ======================================

    if (/^\/start(?:@\w+)?(?:\s|$)/.test(text)) {
      const payload = text.split(/\s+/, 2)[1] || '';

      let isAdmin = config.adminIds.has(
        String(message.from.id)
      );

      if (pool) {
        try {
          await transaction(async client => {
            const user = await registerTelegramUser(
              client,
              message.from
            );

            const refMatch = /^ref_(\d+)$/.exec(payload);

            if (refMatch) {
              await attachReferral(
                client,
                user.id,
                refMatch[1]
              );
            }
          });
        } catch (error) {
          console.error(
            '[telegram registration]',
            error.message
          );
        }
      }

      await sendWelcome(
        message.chat.id,
        message.from,
        isAdmin
      );

      return;
    }

    // ======================================
    // MY ID
    // ======================================

    if (
      /^\/myid(?:@\w+)?$/.test(text) ||
      /^\/id(?:@\w+)?$/.test(text)
    ) {
      await telegramCall('sendMessage', {
        chat_id: message.chat.id,
        text:
          `Ваш Telegram ID: ${message.from.id}\n\n` +
          `Для доступа администратора добавьте этот ID ` +
          `в Render → Environment → ADMIN_TG_IDS.\n\n` +
          `После изменения переменной перезапустите сервис.`
      });

      return;
    }

    // ======================================
    // HELP
    // ======================================

    if (/^\/help(?:@\w+)?$/.test(text)) {
      await telegramCall('sendMessage', {
        chat_id: message.chat.id,
        text:
          `📚 Помощь по Видеотеке\n\n` +
          `🎬 Открыть Видеотеку — каталог видео.\n` +
          `🍬 Бонус — получение конфеток.\n` +
          `📂 Жанры — просмотр категорий.\n` +
          `👤 Профиль — баланс и история.\n\n` +
          `/myid — узнать свой Telegram ID.\n` +
          `/start — главное меню.`
      });

      return;
    }

    // ======================================
    // MAIN MENU
    // ======================================

    if (text === '❓ Помощь') {
      await telegramCall('sendMessage', {
        chat_id: message.chat.id,
        text:
          'Для открытия каталога нажмите «🎬 Открыть Видеотеку».\n' +
          'Для возврата в главное меню отправьте /start.'
      });
    }

  } catch (error) {
    console.error('[telegram webhook]', error.message);
  }
});

// ==========================================
// УСТАНОВКА WEBHOOK
// ==========================================

router.post(
  '/set-webhook',
  telegramAuth,
  adminOnly,
  async (req, res, next) => {
    try {
      if (!config.appUrl) {
        return res.status(400).json({
          ok: false,
          error: 'Сначала задайте APP_URL в Render.'
        });
      }

      if (!config.webhookSecret) {
        return res.status(400).json({
          ok: false,
          error: 'Не задан WEBHOOK_SECRET в Render.'
        });
      }

      const url = `${config.appUrl}/telegram/webhook`;

      await telegramCall('setWebhook', {
        url,
        secret_token: config.telegramWebhookSecret,
        allowed_updates: ['message'],
        drop_pending_updates: false
      });

      res.json({
        ok: true,
        message: 'Webhook установлен.',
        url
      });

    } catch (error) {
      next(error);
    }
  }
);

// ==========================================
// ИНФОРМАЦИЯ О WEBHOOK
// ==========================================

router.get(
  '/webhook-info',
  telegramAuth,
  adminOnly,
  async (req, res, next) => {
    try {
      const info = await telegramCall(
        'getWebhookInfo',
        {}
      );

      res.json({
        ok: true,
        webhook: {
          url: info.url,
          has_custom_certificate: info.has_custom_certificate,
          pending_update_count: info.pending_update_count,
          last_error_date: info.last_error_date,
          last_error_message: info.last_error_message
        }
      });

    } catch (error) {
      next(error);
    }
  }
);

module.exports = router;
