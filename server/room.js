import crypto from 'node:crypto';
import {
  makeDeck,
  splitTwoPlayerHalves,
  shuffle,
  sortCards,
  classifyPlay,
  canBeat,
  generateLegalMoves,
  findHeartThreeSeat,
  evaluateHandStrength,
  removeCards,
  rankText,
} from '../shared/rules.js';

export const SEAT_COUNT = 4;
export const MIN_PLAYERS = 2;
export const TURN_MS = 40_000;
export const DECLARE_MS = 16_000;
export const HOST_TAKEOVER_MS = 30_000;
export const CHA_MS = 6_000;
export const TABLE_THEMES = ['green', 'wood', 'dining', 'bed', 'sunset'];
const MAX_LOG = 36;
const MAX_CHAT = 80;

const BOT_NAMES = ['阿七', '小满', '老K', '纸鸢', '青柠', '黑桃Q', '南风', '小六'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

function randomCode() {
  let out = '';
  for (let i = 0; i < 4; i += 1) {
    out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return out;
}

function nowMs() {
  return Date.now();
}

function sanitizeName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 12);
}

function playerNameKey(name) {
  return name.toLocaleLowerCase('zh-CN');
}

function cardForLog(card) {
  if (!card) return '';
  if (card.rank === 'SJ') return '小王';
  if (card.rank === 'BJ') return '大王';
  return `${card.suit === 'H' || card.suit === 'D' ? '红' : '黑'}${rankText(card.rank)}`;
}

function cloneCombo(combo) {
  if (!combo) return null;
  return {
    type: combo.type,
    special: combo.special || null,
    baseType: combo.baseType || null,
    rank: combo.rank || null,
    power: combo.power || 0,
    n: combo.n,
    sequence: combo.sequence || [],
    pairs: combo.pairs || 0,
    label: combo.label,
    cards: combo.cards.map((card) => ({ ...card })),
  };
}

function serializePlay(play) {
  if (!play) return null;
  return {
    seat: play.seat,
    at: play.at,
    combo: cloneCombo(play.combo),
    cards: play.combo.cards.map((card) => ({ ...card })),
  };
}

function makeLastAction(text, kind, extra = {}) {
  return { text, kind, at: nowMs(), ...extra };
}

export class RoomManager {
  constructor({ onChange = () => {} } = {}) {
    this.rooms = new Map();
    this.sessions = new Map();
    this.onChange = onChange;
  }

  emit(room) {
    room.version += 1;
    room.updatedAt = nowMs();
    try {
      this.onChange(room);
    } catch (error) {
      console.error('broadcast error', error);
    }
  }

  getRoom(roomId) {
    return this.rooms.get(String(roomId || '').toUpperCase()) || null;
  }

  getSession(token) {
    if (!token) return null;
    const entry = this.sessions.get(token);
    if (!entry) return null;
    const room = this.rooms.get(entry.roomId);
    if (!room) {
      this.sessions.delete(token);
      return null;
    }
    const player = room.playerById(entry.playerId);
    if (!player) {
      this.sessions.delete(token);
      return null;
    }
    return { room, player, token };
  }

  uniqueCode() {
    for (let i = 0; i < 100; i += 1) {
      const code = randomCode();
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('无法生成房间号，请重试');
  }

  createRoom(rawName, oldToken = null) {
    const name = sanitizeName(rawName);
    if (!name) throw new Error('请先输入昵称');
    this.abandonOldSeat(oldToken);
    const code = this.uniqueCode();
    const room = new Room(this, code);
    this.rooms.set(code, room);
    const player = room.addHuman(name);
    room.hostId = player.id;
    this.sessions.set(player.token, { roomId: code, playerId: player.id });
    this.emit(room);
    return { room, player };
  }

  joinRoom(roomId, rawName, oldToken = null) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error('房间不存在，请检查房间号');
    if (room.phase !== 'waiting') throw new Error('这局已经开始，暂时不能加入');
    const name = sanitizeName(rawName);
    if (!name) throw new Error('请先输入昵称');
    if (room.seats.filter(Boolean).length >= SEAT_COUNT) throw new Error('房间已满');
    if (room.seats.some((p) => p && playerNameKey(p.name) === playerNameKey(name))) {
      throw new Error('这个昵称在房间里已经有人用了');
    }
    this.abandonOldSeat(oldToken);
    const player = room.addHuman(name);
    this.sessions.set(player.token, { roomId: room.id, playerId: player.id });
    room.pushNotice(`${name} 加入了房间`);
    this.emit(room);
    return { room, player };
  }

  abandonOldSeat(token) {
    if (!token) return;
    const old = this.getSession(token);
    if (!old) return;
    if (old.room.phase === 'waiting') {
      this.removeHumanFromWaiting(old.room, old.player, { notify: false });
    }
  }

  removeHumanFromWaiting(room, player, { notify = true } = {}) {
    const index = room.seats.findIndex((p) => p?.id === player.id);
    if (index < 0) return;
    room.seats[index] = null;
    this.sessions.delete(player.token);
    if (player.id === room.hostId) {
      const nextHost = room.seats.find((p) => p && !p.isBot && p.connected) ||
        room.seats.find((p) => p && !p.isBot);
      room.hostId = nextHost?.id || null;
    }
    if (notify) room.pushNotice(`${player.name} 离开了房间`);
    // 机器人不能单独留在房间里；没有真人时整间房回收。
    if (!room.seats.some((p) => p && !p.isBot)) {
      this.rooms.delete(room.id);
      this.onChange(null);
      return;
    }
    this.emit(room);
  }

  leave(token) {
    const session = this.getSession(token);
    if (!session) throw new Error('登录状态已失效，请重新进入');
    const { room, player } = session;
    let aborted = false;
    // 牌局进行中主动退出：本局直接作废，不结算分数，其他玩家回到等待状态。
    if (room.phase === 'playing' || room.phase === 'declaring') {
      aborted = room.abortRound(`${player.name} 退出，本局作废，不计分`);
    } else if (room.phase === 'roundEnd') {
      // 一局结束后允许离房，并把房间恢复到等待状态，空位可以补人或补机器人。
      room.phase = 'waiting';
      room.game = null;
      room.hostOfflineSince = null;
    }
    this.removeHumanFromWaiting(room, player, { notify: !aborted });
  }

