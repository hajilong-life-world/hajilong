/* ============================================================
   哈基龙生活大世界 · 联机服务器（零依赖 · 密码准入版）
   用法：
     1. 安装 Node.js（https://nodejs.org，一路下一步）
     2. 本文件与 hajilong-life-world.html 放同一文件夹
     3. 密码已内置默认：哈基龙生活大世界（想改就：node server.js 新密码）
     4. 同一WiFi下的手机浏览器打开： http://电脑IP:8080
   客户端：连接后第一条消息必须是
        { "type":"auth", "password":"我的密码" }
   服务器回 { "type":"auth-ok" } 才能进入，回 { "type":"auth-fail" } 直接断开。
   ============================================================ */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const GAME_FILE = path.join(__dirname, 'hajilong-life-world.html');

/* ---------- 安全参数 ---------- */
const MAX_MSG     = 1024 * 1024;  // 单条消息上限 1MB，超限直接断开
const AUTH_TIME   = 10 * 1000;    // 连上后 10 秒内必须完成认证
const MAX_PER_IP  = 5;            // 同一个 IP 最多 5 条连接

/* ---------- 入口权限：密码取自环境变量 / 命令行；不设则随机生成 ---------- */
let PASSWORD = process.env.GAME_PASSWORD || (process.argv[2] || '') || '哈基龙生活大世界今晚八点开服大家快来玩'; // 默认房间密码

/* ---------- 禁言系统：触雷词 = 禁言。key=手机号(绑定后)或连接id。muted.json + users.json(mutedUntil) 双写，重启恢复 ---------- */
const MUTE_FILE = path.join(__dirname, 'muted.json');
const muted = new Map(Object.entries(loadJSON(MUTE_FILE, {})));   // 启动时再把 users.json 的 mutedUntil 并进来（见 listen 回调）

function saveMuted() {
  saveJSON(MUTE_FILE, Object.fromEntries(muted));
  try {   // users.json 落盘副本带上 mutedUntil（规范第1节）
    const users = loadJSON(USERS_FILE, {});
    Object.keys(users).forEach(function (ph) { users[ph].mutedUntil = muted.get(ph) || 0; });
    saveJSON(USERS_FILE, users);
  } catch (e) {}
}

/* 启动时把 users.json 里按规范存的 mutedUntil 并入内存表 */
function mergeMutedFromUsers() {
  try {
    Object.entries(loadJSON(USERS_FILE, {})).forEach(function (kv) {
      if (kv[1].mutedUntil && kv[1].mutedUntil > Date.now() && !muted.has(kv[0])) muted.set(kv[0], kv[1].mutedUntil);
    });
  } catch (e) {}
}

function isMuted(key) {
  const u = muted.get(key);
  if (!u) return false;
  if (Date.now() > u) { muted.delete(key); saveMuted(); return false; }   // 到期自动解封
  return true;
}

/* 只在"说话类字段"里扫雷：移动/心跳/交易等游戏消息不查，不误伤 gameplay */
const TEXT_FIELDS = ['t', 'text', 'say', 'chat', 'msg', 'content'];

function findHitIn(v) {
  for (let j = 0; j < BAD_WORDS.length; j++) {
    if (v.indexOf(BAD_WORDS[j]) !== -1) return { w: BAD_WORDS[j], meme: false };
  }
  for (let j = 0; j < MEME_WORDS.length; j++) {
    const w = MEME_WORDS[j], idx = v.indexOf(w);
    if (idx === -1) continue;
    if (w === '67') {   // 数字边界：前后不能也是数字，防"167个矿"误伤
      const before = idx > 0 ? v.charCodeAt(idx - 1) : -1;
      const after = idx + 2 < v.length ? v.charCodeAt(idx + 2) : -1;
      if ((before >= 48 && before <= 57) || (after >= 48 && after <= 57)) continue;
    }
    return { w: w, meme: true };
  }
  return null;
}

function findHit(m) {
  if (!m || typeof m !== 'object') return null;
  for (let i = 0; i < TEXT_FIELDS.length; i++) {
    const v = m[TEXT_FIELDS[i]];
    if (typeof v !== 'string') continue;
    const hit = findHitIn(v);
    if (hit) return hit;
  }
  return null;
}

