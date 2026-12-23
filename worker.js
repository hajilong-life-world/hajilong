const DEFAULT_ORIGIN = 'http://j8e9fb26.natappfree.cc';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isServerPath = url.pathname === '/server' || url.pathname.startsWith('/server/');

    if (!isServerPath) return env.ASSETS.fetch(request);

    const origin = String(env.NATAPP_ORIGIN || DEFAULT_ORIGIN).trim().replace(/\/+$/, '');

    // ===== 体检探针：浏览器开 https://hajilong.com/server/wstest 直接看结果 =====
    if (url.pathname === '/server/wstest') {
      let msg = '';
      // 1) HTTP 到我家通不通
      try {
        const r = await fetch(origin + '/api/wall', { redirect: 'manual' });
        msg += 'HTTP测试: 状态' + r.status + (r.status === 200 ? ' (通)' : ' (异常)') + '\n';
      } catch (e) {
        msg += 'HTTP测试: 异常 ' + (e && e.message) + '\n';
      }
      // 2) 外拨 WebSocket 握手能不能成
      try {
        const r = await fetch(origin + '/', { headers: { 'Upgrade': 'websocket' } });
        msg += 'WS握手测试: 状态' + r.status + ' webSocket=' + (r.webSocket ? '有' : '无');
        if (r.status === 101 && r.webSocket) { try { r.webSocket.close(); } catch (_) {} }
      } catch (e) {
        msg += 'WS握手测试: 异常 ' + (e && e.message);
      }
      return new Response(msg, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    let path = url.pathname.slice('/server'.length);
    if (!path) path = '/';
    const target = origin + path + url.search;
    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();

    if (upgrade === 'websocket') {
      try {
        const wsHeaders = new Headers();
        wsHeaders.set('Upgrade', 'websocket');
        const sub = request.headers.get('Sec-WebSocket-Protocol');
        if (sub) wsHeaders.set('Sec-WebSocket-Protocol', sub);

        const upstream = await fetch(target, { headers: wsHeaders });

        if (upstream.status !== 101 || !upstream.webSocket) {
          return new Response('Upstream WebSocket handshake failed', { status: 502 });
        }

        const remote = upstream.webSocket;
        remote.accept();

        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        server.accept();

        server.addEventListener('message', event => {
          try { remote.send(event.data); } catch (_) {}
        });
        remote.addEventListener('message', event => {
          try { server.send(event.data); } catch (_) {}
        });
        server.addEventListener('close', event => {
          try { remote.close(event.code || 1000, event.reason || ''); } catch (_) {}
        });
        remote.addEventListener('close', event => {
          try { server.close(event.code || 1000, event.reason || ''); } catch (_) {}
        });
        server.addEventListener('error', () => { try { remote.close(); } catch (_) {} });
        remote.addEventListener('error', () => { try { server.close(); } catch (_) {} });

        return new Response(null, { status: 101, webSocket: client });
      } catch (err) {
        return new Response('WebSocket proxy error', { status: 502 });
      }
    }

    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.delete('content-length');

    const init = {
      method: request.method,
      headers,
      redirect: 'manual'
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;

    try {
      return await fetch(target, init);
    } catch (err) {
      return new Response('Server proxy error', { status: 502 });
    }
  }
};
