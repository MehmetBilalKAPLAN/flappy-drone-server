// server.js
// Flappy Drone - Multiplayer Room + Gameplay Server (Faz 1 + Faz 2)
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
// rooms: { roomCode: { code, isOpen, hostId, players: Map<playerId, {ws, name, ready, characterId, eliminated, finalScore}>,
//                       state: 'lobby'|'countdown'|'playing'|'finished', eliminatedOrder: [playerId, ...] } }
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
        list.push({
            id: pid,
            name: player.name,
            isHost: pid === room.hostId,
            ready: player.ready,
            characterId: player.characterId || 0
        });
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

    // Oyun sırasında ayrılan/kopan oyuncu varsa, elenme akışına sok (maçı bozmasın)
    if (room.state === 'playing' && room.players.has(playerId)) {
        handleElimination(room, playerId, 0);
    }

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

// 🔥 YENİ (Faz 2): Bir oyuncuyu elenmiş olarak işaretler, gerekiyorsa maçı bitirir.
function handleElimination(room, playerId, score) {
    const player = room.players.get(playerId);
    if (!player || player.eliminated) return; // zaten elenmiş, tekrar işleme

    player.eliminated = true;
    player.finalScore = score;
    room.eliminatedOrder.push(playerId);

    broadcastToRoom(room, {
        type: 'player_eliminated',
        playerId: playerId,
        score: score
    });

    // 🔥 DÜZELTME: Artık "1 kişi kalınca hemen bitir" YOK. Herkes SKORUNU AYRI AYRI
    // biriktiriyor ve kendi düşene kadar oynamaya devam ediyor - maç sadece HERKES
    // (son kişi dahil) elendiğinde bitiyor. Böylece 2 kişilik bir maçta biri ölünce
    // diğeri otomatik "kazanan" ilan edilip oyundan atılmıyor, kendi ölümüne kadar
    // oynamaya devam edebiliyor.
    const aliveIds = [...room.players.keys()].filter(pid => !room.players.get(pid).eliminated);

    if (aliveIds.length === 0) {
        finalizeGame(room);
    }
}

// 🔥 DÜZELTME (Faz 2 v2): Artık "son hayatta kalan otomatik kazanır" mantığı yok -
// herkes kendi ölümüne kadar oynadığı için gerçek final skorları var, sıralama
// SADECE SKORA göre yapılıyor (en yüksek skor = 1.).
function finalizeGame(room) {
    if (room.state !== 'playing') return; // zaten bitirilmiş
    room.state = 'finished';

    const entries = [];
    for (const [pid, p] of room.players) {
        entries.push({ playerId: pid, name: p.name, score: p.finalScore || 0 });
    }
    entries.sort((a, b) => b.score - a.score);
    const rankings = entries.map((e, i) => ({ ...e, rank: i + 1 }));

    broadcastToRoom(room, { type: 'game_over', rankings: rankings });
    console.log(`Maç bitti: ${room.code}`, rankings.map(r => `${r.rank}. ${r.name} (${r.score})`).join(', '));

    // Odayı tekrar oynanabilir hale getir (lobiye dön)
    room.state = 'lobby';
    room.eliminatedOrder = [];
    for (const [, p] of room.players) {
        p.eliminated = false;
        p.finalScore = 0;
        p.ready = true;
    }
}

