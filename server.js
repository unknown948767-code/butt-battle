
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

const rooms = new Map();
const MAX_PLAYERS = 8;
const ROUND_TIME = 60000;

function makeCode() {
  return Math.random().toString(36).substring(2, 7).toUpperCase();
}

function sendState(room) {
  io.to(room.code).emit("state", {
    code: room.code,
    phase: room.phase,
    endsAt: room.endsAt,
    players: [...room.players.values()]
  });
}

function joinRoom(socket, room, name, callback) {
  if (room.players.size >= MAX_PLAYERS) {
    return callback({ ok: false, error: "房間已滿！" });
  }

  if (room.phase === "playing") {
    return callback({ ok: false, error: "比賽已開始！" });
  }

  const spawnPoints = [
    [-32, -32, Math.PI * .75], [32, -32, -Math.PI * .75],
    [-32, 32, Math.PI * .25], [32, 32, -Math.PI * .25],
    [0, -38, Math.PI], [0, 38, 0],
    [-38, 0, Math.PI / 2], [38, 0, -Math.PI / 2]
  ];
  const spawn = spawnPoints[room.players.size] || [0, 0, 0];

  room.players.set(socket.id, {
    id: socket.id,
    name: String(name || "玩家").slice(0, 12),
    x: spawn[0],
    z: spawn[1],
    angle: spawn[2],
    jumpY: 0,
    score: 0,
    hitsTaken: 0,
    combo: 0,
    lastHit: 0
  });

  socket.join(room.code);
  socket.data.roomCode = room.code;

  callback({
    ok: true,
    code: room.code,
    id: socket.id
  });

  sendState(room);
}

io.on("connection", socket => {

  socket.on("createRoom", ({ name } = {}, callback = () => {}) => {
    let code;

    do {
      code = makeCode();
    } while (rooms.has(code));

    const room = {
      code,
      players: new Map(),
      phase: "waiting",
      endsAt: null,
      timer: null
    };

    rooms.set(code, room);
    joinRoom(socket, room, name, callback);
  });

  socket.on("joinRoom", ({ code, name } = {}, callback = () => {}) => {
    const room = rooms.get(String(code || "").toUpperCase());

    if (!room) {
      return callback({ ok: false, error: "找不到房間！" });
    }

    joinRoom(socket, room, name, callback);
  });

  socket.on("startRound", () => {
    const room = rooms.get(socket.data.roomCode);

    if (!room || !["waiting", "finished"].includes(room.phase)) return;
    if (room.players.size < 2) return;

    clearTimeout(room.timer);

    room.phase = "countdown";
    room.endsAt = Date.now() + 3000;

    for (const p of room.players.values()) {
      p.score = 0;
      p.hitsTaken = 0;
      p.combo = 0;
      p.lastHit = 0;
    }

    sendState(room);

    room.timer = setTimeout(() => {
      if (!rooms.has(room.code) || room.phase !== "countdown") return;
      room.phase = "playing";
      room.endsAt = Date.now() + ROUND_TIME;
      sendState(room);

      room.timer = setTimeout(() => {
        room.phase = "finished";
        room.endsAt = null;
        sendState(room);
      }, ROUND_TIME);
    }, 3000);
  });

  socket.on("returnToWaiting", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "finished") return;

    clearTimeout(room.timer);
    room.timer = null;
    room.phase = "waiting";
    room.endsAt = null;

    for (const p of room.players.values()) {
      p.score = 0;
      p.hitsTaken = 0;
      p.combo = 0;
      p.lastHit = 0;
      p.lastSpecialHit = 0;
    }

    sendState(room);
  });

  socket.on("move", ({ x, z, angle, jumpY = 0 } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    const p = room?.players.get(socket.id);

    if (!p || !["waiting", "playing"].includes(room.phase)) return;
    if (![x, z, angle, jumpY].every(Number.isFinite)) return;

    p.x = Math.max(-55, Math.min(55, x));
    p.z = Math.max(-55, Math.min(55, z));
    p.angle = angle;
    p.jumpY = Math.max(0, Math.min(2.5, jumpY));

    socket.to(room.code).emit("playerMoved", {
      id: socket.id,
      x: p.x,
      z: p.z,
      angle: p.angle,
      jumpY: p.jumpY
    });
  });

  socket.on("hit", ({ angle, type = "normal" } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    const attacker = room?.players.get(socket.id);

    if (!attacker || room.phase !== "playing") return;
    if (!Number.isFinite(angle)) return;
    if (!["normal", "special", "aerial"].includes(type)) return;

    const now = Date.now();
    const special = type !== "normal";
    const aerial = type === "aerial";
    if (aerial && (attacker.jumpY || 0) < 0.65) return;
    const cooldown = aerial ? 3200 : (special ? 1800 : 500);
    const lastUsed = special ? (attacker.lastSpecialHit || 0) : attacker.lastHit;
    if (now - lastUsed < cooldown) return;

    if (special) attacker.lastSpecialHit = now;
    else attacker.lastHit = now;
    attacker.angle = angle;

    const fx = Math.sin(angle);
    const fz = -Math.cos(angle);

    let target = null;
    let closest = aerial ? 6.2 : (special ? 5.0 : 3.5);

    for (const other of room.players.values()) {
      if (other.id === attacker.id) continue;

      const dx = other.x - attacker.x;
      const dz = other.z - attacker.z;
      const distance = Math.hypot(dx, dz);

      // 高低差太大時拍擊不會命中，跳躍能成為有效閃避手段。
      if (Math.abs((other.jumpY || 0) - (attacker.jumpY || 0)) > 1.05) continue;
      if (distance > closest || distance < 0.25) continue;

      const aimDot = (dx * fx + dz * fz) / distance;

      if (aimDot < (aerial ? 0.28 : 0.48)) continue;

      const rearX = -Math.sin(other.angle);
      const rearZ = Math.cos(other.angle);

      const fromX = attacker.x - other.x;
      const fromZ = attacker.z - other.z;

      const rearDot = (fromX * rearX + fromZ * rearZ) / distance;

      if (rearDot < 0.12) continue;

      closest = distance;
      target = other;
    }

    if (target) {
      attacker.score++;
      attacker.combo++;
      target.hitsTaken++;
      target.combo = 0;

      const dx = target.x - attacker.x;
      const dz = target.z - attacker.z;
      const len = Math.hypot(dx, dz) || 1;

      target.x = Math.max(-54, Math.min(54, target.x + dx / len * (aerial ? 2.8 : (special ? 1.6 : 0.75))));
      target.z = Math.max(-54, Math.min(54, target.z + dz / len * (aerial ? 2.8 : (special ? 1.6 : 0.75))));

      io.to(room.code).emit("hitEffect", {
        attacker: attacker.id,
        target: target.id
      });

      sendState(room);

      io.to(room.code).emit("playerMoved", {
        id: target.id,
        x: target.x,
        z: target.z,
        angle: target.angle
      });

    } else {
      socket.emit("missEffect");
    }
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);

    if (!room) return;

    room.players.delete(socket.id);
    sendState(room);

    if (room.players.size === 0) {
      clearTimeout(room.timer);
      rooms.delete(code);
    }
  });

});

const PORT = process.env.PORT || 3000;

server.listen(PORT, "0.0.0.0", () => {
  console.log("屁股大作戰 2.0 伺服器啟動！");
});
