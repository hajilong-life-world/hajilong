const DEFAULT_ORIGIN = 'http://nadfb8b4.natappfree.cc';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isServerPath = url.pathname === '/server' || url.pathname.startsWith('/server/');

    if (!isServerPath) return env.ASSETS.fetch(request);

    const origin = String(env.NATAPP_ORIGIN || DEFAULT_ORIGIN).trim().replace(/\/+$/, '');
    let path = url.pathname.slice('/server'.length);
    if (!path) path = '/';
    const target = origin + path + url.search;
    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();

    if (upgrade === 'websocket') {
      try {
        // 关键改动1：不再手动塞 Connection 头，让 Workers 运行时自己处理握手
        const wsHeaders = new Headers();
        wsHeaders.set('Upgrade', 'websocket');
        const sub = request.headers.get('Sec-WebSocket-Protocol');
        if (sub) wsHeaders.set('Sec-WebSocket-Protocol', sub);

        // 关键改动2：先 accept 远端，再做配对转发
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
