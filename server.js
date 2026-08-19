// server.js
// Flappy Drone - Multiplayer Room Server (Faz 1: Oda sistemi)
// Deploy: Render.com -> Web Service -> Start Command: node server.js

const WebSocket = require('ws');
const http = require('http');

const PORT = process.env.PORT || 3000;

// Basit HTTP sunucusu (Render health-check için gerekli)
const httpServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Flappy Drone Multiplayer Server - OK');
});

const wss = new WebSocket.Server({ server: httpServer });

// ---- Veri Yapıları ----
// rooms: { roomCode: { code, isOpen, hostId, players: Map<playerId, {ws, name, ready}>, state: 'lobby'|'countdown'|'playing'|'results' } }
const rooms = new Map();

function generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // karıştırıcı karakterler çıkarıldı (0/O, 1/I)
    let code;
    do {
        code = '';
        for (let i = 0; i < 5; i++) {
            code += chars.charAt(Math.floor(Math.random() * chars.length));
        }
    } while (rooms.has(code));
    return code;
}

function generatePlayerId() {
    return 'p_' + Math.random().toString(36).substr(2, 9);
}

function send(ws, obj) {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
    }
}

function broadcastToRoom(room, obj, excludePlayerId = null) {
    for (const [pid, player] of room.players) {
        if (pid !== excludePlayerId) {
            send(player.ws, obj);
        }
    }
}

function getPlayerListSnapshot(room) {
    const list = [];
    for (const [pid, player] of room.players) {
        list.push({ id: pid, name: player.name, isHost: pid === room.hostId, ready: player.ready });
    }
    return list;
}

function getOpenRoomsSnapshot() {
    const list = [];
    for (const [code, room] of rooms) {
        if (room.isOpen && room.state === 'lobby' && room.players.size < 4) {
            const hostPlayer = room.players.get(room.hostId);
            list.push({
                code: room.code,
                hostName: hostPlayer ? hostPlayer.name : '???',
                playerCount: room.players.size,
                maxPlayers: 4
            });
        }
    }
    return list;
}

function removePlayerFromRoom(playerId, roomCode) {
    const room = rooms.get(roomCode);
    if (!room) return;

    room.players.delete(playerId);

    if (room.players.size === 0) {
        rooms.delete(roomCode);
        console.log(`Oda kapandı (boş): ${roomCode}`);
        return;
    }

    // Host ayrıldıysa, yeni host ata (sıradaki oyuncu)
    if (room.hostId === playerId) {
        const nextHostId = room.players.keys().next().value;
        room.hostId = nextHostId;
        console.log(`Yeni host atandı: ${nextHostId} (oda: ${roomCode})`);
    }

    broadcastToRoom(room, {
        type: 'player_left',
        playerId: playerId,
        players: getPlayerListSnapshot(room),
        newHostId: room.hostId
    });
}

wss.on('connection', (ws) => {
    const playerId = generatePlayerId();
    ws.playerId = playerId;
    ws.roomCode = null;
    ws.playerName = 'Player';

    console.log(`Bağlantı geldi: ${playerId}`);

    send(ws, { type: 'connected', playerId: playerId });

    ws.on('message', (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw);
        } catch (e) {
            send(ws, { type: 'error', message: 'Geçersiz mesaj formatı' });
            return;
        }

        switch (msg.type) {
            case 'create_room': {
                const roomCode = generateRoomCode();
                const isOpen = !!msg.isOpen;
                const playerName = (msg.playerName || 'Player').substring(0, 16);

                ws.playerName = playerName;
                ws.roomCode = roomCode;

                const room = {
                    code: roomCode,
                    isOpen: isOpen,
                    hostId: playerId,
                    state: 'lobby',
                    players: new Map()
                };
                room.players.set(playerId, { ws: ws, name: playerName, ready: true });
                rooms.set(roomCode, room);

                send(ws, {
                    type: 'room_joined',
                    roomCode: roomCode,
                    isOpen: isOpen,
                    isHost: true,
                    yourId: playerId,
                    players: getPlayerListSnapshot(room)
                });

                console.log(`Oda oluşturuldu: ${roomCode} (${isOpen ? 'AÇIK' : 'KAPALI'}) - Host: ${playerName}`);
                break;
            }

            case 'join_room': {
                const roomCode = (msg.roomCode || '').toUpperCase().trim();
                const playerName = (msg.playerName || 'Player').substring(0, 16);
                const room = rooms.get(roomCode);

                if (!room) {
                    send(ws, { type: 'error', message: 'Oda bulunamadı' });
                    return;
                }
                if (room.state !== 'lobby') {
                    send(ws, { type: 'error', message: 'Oyun zaten başladı' });
                    return;
                }
                if (room.players.size >= 4) {
                    send(ws, { type: 'error', message: 'Oda dolu' });
                    return;
                }

                ws.playerName = playerName;
                ws.roomCode = roomCode;
                room.players.set(playerId, { ws: ws, name: playerName, ready: false });

                send(ws, {
                    type: 'room_joined',
                    roomCode: roomCode,
                    isOpen: room.isOpen,
                    isHost: false,
                    yourId: playerId,
                    players: getPlayerListSnapshot(room)
                });

                broadcastToRoom(room, {
                    type: 'player_joined',
                    players: getPlayerListSnapshot(room)
                }, playerId);

                console.log(`${playerName} odaya katıldı: ${roomCode}`);
                break;
            }

            case 'list_rooms': {
                send(ws, { type: 'room_list', rooms: getOpenRoomsSnapshot() });
                break;
            }

            case 'leave_room': {
                if (ws.roomCode) {
                    removePlayerFromRoom(playerId, ws.roomCode);
                    ws.roomCode = null;
                }
                break;
            }

            case 'toggle_ready': {
                const room = rooms.get(ws.roomCode);
                if (!room) return;
                const player = room.players.get(playerId);
                if (!player) return;
                player.ready = !player.ready;
                broadcastToRoom(room, { type: 'player_joined', players: getPlayerListSnapshot(room) });
                break;
            }

            case 'start_game': {
                const room = rooms.get(ws.roomCode);
                if (!room) return;
                if (room.hostId !== playerId) {
                    send(ws, { type: 'error', message: 'Sadece host oyunu başlatabilir' });
                    return;
                }
                if (room.players.size < 2) {
                    send(ws, { type: 'error', message: 'En az 2 oyuncu gerekli' });
                    return;
                }

                room.state = 'countdown';
                const sharedSeed = Math.floor(Math.random() * 2147483647);

                broadcastToRoom(room, {
                    type: 'game_starting',
                    countdownSeconds: 3,
                    seed: sharedSeed,
                    players: getPlayerListSnapshot(room)
                });

                console.log(`Oyun başlıyor: ${room.code} (seed: ${sharedSeed})`);

                setTimeout(() => {
                    if (rooms.has(room.code)) {
                        room.state = 'playing';
                        broadcastToRoom(room, { type: 'game_started' });
                    }
                }, 3000);
                break;
            }

            default:
                send(ws, { type: 'error', message: 'Bilinmeyen mesaj tipi: ' + msg.type });
        }
    });

    ws.on('close', () => {
        console.log(`Bağlantı koptu: ${playerId}`);
        if (ws.roomCode) {
            removePlayerFromRoom(playerId, ws.roomCode);
        }
    });

    ws.on('error', (err) => {
        console.error(`WebSocket hatası (${playerId}):`, err.message);
    });
});

httpServer.listen(PORT, () => {
    console.log(`Flappy Drone Multiplayer Server ${PORT} portunda çalışıyor`);
});