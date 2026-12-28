const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const { requirePool } = require('../db');
const mega = require('../mega');
const { telegramCall } = require('../telegram');

// Загрузка видео в MEGA кусками: возобновляемая, с проверкой смещения и очисткой «зависших» сессий.
const CHUNK_SIZE = 8 * 1024 * 1024;
const IDLE_MS = 20 * 60 * 1000;
const MAX_ACTIVE = 3;
const EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv'];
const sessions = new Map();

function destroySession(session, reason) {
  sessions.delete(session.id);
  try { session.stream.destroy(new Error(reason || 'Загрузка отменена.')); } catch (_) { /* уже закрыт */ }
}

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.touchedAt > IDLE_MS) destroySession(s, 'Сессия загрузки истекла.');
  }
}, 60 * 1000).unref();

function fail(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  Object.assign(e, extra || {});
  return e;
}

function writeChunk(session, buffer) {
  return new Promise((resolve, reject) => {
    const { stream } = session;
    if (session.error) return reject(session.error);
    const onError = error => { cleanup(); reject(error); };
    const cleanup = () => { stream.off('error', onError); stream.off('drain', onDrain); };
    const onDrain = () => { cleanup(); resolve(); };
    stream.once('error', onError);
    const ok = stream.write(buffer, error => { if (error) { cleanup(); reject(error); } });
    if (ok) { cleanup(); resolve(); } else stream.once('drain', onDrain);
  });
}

