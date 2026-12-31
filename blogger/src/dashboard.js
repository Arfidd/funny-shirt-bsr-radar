/* Merch Trends dashboard: fetches bsr_shirts.json, polls for new scrapes,
   sorts/filters client-side. Configure through window.BSR_CONFIG. */
(function () {
  'use strict';

  var cfg = Object.assign({
    dataUrl: '',
    pollMinutes: 10,   // how often the page re-checks the JSON
    scrapeHours: 4,    // GitHub Action cadence, used for the "next scrape" hint
    newDays: 3,        // uploads younger than this get a NEW tag
    strongBsr: 300000, // ranks up to this get the yellow tag
    staleDays: 3       // ranks checked longer ago than this are flagged as old
  }, window.BSR_CONFIG || {});

  var root = document.getElementById('bsr-app');
  if (!root) return;
  function $(id) { return document.getElementById(id); }

  var PREF_KEY = 'merch-trends-prefs';
  var DAY = 86400000;
  var state = {
    data: null, stamp: null, loading: false, nextPoll: 0, failures: 0,
    sort: 'bsr', q: '', maxBsr: 1000000, maxAge: 0, maxChecked: 0, niche: 'all', auto: true
  };

  // ---------- prefs (per-viewer convenience only) ----------
  try {
    var saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    ['sort', 'maxBsr', 'maxAge', 'maxChecked', 'niche', 'auto'].forEach(function (k) { if (k in saved) state[k] = saved[k]; });
  } catch (e) { /* storage blocked */ }
  // Saved shirts live in this browser only. A copy of the card is kept, so a shirt
  // stays in the list after the tracker drops it.
  var SAVED_KEY = 'merch-trends-saved';
  var savedMap = {};
  try { savedMap = JSON.parse(localStorage.getItem(SAVED_KEY) || '{}') || {}; } catch (e) { /* storage blocked */ }
  function storeSaved() {
    try { localStorage.setItem(SAVED_KEY, JSON.stringify(savedMap)); return true; } catch (e) { return false; }
  }
  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify({ sort: state.sort, maxBsr: state.maxBsr, maxAge: state.maxAge, maxChecked: state.maxChecked, niche: state.niche, auto: state.auto }));
    } catch (e) { /* ignore */ }
  }

  // ---------- helpers ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function safeUrl(u) { return /^https:\/\//i.test(u || '') ? u : ''; }
  function num(n) { return Number(n).toLocaleString('en-US'); }
  function compact(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'k';
    return String(n);
  }
  function parseDay(iso) { // 'YYYY-MM-DD' -> UTC ms
    if (!iso) return NaN;
    var p = iso.split('-');
    return Date.UTC(+p[0], +p[1] - 1, +p[2]);
  }
  function ageDays(iso) {
    var t = parseDay(iso);
    return isNaN(t) ? null : Math.max(0, Math.floor((Date.now() - t) / DAY));
  }
  function fmtDay(iso) {
    var t = parseDay(iso);
    return isNaN(t) ? 'Unknown' : new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  function ago(ms) {
    var s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.floor(m / 60);
    if (h < 48) return h + ' h ' + (m % 60) + ' min ago';
    return Math.floor(h / 24) + ' days ago';
  }
  // Days since the shown BSR was read from Amazon (null = unknown).
  function rankAge(s) {
    var t = Date.parse(s.bsr_checked_at || s.last_checked || '');
    return isNaN(t) ? null : Math.max(0, (Date.now() - t) / DAY);
  }
  function rankAgeText(d) {
    if (d === null) return 'Rank check time unknown';
    var h = Math.floor(d * 24);
    if (h < 1) return 'Rank checked under 1 hour ago';
    if (h < 48) return 'Rank checked ' + h + (h === 1 ? ' hour ago' : ' hours ago');
    return 'Rank checked ' + Math.floor(d) + ' days ago';
  }
  // Relative BSR change from the oldest to the newest history point; positive = improving.
  function trend(s) {
    var h = (s.bsr_history || []).filter(function (p) { return p && p.bsr > 0; });
    if (h.length < 2) return null;
    var first = h[0].bsr, last = h[h.length - 1].bsr;
    return { from: first, to: last, pct: (first - last) / first, points: h, first: h[0].t, last: h[h.length - 1].t };
  }
  function sparkline(points) {
    var w = 56, hgt = 22, pad = 2;
    var vals = points.map(function (p) { return Math.log10(p.bsr); });
    var min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
    var span = max - min || 1;
    var d = vals.map(function (v, i) {
      var x = pad + (i / (vals.length - 1)) * (w - pad * 2);
      var y = pad + ((v - min) / span) * (hgt - pad * 2); // lower BSR draws higher
      return (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
    }).join(' ');
    var improving = vals[vals.length - 1] <= vals[0];
    return '<svg aria-hidden="true" width="' + w + '" height="' + hgt + '" viewBox="0 0 ' + w + ' ' + hgt + '">' +
      '<path d="' + d + '" fill="none" stroke="' + (improving ? 'var(--bsr-good)' : 'var(--bsr-bad)') +
      '" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }
  var toastTimer;
  function toast(msg) {
    var el = $('bsr-toast');
    el.textContent = msg;
    el.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('is-on'); }, 3200);
  }
  function notice(msg) {
    var el = $('bsr-notice');
    el.hidden = !msg;
    el.textContent = msg || '';
  }
  function setDot(s) { $('bsr-dot').setAttribute('data-state', s); }

  // ---------- data ----------
  function shirts() {
    return ((state.data && state.data.shirts) || []).filter(function (s) { return s && s.bsr > 0; });
  }

  // Same design = same brand and same title once the fit and garment words are gone.
  function designKey(s) {
    var t = String(s.title || s.asin).toLowerCase().replace(/[\u2018\u2019]/g, "'")
      .replace(/^(women's|womens|men's|mens|kids|youth|boys|girls|toddler)\s+/, '')
      .replace(/\s+(v-neck t-shirt|long sleeve t-shirt|raglan baseball tee|t-shirt|tank top|pullover hoodie|zip hoodie|sweatshirt)$/, '');
    return String(s.brand || '').toLowerCase() + '|' + t;
  }
  // One entry per design: its best-ranked listing, with the others in .versions.
  function designs() {
    if (state.designs) return state.designs;
    var groups = {};
    shirts().forEach(function (s) {
      var k = '$' + designKey(s);
      (groups[k] = groups[k] || []).push(s);
    });
    state.designs = Object.keys(groups).map(function (k) {
      var g = groups[k].sort(function (a, b) { return a.bsr - b.bsr; });
      var niches = [].concat.apply([], g.map(function (s) { return s.niches || []; }));
      return Object.assign({}, g[0], { key: k.slice(1), niches: niches, versions: g.slice(1) });
    });
    return state.designs;
  }
  function savedList() {
    var live = {};
    designs().forEach(function (s) { live[s.key] = s; });
    var q = state.q.trim().toLowerCase();
    return Object.keys(savedMap).map(function (k) {
      return live[k] || Object.assign({}, savedMap[k], { key: k, niches: [], versions: [], gone: true });
    }).filter(function (s) { return !q || [s.title, s.brand, s.asin].join(' ').toLowerCase().indexOf(q) !== -1; });
  }
  function rising(niche) {
    return designs().map(function (s) { return { s: s, t: trend(s) }; }).filter(function (x) {
      var c = rankAge(x.s);
      return x.t && x.t.pct >= 0.05 && inNiche(x.s, niche) && x.s.bsr <= 1000000 && c !== null && c <= cfg.staleDays;
    }).sort(function (a, b) { return b.t.pct - a.t.pct; }).slice(0, 4);
  }
  function inNiche(s, id) { return id === 'all' || s.niches.indexOf(id) !== -1; }
  function niches() { return (state.data && state.data.niches) || []; }

  // Designs passing every filter except the niche tab; anyRank also skips the BSR limit.
  function matching(anyRank) {
    var q = state.q.trim().toLowerCase();
    return designs().filter(function (s) {
      if (!anyRank && state.maxBsr && s.bsr > state.maxBsr) return false;
      if (state.maxAge) {
        var a = ageDays(s.date_first_available);
        if (a === null || a > state.maxAge) return false;
      }
      if (state.maxChecked) {
        var c = rankAge(s);
        if (c === null || c > state.maxChecked) return false;
      }
      if (q) {
        var hay = [s.title, s.brand, s.asin].concat(s.versions.map(function (v) { return v.asin; })).join(' ').toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function sorted(list) {
    var byPos = function (a, b) { return (a.search_position || 0) - (b.search_position || 0); };
    var cmp = {
      bsr: function (a, b) { return a.bsr - b.bsr || byPos(a, b); },
      newest: function (a, b) {
        var ta = parseDay(a.date_first_available), tb = parseDay(b.date_first_available);
        if (isNaN(ta) !== isNaN(tb)) return isNaN(ta) ? 1 : -1;
        return (tb - ta) || byPos(a, b);
      },
      movers: function (a, b) {
        var ta = trend(a), tb = trend(b);
        if (!ta !== !tb) return ta ? -1 : 1;
        return ((tb ? tb.pct : 0) - (ta ? ta.pct : 0)) || a.bsr - b.bsr;
      },
      price: function (a, b) {
        var pa = a.price_value, pb = b.price_value;
        if ((pa == null) !== (pb == null)) return pa == null ? 1 : -1;
        return (pa - pb) || a.bsr - b.bsr;
      }
    }[state.sort] || function () { return 0; };
    return list.sort(cmp);
  }

  // ---------- render ----------
  function renderStats() {
    var all = shirts();
    var prices = all.map(function (s) { return s.price_value; }).filter(function (p) { return p > 0; });
    var best = all.reduce(function (m, s) { return !m || s.bsr < m.bsr ? s : m; }, null);
    var checkedToday = all.filter(function (s) { var c = rankAge(s); return c !== null && c <= 1; }).length;
    var stats = [
      [num(designs().length), 'designs with a rank'],
      [best ? '#' + num(best.bsr) : '-', 'best rank'],
      [prices.length ? '$' + (prices.reduce(function (a, b) { return a + b; }, 0) / prices.length).toFixed(2) : '-', 'average price'],
      [num(checkedToday), 'ranks checked in 24 hours']
    ];
    $('bsr-stats').innerHTML = stats.map(function (s) {
      return '<div class="bsr-stat"><span class="bsr-stat-value">' + esc(s[0]) + '</span><span class="bsr-stat-label">' + esc(s[1]) + '</span></div>';
    }).join('');
  }

  function renderRising() {
    var list = state.niche === 'saved' || state.q.trim() ? [] : rising(state.niche);
    $('bsr-rising').hidden = list.length < 2;
    $('bsr-rising-row').innerHTML = list.map(function (x) {
      var s = x.s, days = Math.round((Date.parse(x.t.last) - Date.parse(x.t.first)) / DAY);
      var url = safeUrl(s.url) || 'https://www.amazon.com/dp/' + encodeURIComponent(s.asin), img = safeUrl(s.image);
      return '<a class="bsr-rise" href="' + esc(url) + '" target="_blank" rel="noopener nofollow" title="' + esc(s.title) + '">' +
        (img ? '<img src="' + esc(img) + '" alt="" referrerpolicy="no-referrer">' : '') +
        '<span><b>#' + num(s.bsr) + '</b><i>from #' + compact(x.t.from) + (days >= 1 ? ' in ' + days + (days === 1 ? ' day' : ' days') : '') + '</i>' +
        '<em>' + esc(s.title) + '</em></span></a>';
    }).join('');
  }

  var HEART = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 20.5 4.2 12.7a4.9 4.9 0 0 1 6.9-6.9l.9.9.9-.9a4.9 4.9 0 0 1 6.9 6.9Z"/></svg>';

  function card(s) {
    var url = safeUrl(s.url) || 'https://www.amazon.com/dp/' + encodeURIComponent(s.asin);
    var age = ageDays(s.date_first_available);
    var checked = rankAge(s);
    var old = checked === null || checked > cfg.staleDays;
    var checkedAt = Date.parse(s.bsr_checked_at || s.last_checked || '');
    var tr = trend(s);
    var trendHtml = !tr || tr.from === tr.to ? '' : '<div class="bsr-trend">' + sparkline(tr.points) +
      '<span class="' + (tr.pct > 0 ? 'bsr-up">&#9650; up' : 'bsr-down">&#9660; down') + ' from #' + compact(tr.from) + '</span></div>';
    var sub = (s.sub_ranks || []).slice(0, 2).map(function (r) {
      return '#' + num(r.rank) + ' in ' + esc(r.category);
    }).join('<br>');
    var isSaved = !!savedMap[s.key];
    var img = safeUrl(s.image);
    var versions = s.versions.length
      ? '<div class="bsr-versions"><span>+' + s.versions.length + (s.versions.length === 1 ? ' version' : ' versions') + '</span>' +
        s.versions.slice(0, 4).map(function (v) {
          var u = safeUrl(v.url) || 'https://www.amazon.com/dp/' + encodeURIComponent(v.asin), i = safeUrl(v.image);
          var label = '#' + num(v.bsr) + (v.price ? ', ' + v.price : '') + ' - ' + v.title;
          return '<a href="' + esc(u) + '" target="_blank" rel="noopener nofollow" title="' + esc(label) + '" aria-label="' + esc(label) + '">' +
            (i ? '<img src="' + esc(i) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '#' + compact(v.bsr)) + '</a>';
        }).join('') + '</div>'
      : '';
    return '<article class="bsr-card">' +
      '<a class="bsr-thumb" href="' + esc(url) + '" target="_blank" rel="noopener nofollow">' +
        (img ? '<img src="' + esc(img) + '" alt="' + esc(s.title) + '" loading="lazy" referrerpolicy="no-referrer">' : '') +
      '</a>' +
      '<span class="bsr-badge' + (s.bsr <= cfg.strongBsr ? ' is-strong' : '') + '" title="Best Sellers Rank in ' + esc(s.bsr_category || 'Amazon') + '">#' + num(s.bsr) + '</span>' +
      '<button class="bsr-save" type="button" data-save="' + esc(s.key) + '" aria-pressed="' + isSaved + '" aria-label="Save ' + esc(s.title) + '">' + HEART + '</button>' +
      '<div class="bsr-body">' +
        '<div class="bsr-brandline">' + esc(s.brand || 'Unknown brand') + '</div>' +
        '<h3 class="bsr-name"><a href="' + esc(url) + '" target="_blank" rel="noopener nofollow" title="' + esc(s.title) + '">' + esc(s.title || s.asin) + '</a></h3>' +
        '<div class="bsr-meta"><span class="bsr-price">' + esc(s.price || 'No price') + '</span>' +
          '<span title="Date first available on Amazon">' + (age !== null && age <= cfg.newDays ? '<span class="bsr-new">New</span> ' : '') + fmtDay(s.date_first_available) + '</span></div>' +
        (sub ? '<div class="bsr-rankline">' + sub + '</div>' : '') +
        trendHtml +
        '<div class="bsr-checked' + (old ? ' is-old' : '') + '"' + (isNaN(checkedAt) ? '' : ' title="' + esc(new Date(checkedAt).toUTCString()) + '"') + '>' +
          rankAgeText(checked) + (s.gone ? ', no longer tracked' : old ? ', may have changed' : '') + '</div>' +
        versions +
        '<div class="bsr-actions">' +
          '<button class="bsr-btn" type="button" data-copy="' + esc(s.asin) + '">Copy ASIN</button>' +
          '<a class="bsr-btn bsr-btn-primary" href="' + esc(url) + '" target="_blank" rel="noopener nofollow">View listing</a>' +
        '</div>' +
      '</div></article>';
  }

  function render() {
    var tabs = niches(), onSaved = state.niche === 'saved';
    if (!onSaved && !tabs.some(function (n) { return n.id === state.niche; })) state.niche = 'all';
    var here = function (s) { return inNiche(s, state.niche); };
    var pool = matching(false);
    var list = sorted(onSaved ? savedList() : pool.filter(here));
    var total = onSaved ? Object.keys(savedMap).length : designs().filter(here).length;
    var weak = !onSaved && state.maxBsr ? matching(true).filter(here).length - list.length : 0;
    var grid = $('bsr-grid'), empty = $('bsr-empty');
    ['bsr-max', 'bsr-age', 'bsr-checked'].forEach(function (id) { $(id).hidden = onSaved; });
    renderStats();
    renderTabs(tabs, pool);
    renderRising();
    grid.innerHTML = list.map(card).join('');
    empty.hidden = list.length > 0;
    if (!list.length) {
      empty.textContent = onSaved && !total
        ? 'Nothing saved yet. Tap the heart on a shirt to keep it here, in this browser.'
        : total ? 'No shirts match these filters. Try a higher rank limit or another niche.'
        : 'No ranked shirts here yet. New ones appear after their first sale.';
    }
    $('bsr-count').innerHTML = !total ? '' : onSaved
      ? num(total) + (total === 1 ? ' saved shirt' : ' saved shirts') + ', kept in this browser'
      : 'Showing ' + num(list.length) + ' of ' + num(total) + ' designs' +
        (weak ? '. ' + num(weak) + ' ranked worse than ' + compact(state.maxBsr) + ' are hidden. <button class="bsr-link" data-show-weak="1" type="button">Show them</button>' : '');
    syncSort();
  }

  function renderTabs(tabs, pool) {
    var el = $('bsr-niches');
    el.hidden = !tabs.length;
    el.innerHTML = [{ id: 'all', label: 'All shirts' }].concat(tabs, [{ id: 'saved', label: 'Saved' }]).map(function (n) {
      var c = n.id === 'saved' ? Object.keys(savedMap).length : pool.filter(function (s) { return inNiche(s, n.id); }).length;
      return '<button type="button"' + (n.id === 'saved' ? ' class="bsr-tab-saved"' : '') + ' data-niche="' + esc(n.id) + '" aria-pressed="' + (n.id === state.niche) + '">' +
        esc(n.label) + ' <span>' + num(c) + '</span></button>';
    }).join('');
  }

  function syncSort() {
    Array.prototype.forEach.call($('bsr-sort').querySelectorAll('button'), function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-sort') === state.sort));
    });
  }

  function renderClock() {
    var upd = $('bsr-updated');
    if (state.stamp) {
      var t = Date.parse(state.stamp);
      var next = t + cfg.scrapeHours * 3600000;
      upd.textContent = 'Updated ' + ago(t);
      upd.title = new Date(t).toUTCString() + ' | next scrape due ' + new Date(next).toUTCString();
    }
  }

  // ---------- fetching ----------
  function load(manual) {
    if (state.loading) return;
    if (!cfg.dataUrl || /YOUR_GITHUB_USER/.test(cfg.dataUrl)) {
      setDot('error');
      $('bsr-updated').textContent = 'Not configured';
      notice('Set BSR_CONFIG.dataUrl to the raw GitHub URL of data/bsr_shirts.json.');
      $('bsr-grid').innerHTML = '';
      return;
    }
    state.loading = true;
    setDot('loading');
    $('bsr-refresh').disabled = true;
    var sep = cfg.dataUrl.indexOf('?') === -1 ? '?' : '&';
    fetch(cfg.dataUrl + sep + '_=' + Date.now(), { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        var changed = data.last_updated !== state.stamp;
        var hadData = !!state.stamp;
        state.data = data;
        state.designs = null;
        state.stamp = data.last_updated || null;
        state.failures = 0;
        notice('');
        setDot('ok');
        if (changed || manual) render();
        if (changed && hadData) toast('New scrape loaded - ' + shirts().length + ' shirts');
        else if (manual) toast(changed ? 'Data loaded' : 'Already up to date');
      })
      .catch(function (err) {
        state.failures++;
        setDot('error');
        if (!state.data) {
          $('bsr-grid').innerHTML = '';
          $('bsr-updated').textContent = 'Could not load data';
        }
        notice('Could not load BSR data (' + err.message + '). ' + (state.data ? 'Showing the last loaded copy; ' : '') + 'retrying automatically.');
      })
      .then(function () {
        state.loading = false;
        $('bsr-refresh').disabled = false;
        // Back off up to 4x the poll interval after repeated failures.
        state.nextPoll = Date.now() + cfg.pollMinutes * 60000 * Math.min(4, Math.pow(2, state.failures ? state.failures - 1 : 0));
        renderClock();
      });
  }

  // ---------- events ----------
  $('bsr-sort').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-sort]');
    if (!b) return;
    state.sort = b.getAttribute('data-sort');
    savePrefs();
    render();
  });
  $('bsr-niches').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-niche]');
    if (!b) return;
    state.niche = b.getAttribute('data-niche');
    savePrefs();
    render();
    var on = $('bsr-niches').querySelector('[aria-pressed="true"]');
    if (on) on.focus({ preventScroll: true });
  });
  $('bsr-count').addEventListener('click', function (e) {
    if (!e.target.closest('[data-show-weak]')) return;
    state.maxBsr = 0;
    $('bsr-max').value = '0';
    savePrefs();
    render();
  });
  function toggleSave(btn) {
    var key = btn.getAttribute('data-save'), was = savedMap[key];
    if (was) delete savedMap[key];
    else {
      var s = designs().filter(function (d) { return d.key === key; })[0];
      if (!s) return;
      savedMap[key] = {};
      ['asin', 'title', 'brand', 'image', 'url', 'price', 'price_value', 'bsr', 'bsr_category', 'sub_ranks', 'date_first_available', 'bsr_checked_at']
        .forEach(function (f) { savedMap[key][f] = s[f]; });
    }
    if (!storeSaved()) {
      if (was) savedMap[key] = was; else delete savedMap[key];
      return toast('Your browser is blocking saved shirts');
    }
    toast(was ? 'Removed from Saved' : 'Saved');
    if (state.niche === 'saved') return render();
    btn.setAttribute('aria-pressed', String(!was));
    $('bsr-niches').querySelector('[data-niche="saved"] span').textContent = num(Object.keys(savedMap).length);
  }
  var qTimer;
  $('bsr-q').addEventListener('input', function (e) {
    clearTimeout(qTimer);
    qTimer = setTimeout(function () { state.q = e.target.value; render(); }, 150);
  });
  $('bsr-max').addEventListener('change', function (e) { state.maxBsr = +e.target.value; savePrefs(); render(); });
  $('bsr-age').addEventListener('change', function (e) { state.maxAge = +e.target.value; savePrefs(); render(); });
  $('bsr-checked').addEventListener('change', function (e) { state.maxChecked = +e.target.value; savePrefs(); render(); });
  $('bsr-auto').addEventListener('change', function (e) { state.auto = e.target.checked; savePrefs(); renderClock(); });
  $('bsr-refresh').addEventListener('click', function () { load(true); });
  $('bsr-grid').addEventListener('click', function (e) {
    var heart = e.target.closest('[data-save]');
    if (heart) return toggleSave(heart);
    var b = e.target.closest('[data-copy]');
    if (!b) return;
    var asin = b.getAttribute('data-copy');
    var done = function () { toast('Copied ' + asin); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(asin).then(done, function () { window.prompt('Copy ASIN', asin); });
    } else {
      window.prompt('Copy ASIN', asin);
    }
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && state.auto && Date.now() >= state.nextPoll) load(false);
  });

  // Restore controls from prefs, then start.
  $('bsr-max').value = String(state.maxBsr);
  $('bsr-age').value = String(state.maxAge);
  $('bsr-checked').value = String(state.maxChecked);
  $('bsr-auto').checked = !!state.auto;
  syncSort();

  setInterval(function () {
    if (state.auto && !document.hidden && !state.loading && state.nextPoll && Date.now() >= state.nextPoll) load(false);
    renderClock();
  }, 1000);
  load(false);
})();