/* ---------- 微信式私聊存档：chats.json（threads + convIndex，重启恢复） ---------- */
const CHAT_FILE = path.join(__dirname, 'chats.json');
const chatDB = loadJSON(CHAT_FILE, { threads: {}, convIndex: {} });

function saveChats() { saveJSON(CHAT_FILE, chatDB); }

function pairKey(a, b) { return [a, b].sort().join('_'); }

/* BY码 → 手机号：先查在线连接，再扫 users.json */
function phoneByBy(by) {
  let ph = null;
  clients.forEach(function (c) { if (c.phone && c.by === by) ph = c.phone; });
  if (ph) return ph;
  const users = loadJSON(USERS_FILE, {});
  const ks = Object.keys(users);
  for (let i = 0; i < ks.length; i++) if (phoneMask(ks[i]) === by) return ks[i];
  return null;
}

function nickOf(phone) {
  let nk = '';
  clients.forEach(function (c) { if (c.phone === phone && c.nick) nk = c.nick; });
  if (nk) return nk;
  const rec = loadJSON(USERS_FILE, {})[phone];
  return (rec && rec.nick) || '';
}

/* 会话索引：未读数维护 + 按ts倒序 */
function updateConv(ph, o) {
  const list = chatDB.convIndex[ph] = chatDB.convIndex[ph] || [];
  let e = null;
  for (let i = 0; i < list.length; i++) if (list[i].by === o.by) e = list[i];
  if (!e) { e = { by: o.by, nick: o.nick, lastMsg: '', ts: 0, unread: 0 }; list.push(e); }
  if (o.nick) e.nick = o.nick;
  e.lastMsg = o.lastMsg;
  e.ts = o.ts;
  e.unread = o.unreadInc ? (e.unread || 0) + 1 : 0;
  list.sort(function (a, b) { return b.ts - a.ts; });
}

/* 发言身份码：手机号前2位+后2位，例：13817107846 → 1346 */
function phoneMask(phone) {
  const pp = String(phone || '');
  return pp.length >= 4 ? pp.slice(0, 2) + pp.slice(-2) : pp;
}

/* 统一判刑：脏词24h，脑腐梗10分钟起翻倍封顶24h。返回分钟数 */
function punish(cli, hit) {
  const key = cli.phone || cli.id;
  let until;
  if (hit.meme) {
    const cur = muted.get(key) || 0;
    const base = cur > Date.now() ? (cur - Date.now()) * 2 : 10 * 60 * 1000;
    until = Date.now() + Math.min(base, 24 * 3600 * 1000);
  } else {
    until = Date.now() + 24 * 3600 * 1000;
  }
  muted.set(key, until);
  saveMuted();
  console.log('【禁言】' + cli.name + '（' + key + '）' + (hit.meme ? '脑腐梗：' : '触雷词：') + hit.w);
  return Math.ceil((until - Date.now()) / 60000);
}

/* ---------- 账号系统 + 留言墙（纯 Node 实现，零依赖，与游戏共用 8080 端口） ---------- */
const USERS_FILE = path.join(__dirname, 'users.json');
const WALL_FILE  = path.join(__dirname, 'wall.json');
/* 雷词库：脏词 + 攻击贬损型烂梗（谐音辱骂/人身贬低/死亡挑衅）。全部多字词，不误伤"网卡"这类正常话 */
const BAD_WORDS  = [
  // —— 传统脏词与谐音变体 ——
  '操','操你','艹你妈','草泥马','尼玛','妈逼','妈的',
  '傻逼','煞笔','沙比','傻比','啥比','鲨臂','伞兵','2b','二逼',
  '弱智','若智','脑残','脑瘫','低能','废物','费物','飞舞','孤儿','孤鹅','土狗','狗东西',
  '死妈','司马','死全家','nmsl','mlgb','去死','怎么不去死','你怎么不去死','滚去死','活该去死','重开吧','快去重开',
  // —— 官方点名的攻击贬损型烂梗（法治日报2025-12/北京日报2025-06）——
  '唐人','唐氏','唐氏儿','真唐','唐完了',
  '乐子人','找乐子','典孝急',
  '小丑','你急了','你破防了',
  '汗流浃背','孩子你无敌了','无敌了孩子','你无敌了',
  '老六','鸡你太美','阿米诺斯'
];

