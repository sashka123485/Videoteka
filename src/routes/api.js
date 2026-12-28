
const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const { pool, requirePool, transaction } = require('../db');
const { telegramAuth, adminOnly } = require('../auth');
const { attachReferral } = require('../users');
const { isAllowedMegaUrl } = require('../security');
const mega = require('../mega');

const router = express.Router();
router.use(telegramAuth);

// ==========================================
// ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
// ==========================================

function asPositiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function normalizeHttpsUrl(value) {
  if (!value) return null;
  // Автообложка, сгенерированная из кадра видео и хранящаяся в БД.
  if (/^\/cover\/\d+$/.test(String(value))) return String(value);

  try {
    const url = new URL(String(value));
    return url.protocol === 'https:'
      ? url.href.slice(0, 1000)
      : null;
  } catch {
    return null;
  }
}

async function ensureCategory(db, categoryId) {
  if (!categoryId) return;

  const q = await db.query(
    'SELECT id FROM categories WHERE id=$1 AND is_active=true',
    [categoryId]
  );

  if (!q.rowCount) {
    const e = new Error(
      'Выбранная категория не найдена или скрыта.'
    );
    e.status = 400;
    throw e;
  }
}

function referralLink(telegramId) {
  if (!config.botUsername) return null;

  return `https://t.me/${config.botUsername}?start=ref_${telegramId}`;
}

function hasField(object, field) {
  return Object.prototype.hasOwnProperty.call(object || {}, field);
}

// ==========================================
// BOOTSTRAP
// ==========================================

