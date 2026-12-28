-- Videoteka v2 — PostgreSQL schema. Safe to run repeatedly.
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  telegram_id VARCHAR(32) NOT NULL UNIQUE,
  first_name VARCHAR(190) NOT NULL DEFAULT '',
  last_name VARCHAR(190) NOT NULL DEFAULT '',
  username VARCHAR(190),
  language_code VARCHAR(20),
  balance BIGINT NOT NULL DEFAULT 2 CHECK (balance >= 0),
  is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name VARCHAR(190) NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS language_code VARCHAR(20);
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS categories (
  id BIGSERIAL PRIMARY KEY,
  parent_id BIGINT REFERENCES categories(id) ON DELETE SET NULL,
  title VARCHAR(190) NOT NULL,
  cover_url TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX IF NOT EXISTS categories_parent_idx ON categories(parent_id, sort_order, title);
CREATE TABLE IF NOT EXISTS videos (
  id BIGSERIAL PRIMARY KEY,
  uploader_id BIGINT NOT NULL REFERENCES users(id),
  category_id BIGINT REFERENCES categories(id) ON DELETE SET NULL,
  title VARCHAR(255) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  cover_url TEXT,
  duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK(duration_seconds >= 0),
  file_size BIGINT NOT NULL DEFAULT 0 CHECK(file_size >= 0),
  mega_node_id TEXT,
  mega_name TEXT,
  mega_url TEXT,
  mega_source VARCHAR(30) NOT NULL DEFAULT 'account' CHECK(mega_source IN ('account','public_folder','public_file')),
  status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','rejected','published','uploading_mega','mega_failed')),
  views BIGINT NOT NULL DEFAULT 0,
  purchase_count BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
ALTER TABLE videos ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS file_size BIGINT NOT NULL DEFAULT 0;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS mega_name TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS mega_url TEXT;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS mega_source VARCHAR(30) NOT NULL DEFAULT 'account';
ALTER TABLE videos ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS videos_status_created_idx ON videos(status, created_at DESC);
CREATE INDEX IF NOT EXISTS videos_category_idx ON videos(category_id);
CREATE UNIQUE INDEX IF NOT EXISTS videos_mega_node_uniq ON videos(mega_source, mega_node_id) WHERE mega_node_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS videos_mega_url_uniq ON videos(mega_url) WHERE mega_url IS NOT NULL;
CREATE INDEX IF NOT EXISTS videos_popularity_idx ON videos(views DESC, purchase_count DESC);
CREATE TABLE IF NOT EXISTS purchases (
  id BIGSERIAL PRIMARY KEY,
  video_id BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  buyer_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author_id BIGINT NOT NULL REFERENCES users(id),
  price SMALLINT NOT NULL DEFAULT 1 CHECK(price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(video_id, buyer_id)
);
CREATE INDEX IF NOT EXISTS purchases_buyer_idx ON purchases(buyer_id, created_at DESC);
CREATE TABLE IF NOT EXISTS transactions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL,
  reason VARCHAR(100) NOT NULL,
  details VARCHAR(500) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS transactions_user_idx ON transactions(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS referrals (
  id BIGSERIAL PRIMARY KEY,
  inviter_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invited_id BIGINT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  rewarded BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rewarded_at TIMESTAMPTZ,
  CHECK(inviter_id <> invited_id)
);
CREATE INDEX IF NOT EXISTS referrals_inviter_idx ON referrals(inviter_id, created_at DESC);
CREATE TABLE IF NOT EXISTS favorites (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  video_id BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(user_id, video_id)
);
CREATE TABLE IF NOT EXISTS likes (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  video_id BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(user_id, video_id)
);
CREATE TABLE IF NOT EXISTS video_views (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  video_id BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS video_views_user_idx ON video_views(user_id, viewed_at DESC);
CREATE INDEX IF NOT EXISTS video_views_user_video_idx ON video_views(user_id, video_id, viewed_at DESC);
CREATE TABLE IF NOT EXISTS bonus_claims (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bonus_claims_user_idx ON bonus_claims(user_id, claimed_at DESC);
CREATE TABLE IF NOT EXISTS stream_tickets (
  id BIGSERIAL PRIMARY KEY,
  token_hash CHAR(64) NOT NULL UNIQUE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  video_id BIGINT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS stream_tickets_expiry_idx ON stream_tickets(expires_at);
CREATE TABLE IF NOT EXISTS app_settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Автообложки из кадра видео (JPEG), отдаются по /cover/:id
ALTER TABLE videos ADD COLUMN IF NOT EXISTS cover_data BYTEA;
