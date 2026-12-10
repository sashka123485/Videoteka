const express = require('express');
const config = require('../config');
const { pool, transaction } = require('../db');
const { registerTelegramUser, attachReferral } = require('../users');
const { telegramAuth, adminOnly } = require('../auth');
const { telegramCall } = require('../telegram');

const router = express.Router();

router.post('/webhook', async (req, res) => {
  if (config.webhookSecret && req.get('x-telegram-bot-api-secret-token') !== config.telegramWebhookSecret) {
    return res.sendStatus(403);
  }
  res.sendStatus(200);
  try {
    const message = req.body && (req.body.message || req.body.edited_message);
    if (!message || !message.chat || !message.from || !message.text) return;
    const text = message.text.trim();
    if (/^\/start(?:@\w+)?(?:\s|$)/.test(text)) {
      const payload = text.split(/\s+/, 2)[1] || '';
      if (pool) {
        try {
          await transaction(async client => {
            const user = await registerTelegramUser(client, message.from);
            const refMatch = /^ref_(\d+)$/.exec(payload);
            if (refMatch) await attachReferral(client, user.id, refMatch[1]);
          });
        } catch (dbError) { console.error('[telegram start registration]', dbError.message); }
      }
      const keyboard = config.appUrl ? {
        keyboard:[[ { text:'🎬 Открыть Видеотеку', web_app:{url:config.appUrl} } ]],
        resize_keyboard:true,
        is_persistent:true
      } : undefined;
      const firstName = String(message.from.first_name || 'друг').slice(0,80);
      await telegramCall('sendMessage', {
        chat_id:message.chat.id,
        text:`Привет, ${firstName}! Добро пожаловать в «Видеотеку» 🍬\n\nОткрой каталог кнопкой ниже.`,
        ...(keyboard ? {reply_markup:keyboard} : {})
      });
    } else if (/^\/myid(?:@\w+)?$/.test(text) || /^\/id(?:@\w+)?$/.test(text)) {
      await telegramCall('sendMessage',{chat_id:message.chat.id,text:`Ваш Telegram ID: ${message.from.id}\nДобавьте это число в Render → Environment → ADMIN_TG_IDS.`});
    } else if (/^\/help(?:@\w+)?$/.test(text)) {
      await telegramCall('sendMessage',{chat_id:message.chat.id,text:'Нажмите кнопку «Открыть Видеотеку», чтобы перейти в каталог. Чтобы узнать свой ID, отправьте /myid.'});
    }
  } catch (error) {
    console.error('[telegram webhook]', error.message);
  }
});

router.post('/set-webhook', telegramAuth, adminOnly, async (req,res,next) => {
  try {
    if (!config.appUrl) return res.status(400).json({ok:false,error:'Сначала задайте APP_URL в Render.'});
    if (!config.webhookSecret) return res.status(400).json({ok:false,error:'Не задан WEBHOOK_SECRET в Render.'});
    const url = `${config.appUrl}/telegram/webhook`;
    await telegramCall('setWebhook', {
      url,
      secret_token:config.telegramWebhookSecret,
      allowed_updates:['message'],
      drop_pending_updates:false
    });
    res.json({ok:true,message:'Webhook установлен.',url});
  } catch(error) { next(error); }
});

router.get('/webhook-info', telegramAuth, adminOnly, async (req,res,next) => {
  try {
    const info = await telegramCall('getWebhookInfo',{});
    res.json({ok:true,webhook:{url:info.url,has_custom_certificate:info.has_custom_certificate,pending_update_count:info.pending_update_count,last_error_date:info.last_error_date,last_error_message:info.last_error_message}});
  } catch(error) { next(error); }
});

module.exports = router;