router.get('/bootstrap', async (req, res, next) => {
  try {
    const db = requirePool();

    const [cats, stats, catalogStats] = await Promise.all([
      db.query(
        `SELECT
           c.id,
           c.parent_id,
           c.title,
           c.cover_url,
           c.sort_order,
           COALESCE(category_stats.video_count, 0)::int AS video_count

         FROM categories c

         LEFT JOIN LATERAL (
           WITH RECURSIVE category_tree(id) AS (
             SELECT c.id

             UNION

             SELECT child.id
             FROM categories child
             JOIN category_tree tree
               ON child.parent_id = tree.id
             WHERE child.is_active = true
           )

           SELECT COUNT(*)::int AS video_count
           FROM videos v
           WHERE v.status = 'published'
             AND v.category_id IN (
               SELECT id FROM category_tree
             )
         ) category_stats ON true

         WHERE c.is_active = true
         ORDER BY c.sort_order, c.title`
      ),

      db.query(
        `SELECT
           COUNT(*)::int AS invited,
           COUNT(*) FILTER (WHERE rewarded)::int AS rewarded
         FROM referrals
         WHERE inviter_id = $1`,
        [req.user.id]
      ),

      db.query(
        `SELECT
           COUNT(*)::int AS videos,
           COALESCE(SUM(file_size), 0)::bigint AS bytes
         FROM videos
         WHERE status = 'published'`
      )
    ]);

    res.json({
      ok: true,

      user: req.user,

      isAdmin: config.adminIds.has(
        String(req.user.telegram_id)
      ),

      categories: cats.rows,

      catalogStats: catalogStats.rows[0] || {
        videos: 0,
        bytes: 0
      },

      referral: {
        link: referralLink(req.user.telegram_id),
        ...(stats.rows[0] || {
          invited: 0,
          rewarded: 0
        })
      },

      rules: {
        videoPrice: config.videoPrice,
        bonusAmount: config.bonusAmount,
        bonusIntervalSeconds: config.bonusIntervalSeconds,
        referralReward: config.referralReward
      }
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// СПИСОК ВИДЕО
// ==========================================

router.get('/videos', async (req, res, next) => {
  try {
    const db = requirePool();

    const sortMap = {
      new: 'v.created_at DESC',
      popular: 'v.views DESC,v.purchase_count DESC',
      long: 'v.duration_seconds DESC',
      short: 'v.duration_seconds ASC',
      purchases: 'v.purchase_count DESC,v.created_at DESC'
    };

    const sort = sortMap[req.query.sort] || sortMap.new;

    const params = [req.user.id];

    let categoryFilter = '';
    let searchFilter = '';
    let extraFilter = '';

    // Категории вместе с вложенными подкатегориями

    const categoryId = asPositiveInt(req.query.category_id);

    if (categoryId) {
      params.push(categoryId);

      categoryFilter = `
        AND v.category_id IN (
          WITH RECURSIVE tree(id) AS (
            SELECT id
            FROM categories
            WHERE id = $2
              AND is_active = true

            UNION

            SELECT c.id
            FROM categories c
            JOIN tree t ON c.parent_id = t.id
            WHERE c.is_active = true
          )

          SELECT id FROM tree
        )
      `;
    }

    // Поиск по названию, описанию и категории

    const search = String(req.query.search || '')
      .trim()
      .slice(0, 100);

    if (search) {
      params.push(`%${search}%`);

      const searchParam = `$${params.length}`;

      searchFilter = `
        AND (
          v.title ILIKE ${searchParam}
          OR v.description ILIKE ${searchParam}
          OR COALESCE(c.title, '') ILIKE ${searchParam}
        )
      `;
    }

    // Избранное

    if (req.query.collection === 'favorites') {
      extraFilter = `
        AND EXISTS (
          SELECT 1
          FROM favorites f
          WHERE f.user_id = $1
            AND f.video_id = v.id
        )
      `;
    }

    // Купленные видео и собственные видео

    if (req.query.collection === 'purchases') {
      extraFilter = `
        AND (
          EXISTS (
            SELECT 1
            FROM purchases p
            WHERE p.buyer_id = $1
              AND p.video_id = v.id
          )
          OR v.uploader_id = $1
        )
      `;
    }

    const result = await db.query(
      `SELECT
         v.id,
         v.title,
         v.description,
         v.cover_url,
         v.duration_seconds,
         v.file_size,
         v.views,
         v.purchase_count,
         v.created_at,
         v.status,

         c.title AS category_title,
         c.id AS category_id,

         (
           EXISTS (
             SELECT 1
             FROM purchases p
             WHERE p.buyer_id = $1
               AND p.video_id = v.id
           )
           OR v.uploader_id = $1
         ) AS is_owned,

         EXISTS (
           SELECT 1
           FROM favorites f
           WHERE f.user_id = $1
             AND f.video_id = v.id
         ) AS is_favorite,

         EXISTS (
           SELECT 1
           FROM likes l
           WHERE l.user_id = $1
             AND l.video_id = v.id
         ) AS is_liked

       FROM videos v

       LEFT JOIN categories c
         ON c.id = v.category_id

       WHERE v.status = 'published'
       ${categoryFilter}
       ${searchFilter}
       ${extraFilter}

       ORDER BY ${sort}
       LIMIT 100`,
      params
    );

    res.json({
      ok: true,
      videos: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// ОДНО ВИДЕО
// ==========================================

router.get('/videos/:id', async (req, res, next) => {
  try {
    const id = asPositiveInt(req.params.id);

    if (!id) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID видео.'
      });
    }

    const db = requirePool();

    const q = await db.query(
      `SELECT
         v.id,
         v.title,
         v.description,
         v.cover_url,
         v.duration_seconds,
         v.file_size,
         v.views,
         v.purchase_count,
         v.status,

         c.title AS category_title,

         (
           EXISTS (
             SELECT 1
             FROM purchases p
             WHERE p.buyer_id = $1
               AND p.video_id = v.id
           )
           OR v.uploader_id = $2
         ) AS is_owned,

         EXISTS (
           SELECT 1
           FROM favorites f
           WHERE f.user_id = $1
             AND f.video_id = v.id
         ) AS is_favorite,

         EXISTS (
           SELECT 1
           FROM likes l
           WHERE l.user_id = $1
             AND l.video_id = v.id
         ) AS is_liked

       FROM videos v

       LEFT JOIN categories c
         ON c.id = v.category_id

       WHERE v.id = $3
         AND (
           v.status = 'published'
           OR v.uploader_id = $2
         )`,
      [req.user.id, req.user.id, id]
    );

    if (!q.rowCount) {
      return res.status(404).json({
        ok: false,
        error: 'Видео не найдено.'
      });
    }

    res.json({
      ok: true,
      video: q.rows[0]
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// БОНУС
// ==========================================

router.post('/bonus', async (req, res, next) => {
  try {
    const result = await transaction(async client => {
      await client.query(
        'SELECT id FROM users WHERE id=$1 FOR UPDATE',
        [req.user.id]
      );

      const last = await client.query(
        `SELECT claimed_at
         FROM bonus_claims
         WHERE user_id = $1
         ORDER BY claimed_at DESC
         LIMIT 1`,
        [req.user.id]
      );

      if (last.rowCount) {
        const elapsed = Math.floor(
          (Date.now() -
            new Date(last.rows[0].claimed_at).getTime()) / 1000
        );

        const secondsLeft =
          config.bonusIntervalSeconds - elapsed;

        if (secondsLeft > 0) {
          const e = new Error('Бонус пока недоступен.');
          e.status = 429;
          e.seconds_left = secondsLeft;
          throw e;
        }
      }

      await client.query(
        'INSERT INTO bonus_claims(user_id) VALUES($1)',
        [req.user.id]
      );

      await client.query(
        `UPDATE users
         SET balance=balance+$2,
             updated_at=NOW()
         WHERE id=$1`,
        [req.user.id, config.bonusAmount]
      );

      await client.query(
        `INSERT INTO transactions(
           user_id,amount,reason,details
         )
         VALUES($1,$2,'bonus',$3)`,
        [
          req.user.id,
          config.bonusAmount,
          'Бонус за активность'
        ]
      );

      const balance = await client.query(
        'SELECT balance FROM users WHERE id=$1',
        [req.user.id]
      );

      return {
        balance: balance.rows[0].balance
      };
    });

    res.json({
      ok: true,
      added: config.bonusAmount,
      balance: result.balance
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// ПРОСМОТР ВИДЕО
// ==========================================

router.post('/videos/:id/view', async (req, res, next) => {
  try {
    const videoId = asPositiveInt(req.params.id);

    if (!videoId) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID видео.'
      });
    }

    await transaction(async client => {
      await client.query(
        'SELECT id FROM users WHERE id=$1 FOR UPDATE',
        [req.user.id]
      );

      const exists = await client.query(
        `SELECT id
         FROM videos
         WHERE id=$1
           AND status='published'`,
        [videoId]
      );

      if (!exists.rowCount) {
        const e = new Error('Видео не найдено.');
        e.status = 404;
        throw e;
      }

      await client.query(
        `DELETE FROM video_views
         WHERE user_id=$1
           AND viewed_at < NOW() - INTERVAL '90 days'`,
        [req.user.id]
      );

      const recent = await client.query(
        `SELECT id
         FROM video_views
         WHERE user_id=$1
           AND video_id=$2
           AND viewed_at > NOW() - INTERVAL '30 minutes'
         ORDER BY viewed_at DESC
         LIMIT 1`,
        [req.user.id, videoId]
      );

      if (recent.rowCount) {
        await client.query(
          'UPDATE video_views SET viewed_at=NOW() WHERE id=$1',
          [recent.rows[0].id]
        );
      } else {
        await client.query(
          'UPDATE videos SET views=views+1 WHERE id=$1',
          [videoId]
        );

        await client.query(
          `INSERT INTO video_views(user_id,video_id)
           VALUES($1,$2)`,
          [req.user.id, videoId]
        );
      }
    });

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// ПОКУПКА ВИДЕО
// ==========================================

router.post('/videos/:id/purchase', async (req, res, next) => {
  try {
    const videoId = asPositiveInt(req.params.id);

    if (!videoId) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID видео.'
      });
    }

    const result = await transaction(async client => {
      const buyerQ = await client.query(
        `SELECT id,balance
         FROM users
         WHERE id=$1
         FOR UPDATE`,
        [req.user.id]
      );

      const videoQ = await client.query(
        `SELECT id,uploader_id,status
         FROM videos
         WHERE id=$1
         FOR UPDATE`,
        [videoId]
      );

      if (
        !videoQ.rowCount ||
        videoQ.rows[0].status !== 'published'
      ) {
        const e = new Error('Видео не найдено.');
        e.status = 404;
        throw e;
      }

      const video = videoQ.rows[0];

      if (String(video.uploader_id) === String(req.user.id)) {
        const e = new Error(
          'Это ваше видео — оно доступно бесплатно.'
        );
        e.status = 400;
        throw e;
      }

      const already = await client.query(
        `SELECT id
         FROM purchases
         WHERE buyer_id=$1
           AND video_id=$2`,
        [req.user.id, videoId]
      );

      if (already.rowCount) {
        const e = new Error('Это видео уже куплено.');
        e.status = 409;
        throw e;
      }

      if (
        Number(buyerQ.rows[0].balance) <
        config.videoPrice
      ) {
        const e = new Error(
          'Недостаточно конфеток. Получите бонус или пригласите друга.'
        );
        e.status = 400;
        throw e;
      }

      await client.query(
        `UPDATE users
         SET balance=balance-$2,
             updated_at=NOW()
         WHERE id=$1`,
        [req.user.id, config.videoPrice]
      );

      await client.query(
        `UPDATE users
         SET balance=balance+$2,
             updated_at=NOW()
         WHERE id=$1`,
        [video.uploader_id, config.videoPrice]
      );

      await client.query(
        `INSERT INTO purchases(
           video_id,buyer_id,author_id,price
         )
         VALUES($1,$2,$3,$4)`,
        [
          videoId,
          req.user.id,
          video.uploader_id,
          config.videoPrice
        ]
      );

      await client.query(
        `UPDATE videos
         SET purchase_count=purchase_count+1
         WHERE id=$1`,
        [videoId]
      );

      await client.query(
        `INSERT INTO transactions(
           user_id,amount,reason,details
         )
         VALUES
           ($1,$2,'purchase',$3),
           ($4,-$2,'sale',$3)`,
        [
          req.user.id,
          -config.videoPrice,
          `Видео #${videoId}`,
          video.uploader_id
        ]
      );

      const referral = await client.query(
        `UPDATE referrals
         SET rewarded=true,
             rewarded_at=NOW()
         WHERE invited_id=$1
           AND rewarded=false
         RETURNING inviter_id`,
        [req.user.id]
      );

      if (referral.rowCount) {
        const inviterId = referral.rows[0].inviter_id;

        await client.query(
          `UPDATE users
           SET balance=balance+$2,
               updated_at=NOW()
           WHERE id=$1`,
          [inviterId, config.referralReward]
        );

        await client.query(
          `INSERT INTO transactions(
             user_id,amount,reason,details
           )
           VALUES($1,$2,'referral',$3)`,
          [
            inviterId,
            config.referralReward,
            'Награда за приглашённого пользователя'
          ]
        );
      }

      const balance = await client.query(
        'SELECT balance FROM users WHERE id=$1',
        [req.user.id]
      );

      return {
        balance: balance.rows[0].balance,
        referralRewarded: referral.rowCount > 0
      };
    });

    res.json({
      ok: true,
      message: 'Покупка прошла успешно.',
      balance: result.balance,
      referralRewarded: result.referralRewarded
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// ЛАЙКИ И ИЗБРАННОЕ
// ==========================================

for (const kind of ['favorite', 'like']) {
  router.post(`/videos/:id/${kind}`, async (req, res, next) => {
    try {
      const videoId = asPositiveInt(req.params.id);

      if (!videoId) {
        return res.status(400).json({
          ok: false,
          error: 'Неверный ID видео.'
        });
      }

      const table = kind === 'favorite'
        ? 'favorites'
        : 'likes';

      const active = await transaction(async client => {
        await client.query(
          'SELECT id FROM users WHERE id=$1 FOR UPDATE',
          [req.user.id]
        );

        const video = await client.query(
          `SELECT id
           FROM videos
           WHERE id=$1
             AND status='published'`,
          [videoId]
        );

        if (!video.rowCount) {
          const e = new Error('Видео не найдено.');
          e.status = 404;
          throw e;
        }

        const exists = await client.query(
          `SELECT 1
           FROM ${table}
           WHERE user_id=$1
             AND video_id=$2`,
          [req.user.id, videoId]
        );

        if (exists.rowCount) {
          await client.query(
            `DELETE FROM ${table}
             WHERE user_id=$1
               AND video_id=$2`,
            [req.user.id, videoId]
          );

          return false;
        }

        await client.query(
          `INSERT INTO ${table}(user_id,video_id)
           VALUES($1,$2)
           ON CONFLICT DO NOTHING`,
          [req.user.id, videoId]
        );

        return true;
      });

      res.json({
        ok: true,
        active
      });
    } catch (error) {
      next(error);
    }
  });
}

// ==========================================
// ПРОФИЛЬ
// ==========================================

router.get('/profile', async (req, res, next) => {
  try {
    const db = requirePool();

    const [
      purchases,
      favorites,
      history,
      transactions,
      referrals,
      bonus
    ] = await Promise.all([
      db.query(
        `SELECT
           v.id,
           v.title,
           v.cover_url,
           v.duration_seconds,
           p.created_at

         FROM purchases p

         JOIN videos v
           ON v.id=p.video_id

         WHERE p.buyer_id=$1

         ORDER BY p.created_at DESC
         LIMIT 50`,
        [req.user.id]
      ),

      db.query(
        `SELECT
           v.id,
           v.title,
           v.cover_url,
           f.created_at

         FROM favorites f

         JOIN videos v
           ON v.id=f.video_id

         WHERE f.user_id=$1
           AND v.status='published'

         ORDER BY f.created_at DESC
         LIMIT 50`,
        [req.user.id]
      ),

      db.query(
        `SELECT
           v.id,
           v.title,
           v.description,
           v.cover_url,
           v.duration_seconds,
           v.file_size,

           c.title AS category_title,

           MAX(vv.viewed_at) AS viewed_at,

           (
             EXISTS (
               SELECT 1
               FROM purchases p
               WHERE p.buyer_id=$1
                 AND p.video_id=v.id
             )
             OR v.uploader_id=$1
           ) AS is_owned,

           EXISTS (
             SELECT 1
             FROM favorites f
             WHERE f.user_id=$1
               AND f.video_id=v.id
           ) AS is_favorite,

           EXISTS (
             SELECT 1
             FROM likes l
             WHERE l.user_id=$1
               AND l.video_id=v.id
           ) AS is_liked

         FROM video_views vv

         JOIN videos v
           ON v.id=vv.video_id

         LEFT JOIN categories c
           ON c.id=v.category_id

         WHERE vv.user_id=$1
           AND v.status='published'

         GROUP BY v.id,c.title
         ORDER BY MAX(vv.viewed_at) DESC
         LIMIT 50`,
        [req.user.id]
      ),

      db.query(
        `SELECT
           amount,
           reason,
           details,
           created_at

         FROM transactions

         WHERE user_id=$1

         ORDER BY created_at DESC
         LIMIT 30`,
        [req.user.id]
      ),

      db.query(
        `SELECT
           COUNT(*)::int AS invited,
           COUNT(*) FILTER (WHERE rewarded)::int AS rewarded

         FROM referrals

         WHERE inviter_id=$1`,
        [req.user.id]
      ),

      db.query(
        `SELECT MAX(claimed_at) AS last_claim
         FROM bonus_claims
         WHERE user_id=$1`,
        [req.user.id]
      )
    ]);

    const last = bonus.rows[0].last_claim;

    const secondsLeft = last
      ? Math.max(
          0,
          config.bonusIntervalSeconds -
            Math.floor(
              (Date.now() - new Date(last).getTime()) / 1000
            )
        )
      : 0;

    res.json({
      ok: true,

      user: req.user,

      purchases: purchases.rows,
      favorites: favorites.rows,
      history: history.rows,
      transactions: transactions.rows,

      referral: {
        link: referralLink(req.user.telegram_id),
        ...(referrals.rows[0] || {
          invited: 0,
          rewarded: 0
        })
      },

      bonus: {
        secondsLeft
      }
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// ДОСТУП К ПОТОКУ ВИДЕО
// ==========================================

router.post('/videos/:id/stream-ticket', async (req, res, next) => {
  try {
    const videoId = asPositiveInt(req.params.id);

    if (!videoId) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID видео.'
      });
    }

    const db = requirePool();

    const video = await db.query(
      `SELECT
         v.id,
         v.uploader_id,
         v.status,

         (
           EXISTS (
             SELECT 1
             FROM purchases p
             WHERE p.buyer_id=$1
               AND p.video_id=v.id
           )
           OR v.uploader_id=$1
         ) AS allowed

       FROM videos v
       WHERE v.id=$2`,
      [req.user.id, videoId]
    );

    if (
      !video.rowCount ||
      video.rows[0].status !== 'published'
    ) {
      return res.status(404).json({
        ok: false,
        error: 'Видео не найдено.'
      });
    }

    if (
      !video.rows[0].allowed &&
      !config.adminIds.has(String(req.user.telegram_id))
    ) {
      return res.status(403).json({
        ok: false,
        error: 'Сначала купите видео.'
      });
    }

    const token = crypto.randomBytes(32).toString('hex');

    await db.query(
      'DELETE FROM stream_tickets WHERE expires_at<NOW()'
    );

    await db.query(
      `INSERT INTO stream_tickets(
         token_hash,user_id,video_id,expires_at
       )
       VALUES($1,$2,$3,NOW()+INTERVAL '2 hours')`,
      [
        crypto.createHash('sha256')
          .update(token)
          .digest('hex'),
        req.user.id,
        videoId
      ]
    );

    res.json({
      ok: true,
      url: `/stream/${videoId}?ticket=${token}`,
      expiresIn: 7200
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — ОБЩАЯ СТАТИСТИКА
// ==========================================

router.get('/admin/overview', adminOnly, async (req, res, next) => {
  try {
    const db = requirePool();

    const [
      users,
      videos,
      pending,
      categories,
      megaStatus
    ] = await Promise.all([
      db.query(
        'SELECT COUNT(*)::int AS count FROM users'
      ),

      db.query(
        `SELECT COUNT(*)::int AS count
         FROM videos
         WHERE status='published'`
      ),

      db.query(
        `SELECT COUNT(*)::int AS count
         FROM videos
         WHERE status='pending'`
      ),

      db.query(
        `SELECT COUNT(*)::int AS count
         FROM categories
         WHERE is_active=true`
      ),

      mega.getMegaStatus()
    ]);

    res.json({
      ok: true,

      stats: {
        users: users.rows[0].count,
        videos: videos.rows[0].count,
        pending: pending.rows[0].count,
        categories: categories.rows[0].count
      },

      mega: megaStatus
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — СОЗДАНИЕ КАТЕГОРИИ
// ==========================================

router.post('/admin/categories', adminOnly, async (req, res, next) => {
  try {
    const title = String(req.body.title || '')
      .trim()
      .slice(0, 190);

    const parentId = req.body.parent_id
      ? asPositiveInt(req.body.parent_id)
      : null;

    const coverUrl = req.body.cover_url
      ? normalizeHttpsUrl(req.body.cover_url)
      : null;

    if (req.body.cover_url && !coverUrl) {
      return res.status(400).json({
        ok: false,
        error: 'Обложка должна быть HTTPS-ссылкой.'
      });
    }

    if (!title) {
      return res.status(400).json({
        ok: false,
        error: 'Введите название категории.'
      });
    }

    if (req.body.parent_id && !parentId) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID родительской категории.'
      });
    }

    const db = requirePool();

    if (parentId) {
      const parent = await db.query(
        `SELECT id
         FROM categories
         WHERE id=$1
           AND is_active=true`,
        [parentId]
      );

      if (!parent.rowCount) {
        return res.status(400).json({
          ok: false,
          error: 'Родительская категория не найдена.'
        });
      }
    }

    const q = await db.query(
      `INSERT INTO categories(
         parent_id,title,cover_url
       )
       VALUES($1,$2,$3)
       RETURNING id,parent_id,title,cover_url`,
      [parentId, title, coverUrl]
    );

    res.json({
      ok: true,
      category: q.rows[0]
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — ИЗМЕНЕНИЕ КАТЕГОРИИ
// ==========================================

router.patch('/admin/categories/:id', adminOnly, async (req, res, next) => {
  try {
    const id = asPositiveInt(req.params.id);

    if (!id) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID.'
      });
    }

    const fields = [];
    const params = [id];

    if (hasField(req.body, 'title')) {
      const title = String(req.body.title || '')
        .trim()
        .slice(0, 190);

      if (!title) {
        return res.status(400).json({
          ok: false,
          error: 'Название категории не может быть пустым.'
        });
      }

      params.push(title);
      fields.push(`title=$${params.length}`);
    }

    if (hasField(req.body, 'cover_url')) {
      const rawCover = String(req.body.cover_url || '').trim();
      const coverUrl = rawCover
        ? normalizeHttpsUrl(rawCover)
        : null;

      if (rawCover && !coverUrl) {
        return res.status(400).json({
          ok: false,
          error: 'Обложка должна быть HTTPS-ссылкой.'
        });
      }

      params.push(coverUrl);
      fields.push(`cover_url=$${params.length}`);
    }

    if (!fields.length) {
      return res.status(400).json({
        ok: false,
        error: 'Нет полей для изменения.'
      });
    }

    const q = await requirePool().query(
      `UPDATE categories
       SET ${fields.join(', ')}
       WHERE id=$1
       RETURNING
         id,
         parent_id,
         title,
         cover_url,
         sort_order,
         is_active`,
      params
    );

    if (!q.rowCount) {
      return res.status(404).json({
        ok: false,
        error: 'Категория не найдена.'
      });
    }

    res.json({
      ok: true,
      category: q.rows[0]
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — СКРЫТИЕ КАТЕГОРИИ
// ==========================================

router.delete('/admin/categories/:id', adminOnly, async (req, res, next) => {
  try {
    const id = asPositiveInt(req.params.id);

    if (!id) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID.'
      });
    }

    const q = await requirePool().query(
      `WITH RECURSIVE descendants(id) AS (
         SELECT id
         FROM categories
         WHERE id=$1

         UNION

         SELECT c.id
         FROM categories c
         JOIN descendants d
           ON c.parent_id=d.id
       )

       UPDATE categories
       SET is_active=false
       WHERE id IN (
         SELECT id FROM descendants
       )

       RETURNING id`,
      [id]
    );

    if (!q.rowCount) {
      return res.status(404).json({
        ok: false,
        error: 'Категория не найдена.'
      });
    }

    res.json({
      ok: true,
      hidden: q.rowCount
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — СПИСОК ФАЙЛОВ MEGA
// ==========================================

router.get('/admin/mega-files', adminOnly, async (req, res, next) => {
  try {
    const files = await mega.listPublicFolderFiles();

    res.json({
      ok: true,
      files
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — ИМПОРТ ИЗ ОБЩЕЙ ПАПКИ MEGA
// ==========================================

router.post('/admin/videos/import', adminOnly, async (req, res, next) => {
  try {
    const nodeId = String(req.body.node_id || '').trim();

    const title = String(req.body.title || '')
      .trim()
      .slice(0, 255);

    const description = String(req.body.description || '')
      .trim()
      .slice(0, 3000);

    const coverUrl = req.body.cover_url
      ? normalizeHttpsUrl(req.body.cover_url)
      : null;

    if (req.body.cover_url && !coverUrl) {
      return res.status(400).json({
        ok: false,
        error: 'Обложка должна быть HTTPS-ссылкой.'
      });
    }

    const categoryId = req.body.category_id
      ? asPositiveInt(req.body.category_id)
      : null;

    if (req.body.category_id && !categoryId) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID категории.'
      });
    }

    const duration = Math.max(
      0,
      Math.min(86400, Number(req.body.duration_seconds) || 0)
    );

    if (!nodeId || !title) {
      return res.status(400).json({
        ok: false,
        error: 'Укажите файл и название видео.'
      });
    }

    const file = await mega.findPublicFolderFile(nodeId);

    const extension =
      String(file.name || '')
        .toLowerCase()
        .match(/\.([a-z0-9]{2,5})$/)?.[1] || '';

    if (
      !['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv']
        .includes(extension)
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Выбранный файл не поддерживается как видео.'
      });
    }

    const size = Number(file.size || 0);

    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > config.maxAdminVideoBytes
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Размер видео должен быть не больше 5 ГБ.'
      });
    }

    const db = requirePool();

    await ensureCategory(db, categoryId);

    const q = await db.query(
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
         $1,$2,$3,$4,$5,$6,$7,$8,$9,
         'public_folder',
         'published',
         NOW()
       )

       ON CONFLICT DO NOTHING

       RETURNING id,title,status`,
      [
        req.user.id,
        categoryId,
        title,
        description,
        coverUrl,
        duration,
        size,
        String(file.nodeId),
        String(file.name)
      ]
    );

    if (!q.rowCount) {
      return res.status(409).json({
        ok: false,
        error: 'Этот MEGA-файл уже добавлен в каталог.'
      });
    }

    res.json({
      ok: true,
      video: q.rows[0],
      message: 'Видео добавлено из общей папки MEGA в каталог.'
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — ДОБАВЛЕНИЕ ПО ССЫЛКЕ MEGA
// ==========================================

router.post('/admin/videos/link', adminOnly, async (req, res, next) => {
  try {
    const title = String(req.body.title || '')
      .trim()
      .slice(0, 255);

    const description = String(req.body.description || '')
      .trim()
      .slice(0, 3000);

    const coverUrl = req.body.cover_url
      ? normalizeHttpsUrl(req.body.cover_url)
      : null;

    if (req.body.cover_url && !coverUrl) {
      return res.status(400).json({
        ok: false,
        error: 'Обложка должна быть HTTPS-ссылкой.'
      });
    }

    const categoryId = req.body.category_id
      ? asPositiveInt(req.body.category_id)
      : null;

    if (req.body.category_id && !categoryId) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID категории.'
      });
    }

    const megaUrl = String(req.body.mega_url || '').trim();

    const duration = Math.max(
      0,
      Math.min(86400, Number(req.body.duration_seconds) || 0)
    );

    if (
      !title ||
      !megaUrl ||
      !isAllowedMegaUrl(megaUrl)
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Нужны название и корректная HTTPS-ссылка на файл MEGA.'
      });
    }

    const { File: MegaFile } = require('megajs');

    const file = MegaFile.fromURL(megaUrl);

    await file.loadAttributes();

    if (file.directory) {
      return res.status(400).json({
        ok: false,
        error: 'Укажите ссылку на отдельный файл, а не на папку MEGA.'
      });
    }

    const extension =
      String(file.name || '')
        .toLowerCase()
        .match(/\.([a-z0-9]{2,5})$/)?.[1] || '';

    if (
      !['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv']
        .includes(extension)
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Ссылка должна вести на видео MP4, M4V, MOV, WEBM, MKV, AVI или OGV.'
      });
    }

    const db = requirePool();

    await ensureCategory(db, categoryId);

    const fileSize = Number(file.size || 0);

    if (
      !Number.isSafeInteger(fileSize) ||
      fileSize < 1 ||
      fileSize > config.maxAdminVideoBytes
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Видео должно быть больше 0 байт и не превышать 5 ГБ.'
      });
    }

    const q = await db.query(
      `INSERT INTO videos(
         uploader_id,
         category_id,
         title,
         description,
         cover_url,
         duration_seconds,
         file_size,
         mega_name,
         mega_url,
         mega_source,
         status,
         published_at
       )

       VALUES(
         $1,$2,$3,$4,$5,$6,$7,$8,$9,
         'public_file',
         'published',
         NOW()
       )

       ON CONFLICT DO NOTHING

       RETURNING id,title,status`,
      [
        req.user.id,
        categoryId,
        title,
        description,
        coverUrl,
        duration,
        fileSize,
        file.name || title,
        megaUrl
      ]
    );

    if (!q.rowCount) {
      return res.status(409).json({
        ok: false,
        error: 'Этот MEGA-файл уже добавлен в каталог.'
      });
    }

    res.json({
      ok: true,
      video: q.rows[0]
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// ПОЛЬЗОВАТЕЛЬСКИЕ ЗАЯВКИ НА ПУБЛИКАЦИЮ
// ==========================================

router.get('/my/submissions', async (req, res, next) => {
  try {
    const q = await requirePool().query(
      `SELECT v.id, v.title, v.description, v.cover_url, v.file_size,
              v.status, v.created_at, c.title AS category_title
       FROM videos v
       LEFT JOIN categories c ON c.id=v.category_id
       WHERE v.uploader_id=$1 AND v.status IN ('pending','rejected','published')
       ORDER BY v.created_at DESC
       LIMIT 100`,
      [req.user.id]
    );
    res.json({ ok: true, submissions: q.rows });
  } catch (error) { next(error); }
});

router.post('/submissions/upload', async (req, res, next) => {
  try {
    const size = Number(req.get('content-length'));
    if (!Number.isSafeInteger(size) || size < 1 || size > config.maxUserVideoBytes) {
      return res.status(413).json({ ok:false, error:'Обычный пользователь может загрузить видео размером не более 1 ГБ.' });
    }

    let meta;
    try { meta = JSON.parse(decodeURIComponent(req.get('x-video-metadata') || '')); }
    catch { return res.status(400).json({ ok:false, error:'Не удалось прочитать параметры видео.' }); }

    const title = String(meta.title || '').trim().slice(0,255);
    const description = String(meta.description || '').trim().slice(0,3000);
    const coverUrl = meta.cover_url ? normalizeHttpsUrl(meta.cover_url) : null;
    if (meta.cover_url && !coverUrl) return res.status(400).json({ok:false,error:'Обложка должна быть HTTPS-ссылкой.'});
    const categoryId = meta.category_id ? asPositiveInt(meta.category_id) : null;
    if (meta.category_id && !categoryId) return res.status(400).json({ok:false,error:'Неверный ID жанра.'});
    const duration = Math.max(0, Math.min(86400, Number(meta.duration_seconds) || 0));
    const filename = String(meta.filename || 'video.mp4').slice(0,180);
    const extension = filename.toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1] || '';
    if (!['mp4','m4v','mov','webm','mkv','avi','ogv'].includes(extension)) {
      return res.status(400).json({ok:false,error:'Поддерживаются MP4, M4V, MOV, WEBM, MKV, AVI и OGV.'});
    }
    if (!title) return res.status(400).json({ok:false,error:'Введите название видео.'});

    const db = requirePool();
    await ensureCategory(db, categoryId);
    const uploaded = await mega.uploadReadableStream(req, filename, size);
    const q = await db.query(
      `INSERT INTO videos(uploader_id,category_id,title,description,cover_url,duration_seconds,file_size,mega_node_id,mega_name,mega_source,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'account','pending')
       RETURNING id,title,status,created_at`,
      [req.user.id,categoryId,title,description,coverUrl,duration,uploaded.size,uploaded.nodeId,uploaded.name]
    );
    res.status(201).json({ok:true,video:q.rows[0],message:'Видео загружено и отправлено администратору на проверку.'});
  } catch (error) { next(error); }
});

// ==========================================
// АДМИНКА — ЗАГРУЗКА ВИДЕО
// ==========================================

router.post('/admin/videos/upload', adminOnly, async (req, res, next) => {
  try {
    const size = Number(req.get('content-length'));

    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > config.maxAdminVideoBytes
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Размер файла должен быть от 1 байта до 5 ГБ.'
      });
    }

    let meta;

    try {
      meta = JSON.parse(
        decodeURIComponent(
          req.get('x-video-metadata') || ''
        )
      );
    } catch {
      return res.status(400).json({
        ok: false,
        error: 'Не удалось прочитать параметры видео.'
      });
    }

    const title = String(meta.title || '')
      .trim()
      .slice(0, 255);

    const description = String(meta.description || '')
      .trim()
      .slice(0, 3000);

    const coverUrl = meta.cover_url
      ? normalizeHttpsUrl(meta.cover_url)
      : null;

    if (meta.cover_url && !coverUrl) {
      return res.status(400).json({
        ok: false,
        error: 'Обложка должна быть HTTPS-ссылкой.'
      });
    }

    const categoryId = meta.category_id
      ? asPositiveInt(meta.category_id)
      : null;

    if (meta.category_id && !categoryId) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID категории.'
      });
    }

    const duration = Math.max(
      0,
      Math.min(86400, Number(meta.duration_seconds) || 0)
    );

    const filename = String(meta.filename || 'video.mp4')
      .slice(0, 180);

    const extension =
      filename
        .toLowerCase()
        .match(/\.([a-z0-9]{2,5})$/)?.[1] || '';

    if (
      !['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'ogv']
        .includes(extension)
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Поддерживаются MP4, M4V, MOV, WEBM, MKV, AVI и OGV.'
      });
    }

    if (!title) {
      return res.status(400).json({
        ok: false,
        error: 'Введите название видео.'
      });
    }

    const db = requirePool();

    await ensureCategory(db, categoryId);

    const uploaded = await mega.uploadReadableStream(
      req,
      filename,
      size
    );

    const q = await db.query(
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
         $1,$2,$3,$4,$5,$6,$7,$8,$9,
         'account',
         'published',
         NOW()
       )

       RETURNING id,title,status`,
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

    res.json({
      ok: true,
      video: q.rows[0],
      message: 'Видео загружено в MEGA и добавлено в каталог.'
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — СПИСОК ВИДЕО
// ==========================================

router.get('/admin/videos', adminOnly, async (req, res, next) => {
  try {
    const status = [
      'pending',
      'published',
      'rejected',
      'mega_failed'
    ].includes(req.query.status)
      ? req.query.status
      : null;

    const params = [];
    let where = '';

    if (status) {
      params.push(status);
      where = 'WHERE v.status=$1';
    }

    const q = await requirePool().query(
      `SELECT
         v.id,
         v.title,
         v.description,
         v.cover_url,
         v.duration_seconds,
         v.file_size,
         v.status,
         v.created_at,
         v.purchase_count,

         c.title AS category_title,

         u.telegram_id AS uploader_telegram_id

       FROM videos v

       LEFT JOIN categories c
         ON c.id = v.category_id

       JOIN users u
         ON u.id = v.uploader_id

       ${where}

       ORDER BY v.created_at DESC
       LIMIT 200`,
      params
    );

    res.json({
      ok: true,
      videos: q.rows
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — РЕДАКТИРОВАНИЕ ВИДЕО
// ==========================================

router.patch('/admin/videos/:id', adminOnly, async (req, res, next) => {
  try {
    const id = asPositiveInt(req.params.id);

    if (!id) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID видео.'
      });
    }

    const fields = [];
    const params = [id];

    if (hasField(req.body, 'title')) {
      const title = String(req.body.title || '')
        .trim()
        .slice(0, 255);

      if (!title) {
        return res.status(400).json({
          ok: false,
          error: 'Название видео не может быть пустым.'
        });
      }

      params.push(title);
      fields.push(`title=$${params.length}`);
    }

    if (hasField(req.body, 'description')) {
      params.push(
        String(req.body.description || '')
          .trim()
          .slice(0, 3000)
      );

      fields.push(`description=$${params.length}`);
    }

    if (hasField(req.body, 'cover_url')) {
      const rawCover = String(req.body.cover_url || '').trim();
      const coverUrl = rawCover
        ? normalizeHttpsUrl(rawCover)
        : null;

      if (rawCover && !coverUrl) {
        return res.status(400).json({
          ok: false,
          error: 'Обложка должна быть HTTPS-ссылкой.'
        });
      }

      params.push(coverUrl);
      fields.push(`cover_url=$${params.length}`);
    }

    if (hasField(req.body, 'category_id')) {
      const categoryId =
        req.body.category_id === null ||
        req.body.category_id === ''
          ? null
          : asPositiveInt(req.body.category_id);

      if (
        req.body.category_id !== null &&
        req.body.category_id !== '' &&
        !categoryId
      ) {
        return res.status(400).json({
          ok: false,
          error: 'Неверный ID категории.'
        });
      }

      await ensureCategory(requirePool(), categoryId);

      params.push(categoryId);
      fields.push(`category_id=$${params.length}`);
    }

    if (hasField(req.body, 'duration_seconds')) {
      const duration = Number(req.body.duration_seconds);

      if (
        !Number.isSafeInteger(duration) ||
        duration < 0 ||
        duration > 86400
      ) {
        return res.status(400).json({
          ok: false,
          error: 'Длительность должна быть от 0 до 86400 секунд.'
        });
      }

      params.push(duration);
      fields.push(`duration_seconds=$${params.length}`);
    }

    if (!fields.length) {
      return res.status(400).json({
        ok: false,
        error: 'Нет полей для изменения.'
      });
    }

    const q = await requirePool().query(
      `UPDATE videos
       SET ${fields.join(', ')}
       WHERE id=$1
       RETURNING
         id,
         title,
         description,
         cover_url,
         category_id,
         duration_seconds,
         file_size,
         status`,
      params
    );

    if (!q.rowCount) {
      return res.status(404).json({
        ok: false,
        error: 'Видео не найдено.'
      });
    }

    res.json({
      ok: true,
      video: q.rows[0]
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — СТАТУС ВИДЕО
// ==========================================

router.patch('/admin/videos/:id/status', adminOnly, async (req, res, next) => {
  try {
    const id = asPositiveInt(req.params.id);
    const status = req.body.status;

    if (
      !id ||
      !['published', 'rejected', 'pending'].includes(status)
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Неверные параметры.'
      });
    }

    const q = await requirePool().query(
      `UPDATE videos
       SET status=$2::varchar(30),

           published_at=CASE
             WHEN $3::boolean
               THEN COALESCE(published_at,NOW())
             ELSE published_at
           END

       WHERE id=$1

       RETURNING id,status`,
      [id, status, status === 'published']
    );

    if (!q.rowCount) {
      return res.status(404).json({
        ok: false,
        error: 'Видео не найдено.'
      });
    }

    res.json({
      ok: true,
      video: q.rows[0]
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — УДАЛЕНИЕ ВИДЕО
// ==========================================

router.delete('/admin/videos/:id', adminOnly, async (req, res, next) => {
  try {
    const id = asPositiveInt(req.params.id);

    if (!id) {
      return res.status(400).json({
        ok: false,
        error: 'Неверный ID.'
      });
    }

    const q = await requirePool().query(
      'DELETE FROM videos WHERE id=$1 RETURNING id',
      [id]
    );

    if (!q.rowCount) {
      return res.status(404).json({
        ok: false,
        error: 'Видео не найдено.'
      });
    }

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — СПИСОК ПОЛЬЗОВАТЕЛЕЙ
// ==========================================

router.get('/admin/users', adminOnly, async (req, res, next) => {
  try {
    const q = await requirePool().query(
      `SELECT
         id,
         telegram_id,
         first_name,
         last_name,
         username,
         balance,
         is_blocked,
         created_at

       FROM users

       WHERE (
         $1::text IS NULL
         OR telegram_id ILIKE '%'||$1||'%'
         OR first_name ILIKE '%'||$1||'%'
       )

       ORDER BY created_at DESC
       LIMIT 100`,
      [
        req.query.q
          ? String(req.query.q).slice(0, 80)
          : null
      ]
    );

    res.json({
      ok: true,
      users: q.rows
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — БЛОКИРОВКА ПОЛЬЗОВАТЕЛЯ
// ==========================================

router.patch('/admin/users/:id/block', adminOnly, async (req, res, next) => {
  try {
    const id = asPositiveInt(req.params.id);

    if (
      !id ||
      typeof req.body.is_blocked !== 'boolean'
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Укажите корректный ID и is_blocked: true или false.'
      });
    }

    const db = requirePool();

    const target = await db.query(
      `SELECT id,telegram_id
       FROM users
       WHERE id=$1`,
      [id]
    );

    if (!target.rowCount) {
      return res.status(404).json({
        ok: false,
        error: 'Пользователь не найден.'
      });
    }

    if (
      config.adminIds.has(
        String(target.rows[0].telegram_id)
      )
    ) {
      return res.status(403).json({
        ok: false,
        error: 'Нельзя блокировать администратора.'
      });
    }

    const q = await db.query(
      `UPDATE users
       SET is_blocked=$2,
           updated_at=NOW()
       WHERE id=$1
       RETURNING id,telegram_id,is_blocked`,
      [id, req.body.is_blocked]
    );

    res.json({
      ok: true,
      user: q.rows[0]
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// АДМИНКА — ИЗМЕНЕНИЕ БАЛАНСА
// ==========================================

router.post('/admin/users/:id/balance', adminOnly, async (req, res, next) => {
  try {
    const id = asPositiveInt(req.params.id);
    const amount = Number(req.body.amount);

    const reason = String(
      req.body.reason || 'Ручная корректировка'
    )
      .trim()
      .slice(0, 200);

    if (
      !id ||
      !Number.isSafeInteger(amount) ||
      amount === 0 ||
      Math.abs(amount) > 100000
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Укажите ID и целое изменение баланса (не более 100 000).'
      });
    }

    const result = await transaction(async client => {
      const u = await client.query(
        `SELECT balance
         FROM users
         WHERE id=$1
         FOR UPDATE`,
        [id]
      );

      if (!u.rowCount) {
        const e = new Error('Пользователь не найден.');
        e.status = 404;
        throw e;
      }

      if (
        Number(u.rows[0].balance) + amount < 0
      ) {
        const e = new Error(
          'Баланс не может быть отрицательным.'
        );
        e.status = 400;
        throw e;
      }

      await client.query(
        `UPDATE users
         SET balance=balance+$2,
             updated_at=NOW()
         WHERE id=$1`,
        [id, amount]
      );

      await client.query(
        `INSERT INTO transactions(
           user_id,amount,reason,details
         )
         VALUES($1,$2,'admin_adjustment',$3)`,
        [id, amount, reason]
      );

      const after = await client.query(
        'SELECT balance FROM users WHERE id=$1',
        [id]
      );

      return after.rows[0].balance;
    });

    res.json({
      ok: true,
      balance: result
    });
  } catch (error) {
    next(error);
  }
});

router.use('/uploads', require('./uploads')({ ensureCategory, asPositiveInt, normalizeHttpsUrl }));

module.exports = router;