wss.on('connection', (ws) => {
    const playerId = generatePlayerId();
    ws.playerId = playerId;
    ws.roomCode = null;
    ws.playerName = 'Player';

    // 🔥 YENİ: Ping/pong kalp atışı takibi - bu bayrak "bağlantı hâlâ canlı mı" kontrolü için kullanılır
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    console.log(`Bağlantı geldi: ${playerId}`);

    send(ws, { type: 'connected', playerId: playerId });

    ws.on('message', (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw);
        } catch (e) {
            send(ws, { type: 'error', message: 'Invalid message format' });
            return;
        }

        switch (msg.type) {
            case 'create_room': {
                const roomCode = generateRoomCode();
                const isOpen = !!msg.isOpen;
                const playerName = (msg.playerName || 'Player').substring(0, 16);
                const characterId = Number.isInteger(msg.characterId) ? msg.characterId : 0;
                // 🔥 YENİ: Host'un o anki tema seçimi - tüm maç boyunca bu tema kullanılacak
                const hostTheme = typeof msg.theme === 'string' ? msg.theme.substring(0, 40) : 'DEFAULT';

                ws.playerName = playerName;
                ws.roomCode = roomCode;

                const room = {
                    code: roomCode,
                    isOpen: isOpen,
                    hostId: playerId,
                    hostTheme: hostTheme,
                    state: 'lobby',
                    players: new Map(),
                    eliminatedOrder: []
                };
                room.players.set(playerId, { ws: ws, name: playerName, ready: true, characterId: characterId, eliminated: false, finalScore: 0 });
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
                const characterId = Number.isInteger(msg.characterId) ? msg.characterId : 0;
                const room = rooms.get(roomCode);

                if (!room) {
                    send(ws, { type: 'error', message: 'Room not found' });
                    return;
                }
                if (room.state !== 'lobby') {
                    send(ws, { type: 'error', message: 'Game already started' });
                    return;
                }
                if (room.players.size >= 4) {
                    send(ws, { type: 'error', message: 'Room is full' });
                    return;
                }

                ws.playerName = playerName;
                ws.roomCode = roomCode;
                room.players.set(playerId, { ws: ws, name: playerName, ready: false, characterId: characterId, eliminated: false, finalScore: 0 });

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
                    send(ws, { type: 'error', message: 'Only the host can start the game' });
                    return;
                }
                if (room.players.size < 2) {
                    send(ws, { type: 'error', message: 'At least 2 players required' });
                    return;
                }

                room.state = 'countdown';
                room.eliminatedOrder = [];
                for (const [, p] of room.players) {
                    p.eliminated = false;
                    p.finalScore = 0;
                }
                const sharedSeed = Math.floor(Math.random() * 2147483647);

                broadcastToRoom(room, {
                    type: 'game_starting',
                    countdownSeconds: 3,
                    seed: sharedSeed,
                    theme: room.hostTheme || 'DEFAULT',
                    players: getPlayerListSnapshot(room)
                });

                console.log(`Oyun başlıyor: ${room.code} (seed: ${sharedSeed})`);

                setTimeout(() => {
                    if (rooms.has(room.code) && room.state === 'countdown') {
                        room.state = 'playing';
                        // 🔥 KRİTİK DÜZELTME: Ortak başlangıç zaman damgası - her cihaz kendi yerel
                        // sayacını mesajın KENDİSİNE ulaştığı anda başlatmak yerine, artık bu ORTAK
                        // referans zamana göre "ne kadar süre geçti"yi hesaplıyor. Böylece ağ gecikmesi
                        // farkından kaynaklanan sabit zaman kaymaları (senkron kayması) ortadan kalkıyor.
                        const startTimeMillis = Date.now();
                        broadcastToRoom(room, { type: 'game_started', startTimeMillis: startTimeMillis });
                    }
                }, 3000);
                break;
            }

            // 🔥 YENİ (Faz 2): Oyuncu pozisyonunu diğer oyunculara aktar (relay model, fizik sunucuda çalışmıyor)
            case 'position_update': {
                const room = rooms.get(ws.roomCode);
                if (!room || room.state !== 'playing') return;
                broadcastToRoom(room, {
                    type: 'position_update',
                    playerId: playerId,
                    y: msg.y,
                    vy: msg.vy
                }, playerId);
                break;
            }

            // 🔥 YENİ (Faz 2): Oyuncu elendi, skorunu bildiriyor
            case 'eliminated': {
                const room = rooms.get(ws.roomCode);
                if (!room || room.state !== 'playing') return;
                const score = Number.isInteger(msg.score) ? msg.score : 0;
                handleElimination(room, playerId, score);
                break;
            }

            default:
                send(ws, { type: 'error', message: 'Unknown message type: ' + msg.type });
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

// 🔥 YENİ: Her 30 saniyede bir tüm bağlantılara "ping" gönderir. Bir bağlantı bir önceki
// ping turuna "pong" ile cevap vermediyse (isAlive=false), o bağlantı ÖLÜ kabul edilip
// zorla kapatılır (terminate). Bu, uygulaması aniden kapanan/çöken oyuncuların odalarda
// "hayalet" olarak sonsuza kadar kalmasını önler - eskiden bu tespit çok uzun sürebiliyordu
// (TCP'nin kendi zaman aşımı devreye girene kadar, bazen hiç girmeyebiliyordu).
const heartbeatInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) {
            console.log(`Ölü bağlantı temizleniyor: ${ws.playerId || '???'}`);
            return ws.terminate(); // Bu, 'close' event'ini tetikler -> oda otomatik temizlenir
        }
        ws.isAlive = false;
        ws.ping();
    });
}, 30000); // 30 saniyede bir kontrol

wss.on('close', () => {
    clearInterval(heartbeatInterval);
});

httpServer.listen(PORT, () => {
    console.log(`Flappy Drone Multiplayer Server ${PORT} portunda çalışıyor`);
});
