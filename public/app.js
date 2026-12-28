
(() => {
  'use strict';

  const tg = window.Telegram?.WebApp;
  tg?.ready();
  tg?.expand();

  const initData = tg?.initData || '';
  const $ = id => document.getElementById(id);

  const state = {
    user: null,
    isAdmin: false,
    categories: [],
    referral: null,
    rules: {
      videoPrice: 1,
      bonusAmount: 2,
      bonusIntervalSeconds: 7200,
      referralReward: 4
    },
    categoryId: 0,
    screen: 'catalog',
    videos: [],
    currentVideo: null,
    videoCollection: 'catalog',
    catalogStats: { videos: 0, bytes: 0 }
  };

  let toastTimer;
  let bonusCountdownTimer = null;

  function toast(message) {
    const node = $('toast');
    node.textContent = String(message || '');
    node.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('show'), 2800);
  }

  function showMessage(id, message, type = '') {
    const node = $(id);
    if (!node) return;
    node.textContent = message || '';
    node.className = `form-message ${type}`.trim();
  }

  async function api(path, method = 'GET', body) {
    const options = {
      method,
      headers: { 'X-Telegram-Init-Data': initData }
    };

    if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }

    const response = await fetch(path, options);
    let payload;

    try {
      payload = await response.json();
    } catch {
      payload = {
        ok: false,
        error: `Сервер ответил ${response.status}`
      };
    }

    if (!response.ok || payload.ok === false) {
      const error = new Error(payload.error || 'Ошибка запроса');
      error.status = response.status;
      error.seconds_left = payload.seconds_left;
      throw error;
    }

    return payload;
  }

  function formatDuration(seconds) {
    const n = Math.max(0, Number(seconds) || 0);
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const s = n % 60;

    return h
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (!n) return '';

    const units = ['Б', 'КБ', 'МБ', 'ГБ'];
    let value = n;
    let index = 0;

    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index++;
    }

    return `${value.toFixed(index ? 1 : 0)} ${units[index]}`;
  }

  function dateLabel(value) {
    if (!value) return '';

    try {
      return new Date(value).toLocaleDateString('ru-RU', {
        day: 'numeric',
        month: 'short'
      });
    } catch {
      return '';
    }
  }

  function setBalance(value) {
    $('balanceValue').textContent =
      Number(value || 0).toLocaleString('ru-RU');

    $('profileBalance').textContent =
      Number(value || 0).toLocaleString('ru-RU');
  }

  // НАВИГАЦИЯ

  function showScreen(name) {
    if (name === 'admin' && !state.isAdmin) {
      toast('Этот раздел доступен только администратору.');
      name = 'more';
    }

    state.screen = name;

    ['catalog', 'favorites', 'profile', 'more', 'admin']
      .forEach(screen => {
        $(screen + 'Screen').classList.toggle(
          'hidden',
          screen !== name
        );
      });

    const activeName =
      ['favorites', 'admin'].includes(name) ? 'more' : name;

    document.querySelectorAll('.nav-item').forEach(button => {
      button.classList.toggle(
        'active',
        button.dataset.screen === activeName
      );
    });

    if (name === 'catalog') loadVideos();
    if (name === 'favorites') loadFavorites();
    if (name === 'profile') loadProfile();
    if (name === 'admin' && state.isAdmin) loadAdmin();
    if (name === 'more') loadMySubmissions();
  }

  // ЖАНРЫ

  function categoryTree() {
    const map = new Map();

    state.categories.forEach(category => {
      const key = String(category.parent_id || 0);

      if (!map.has(key)) map.set(key, []);

      map.get(key).push(category);
    });

    return map;
  }

  const plural = (n, [one, few, many]) => {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  };

  // Дерево в порядке «родитель → его дети» с глубиной вложенности.
  function sortCategoryTree(list) {
    const children = new Map();
    list.forEach(c => {
      const key = String(c.parent_id || 0);
      if (!children.has(key)) children.set(key, []);
      children.get(key).push(c);
    });
    const ids = new Set(list.map(c => String(c.id)));
    const out = [];
    const walk = (parentKey, depth) => (children.get(parentKey) || []).forEach(c => {
      out.push({ ...c, depth });
      walk(String(c.id), depth + 1);
    });
    walk('0', 0);
    // осиротевшие (родитель скрыт/удалён) показываем как корневые
    list.filter(c => c.parent_id && !ids.has(String(c.parent_id)) && !out.some(o => o.id === c.id))
      .forEach(c => { out.push({ ...c, depth: 0 }); walk(String(c.id), 1); });
    return out;
  }

  const categoryLabel = c => `${'\u2003'.repeat(c.depth || 0)}${c.depth ? '↳ ' : ''}${c.title}`;

  function goBackCategory() {
    const current = state.categories.find(c => Number(c.id) === Number(state.categoryId));
    if (!current) return;
    state.categoryId = current.parent_id ? Number(current.parent_id) : 0;
    renderCategories();
    if (state.categoryId) loadVideos(); else $('videoGrid').replaceChildren();
  }

  function renderCategories() {
    const root = $('categoryChips');
    const breadcrumb = $('categoryBreadcrumb');
    const videoSection = $('categoryVideoSection');
    root.replaceChildren();
    breadcrumb.replaceChildren();

    const tree = categoryTree();
    const byId = new Map(state.categories.map(c => [Number(c.id), c]));
    const selected = state.categoryId ? byId.get(Number(state.categoryId)) : null;

    // Строим путь от выбранного раздела до корневого жанра.
    const path = [];
    let cursor = selected;
    while (cursor) {
      path.unshift(cursor);
      cursor = cursor.parent_id ? byId.get(Number(cursor.parent_id)) : null;
    }

    if (selected) {
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'breadcrumb-back';
      back.textContent = '‹ Назад';
      back.onclick = goBackCategory;
      breadcrumb.append(back);
    }
    try {
      if (tg?.BackButton) {
        if (selected && state.screen === 'catalog') tg.BackButton.show(); else tg.BackButton.hide();
      }
    } catch (_) { /* старые клиенты Telegram */ }

    const rootButton = document.createElement('button');
    rootButton.type = 'button';
    rootButton.className = 'breadcrumb-button' + (!selected ? ' current' : '');
    rootButton.textContent = 'Все жанры';
    rootButton.onclick = () => {
      state.categoryId = 0;
      renderCategories();
      $('videoGrid').replaceChildren();
    };
    breadcrumb.append(rootButton);

    path.forEach((category, index) => {
      const separator = document.createElement('span');
      separator.className = 'breadcrumb-separator';
      separator.textContent = '›';
      breadcrumb.append(separator);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'breadcrumb-button' + (index === path.length - 1 ? ' current' : '');
      button.textContent = category.title;
      button.onclick = () => {
        state.categoryId = Number(category.id);
        renderCategories();
        loadVideos();
      };
      breadcrumb.append(button);
    });

    const currentChildren = selected
      ? (tree.get(String(selected.id)) || [])
      : (tree.get('0') || []);

    // Карточки только текущего уровня: жанр → поджанр/сезон → видео.
    currentChildren.forEach(category => {
      const children = tree.get(String(category.id)) || [];
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'category-chip';

      const main = document.createElement('span');
      main.className = 'category-name';
      if (category.cover_url) {
        const image = document.createElement('img');
        image.className = 'category-chip-cover';
        image.src = category.cover_url;
        image.alt = '';
        image.loading = 'lazy';
        image.onerror = () => image.remove();
        main.append(image);
      }

      const label = document.createElement('b');
      label.textContent = category.title;
      main.append(label);

      const meta = document.createElement('small');
      const videosTotal = Number(category.video_count || 0);
      meta.textContent = children.length
        ? `${children.length} ${plural(children.length, ['поджанр', 'поджанра', 'поджанров'])} · ${videosTotal.toLocaleString('ru-RU')} видео`
        : `${videosTotal.toLocaleString('ru-RU')} ${plural(videosTotal, ['видео', 'видео', 'видео'])}`;
      if (children.length) button.classList.add('has-children');

      const arrow = document.createElement('span');
      arrow.className = 'category-arrow';
      arrow.textContent = children.length ? '›' : '▶';
      button.append(main, meta, arrow);

      button.onclick = () => {
        state.categoryId = Number(category.id);
        renderCategories();
        loadVideos();
      };

      root.append(button);
    });

    const hasChildren = currentChildren.length > 0;
    const isRoot = !selected;
    const showVideos = Boolean(selected);
    videoSection.classList.toggle('hidden', !showVideos);

    if (showVideos) {
      $('catalogHeading').textContent = hasChildren ? `Все видео · ${selected.title}` : selected.title;
      $('videoSectionCount').textContent = hasChildren ? 'Включая все поджанры' : 'Видео в этом разделе';
      $('catalogCount').textContent = hasChildren
        ? `${currentChildren.length} ${plural(currentChildren.length, ['поджанр', 'поджанра', 'поджанров'])} внутри`
        : selected.title;
    } else {
      $('catalogHeading').textContent = 'Выберите жанр';
      $('catalogCount').textContent = `${state.categories.filter(c => !c.parent_id).length} жанров в библиотеке`;
    }

    if (!currentChildren.length && !showVideos) {
      const empty = document.createElement('div');
      empty.className = 'category-empty';
      empty.textContent = isRoot
        ? 'Жанры пока не добавлены.'
        : 'В этом разделе пока нет поджанров.';
      root.append(empty);
    }

    $('genreCount').textContent = state.categories.length.toLocaleString('ru-RU');
  }

  // КАРТОЧКИ ВИДЕО

  function makeCard(video) {
    const card = document.createElement('article');
    card.className = 'video-card';

    const coverWrap = document.createElement('div');
    coverWrap.className = 'video-cover-wrap';

    if (video.cover_url) {
      const image = document.createElement('img');
      image.className = 'video-cover';
      image.loading = 'lazy';
      image.alt = 'Обложка видео';
      image.src = video.cover_url;

      image.onerror = () => {
        image.remove();

        const placeholder = document.createElement('div');
        placeholder.className = 'cover-placeholder';
        placeholder.textContent = '🎬';
        coverWrap.prepend(placeholder);
      };

      coverWrap.append(image);
    } else {
      const placeholder = document.createElement('div');
      placeholder.className = 'cover-placeholder';
      placeholder.textContent = '🎬';
      coverWrap.append(placeholder);
    }

    if (video.duration_seconds) {
      const duration = document.createElement('span');
      duration.className = 'video-duration';
      duration.textContent = formatDuration(video.duration_seconds);
      coverWrap.append(duration);
    }

    if (video.is_owned) {
      const owned = document.createElement('span');
      owned.className = 'owned-tag';
      owned.textContent = 'КУПЛЕНО';
      coverWrap.append(owned);
    }

    const body = document.createElement('div');
    body.className = 'video-card-body';

    const title = document.createElement('div');
    title.className = 'video-card-title';
    title.textContent = video.title;

    const meta = document.createElement('div');
    meta.className = 'video-card-meta';
    meta.textContent =
      `${video.category_title || 'Без категории'} · ` +
      `${Number(video.views || 0)} просмотров · ` +
      `${Number(video.purchase_count || 0)} покупок`;

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const open = document.createElement('button');
    open.className = 'card-open';
    open.textContent = video.is_owned ? 'Смотреть' : 'Открыть';
    open.onclick = () => openVideo(video);

    const favorite = document.createElement('button');
    favorite.className =
      'card-heart' + (video.is_favorite ? ' active' : '');

    favorite.textContent = video.is_favorite ? '♥' : '♡';
    favorite.title = 'Избранное';

    favorite.onclick = async () => {
      try {
        const result = await api(
          `/api/videos/${video.id}/favorite`,
          'POST',
          {}
        );

        video.is_favorite = result.active;
        favorite.classList.toggle('active', result.active);
        favorite.textContent = result.active ? '♥' : '♡';

        if (state.screen === 'favorites' && !result.active) {
          card.remove();
        }
      } catch (error) {
        toast(error.message);
      }
    };

    actions.append(open, favorite);
    body.append(title, meta, actions);
    card.append(coverWrap, body);

    return card;
  }

  function renderVideoGrid(id, items, emptyId) {
    const root = $(id);
    root.replaceChildren();

    (items || []).forEach(video => {
      root.append(makeCard(video));
    });

    $(emptyId).classList.toggle(
      'hidden',
      Boolean(items && items.length)
    );
  }

  async function loadVideos(collection = 'catalog') {
    if (!initData) return;

    state.videoCollection = collection;

    const params = new URLSearchParams({
      sort: $('sortSelect').value
    });

    if (state.categoryId && collection === 'catalog') {
      params.set('category_id', state.categoryId);
    }

    if (collection !== 'catalog') {
      params.set('collection', collection);
    }

    const gridId = collection === 'catalog' ? 'videoGrid' : collection === 'favorites' ? 'favoritesGrid' : null;
    if (gridId && !$(gridId).children.length) {
      $(gridId).replaceChildren(...Array.from({ length: 4 }, () => {
        const sk = document.createElement('div'); sk.className = 'video-card skeleton';
        sk.innerHTML = '<div class="sk-cover"></div><div class="sk-line"></div><div class="sk-line short"></div>';
        return sk;
      }));
    }

    try {
      const result = await api(`/api/videos?${params}`);

      state.videos = result.videos || [];

      if (collection === 'catalog') {
        renderVideoGrid(
          'videoGrid',
          state.videos,
          'catalogEmpty'
        );
      }

      if (collection === 'favorites') {
        renderVideoGrid(
          'favoritesGrid',
          state.videos,
          'favoritesEmpty'
        );
      }
    } catch (error) {
      toast(error.message);
    }
  }

  async function loadFavorites() {
    await loadVideos('favorites');
  }

  // ПРОСМОТР ВИДЕО

  async function openVideo(video) {
    state.currentVideo = video;

    api(`/api/videos/${video.id}/view`, 'POST', {}).catch(() => {});

    $('playerTitle').textContent = video.title || 'Видео';

    $('playerMeta').textContent = [
      video.category_title,
      video.duration_seconds
        ? formatDuration(video.duration_seconds)
        : '',
      video.file_size
        ? formatBytes(video.file_size)
        : ''
    ].filter(Boolean).join(' · ');

    $('playerDescription').textContent =
      video.description || '';

    $('playerMessage').textContent = '';

    $('playerFavorite').textContent =
      video.is_favorite ? '♥' : '♡';

    $('playerFavorite').classList.toggle(
      'active',
      !!video.is_favorite
    );

    $('playerLike').textContent =
      video.is_liked ? '♥ Нравится' : '♡ Нравится';

    $('playerLike').classList.toggle(
      'active',
      !!video.is_liked
    );

    $('videoModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';

    $('videoPlayer').pause();
    $('videoPlayer').removeAttribute('src');
    $('videoPlayer').load();

    if (video.cover_url) {
      $('videoPlayer').poster = video.cover_url;
    } else {
      $('videoPlayer').removeAttribute('poster');
    }

    await setPlayerAccess(video);
  }

  async function setPlayerAccess(video) {
    const owned =
      Boolean(video.is_owned) ||
      (state.isAdmin && video.status === 'published');

    $('lockedOverlay').classList.toggle('hidden', owned);
    $('videoPlayer').classList.toggle('hidden', !owned);

    $('purchaseButton').textContent =
      `🍬 Купить за ${state.rules.videoPrice || 1}`;

    if (!owned) return;

    try {
      const ticket = await api(
        `/api/videos/${video.id}/stream-ticket`,
        'POST',
        {}
      );

      $('videoPlayer').src = ticket.url;
      $('videoPlayer').load();
    } catch (error) {
      showMessage('playerMessage', error.message, 'error');
    }
  }

  function closePlayer() {
    $('videoPlayer').pause();
    $('videoPlayer').removeAttribute('src');
    $('videoPlayer').load();

    $('videoModal').classList.add('hidden');
    document.body.style.overflow = '';
    state.currentVideo = null;
  }

  async function purchaseCurrent() {
    if (!state.currentVideo) return;

    const button = $('purchaseButton');
    button.disabled = true;

    try {
      const result = await api(
        `/api/videos/${state.currentVideo.id}/purchase`,
        'POST',
        {}
      );

      state.currentVideo.is_owned = true;
      state.user.balance = result.balance;
      setBalance(result.balance);

      toast(result.message || 'Покупка успешна');

      if (result.referralRewarded) {
        toast(
          'Друг купил первое видео — пригласившему начислено +4 конфетки.'
        );
      }

      await setPlayerAccess(state.currentVideo);

      if (state.screen === 'catalog') {
        loadVideos();
      }
    } catch (error) {
      showMessage('playerMessage', error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function togglePlayerAction(kind) {
    if (!state.currentVideo) return;

    try {
      const result = await api(
        `/api/videos/${state.currentVideo.id}/${kind}`,
        'POST',
        {}
      );

      const key =
        kind === 'favorite' ? 'is_favorite' : 'is_liked';

      state.currentVideo[key] = result.active;

      if (kind === 'favorite') {
        $('playerFavorite').textContent =
          result.active ? '♥' : '♡';

        $('playerFavorite').classList.toggle(
          'active',
          result.active
        );
      } else {
        $('playerLike').textContent =
          result.active ? '♥ Нравится' : '♡ Нравится';

        $('playerLike').classList.toggle(
          'active',
          result.active
        );
      }

      if (
        state.screen === 'favorites' &&
        kind === 'favorite' &&
        !result.active
      ) {
        loadFavorites();
      }

      if (state.screen === 'catalog') {
        loadVideos();
      }
    } catch (error) {
      toast(error.message);
    }
  }

  // ПРОФИЛЬ

  async function loadProfile() {
    try {
      const result = await api('/api/profile');

      state.user = result.user;
      setBalance(result.user.balance);

      const fullName = [
        result.user.first_name,
        result.user.last_name
      ].filter(Boolean).join(' ') || 'Пользователь';

      $('profileName').textContent = fullName;

      $('profileUsername').textContent =
        `${result.user.username ? `@${result.user.username} · ` : ''}` +
        `Telegram ID: ${result.user.telegram_id}`;

      $('profileAvatar').textContent =
        (result.user.first_name || 'V')
          .slice(0, 1)
          .toUpperCase();

      $('refInvited').textContent =
        result.referral.invited || 0;

      $('refRewarded').textContent =
        result.referral.rewarded || 0;

      state.referral = result.referral;

      $('purchaseCount').textContent =
        (result.purchases || []).length;

      const purchaseList = $('purchaseList');
      purchaseList.replaceChildren();

      if (!result.purchases.length) {
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent = 'Покупок пока нет.';
        purchaseList.append(p);
      }

      result.purchases.forEach(item => {
        const row = document.createElement('div');
        row.className = 'compact-row';

        const image = document.createElement('img');
        image.className = 'compact-thumb';
        image.alt = '';
        image.src = item.cover_url || '';

        const info = document.createElement('div');
        info.className = 'compact-main';

        const title = document.createElement('b');
        title.textContent = item.title;

        const date = document.createElement('small');
        date.textContent = `Куплено ${dateLabel(item.created_at)}`;

        info.append(title, date);

        const button = document.createElement('button');
        button.className = 'small-button';
        button.textContent = 'Смотреть';
        button.onclick = () => openVideo({
          ...item,
          is_owned: true
        });

        row.append(image, info, button);
        purchaseList.append(row);
      });

      const historyList = $('historyList');
      historyList.replaceChildren();

      if (!result.history.length) {
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent = 'История просмотров пока пуста.';
        historyList.append(p);
      }

      result.history.forEach(item => {
        const row = document.createElement('div');
        row.className = 'compact-row';

        const image = document.createElement('img');
        image.className = 'compact-thumb';
        image.alt = '';
        image.src = item.cover_url || '';

        const info = document.createElement('div');
        info.className = 'compact-main';

        const title = document.createElement('b');
        title.textContent = item.title;

        const date = document.createElement('small');
        date.textContent = `Смотрели ${dateLabel(item.viewed_at)}`;

        info.append(title, date);

        const button = document.createElement('button');
        button.className = 'small-button';
        button.textContent = 'Открыть';
        button.onclick = () => openVideo(item);

        row.append(image, info, button);
        historyList.append(row);
      });

      const transactions = $('transactionList');
      transactions.replaceChildren();

      if (!result.transactions.length) {
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent = 'История пока пустая.';
        transactions.append(p);
      }

      result.transactions.forEach(tx => {
        const row = document.createElement('div');
        row.className = 'transaction-row';

        const info = document.createElement('span');
        info.textContent = tx.details || tx.reason;

        const amount = document.createElement('b');
        amount.className =
          'transaction-amount ' +
          (Number(tx.amount) >= 0 ? 'positive' : 'negative');

        amount.textContent =
          `${Number(tx.amount) > 0 ? '+' : ''}${tx.amount} 🍬`;

        row.append(info, amount);
        transactions.append(row);
      });

      startBonusCountdown(result.bonus.secondsLeft || 0);
    } catch (error) {
      toast(error.message);
    }
  }

  // БОНУС

  function formatCountdown(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;

    return h
      ? `${h} ч ${m} мин`
      : `${m} мин ${s} сек`;
  }

  function startBonusCountdown(seconds) {
    if (bonusCountdownTimer) {
      clearInterval(bonusCountdownTimer);
    }

    let left = Math.max(0, Number(seconds) || 0);

    const update = () => {
      if (left > 0) {
        $('bonusButton').disabled = true;
        $('bonusButton').textContent = 'Бонус получен';

        $('bonusStatus').textContent =
          `Следующий бонус через ${formatCountdown(left)}.`;

        left--;
      } else {
        $('bonusButton').disabled = false;

        $('bonusButton').textContent =
          `🎁 Получить +${state.rules.bonusAmount} конфетки`;

        $('bonusStatus').textContent = 'Бонус доступен.';

        if (bonusCountdownTimer) {
          clearInterval(bonusCountdownTimer);
        }

        bonusCountdownTimer = null;
      }
    };

    update();

    if (left > 0) {
      bonusCountdownTimer = setInterval(update, 1000);
    }
  }

  async function claimBonus() {
    $('bonusButton').disabled = true;

    try {
      const result = await api('/api/bonus', 'POST', {});

      state.user.balance = result.balance;
      setBalance(result.balance);

      toast(`Начислено +${result.added} конфетки`);

      await loadProfile();
    } catch (error) {
      toast(error.message);

      if (error.seconds_left) {
        startBonusCountdown(error.seconds_left);
      } else {
        $('bonusButton').disabled = false;
      }
    }
  }

  // РЕФЕРАЛЬНАЯ ССЫЛКА

  async function copyReferral() {
    const link = state.referral?.link;

    if (!link) {
      toast('Имя бота пока не настроено.');
      return;
    }

    try {
      await navigator.clipboard.writeText(link);
      toast('Реферальная ссылка скопирована.');
    } catch {
      if (tg?.showPopup) {
        tg.showPopup({
          title: 'Ваша ссылка',
          message: link,
          buttons: [{ type: 'close' }]
        });
      } else {
        toast(link);
      }
    }
  }

  // АДМИНИСТРАТИВНАЯ ПАНЕЛЬ

  function fillCategorySelects() {
    const selects = [
      $('parentCategory'),
      ...Array.from(document.querySelectorAll('.categorySelect'))
    ];

    selects.forEach(select => {
      if (!select) return;

      const first = select.options[0]?.cloneNode(true);

      select.replaceChildren();

      if (first) select.append(first);

      state.categories.forEach(category => {
        const option = document.createElement('option');
        option.value = category.id;

        option.textContent =
          categoryLabel(category);

        select.append(option);
      });
    });
  }

  function renderAdminCategoryList() {
    const root = $('adminCategoryList');
    root.replaceChildren();

    if (!state.categories.length) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = 'Категорий пока нет.';
      root.append(p);
      return;
    }

    state.categories.forEach(category => {
      const row = document.createElement('div');
      row.className = 'admin-row';

      const main = document.createElement('div');
      main.className = 'admin-row-main';

      const title = document.createElement('b');
      title.textContent =
        categoryLabel(category);

      const small = document.createElement('small');
      small.textContent = `ID ${category.id}`;

      main.append(title, small);

      const actions = document.createElement('div');
      actions.className = 'admin-actions';

      const rename = document.createElement('button');
      rename.className = 'small-button';
      rename.textContent = 'Изменить';

      rename.onclick = async () => {
        const title = prompt('Название категории', category.title);
        if (title === null) return;

        const cover_url = prompt(
          'HTTPS-ссылка на обложку (оставь пустой, чтобы убрать)',
          category.cover_url || ''
        );

        if (cover_url === null) return;

        try {
          await api(
            `/api/admin/categories/${category.id}`,
            'PATCH',
            { title, cover_url: cover_url || null }
          );

          await refreshCategories();
          toast('Категория обновлена.');
        } catch (error) {
          toast(error.message);
        }
      };

      const remove = document.createElement('button');
      remove.className = 'small-button danger';
      remove.textContent = 'Скрыть';

      remove.onclick = async () => {
        if (!confirm(`Скрыть категорию «${category.title}»?`)) {
          return;
        }

        try {
          await api(
            `/api/admin/categories/${category.id}`,
            'DELETE'
          );

          await refreshCategories();
          toast('Категория скрыта.');
        } catch (error) {
          toast(error.message);
        }
      };

      actions.append(rename, remove);
      row.append(main, actions);
      root.append(row);
    });
  }

  async function refreshCategories() {
    const result = await api('/api/bootstrap');

    state.categories = sortCategoryTree(result.categories || []);

    renderCategories();
    fillCategorySelects();
    renderAdminCategoryList();
  }

  async function loadAdmin() {
    loadPendingVideos();
    try {
      const result = await api('/api/admin/overview');
      const stats = result.stats;

      $('adminStats').replaceChildren();

      [
        ['Пользователи', stats.users],
        ['Видео', stats.videos],
        ['На проверке', stats.pending],
        ['Категории', stats.categories]
      ].forEach(([label, value]) => {
        const box = document.createElement('div');
        box.className = 'stat-card';

        const b = document.createElement('b');
        b.textContent = value;

        const span = document.createElement('span');
        span.textContent = label;

        box.append(b, span);
        $('adminStats').append(box);
      });

      const mega = result.mega;

      $('megaUploadHelp').textContent =
        mega.accountConfigured
          ? 'MEGA-аккаунт подключён. Файлы отправляются потоком прямо в облако. Возможность загрузки до 5 ГБ нужно проверить на тарифе хостинга.'
          : 'Для прямой загрузки требуются MEGA_EMAIL и MEGA_PASSWORD. Если подключена общая папка, её файлы можно импортировать ниже без логина MEGA.';

      $('webhookState').textContent = 'Проверка';

      renderAdminCategoryList();
      fillCategorySelects();

      await loadAdminVideos();

      if (mega.publicFolderConfigured) {
        await loadMegaFiles();
      }

      await checkWebhook();
    } catch (error) {
      toast(error.message);
    }
  }

  async function loadMegaFiles() {
    const root = $('megaFilesList');
    root.replaceChildren();

    try {
      const result = await api('/api/admin/mega-files');

      if (!result.files.length) {
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent =
          'В общей папке не найдено поддерживаемых видео.';
        root.append(p);
        return;
      }

      result.files.forEach(file => {
        const row = document.createElement('div');
        row.className = 'admin-row';

        const main = document.createElement('div');
        main.className = 'admin-row-main';

        const b = document.createElement('b');
        b.textContent = file.name;

        const small = document.createElement('small');
        small.textContent = `${formatBytes(file.size)} · MEGA`;

        main.append(b, small);

        const controls = document.createElement('div');
        controls.className = 'admin-import-controls';

        const title = document.createElement('input');
        title.className = 'admin-inline-input';
        title.value = file.name.replace(/\.[^.]+$/, '');
        title.maxLength = 255;
        title.placeholder = 'Название видео';

        const category = document.createElement('select');
        category.className = 'admin-inline-input';

        const noCategory = document.createElement('option');
        noCategory.value = '';
        noCategory.textContent = 'Без категории';

        category.append(noCategory);

        state.categories.forEach(c => {
          const option = document.createElement('option');
          option.value = c.id;
          option.textContent = categoryLabel(c);
          category.append(option);
        });

        const cover = document.createElement('input');
        cover.className = 'admin-inline-input';
        cover.placeholder = 'Обложка HTTPS URL (необязательно)';

        const add = document.createElement('button');
        add.className = 'small-button';
        add.textContent = 'Добавить';

        add.onclick = async () => {
          add.disabled = true;

          try {
            const result = await api(
              '/api/admin/videos/import',
              'POST',
              {
                node_id: file.node_id,
                title: title.value,
                category_id: category.value || null,
                cover_url: cover.value || null
              }
            );

            toast(result.message || 'Добавлено в каталог.');
            row.remove();

            await loadAdminVideos();
            await loadVideos();
          } catch (error) {
            toast(error.message);
          } finally {
            add.disabled = false;
          }
        };

        controls.append(title, category, cover, add);
        row.append(main, controls);
        root.append(row);
      });
    } catch (error) {
      const p = document.createElement('p');
      p.className = 'form-message error';
      p.textContent = error.message;
      root.append(p);
    }
  }

  async function loadAdminVideos() {
    try {
      const result = await api('/api/admin/videos');
      const root = $('adminVideoList');

      root.replaceChildren();

      if (!result.videos.length) {
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent = 'Видео ещё не добавлены.';
        root.append(p);
        return;
      }

      result.videos.forEach(video => {
        const row = document.createElement('div');
        row.className = 'admin-row';

        const main = document.createElement('div');
        main.className = 'admin-row-main';

        const b = document.createElement('b');
        b.textContent = video.title;

        const small = document.createElement('small');
        small.textContent =
          `#${video.id} · ${video.status} · ${video.category_title || 'Без категории'}`;

        main.append(b, small);

        const actions = document.createElement('div');
        actions.className = 'admin-actions';

        if (video.status !== 'published') {
          const publish = document.createElement('button');
          publish.className = 'small-button';
          publish.textContent = 'Опубликовать';
          publish.onclick = () =>
            changeVideoStatus(video.id, 'published');

          actions.append(publish);
        }

        if (video.status !== 'rejected') {
          const reject = document.createElement('button');
          reject.className = 'small-button';
          reject.textContent = 'Отклонить';
          reject.onclick = () =>
            changeVideoStatus(video.id, 'rejected');

          actions.append(reject);
        }

        const del = document.createElement('button');
        del.className = 'small-button danger';
        del.textContent = 'Удалить';

        del.onclick = async () => {
          if (!confirm(
            `Удалить «${video.title}» из каталога? Файл в MEGA не удалится.`
          )) return;

          try {
            await api(`/api/admin/videos/${video.id}`, 'DELETE');
            await loadAdminVideos();
            toast('Видео удалено из каталога.');
          } catch (error) {
            toast(error.message);
          }
        };

        actions.append(del);
        row.append(main, actions);
        root.append(row);
      });
    } catch (error) {
      toast(error.message);
    }
  }

  async function changeVideoStatus(id, status) {
    try {
      await api(`/api/admin/videos/${id}/status`, 'PATCH', {
        status
      });

      await loadAdminVideos();
      toast('Статус обновлён.');
    } catch (error) {
      toast(error.message);
    }
  }

  async function addCategory(event) {
    event.preventDefault();

    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());

    data.parent_id = data.parent_id || null;
    data.cover_url = data.cover_url || null;

    try {
      await api('/api/admin/categories', 'POST', data);

      form.reset();
      await refreshCategories();
      toast('Категория добавлена.');
    } catch (error) {
      showMessage('categoryFormMessage', error.message, 'error');
      toast(error.message);
    }
  }

  async function addMegaLink(event) {
    event.preventDefault();

    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());

    data.category_id = data.category_id || null;

    showMessage('megaLinkMessage', 'Проверяем MEGA-ссылку…');

    try {
      const result = await api(
        '/api/admin/videos/link',
        'POST',
        data
      );

      form.reset();

      showMessage(
        'megaLinkMessage',
        `Видео #${result.video.id} добавлено в каталог.`,
        'success'
      );

      await loadAdminVideos();
      await loadVideos();
    } catch (error) {
      showMessage('megaLinkMessage', error.message, 'error');
    }
  }

  async function loadMySubmissions() {
    const root = $('mySubmissionsList');
    if (!root) return;
    try {
      const result = await api('/api/my/submissions');
      root.replaceChildren();
      const rows = result.submissions || [];
      if (!rows.length) {
        const p = document.createElement('p'); p.className = 'muted';
        p.textContent = 'Вы ещё не отправляли видео на проверку.'; root.append(p); return;
      }
      rows.forEach(video => {
        const row = document.createElement('div'); row.className = 'admin-row';
        const main = document.createElement('div'); main.className = 'admin-row-main';
        const title = document.createElement('b'); title.textContent = video.title;
        const small = document.createElement('small');
        const labels = {pending:'На проверке',published:'Опубликовано',rejected:'Отклонено'};
        small.textContent = `#${video.id} · ${labels[video.status] || video.status} · ${video.category_title || 'Без жанра'} · ${formatBytes(video.file_size)}`;
        main.append(title,small); row.append(main); root.append(row);
      });
    } catch (error) { showMessage('submissionMessage', error.message, 'error'); }
  }


  // ===== ЗАГРУЗКА В MEGA: куски по 8 МБ, докачка, автообложка =====

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const formatEta = sec => !Number.isFinite(sec) || sec <= 0 ? '' :
    sec < 90 ? `${Math.ceil(sec)} с` : sec < 5400 ? `${Math.round(sec / 60)} мин` : `${(sec / 3600).toFixed(1)} ч`;

  // Достаём длительность и кадр-обложку прямо из файла в браузере.
  function probeVideo(file) {
    return new Promise(resolve => {
      const url = URL.createObjectURL(file);
      const video = document.createElement('video');
      const info = { duration: 0, cover: null };
      video.muted = true; video.playsInline = true; video.preload = 'metadata';
      const finish = () => {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
        video.removeAttribute('src'); video.load();
        resolve(info);
      };
      const timer = setTimeout(finish, 9000);
      video.onerror = finish;
      video.onloadedmetadata = () => {
        info.duration = Number.isFinite(video.duration) ? Math.round(video.duration) : 0;
        try { video.currentTime = Math.min(Math.max(video.duration * 0.12, 1), Math.max(video.duration - 0.5, 0)); } catch { finish(); }
      };
      video.onseeked = () => {
        try {
          const w = 640, h = Math.round(w * (video.videoHeight || 360) / (video.videoWidth || 640));
          const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
          canvas.getContext('2d').drawImage(video, 0, 0, w, h);
          info.cover = canvas.toDataURL('image/jpeg', 0.78);
        } catch { /* формат не поддерживается браузером */ }
        finish();
      };
      video.src = url;
    });
  }

  function sendChunk(uploadId, offset, blob, onProgress, holder) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      holder.xhr = xhr;
      xhr.open('PUT', `/api/uploads/${uploadId}/chunk?offset=${offset}`);
      xhr.setRequestHeader('X-Telegram-Init-Data', initData);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded);
      xhr.onload = () => {
        let data; try { data = JSON.parse(xhr.responseText); } catch { data = { ok: false, error: `Сервер ответил ${xhr.status}` }; }
        if (xhr.status >= 200 && xhr.status < 300 && data.ok) return resolve(data);
        const error = new Error(data.error || 'Ошибка загрузки.');
        error.status = xhr.status; error.received = data.received;
        error.retryable = xhr.status >= 500 && xhr.status !== 507;
        reject(error);
      };
      xhr.onerror = xhr.ontimeout = () => { const e = new Error('Сеть прервалась.'); e.retryable = true; reject(e); };
      xhr.onabort = () => { const e = new Error('Загрузка отменена.'); e.cancelled = true; reject(e); };
      xhr.timeout = 10 * 60 * 1000;
      xhr.send(blob);
    });
  }

  async function chunkedUpload(file, meta, mode, ui) {
    const holder = { xhr: null, cancelled: false };
    ui.onCancel(() => { holder.cancelled = true; holder.xhr?.abort(); });
    const initBody = { ...meta, mode, size: file.size, filename: file.name, fingerprint: `${file.name}|${file.size}|${file.lastModified}` };
    let session = await api('/api/uploads/init', 'POST', initBody);
    let offset = session.received || 0, restarts = 0, attempt = 0;
    const startedAt = Date.now(), startOffset = offset;
    try {
      while (offset < file.size) {
        if (holder.cancelled) throw Object.assign(new Error('Загрузка отменена.'), { cancelled: true });
        const blob = file.slice(offset, Math.min(offset + session.chunkSize, file.size));
        try {
          const base = offset;
          const result = await sendChunk(session.uploadId, offset, blob, loaded => {
            const done = base + loaded, speed = (done - startOffset) / Math.max(1, (Date.now() - startedAt) / 1000);
            ui.progress(done, file.size, speed);
          }, holder);
          offset = result.received; attempt = 0;
          ui.progress(offset, file.size, (offset - startOffset) / Math.max(1, (Date.now() - startedAt) / 1000));
        } catch (error) {
          if (error.cancelled) throw error;
          if (error.status === 409 && Number.isFinite(error.received)) { offset = error.received; continue; }
          if (error.status === 404 && restarts < 2) { // сервер перезапускался — начинаем заново
            restarts++; ui.note('Сервер перезапускался, начинаем загрузку заново…');
            session = await api('/api/uploads/init', 'POST', initBody); offset = session.received || 0; continue;
          }
          if (error.retryable && attempt < 8) {
            attempt++; ui.note(`Связь пропала, повтор ${attempt}/8…`);
            await sleep(Math.min(1500 * attempt, 10000)); continue;
          }
          throw error;
        }
      }
      ui.note('Файл передан, MEGA завершает сохранение…');
      return await api(`/api/uploads/${session.uploadId}/finish`, 'POST', {});
    } catch (error) {
      if (error.cancelled) { try { await api(`/api/uploads/${session.uploadId}`, 'DELETE'); } catch (_) { /* сессия уже закрыта */ } }
      throw error;
    }
  }

  function makeUploadUi(prefix) {
    const track = $(`${prefix}ProgressTrack`), bar = $(`${prefix}ProgressBar`), msgId = `${prefix}Message`;
    let cancelButton = track.parentElement.querySelector('.upload-cancel');
    if (!cancelButton) {
      cancelButton = document.createElement('button');
      cancelButton.type = 'button'; cancelButton.className = 'secondary-button upload-cancel hidden'; cancelButton.textContent = '✕ Отменить загрузку';
      track.after(cancelButton);
    }
    let cancelHandler = null;
    cancelButton.onclick = () => cancelHandler && cancelHandler();
    return {
      start() { track.classList.remove('hidden'); bar.style.width = '0%'; cancelButton.classList.remove('hidden'); },
      end() { cancelButton.classList.add('hidden'); },
      onCancel(fn) { cancelHandler = fn; },
      note(text) { showMessage(msgId, text); },
      progress(done, total, speed) {
        const percent = Math.min(100, Math.round(done / total * 100));
        bar.style.width = `${percent}%`;
        const eta = formatEta((total - done) / Math.max(speed, 1));
        showMessage(msgId, `Загрузка в MEGA: ${percent}% · ${formatBytes(done)} из ${formatBytes(total)}` +
          (speed > 0 ? ` · ${(speed / 1048576).toFixed(1)} МБ/с` : '') + (eta ? ` · ещё ~${eta}` : ''));
      }
    };
  }

  async function handleUpload(event, { mode, prefix, limit, limitText, doneText, after }) {
    event.preventDefault();
    const form = event.currentTarget, fd = new FormData(form), file = fd.get('file');
    const msgId = `${prefix}Message`;
    if (!file || !file.size) return showMessage(msgId, 'Выберите видеофайл.', 'error');
    if (file.size > limit) return showMessage(msgId, limitText, 'error');
    const button = form.querySelector('button[type=submit]');
    const ui = makeUploadUi(prefix);
    button.disabled = true; ui.start();
    let wakeLock = null;
    try {
      wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
      tg?.enableClosingConfirmation?.();
      showMessage(msgId, 'Готовим обложку и длительность…');
      const probe = form._probe || await probeVideo(file);
      const meta = {
        title: fd.get('title'), category_id: fd.get('category_id') || null, description: fd.get('description'),
        cover_url: fd.get('cover_url') || '', duration_seconds: Number(fd.get('duration_seconds')) || probe.duration || 0,
        cover_data: fd.get('cover_url') ? null : probe.cover
      };
      const result = await chunkedUpload(file, meta, mode, ui);
      document.getElementById(`${prefix}ProgressBar`).style.width = '100%';
      showMessage(msgId, result.message || doneText, 'success');
      tg?.HapticFeedback?.notificationOccurred?.('success');
      form.reset(); form._probe = null; form.querySelector('.upload-preview')?.remove();
      await after();
    } catch (error) {
      showMessage(msgId, error.cancelled ? 'Загрузка отменена.' : error.message, 'error');
      tg?.HapticFeedback?.notificationOccurred?.('error');
    } finally {
      button.disabled = false; ui.end();
      tg?.disableClosingConfirmation?.();
      wakeLock?.release?.().catch?.(() => {});
    }
  }

  const uploadVideo = event => handleUpload(event, {
    mode: 'admin', prefix: 'upload', limit: 5 * 1024 ** 3, limitText: 'Размер файла больше 5 ГБ.',
    doneText: 'Видео добавлено.', after: async () => { await loadAdminVideos(); await loadVideos(); }
  });
  const uploadUserSubmission = event => handleUpload(event, {
    mode: 'submission', prefix: 'submission', limit: 1024 ** 3, limitText: 'Для обычных пользователей действует лимит 1 ГБ.',
    doneText: 'Видео отправлено на проверку.', after: loadMySubmissions
  });

  // Превью кадра и автозаполнение длительности при выборе файла.
  function bindFilePreview(formId) {
    const form = $(formId), input = form?.querySelector('input[type=file]');
    if (!input) return;
    input.addEventListener('change', async () => {
      form._probe = null; form.querySelector('.upload-preview')?.remove();
      const file = input.files?.[0]; if (!file) return;
      const probe = await probeVideo(file);
      form._probe = probe;
      const duration = form.querySelector('input[name=duration_seconds]');
      if (duration && probe.duration && !Number(duration.value)) duration.value = probe.duration;
      if (probe.cover) {
        const box = document.createElement('div'); box.className = 'upload-preview';
        const img = document.createElement('img'); img.src = probe.cover; img.alt = 'Обложка из видео';
        const cap = document.createElement('small');
        cap.textContent = `Автообложка · ${probe.duration ? formatDuration(probe.duration) : '—'} · ${formatBytes(file.size)}`;
        box.append(img, cap); input.closest('label').after(box);
      }
    });
  }

  async function loadPendingVideos() {
    const root=$('pendingVideoList'); if(!root)return;
    try {
      const result=await api('/api/admin/videos?status=pending'); root.replaceChildren();
      const rows=result.videos||[];
      if(!rows.length){const p=document.createElement('p');p.className='muted';p.textContent='Новых заявок нет.';root.append(p);return;}
      rows.forEach(video=>{
        const row=document.createElement('div');row.className='admin-row';
        const main=document.createElement('div');main.className='admin-row-main';
        const title=document.createElement('b');title.textContent=video.title;
        const small=document.createElement('small');small.textContent=`#${video.id} · Telegram ID ${video.uploader_telegram_id} · ${video.category_title||'Без жанра'} · ${formatBytes(video.file_size)}`;
        main.append(title,small);
        const actions=document.createElement('div');actions.className='admin-actions';
        const publish=document.createElement('button');publish.className='small-button';publish.textContent='Одобрить';publish.onclick=async()=>{await changeVideoStatus(video.id,'published');await loadPendingVideos();};
        const reject=document.createElement('button');reject.className='small-button danger';reject.textContent='Отклонить';reject.onclick=async()=>{await changeVideoStatus(video.id,'rejected');await loadPendingVideos();};
        actions.append(publish,reject);row.append(main,actions);root.append(row);
      });
    } catch(error) { const p=document.createElement('p');p.className='form-message error';p.textContent=error.message;root.replaceChildren(p); }
  }

  async function changeBalance(event) {
    event.preventDefault();

    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());

    try {
      const users = await api(
        `/api/admin/users?q=${encodeURIComponent(data.telegram_id)}`
      );

      const user = users.users.find(
        u => String(u.telegram_id) === String(data.telegram_id)
      );

      if (!user) {
        throw new Error(
          'Пользователь с таким Telegram ID не найден.'
        );
      }

      const result = await api(
        `/api/admin/users/${user.id}/balance`,
        'POST',
        {
          amount: Number(data.amount),
          reason: data.reason
        }
      );

      showMessage(
        'balanceMessage',
        `Баланс пользователя изменён. Теперь: ${result.balance} конфеток.`,
        'success'
      );

      form.reset();
    } catch (error) {
      showMessage('balanceMessage', error.message, 'error');
    }
  }

  // TELEGRAM WEBHOOK

  async function setWebhook() {
    $('setWebhookButton').disabled = true;

    showMessage('webhookMessage', 'Устанавливаем webhook…');

    try {
      const result = await fetch('/telegram/set-webhook', {
        method: 'POST',
        headers: {
          'X-Telegram-Init-Data': initData
        }
      }).then(response => response.json());

      if (!result.ok) {
        throw new Error(
          result.error || 'Не удалось установить webhook'
        );
      }

      showMessage(
        'webhookMessage',
        result.message,
        'success'
      );

      $('webhookState').textContent = 'Установлен';
      toast('Webhook установлен.');
    } catch (error) {
      showMessage('webhookMessage', error.message, 'error');
    } finally {
      $('setWebhookButton').disabled = false;
    }
  }

  async function checkWebhook() {
    try {
      const result = await api('/telegram/webhook-info');

      const msg = result.webhook.last_error_message
        ? `Ошибка: ${result.webhook.last_error_message}`
        : `Webhook: ${result.webhook.url || 'не установлен'}; ` +
          `ожидают обновления: ${result.webhook.pending_update_count}`;

      showMessage(
        'webhookMessage',
        msg,
        result.webhook.last_error_message ? 'error' : 'success'
      );

      $('webhookState').textContent =
        result.webhook.url ? 'Установлен' : 'Не установлен';
    } catch (error) {
      showMessage('webhookMessage', error.message, 'error');
    }
  }

  // ЗАПУСК MINI APP

  async function bootstrap() {
    if (!initData) {
      $('loadingScreen').classList.add('hidden');
      $('notTelegramScreen').classList.remove('hidden');
      return;
    }

    try {
      const result = await api('/api/bootstrap');

      state.user = result.user;
      state.isAdmin = result.isAdmin;
      state.categories = sortCategoryTree(result.categories || []);
      state.referral = result.referral;
      state.rules = result.rules || state.rules;
      state.catalogStats =
        result.catalogStats || { videos: 0, bytes: 0 };

      setBalance(state.user.balance);

      $('welcomeTitle').textContent =
        'Добро пожаловать в Видеотеку 🍬';

      $('videoCount').textContent =
        Number(state.catalogStats.videos || 0)
          .toLocaleString('ru-RU');

      const gb =
        Number(state.catalogStats.bytes || 0) / (1024 ** 3);

      $('storageCount').textContent =
        gb >= 1
          ? `${gb.toFixed(1)} ГБ`
          : `${Math.round(gb * 1024)} МБ`;

      // Модерация видна только администратору.
      $('adminNav').classList.toggle(
        'hidden',
        !state.isAdmin
      );

      $('bottomNav').classList.remove('hidden');
      $('loadingScreen').classList.add('hidden');
      $('catalogScreen').classList.remove('hidden');

      renderCategories();
      fillCategorySelects();

    } catch (error) {
      $('loadingScreen').classList.add('hidden');
      $('notTelegramScreen').classList.remove('hidden');
      toast(error.message);
    }
  }

  // СОБЫТИЯ КНОПОК

  document.querySelectorAll('.nav-item').forEach(button => {
    button.addEventListener('click', () => {
      showScreen(button.dataset.screen);
    });
  });

  $('adminNav').addEventListener('click', () => {
    showScreen('admin');
  });

  $('openFavorites').addEventListener('click', () => {
    showScreen('favorites');
  });

  try { tg?.BackButton?.onClick(goBackCategory); } catch (_) {}

  // Запоминаем позицию просмотра и продолжаем с неё.
  (() => {
    const player = $('videoPlayer'); let lastSave = 0;
    const key = () => state.currentVideo ? `vt_pos_${state.currentVideo.id}` : null;
    player.addEventListener('loadedmetadata', () => {
      try {
        const saved = Number(localStorage.getItem(key()));
        if (saved > 5 && saved < player.duration - 10) {
          player.currentTime = saved; toast(`Продолжаем с ${formatDuration(Math.floor(saved))}`);
        }
      } catch (_) {}
    });
    player.addEventListener('timeupdate', () => {
      if (!key() || Date.now() - lastSave < 4000) return; lastSave = Date.now();
      try { localStorage.setItem(key(), String(Math.floor(player.currentTime))); } catch (_) {}
    });
    player.addEventListener('ended', () => { try { localStorage.removeItem(key()); } catch (_) {} });
  })();

  // Тактильный отклик на основные элементы.
  document.addEventListener('click', e => {
    if (e.target.closest('.nav-item, .category-chip, .card-open, .primary-button, .card-heart, .like-button, .breadcrumb-back')) {
      tg?.HapticFeedback?.impactOccurred?.('light');
    }
  }, { passive: true });

  $('showAllGenres').addEventListener('click', () => {
    state.categoryId = 0;
    renderCategories();
    $('videoGrid').replaceChildren();
  });

  $('bonusTopButton').addEventListener('click', () => {
    showScreen('profile');
    setTimeout(claimBonus, 0);
  });

  $('sortSelect').addEventListener('change', () => loadVideos());

  $('closePlayer').addEventListener('click', closePlayer);

  document.querySelectorAll('[data-close-modal]').forEach(node => {
    node.addEventListener('click', closePlayer);
  });

  $('purchaseButton').addEventListener('click', purchaseCurrent);

  $('playerFavorite').addEventListener('click', () => {
    togglePlayerAction('favorite');
  });

  $('playerLike').addEventListener('click', () => {
    togglePlayerAction('like');
  });

  $('bonusButton').addEventListener('click', claimBonus);
  $('copyReferral').addEventListener('click', copyReferral);

  $('categoryForm').addEventListener('submit', addCategory);
  $('megaLinkForm').addEventListener('submit', addMegaLink);
  $('uploadForm').addEventListener('submit', uploadVideo);
  $('userSubmissionForm').addEventListener('submit', uploadUserSubmission);
  bindFilePreview('uploadForm');
  bindFilePreview('userSubmissionForm');
  $('refreshSubmissions').addEventListener('click', loadMySubmissions);
  $('refreshPendingVideos').addEventListener('click', loadPendingVideos);
  $('balanceForm').addEventListener('submit', changeBalance);

  $('setWebhookButton').addEventListener('click', setWebhook);
  $('checkWebhookButton').addEventListener('click', checkWebhook);

  $('refreshAdminVideos').addEventListener('click', loadAdminVideos);
  $('refreshMegaFiles').addEventListener('click', loadMegaFiles);

  document.addEventListener('keydown', event => {
    if (
      event.key === 'Escape' &&
      !$('videoModal').classList.contains('hidden')
    ) {
      closePlayer();
    }
  });

  bootstrap();
})();
