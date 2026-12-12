/*
 * Where is the backend?
 *
 * Normal case: the backend serves this page, so the browser already knows
 * the address (same host and port).
 *
 * If you open index.html some other way (double-click, Live Server, ...),
 * add the backend address in the URL, for example:
 *     index.html?backend=localhost:3000
 */
(function () {
  var params = new URLSearchParams(window.location.search);
  var host = params.get('backend');
  if (!host) host = window.location.protocol === 'file:' ? 'localhost:3000' : window.location.host;

  var secure = window.location.protocol === 'https:';
  window.QT_CONFIG = {
    API_BASE: (secure ? 'https://' : 'http://') + host,
    WS_URL: (secure ? 'wss://' : 'ws://') + host + '/ws',
  };
})();