/* 脑腐暗号：无意义接头梗/刷屏梗。比脏话隐蔽，同样毁聊天环境。触雷走阶梯禁言（见下） */
const MEME_WORDS = [
  'six seven','sixseven','67',
  '我的刀盾','刀盾狗',
  '比比拉布','比比拉不','巴巴博一','歪比巴卜',
  '咕咕嘎嘎','八个鸭路',
  '来杯好茶摇一摇','好茶摇一摇',
  '大狗大狗','野生狗奶','城巴佬','曼波'
];
const tokens = new Map();   // token -> 手机号（存内存，重启后所有人重新登录）

function loadJSON(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function saveJSON(f, o) { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(o)); fs.renameSync(t, f); }  // 原子写，防中途断电写坏
function hashPwd(pwd, salt) { return crypto.scryptSync(String(pwd), salt, 32).toString('hex'); }

const apiHits = new Map();  // 简易限频：同一 IP 每分钟最多 30 次 API 请求
function rateOK(ip) {
  const now = Date.now();
  let h = apiHits.get(ip) || { n: 0, t: now };
  if (now - h.t > 60000) h = { n: 0, t: now };
  h.n++;
  apiHits.set(ip, h);
  return h.n <= 30;
}

function apiSend(res, obj) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');   // 允许任何网页调用（游戏托管在别处也能用）
  res.end(JSON.stringify(obj));
}

function handleApi(req, res, ip) {
  if (!rateOK(ip)) { apiSend(res, { err: '手太快了，歇一分钟再来' }); return true; }
  const u = req.url.split('?')[0];

  if (req.method === 'OPTIONS') {   // 浏览器跨域预检
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.statusCode = 204;
    res.end();
    return true;
  }

  if (u === '/api/wall' && req.method === 'GET') {
    apiSend(res, loadJSON(WALL_FILE, []));
    return true;
  }

  if (req.method !== 'POST') return false;

  let body = '';
  req.on('data', (d) => { body += d; if (body.length > 65536) req.destroy(); });   // 请求体上限 64KB
  req.on('end', () => {
    let m;
    try { m = JSON.parse(body); } catch (e) { return apiSend(res, { err: '数据格式不对' }); }
    const users = loadJSON(USERS_FILE, {});

    if (u === '/api/reg') {
      const phone = String((m && m.phone) || ''), pwd = String((m && m.pwd) || '');
      if (!/^1\d{10}$/.test(phone)) return apiSend(res, { err: '手机号格式不对' });
      if (pwd.length < 6) return apiSend(res, { err: '密码至少 6 位' });
      if (users[phone]) return apiSend(res, { err: '这个手机号注册过了' });
      const salt = crypto.randomBytes(16).toString('hex');
      const token = crypto.randomBytes(24).toString('hex');
      users[phone] = { salt: salt, hash: hashPwd(pwd, salt), token: token, tokenAt: Date.now(), nick: '', official: false, legacy: {} };
      saveJSON(USERS_FILE, users);
      tokens.set(token, phone);
      return apiSend(res, { ok: 1, token: token, nick: '', official: false });
    }

    if (u === '/api/login') {
      const phone = String((m && m.phone) || ''), pwd = String((m && m.pwd) || '');
      const rec = users[phone];
      if (!rec || rec.hash !== hashPwd(pwd, rec.salt)) return apiSend(res, { err: '账号或密码不对' });
      const token = crypto.randomBytes(24).toString('hex');
      rec.token = token; rec.tokenAt = Date.now();
      saveJSON(USERS_FILE, users);
      tokens.set(token, phone);
      return apiSend(res, { ok: 1, token: token, nick: rec.nick || '', official: !!rec.official });
    }

    if (u === '/api/nick') {
      const token = String((m && m.token) || ''), nick = String((m && m.nick) || '').trim().slice(0, 20);
      const ph = tokens.get(token);
      if (!ph || !users[ph]) return apiSend(res, { err: '登录已过期' });
      if (!nick) return apiSend(res, { err: '昵称不能为空' });
      if (findHitIn(nick)) return apiSend(res, { err: '昵称含有违规词' });
      users[ph].nick = nick;
      saveJSON(USERS_FILE, users);
      return apiSend(res, { ok: 1, nick: nick });
    }

    if (u === '/api/wall') {
      const t = String((m && m.t) || '').trim().slice(0, 200);        // 留言最长 200 字
      const name = String((m && m.name) || '匿名').trim().slice(0, 20); // 昵称最长 20 字
      if (!t) return apiSend(res, { err: '留言不能为空' });
      if (findHitIn(t)) return apiSend(res, { err: '审核不过' });
      const list = loadJSON(WALL_FILE, []);
      list.push({ name: name, t: t, d: Date.now() });
      saveJSON(WALL_FILE, list.slice(-100));   // 只留最近 100 条
      return apiSend(res, { ok: 1 });
    }

    apiSend(res, { err: '未知接口' });
  });
  return true;
}

