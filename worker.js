// Routes: /ws/hub (lobby, leaderboard, global chat) and /ws/room/<id> (one game)
export default {
  async fetch(req, env) {
    const p = new URL(req.url).pathname.split('/');
    if (p[1] !== 'ws') return new Response('Not found', { status: 404 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('WebSocket only', { status: 426 });
    if (p[2] === 'wall') return env.WALL.get(env.WALL.idFromName('wall')).fetch(req);
    const ns = p[2] === 'hub' ? env.HUB : env.ROOM;
    return ns.get(ns.idFromName(p[2] === 'hub' ? 'hub' : (p[3] || 'x').slice(0, 20))).fetch(req);
  }
};

const K = 32, START = 1200;
const send = (ws, m) => { try { ws.send(JSON.stringify(m)); } catch (e) {} };
const txt = s => String(s || '').trim().slice(0, 200);

function open(self, onMsg) {
  const [c, s] = Object.values(new WebSocketPair());
  s.accept();
  self.socks.add(s);
  s.addEventListener('message', e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } onMsg(s, m); });
  s.addEventListener('close', () => self.socks.delete(s));
  return new Response(null, { status: 101, webSocket: c });
}

export class Hub {
  constructor(state) {
    this.s = state; this.socks = new Set(); this.chat = [];
    this.ready = state.blockConcurrencyWhile(async () => { this.P = (await state.storage.get('P')) || {}; });
  }
  rows(game) {
    return Object.entries(this.P)
      .map(([n, p]) => ({ n, e: p.elo[game] || START, g: (p.g && p.g[game]) || 0 }))
      .filter(r => r.g > 0).sort((a, b) => b.e - a.e).slice(0, 100);
  }
  bc(m) { for (const s of this.socks) send(s, m); }
  async fetch(req) {
    await this.ready;
    if (new URL(req.url).pathname === '/result') return this.result(await req.json());
    return open(this, (ws, m) => {
      if (m.t === 'hello') {
        const name = String(m.name || '').trim(), tok = String(m.token || '');
        if (!/^[\w .-]{2,12}$/.test(name) || tok.length < 8) return send(ws, { t: 'err', x: 'Use 2-12 letters, numbers, spaces, . or -' });
        const p = this.P[name];
        if (p && p.token !== tok) return send(ws, { t: 'err', x: 'That name is taken on another device.' });
        if (!p) { this.P[name] = { token: tok, elo: {}, g: {} }; this.s.storage.put('P', this.P); }
        ws.name = name;
        send(ws, { t: 'ok' });
        send(ws, { t: 'board', rows: this.rows('chess') });
        this.chat.forEach(c => send(ws, c));
      } else if (m.t === 'chat' && ws.name && txt(m.x)) {
        const c = { t: 'chat', n: ws.name, x: txt(m.x) };
        this.chat.push(c); this.chat = this.chat.slice(-50); this.bc(c);
      }
    });
  }
  result({ game, a, b, score }) {
    const A = this.P[a.name], B = this.P[b.name];
    if (!A || !B || A.token !== a.token || B.token !== b.token || a.name === b.name) return Response.json({ ok: false });
    const ea = A.elo[game] || START, eb = B.elo[game] || START;
    const exp = 1 / (1 + 10 ** ((eb - ea) / 400));
    A.elo[game] = Math.round(ea + K * (score - exp));
    B.elo[game] = Math.round(eb + K * ((1 - score) - (1 - exp)));
    A.g[game] = (A.g[game] || 0) + 1; B.g[game] = (B.g[game] || 0) + 1;
    this.s.storage.put('P', this.P);
    this.bc({ t: 'board', rows: this.rows(game) });
    return Response.json({ ok: true, a: [ea, A.elo[game]], b: [eb, B.elo[game]] });
  }
}

