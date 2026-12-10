
const crypto = require('crypto');

/**
 * Проверка авторизации Telegram Mini App.
 */
function verifyTelegramInitData(initData, botToken, maxAgeSeconds = 86400) {
  if (
    typeof initData !== 'string' ||
    !initData ||
    typeof botToken !== 'string' ||
    !botToken
  ) {
    return null;
  }

  let params;

  try {
    params = new URLSearchParams(initData);
  } catch {
    return null;
  }

  const suppliedHash = params.get('hash');

  if (!suppliedHash || !/^[a-f0-9]{64}$/i.test(suppliedHash)) {
    return null;
  }

  // Для HMAC-проверки удаляем только hash.
  // signature остаётся среди проверяемых параметров.
  params.delete('hash');

  const checkString = [...params.entries()]
    .sort(([a], [b]) => {
      if (a < b) return -1;
      if (a > b) return 1;
      return 0;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  // Создаём секретный ключ Telegram.
  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();

  // Рассчитываем контрольную подпись.
  const calculatedHash = crypto
    .createHmac('sha256', secretKey)
    .update(checkString)
    .digest();

  const receivedHash = Buffer.from(suppliedHash, 'hex');

  if (
    receivedHash.length !== calculatedHash.length ||
    !crypto.timingSafeEqual(receivedHash, calculatedHash)
  ) {
    return null;
  }

  // Проверяем время авторизации.
  const authDate = Number(params.get('auth_date'));
  const now = Math.floor(Date.now() / 1000);

  if (
    !Number.isSafeInteger(authDate) ||
    authDate <= 0 ||
    authDate > now + 60 ||
    now - authDate > maxAgeSeconds
  ) {
    return null;
  }

  // Получаем пользователя Telegram.
  try {
    const userRaw = params.get('user');

    if (!userRaw) return null;

    const user = JSON.parse(userRaw);

    if (
      !user ||
      !/^\d+$/.test(String(user.id || ''))
    ) {
      return null;
    }

    return user;
  } catch {
    return null;
  }
}

/**
 * Обработка HTTP Range для видео.
 */
function parseByteRange(header, size) {
  if (!header) return null;

  if (!Number.isSafeInteger(size) || size <= 0) {
    return { invalid: true };
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());

  if (!match || (!match[1] && !match[2])) {
    return { invalid: true };
  }

  let start;
  let end;

  if (!match[1]) {
    const suffix = Number(match[2]);

    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { invalid: true };
    }

    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    start >= size
  ) {
    return { invalid: true };
  }

  return {
    start,
    end: Math.min(end, size - 1)
  };
}

/**
 * Проверка разрешённых ссылок MEGA.
 */
function isAllowedMegaUrl(value) {
  try {
    const url = new URL(value);

    return (
      url.protocol === 'https:' &&
      [
        'mega.nz',
        'www.mega.nz',
        'mega.co.nz',
        'www.mega.co.nz'
      ].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

module.exports = {
  verifyTelegramInitData,
  parseByteRange,
  isAllowedMegaUrl
};
