const config = require('./config');

async function telegramCall(method, body) {
  if (!config.botToken) throw new Error('BOT_TOKEN не задан в Render.');
  const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body)
  });
  const payload = await response.json();
  if (!payload.ok) throw new Error(payload.description || 'Telegram API вернул ошибку.');
  return payload.result;
}

async function installWebhook() {
  if (!config.botToken || !config.appUrl || !config.webhookSecret) {
    return { skipped:true, reason:'BOT_TOKEN, APP_URL или WEBHOOK_SECRET не заполнены.' };
  }
  const url=`${config.appUrl}/telegram/webhook`;
  await telegramCall('setWebhook',{
    url,
    secret_token:config.telegramWebhookSecret,
    allowed_updates:['message'],
    drop_pending_updates:false
  });
  return { skipped:false, url };
}

module.exports={telegramCall,installWebhook};
