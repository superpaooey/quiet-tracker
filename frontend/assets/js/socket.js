/*
 * Small WebSocket helper that reconnects by itself (1s, 2s, 4s ... up to 15s).
 *
 *   var socket = QTSocket.create({
 *     url: 'ws://localhost:3000/ws',
 *     onOpen: function () {},
 *     onClose: function () {},
 *     onMessage: function (message) {}   // message = { type, data }
 *   });
 */
(function () {
  function create(options) {
    var ws = null;
    var attempt = 0;
    var timer = null;
    var stopped = false;

    function connect() {
      ws = new WebSocket(options.url);

      ws.onopen = function () {
        attempt = 0;
        if (options.onOpen) options.onOpen();
      };

      ws.onmessage = function (event) {
        var message;
        try {
          message = JSON.parse(event.data);
        } catch (err) {
          return;
        }
        if (options.onMessage) options.onMessage(message);
      };

      ws.onerror = function () {
        try { ws.close(); } catch (err) { /* already closed */ }
      };

      ws.onclose = function () {
        if (options.onClose) options.onClose();
        if (stopped) return;
        var delay = Math.min(1000 * Math.pow(2, attempt), 15000);
        attempt += 1;
        timer = setTimeout(connect, delay);
      };
    }

    connect();

    return {
      close: function () {
        stopped = true;
        clearTimeout(timer);
        if (ws) ws.close();
      },
    };
  }

  window.QTSocket = { create: create };
})();