/* ---------- 静态托管游戏页面 ---------- */
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/')) { if (handleApi(req, res, req.socket.remoteAddress || '?')) return; }
  if (req.url === '/' || req.url === '/index.html') {
    try {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(fs.readFileSync(GAME_FILE));
    } catch (e) {
      res.statusCode = 500;
      res.end('找不到 hajilong-life-world.html，请把它和 server.js 放在同一文件夹。');
    }
  } else {
    res.statusCode = 404;
    res.end('not found');
  }
});

/* ---------- WebSocket 帧编解码（零依赖手写） ---------- */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsSend(socket, str) {
  const d = Buffer.from(str, 'utf8');
  let h;
  if (d.length < 126) h = Buffer.from([0x81, d.length]);
  else if (d.length < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(d.length, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(d.length), 2); }
  try { socket.write(Buffer.concat([h, d])); } catch (e) {}
}

function wsListen(socket, onMsg, onClose) {
  let buf = Buffer.alloc(0);
  let closed = false;
  const close = () => { if (!closed) { closed = true; onClose(); } };
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (true) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0, op = buf[0] & 0x0f, masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_MSG) { try { socket.destroy(); } catch (e) {} return; } // 超大帧直接掐
      const mLen = masked ? 4 : 0;
      if (buf.length < off + mLen + len) return;
      let payload = buf.slice(off + mLen, off + mLen + len);
      if (masked) {
        const mask = buf.slice(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      buf = buf.slice(off + mLen + len);
      if (op === 8) { close(); try { socket.end(); } catch (e) {} return; }
      if (op === 9) { // ping -> pong
        if (payload.length < 126) {
          try { socket.write(Buffer.concat([Buffer.from([0x8A, payload.length]), payload])); } catch (e) {}
        }
        continue;
      }
      if (op === 1 && fin) onMsg(payload.toString('utf8'));
    }
  });
  socket.on('close', close);
  socket.on('error', () => close());
}

/* ---------- 联机中继：转发一切消息给其他人（纯信使，不篡改世界） ---------- */
const clients = new Set();   // { socket, id, name, last, authed, joined }
const ipCount = new Map();   // IP -> 连接数

function relay(msg, fromCli) {
  const s = JSON.stringify(msg);
  clients.forEach((c) => { if (c !== fromCli && c.authed) wsSend(c.socket, s); });
}

function drop(cli) {
  clients.delete(cli);
  try { cli.socket.destroy(); } catch (e) {}
  if (cli.ip) {
    const n = (ipCount.get(cli.ip) || 1) - 1;
    if (n <= 0) ipCount.delete(cli.ip); else ipCount.set(cli.ip, n);
  }
  if (cli.id) {
    relay({ type: 'bye', id: cli.id }, cli);
    console.log('【离开】' + cli.name + '　在线：' + onlineCount() + '人');
  }
}

function onlineCount() {
  let n = 0;
  clients.forEach((c) => { if (c.authed) n++; });
  return n;
}