export class Room {
  constructor(state, env) {
    this.s = state; this.env = env; this.socks = new Set();
    this.pl = { w: null, b: null }; this.mv = []; this.rep = {}; this.done = false;
    this.ready = state.blockConcurrencyWhile(async () => {
      const d = await state.storage.get('d'); if (d) Object.assign(this, d);
    });
  }
  save() { return this.s.storage.put('d', { pl: this.pl, mv: this.mv, done: this.done }); }
  snap() { return { t: 'state', pl: { w: this.pl.w && this.pl.w.name, b: this.pl.b && this.pl.b.name }, mv: this.mv, done: this.done }; }
  bc(m) { for (const s of this.socks) send(s, m); }
  async fetch(req) {
    await this.ready;
    return open(this, (ws, m) => {
      if (m.t === 'hello') {
        const name = String(m.name || '').slice(0, 12), token = String(m.token || '');
        let seat = ['w', 'b'].find(c => this.pl[c] && this.pl[c].name === name && this.pl[c].token === token);
        const taken = ['w', 'b'].some(c => this.pl[c] && this.pl[c].name === name);
        if (!seat && !taken) { seat = !this.pl.w ? 'w' : !this.pl.b ? 'b' : null; if (seat) { this.pl[seat] = { name, token }; this.save(); } }
        ws.seat = seat || null;
        send(ws, { t: 'you', seat: ws.seat }); this.bc(this.snap());
      } else if (m.t === 'move' && ws.seat && !this.done && this.pl.w && this.pl.b) {
        if (ws.seat !== (this.mv.length % 2 ? 'b' : 'w') || !m.m) return;
        this.mv.push({ from: String(m.m.from), to: String(m.m.to), promotion: m.m.promotion });
        this.save(); this.bc(this.snap());
      } else if (m.t === 'over' && ws.seat && ['w', 'b', 'd'].includes(m.r)) {
        this.rep[ws.seat] = m.r;
        if (this.rep.w && this.rep.w === this.rep.b) this.finish(m.r);
      } else if (m.t === 'resign' && ws.seat) {
        this.finish(ws.seat === 'w' ? 'b' : 'w');
      } else if (m.t === 'chat' && ws.seat !== undefined && txt(m.x)) {
        this.bc({ t: 'chat', n: String(m.n || '?').slice(0, 12), x: txt(m.x) });
      }
    });
  }
  async finish(r) {
    if (this.done || !this.pl.w || !this.pl.b) return;
    this.done = true; this.save();
    const hub = this.env.HUB.get(this.env.HUB.idFromName('hub'));
    const res = await hub.fetch('https://hub/result', { method: 'POST', body: JSON.stringify({
      game: 'chess', a: this.pl.w, b: this.pl.b, score: r === 'w' ? 1 : r === 'b' ? 0 : 0.5 }) });
    const x = await res.json().catch(() => ({}));
    this.bc({ t: 'end', r, rt: x.ok ? x : null }); this.bc(this.snap());
  }
}

// Shared pixel wall: 256x256, 16 colours (index 0 = empty), one pixel per device every 5s
const W = 256, COOL = 5000;
export class Wall {
  constructor(state) {
    this.s = state; this.socks = new Set(); this.last = {}; this.t = null;
    this.ready = state.blockConcurrencyWhile(async () => {
      const b = await state.storage.get('b');
      this.b = b ? new Uint8Array(b) : new Uint8Array(W * W);
    });
  }
  async fetch() {
    await this.ready;
    const [c, s] = Object.values(new WebSocketPair());
    s.accept(); this.socks.add(s); s.send(this.b);
    s.addEventListener('message', e => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      const k = String(m.token || '').slice(0, 40), now = Date.now();
      const x = m.x | 0, y = m.y | 0, col = m.c | 0;
      if (!k || x < 0 || y < 0 || x >= W || y >= W || col < 0 || col > 15) return;
      if (now - (this.last[k] || 0) < COOL) return send(s, { t: 'cd', ms: COOL - (now - this.last[k]) });
      this.last[k] = now; this.b[y * W + x] = col;
      const j = JSON.stringify({ t: 'p', x, y, c: col });
      for (const o of this.socks) { try { o.send(j); } catch (e) {} }
      if (!this.t) this.t = setTimeout(() => { this.t = null; this.s.storage.put('b', this.b); }, 5000);
    });
    s.addEventListener('close', () => this.socks.delete(s));
    return new Response(null, { status: 101, webSocket: c });
  }
}
