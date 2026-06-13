// IRONLIGHT multiplayer relay server
// A small authoritative-relay WebSocket server. Groups players into rooms by a 6-char code,
// relays movement / shots / hits between everyone in the same room. Built for small lobbies
// (capacity 6 per room by default). Casual friend-scale netcode: clients report their own hits.
//
// Run:
//   npm install
//   node server.js
// Then point the game at  ws://localhost:8080  (or your deployed wss:// URL).

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ROOM_CAP = 6;                 // max players per room
const STATE_HZ_LOG = false;         // set true to log traffic

// rooms: code -> { code, players: Map(id -> { ws, meta, alive }) }
const rooms = new Map();
let nextId = 1;

function makeId() { return 'p' + (nextId++); }

function roomFor(code) {
  let r = rooms.get(code);
  if (!r) { r = { code, players: new Map() }; rooms.set(code, r); }
  return r;
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (e) {}
  }
}

// send to everyone in the room except the given id
function broadcast(room, obj, exceptId) {
  for (const [id, p] of room.players) {
    if (id === exceptId) continue;
    send(p.ws, obj);
  }
}

const server = http.createServer((req, res) => {
  // simple health check / landing
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('IRONLIGHT relay server is running. Connect via WebSocket.\n' +
          'Rooms active: ' + rooms.size + '\n');
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let id = null;
  let room = null;
  let meta = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    switch (msg.t) {

      case 'join': {
        const code = ('' + (msg.code || '')).toUpperCase().slice(0, 8) || 'LOBBY';
        const r = roomFor(code);
        if (r.players.size >= ROOM_CAP) { send(ws, { t: 'full', cap: ROOM_CAP }); return; }
        id = makeId();
        room = r;
        meta = {
          id,
          name: ('' + (msg.name || 'Player')).slice(0, 16),
          skin: ('' + (msg.skin || 'default')).slice(0, 24),
          color: ('' + (msg.color || '#ffb454')).slice(0, 9)
        };
        // tell the newcomer their id + the existing roster
        const roster = [];
        for (const [pid, p] of r.players) roster.push(p.meta);
        send(ws, { t: 'joined', id, code, cap: ROOM_CAP, players: roster });
        // tell everyone else a new player arrived
        broadcast(r, { t: 'player_join', player: meta }, id);
        r.players.set(id, { ws, meta, alive: true, last: null });
        if (STATE_HZ_LOG) console.log(`[${code}] ${meta.name} joined (${r.players.size}/${ROOM_CAP})`);
        break;
      }

      // per-frame-ish position/orientation/health update -> relay to others
      case 'state': {
        if (!room || !id) return;
        const p = room.players.get(id);
        if (p) p.last = msg;
        broadcast(room, {
          t: 'state', id,
          x: msg.x, y: msg.y, z: msg.z,
          yaw: msg.yaw, pitch: msg.pitch,
          hp: msg.hp, alive: msg.alive,
          moving: msg.moving
        }, id);
        break;
      }

      // a bullet/projectile was fired -> relay so others can draw the tracer
      case 'shot': {
        if (!room || !id) return;
        broadcast(room, {
          t: 'shot', id,
          ox: msg.ox, oy: msg.oy, oz: msg.oz,
          dx: msg.dx, dy: msg.dy, dz: msg.dz,
          kind: msg.kind || 'bullet', dmg: msg.dmg
        }, id);
        break;
      }

      // shooter reports a hit on someone (client-authoritative for casual play)
      case 'hit': {
        if (!room || !id) return;
        broadcast(room, {
          t: 'hit', from: id, target: msg.target,
          dmg: msg.dmg, headshot: !!msg.headshot
        }); // includes the target so their client applies the damage
        break;
      }

      // a player died (their client decides this) -> relay for scoring/feed
      case 'died': {
        if (!room || !id) return;
        broadcast(room, { t: 'died', id, killer: msg.killer || null });
        break;
      }

      // respawn / new round position
      case 'respawn': {
        if (!room || !id) return;
        broadcast(room, { t: 'respawn', id, x: msg.x, y: msg.y, z: msg.z }, id);
        break;
      }

      // free-form chat-style / custom events relayed verbatim
      case 'evt': {
        if (!room || !id) return;
        broadcast(room, { t: 'evt', id, name: msg.name, data: msg.data }, id);
        break;
      }
    }
  });

  ws.on('close', () => {
    if (room && id) {
      room.players.delete(id);
      broadcast(room, { t: 'player_leave', id });
      if (STATE_HZ_LOG) console.log(`[${room.code}] ${meta && meta.name} left (${room.players.size}/${ROOM_CAP})`);
      if (room.players.size === 0) rooms.delete(room.code);
    }
  });

  ws.on('error', () => {});
});

// heartbeat: drop dead connections so rooms don't fill with ghosts
const HEARTBEAT = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
}, 30000);

wss.on('close', () => clearInterval(HEARTBEAT));

server.listen(PORT, () => {
  console.log('IRONLIGHT relay server listening on port ' + PORT);
  console.log('Local WebSocket URL:  ws://localhost:' + PORT);
  console.log('Room capacity: ' + ROOM_CAP + ' players');
});