module.exports = ({ ensureCategory, asPositiveInt, normalizeHttpsUrl }) => {
  const router = express.Router();
  const isAdmin = req => config.adminIds.has(String(req.user.telegram_id));

  function ownSession(req) {
    const session = sessions.get(String(req.params.id));
    if (!session || session.userId !== String(req.user.id)) {
      throw fail(404, 'Сессия загрузки не найдена. Начните загрузку заново.');
    }
    session.touchedAt = Date.now();
    return session;
  }

  router.post('/init', async (req, res, next) => {
    try {
      const body = req.body || {};
      const mode = body.mode === 'admin' ? 'admin' : 'submission';
      if (mode === 'admin' && !isAdmin(req)) throw fail(403, 'Доступ только для администратора.');
      if (!mega.isAccountConfigured()) throw fail(503, 'MEGA не подключена: добавьте MEGA_EMAIL и MEGA_PASSWORD в Render → Environment.');

      const maxBytes = mode === 'admin' ? config.maxAdminVideoBytes : config.maxUserVideoBytes;
      const size = Number(body.size);
      if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) {
        throw fail(413, `Размер файла должен быть от 1 байта до ${Math.round(maxBytes / 1024 ** 3)} ГБ.`);
      }
      const filename = String(body.filename || 'video.mp4').slice(0, 180);
      const ext = filename.toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1] || '';
      if (!EXTENSIONS.includes(ext)) throw fail(400, 'Поддерживаются MP4, M4V, MOV, WEBM, MKV, AVI и OGV.');
      const title = String(body.title || '').trim().slice(0, 255);
      if (!title) throw fail(400, 'Введите название видео.');
      const coverUrl = body.cover_url ? normalizeHttpsUrl(body.cover_url) : null;
      if (body.cover_url && !coverUrl) throw fail(400, 'Обложка должна быть HTTPS-ссылкой.');
      const categoryId = body.category_id ? asPositiveInt(body.category_id) : null;
      if (body.category_id && !categoryId) throw fail(400, 'Неверный ID жанра.');
      await ensureCategory(requirePool(), categoryId);

      // Докачка: та же загрузка того же файла тем же пользователем.
      const fingerprint = String(body.fingerprint || '').slice(0, 300);
      const userId = String(req.user.id);
      for (const s of sessions.values()) {
        if (s.userId !== userId) continue;
        if (fingerprint && s.fingerprint === fingerprint && !s.error && !s.finishing) {
          s.touchedAt = Date.now();
          return res.json({ ok: true, uploadId: s.id, received: s.received, chunkSize: CHUNK_SIZE, resumed: true });
        }
        destroySession(s, 'Начата новая загрузка.');
      }
      if (sessions.size >= MAX_ACTIVE) throw fail(429, 'Сервер сейчас принимает другие видео. Повторите через несколько минут.');

      const free = await mega.getFreeSpace();
      if (free !== null && size > free) throw fail(507, 'В MEGA-аккаунте не хватает свободного места для этого файла.');

      const { stream, complete } = await mega.openUpload(filename, size);
      const session = {
        id: crypto.randomBytes(16).toString('hex'), userId, mode, fingerprint, size, received: 0,
        stream, complete, busy: false, finishing: false, error: null, touchedAt: Date.now(),
        meta: {
          title, categoryId, coverUrl, filename,
          description: String(body.description || '').trim().slice(0, 3000),
          duration: Math.max(0, Math.min(86400, Math.round(Number(body.duration_seconds) || 0))),
          cover: parseCover(body.cover_data)
        }
      };
      stream.on('error', error => { session.error = error; });
      sessions.set(session.id, session);
      res.status(201).json({ ok: true, uploadId: session.id, received: 0, chunkSize: CHUNK_SIZE });
    } catch (error) { next(error); }
  });

  router.put('/:id/chunk', express.raw({ type: () => true, limit: CHUNK_SIZE + 1024 }), async (req, res, next) => {
    let session;
    try {
      session = ownSession(req);
      const offset = Number(req.query.offset);
      const chunk = req.body;
      if (!Buffer.isBuffer(chunk) || !chunk.length || !Number.isSafeInteger(offset) || offset < 0) throw fail(400, 'Пустой или неверный фрагмент.');
      if (session.error) throw fail(502, `Ошибка MEGA: ${session.error.message}`);
      if (offset + chunk.length <= session.received) return res.json({ ok: true, received: session.received }); // повтор уже принятого
      if (offset !== session.received) throw fail(409, 'Смещение не совпадает.', { received: session.received });
      if (session.received + chunk.length > session.size) throw fail(400, 'Фрагмент выходит за размер файла.');
      if (session.busy) throw fail(409, 'Предыдущий фрагмент ещё записывается.', { received: session.received });
      session.busy = true;
      try {
        await writeChunk(session, chunk);
        session.received += chunk.length;
      } finally { session.busy = false; }
      res.json({ ok: true, received: session.received });
    } catch (error) {
      if (session && error.status !== 409 && error.status !== 400 && error.status !== 404) {
        destroySession(session, error.message);
        error.status = 502;
        error.message = `MEGA прервала загрузку: ${error.message}`;
      }
      next(error);
    }
  });

  router.post('/:id/finish', async (req, res, next) => {
    let session;
    try {
      session = ownSession(req);
      if (session.finishing) throw fail(409, 'Загрузка уже завершается.');
      if (session.received !== session.size) throw fail(409, 'Файл передан не полностью.', { received: session.received });
      session.finishing = true;
      session.stream.end();
      const uploaded = await session.complete;
      mega.invalidateSpaceCache();
      const m = session.meta;
      const published = session.mode === 'admin';
      const db = requirePool();
      const q = await db.query(
        `INSERT INTO videos(uploader_id,category_id,title,description,cover_url,cover_data,duration_seconds,file_size,mega_node_id,mega_name,mega_source,status,published_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'account',$11,${published ? 'NOW()' : 'NULL'})
         RETURNING id,title,status,created_at`,
        [req.user.id, m.categoryId, m.title, m.description, m.coverUrl, m.cover, m.duration, uploaded.size, uploaded.nodeId, uploaded.name, published ? 'published' : 'pending']
      );
      const video = q.rows[0];
      if (m.cover && !m.coverUrl) await db.query('UPDATE videos SET cover_url=$2 WHERE id=$1', [video.id, `/cover/${video.id}`]);
      sessions.delete(session.id);
      if (!published) notifyAdmins(req.user, video).catch(() => {});
      res.status(201).json({ ok: true, video, message: published ? 'Видео загружено в MEGA и добавлено в каталог.' : 'Видео загружено и отправлено администратору на проверку.' });
    } catch (error) {
      if (session && error.status !== 409) destroySession(session, error.message);
      next(error);
    }
  });

  router.delete('/:id', (req, res, next) => {
    try { destroySession(ownSession(req), 'Загрузка отменена.'); res.json({ ok: true }); }
    catch (error) { next(error); }
  });

  return router;
};

// data:image/jpeg;base64,... → Buffer (не более 300 КБ, проверка сигнатуры JPEG)
function parseCover(value) {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(value || ''));
  if (!match || match[1].length > 400000) return null;
  const buffer = Buffer.from(match[1], 'base64');
  return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 ? buffer : null;
}

async function notifyAdmins(user, video) {
  const who = user.username ? `@${user.username}` : (user.first_name || `ID ${user.telegram_id}`);
  for (const adminId of config.adminIds) {
    await telegramCall('sendMessage', { chat_id: adminId, text: `🎬 Новая заявка #${video.id}: «${video.title}» от ${who}. Откройте Видеотеку → Админка → Заявки.` }).catch(() => {});
  }
}
