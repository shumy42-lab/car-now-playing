/* Now Playing — Spotify の再生中の曲・アートワーク・同期歌詞を表示する
 * 認証: Authorization Code Flow with PKCE（クライアントシークレット不要）
 * 曲情報: Spotify Web API  GET /v1/me/player
 * 歌詞:   LRCLIB (https://lrclib.net)  /api/get, /api/search
 * iOS 16 (iPhone 8) の Safari で動くよう、新しすぎる構文は使っていない。
 */
(function () {
  'use strict';

  var VERSION = '0.1.0';
  var SCOPES = 'user-read-playback-state user-read-currently-playing';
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

  var settings = Object.assign({ pollMs: 3000, offsetMs: 0, size: 'm' }, load(KEY.settings, {}));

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
    var clientId = load(KEY.clientId, '');
    if (!clientId) { openSettings(); return; }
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
      client_id: load(KEY.clientId, ''),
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
          expiresAt: Date.now() + (j.expires_in || 3600) * 1000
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
      refreshing = tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: load(KEY.clientId, '') })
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
    $('loginBtn').textContent = load(KEY.clientId, '') ? 'Spotifyでログイン' : 'まず Client ID を設定';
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
    $('title').textContent = item.name || '';
    $('artist').textContent = artistName(item);
    var big = artUrl(item, 'big');
    $('art').src = big || '';
    if (!$('player').classList.contains('hidden')) setBackground(artUrl(item, 'small'));
    if (big) setAccentFrom(artUrl(item, 'small'));
    renderLyrics(null, '歌詞を検索中…');
    var id = item.id;
    loadLyrics(item).then(function (lyr) {
      if (st.trackId !== id) return; // 検索中に曲が変わった
      renderLyrics(lyr);
    }).catch(function () {
      if (st.trackId !== id) return;
      renderLyrics(null, '歌詞を取得できませんでした（通信エラー）');
    });
  }

  /* ---------- 歌詞 ---------- */
  function parseLrc(text) {
    var out = [];
    var re = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
    text.split(/\r?\n/).forEach(function (raw) {
      var times = [], m, last = 0;
      re.lastIndex = 0;
      while ((m = re.exec(raw)) !== null) {
        if (m.index !== last) break; // 行頭に続くタイムスタンプだけを読む
        times.push(parseInt(m[1], 10) * 60000 + Math.round(parseFloat(m[2].replace(':', '.')) * 1000));
        last = re.lastIndex;
      }
      if (!times.length) return;
      var txt = raw.slice(last).replace(/<\d+:\d+(?:[.:]\d+)?>/g, '').trim();
      times.forEach(function (t) { out.push({ t: t, text: txt }); });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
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

  function pickBest(list, durSec) {
    if (!list || !list.length) return null;
    var near = list.filter(function (x) { return Math.abs((x.duration || 0) - durSec) <= 3; });
    var pool = near.length ? near : [];
    var synced = pool.filter(function (x) { return x.syncedLyrics; });
    if (synced.length) return synced[0];
    var plain = pool.filter(function (x) { return x.plainLyrics || x.instrumental; });
    if (plain.length) return plain[0];
    return null;
  }

  function toLyrics(r) {
    if (!r) return { kind: 'none' };
    if (r.instrumental) return { kind: 'instrumental' };
    if (r.syncedLyrics) return { kind: 'synced', lines: parseLrc(r.syncedLyrics) };
    if (r.plainLyrics) return { kind: 'plain', text: r.plainLyrics };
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

  function loadLyrics(item) {
    if (item.type === 'episode') return Promise.resolve({ kind: 'episode' });
    var cached = getLyricsCache()[item.id];
    if (cached && (cached.l.kind !== 'none' || Date.now() - cached.at < LYRICS_MISS_TTL)) {
      cached.at = Date.now();
      return Promise.resolve(cached.l);
    }
    var name = item.name, artist = (item.artists && item.artists[0]) ? item.artists[0].name : '';
    var album = item.album ? item.album.name : '';
    var dur = Math.round((item.duration_ms || 0) / 1000);
    var clean = cleanTitle(name);

    // 1) 曲名・アーティスト・アルバム・長さで完全一致 → 2) 曲名+アーティストで検索
    // → 3) 整形した曲名で検索 → 4) 曲名だけで検索（長さで絞り込み）
    var steps = [
      function () { return lrclib('get', { track_name: name, artist_name: artist, album_name: album, duration: dur }).then(function (r) { return r && Math.abs((r.duration || 0) - dur) <= 3 ? r : null; }); },
      function () { return lrclib('search', { track_name: name, artist_name: artist }).then(function (l) { return pickBest(l, dur); }); },
      function () { return clean !== name ? lrclib('search', { track_name: clean, artist_name: artist }).then(function (l) { return pickBest(l, dur); }) : null; },
      function () { return lrclib('search', { q: clean + ' ' + artist }).then(function (l) { return pickBest(l, dur); }); }
    ];
    var i = 0;
    function next() {
      if (i >= steps.length) return Promise.resolve(null);
      return Promise.resolve(steps[i++]()).then(function (r) { return r || next(); });
    }
    return next().then(function (r) {
      var lyr = toLyrics(r);
      putLyricsCache(item.id, lyr);
      return lyr;
    });
  }

  var lyr = null, activeIdx = -2;
  function renderLyrics(l, note) {
    lyr = l; activeIdx = -2;
    var box = $('lyrics'), inner = $('lyricsInner');
    inner.innerHTML = '';
    inner.style.transform = 'translateY(0)';
    box.classList.remove('plain');
    var msg = note;
    if (!l && !msg) msg = '';
    if (l) {
      if (l.kind === 'synced' && l.lines.length) {
        l.lines.forEach(function (ln) {
          var d = document.createElement('div');
          d.className = 'line';
          d.textContent = ln.text || '♪';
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
      msg = { instrumental: '♪ インストゥルメンタル', episode: 'ポッドキャスト', none: '歌詞が見つかりませんでした' }[l.kind] || '';
    }
    if (msg) {
      var n = document.createElement('div');
      n.className = 'lyric-note';
      n.textContent = msg;
      inner.appendChild(n);
    }
  }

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
      if (target) {
        var y = target.offsetTop + target.offsetHeight / 2 - box.clientHeight * 0.38;
        inner.style.transform = 'translateY(' + (-Math.max(0, y)) + 'px)';
      }
    } else if (lyr.kind === 'plain' && st.durationMs) {
      var maxY = Math.max(0, inner.scrollHeight - box.clientHeight);
      var f = Math.min(1, Math.max(0, (pos - 15000) / Math.max(1, st.durationMs - 30000)));
      inner.style.transform = 'translateY(' + (-maxY * f) + 'px)';
    }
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
    }

    var s = '';
    if (!online) s = '<span class="warn">● 通信できません（' + escapeHtml(lastError) + '）</span>';
    else if (st.device && st.item) s = escapeHtml(st.device) + (st.isPlaying ? ' で再生中' : '（一時停止中）');
    else if (st.device) s = escapeHtml(st.device);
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

  /* ---------- 画面を消さない ---------- */
  var wakeLock = null;
  function requestWakeLock() {
    if (!('wakeLock' in navigator) || document.hidden) return;
    if (wakeLock && !wakeLock.released) return;
    navigator.wakeLock.request('screen').then(function (l) { wakeLock = l; }).catch(function () {});
  }

  /* ---------- 設定画面 ---------- */
  function openSettings() {
    $('clientIdInput').value = load(KEY.clientId, '');
    $('redirectUri').value = REDIRECT_URI;
    $('pollSel').value = String(settings.pollMs);
    $('offsetRange').value = String(settings.offsetMs);
    $('sizeSel').value = settings.size;
    showOffset();
    $('version').textContent = 'Now Playing v' + VERSION;
    $('settings').classList.remove('hidden');
  }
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
      var cid = $('clientIdInput').value.trim();
      var changedId = cid !== load(KEY.clientId, '');
      save(KEY.clientId, cid);
      settings.pollMs = parseInt($('pollSel').value, 10) || 3000;
      settings.offsetMs = parseInt($('offsetRange').value, 10) || 0;
      settings.size = $('sizeSel').value;
      save(KEY.settings, settings);
      applySizeClass();
      activeIdx = -2;
      closeSettings();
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
    window.addEventListener('resize', function () { activeIdx = -2; });
  }

  /* ---------- 起動 ---------- */
  function init() {
    applySizeClass();
    bind();
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }
    handleCallback().then(function () {
      if (!load(KEY.clientId, '')) { showSetup('最初に ⚙ から Spotify の Client ID を設定してください。'); }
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
  window.__cnp = { parseLrc: parseLrc, cleanTitle: cleanTitle, pickBest: pickBest, findIndex: findIndex };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
