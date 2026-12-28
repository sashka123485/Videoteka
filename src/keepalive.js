const config = require('./config');

// Render Free усыпляет сервис после 15 минут без входящих запросов.
// Пинг публичного URL идёт через прокси Render и считается входящим трафиком.
// Работает, пока сервис бодр; после деплоя/рестарта стартует снова сам.
// Для надёжности дополнительно настройте внешний монитор (UptimeRobot / cron-job.org)
// на https://ВАШ-URL/health/live каждые 5 минут — он же разбудит сервис после сбоя.
function startKeepAlive() {
  if (config.nodeEnv !== 'production' || !config.appUrl || !config.keepAlive) return null;
  const url = `${config.appUrl}/health/live`;
  const everyMs = Math.max(60, config.keepAliveIntervalSeconds) * 1000;
  const ping = async () => {
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'videoteka-keepalive' }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) console.warn('[keepalive] status', res.status);
    } catch (error) { console.warn('[keepalive] failed:', error.message); }
  };
  const timer = setInterval(ping, everyMs);
  timer.unref();
  console.log(`[keepalive] pinging ${url} every ${everyMs / 1000}s`);
  return timer;
}

module.exports = { startKeepAlive };
