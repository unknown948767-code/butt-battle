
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

  room.players.set(socket.id, {
    id: socket.id,
    name: String(name || "玩家").slice(0, 12),
    x: Math.random() * 8 - 4,
    z: Math.random() * 8 - 4,
    angle: 0,
    score: 0
  });

  socket.join(room.code);
  socket.data.roomCode = room.code;

  callback({ ok: true, code: room.code, id: socket.id });
  sendState(room);
}

io.on("connection", socket => {

  socket.on("createRoom", ({ name }, callback) => {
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

  socket.on("joinRoom", ({ code, name }, callback) => {
    const room = rooms.get(String(code).toUpperCase());

    if (!room) {
      return callback({ ok: false, error: "找不到房間！" });
    }

    joinRoom(socket, room, name, callback);
  });

  socket.on("startRound", () => {
    const room = rooms.get(socket.data.roomCode);

    if (!room || room.phase === "playing") return;
    if (room.players.size < 2) return;

    clearTimeout(room.timer);

    room.phase = "playing";
    room.endsAt = Date.now() + ROUND_TIME;

    for (const p of room.players.values()) {
      p.score = 0;
    }

    sendState(room);

    room.timer = setTimeout(() => {
      room.phase = "finished";
      sendState(room);
    }, ROUND_TIME);
  });

  socket.on("move", ({ x, z, angle } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    const player = room?.players.get(socket.id);

    if (!player || room.phase !== "playing") return;
    if (![x, z, angle].every(Number.isFinite)) return;

    player.x = Math.max(-10, Math.min(10, x));
    player.z = Math.max(-10, Math.min(10, z));
    player.angle = angle;

    socket.to(room.code).emit("playerMoved", {
      id: socket.id,
      x: player.x,
      z: player.z,
      angle: player.angle
    });
  });

  socket.on("hit", ({ angle } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    const player = room?.players.get(socket.id);

    if (!player || room.phase !== "playing") return;
    if (!Number.isFinite(angle)) return;

    const now = Date.now();

    if (player.lastHit && now - player.lastHit < 650) return;

    player.lastHit = now;
    player.angle = angle;

    const fx = Math.sin(angle);
    const fz = -Math.cos(angle);

    let target = null;
    let closest = 2.7;

    for (const other of room.players.values()) {
      if (other.id === player.id) continue;

      const dx = other.x - player.x;
      const dz = other.z - player.z;
      const distance = Math.hypot(dx, dz);

      if (distance > closest || distance < 0.25) continue;

      // 攻擊者必須面向對手
      const aimDot = (dx * fx + dz * fz) / distance;
      if (aimDot < 0.72) continue;

      // 對手必須在被拍擊的後方區域
      const rearX = -Math.sin(other.angle);
      const rearZ = Math.cos(other.angle);

      const fromX = player.x - other.x;
      const fromZ = player.z - other.z;

      const rearDot = (fromX * rearX + fromZ * rearZ) / distance;

      if (rearDot < 0.35) continue;

      closest = distance;
      target = other;
    }

    if (target) {
      player.score++;

      io.to(room.code).emit("hitEffect", {
        attacker: player.id,
        target: target.id
      });

      sendState(room);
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
  console.log("屁股大作戰伺服器啟動！");
});
