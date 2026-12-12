/*
 * Where is the backend?
 *
 * - Served by the backend itself (Render, or localhost:3000): same host as this page.
 * - Served from somewhere else (Vercel): uses RENDER_BACKEND below.
 * - Any time, you can override with the URL:  index.html?backend=my-host.com
 */
(function () {
  // >>> EDIT THIS after your Render service is created. <<<
  // Only the address: no "https://", no trailing "/".  Example: 'quiettracker.onrender.com'
  var RENDER_BACKEND = 'quiet-tracker-fwjd.onrender.com';

  var params = new URLSearchParams(window.location.search);
  var host = params.get('backend');

  if (!host) {
    var name = window.location.hostname;
    var isFile = window.location.protocol === 'file:';
    var isLocal = name === 'localhost' || name === '127.0.0.1';
    var isRender = /\.onrender\.com$/.test(name);

    if (isFile) host = 'localhost:3000';
    else if (isLocal || isRender) host = window.location.host;
    else host = RENDER_BACKEND;
  }

  var secure = window.location.protocol === 'https:';
  window.QT_CONFIG = {
    API_BASE: (secure ? 'https://' : 'http://') + host,
    WS_URL: (secure ? 'wss://' : 'ws://') + host + '/ws',
  };
})();