  action(token, payload = {}) {
    const session = this.getSession(token);
    if (!session) throw new Error('登录状态已失效，请重新进入房间');
    const { room, player } = session;
    const action = String(payload.type || '');
    let result;

    switch (action) {
      case 'setScore': {
        if (room.phase !== 'waiting' || room.roundNo > 0) {
          throw new Error('开局后不能再修改初始分数');
        }
        const score = Number(payload.score);
        if (!Number.isInteger(score) || score < 0 || score > 1_000_000) {
          throw new Error('初始分数需要是 0 到 1000000 的整数');
        }
        player.score = score;
        result = { ok: true };
        break;
      }
      case 'setMultiplier': {
        if (player.id !== room.hostId) throw new Error('只有房主可以调整倍率');
        if (room.phase !== 'waiting' && room.phase !== 'roundEnd') {
          throw new Error('本局开始后不能修改倍率');
        }
        const value = Number(payload.multiplier);
        if (!Number.isInteger(value) || value < 1 || value > 20) {
          throw new Error('倍率需要是 1 到 20 的整数');
        }
        room.multiplier = value;
        result = { ok: true };
        break;
      }
      case 'addBot': {
        if (player.id !== room.hostId) throw new Error('只有房主可以添加机器人');
        if (room.phase !== 'waiting') throw new Error('牌局进行中不能添加机器人');
        if (room.seats.every(Boolean)) throw new Error('房间已经满了');
        room.addBot();
        result = { ok: true };
        break;
      }
      case 'removeBot': {
        if (player.id !== room.hostId) throw new Error('只有房主可以移除机器人');
        if (room.phase !== 'waiting') throw new Error('牌局进行中不能移除机器人');
        const seat = Number(payload.seat);
        const target = room.seats[seat];
        if (!target?.isBot) throw new Error('这个位置不是机器人');
        room.seats[seat] = null;
        result = { ok: true };
        break;
      }
      case 'start': {
        if (player.id !== room.hostId) throw new Error('只有房主可以开始游戏');
        if (room.phase !== 'waiting' && room.phase !== 'roundEnd') throw new Error('现在不能开始新一局');
        const seated = room.seats.filter(Boolean).length;
        if (seated < MIN_PLAYERS) throw new Error('至少需要 2 位玩家才能开始');
        room.startRound();
        result = { ok: true };
        break;
      }
      case 'ready': {
        room.readyUp(player);
        result = { ok: true };
        break;
      }
      case 'stick': {
        room.declareStick(player);
        result = { ok: true };
        break;
      }
      case 'play': {
        room.playCards(player, payload.cards);
        result = { ok: true };
        break;
      }
      case 'pass': {
        room.passTurn(player);
        result = { ok: true };
        break;
      }
      case 'cha': {
        room.playCha(player);
        result = { ok: true };
        break;
      }
      case 'chaPass': {
        room.declineCha(player);
        result = { ok: true };
        break;
      }
      case 'chat': {
        const entry = room.pushChat(player, payload.text);
        result = { ok: true, chat: entry };
        break;
      }
      case 'setTheme': {
        room.setTheme(player, String(payload.theme || ''));
        result = { ok: true };
        break;
      }
      default:
        throw new Error('未知操作');
    }

    this.emit(room);
    return { ...result, snapshot: this.snapshotFor(room, player) };
  }

  snapshotFor(room, player) {
    return room.snapshotFor(player);
  }

  setConnected(token, connected) {
    const session = this.getSession(token);
    if (!session) return;
    const { room, player } = session;
    if (player.isBot) return;
    if (player.connected === connected) {
      // 同一玩家可能有多个标签页，连接状态由 server 管理后再写回。
      if (!connected) return;
    }
    player.connected = connected;
    if (connected) {
      if (player.id === room.hostId) room.hostOfflineSince = null;
    } else if (player.id === room.hostId) {
      room.hostOfflineSince = nowMs();
    }
    if (!connected && room.phase === 'playing' && room.game?.turnSeat === player.seat) {
      const accelerated = nowMs() + 8_000;
      if (!room.game.turnEndsAt || accelerated < room.game.turnEndsAt) {
        room.game.turnEndsAt = accelerated;
      }
    }
    this.emit(room);
  }

  tick() {
    const now = nowMs();
    for (const room of [...this.rooms.values()]) {
      try {
        this.tickRoom(room, now);
      } catch (error) {
        console.error('room tick error', room.id, error);
      }
      if (now - room.updatedAt > 8 * 60 * 60 * 1000) {
        this.rooms.delete(room.id);
        for (const [token, entry] of this.sessions) {
          if (entry.roomId === room.id) this.sessions.delete(token);
        }
      }
    }
  }

  tickRoom(room, now) {
    if (room.phase === 'declaring') {
      room.tickDeclare(now);
      return;
    }
    if (room.phase === 'playing') {
      room.tickPlaying(now);
      return;
    }
    if (room.hostOfflineSince && now - room.hostOfflineSince >= HOST_TAKEOVER_MS) {
      const host = room.playerById(room.hostId);
      if (host && !host.connected) {
        const nextHost = room.seats.find((p) => p && !p.isBot && p.connected);
        if (nextHost) {
          room.hostId = nextHost.id;
          room.hostOfflineSince = null;
          room.pushNotice(`房主已自动移交给 ${nextHost.name}`);
          this.emit(room);
        }
      }
    }
  }
}

export class Room {
  constructor(manager, id) {
    this.manager = manager;
    this.id = id;
    this.createdAt = nowMs();
    this.updatedAt = this.createdAt;
    this.version = 1;
    this.phase = 'waiting';
    this.hostId = null;
    this.hostOfflineSince = null;
    this.multiplier = 1;
    this.roundNo = 0;
    this.seats = [null, null, null, null];
    this.game = null;
    this.twoPlayerHalves = null;
    this.twoPlayerHalfIndex = 0;
    this.notices = [];
    this.theme = 'green';
    this.chat = [];
  }

