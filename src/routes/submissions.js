const express = require('express');
const config = require('../config');
const { requirePool } = require('../db');
const { telegramAuth } = require('../auth');
const mega = require('../mega');

const router = express.Router();

router.use(telegramAuth);

const USER_MAX_VIDEO_BYTES = 1 * 1024 * 1024 * 1024;

const ALLOWED_EXTENSIONS = new Set([
  'mp4',
  'm4v',
  'mov',
  'webm',
  'mkv',
  'avi',
  'ogv'
]);

function positiveInt(value) {
  const number = Number(value);

  return Number.isSafeInteger(number) && number > 0
    ? number
    : null;
}

function safeHttpsUrl(value) {
  if (!value) return null;

  try {
    const url = new URL(String(value));

    return url.protocol === 'https:'
      ? url.href.slice(0, 1000)
      : null;
  } catch {
    return null;
  }
}

function getExtension(filename) {
  return String(filename || '')
    .toLowerCase()
    .match(/\.([a-z0-9]{2,5})$/)?.[1] || '';
}

// Мои отправленные видео
router.get('/', async (req, res, next) => {
  try {
    const result = await requirePool().query(
      `SELECT
         v.id,
         v.title,
         v.description,
         v.status,
         v.file_size,
         v.created_at,
         c.title AS category_title
       FROM videos v
       LEFT JOIN categories c ON c.id = v.category_id
       WHERE v.uploader_id = $1
       ORDER BY v.created_at DESC
       LIMIT 100`,
      [req.user.id]
    );

    res.json({
      ok: true,
      videos: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// Отправка видео на модерацию
router.post('/upload', async (req, res, next) => {
  try {
    const size = Number(req.get('content-length'));

    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > USER_MAX_VIDEO_BYTES
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Видео должно быть размером не больше 1 ГБ.'
      });
    }

    let metadata;

    try {
      metadata = JSON.parse(
        decodeURIComponent(
          req.get('x-video-metadata') || ''
        )
      );
    } catch {
      return res.status(400).json({
        ok: false,
        error: 'Не удалось прочитать данные видео.'
      });
    }

    const title = String(metadata.title || '')
      .trim()
      .slice(0, 255);

    const description = String(metadata.description || '')
      .trim()
      .slice(0, 3000);

    const filename = String(metadata.filename || 'video.mp4')
      .replace(/[\x00-\x1f\\/:*?"<>|]/g, '_')
      .slice(0, 180);

    const extension = getExtension(filename);

    if (!title) {
      return res.status(400).json({
        ok: false,
        error: 'Введите название видео.'
      });
    }

    if (!ALLOWED_EXTENSIONS.has(extension)) {
      return res.status(400).json({
        ok: false,
        error: 'Поддерживаются MP4, M4V, MOV, WEBM, MKV, AVI и OGV.'
      });
    }

    const categoryId = metadata.category_id
      ? positiveInt(metadata.category_id)
      : null;

    if (metadata.category_id && !categoryId) {
      return res.status(400).json({
        ok: false,
        error: 'Выбрана неправильная категория.'
      });
    }

    const coverUrl = metadata.cover_url
      ? safeHttpsUrl(metadata.cover_url)
      : null;

    if (metadata.cover_url && !coverUrl) {
      return res.status(400).json({
        ok: false,
        error: 'Ссылка на обложку должна быть HTTPS.'
      });
    }

    const duration = Math.max(
      0,
      Math.min(
        86400,
        Number(metadata.duration_seconds) || 0
      )
    );

    const db = requirePool();

    if (categoryId) {
      const category = await db.query(
        `SELECT id
         FROM categories
         WHERE id = $1 AND is_active = true`,
        [categoryId]
      );

      if (!category.rowCount) {
        return res.status(400).json({
          ok: false,
          error: 'Выбранная категория не найдена.'
        });
      }
    }

    // Передаём файл потоком в MEGA.
    const uploaded = await mega.uploadReadableStream(
      req,
      filename,
      size
    );

    try {
      const result = await db.query(
        `INSERT INTO videos(
           uploader_id,
           category_id,
           title,
           description,
           cover_url,
           duration_seconds,
           file_size,
           mega_node_id,
           mega_name,
           mega_source,
           status,
           published_at
         )
         VALUES(
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           'account',
           'pending',
           NULL
         )
         RETURNING id, title, status, created_at`,
        [
          req.user.id,
          categoryId,
          title,
          description,
          coverUrl,
          duration,
          uploaded.size,
          uploaded.nodeId,
          uploaded.name
        ]
      );

      return res.json({
        ok: true,
        video: result.rows[0],
        message: 'Видео отправлено администратору на проверку.'
      });
    } catch (error) {
      console.error(
        '[submission] Не удалось сохранить видео в базе:',
        error
      );

      throw error;
    }
  } catch (error) {
    next(error);
  }
});

module.exports = router;
