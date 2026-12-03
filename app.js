/* Now Playing — Spotify の再生中の曲・アートワーク・同期歌詞を表示する
 * 認証: Authorization Code Flow with PKCE（クライアントシークレット不要）
 * 曲情報: Spotify Web API  GET /v1/me/player
 * 歌詞:   LRCLIB (https://lrclib.net)  /api/get, /api/search
 * iOS 16 (iPhone 8) の Safari で動くよう、新しすぎる構文は使っていない。
 */
(function () {
  'use strict';

  var VERSION = '0.5.0';
  var SCOPES = 'user-read-playback-state user-read-currently-playing user-modify-playback-state';
  var KEY = {
    clientId: 'cnp.clientId',
    token: 'cnp.token',
    verifier: 'cnp.verifier',
    state: 'cnp.authState',
    settings: 'cnp.settings',
    lyrics: 'cnp.lyrics'
  };
  var LYRICS_CACHE_MAX = 300;          // 端末に保存する歌詞の曲数
  var LYRICS_MISS_TTL = 3 * 24 * 3600e3; // 見つからなかった曲を再検索しない期間

  // リダイレクトURI = このページのURL（index.html は付けない）
  var REDIRECT_URI = location.origin + location.pathname.replace(/index\.html$/, '');

  var $ = function (id) { return document.getElementById(id); };

  /* ---------- 保存 ---------- */
  function load(k, def) {
    try { var v = localStorage.getItem(k); return v == null ? def : JSON.parse(v); } catch (e) { return def; }
  }
  function save(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 容量超過など */ }
  }
  function remove(k) { try { localStorage.removeItem(k); } catch (e) {} }

  // Client ID: config.js に書いてあればそれを優先、なければ端末で入力したもの
  var CONFIG_ID = (window.CNP_CONFIG && window.CNP_CONFIG.clientId || '').trim();
  function normalizeId(s) { return String(s || '').replace(/[\s\u3000]/g, '').toLowerCase(); }
  function validId(s) { return /^[0-9a-f]{32}$/.test(s); }
  function getClientId() { return CONFIG_ID ? normalizeId(CONFIG_ID) : normalizeId(load(KEY.clientId, '')); }

  var settings = Object.assign({ pollMs: 3000, offsetMs: 0, size: 'm', karaoke: true, timeMode: 'remain' }, load(KEY.settings, {}));

  /* ---------- 認証（PKCE） ---------- */
  function randomString(len) {
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
    var a = new Uint8Array(len); crypto.getRandomValues(a);
    var s = ''; for (var i = 0; i < len; i++) s += chars[a[i] % chars.length];
    return s;
  }
  function base64url(buf) {
    var b = new Uint8Array(buf), s = '';
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function form(obj) {
    return Object.keys(obj).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(obj[k]); }).join('&');
  }

  function startLogin() {
    var clientId = getClientId();
    if (!validId(clientId)) { openSettings(); setIdError(clientId ? 'Client ID の形式が違います（32桁の 0-9 と a-f）。今は ' + clientId.length + '桁です。' : 'Client ID を入力してください。'); return; }
    if (!window.crypto || !crypto.subtle) {
      setupMessage('このページは HTTPS で開いてください（ログインに必要です）。');
      return;
    }
    var verifier = randomString(64);
    var st = randomString(16);
    save(KEY.verifier, verifier);
    save(KEY.state, st);
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)).then(function (hash) {
      location.href = 'https://accounts.spotify.com/authorize?' + form({
        response_type: 'code',
        client_id: clientId,
        scope: SCOPES,
        redirect_uri: REDIRECT_URI,
        code_challenge_method: 'S256',
        code_challenge: base64url(hash),
        state: st
      });
    });
  }

  function handleCallback() {
    var p = new URLSearchParams(location.search);
    if (!p.has('code') && !p.has('error')) return Promise.resolve(false);
    history.replaceState(null, '', REDIRECT_URI);
    if (p.get('error')) {
      setupMessage('ログインがキャンセルされました（' + p.get('error') + '）。');
      return Promise.resolve(true);
    }
    if (p.get('state') !== load(KEY.state, null)) {
      setupMessage('ログイン情報が一致しませんでした。もう一度ログインしてください。');
      return Promise.resolve(true);
    }
    return tokenRequest({
      grant_type: 'authorization_code',
      code: p.get('code'),
      redirect_uri: REDIRECT_URI,
      client_id: getClientId(),
      code_verifier: load(KEY.verifier, '')
    }).then(function () {
      remove(KEY.verifier); remove(KEY.state);
      return true;
    }).catch(function (e) {
      setupMessage('ログインに失敗しました: ' + e.message);
      return true;
    });
  }

  function tokenRequest(body) {
    return fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (!res.ok) {
          var err = new Error(j.error_description || j.error || ('HTTP ' + res.status));
          err.code = j.error; err.status = res.status;
          throw err;
        }
        var old = load(KEY.token, {}) || {};
        var t = {
          access: j.access_token,
          refresh: j.refresh_token || old.refresh, // 新しいものが返らなければ前のものを使い続ける
          expiresAt: Date.now() + (j.expires_in || 3600) * 1000,
          scope: j.scope || old.scope || ''
        };
        save(KEY.token, t);
        return t;
      });
    });
  }

  var refreshing = null;
  function getAccessToken(force) {
    var t = load(KEY.token, null);
    if (!t || !t.refresh) return Promise.reject(Object.assign(new Error('未ログイン'), { code: 'no_token' }));
    if (!force && t.access && Date.now() < t.expiresAt - 60e3) return Promise.resolve(t.access);
    if (!refreshing) {
      refreshing = tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: getClientId() })
        .then(function (nt) { refreshing = null; return nt.access; },
              function (e) {
                refreshing = null;
                if (e.code === 'invalid_grant' || e.code === 'invalid_client') remove(KEY.token);
                throw e;
              });
    }
    return refreshing;
  }
  function loggedIn() { var t = load(KEY.token, null); return !!(t && t.refresh); }

  /* ---------- 再生状態 ---------- */
  var st = {
    item: null, trackId: null, isPlaying: false,
    progressMs: 0, fetchedAt: 0, durationMs: 0, device: ''
  };
  var online = true, errorCount = 0, backoffUntil = 0, pollTimer = null;

  function positionMs() {
    if (!st.item) return 0;
    var p = st.progressMs + (st.isPlaying ? performance.now() - st.fetchedAt : 0);
    return Math.max(0, Math.min(p, st.durationMs));
  }

  function fetchPlayer(retried) {
    return getAccessToken(retried).then(function (token) {
      var t0 = performance.now();
      return fetch('https://api.spotify.com/v1/me/player?additional_types=track,episode', {
        headers: { Authorization: 'Bearer ' + token },
        cache: 'no-store'
      }).then(function (res) {
        var t1 = performance.now();
        if (res.status === 204) return { none: true };
        if (res.status === 401 && !retried) return fetchPlayer(true);
        if (res.status === 429) {
          var ra = parseInt(res.headers.get('Retry-After'), 10);
          backoffUntil = Date.now() + (ra > 0 ? ra * 1000 : 15000);
          throw new Error('リクエストが多すぎます（少し待ちます）');
        }
        if (res.status === 403) throw new Error('アクセスが拒否されました（Spotify側のユーザー登録を確認）');
        if (!res.ok) throw new Error('Spotify HTTP ' + res.status);
        return res.json().then(function (j) { j._at = (t0 + t1) / 2; return j; });
      });
    });
  }

  function applyPlayer(j) {
    if (j.none || !j.item) {
      st.item = null; st.trackId = null; st.isPlaying = false;
      st.device = j.device ? j.device.name : '';
      showIdle();
      return;
    }
    var item = j.item;
    var changed = item.id !== st.trackId || (item.uri && st.item && item.uri !== st.item.uri);
    var newPos = j.progress_ms || 0;
    // 同じ曲を再生中で、予測位置との差が小さければ予測を優先（表示が前後にぶれないように）
    var predictedAtFetch = st.progressMs + (j._at - st.fetchedAt);
    var smooth = !changed && st.isPlaying && j.is_playing && Math.abs(predictedAtFetch - newPos) < 400;
    st.item = item;
    st.trackId = item.id;
    st.durationMs = item.duration_ms || 0;
    st.isPlaying = !!j.is_playing;
    st.device = j.device ? j.device.name : '';
    st.shuffle = !!j.shuffle_state;
    st.repeat = j.repeat_state || 'off';
    st.volume = (j.device && j.device.volume_percent != null) ? j.device.volume_percent : null;
    if (!smooth) { st.progressMs = newPos; st.fetchedAt = j._at; }
    if (changed) onTrackChange(item);
    showPlayer();
  }

  function schedulePoll(ms) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, ms);
  }

  function poll() {
    if (document.hidden || !loggedIn()) { schedulePoll(5000); return; }
    if (Date.now() < backoffUntil) { schedulePoll(backoffUntil - Date.now()); return; }
    fetchPlayer(false).then(function (j) {
      if (!online) retryLyricsNow();
      online = true; errorCount = 0;
      applyPlayer(j);
      var next = settings.pollMs;
      if (!st.isPlaying) next = Math.max(next, 5000);
      if (st.isPlaying && st.item) {
        var remain = st.durationMs - positionMs();
        if (remain > 0 && remain < next) next = remain + 400; // 曲の終わりに合わせて取りに行く
      }
      schedulePoll(next);
    }).catch(function (e) {
      if (e.code === 'no_token' || !loggedIn()) { showSetup('もう一度ログインしてください。'); schedulePoll(5000); return; }
      online = false; errorCount++;
      lastError = e.message;
      schedulePoll(Math.min(30000, 2000 * Math.pow(2, Math.min(errorCount, 4))));
    });
  }
  var lastError = '';

  /* ---------- 画面 ---------- */
  function showScreen(name) {
    ['setup', 'player', 'idle'].forEach(function (s) { $(s).classList.toggle('hidden', s !== name); });
    document.body.className = document.body.className.replace(/\bstate-\w+/g, '').trim() + ' state-' + name;
  }
  function setupMessage(msg) { $('setupMsg').textContent = msg; }
  function showSetup(msg) {
    if (msg) setupMessage(msg);
    $('loginBtn').textContent = getClientId() ? 'Spotifyでログイン' : 'まず Client ID を設定';
    showScreen('setup');
    setBackground(null);
  }
  function showIdle() {
    if (!$('idle').classList.contains('hidden')) return;
    showScreen('idle');
    setBackground(null);
  }
  function showPlayer() {
    if (!$('player').classList.contains('hidden')) return;
    showScreen('player');
    if (st.item) setBackground(artUrl(st.item, 'small'));
  }

  function artUrl(item, which) {
    var imgs = (item.album && item.album.images) || item.images || (item.show && item.show.images) || [];
    if (!imgs.length) return '';
    // images は大きい順（640, 300, 64）
    if (which === 'small') return (imgs[1] || imgs[0]).url;
    return imgs[0].url;
  }
  function artistName(item) {
    if (item.artists && item.artists.length) return item.artists.map(function (a) { return a.name; }).join(', ');
    if (item.show) return item.show.name;
    return '';
  }

  var bgCurrent = null;
  function setBackground(url) {
    if (url === bgCurrent) return;
    bgCurrent = url;
    var bg = $('bgArt');
    bg.classList.remove('show');
    if (!url) return;
    setTimeout(function () {
      bg.onload = function () { bg.classList.add('show'); };
      bg.src = url;
    }, 300);
  }

  function setAccentFrom(url) {
    var img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      try {
        var c = document.createElement('canvas'); c.width = c.height = 24;
        var ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, 24, 24);
        var d = ctx.getImageData(0, 0, 24, 24).data;
        // 彩度の高い色を優先して平均
        var r = 0, g = 0, b = 0, w = 0;
        for (var i = 0; i < d.length; i += 4) {
          var mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
          var sat = mx === 0 ? 0 : (mx - mn) / mx;
          var wt = 0.05 + sat * sat * (mx / 255);
          r += d[i] * wt; g += d[i + 1] * wt; b += d[i + 2] * wt; w += wt;
        }
        r /= w; g /= w; b /= w;
        // 暗い色は明るく持ち上げる
        var m = Math.max(r, g, b, 1), k = m < 170 ? 170 / m : 1;
        document.documentElement.style.setProperty('--accent',
          'rgb(' + Math.min(255, r * k | 0) + ',' + Math.min(255, g * k | 0) + ',' + Math.min(255, b * k | 0) + ')');
      } catch (e) { /* 画像のCORSが許可されていない場合は既定色のまま */ }
    };
    img.src = url;
  }

  function onTrackChange(item) {
    $('album').textContent = albumLine(item);
    $('title').textContent = item.name || '';
    $('artist').textContent = artistName(item);
    var big = artUrl(item, 'big');
    $('art').src = big || '';
    if (!$('player').classList.contains('hidden')) setBackground(artUrl(item, 'small'));
    if (big) setAccentFrom(artUrl(item, 'small'));
    if (focusOpen) fillFocus(item);
    updateNext();
    renderLyrics(null, '歌詞を検索中…');
    clearLyricsRetry();
    fetchLyricsFor(item);
  }

  /* ---------- 歌詞の取得と、通信エラー時の再取得 ---------- */
  // 5秒 → 10秒 → 20秒 → 40秒 → 以降60秒ごと。曲が変わったらやめる。通信が戻ったらすぐ再試行
  var RETRY_DELAYS = [5, 10, 20, 40, 60];
  var lyricsRetry = { id: null, n: 0, timer: null };

  function clearLyricsRetry() {
    clearTimeout(lyricsRetry.timer);
    lyricsRetry = { id: null, n: 0, timer: null };
  }
  function fetchLyricsFor(item) {
    var id = item.id;
    loadLyrics(item).then(function (l) {
      if (st.trackId !== id) return; // 検索中に曲が変わった
      clearLyricsRetry();
      renderLyrics(l);
    }).catch(function () {
      if (st.trackId !== id) return;
      var n = lyricsRetry.id === id ? lyricsRetry.n : 0;
      var sec = RETRY_DELAYS[Math.min(n, RETRY_DELAYS.length - 1)];
      clearTimeout(lyricsRetry.timer);
      lyricsRetry = {
        id: id, n: n + 1,
        timer: setTimeout(function () { if (st.trackId === id && st.item) fetchLyricsFor(st.item); }, sec * 1000)
      };
      renderLyrics(null, '歌詞を取得できませんでした（通信エラー）\n' + sec + '秒後にもう一度取得します（' + (n + 1) + '回目）');
    });
  }
  function retryLyricsNow() {
    if (!lyricsRetry.id || lyricsRetry.id !== st.trackId || !st.item) return;
    clearTimeout(lyricsRetry.timer);
    renderLyrics(null, '通信が戻りました。歌詞を取得しています…');
    fetchLyricsFor(st.item);
  }

  /* ---------- 歌詞 ---------- */
  function toMs(mm, ss) { return parseInt(mm, 10) * 60000 + Math.round(parseFloat(ss.replace(':', '.')) * 1000); }

  // 「<00:21.10>眠る」のような単語ごとの時刻（拡張LRC）を読む。なければ null
  function parseWords(rest) {
    var wre = /<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>/g, m, words = [], lastIdx = 0, cur = null, lead = '';
    while ((m = wre.exec(rest)) !== null) {
      var seg = rest.slice(lastIdx, m.index);
      if (cur) cur.text += seg; else lead += seg;
      cur = { t: toMs(m[1], m[2]), text: '' };
      words.push(cur);
      lastIdx = wre.lastIndex;
    }
    if (!cur) return null;
    cur.text += rest.slice(lastIdx);
    var end = null;
    if (!words[words.length - 1].text.trim()) end = words.pop().t; // 最後の空の単語は「歌い終わりの時刻」
    if (!words.length) return null;
    if (lead.trim()) words[0].text = lead + words[0].text;
    words[0].text = words[0].text.replace(/^\s+/, '');
    words[words.length - 1].text = words[words.length - 1].text.replace(/\s+$/, '');
    words = words.filter(function (w) { return w.text.length; });
    return words.length ? { list: words, end: end } : null;
  }

  function parseLrc(text) {
    var out = [];
    var re = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
    text.split(/\r?\n/).forEach(function (raw) {
      var times = [], m, last = 0;
      re.lastIndex = 0;
      while ((m = re.exec(raw)) !== null) {
        if (m.index !== last) break; // 行頭に続くタイムスタンプだけを読む
        times.push(toMs(m[1], m[2]));
        last = re.lastIndex;
      }
      if (!times.length) return;
      var rest = raw.slice(last);
      var words = parseWords(rest);
      var txt = rest.replace(/<\d+:\d+(?:[.:]\d+)?>/g, '').replace(/\s+/g, ' ').trim();
      times.forEach(function (t) {
        var ln = { t: t, text: txt };
        // 単語の時刻がこの行の時刻と大きく離れていたら使わない（同じ行が繰り返し使われている場合）
        if (words && Math.abs(words.list[0].t - t) < 2000) ln.w = words;
        out.push(ln);
      });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
  }

  /* ---------- カラオケ表示：塗る単位（単語または文字）と、その開始・終了時刻 ---------- */
  var CHAR_MS_MAX = 380; // 推定するときの 1文字あたりの上限（間奏の前に塗り終えるため）
  var CHAR_MS_MIN = 60;
  function buildUnits(lines, i) {
    var ln = lines[i], next = lines[i + 1];
    var nextT = next ? next.t : ln.t + 8000;
    if (ln.w) {
      // ① 単語ごとの時刻がある：そのまま使う
      var L = ln.w.list;
      return L.map(function (w, k) {
        var e = k + 1 < L.length ? L[k + 1].t
          : (ln.w.end != null ? ln.w.end : Math.min(nextT, w.t + Math.max(300, Array.from(w.text.trim()).length * CHAR_MS_MAX)));
        return { text: w.text, s: w.t, e: Math.max(e, w.t + 1) };
      });
    }
    // ② 行の時刻しかない：文字数に比例して割り振る（記号・空白は軽く）
    var chars = Array.from(ln.text || '');
    if (!chars.length) return [];
    var weights = chars.map(function (c) {
      return /\s/.test(c) ? 0.3 : /[、。，．,.!?！？・…「」『』()（）"'”“]/.test(c) ? 0.3 : 1;
    });
    var total = weights.reduce(function (a, b) { return a + b; }, 0);
    var gap = nextT - ln.t;
    var span = Math.min(gap - 200, total * CHAR_MS_MAX);
    span = Math.max(span, Math.min(gap, total * CHAR_MS_MIN));
    if (!(span > 0)) span = Math.max(100, gap);
    var acc = 0;
    return chars.map(function (c, k) {
      var u = { text: c, s: ln.t + span * acc / total };
      acc += weights[k];
      u.e = ln.t + span * acc / total;
      return u;
    });
  }

  function cleanTitle(s) {
    return s
      .replace(/\s*[-–—]\s*(\d{4}\s*)?(remaster(ed)?|live|mono|stereo|single|radio|edit|version|mix|from|feat|ver\.).*$/i, '')
      .replace(/\s*[(（\[［].*?(feat|ft\.|with|remaster|ver|version|edit|mix|live|from|tv|movie|映画|ドラマ|主題歌|cm).*?[)）\]］]/ig, '')
      .trim();
  }

  function lrclib(path, params) {
    return fetch('https://lrclib.net/api/' + path + '?' + form(params)).then(function (res) {
      if (res.status === 404) return null;
      if (!res.ok) throw new Error('LRCLIB HTTP ' + res.status);
      return res.json();
    });
  }

  // 曲の長さの差が tol 秒以内の候補から、同期歌詞 → 歌詞のみ → インスト の順に、長さが近いものを選ぶ
  function pickBest(list, durSec, tol) {
    if (!list || !list.length) return null;
    if (tol == null) tol = 3;
    var pool = list.filter(function (x) { return Math.abs((x.duration || 0) - durSec) <= tol; });
    pool.sort(function (a, b) { return Math.abs(a.duration - durSec) - Math.abs(b.duration - durSec); });
    var synced = pool.filter(function (x) { return x.syncedLyrics; });
    if (synced.length) return synced[0];
    var plain = pool.filter(function (x) { return x.plainLyrics || x.instrumental; });
    if (plain.length) return plain[0];
    return null;
  }

  function toLyrics(r) {
    if (!r) return { kind: 'none' };
    var src = { track: r.trackName, artist: r.artistName, dur: Math.round(r.duration || 0) };
    if (r.instrumental) return { kind: 'instrumental', src: src };
    if (r.syncedLyrics) return { kind: 'synced', lines: parseLrc(r.syncedLyrics), src: src };
    if (r.plainLyrics) return { kind: 'plain', text: r.plainLyrics, src: src };
    return { kind: 'none' };
  }

  function getLyricsCache() { return load(KEY.lyrics, {}) || {}; }
  function putLyricsCache(id, lyr) {
    var c = getLyricsCache();
    c[id] = { at: Date.now(), l: lyr };
    var ids = Object.keys(c);
    if (ids.length > LYRICS_CACHE_MAX) {
      ids.sort(function (a, b) { return c[a].at - c[b].at; });
      ids.slice(0, ids.length - LYRICS_CACHE_MAX).forEach(function (k) { delete c[k]; });
    }
    save(KEY.lyrics, c);
  }

  // Spotify の英語表記の曲名・アーティスト名（日本語表記で見つからないときの再検索用）
  function fetchEnglishNames(id) {
    return getAccessToken(false).then(function (tok) {
      return fetch('https://api.spotify.com/v1/me/player/currently-playing', {
        headers: { Authorization: 'Bearer ' + tok, 'Accept-Language': 'en' }, cache: 'no-store'
      });
    }).then(function (res) { return res.status === 200 ? res.json() : null; })
      .then(function (j) {
        if (!j || !j.item || j.item.id !== id) return null;
        return { name: j.item.name, artist: (j.item.artists && j.item.artists[0]) ? j.item.artists[0].name : '' };
      }).catch(function () { return null; });
  }

  function loadLyrics(item) {
    if (item.type === 'episode') return Promise.resolve({ kind: 'episode' });
    var cached = getLyricsCache()[item.id];
    // 旧版で「見つからない」と保存した曲（検索記録なし）は探し直す
    if (cached && (cached.l.manual || cached.l.kind !== 'none' || (cached.l.diag && Date.now() - cached.at < LYRICS_MISS_TTL))) {
      return Promise.resolve(cached.l);
    }
    var name = item.name, artist = (item.artists && item.artists[0]) ? item.artists[0].name : '';
    var album = item.album ? item.album.name : '';
    var dur = Math.round((item.duration_ms || 0) / 1000);
    var clean = cleanTitle(name);

    // 検索の記録（見つからなかったときに画面に出す）
    var diag = { name: name, artist: artist, dur: dur, seen: 0, durs: [], en: null };
    var all = [], seenIds = {};
    function collect(list) {
      (list || []).forEach(function (x) {
        if (seenIds[x.id]) return;
        seenIds[x.id] = 1; all.push(x); diag.seen++;
      });
      return list;
    }
    function search(params) {
      return lrclib('search', params).then(function (l) { collect(l); return pickBest(l, dur); });
    }

    // 1) 完全一致 → 2) 曲名+アーティスト → 3) 整形した曲名+アーティスト → 4) キーワード
    // → 5) 英語表記で再検索 → 6) 長さの許容を ±10秒 に広げて、それまでの候補から選ぶ
    var steps = [
      function () { return lrclib('get', { track_name: name, artist_name: artist, album_name: album, duration: dur }).then(function (r) { if (r) collect([r]); return r && Math.abs((r.duration || 0) - dur) <= 3 ? r : null; }); },
      function () { return search({ track_name: name, artist_name: artist }); },
      function () { return clean !== name ? search({ track_name: clean, artist_name: artist }) : null; },
      function () { return search({ q: clean + ' ' + artist }); },
      function () {
        return fetchEnglishNames(item.id).then(function (en) {
          if (!en || (en.name === name && en.artist === artist)) return null;
          diag.en = en;
          var ec = cleanTitle(en.name);
          return search({ track_name: ec, artist_name: en.artist }).then(function (r) {
            return r || search({ q: ec + ' ' + en.artist });
          });
        });
      },
      function () {
        var r = pickBest(all, dur, 10);
        if (r) r._approx = true;
        return r;
      }
    ];
    var i = 0;
    function next() {
      if (i >= steps.length) return Promise.resolve(null);
      return Promise.resolve(steps[i++]()).then(function (r) { return r || next(); });
    }
    return next().then(function (r) {
      var lyr = toLyrics(r);
      if (r && r._approx) lyr.approx = true;
      if (lyr.kind === 'none') {
        diag.durs = all.map(function (x) { return Math.round(x.duration || 0); })
          .sort(function (a, b) { return Math.abs(a - dur) - Math.abs(b - dur); }).slice(0, 3);
        lyr.diag = diag;
      }
      putLyricsCache(item.id, lyr);
      return lyr;
    });
  }

  var lyr = null, activeIdx = -2;
  function renderLyrics(l, note) {
    lyr = l; activeIdx = -2;
    var box = $('lyrics'), inner = $('lyricsInner');
    inner.innerHTML = '';
    manual = false; clearTimeout(manualTimer); stopInertia();
    $('backBtn').classList.add('hidden');
    document.body.classList.remove('manual-on');
    setY(0, false);
    box.classList.remove('plain'); box.classList.remove('karaoke'); box.classList.remove('info');
    document.body.classList.remove('info-on');
    var msg = note;
    if (!l && !msg) msg = '';
    if (l) {
      if (l.kind === 'synced' && l.lines.length) {
        box.classList.toggle('karaoke', !!settings.karaoke);
        l.lines.forEach(function (ln, i) {
          var d = document.createElement('div');
          d.className = 'line';
          if (settings.karaoke && ln.text) {
            d._units = buildUnits(l.lines, i);
            d._spans = d._units.map(function (u) {
              var sp = document.createElement('span');
              sp.className = 'u';
              sp.textContent = u.text;
              d.appendChild(sp);
              return sp;
            });
          } else {
            d.textContent = ln.text || '♪';
          }
          inner.appendChild(d);
        });
        return;
      }
      if (l.kind === 'plain') {
        box.classList.add('plain');
        l.text.split(/\r?\n/).forEach(function (t) {
          var d = document.createElement('div');
          d.className = 'line';
          d.textContent = t || ' ';
          inner.appendChild(d);
        });
        return;
      }
      if (l.kind === 'none' || l.kind === 'instrumental' || l.kind === 'episode') {
        box.classList.add('info');
        document.body.classList.add('info-on');
        renderInfoPanel(l);
        return;
      }
    }
    if (msg) {
      var n = document.createElement('div');
      n.className = 'lyric-note';
      n.textContent = msg;
      inner.appendChild(n);
    }
  }

  /* ---------- 歌詞がないときの情報パネル（次の曲・この曲・再生状態） ---------- */
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function fmtDate(d) {
    if (!d) return '';
    var p = d.split('-');
    if (p.length === 3) return parseInt(p[0], 10) + '年' + parseInt(p[1], 10) + '月' + parseInt(p[2], 10) + '日';
    if (p.length === 2) return parseInt(p[0], 10) + '年' + parseInt(p[1], 10) + '月';
    return p[0] + '年';
  }
  function playStateText() {
    var l1 = [], l2 = [];
    if (st.device) l1.push(st.device);
    if (st.volume != null) l1.push('音量 ' + st.volume + '%');
    l2.push('シャッフル ' + (st.shuffle ? 'オン' : 'オフ'));
    l2.push('リピート ' + ({ off: 'オフ', context: 'すべて', track: '1曲' }[st.repeat] || 'オフ'));
    // 項目の途中では改行しないよう、1項目ずつ nowrap の span にする
    return l1.concat(l2).map(function (t) { return '<span class="nw">' + escapeHtml(t) + '</span>'; }).join(' ');
  }

  var queueCache = { id: null, list: null, p: null };
  function getQueue(id) {
    if (queueCache.id === id && (queueCache.list || queueCache.p)) return queueCache.list ? Promise.resolve(queueCache.list) : queueCache.p;
    var p = fetchQueue().then(function (list) {
      if (queueCache.id === id) { queueCache.list = list; queueCache.p = null; }
      return list;
    }, function (e) { if (queueCache.id === id) queueCache.p = null; throw e; });
    queueCache = { id: id, list: null, p: p };
    return p;
  }
  function updateNext() {
    var id = st.trackId, box = $('nextBox');
    if (!id) { box.classList.add('hidden'); return; }
    getQueue(id).then(function (list) {
      if (st.trackId !== id) return;
      var q = list && list[0];
      if (!q) { box.classList.add('hidden'); return; }
      $('nextName').textContent = q.name || '';
      $('nextArtist').textContent = artistName(q);
      var u = artUrl(q, 'small');
      if (u) $('nextArt').src = u;
      box.classList.remove('hidden');
    }).catch(function () { if (st.trackId === id) box.classList.add('hidden'); });
  }
  function fetchQueue() {
    return getAccessToken(false).then(function (tok) {
      return fetch('https://api.spotify.com/v1/me/player/queue', { headers: { Authorization: 'Bearer ' + tok }, cache: 'no-store' });
    }).then(function (res) { return res.ok ? res.json() : null; })
      .then(function (j) { return j && j.queue ? j.queue.slice(0, 3) : []; });
  }

  // 情報パネルの文字の基準（--u, px）を、歌詞の欄の高さに収まる最大値に合わせる（二分探索）
  function fitInfoPanel() {
    var box = $('lyrics'), panel = box.querySelector('.info-panel');
    if (!panel || !box.clientHeight) return;
    var limitH = box.clientHeight * 0.96;
    var lo = 2, hi = Math.max(3, Math.min(box.clientHeight / 40, box.clientWidth / 38));
    for (var i = 0; i < 10; i++) {
      var mid = (lo + hi) / 2;
      panel.style.setProperty('--u', mid + 'px');
      if (panel.offsetHeight <= limitH && panel.scrollWidth <= box.clientWidth + 1) lo = mid; else hi = mid;
    }
    panel.style.setProperty('--u', lo + 'px');
  }

  function renderInfoPanel(l) {
    var inner = $('lyricsInner'), item = st.item;
    var panel = el('div', 'info-panel');

    var head = el('div', 'info-head');
    head.appendChild(el('span', 'info-title',
      { none: '歌詞が登録されていません', instrumental: '♪ インストゥルメンタル', episode: 'ポッドキャスト' }[l.kind]));
    if (l.kind !== 'episode') head.appendChild(el('span', 'lyric-hint', '歌詞を探す'));
    panel.appendChild(head);
    var grid = el('div', 'info-grid');
    panel.appendChild(grid);
    var side = el('div', 'info-col');

    // 次の曲
    var qsec = el('div', 'info-sec');
    qsec.appendChild(el('div', 'info-label', '次の曲'));
    var qlist = el('div', 'info-queue');
    qlist.appendChild(el('div', 'info-dim', '読み込み中…'));
    qsec.appendChild(qlist);
    grid.appendChild(qsec);
    grid.appendChild(side);

    // この曲
    if (item) {
      var a = item.album || {};
      var facts = [], mid = [];
      if (a.name) facts.push('アルバム「' + a.name + '」');
      if (item.track_number && a.total_tracks) mid.push(item.track_number + '曲目／全' + a.total_tracks + '曲');
      if (item.duration_ms) mid.push(fmtSec(item.duration_ms / 1000));
      if (mid.length) facts.push(mid.join(' ・ '));
      if (a.release_date) facts.push(fmtDate(a.release_date) + ' 発売');
      var tsec = el('div', 'info-sec');
      tsec.appendChild(el('div', 'info-label', 'この曲'));
      tsec.appendChild(el('div', 'info-text', facts.join('\n')));
      side.appendChild(tsec);
    }

    // 再生状態（tick で更新）
    var psec = el('div', 'info-sec');
    psec.appendChild(el('div', 'info-label', '再生'));
    var pt = el('div', 'info-text info-play');
    pt.innerHTML = playStateText();
    pt.id = 'infoPlay';
    psec.appendChild(pt);
    side.appendChild(psec);

    // 検索の記録（小さく）
    if (l.kind === 'none' && l.diag) {
      var d = l.diag;
      var t = '検索: ' + d.name + ' ／ ' + d.artist + ' ／ ' + fmtSec(d.dur) + ' ・ LRCLIBの候補 ' + d.seen + '件';
      if (d.seen) t += '（長さが近い順: ' + d.durs.map(fmtSec).join(', ') + '）';
      panel.appendChild(el('div', 'lyric-diag', t));
    }
    inner.appendChild(panel);
    fitInfoPanel();

    // 次の曲を取得（曲ごとに1回）
    var id = st.trackId;
    var show = function (list) {
      qlist.innerHTML = '';
      if (!list || !list.length) { qlist.appendChild(el('div', 'info-dim', '次の曲はありません')); return; }
      list.forEach(function (q) {
        var row = el('div', 'info-q');
        var img = el('img', 'info-q-art'); img.alt = '';
        var u = artUrl(q, 'small'); if (u) img.src = u;
        var tx = el('div', 'info-q-text');
        tx.appendChild(el('div', 'info-q-name', q.name || ''));
        tx.appendChild(el('div', 'info-q-artist', artistName(q)));
        row.appendChild(img); row.appendChild(tx);
        qlist.appendChild(row);
      });
      fitInfoPanel();
    };
    getQueue(id).then(function (list) {
      if (st.trackId !== id) return;
      show(list);
    }).catch(function () {
      if (st.trackId !== id) return;
      qlist.innerHTML = '';
      qlist.appendChild(el('div', 'info-dim', '取得できませんでした（通信エラー）'));
    });
  }

  function fmtSec(sec) { sec = Math.round(sec || 0); return Math.floor(sec / 60) + ':' + pad(sec % 60); }

  /* ---------- 歌詞を手動で選ぶ ---------- */
  function openPick() {
    if (!st.item || st.item.type === 'episode') return;
    var item = st.item;
    $('pickTarget').textContent = item.name + ' ／ ' + artistName(item) + ' ／ ' + fmtSec(st.durationMs / 1000);
    $('pickQuery').value = cleanTitle(item.name) + ' ' + ((item.artists && item.artists[0]) ? item.artists[0].name : '');
    $('pickResults').innerHTML = '';
    $('lyricPick').classList.remove('hidden');
    runPickSearch();
  }
  function runPickSearch() {
    var q = $('pickQuery').value.trim();
    var box = $('pickResults');
    if (!q) return;
    box.innerHTML = '<p class="pick-msg">検索中…</p>';
    var id = st.trackId, dur = st.durationMs / 1000;
    lrclib('search', { q: q }).then(function (list) {
      box.innerHTML = '';
      list = (list || []).slice();
      if (!list.length) { box.innerHTML = '<p class="pick-msg">見つかりませんでした。曲名だけ、アーティスト名だけ、英語表記などで試してください。</p>'; return; }
      // 長さが近い順、同じなら同期歌詞を優先
      list.sort(function (a, b) {
        var da = Math.abs(a.duration - dur), db = Math.abs(b.duration - dur);
        if (Math.abs(da - db) > 2) return da - db;
        return (b.syncedLyrics ? 1 : 0) - (a.syncedLyrics ? 1 : 0);
      });
      list.slice(0, 30).forEach(function (r) {
        var btn = document.createElement('button');
        btn.className = 'pick-item';
        var kind = r.syncedLyrics ? '同期' : r.plainLyrics ? '歌詞のみ' : r.instrumental ? 'インスト' : 'なし';
        var diff = Math.round(r.duration - dur);
        var t1 = document.createElement('div'); t1.className = 'pick-title'; t1.textContent = r.trackName;
        var t2 = document.createElement('div'); t2.className = 'pick-sub';
        t2.textContent = r.artistName + (r.albumName ? ' ／ ' + r.albumName : '') + ' ／ ' + fmtSec(r.duration) +
          (diff ? '（' + (diff > 0 ? '+' : '') + diff + '秒）' : '（長さ一致）') + ' ／ ' + kind;
        btn.appendChild(t1); btn.appendChild(t2);
        btn.onclick = function () {
          var l = toLyrics(r);
          if (l.kind === 'none') return;
          l.manual = true;
          if (Math.abs(diff) > 3) l.approx = true;
          putLyricsCache(id, l);
          if (st.trackId === id) renderLyrics(l);
          closePick();
        };
        box.appendChild(btn);
      });
    }).catch(function (e) {
      box.innerHTML = '';
      var p = document.createElement('p'); p.className = 'pick-msg'; p.textContent = '検索できませんでした: ' + e.message;
      box.appendChild(p);
    });
  }
  function closePick() { $('lyricPick').classList.add('hidden'); }

  function findIndex(lines, t) {
    var lo = 0, hi = lines.length - 1, ans = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (lines[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  function updateLyrics(pos) {
    if (!lyr) return;
    var box = $('lyrics'), inner = $('lyricsInner'), kids = inner.children;
    if (lyr.kind === 'synced') {
      var idx = findIndex(lyr.lines, pos + settings.offsetMs);
      if (idx === activeIdx) return;
      activeIdx = idx;
      for (var i = 0; i < kids.length; i++) {
        kids[i].classList.toggle('active', i === idx);
        kids[i].classList.toggle('past', i < idx);
      }
      var target = kids[Math.max(idx, 0)];
      if (target && !manual) {
        // 今の行を歌詞の欄のどの高さに置くか（CSS の --lyric-anchor。既定は上から38%）
        var anchor = parseFloat(getComputedStyle(box).getPropertyValue('--lyric-anchor')) || 0.38;
        setY(target.offsetTop + target.offsetHeight / 2 - box.clientHeight * anchor, true);
      }
    } else if (lyr.kind === 'plain' && st.durationMs && !manual) {
      var maxY = Math.max(0, inner.scrollHeight - box.clientHeight);
      var f = Math.min(1, Math.max(0, (pos - 15000) / Math.max(1, st.durationMs - 30000)));
      setY(maxY * f, true);
    }
  }

  var kRaf = null;
  function karaokeFrame() {
    kRaf = null;
    if (!settings.karaoke || !lyr || lyr.kind !== 'synced' || document.hidden) return;
    var el = $('lyricsInner').children[activeIdx];
    if (el && el._units) {
      var pos = positionMs() + settings.offsetMs;
      for (var k = 0; k < el._units.length; k++) {
        var u = el._units[k];
        var p = pos <= u.s ? 0 : pos >= u.e ? 100 : (pos - u.s) / (u.e - u.s) * 100;
        p = Math.round(p * 2) / 2;
        var sp = el._spans[k];
        if (sp._p !== p) { sp._p = p; sp.style.setProperty('--p', p + '%'); }
      }
    }
    if (st.isPlaying) kRaf = requestAnimationFrame(karaokeFrame);
  }
  function kickKaraoke() { if (!kRaf && settings.karaoke) kRaf = requestAnimationFrame(karaokeFrame); }

  /* ---------- 歌詞の手動スクロール ---------- */
  // 指でなぞると自動追従を止めて自由にスクロール。離して RESUME_MS 経つか「今の行へ」で戻る
  var RESUME_MS = 4000;
  var curY = 0, manual = false, manualTimer = null, inertiaRaf = null;

  function maxScroll() {
    var box = $('lyrics'), inner = $('lyricsInner');
    return Math.max(0, inner.scrollHeight - box.clientHeight * 0.5);
  }
  function setY(y, animate) {
    curY = Math.max(0, Math.min(y, maxScroll()));
    var inner = $('lyricsInner');
    inner.style.transition = animate ? '' : 'none';
    inner.style.transform = 'translateY(' + (-curY) + 'px)';
  }
  function stopInertia() { if (inertiaRaf) cancelAnimationFrame(inertiaRaf); inertiaRaf = null; }
  function beginManual() {
    manual = true;
    clearTimeout(manualTimer);
    stopInertia();
    $('backBtn').classList.remove('hidden');
    document.body.classList.add('manual-on');
  }
  function scheduleResume() {
    clearTimeout(manualTimer);
    manualTimer = setTimeout(endManual, RESUME_MS);
  }
  function endManual() {
    manual = false;
    clearTimeout(manualTimer);
    stopInertia();
    $('backBtn').classList.add('hidden');
    document.body.classList.remove('manual-on');
    activeIdx = -2; // 次の描画で今の行へ戻す
    if (st.item) updateLyrics(positionMs());
  }

  function bindLyricsScroll() {
    var box = $('lyrics');
    var startTouch = 0, lastTouch = 0, lastT = 0, vel = 0, dragging = false;

    box.addEventListener('touchstart', function (e) {
      if (!lyr || e.touches.length !== 1) return;
      startTouch = lastTouch = e.touches[0].clientY;
      lastT = performance.now(); vel = 0; dragging = false;
      stopInertia();
      if (manual) clearTimeout(manualTimer);
    }, { passive: true });

    box.addEventListener('touchmove', function (e) {
      if (!lyr || e.touches.length !== 1) return;
      var y = e.touches[0].clientY;
      if (!dragging) {
        if (Math.abs(y - startTouch) < 6) return; // タップは無視
        dragging = true; beginManual();
      }
      e.preventDefault();
      var now = performance.now(), dy = lastTouch - y, dt = Math.max(1, now - lastT);
      setY(curY + dy, false);
      vel = 0.8 * (dy / dt) + 0.2 * vel; // px/ms
      lastTouch = y; lastT = now;
    }, { passive: false });

    function release() {
      if (!dragging) { if (manual) scheduleResume(); return; }
      dragging = false;
      if (performance.now() - lastT > 100) vel = 0; // 止めてから離したら慣性なし
      var prev = performance.now();
      (function step() {
        var now = performance.now(), dt = now - prev; prev = now;
        vel *= Math.pow(0.995, dt);
        if (Math.abs(vel) < 0.02) { inertiaRaf = null; return; }
        setY(curY + vel * dt, false);
        inertiaRaf = requestAnimationFrame(step);
      })();
      scheduleResume();
    }
    box.addEventListener('touchend', release);
    box.addEventListener('touchcancel', release);

    // PC用：マウスホイール
    box.addEventListener('wheel', function (e) {
      if (!lyr) return;
      e.preventDefault();
      beginManual();
      setY(curY + e.deltaY, false);
      scheduleResume();
    }, { passive: false });

    $('backBtn').onclick = endManual;
  }

  /* ---------- 定期描画 ---------- */
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function tick() {
    var now = new Date();
    var hm = now.getHours() + ':' + pad(now.getMinutes());
    $('clock').textContent = hm;
    $('idleClock').textContent = hm;

    if (st.item) {
      var pos = positionMs();
      $('bar').style.width = (st.durationMs ? pos / st.durationMs * 100 : 0) + '%';
      updateLyrics(pos);
      kickKaraoke();
      updatePlayIcon();
      var cur = fmtSec(Math.floor(pos / 1000));
      var right = settings.timeMode === 'total' ? fmtSec(Math.floor(st.durationMs / 1000))
        : '-' + fmtSec(Math.max(0, Math.ceil((st.durationMs - pos) / 1000)));
      if ($('tCur').textContent !== cur) $('tCur').textContent = cur;
      if ($('tRight').textContent !== right) $('tRight').textContent = right;
      var ip = $('infoPlay');
      if (ip) { var pst = playStateText(); if (ip._h !== pst) { ip._h = pst; ip.innerHTML = pst; } }
      if (focusOpen) updateFocusCaption(cur + ' / ' + fmtSec(Math.floor(st.durationMs / 1000)));
    }

    var s = '';
    if (!online) s = '<span class="warn">● 通信できません</span>';
    else if (st.item && lyr && lyr.approx) s = '<span class="warn">歌詞は長さの違う版</span>';
    if ($('status').innerHTML !== s) $('status').innerHTML = s;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }

  // 焼き付き対策：1分ごとに全体を数px動かす
  function pixelShift() {
    var x = Math.round((Math.random() * 2 - 1) * 6), y = Math.round((Math.random() * 2 - 1) * 6);
    $('stage').style.transform = 'translate(' + x + 'px,' + y + 'px)';
  }

  /* ---------- ジャケットをタップ：レコードが滑り出るフォーカス表示 ---------- */
  var focusOpen = false, focusBusy = false, tiltRaf = null;
  var tilt = { rx: 0, ry: 0, trx: 0, try_: 0, dragging: false };

  function albumLine(item) {
    var a = item.album || {};
    var y = (a.release_date || '').slice(0, 4);
    return [a.name, y].filter(Boolean).join(' ・ ');
  }
  function fillFocus(item) {
    var big = artUrl(item, 'big'), small = artUrl(item, 'small');
    $('fArt').src = big || '';
    $('fLabel').style.backgroundImage = small ? 'url("' + small + '")' : 'none';
    $('fAlbum').textContent = albumLine(item);
    $('fTitle').textContent = item.name || '';
    $('fArtist').textContent = artistName(item);
  }
  function updateFocusCaption(timeText) {
    var line = '';
    if (lyr && lyr.kind === 'synced' && activeIdx >= 0 && lyr.lines[activeIdx]) line = lyr.lines[activeIdx].text || '♪';
    if ($('fLine').textContent !== line) $('fLine').textContent = line;
    if ($('fTime').textContent !== timeText) $('fTime').textContent = timeText;
    $('fDisc').classList.toggle('paused', !st.isPlaying);
  }
  // 中心どうしを合わせる FLIP 変形（from の位置・大きさに見せる）
  function flipTransform(from, to) {
    var dx = (from.left + from.width / 2) - (to.left + to.width / 2);
    var dy = (from.top + from.height / 2) - (to.top + to.height / 2);
    return 'translate(' + dx + 'px,' + dy + 'px) scale(' + (from.width / to.width) + ')';
  }

  function openFocus() {
    if (!st.item || focusOpen || focusBusy) return;
    focusOpen = true; focusBusy = true;
    fillFocus(st.item);
    var fz = $('focus'), jacket = $('fJacket'), art = $('art');
    var from = art.getBoundingClientRect();
    fz.classList.remove('hidden');
    jacket.style.transition = 'none';
    jacket.style.transform = 'none';
    var to = jacket.getBoundingClientRect();
    jacket.style.transform = flipTransform(from, to);
    art.style.visibility = 'hidden';
    void jacket.offsetWidth; // ここで一度描画位置を確定させる
    requestAnimationFrame(function () {
      fz.classList.add('show');
      document.body.classList.add('focus-on');
      jacket.style.transition = 'transform 0.65s cubic-bezier(.2,.85,.25,1)';
      jacket.style.transform = 'rotateX(0deg) rotateY(0deg)';
      setTimeout(function () { $('fRecord').classList.add('out'); }, 280);
      setTimeout(function () {
        jacket.style.transition = 'none';
        focusBusy = false;
        startTilt();
      }, 700);
    });
  }

  function closeFocus() {
    if (!focusOpen || focusBusy) return;
    focusBusy = true;
    stopTilt();
    var fz = $('focus'), jacket = $('fJacket'), art = $('art');
    $('fRecord').classList.remove('out'); // レコードがジャケットに戻る
    setTimeout(function () {
      jacket.style.transition = 'none';
      var cur = jacket.style.transform;
      jacket.style.transform = 'none';
      var to = jacket.getBoundingClientRect();
      jacket.style.transform = cur;
      void jacket.offsetWidth;
      jacket.style.transition = 'transform 0.55s cubic-bezier(.4,0,.2,1)';
      jacket.style.transform = flipTransform(art.getBoundingClientRect(), to);
      fz.classList.remove('show');
      document.body.classList.remove('focus-on');
      setTimeout(function () {
        art.style.visibility = '';
        fz.classList.add('hidden');
        jacket.style.transition = 'none';
        jacket.style.transform = 'none';
        focusOpen = false; focusBusy = false;
      }, 560);
    }, 380);
  }

  // ジャケットの傾き：指でなぞった方向に傾く。触っていないときはゆっくり揺れる
  function startTilt() {
    var t0 = performance.now();
    function frame(now) {
      if (!tilt.dragging) {
        var t = (now - t0) / 1000;
        tilt.trx = Math.sin(t / 2.3 * Math.PI) * 4;
        tilt.try_ = Math.sin(t / 3.1 * Math.PI) * 7;
      }
      tilt.rx += (tilt.trx - tilt.rx) * 0.12;
      tilt.ry += (tilt.try_ - tilt.ry) * 0.12;
      $('fJacket').style.transform = 'rotateX(' + tilt.rx.toFixed(2) + 'deg) rotateY(' + tilt.ry.toFixed(2) + 'deg)';
      var g = $('fGloss');
      g.style.setProperty('--gx', (50 + tilt.ry * 3).toFixed(1) + '%');
      g.style.setProperty('--gy', (50 - tilt.rx * 3).toFixed(1) + '%');
      tiltRaf = requestAnimationFrame(frame);
    }
    tiltRaf = requestAnimationFrame(frame);
  }
  function stopTilt() { if (tiltRaf) cancelAnimationFrame(tiltRaf); tiltRaf = null; tilt.dragging = false; }

  function bindFocus() {
    $('art').addEventListener('click', function () {
      if (performance.now() - swipedAt < 500) return; // スワイプした直後はレコード画面を開かない
      openFocus();
    });
    var fz = $('focus'), sx = 0, sy = 0, moved = false, down = false;
    function setTiltFrom(x, y) {
      var r = $('fJacket').getBoundingClientRect();
      var nx = Math.max(-1, Math.min(1, (x - (r.left + r.width / 2)) / (r.width / 2)));
      var ny = Math.max(-1, Math.min(1, (y - (r.top + r.height / 2)) / (r.height / 2)));
      tilt.try_ = nx * 18; tilt.trx = -ny * 18;
    }
    fz.addEventListener('pointerdown', function (e) {
      down = true; moved = false; sx = e.clientX; sy = e.clientY;
    });
    fz.addEventListener('pointermove', function (e) {
      if (!down || focusBusy) return;
      if (!moved && Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 8) { moved = true; tilt.dragging = true; }
      if (moved) setTiltFrom(e.clientX, e.clientY);
    });
    function up() {
      if (!down) return;
      down = false;
      if (!moved) closeFocus(); // タップで閉じる
      tilt.dragging = false;
    }
    fz.addEventListener('pointerup', up);
    fz.addEventListener('pointercancel', function () { down = false; tilt.dragging = false; });
  }

  /* ---------- お知らせ（画面上部に数秒） ---------- */
  var toastTimer = null;
  function toast(msg, btnText, btnFn, ms) {
    $('toastMsg').textContent = msg;
    var b = $('toastBtn');
    if (btnText) { b.textContent = btnText; b.onclick = function () { hideToast(); btnFn(); }; b.classList.remove('hidden'); }
    else b.classList.add('hidden');
    $('toast').classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, ms || 4000);
  }
  function hideToast() { $('toast').classList.add('hidden'); }

  /* ---------- 再生の操作（再生・一時停止・次・前） ---------- */
  function hasControlScope() {
    var t = load(KEY.token, null);
    return !(t && t.scope && t.scope.indexOf('user-modify-playback-state') < 0);
  }
  function askRelogin() {
    toast('再生を操作するには、ログインし直す必要があります', 'ログインし直す', function () { remove(KEY.token); startLogin(); }, 8000);
  }
  var cmdBusy = false;
  function playerCommand(method, path, retried) {
    if (!hasControlScope()) { askRelogin(); return Promise.resolve(false); }
    return getAccessToken(retried).then(function (tok) {
      return fetch('https://api.spotify.com/v1/me/player/' + path, { method: method, headers: { Authorization: 'Bearer ' + tok } });
    }).then(function (res) {
      if (res.ok) return true;
      if (res.status === 401 && !retried) return playerCommand(method, path, true);
      return res.json().catch(function () { return {}; }).then(function (j) {
        var reason = (j.error && (j.error.reason || j.error.message)) || '';
        if (res.status === 404 || /NO_ACTIVE_DEVICE/i.test(reason)) toast('再生中の端末が見つかりません。iPhoneのSpotifyを開いてください');
        else if (/PREMIUM/i.test(reason)) toast('この操作にはSpotify Premiumが必要です');
        else if (res.status === 403 || /scope/i.test(reason)) askRelogin();
        else if (res.status === 429) toast('操作が多すぎます。少し待ってください');
        else toast('操作できませんでした（' + res.status + '）');
        return false;
      });
    }).catch(function () { toast('通信できないため操作できませんでした'); return false; });
  }
  function afterCommand() { schedulePoll(450); setTimeout(function () { schedulePoll(0); }, 1500); }

  function togglePlay() {
    if (cmdBusy) return;
    cmdBusy = true; setTimeout(function () { cmdBusy = false; }, 500);
    var wasPlaying = st.isPlaying;
    // 先に表示だけ切り替える（すぐ反応したように見せる）
    st.progressMs = positionMs(); st.fetchedAt = performance.now(); st.isPlaying = !wasPlaying;
    updatePlayIcon();
    playerCommand('PUT', wasPlaying ? 'pause' : 'play').then(function (ok) {
      if (!ok) { st.isPlaying = wasPlaying; updatePlayIcon(); }
      afterCommand();
    });
  }
  function skip(dir) {
    if (cmdBusy) return;
    cmdBusy = true; setTimeout(function () { cmdBusy = false; }, 700);
    playerCommand('POST', dir > 0 ? 'next' : 'previous').then(function (ok) { if (ok) afterCommand(); });
  }
  var PLAY_PATH = 'M8 5v14l11-7z', PAUSE_PATH = 'M7 5h4v14H7zM13 5h4v14h-4z';
  function updatePlayIcon() {
    var p = $('playIcon').firstChild, d = st.isPlaying ? PAUSE_PATH : PLAY_PATH;
    if (p.getAttribute('d') !== d) p.setAttribute('d', d);
  }

  // ジャケットを左右にスワイプ：左へ＝次の曲、右へ＝前の曲
  var swipedAt = 0;
  function bindSwipe() {
    var art = $('art'), sx = 0, sy = 0, st0 = 0, down = false;
    art.draggable = false; // 画像のドラッグ（保存用の操作）が始まるとスワイプが途切れるため
    art.addEventListener('dragstart', function (e) { e.preventDefault(); });
    art.addEventListener('pointerdown', function (e) {
      down = true; sx = e.clientX; sy = e.clientY; st0 = performance.now();
      try { art.setPointerCapture(e.pointerId); } catch (err) {}
    });
    art.addEventListener('pointermove', function (e) {
      if (!down) return;
      var dx = e.clientX - sx;
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(e.clientY - sy)) {
        art.style.transition = 'none';
        art.style.transform = 'translateX(' + (dx * 0.35) + 'px) rotate(' + (dx * 0.01) + 'deg)';
      }
    });
    function end(e) {
      if (!down) return;
      down = false;
      var dx = e.clientX - sx, dy = e.clientY - sy, dt = performance.now() - st0;
      var isSwipe = Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 800;
      art.style.transition = 'transform 0.35s cubic-bezier(.2,.8,.2,1), opacity 0.35s';
      if (isSwipe) {
        swipedAt = performance.now();
        var dir = dx < 0 ? 1 : -1;
        // 飛んでいって戻るアニメーション
        art.style.transform = 'translateX(' + (dx < 0 ? -40 : 40) + 'px)';
        art.style.opacity = '0.4';
        setTimeout(function () { art.style.transform = ''; art.style.opacity = ''; }, 250);
        skip(dir);
      } else {
        art.style.transform = '';
      }
    }
    art.addEventListener('pointerup', end);
    art.addEventListener('pointercancel', function () { down = false; art.style.transform = ''; });
    art.style.touchAction = 'pan-y';
  }

  /* ---------- 画面を消さない ---------- */
  var wakeLock = null;
  function requestWakeLock() {
    if (!('wakeLock' in navigator) || document.hidden) return;
    if (wakeLock && !wakeLock.released) return;
    navigator.wakeLock.request('screen').then(function (l) { wakeLock = l; }).catch(function () {});
  }

  /* ---------- 設定画面 ---------- */
  function openSettings() {
    $('clientIdInput').value = getClientId();
    $('clientIdInput').disabled = !!CONFIG_ID;
    setIdError(CONFIG_ID ? 'Client ID は config.js に設定済みです（入力不要）。' : '');
    $('redirectUri').value = REDIRECT_URI;
    $('pollSel').value = String(settings.pollMs);
    $('offsetRange').value = String(settings.offsetMs);
    $('sizeSel').value = settings.size;
    $('karaokeSel').value = settings.karaoke ? 'on' : 'off';
    showOffset();
    $('version').textContent = 'Now Playing v' + VERSION;
    $('repickBtn').classList.toggle('hidden', !st.item || st.item.type === 'episode');
    $('settings').classList.remove('hidden');
  }
  function setIdError(msg) { var e = $('idError'); e.textContent = msg; e.classList.toggle('hidden', !msg); }
  function closeSettings() { $('settings').classList.add('hidden'); }
  function showOffset() {
    var v = parseInt($('offsetRange').value, 10);
    $('offsetVal').textContent = v === 0 ? '（±0秒）' : '（' + (v > 0 ? '+' : '') + (v / 1000).toFixed(1) + '秒' + (v > 0 ? '・早める' : '・遅らせる') + '）';
  }
  function applySizeClass() {
    document.body.classList.remove('size-s', 'size-m', 'size-l');
    document.body.classList.add('size-' + settings.size);
  }

  function bind() {
    $('loginBtn').onclick = startLogin;
    $('setupSettingsBtn').onclick = openSettings;
    $('gear').onclick = openSettings;
    $('closeBtn').onclick = closeSettings;
    $('offsetRange').oninput = showOffset;
    $('copyUri').onclick = function () {
      var el = $('redirectUri'); el.select();
      try {
        if (navigator.clipboard) navigator.clipboard.writeText(el.value);
        else document.execCommand('copy');
        $('copyUri').textContent = 'コピー済み';
      } catch (e) {}
    };
    $('saveBtn').onclick = function () {
      var changedId = false;
      if (!CONFIG_ID) {
        var cid = normalizeId($('clientIdInput').value);
        if (cid && !validId(cid)) {
          setIdError('Client ID の形式が違います（32桁の 0-9 と a-f）。今は ' + cid.length + '桁です。');
          return;
        }
        changedId = cid !== normalizeId(load(KEY.clientId, ''));
        save(KEY.clientId, cid);
      }
      settings.pollMs = parseInt($('pollSel').value, 10) || 3000;
      settings.offsetMs = parseInt($('offsetRange').value, 10) || 0;
      settings.size = $('sizeSel').value;
      var k = $('karaokeSel').value === 'on';
      var kChanged = k !== settings.karaoke;
      settings.karaoke = k;
      save(KEY.settings, settings);
      applySizeClass();
      activeIdx = -2;
      closeSettings();
      if (kChanged && lyr) renderLyrics(lyr);
      if (changedId) { remove(KEY.token); showSetup('Client ID を保存しました。ログインしてください。'); }
    };
    $('logoutBtn').onclick = function () {
      remove(KEY.token);
      st.item = null; st.trackId = null;
      closeSettings();
      showSetup('ログアウトしました。');
    };
    $('clearLyricsBtn').onclick = function () {
      remove(KEY.lyrics);
      $('clearLyricsBtn').textContent = '消去しました';
    };
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { requestWakeLock(); schedulePoll(0); }
    });
    document.addEventListener('click', requestWakeLock);
    window.addEventListener('resize', function () { activeIdx = -2; fitInfoPanel(); });
    bindLyricsScroll();
    $('times').onclick = function () {
      settings.timeMode = settings.timeMode === 'total' ? 'remain' : 'total';
      save(KEY.settings, settings);
    };
    bindFocus();
    bindSwipe();
    $('playBtn').onclick = togglePlay;
    $('nextBtn').onclick = function () { skip(1); };
    $('prevBtn').onclick = function () { skip(-1); };
    $('lyrics').addEventListener('click', function (e) {
      var t = e.target;
      if (t && t.classList && t.classList.contains('lyric-hint') && !manual) openPick();
    });
    window.addEventListener('online', retryLyricsNow);
    $('pickSearch').onclick = runPickSearch;
    $('pickQuery').addEventListener('keydown', function (e) { if (e.key === 'Enter') runPickSearch(); });
    $('pickClose').onclick = closePick;
    $('repickBtn').onclick = function () { closeSettings(); openPick(); };
  }

  /* ---------- 起動 ---------- */
  function init() {
    applySizeClass();
    bind();
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === '127.0.0.1')) {
      // 新しい版の sw.js が有効になったら、1回だけ読み込み直して新しいファイルに切り替える
      var hadController = !!navigator.serviceWorker.controller, reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (!hadController || reloaded || location.search) return;
        reloaded = true;
        location.reload();
      });
      navigator.serviceWorker.register('sw.js').then(function (reg) {
        if (reg && reg.update) reg.update();
      }).catch(function () {});
    }
    handleCallback().then(function () {
      if (!getClientId()) { showSetup('最初に ⚙ から Spotify の Client ID を設定してください。'); }
      else if (!loggedIn()) { showSetup(); }
      else { showIdle(); }
      requestWakeLock();
      poll();
      setInterval(tick, 200);
      setInterval(pixelShift, 60000);
      tick();
    });
  }

  // テスト用に一部を公開（動作には影響しない）
  window.__cnp = { parseLrc: parseLrc, cleanTitle: cleanTitle, pickBest: pickBest, findIndex: findIndex, fmtSec: fmtSec, buildUnits: buildUnits };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
