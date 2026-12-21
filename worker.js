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
        const upstream = await fetch(target, {
          headers: {
            'Upgrade': 'websocket',
            'Connection': 'Upgrade'
          }
        });

        if (upstream.status !== 101 || !upstream.webSocket) {
          return new Response('Upstream WebSocket handshake failed', { status: 502 });
        }

        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        const remote = upstream.webSocket;

        server.accept();
        remote.accept();

        server.addEventListener('message', event => {
          try { remote.send(event.data); } catch (_) {}
        });
        remote.addEventListener('message', event => {
          try { server.send(event.data); } catch (_) {}
        });
        server.addEventListener('close', () => {
          try { remote.close(); } catch (_) {}
        });
        remote.addEventListener('close', () => {
          try { server.close(); } catch (_) {}
        });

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