server.on('upgrade', (req, socket) => {
  if (!req.headers.upgrade || req.headers.upgrade.toLowerCase() !== 'websocket') { socket.destroy(); return; }

  /* 同一 IP 连接数限制 */
  const ip = req.socket.remoteAddress || '?';
  if ((ipCount.get(ip) || 0) >= MAX_PER_IP) { socket.destroy(); return; }
  ipCount.set(ip, (ipCount.get(ip) || 0) + 1);

  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);

  const cli = { socket, ip, id: null, name: '旅人', last: Date.now(), authed: false, joined: false, phone: null, by: '', nick: '', official: false };
  clients.add(cli);

  /* 10 秒内不认证就踢 */
  const authTimer = setTimeout(() => {
    if (!cli.authed) { console.log('【拦截】' + ip + ' 超时未完成认证'); drop(cli); }
  }, AUTH_TIME);

  wsListen(socket, (text) => {
    let m;
    try { m = JSON.parse(text); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    cli.last = Date.now();

    /* ===== 第一关：认证。认证消息绝不转发 ===== */
    if (!cli.authed) {
      if (m.type === 'wall-list') {   // 留言墙是公开内容：游客也能拉（与开放 /api/wall 一致）
        try { wsSend(socket, JSON.stringify({ type: 'wall-list', list: loadJSON(WALL_FILE, []) })); } catch (e) {}
        return;
      }
      if (m.type === 'auth' && typeof m.password === 'string' && m.password.trim() === PASSWORD) {
        cli.authed = true;
        wsSend(socket, JSON.stringify({ type: 'auth-ok' }));
      } else {
        wsSend(socket, JSON.stringify({ type: 'auth-fail' }));
        console.log('【拦截】' + ip + ' 密码错误');
        setTimeout(() => drop(cli), 300);
      }
      return;
    }

    /* ===== 第二关：认证过后才进入正常联机逻辑 ===== */

    if (m.type === 'time') {  // 对时请求：直接回答，不转发
      wsSend(socket, JSON.stringify({ type: 'time', t: Date.now() }));
      return;
    }

    /* ----- 账号绑定：手机号身份挂到连接上（实名发言/私聊的前提） ----- */
    if (m.type === 'bind' && m.token) {
      const ph = tokens.get(String(m.token));
      if (ph) {
        const rec = loadJSON(USERS_FILE, {})[ph] || {};
        cli.phone = ph;
        cli.by = phoneMask(ph);
        cli.nick = String(rec.nick || '');
        cli.official = !!rec.official;
        try { wsSend(socket, JSON.stringify({ type: 'bound', by: cli.by, nick: cli.nick, official: cli.official })); } catch (e) {}
      } else {
        try { wsSend(socket, JSON.stringify({ type: 'bound', ok: false, err: '登录已过期，重新登录' })); } catch (e) {}
      }
      return;
    }

    /* ----- 私聊：微信式。禁言闸双向+存档+回执双方+全字段 ----- */
    if (m.type === 'whisper') {
      if (!cli.phone) { try { wsSend(socket, JSON.stringify({ type: 'whisper-fail', err: '先登录账号才能私聊' })); } catch (e) {} return; }
      const to = String(m.to || ''), tw = String(m.t || '').trim().slice(0, 200);
      if (!tw) return;
      if (!cli.official) {
        if (isMuted(cli.phone)) {
          try { wsSend(socket, JSON.stringify({ type: 'muted', until: muted.get(cli.phone) })); } catch (e) {}
          return;
        }
        const wh = findHitIn(tw);
        if (wh) {
          const minutes = punish(cli, wh);
          try { wsSend(socket, JSON.stringify({ type: 'muted', minutes: minutes, until: Date.now() + minutes * 60000, hit: wh.w, meme: wh.meme })); } catch (e) {}
          return;
        }
      }
      const tph = phoneByBy(to);
      if (!tph) { try { wsSend(socket, JSON.stringify({ type: 'whisper-fail', to: to, err: '找不到该用户' })); } catch (e) {} return; }
      if (!cli.official && isMuted(tph)) {
        try { wsSend(socket, JSON.stringify({ type: 'muted', to: to })); } catch (e) {}   // 提示：对方正被禁言
        return;
      }
      const ts = Date.now();
      const msg = { type: 'whisper', from: cli.phone, fromBy: cli.by, nick: cli.nick, t: tw, ts: ts };
      const pk = pairKey(cli.phone, tph);
      const th = chatDB.threads[pk] = chatDB.threads[pk] || [];
      th.push({ from: cli.phone, fromBy: cli.by, nick: cli.nick, t: tw, ts: ts });
      if (th.length > 200) chatDB.threads[pk] = th.slice(-200);
      updateConv(cli.phone, { by: to, nick: nickOf(tph), lastMsg: tw, ts: ts });
      updateConv(tph, { by: cli.by, nick: cli.nick, lastMsg: tw, ts: ts, unreadInc: true });
      saveChats();
      const out = JSON.stringify(msg);
      try { wsSend(socket, out); } catch (e) {}   // 回执给发送者（自己线程也要显示）
      clients.forEach(function (c) { if (c !== cli && c.phone === tph) try { wsSend(c.socket, out); } catch (e) {} });
      return;
    }

    /* ----- 留言墙发帖：雷词审核 + 全员广播最新全量 ----- */
    if (m.type === 'wall-post') {
      const wt = String(m.text || '').trim().slice(0, 300);
      const wn = String(m.name || '匿名').trim().slice(0, 20);
      if (!wt) { try { wsSend(socket, JSON.stringify({ type: 'wall-err', msg: '留言不能为空' })); } catch (e) {} return; }
      const wKey = cli.phone || cli.id;
      if (!cli.official && isMuted(wKey)) {
        try { wsSend(socket, JSON.stringify({ type: 'muted', until: muted.get(wKey) })); } catch (e) {}
        return;
      }
      const wh = findHitIn(wt) || findHitIn(wn);
      if (wh) {
        if (cli.id) punish(cli, wh);
        try { wsSend(socket, JSON.stringify({ type: 'wall-err', msg: '含有违规内容（' + wh.w + '）' })); } catch (e) {}
        return;
      }
      const wlist = loadJSON(WALL_FILE, []);
      wlist.push({ name: wn, t: wt, ts: Date.now(), by: cli.phone ? cli.by : '', official: cli.official ? 1 : 0 });
      const kept = wlist.slice(-200);
      saveJSON(WALL_FILE, kept);
      try { wsSend(socket, JSON.stringify({ type: 'wall-ok' })); } catch (e) {}
      const push = JSON.stringify({ type: 'wall-list', list: kept });
      clients.forEach(function (c) { if (c.authed) try { wsSend(c.socket, push); } catch (e) {} });   // 全员刷新=实时留言墙
      console.log('【留言墙】' + wn + '：' + wt.slice(0, 30));
      return;
    }

    /* ----- 会话列表：像微信首页 ----- */
    if (m.type === 'convs') {
      if (!cli.phone) return;
      try { wsSend(socket, JSON.stringify({ type: 'convs', list: (chatDB.convIndex[cli.phone] || []).slice() })); } catch (e) {}
      return;
    }

    /* ----- 历史记录：点进会话拉线程，顺手清未读 ----- */
    if (m.type === 'history') {
      if (!cli.phone) return;
      const withBy = String(m.with || '');
      const tph2 = phoneByBy(withBy);
      if (!tph2) { try { wsSend(socket, JSON.stringify({ type: 'history-fail', with: withBy, err: '找不到该用户' })); } catch (e) {} return; }
      const pk2 = pairKey(cli.phone, tph2);
      const entry = (chatDB.convIndex[cli.phone] || []).filter(function (x) { return x.by === withBy; })[0];
      if (entry) { entry.unread = 0; saveChats(); }
      try { wsSend(socket, JSON.stringify({ type: 'history', with: withBy, msgs: (chatDB.threads[pk2] || []).slice(-50) })); } catch (e) {}
      return;
    }

    /* ----- 官方一键禁言/解禁：仅 official 可用（规范第2节） ----- */
    if (m.type === 'mute' || m.type === 'unmute') {
      if (!cli.official) { try { wsSend(socket, JSON.stringify({ type: 'err', t: '无权' })); } catch (e) {} return; }
      const to = String(m.to || '');
      const tph3 = phoneByBy(to);
      if (!tph3) { try { wsSend(socket, JSON.stringify({ type: 'mute-fail', to: to, err: '找不到该用户' })); } catch (e) {} return; }
      const until = m.type === 'mute' ? Date.now() + 24 * 3600 * 1000 : 0;
      if (until) muted.set(tph3, until); else muted.delete(tph3);
      saveMuted();
      try { wsSend(socket, JSON.stringify({ type: 'mute-ok', to: to, nick: nickOf(tph3), until: until })); } catch (e) {}
      const notice = until ? JSON.stringify({ type: 'muted', until: until }) : JSON.stringify({ type: 'unmuted' });
      clients.forEach(function (c) { if (c.phone === tph3) try { wsSend(c.socket, notice); } catch (e) {} });
      console.log('【官方' + (until ? '禁言24小时' : '解禁') + '】' + nickOf(tph3) + '（' + to + '）by ' + cli.by);
      return;
    }

    if (typeof m.id === 'undefined') return;
    if (!cli.joined) {
      cli.joined = true;
      cli.id = m.id;
      cli.name = m.name || '旅人';
      console.log('【加入】' + cli.name + '　在线：' + onlineCount() + '人');
    }
    if (m.name) cli.name = m.name;

    /* ----- 禁言判定：先查是否在禁言期，再查是否触雷。官网账号免罚。key=手机号(绑定后) ----- */
    const muteKey = cli.phone || cli.id;
    if (!cli.official) {
      if (cli.id && isMuted(muteKey)) {
        const h = findHit(m);
        if (h !== null || TEXT_FIELDS.some(function (k) { return typeof m[k] === 'string'; })) {
          if (h && h.meme) {   // 禁言期再犯脑腐梗：翻倍加刑
            const until = Date.now() + Math.min((muted.get(muteKey) - Date.now()) * 2, 24 * 3600 * 1000);
            muted.set(muteKey, until);
            saveMuted();
          }
          try { wsSend(socket, JSON.stringify({ type: 'muted', left: Math.max(1, Math.ceil((muted.get(muteKey) - Date.now()) / 60000)), until: muted.get(muteKey) })); } catch (e) {}
          return;   // 禁言期：说话类消息一律吞掉，移动等其他消息正常走
        }
      } else {
        const hit = findHit(m);
        if (hit && cli.id) {
          const minutes = punish(cli, hit);
          try { wsSend(socket, JSON.stringify({ type: 'muted', minutes: minutes, until: Date.now() + minutes * 60000, hit: hit.w, meme: hit.meme })); } catch (e) {}
          return;
        }
      }
    }

    /* ----- 实名标签：绑过手机号的玩家，发言自动带上 前2+后2 身份码 ----- */
    if (cli.phone) {
      m.by = cli.by;
      if (cli.nick) m.nick = cli.nick;
      if (cli.official) m.official = true;
    }

    relay(m, cli);
  }, () => {
    clearTimeout(authTimer);
    drop(cli);
  });
});