  playerById(id) {
    return this.seats.find((p) => p?.id === id) || null;
  }

  addHuman(name) {
    const seat = this.seats.findIndex((p) => !p);
    if (seat < 0) throw new Error('房间已满');
    const player = {
      id: randomId(10),
      token: randomId(24),
      name,
      seat,
      score: 100,
      isBot: false,
      connected: true,
      joinedAt: nowMs(),
    };
    this.seats[seat] = player;
    return player;
  }

  addBot() {
    const seat = this.seats.findIndex((p) => !p);
    if (seat < 0) throw new Error('房间已满');
    const used = new Set(this.seats.filter(Boolean).map((p) => p.name));
    const name = BOT_NAMES.find((candidate) => !used.has(candidate)) || `机器人${seat + 1}`;
    const player = {
      id: `bot-${randomId(6)}`,
      token: null,
      name,
      seat,
      score: 100,
      isBot: true,
      connected: true,
      joinedAt: nowMs(),
    };
    this.seats[seat] = player;
    this.pushNotice(`${name} 加入了牌桌`);
    return player;
  }

  pushNotice(text) {
    this.notices.push({ text, at: nowMs() });
    this.notices = this.notices.slice(-10);
  }

  pushChat(player, raw) {
    const text = String(raw ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    if (!text) throw new Error('消息不能为空');
    const at = nowMs();
    if (player.lastChatAt && at - player.lastChatAt < 800) {
      throw new Error('说得太快了，歇一秒再发');
    }
    player.lastChatAt = at;
    const entry = { id: randomId(5), seat: player.seat, name: player.name, text, at };
    this.chat.push(entry);
    this.chat = this.chat.slice(-MAX_CHAT);
    return entry;
  }

  setTheme(player, theme) {
    if (player.id !== this.hostId) throw new Error('只有房主可以更换桌布');
    if (!TABLE_THEMES.includes(theme)) throw new Error('没有这款桌布');
    this.theme = theme;
  }

  host() {
    return this.playerById(this.hostId);
  }

  activePlayers() {
    return this.seats.filter(Boolean);
  }

  nextSeat(seat) {
    for (let step = 1; step <= SEAT_COUNT; step += 1) {
      const next = (seat + step) % SEAT_COUNT;
      if (this.seats[next]) return next;
    }
    return seat;
  }

  abortRound(reason) {
    if (!this.game) return false;
    this.phase = 'waiting';
    this.game = null;
    // 作废的这一局不占用轮次；下一局仍然从当前轮次重新开始。
    this.roundNo = Math.max(0, this.roundNo - 1);
    this.hostOfflineSince = null;
    for (const player of this.seats) {
      if (!player) continue;
      player.ready = false;
      player.sticker = false;
      player.isWinner = false;
      player.lastAction = null;
    }
    if (reason) this.pushNotice(reason);
    return true;
  }

  startRound() {
    const players = this.activePlayers();
    const playerCount = players.length;
    if (playerCount < MIN_PLAYERS || playerCount > SEAT_COUNT) {
      throw new Error('需要 2 到 4 位玩家才能开始');
    }
    const now = nowMs();
    this.roundNo += 1;
    const seatOrder = players.map((player) => player.seat);
    let deckMode = 'full';
    let halfNo = null;
    let deck;
    if (playerCount === 2) {
      deckMode = 'half';
      if (!this.twoPlayerHalves) {
        this.twoPlayerHalves = splitTwoPlayerHalves();
        this.twoPlayerHalfIndex = 0;
      }
      halfNo = this.twoPlayerHalfIndex + 1;
      deck = shuffle(this.twoPlayerHalves[this.twoPlayerHalfIndex]);
      this.twoPlayerHalfIndex = (this.twoPlayerHalfIndex + 1) % 2;
    } else {
      this.twoPlayerHalves = null;
      this.twoPlayerHalfIndex = 0;
      deck = shuffle(makeDeck());
    }
    const hands = [[], [], [], []];
    const dealStart = crypto.randomInt(seatOrder.length);
    deck.forEach((card, index) => {
      const seat = seatOrder[(dealStart + index) % seatOrder.length];
      hands[seat].push(card);
    });
    hands.forEach((cards, index) => {
      hands[index] = sortCards(cards);
    });
    const heartSeat = findHeartThreeSeat(hands);
    // 2 人局随机半副牌不一定包含红桃 3，先手改为随机；3–4 人仍由红桃 3 先出。
    const openingSeat = playerCount === 2
      ? seatOrder[crypto.randomInt(seatOrder.length)]
      : heartSeat;
    const game = {
      round: this.roundNo,
      hands,
      playerCount,
      deckMode,
      halfNo,
      baseMultiplier: this.multiplier,
      stickerSeat: null,
      heartSeat,
      openingSeat,
      firstSeat: null,
      turnSeat: null,
      turnEndsAt: null,
      turnStartedAt: null,
      botActAt: null,
      turnCounter: 0,
      declareEndsAt: now + DECLARE_MS,
      declareReady: new Set(),
      botDeclarePlans: new Map(),
      currentPlay: null,
      lastPlay: null,
      passedSeats: [],
      chaWindow: null,
      lastActions: {},
      lastPlayed: {},
      logs: [],
      announcement: null,
      results: null,
      finishedAt: null,
      winnerSeat: null,
    };

    for (const player of this.seats.filter(Boolean)) {
      if (!player.isBot) {
        game.botDeclarePlans.delete(player.seat);
        continue;
      }
      const strength = evaluateHandStrength(hands[player.seat]);
      const chance = strength >= 18 ? 0.26 : strength >= 14 ? 0.13 : 0.03;
      game.botDeclarePlans.set(player.seat, {
        at: now + 900 + Math.floor(Math.random() * 1_900),
        wantsStick: Math.random() < chance,
      });
    }

    this.game = game;
    this.phase = 'declaring';
    this.hostOfflineSince = null;
    this.addGameLog(
      `第 ${this.roundNo} 局开始，${playerCount} 人${deckMode === 'half' ? '半副牌（26 张）' : '整副牌'}。底倍 ${game.baseMultiplier}×，先看手牌再决定是否立棍。`,
      'system',
    );
  }

  emitNow() {
    this.manager.emit(this);
  }

  addGameLog(text, kind = 'system', seat = null) {
    if (!this.game) return;
    this.game.logs.push({
      id: randomId(5),
      text,
      kind,
      seat,
      at: nowMs(),
    });
    this.game.logs = this.game.logs.slice(-MAX_LOG);
  }

  readyUp(player) {
    if (this.phase !== 'declaring' || !this.game) throw new Error('现在不是立棍阶段');
    if (this.game.stickerSeat !== null) throw new Error('已经有人立棍了');
    if (this.game.declareReady.has(player.seat)) return;
    this.game.declareReady.add(player.seat);
    this.game.lastActions[player.seat] = makeLastAction('不立棍', 'ready');
    if (this.game.declareReady.size >= this.activePlayers().length) {
      this.beginPlay();
    }
  }

  declareStick(player) {
    if (this.phase !== 'declaring' || !this.game) throw new Error('现在不是立棍阶段');
    if (this.game.stickerSeat !== null) throw new Error('已经有人立棍了');
    if (this.game.declareReady.has(player.seat)) throw new Error('你已经选择了不立棍');
    this.game.stickerSeat = player.seat;
    this.game.lastActions[player.seat] = makeLastAction('立棍！', 'stick');
    const opponents = Math.max(1, this.activePlayers().length - 1);
    this.game.announcement = {
      kind: 'stick',
      seat: player.seat,
      name: player.name,
      text: `${player.name} 立棍！一人对抗其余 ${opponents} 家，本局加倍结算`,
      at: nowMs(),
      expiresAt: nowMs() + 6_000,
    };
    this.addGameLog(`${player.name} 立棍！一人对抗其余 ${opponents} 家，本局进入立棍结算。`, 'stick', player.seat);
    this.beginPlay();
  }

  beginPlay() {
    if (!this.game) return;
    const game = this.game;
    const firstSeat = game.stickerSeat ?? game.openingSeat;
    game.firstSeat = firstSeat;
    game.declareEndsAt = null;
    this.phase = 'playing';
    game.currentPlay = null;
    game.passedSeats = [];
    this.addGameLog(
      game.stickerSeat !== null
        ? `${this.seats[firstSeat].name} 立棍成功，由他先出牌。`
        : game.playerCount === 2
          ? `两人局随机先手，${this.seats[firstSeat].name} 先出牌。`
          : `无人立棍，红桃 3 的持有者 ${this.seats[firstSeat].name} 先出牌。`,
      'first',
      firstSeat,
    );
    this.setTurn(firstSeat);
  }

  setTurn(seat) {
    const game = this.game;
    game.turnSeat = seat;
    game.turnStartedAt = nowMs();
    game.turnCounter += 1;
    const player = this.seats[seat];
    game.turnEndsAt = nowMs() + TURN_MS;
    game.botActAt = player?.isBot ? nowMs() + 700 + Math.floor(Math.random() * 900) : null;
    if (player && !player.connected && !player.isBot) {
      game.turnEndsAt = nowMs() + 10_000;
    }
  }

  tickDeclare(now) {
    const game = this.game;
    if (!game || this.phase !== 'declaring') return;
    let changed = false;
    for (const [seat, plan] of game.botDeclarePlans) {
      if (now < plan.at || game.declareReady.has(seat) || game.stickerSeat !== null) continue;
      if (plan.wantsStick) {
        const bot = this.seats[seat];
        if (bot && this.phase === 'declaring') {
          this.game.stickerSeat = bot.seat;
          this.game.lastActions[bot.seat] = makeLastAction('立棍！', 'stick');
          const opponents = Math.max(1, this.activePlayers().length - 1);
          this.game.announcement = {
            kind: 'stick',
            seat: bot.seat,
            name: bot.name,
            text: `${bot.name} 立棍！一人对抗其余 ${opponents} 家，本局加倍结算`,
            at: nowMs(),
            expiresAt: nowMs() + 6_000,
          };
          this.addGameLog(`${bot.name} 立棍！一人对抗其余 ${opponents} 家，本局进入立棍结算。`, 'stick', bot.seat);
          this.beginPlay();
          this.emitNow();
          return;
        }
      }
      game.declareReady.add(seat);
      game.lastActions[seat] = makeLastAction('不立棍', 'ready');
      changed = true;
    }
    if (this.phase !== 'declaring') return;
    if (game.declareReady.size >= this.activePlayers().length) {
      this.beginPlay();
      this.emitNow();
      return;
    }
    if (game.declareEndsAt && now >= game.declareEndsAt) {
      this.addGameLog('立棍时间结束，无人立棍。', 'system');
      this.beginPlay();
      this.emitNow();
      return;
    }
    if (changed) this.emitNow();
  }

  tickPlaying(now) {
    const game = this.game;
    if (!game || this.phase !== 'playing') return;
    if (game.chaWindow) {
      const changed = this.tickChaWindow(now);
      if (changed) this.emitNow();
      return;
    }
    const turnPlayer = this.seats[game.turnSeat];
    if (!turnPlayer) return;
    if (turnPlayer.isBot) {
      if (game.botActAt && now >= game.botActAt) {
        this.botTakeTurn(turnPlayer);
      }
      return;
    }
    if (game.turnEndsAt && now >= game.turnEndsAt) {
      this.timeoutTurn(turnPlayer);
    }
  }

  botTakeTurn(player) {
    if (this.phase !== 'playing' || this.game.turnSeat !== player.seat) return;
    const action = chooseBotAction(this, player);
    if (action.type === 'play' && action.cards?.length) {
      try {
        this.playCards(player, action.cards, { bot: true });
        this.emitNow();
        return;
      } catch (error) {
        this.addGameLog(`机器人 ${player.name} 出牌失败：${error.message}`, 'error');
      }
    }
    try {
      if (this.game.currentPlay) {
        this.passTurn(player, { bot: true });
      } else {
        const card = sortCards(this.game.hands[player.seat])[0];
        this.playCards(player, [card.id], { bot: true });
      }
      this.emitNow();
    } catch (error) {
      console.error('bot fallback failed', error);
      this.emitNow();
    }
  }

  timeoutTurn(player) {
    if (this.phase !== 'playing' || this.game.turnSeat !== player.seat) return;
    if (this.game.currentPlay) {
      this.addGameLog(`${player.name} 超时，自动不要。`, 'timeout', player.seat);
      try {
        this.passTurn(player, { timeout: true });
      } catch (error) {
        console.error('timeout pass failed', error);
      }
    } else {
      this.addGameLog(`${player.name} 超时，自动打出最小的一张牌。`, 'timeout', player.seat);
      try {
        const card = sortCards(this.game.hands[player.seat])[0];
        this.playCards(player, [card.id], { timeout: true });
      } catch (error) {
        console.error('timeout play failed', error);
      }
    }
    this.emitNow();
  }

  chaEligibleSeats(actorSeat, rank) {
    const seats = [];
    for (const player of this.activePlayers()) {
      if (player.seat === actorSeat) continue;
      const count = this.game.hands[player.seat].filter((card) => card.rank === rank).length;
      if (count >= 2) seats.push(player.seat);
    }
    return seats;
  }

  maybeStartChaWindow(player, combo) {
    const game = this.game;
    if (!game || combo.type !== 'single' || combo.special) return false;
    // 已经出完牌就是一局结束，不再给其他人叉牌窗口。
    if (game.hands[player.seat].length === 0) return false;
    const eligibleSeats = this.chaEligibleSeats(player.seat, combo.rank);
    if (!eligibleSeats.length) return false;

    const at = nowMs();
    const botPlans = new Map();
    for (const seat of eligibleSeats) {
      const bot = this.seats[seat];
      if (!bot?.isBot) continue;
      botPlans.set(seat, {
        at: at + 900 + Math.floor(Math.random() * 1_600),
        wants: Math.random() < 0.58,
      });
    }

    game.chaWindow = {
      actorSeat: player.seat,
      play: { seat: player.seat, combo, at },
      eligibleSeats,
      declined: new Set(),
      botPlans,
      startedAt: at,
      endsAt: at + CHA_MS,
      nextSeat: this.nextSeat(player.seat),
      beforeCount: game.hands[player.seat].length + combo.cards.length,
    };
    // 这张单牌已经离手，叉牌/点牌都不会把它退回；先记到“上一手”，
    // 让出牌者和可叉者仍能在座位下看到它。
    game.lastPlayed[player.seat] = combo.cards.map((card) => ({ ...card }));
    game.passedSeats = [];
    game.announcement = null;
    game.currentPlay = null;
    game.lastPlay = null;
    game.turnSeat = null;
    game.turnStartedAt = at;
    game.turnEndsAt = at + CHA_MS;
    game.botActAt = null;
    return true;
  }

  resolveChaWindow() {
    const game = this.game;
    const window = game?.chaWindow;
    if (!window) return;
    const play = window.play;
    game.chaWindow = null;
    game.currentPlay = { ...play };
    game.lastPlay = { ...play };
    game.passedSeats = [];
    game.lastActions[play.seat] = makeLastAction(play.combo.label, 'play', {
      cards: play.combo.cards.map((card) => ({ ...card })),
      combo: cloneCombo(play.combo),
    });
    game.lastPlayed[play.seat] = play.combo.cards.map((card) => ({ ...card }));
    game.announcement = null;

    if (game.hands[play.seat].length === 0) {
      this.finishRound(play.seat);
      return;
    }
    const actor = this.seats[play.seat];
    this.addGameLog(`${actor.name} 打出 ${play.combo.label}`, 'play', play.seat);
    this.setTurn(window.nextSeat);
  }

  playCha(player) {
    if (this.phase !== 'playing' || !this.game) throw new Error('现在不能叉牌');
    const game = this.game;
    const window = game.chaWindow;
    if (!window) throw new Error('现在没有可以叉的单牌');
    if (!window.eligibleSeats.includes(player.seat)) throw new Error('你手里没有能叉的对子');
    if (window.declined.has(player.seat)) throw new Error('你已经放弃叉牌了');

    const rank = window.play.combo.rank;
    const hand = game.hands[player.seat];
    const pair = hand.filter((card) => card.rank === rank).slice(0, 2);
    if (pair.length < 2) throw new Error('你手里没有能叉的对子');
    const combo = classifyPlay(pair, window.play);
    if (!combo || combo.special !== 'cha') throw new Error('这对牌不能叉');

    // 叉牌者的对子拿走；出单牌者那张牌已经打出，绝不退回手里。
    // 即使随后被点牌，也只是牌桌上的牌权变化，不改变任何人的手牌数量。
    game.hands[player.seat] = sortCards(removeCards(hand, pair));

    const play = { seat: player.seat, combo, at: nowMs() };
    game.chaWindow = null;
    game.currentPlay = play;
    game.lastPlay = play;
    game.passedSeats = [];
    game.announcement = null;
    game.lastActions[window.actorSeat] = makeLastAction('被叉牌', 'cha');
    game.lastActions[player.seat] = makeLastAction(combo.label, 'play', {
      cards: combo.cards.map((card) => ({ ...card })),
      combo: cloneCombo(combo),
    });
    game.lastPlayed[player.seat] = combo.cards.map((card) => ({ ...card }));
    this.addGameLog(`${player.name} 叉牌！抢走牌权；${this.seats[window.actorSeat].name} 的单牌已经打出，不会退回手里。`, 'special', player.seat);

    if (game.hands[player.seat].length === 0) {
      this.finishRound(player.seat);
      return;
    }
    this.setTurn(this.nextSeat(player.seat));
  }

  declineCha(player) {
    if (this.phase !== 'playing' || !this.game?.chaWindow) return;
    const window = this.game.chaWindow;
    if (!window.eligibleSeats.includes(player.seat)) return;
    window.declined.add(player.seat);
    if (window.eligibleSeats.every((seat) => window.declined.has(seat))) {
      this.resolveChaWindow();
    }
  }

  tickChaWindow(now) {
    const game = this.game;
    const window = game?.chaWindow;
    if (!window) return false;
    let changed = false;

    for (const [seat, plan] of window.botPlans) {
      const bot = this.seats[seat];
      if (!bot?.isBot || window.declined.has(seat) || now < plan.at) continue;
      changed = true;
      if (plan.wants) {
        try {
          this.playCha(bot);
          return true;
        } catch {
          // 机器人判断失误时自动放弃，继续等其他人。
        }
      }
      window.declined.add(seat);
    }

    if (!game.chaWindow) return true;
    if (window.eligibleSeats.every((seat) => window.declined.has(seat)) || now >= window.endsAt) {
      this.resolveChaWindow();
      return true;
    }
    return changed;
  }

  playCards(player, cardIds, { bot = false, timeout = false } = {}) {
    if (this.phase !== 'playing' || !this.game) throw new Error('现在不能出牌');
    const game = this.game;
    const cha = game.chaWindow;

    // 叉牌窗口：只有出牌者的下家可以用正常出牌“接住”这张单牌。
    // 下家出牌即关闭叉牌窗口；其他人仍必须等叉牌结果。
    if (cha) {
      if (cha.eligibleSeats.includes(player.seat)) {
        throw new Error('请先选择叉牌或放弃');
      }
      if (cha.nextSeat !== player.seat) throw new Error('正在等待叉牌结果');
      if (!Array.isArray(cardIds) || cardIds.length === 0) throw new Error('请选择要出的牌');
      const uniqueIds = new Set(cardIds);
      if (uniqueIds.size !== cardIds.length) throw new Error('牌不能重复选择');
      const chaHand = game.hands[player.seat];
      const chaSelected = chaHand.filter((card) => uniqueIds.has(card.id));
      if (chaSelected.length !== cardIds.length) throw new Error('你手里没有这些牌');
      const chaCombo = classifyPlay(chaSelected, cha.play.combo);
      if (!chaCombo) throw new Error('这组牌不是合法牌型');
      if (!canBeat(chaCombo, cha.play.combo)) throw new Error('这手牌管不上当前的牌');
      // 先确认下家的牌合法，再落定出牌者的单牌并关闭窗口。
      this.resolveChaWindow();
    }

    if (game.turnSeat !== player.seat) throw new Error('还没轮到你出牌');
    if (!Array.isArray(cardIds) || cardIds.length === 0) throw new Error('请选择要出的牌');
    const uniqueIds = new Set(cardIds);
    if (uniqueIds.size !== cardIds.length) throw new Error('牌不能重复选择');
    const hand = game.hands[player.seat];
    const selected = hand.filter((card) => uniqueIds.has(card.id));
    if (selected.length !== cardIds.length) throw new Error('你手里没有这些牌');

    const current = game.currentPlay?.combo || null;
    const combo = classifyPlay(selected, current);
    if (!combo) throw new Error('这组牌不是合法牌型');
    if (current && !canBeat(combo, current)) {
      if (combo.type === 'oneFourFour') {
        throw new Error('144 管不了叉牌或点牌');
      }
      throw new Error('这手牌管不上当前的牌');
    }

    game.hands[player.seat] = removeCards(hand, selected);
    // 单牌落下后先给其他有同点数对子的玩家一个“抢叉”窗口。
    // 窗口内不写 lastPlay/lastAction，非相关玩家的快照会被隐藏这张牌。
    if (this.maybeStartChaWindow(player, combo)) return;
    const play = { seat: player.seat, combo, at: nowMs() };
    game.lastPlay = play;
    game.currentPlay = play;
    game.passedSeats = [];
    game.announcement = null;
    game.lastActions[player.seat] = makeLastAction(combo.label, 'play', {
      cards: combo.cards.map((card) => ({ ...card })),
      combo: cloneCombo(combo),
    });
    game.lastPlayed[player.seat] = combo.cards.map((card) => ({ ...card }));
    this.addGameLog(`${player.name} 打出 ${combo.label}`, 'play', player.seat);

    if (game.hands[player.seat].length === 0) {
      this.finishRound(player.seat);
      return;
    }

    // 144 和点牌通杀：无人能管，打牌者直接重新领出。
    if (combo.type === 'oneFourFour' || combo.special === 'dian') {
      if (combo.type === 'oneFourFour') {
        this.addGameLog('144 通杀，包括王炸在内都管不了，牌权归出牌者。', 'special', player.seat);
      } else {
        this.addGameLog('点牌通杀，牌权回到点牌者手中。', 'special', player.seat);
      }
      game.currentPlay = null;
      game.passedSeats = [];
      this.setTurn(player.seat);
      return;
    }

    this.setTurn(this.nextSeat(player.seat));
  }

  passTurn(player, { bot = false, timeout = false } = {}) {
    if (this.phase !== 'playing' || !this.game) throw new Error('现在不能过牌');
    const game = this.game;
    const cha = game.chaWindow;

    // 下家如果选择不要，同样视为正常接过了出牌者的单牌，叉牌窗口结束。
    if (cha) {
      if (cha.eligibleSeats.includes(player.seat)) {
        throw new Error('请先选择叉牌或放弃');
      }
      if (cha.nextSeat !== player.seat) throw new Error('正在等待叉牌结果');
      this.resolveChaWindow();
    }

    if (game.turnSeat !== player.seat) throw new Error('还没轮到你');
    if (!game.currentPlay) throw new Error('你是先手，必须出牌');
    if (game.passedSeats.includes(player.seat)) return;
    game.passedSeats.push(player.seat);
    game.lastActions[player.seat] = makeLastAction('不要', 'pass');
    if (!timeout) this.addGameLog(`${player.name} 不要`, 'pass', player.seat);

    if (game.passedSeats.length >= this.activePlayers().length - 1) {
      const leaderSeat = game.currentPlay.seat;
      const oldLabel = game.currentPlay.combo.label;
      game.currentPlay = null;
      game.passedSeats = [];
      this.addGameLog(`${oldLabel} 无人再管，${this.seats[leaderSeat].name} 重新领出。`, 'trick', leaderSeat);
      this.setTurn(leaderSeat);
      return;
    }

    this.setTurn(this.nextSeat(player.seat));
  }

  finishRound(winnerSeat) {
    const game = this.game;
    if (!game || this.phase === 'roundEnd') return;
    this.phase = 'roundEnd';
    game.chaWindow = null;
    game.turnSeat = null;
    game.turnEndsAt = null;
    game.botActAt = null;
    game.winnerSeat = winnerSeat;
    game.finishedAt = nowMs();
    game.announcement = null;
    const winner = this.seats[winnerSeat];
    const stickerSeat = game.stickerSeat;
    const stickerWon = stickerSeat !== null && stickerSeat === winnerSeat;
    const base = game.baseMultiplier;
    const rows = [];
    const activePlayers = this.activePlayers();
    const mode = stickerSeat === null ? 'normal' : stickerWon ? 'stickerWin' : 'stickerLoss';
    let pot = 0;
    let perPlayer = 0;
    let stickerRemaining = 0;

    if (mode === 'stickerLoss') {
      // 立棍者输了：其余每家都从立棍者剩余手牌获得双倍分，赢家也不再收其他人的剩牌分。
      const sticker = this.seats[stickerSeat];
      stickerRemaining = game.hands[stickerSeat].length;
      perPlayer = stickerRemaining * base * 2;
      const beneficiaries = activePlayers.filter((player) => player.seat !== stickerSeat);
      const totalLoss = perPlayer * beneficiaries.length;
      pot = totalLoss;
      sticker.score -= totalLoss;
      rows.push({
        seat: sticker.seat,
        name: sticker.name,
        isBot: sticker.isBot,
        remaining: stickerRemaining,
        rate: 2,
        delta: -totalLoss,
        scoreBefore: sticker.score + totalLoss,
      });
      for (const player of beneficiaries) {
        player.score += perPlayer;
        rows.push({
          seat: player.seat,
          name: player.name,
          isBot: player.isBot,
          remaining: game.hands[player.seat].length,
          rate: 2,
          delta: perPlayer,
          scoreBefore: player.score - perPlayer,
        });
      }
    } else {
      for (const player of activePlayers) {
        const remaining = game.hands[player.seat].length;
        if (player.seat === winnerSeat) {
          rows.push({
            seat: player.seat,
            name: player.name,
            isBot: player.isBot,
            remaining,
            rate: 0,
            delta: 0,
            scoreBefore: player.score,
          });
          continue;
        }
        const rate = mode === 'stickerWin' ? 2 : 1;
        const loss = remaining * base * rate;
        player.score -= loss;
        pot += loss;
        rows.push({
          seat: player.seat,
          name: player.name,
          isBot: player.isBot,
          remaining,
          rate,
          delta: -loss,
          scoreBefore: player.score + loss,
        });
      }
      winner.score += pot;
      const winnerRow = rows.find((row) => row.seat === winnerSeat);
      winnerRow.delta = pot;
      winnerRow.scoreBefore = winner.score - pot;
    }

    rows.sort((a, b) => a.seat - b.seat);
    for (const row of rows) row.scoreAfter = this.seats[row.seat].score;

    game.results = {
      winnerSeat,
      winnerName: winner.name,
      stickerSeat,
      stickerWon,
      mode,
      baseMultiplier: base,
      pot,
      perPlayer,
      stickerRemaining,
      rows,
      finishedAt: game.finishedAt,
    };
    game.lastActions[winnerSeat] = makeLastAction('出完啦！', 'win');
    this.addGameLog(`${winner.name} 率先出完牌，本局结束。`, 'win', winnerSeat);
    if (mode === 'stickerWin') {
      const loserCount = Math.max(1, activePlayers.length - 1);
      this.addGameLog(
        `立棍大胜！其余 ${loserCount} 家按双倍向 ${winner.name} 付分。`,
        'stake',
        stickerSeat,
      );
    } else if (mode === 'stickerLoss') {
      const beneficiaryCount = Math.max(1, activePlayers.length - 1);
      this.addGameLog(
        `立棍失败！${this.seats[stickerSeat].name} 剩余 ${stickerRemaining} 张，按双倍向其余 ${beneficiaryCount} 家各赔 ${perPlayer} 分，共 ${pot} 分。`,
        'stake',
        stickerSeat,
      );
    }
  }

  snapshotFor(viewer) {
    const game = this.game;
    const now = nowMs();
    const me = viewer || this.seats.find((p) => p && !p.isBot) || null;
    const viewerSeat = me?.seat ?? null;
    const chaWindow = game?.chaWindow || null;
    const isChaActor = Boolean(chaWindow && viewerSeat === chaWindow.actorSeat);
    const isChaEligible = Boolean(
      chaWindow && viewerSeat != null && chaWindow.eligibleSeats.includes(viewerSeat),
    );
    // 出牌者的下家如果自己没有叉牌，应该看到这张单牌并正常轮到他；
    // 其他无关玩家继续看到出牌者“思考中”。这样叉牌抢权不会破坏下家的正常视角。
    const isChaNext = Boolean(
      chaWindow
        && viewerSeat != null
        && viewerSeat === chaWindow.nextSeat
        && !isChaActor
        && !isChaEligible,
    );
    const seesPending = Boolean(chaWindow && (isChaActor || isChaEligible || isChaNext));
    const pendingPlay = chaWindow ? serializePlay(chaWindow.play) : null;
    const hidePending = Boolean(chaWindow && !seesPending);
    const visiblePending = chaWindow && seesPending ? pendingPlay : null;
    const lastActionsView = {};
    for (const [seat, action] of Object.entries(game?.lastActions || {})) {
      lastActionsView[seat] = { ...action };
    }
    if (chaWindow) {
      lastActionsView[chaWindow.actorSeat] = seesPending
        ? {
            text: chaWindow.play.combo.label,
            kind: 'play',
            at: chaWindow.play.at,
            cards: chaWindow.play.combo.cards.map((card) => ({ ...card })),
            combo: cloneCombo(chaWindow.play.combo),
          }
        : { text: '思考中…', kind: 'thinking', at: chaWindow.startedAt };
    }
    const playerView = (p) => {
      if (!p) return null;
      const hiddenActorCount = chaWindow && p.seat === chaWindow.actorSeat && !seesPending;
      return {
        id: p.id,
        name: p.name,
        seat: p.seat,
        score: p.score,
        isBot: p.isBot,
        connected: p.isBot ? true : p.connected,
        isHost: p.id === this.hostId,
        ready: Boolean(game?.declareReady?.has(p.seat)),
        sticker: game?.stickerSeat === p.seat,
        cardCount: game
          ? hiddenActorCount
            ? chaWindow.beforeCount
            : game.hands[p.seat].length
          : 0,
        lastAction: chaWindow
          ? lastActionsView[p.seat] || null
          : game?.lastActions?.[p.seat] || null,
        lastPlayed: chaWindow && p.seat === chaWindow.actorSeat && !seesPending
          ? []
          : (game?.lastPlayed?.[p.seat] || []).map((card) => ({ ...card })),
        isWinner: game?.results?.winnerSeat === p.seat,
      };
    };

    let results = null;
    if (game?.results) {
      results = {
        ...game.results,
        rows: game.results.rows.map((row) => ({ ...row })),
      };
    }

    return {
      roomId: this.id,
      phase: this.phase,
      version: this.version,
      serverNow: now,
      hostId: this.hostId,
      myId: me?.id || null,
      mySeat: me?.seat ?? null,
      roundNo: this.roundNo,
      scoreEditable: this.phase === 'waiting' && this.roundNo === 0,
      theme: this.theme || 'green',
      config: {
        baseMultiplier: this.multiplier,
        roundMultiplier: game?.baseMultiplier ?? this.multiplier,
      },
      notices: this.notices.slice(-10),
      chat: this.chat.slice(-60).map((entry) => ({ ...entry })),
      hand: me && game ? sortCards(game.hands[me.seat]) : [],
      players: this.seats.map(playerView),
      game: game
        ? {
            round: game.round,
            playerCount: game.playerCount,
            deckMode: game.deckMode,
            halfNo: game.halfNo,
            baseMultiplier: game.baseMultiplier,
            stickerSeat: game.stickerSeat,
            heartSeat: game.heartSeat,
            openingSeat: game.openingSeat,
            firstSeat: game.firstSeat,
            turnSeat: chaWindow
              ? isChaEligible
                ? chaWindow.actorSeat
                : isChaActor || isChaNext
                  ? chaWindow.nextSeat
                  : chaWindow.actorSeat
              : game.turnSeat,
            currentPlay: chaWindow
              ? visiblePending
              : serializePlay(game.currentPlay),
            lastPlay: chaWindow
              ? visiblePending
              : serializePlay(game.lastPlay),
            passedSeats: chaWindow ? [] : [...game.passedSeats],
            turnEndsAt: chaWindow ? chaWindow.endsAt : game.turnEndsAt,
            turnStartedAt: chaWindow ? chaWindow.startedAt : game.turnStartedAt,
            declareEndsAt: game.declareEndsAt,
            declareReadySeats: game.declareReady ? [...game.declareReady] : [],
            logs: game.logs.map((entry) => ({ ...entry })),
            lastActions: lastActionsView,
            chaWindow: chaWindow && isChaEligible
              ? {
                  active: true,
                  eligible: !chaWindow.declined.has(viewerSeat),
                  declined: chaWindow.declined.has(viewerSeat),
                  actorSeat: chaWindow.actorSeat,
                  rank: chaWindow.play.combo.rank,
                  endsAt: chaWindow.endsAt,
                  startedAt: chaWindow.startedAt,
                }
              : null,
            announcement: game.announcement && game.announcement.expiresAt > now
              ? { ...game.announcement }
              : null,
            results,
            finishedAt: game.finishedAt,
            winnerSeat: game.winnerSeat,
          }
        : null,
    };
  }
}

function chooseBotAction(room, player) {
  const game = room.game;
  if (!game) return { type: 'pass' };
  const hand = game.hands[player.seat];
  const currentPlay = game.currentPlay;
  const current = currentPlay?.combo || null;
  const moves = generateLegalMoves(hand, current);
  if (moves.length === 0) return { type: 'pass' };

  if (!current) {
    const safe = moves.filter(
      (move) => !['oneFourFour', 'rocket', 'bomb3', 'bomb4'].includes(move.type),
    );
    const choice = (safe.length ? safe : moves)[0];
    return { type: 'play', cards: choice.cards.map((card) => card.id) };
  }

  const dian = moves.find((move) => move.special === 'dian');
  if (dian) return { type: 'play', cards: dian.cards.map((card) => card.id) };

  const owner = room.seats[currentPlay.seat];
  const ownerCount = owner ? game.hands[owner.seat].length : 99;
  const cha = moves.find((move) => move.special === 'cha');
  const regular = moves.filter(
    (move) =>
      !['bomb3', 'bomb4', 'rocket', 'oneFourFour', 'cha', 'dian'].includes(move.type) &&
      !move.special,
  );

  if (regular.length > 0) {
    if (cha && (ownerCount <= 4 || Math.random() < 0.25)) {
      return { type: 'play', cards: cha.cards.map((card) => card.id) };
    }
    const choice = regular[0];
    return { type: 'play', cards: choice.cards.map((card) => card.id) };
  }

  if (cha) {
    return { type: 'play', cards: cha.cards.map((card) => card.id) };
  }

  const bombs = moves.filter((move) =>
    ['bomb3', 'bomb4', 'rocket', 'oneFourFour'].includes(move.type),
  );
  if (bombs.length === 0) return { type: 'pass' };
  const aggressive = ownerCount <= 5 || hand.length <= 6 || Math.random() < 0.2;
  if (!aggressive) return { type: 'pass' };
  return { type: 'play', cards: bombs[0].cards.map((card) => card.id) };
}

