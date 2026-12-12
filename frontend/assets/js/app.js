/*
 * QuietTracker dashboard
 * Live data comes from the backend over WebSocket. Actions (change limit,
 * acknowledge alerts) use the REST API.
 */
(function () {
  'use strict';

  var CFG = window.QT_CONFIG;

  var CHART_WINDOW_MS = 5 * 60 * 1000; // chart shows the last 5 minutes
  var DB_MIN = 30;
  var DB_MAX = 110;
  var MODERATE_FROM = 50;
  var MAX_ALERTS = 100;
  var LEVEL_LABEL = { quiet: 'Quiet', moderate: 'Moderate', loud: 'Too loud', none: 'No data' };

  var els = {
    grid: document.getElementById('deviceGrid'),
    emptyDevices: document.getElementById('emptyDevices'),
    deviceCount: document.getElementById('deviceCount'),
    alertList: document.getElementById('alertList'),
    emptyAlerts: document.getElementById('emptyAlerts'),
    alertBadge: document.getElementById('alertBadge'),
    ackAll: document.getElementById('ackAll'),
    conn: document.getElementById('connStatus'),
    connText: document.getElementById('connText'),
    toasts: document.getElementById('toasts'),
    sound: document.getElementById('soundToggle'),
  };

  var devices = new Map(); // id -> { info, points, currentDb, lastMs, card, refs, drawQueued }
  var alerts = [];
  var wsOpen = false;
  var brokerOk = true;
  var soundOn = false;
  var audioCtx = null;

  // ------------------------------------------------------------ helpers
  function h(tag, props) {
    var el = document.createElement(tag);
    var p = props || {};
    Object.keys(p).forEach(function (key) {
      var value = p[key];
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.indexOf('on') === 0) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value);
    });
    for (var i = 2; i < arguments.length; i++) {
      if (arguments[i]) el.append(arguments[i]);
    }
    return el;
  }

  function clamp01(n) { return Math.min(1, Math.max(0, n)); }
  function fmtDb(n) { return Number(n).toFixed(1); }

  function classify(db, threshold) {
    if (db >= threshold) return 'loud';
    if (db >= MODERATE_FROM) return 'moderate';
    return 'quiet';
  }

  function ago(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 2) return 'just now';
    if (s < 60) return s + 's ago';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    return Math.floor(m / 60) + 'h ago';
  }

  function fmtDateTime(iso) {
    var d = new Date(iso);
    var sameDay = d.toDateString() === new Date().toDateString();
    var time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return sameDay ? time : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + time;
  }

  function api(path, options) {
    var opts = options || {};
    var init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(CFG.API_BASE + path, init).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (body) {
        if (!res.ok) throw new Error((body && body.error) || 'Request failed (' + res.status + ')');
        return body;
      });
    });
  }

  function toast(message, kind) {
    while (els.toasts.children.length >= 4) els.toasts.firstChild.remove();
    var el = h('div', { class: 'toast toast-' + (kind || 'info'), role: kind === 'alert' || kind === 'error' ? 'alert' : 'status', text: message });
    els.toasts.append(el);
    setTimeout(function () {
      el.classList.add('leaving');
      setTimeout(function () { el.remove(); }, 250);
    }, 6000);
  }

  function beep() {
    if (!soundOn) return;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.08, audioCtx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.4);
    } catch (err) { /* sound is optional */ }
  }

  // ------------------------------------------------------------ connection pill
  function renderConnection() {
    var state;
    var text;
    if (!wsOpen) { state = 'down'; text = 'Reconnecting…'; }
    else if (!brokerOk) { state = 'warn'; text = 'Broker offline'; }
    else { state = 'live'; text = 'Live'; }
    els.conn.dataset.state = state;
    els.connText.textContent = text;
  }

  // ------------------------------------------------------------ device cards
  function buildCard(info) {
    var refs = {};
    refs.name = h('h3');
    refs.sub = h('p', { class: 'muted' });
    refs.statusText = h('span', { text: 'Offline' });
    refs.value = h('span', { class: 'db-value', text: '--' });
    refs.tag = h('span', { class: 'level-tag', text: LEVEL_LABEL.none });
    refs.fill = h('div', { class: 'meter-fill' });
    refs.limit = h('div', { class: 'meter-limit', title: 'Noise limit' });
    refs.canvas = h('canvas', { class: 'chart', role: 'img', 'aria-label': 'Noise level over the last 5 minutes' });
    refs.lastSeen = h('span', { class: 'muted', text: 'Waiting for data' });
    refs.input = h('input', { type: 'number', min: '30', max: '120', step: '1', 'aria-label': 'Noise limit in dB' });
    refs.save = h('button', { type: 'submit', class: 'btn btn-small', text: 'Save' });

    var form = h(
      'form',
      { class: 'threshold-form' },
      h('label', {}, document.createTextNode('Limit'), refs.input, document.createTextNode('dB')),
      refs.save
    );

    var card = h(
      'article',
      { class: 'card', 'data-id': info.id, 'data-status': 'offline', 'data-level': 'none' },
      h(
        'div',
        { class: 'card-head' },
        h('div', {}, refs.name, refs.sub),
        h('span', { class: 'status' }, h('span', { class: 'dot' }), refs.statusText)
      ),
      h('div', { class: 'reading' }, refs.value, h('span', { class: 'db-unit', text: 'dB' }), refs.tag),
      h('div', { class: 'meter' }, refs.fill, refs.limit),
      refs.canvas,
      h('div', { class: 'card-foot' }, refs.lastSeen, form)
    );

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      saveThreshold(info.id, refs);
    });

    return { card: card, refs: refs };
  }

  function upsertDevice(info) {
    var d = devices.get(info.id);
    if (!d) {
      var built = buildCard(info);
      d = {
        info: info,
        points: [],
        history: [],
        currentDb: null,
        lastMs: info.last_seen ? Date.parse(info.last_seen) : 0,
        card: built.card,
        refs: built.refs,
        drawQueued: false,
      };
      devices.set(info.id, d);
      els.grid.append(d.card);
      loadHistory(d);
    } else {
      Object.assign(d.info, info);
    }
    if (d.currentDb === null && info.latest_db !== null && info.latest_db !== undefined) {
      d.currentDb = info.latest_db;
    }
    renderDevice(d);
    renderDeviceCount();
    return d;
  }

  function renderDeviceCount() {
    var n = devices.size;
    els.emptyDevices.hidden = n > 0;
    els.deviceCount.textContent = n === 0 ? '' : n + (n === 1 ? ' device' : ' devices');
  }

  function renderDevice(d) {
    var info = d.info;
    var refs = d.refs;
    var online = info.status === 'online';
    var db = d.currentDb;
    // An offline device keeps its last number on screen, but not its colour or "too loud" tag.
    var level = db === null || !online ? 'none' : classify(db, info.threshold_db);

    d.card.dataset.status = online ? 'online' : 'offline';
    d.card.dataset.level = level;

    refs.name.textContent = info.name || info.id;
    refs.sub.textContent = info.location ? info.location + ' · ' + info.id : info.id;
    refs.statusText.textContent = online ? 'Online' : 'Offline';
    refs.value.textContent = db === null ? '--' : fmtDb(db);
    refs.tag.textContent = !online && db !== null ? 'Offline' : LEVEL_LABEL[level];
    refs.fill.style.width = (db === null ? 0 : clamp01((db - DB_MIN) / (DB_MAX - DB_MIN)) * 100) + '%';
    refs.limit.style.left = clamp01((info.threshold_db - DB_MIN) / (DB_MAX - DB_MIN)) * 100 + '%';
    if (document.activeElement !== refs.input) refs.input.value = info.threshold_db;

    renderLastSeen(d);
    scheduleDraw(d);
  }

  function renderLastSeen(d) {
    d.refs.lastSeen.textContent = d.lastMs ? 'Updated ' + ago(Date.now() - d.lastMs) : 'Waiting for data';
  }

  function saveThreshold(id, refs) {
    var value = Number(refs.input.value);
    if (!refs.input.value || !isFinite(value) || value < 30 || value > 120) {
      toast('Enter a limit between 30 and 120 dB.', 'error');
      return;
    }
    refs.save.disabled = true;
    api('/api/devices/' + encodeURIComponent(id), { method: 'PATCH', body: { threshold_db: value } })
      .then(function (device) {
        upsertDevice(device);
        toast('Noise limit saved: ' + fmtDb(device.threshold_db) + ' dB');
      })
      .catch(function (err) { toast(err.message, 'error'); })
      .then(function () { refs.save.disabled = false; });
  }

  // ------------------------------------------------------------ history + live points
  function addPoint(d, t, db) {
    d.points.push({ t: t, db: db });
    var cutoff = t - CHART_WINDOW_MS;
    while (d.points.length && d.points[0].t < cutoff) d.points.shift();
  }

  
  function loadHistory(d) {
    api('/api/devices/' + encodeURIComponent(d.info.id) + '/readings?minutes=1440')
      .then(function (rows) {
        var merged = rows
          .map(function (r) {
            return {
              t: Date.parse(r.recorded_at),
              db: Number(r.db_level)
            };
          })
          .concat(d.points)
          .sort(function (a, b) { return a.t - b.t; })
          .filter(function (p, i, arr) {
            return i === 0 || p.t !== arr[i - 1].t;
          });

        d.history = merged;
        d.points = merged.filter(function (p) {
        return p.t >= Date.now() - CHART_WINDOW_MS;
        });

        renderPastReadings();
        scheduleDraw(d);
      })
      .catch(function () {
        renderPastReadings();
      });
  }

  function renderPastReadings() {
    var body = document.getElementById('historyBody');
    if (!body) return;

    var rows = [];

    devices.forEach(function (d) {
      d.history.forEach(function (p) {
        rows.push({
          name: d.info.name || d.info.id,
          db: p.db,
          time: p.t
        });
      });
    });

    rows.sort(function (a, b) {
      return b.time - a.time;
    });

    body.replaceChildren();

    if (!rows.length) {
      var emptyRow = document.createElement('tr');
      var emptyCell = document.createElement('td');

      emptyCell.colSpan = 3;
      emptyCell.className = 'history-empty';
      emptyCell.textContent = 'No past readings available yet.';

      emptyRow.appendChild(emptyCell);
      body.appendChild(emptyRow);
      return;
    }

    rows.slice(0, 100).forEach(function (item) {
      var tr = document.createElement('tr');

      var nameCell = document.createElement('td');
      nameCell.textContent = item.name;

      var dbCell = document.createElement('td');
      dbCell.textContent = fmtDb(item.db) + ' dB';

      var timeCell = document.createElement('td');
      timeCell.textContent = new Date(item.time).toLocaleString();

      tr.append(nameCell, dbCell, timeCell);
      body.appendChild(tr);
    });
  }


  // ------------------------------------------------------------ chart
  function scheduleDraw(d) {
    if (d.drawQueued) return;
    d.drawQueued = true;
    requestAnimationFrame(function () {
      d.drawQueued = false;
      drawChart(d);
    });
  }

  function drawAll() { devices.forEach(scheduleDraw); }

  function drawChart(d) {
    var canvas = d.refs.canvas;
    var w = canvas.clientWidth;
    var hgt = canvas.clientHeight;
    if (!w || !hgt) return;

    var dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hgt * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);

    var css = getComputedStyle(document.documentElement);
    var colorGrid = css.getPropertyValue('--border').trim();
    var colorText = css.getPropertyValue('--muted').trim();
    var colorLine = css.getPropertyValue('--accent').trim();
    var colorLimit = css.getPropertyValue('--loud').trim();

    var left = 30;
    var top = 6;
    var plotW = w - left - 4;
    var plotH = hgt - top - 6;
    function yOf(db) { return top + (1 - clamp01((db - DB_MIN) / (DB_MAX - DB_MIN))) * plotH; }

    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    [40, 60, 80, 100].forEach(function (v) {
      var y = Math.round(yOf(v)) + 0.5;
      ctx.strokeStyle = colorGrid;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(left + plotW, y);
      ctx.stroke();
      ctx.fillStyle = colorText;
      ctx.fillText(String(v), 2, y);
    });

    // noise limit (dashed)
    var yLimit = Math.round(yOf(d.info.threshold_db)) + 0.5;
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = colorLimit;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(left, yLimit);
    ctx.lineTo(left + plotW, yLimit);
    ctx.stroke();
    ctx.restore();

    var pts = d.points;
    if (pts.length < 2) {
      ctx.fillStyle = colorText;
      ctx.textAlign = 'center';
      ctx.fillText('Waiting for data…', left + plotW / 2, top + plotH / 2);
      ctx.textAlign = 'start';
      return;
    }

    var tMax = pts[pts.length - 1].t;
    var tMin = tMax - CHART_WINDOW_MS;
    function xOf(t) { return left + clamp01((t - tMin) / CHART_WINDOW_MS) * plotW; }

    // area + line
    ctx.beginPath();
    pts.forEach(function (p, i) {
      if (i === 0) ctx.moveTo(xOf(p.t), yOf(p.db));
      else ctx.lineTo(xOf(p.t), yOf(p.db));
    });
    ctx.lineJoin = 'round';
    ctx.strokeStyle = colorLine;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.lineTo(xOf(pts[pts.length - 1].t), top + plotH);
    ctx.lineTo(xOf(pts[0].t), top + plotH);
    ctx.closePath();
    ctx.globalAlpha = 0.12;
    ctx.fillStyle = colorLine;
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // ------------------------------------------------------------ alerts
  function deviceName(id) {
    var d = devices.get(id);
    return d ? d.info.name || id : id;
  }

  function renderAlerts() {
    var unacked = alerts.filter(function (a) { return !a.acknowledged; }).length;
    els.alertBadge.hidden = unacked === 0;
    els.alertBadge.textContent = String(unacked);
    els.ackAll.disabled = unacked === 0;
    els.emptyAlerts.hidden = alerts.length > 0;

    els.alertList.replaceChildren.apply(
      els.alertList,
      alerts.slice(0, MAX_ALERTS).map(function (a) {
        var action;
        if (a.acknowledged) {
          action = h('span', { class: 'ack-label', text: 'Acknowledged' });
        } else {
          action = h('button', {
            type: 'button',
            class: 'btn btn-small',
            text: 'Acknowledge',
            onclick: function (event) { acknowledge(a.id, event.currentTarget); },
          });
        }
        return h(
          'li',
          { class: 'alert', 'data-ack': String(Boolean(a.acknowledged)) },
          h(
            'div',
            { class: 'alert-main' },
            h('strong', { text: deviceName(a.device_id) }),
            h('span', { text: a.message }),
            h('time', { datetime: a.created_at, text: fmtDateTime(a.created_at) })
          ),
          action
        );
      })
    );
  }

  function acknowledge(id, button) {
    button.disabled = true;
    api('/api/alerts/' + id + '/acknowledge', { method: 'PATCH' })
      .then(function () { markAcknowledged(id); })
      .catch(function (err) { button.disabled = false; toast(err.message, 'error'); });
  }

  function markAcknowledged(id) {
    alerts.forEach(function (a) { if (a.id === id) a.acknowledged = true; });
    renderAlerts();
  }

  els.ackAll.addEventListener('click', function () {
    els.ackAll.disabled = true;
    api('/api/alerts/acknowledge-all', { method: 'POST', body: {} })
      .then(function () {
        alerts.forEach(function (a) { a.acknowledged = true; });
        renderAlerts();
      })
      .catch(function (err) { toast(err.message, 'error'); renderAlerts(); });
  });

  // ------------------------------------------------------------ WebSocket messages
  function onMessage(message) {
    var data = message.data;
    switch (message.type) {
      case 'snapshot':
        brokerOk = data.mqtt_connected;
        data.devices.forEach(upsertDevice);
        alerts = data.alerts;
        renderConnection();
        renderAlerts();
        break;

      case 'device':
        upsertDevice(data);
        renderAlerts(); // names may have changed
        break;

      case 'reading': {
        var d = devices.get(data.device_id) || upsertDevice({
          id: data.device_id,
          name: data.device_id,
          location: null,
          threshold_db: data.threshold_db,
          status: 'online',
          last_seen: null,
          latest_db: null,
        });
        d.info.threshold_db = data.threshold_db;
        d.info.status = 'online';
        d.currentDb = data.db;
        d.lastMs = Date.now();
        addPoint(d, Date.parse(data.recorded_at), data.db);
        d.history = d.history || [];
        d.history.push({
          t: Date.parse(data.recorded_at),
          db: Number(data.db)
        });
renderPastReadings();
        renderDevice(d);
        break;
      }

      case 'alert':
        alerts.unshift(data);
        renderAlerts();
        toast(deviceName(data.device_id) + ' is too loud: ' + fmtDb(data.db_level) + ' dB (limit ' + fmtDb(data.threshold_db) + ')', 'alert');
        beep();
        break;

      case 'alert_ack':
        markAcknowledged(data.id);
        break;

      case 'alert_ack_all':
        alerts.forEach(function (a) {
          if (!data.device_id || a.device_id === data.device_id) a.acknowledged = true;
        });
        renderAlerts();
        break;

      case 'mqtt':
        brokerOk = data.connected;
        renderConnection();
        break;
    }
  }

  // ------------------------------------------------------------ Full-screen monitoring

  var monitorBtn = document.getElementById('monitorBtn');

  function updateMonitorMode() {
    var isFullscreen = Boolean(document.fullscreenElement);

    document.body.classList.toggle('monitor-mode', isFullscreen);

    if (monitorBtn) {
      monitorBtn.textContent = isFullscreen
        ? 'Exit Full Screen'
        : 'Enter Full Screen';
    }

    drawAll();
  }

  if (monitorBtn) {
    monitorBtn.addEventListener('click', function () {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(function () {
          toast('Unable to enter full screen mode.', 'error');
        });
      } else {
        document.exitFullscreen();
      }
    });
  }

  document.addEventListener('fullscreenchange', updateMonitorMode);

  // ------------------------------------------------------------ start

  try { soundOn = localStorage.getItem('qt-sound') === '1'; } catch (err) { /* storage blocked */ }
  els.sound.checked = soundOn;
  els.sound.addEventListener('change', function () {
    soundOn = els.sound.checked;
    try { localStorage.setItem('qt-sound', soundOn ? '1' : '0'); } catch (err) { /* ignore */ }
    if (soundOn) beep(); // lets the browser allow sound and plays a test beep
  });

  window.addEventListener('resize', drawAll);
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', drawAll);
  }
  setInterval(function () { devices.forEach(renderLastSeen); }, 1000);

  renderDeviceCount();
  renderAlerts();
  renderConnection();

  QTSocket.create({
    url: CFG.WS_URL,
    onOpen: function () { wsOpen = true; renderConnection(); },
    onClose: function () { wsOpen = false; renderConnection(); },
    onMessage: onMessage,
  });
})();