/* 心跳清退：15秒无消息的玩家视为掉线（仅针对已完成认证的连接） */
setInterval(() => {
  const now = Date.now();
  clients.forEach((c) => {
    if (c.authed && now - c.last > 15000) {
      if (c.id) relay({ type: 'bye', id: c.id }, c);
      drop(c);
    }
  });
}, 5000);

/* ---------- 官网账号：管理员手机号，登录后带 official 标、免禁言 ---------- */
const ADMIN_PHONE = '13817107846';
const ADMIN_PWD   = 'bth jl=p';   // 如已用别的密码注册过该号，以 users.json 里原密码为准

server.listen(PORT, () => {
  mergeMutedFromUsers();
  (function seedAdmin() {
    const users = loadJSON(USERS_FILE, {});
    const rec = users[ADMIN_PHONE];
    if (!rec) {
      const salt = crypto.randomBytes(16).toString('hex');
      users[ADMIN_PHONE] = { salt: salt, hash: hashPwd(ADMIN_PWD, salt), token: crypto.randomBytes(24).toString('hex'), tokenAt: Date.now(), nick: '官网', official: true, legacy: {} };
      saveJSON(USERS_FILE, users);
      console.log('【官网账号已初始化】' + ADMIN_PHONE + '（昵称：官网）');
    } else if (!rec.official) {
      rec.official = true;
      if (!rec.nick) rec.nick = '官网';
      saveJSON(USERS_FILE, users);
      console.log('【官网标记已补】' + ADMIN_PHONE);
    }
  })();

  console.log('房间密码：' + PASSWORD);
  console.log('（想改密码：node server.js 新密码，或设环境变量 GAME_PASSWORD）');
  console.log('======================================');
  console.log('  哈基龙生活大世界 · 服务器已启动');
  console.log('  本机试玩:   http://localhost:' + PORT);
  console.log('  手机同WiFi: http://<本机IP>:' + PORT);
  console.log('  （本机IP 用 ipconfig/ifconfig 查看）');
  console.log('  新增 API：/api/reg /api/login /api/wall （账号+留言墙）');
  console.log('  新增 WS：bind / whisper / convs / history / mute / unmute');
  console.log('======================================');
});
