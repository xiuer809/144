import assert from 'node:assert/strict';
import { RoomManager } from '../server/room.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`✔ ${name}`);
  } catch (error) {
    console.error(`✘ ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

function card(rank, suit = 'S') {
  return { id: `${suit}-${rank}`, rank, suit };
}

function makeRoom() {
  const manager = new RoomManager();
  const { room, player } = manager.createRoom('房主');
  for (let i = 0; i < 3; i += 1) {
    manager.action(player.token, { type: 'addBot' });
  }
  return { manager, room, host: player, token: player.token };
}

function forcePlaying(room, hands, turnSeat = 0, stickerSeat = null) {
  room.phase = 'playing';
  room.game.hands = hands;
  room.game.stickerSeat = stickerSeat;
  room.game.turnSeat = turnSeat;
  room.game.turnEndsAt = Date.now() + 40_000;
  room.game.declareEndsAt = null;
  room.game.currentPlay = null;
  room.game.lastPlay = null;
  room.game.passedSeats = [];
  room.game.results = null;
  room.game.winnerSeat = null;
  room.game.finishedAt = null;
  room.game.announcement = null;
}

test('创建房间、填机器人、改分与倍率、发牌', () => {
  const { manager, room, host } = makeRoom();
  assert.match(room.id, /^[A-Z2-9]{4}$/);
  assert.equal(room.seats.filter(Boolean).length, 4);
  assert.equal(host.score, 100);
  assert.equal(host.seat, 0);

  manager.action(host.token, { type: 'setScore', score: 200 });
  manager.action(host.token, { type: 'setMultiplier', multiplier: 3 });
  manager.action(host.token, { type: 'start' });

  assert.equal(room.phase, 'declaring');
  assert.equal(room.roundNo, 1);
  assert.equal(room.game.baseMultiplier, 3);
  assert.equal(host.score, 200);
  const totalCards = room.game.hands.reduce((sum, hand) => sum + hand.length, 0);
  assert.equal(totalCards, 54);
  assert.equal(
    room.game.heartSeat,
    room.game.hands.findIndex((hand) => hand.some((card) => card.id === 'H-3')),
  );
  assert.equal(room.game.openingSeat, room.game.heartSeat);
  for (const hand of room.game.hands) {
    assert.ok(hand.length === 13 || hand.length === 14);
  }
  const snapshot = manager.snapshotFor(room, host);
  assert.ok(snapshot.hand.length === 13 || snapshot.hand.length === 14);
  assert.equal(snapshot.players.length, 4);
  assert.equal(snapshot.scoreEditable, false);
  assert.equal(snapshot.config.roundMultiplier, 3);
});

test('两人局从 52 张中随机使用一半，下一局换另一半', () => {
  const manager = new RoomManager();
  const { room, player: host } = manager.createRoom('甲');
  const { player: guest } = manager.joinRoom(room.id, '乙');
  assert.equal(room.seats.filter(Boolean).length, 2);

  manager.action(host.token, { type: 'start' });
  assert.equal(room.game.playerCount, 2);
  assert.equal(room.game.deckMode, 'half');
  assert.equal(room.game.halfNo, 1);
  const firstHalf = room.game.hands.flat().map((card) => card.id);
  assert.equal(firstHalf.length, 26);
  assert.ok(firstHalf.every((id) => !id.startsWith('J-')));
  assert.ok(room.game.hands.filter((hand) => hand.length > 0).every((hand) => hand.length === 13));

  manager.action(host.token, { type: 'ready' });
  manager.action(guest.token, { type: 'ready' });
  assert.equal(room.phase, 'playing');
  assert.equal(room.game.firstSeat, room.game.openingSeat);
  assert.equal(room.game.turnSeat, room.game.openingSeat);
  assert.ok([host.seat, guest.seat].includes(room.game.firstSeat));
  const snapshot = manager.snapshotFor(room, guest);
  assert.equal(snapshot.hand.length, 13);
  assert.equal(snapshot.players.filter(Boolean).length, 2);
  assert.equal(snapshot.players.length, 4);

  // 快速结束第一局，开始第二局，验证使用另一半牌。
  forcePlaying(room, [[card('4')], [card('5'), card('7')], [], []], host.seat);
  manager.action(host.token, { type: 'play', cards: ['S-4'] });
  assert.equal(room.phase, 'roundEnd');
  manager.action(host.token, { type: 'start' });
  assert.equal(room.game.halfNo, 2);
  const secondHalf = room.game.hands.flat().map((card) => card.id);
  assert.equal(secondHalf.length, 26);
  assert.equal(new Set([...firstHalf, ...secondHalf]).size, 52);
  assert.equal(firstHalf.filter((id) => secondHalf.includes(id)).length, 0);
  assert.ok(room.game.hands.filter((hand) => hand.length > 0).every((hand) => hand.length === 13));
});

test('三人局使用整副牌，每人 18 张', () => {
  const manager = new RoomManager();
  const { room, player: host } = manager.createRoom('甲');
  manager.joinRoom(room.id, '乙');
  manager.joinRoom(room.id, '丙');
  manager.action(host.token, { type: 'start' });
  assert.equal(room.game.playerCount, 3);
  assert.equal(room.game.deckMode, 'full');
  assert.equal(room.game.hands.flat().length, 54);
  assert.equal(
    room.game.heartSeat,
    room.game.hands.findIndex((hand) => hand.some((card) => card.id === 'H-3')),
  );
  assert.equal(room.game.openingSeat, room.game.heartSeat);
  assert.deepEqual(room.game.hands.filter((hand) => hand.length > 0).map((hand) => hand.length), [18, 18, 18]);
});

test('三人局按三名活跃玩家结算', () => {
  const manager = new RoomManager();
  const { room, player: host } = manager.createRoom('甲');
  manager.action(host.token, { type: 'addBot' });
  manager.action(host.token, { type: 'addBot' });
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('4')],
    [card('5'), card('7')],
    [card('6')],
    [],
  ]);
  manager.action(host.token, { type: 'play', cards: ['S-4'] });
  assert.equal(room.phase, 'roundEnd');
  assert.equal(room.game.results.rows.length, 3);
  assert.equal(room.game.results.pot, 3);
  assert.equal(room.seats.filter(Boolean).reduce((sum, player) => sum + player.score, 0), 300);
});

test('两人局结算只让一个输家付分', () => {
  const manager = new RoomManager();
  const { room, player: host } = manager.createRoom('甲');
  manager.joinRoom(room.id, '乙');
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('4')],
    [card('5'), card('6')],
    [],
    [],
  ]);
  manager.action(host.token, { type: 'play', cards: ['S-4'] });
  assert.equal(room.phase, 'roundEnd');
  assert.equal(room.game.results.rows.length, 2);
  assert.equal(room.game.results.pot, 2);
  assert.equal(host.score, 102);
  assert.equal(room.seats[1].score, 98);
  assert.equal(room.seats.filter(Boolean).reduce((sum, player) => sum + player.score, 0), 200);
});

test('2 人局一次不要、3 人局两次不要后，牌权回到最后出牌者', () => {
  const manager = new RoomManager();
  const { room, player: host } = manager.createRoom('甲');
  const { player: guest } = manager.joinRoom(room.id, '乙');
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [[card('4'), card('7')], [card('5')], [], []]);
  manager.action(host.token, { type: 'play', cards: ['S-4'] });
  assert.throws(() => room.passTurn(host), /还没轮到你/);
  assert.equal(room.game.turnSeat, 1);
  room.passTurn(guest);
  assert.equal(room.game.currentPlay, null);
  assert.equal(room.game.turnSeat, 0);

  const manager3 = new RoomManager();
  const { room: room3, player: host3 } = manager3.createRoom('A');
  manager3.action(host3.token, { type: 'addBot' });
  manager3.action(host3.token, { type: 'addBot' });
  manager3.action(host3.token, { type: 'start' });
  forcePlaying(room3, [[card('4'), card('7')], [card('5')], [card('6')], []], 0);
  manager3.action(host3.token, { type: 'play', cards: ['S-4'] });
  room3.passTurn(room3.seats[1]);
  assert.equal(room3.game.turnSeat, 2);
  room3.passTurn(room3.seats[2]);
  assert.equal(room3.game.currentPlay, null);
  assert.equal(room3.game.turnSeat, 0);
});

test('普通结算：赢家通吃三家，每张手牌乘倍率', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'setScore', score: 200 });
  manager.action(host.token, { type: 'setMultiplier', multiplier: 2 });
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('4')],
    [card('5'), card('5', 'H')],
    [card('6'), card('6', 'H'), card('7')],
    [card('8'), card('9'), card('10'), card('J')],
  ]);

  manager.action(host.token, { type: 'play', cards: ['S-4'] });

  assert.equal(room.phase, 'roundEnd');
  assert.equal(room.game.results.winnerSeat, 0);
  assert.equal(room.game.results.pot, 18);
  assert.equal(host.score, 218);
  assert.deepEqual(
    room.seats.map((p) => p.score),
    [218, 96, 94, 92],
  );
  const total = room.seats.reduce((sum, p) => sum + p.score, 0);
  assert.equal(total, 500);
  assert.equal(manager.snapshotFor(room, host).game.results.rows[0].delta, 18);
});

test('叉牌 -> 点牌：点牌通杀并夺回牌权', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('5'), card('K')],
    [card('5', 'C'), card('5', 'D'), card('Q')],
    [card('5', 'H'), card('9'), card('10')],
    [card('6'), card('7'), card('8'), card('9', 'H')],
  ]);

  manager.action(host.token, { type: 'play', cards: ['S-5'] });
  assert.equal(room.game.chaWindow.actorSeat, 0);
  assert.deepEqual([...room.game.chaWindow.eligibleSeats].sort(), [1]);
  assert.equal(room.game.currentPlay, null);
  assert.equal(room.game.turnSeat, null);

  const bot1 = room.seats[1];
  room.playCha(bot1);
  assert.equal(room.game.currentPlay.combo.special, 'cha');
  assert.equal(room.game.turnSeat, 2);
  // 已经打出的 S-5 不能因为被叉而退回出牌者手里。
  assert.equal(room.game.hands[0].length, 1);
  assert.deepEqual(room.game.lastPlayed[0].map((item) => item.id), ['S-5']);

  const bot2 = room.seats[2];
  room.playCards(bot2, ['H-5']);
  assert.equal(room.phase, 'playing');
  assert.equal(room.game.currentPlay, null);
  assert.equal(room.game.turnSeat, 2);
  assert.equal(room.game.hands[2].length, 2);
  // 点牌同样不会把已经打出的单牌退回出牌者手里。
  assert.equal(room.game.hands[0].length, 1);
  assert.deepEqual(room.game.lastPlayed[0].map((item) => item.id), ['S-5']);

  // 前端拿到的快照也必须是 1 张，座位下仍显示这张已经打出的 S-5。
  const hostView = manager.snapshotFor(room, host);
  assert.equal(hostView.players[0].cardCount, 1);
  assert.deepEqual(hostView.players[0].lastPlayed.map((item) => item.id), ['S-5']);
});

test('叉牌窗口：非相关玩家看不到单牌，叉牌者可直接抢权', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('5'), card('K')],
    [card('5', 'C'), card('5', 'D'), card('Q')],
    [card('5', 'H'), card('9'), card('10')],
    [card('6'), card('7'), card('8'), card('9', 'H')],
  ]);

  manager.action(host.token, { type: 'play', cards: ['S-5'] });
  assert.ok(room.game.chaWindow);
  assert.equal(room.game.currentPlay, null);
  assert.equal(room.game.turnSeat, null);

  const hostView = manager.snapshotFor(room, host);
  assert.equal(hostView.game.currentPlay.combo.type, 'single');
  assert.equal(hostView.game.turnSeat, 1);
  assert.equal(hostView.game.chaWindow, null);
  assert.deepEqual(hostView.game.lastActions[0].cards.map((card) => card.id), ['S-5']);

  const bot1 = room.seats[1];
  const chaView = manager.snapshotFor(room, bot1);
  assert.equal(chaView.game.currentPlay.combo.type, 'single');
  assert.equal(chaView.game.turnSeat, 0);
  assert.equal(chaView.game.chaWindow.active, true);
  assert.equal(chaView.game.chaWindow.eligible, true);

  const otherView = manager.snapshotFor(room, room.seats[2]);
  assert.equal(otherView.game.currentPlay, null);
  assert.equal(otherView.game.turnSeat, 0);
  assert.equal(otherView.game.chaWindow, null);
  assert.equal(otherView.players[0].lastAction.text, '思考中…');
  assert.equal(otherView.players[0].cardCount, 2);

  room.playCha(bot1);
  assert.equal(room.game.currentPlay.combo.special, 'cha');
  assert.equal(room.game.turnSeat, 2);
  assert.equal(room.game.hands[0].length, 1);
  assert.equal(room.game.hands[1].length, 1);
  assert.deepEqual(room.game.lastPlayed[0].map((item) => item.id), ['S-5']);
  assert.equal(manager.snapshotFor(room, host).game.currentPlay.combo.special, 'cha');
});

test('叉牌窗口：下家无叉时看到正常单牌，可以直接接牌并关闭窗口', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('5'), card('K')],
    [card('4'), card('6')],
    [card('5', 'C'), card('5', 'D'), card('Q')],
    [card('7'), card('8')],
  ]);

  manager.action(host.token, { type: 'play', cards: ['S-5'] });
  assert.ok(room.game.chaWindow);
  assert.equal(room.game.chaWindow.nextSeat, 1);

  const nextView = manager.snapshotFor(room, room.seats[1]);
  assert.equal(nextView.game.currentPlay.combo.type, 'single');
  assert.equal(nextView.game.currentPlay.combo.rank, '5');
  assert.equal(nextView.game.turnSeat, 1);
  assert.equal(nextView.game.chaWindow, null);
  assert.equal(nextView.players[0].cardCount, 1);
  assert.equal(nextView.players[0].lastAction.text, '5');

  // 管不上的一手不能关闭窗口。
  assert.throws(() => room.playCards(room.seats[1], ['S-4']), /管不上/);
  assert.ok(room.game.chaWindow);

  // 下家正常接住这张单牌后，叉牌窗口结束，出牌者的牌仍然已经打出。
  room.playCards(room.seats[1], ['S-6']);
  assert.equal(room.game.chaWindow, null);
  assert.equal(room.game.currentPlay.combo.rank, '6');
  assert.equal(room.game.turnSeat, 2);
  assert.equal(room.game.hands[0].length, 1);
  assert.equal(room.game.hands[1].length, 1);
  assert.deepEqual(room.game.lastPlayed[0].map((item) => item.id), ['S-5']);
});

test('叉牌窗口：下家不要也会关闭窗口', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('5'), card('K')],
    [card('4'), card('6')],
    [card('5', 'C'), card('5', 'D'), card('Q')],
    [card('7'), card('8')],
  ]);
  manager.action(host.token, { type: 'play', cards: ['S-5'] });
  assert.ok(room.game.chaWindow);
  room.passTurn(room.seats[1]);
  assert.equal(room.game.chaWindow, null);
  assert.equal(room.game.currentPlay.combo.rank, '5');
  assert.equal(room.game.turnSeat, 2);
  assert.equal(room.game.hands[0].length, 1);
});

test('聊天和桌布：房主切换主题，聊天广播给所有人', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'chat', text: '  你好，来一局  ' });
  manager.action(host.token, { type: 'setTheme', theme: 'wood' });
  const snapshot = manager.snapshotFor(room, host);
  assert.equal(snapshot.theme, 'wood');
  assert.equal(snapshot.chat.length, 1);
  assert.equal(snapshot.chat[0].text, '你好，来一局');
  assert.throws(
    () => manager.action(host.token, { type: 'setTheme', theme: 'space' }),
    /未知|桌布|主题/,
  );
});

test('144 通杀后立即重新领出', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('A'), card('4'), card('4', 'H'), card('7')],
    [card('6'), card('6', 'H')],
    [card('8'), card('8', 'H')],
    [card('9'), card('9', 'H')],
  ]);

  manager.action(host.token, { type: 'play', cards: ['S-A', 'S-4', 'H-4'] });
  assert.equal(room.phase, 'playing');
  assert.equal(room.game.currentPlay, null);
  assert.equal(room.game.turnSeat, 0);
  assert.equal(room.game.hands[0].length, 1);
});

test('三家连续不要后，最后出牌者重新领出', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('6'), card('K')],
    [card('7')],
    [card('8')],
    [card('9')],
  ]);
  manager.action(host.token, { type: 'play', cards: ['S-6'] });
  for (let seat = 1; seat <= 3; seat += 1) {
    room.passTurn(room.seats[seat]);
  }
  assert.equal(room.game.currentPlay, null);
  assert.equal(room.game.turnSeat, 0);
  assert.deepEqual(room.game.passedSeats, []);
});

test('立棍胜：三家都按双倍付分', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'setMultiplier', multiplier: 2 });
  manager.action(host.token, { type: 'start' });
  forcePlaying(
    room,
    [
      [card('4'), card('4', 'H')],
      [card('5')],
      [card('6'), card('6', 'H'), card('7')],
      [card('8'), card('9'), card('10'), card('J')],
    ],
    1,
    1,
  );

  const sticker = room.seats[1];
  room.playCards(sticker, ['S-5']);

  assert.equal(room.phase, 'roundEnd');
  assert.equal(room.game.results.stickerWon, true);
  assert.equal(room.game.results.pot, 36);
  assert.deepEqual(
    room.seats.map((p) => p.score),
    [92, 136, 88, 84],
  );
  assert.equal(room.seats.reduce((sum, p) => sum + p.score, 0), 400);
});

test('立棍负：立棍者按剩余手牌双倍赔给其余每家', () => {
  const { manager, room, host } = makeRoom();
  manager.action(host.token, { type: 'setMultiplier', multiplier: 2 });
  manager.action(host.token, { type: 'start' });
  forcePlaying(
    room,
    [
      [card('4')],
      [card('5'), card('5', 'H')],
      [card('6'), card('6', 'H'), card('7')],
      [card('8'), card('9'), card('10'), card('J')],
    ],
    0,
    1,
  );

  manager.action(host.token, { type: 'play', cards: ['S-4'] });

  assert.equal(room.phase, 'roundEnd');
  assert.equal(room.game.results.stickerWon, false);
  assert.equal(room.game.results.mode, 'stickerLoss');
  assert.equal(room.game.results.stickerRemaining, 2);
  assert.equal(room.game.results.perPlayer, 8);
  assert.equal(room.game.results.pot, 24);
  assert.deepEqual(
    room.seats.map((p) => p.score),
    [108, 76, 108, 108],
  );
  const stickerRow = room.game.results.rows.find((row) => row.seat === 1);
  assert.equal(stickerRow.rate, 2);
  assert.equal(stickerRow.delta, -24);
  assert.equal(room.game.results.rows.find((row) => row.seat === 0).delta, 8);
});

test('四个机器人可自动打完一整局，分数守恒', () => {
  const { manager, room } = makeRoom();
  manager.action(room.seats[0].token, { type: 'start' });
  for (const player of room.seats) player.isBot = true;
  room.tickDeclare(Date.now() + 60_000);
  assert.equal(room.phase, 'playing');

  const now = Date.now() + 60_000;
  let guard = 0;
  while (room.phase === 'playing' && guard < 600) {
    room.tickPlaying(now);
    guard += 1;
  }
  assert.equal(room.phase, 'roundEnd', `机器人对局在 ${guard} 步后仍未结束`);
  assert.equal(room.game.winnerSeat !== null, true);
  assert.equal(room.seats.reduce((sum, p) => sum + p.score, 0), 400);
  assert.ok(room.game.logs.length > 0);
  console.log(`  （机器人对局用了 ${guard} 步，${room.game.results.pot} 分底池）`);
});

test('一局结束后可以离开，房间回到等待状态', () => {
  const manager = new RoomManager();
  const { room, player: host } = manager.createRoom('房主');
  const { player: guest } = manager.joinRoom(room.id, '玩家B');
  manager.action(host.token, { type: 'addBot' });
  manager.action(host.token, { type: 'addBot' });
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('4')],
    [card('5'), card('5', 'H')],
    [card('6'), card('6', 'H')],
    [card('7'), card('7', 'H')],
  ]);

  manager.action(host.token, { type: 'play', cards: ['S-4'] });
  assert.equal(room.phase, 'roundEnd');

  manager.leave(guest.token);
  assert.equal(room.phase, 'waiting');
  assert.equal(room.game, null);
  assert.equal(room.seats[guest.seat], null);
  assert.equal(room.hostId, host.id);
  assert.equal(manager.rooms.has(room.id), true);

  // 最后一名真人离开后，带机器人的房间也应被回收。
  manager.leave(host.token);
  assert.equal(manager.rooms.has(room.id), false);
});

test('牌局中退出会作废本局且不计分，房主可以重新开局', () => {
  const manager = new RoomManager();
  const { room, player: host } = manager.createRoom('房主');
  const { player: guest } = manager.joinRoom(room.id, '玩家B');
  manager.action(host.token, { type: 'addBot' });
  manager.action(host.token, { type: 'addBot' });
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('4')],
    [card('5'), card('5', 'H')],
    [card('6')],
    [card('7')],
  ], host.seat);

  const scoresBefore = room.seats.filter(Boolean).map((player) => [player.id, player.score]);
  manager.leave(guest.token);

  assert.equal(room.phase, 'waiting');
  assert.equal(room.game, null);
  assert.equal(room.roundNo, 0);
  assert.equal(room.seats[guest.seat], null);
  assert.equal(room.hostId, host.id);
  assert.deepEqual(
    room.seats.filter(Boolean).map((player) => [player.id, player.score]),
    scoresBefore.filter(([id]) => id !== guest.id),
  );
  assert.equal(manager.rooms.has(room.id), true);

  manager.action(host.token, { type: 'start' });
  assert.equal(room.phase, 'declaring');
  assert.equal(room.roundNo, 1);
  assert.equal(room.game.playerCount, 3);
  assert.equal(room.game.hands.flat().length, 54);
});

test('牌局中房主退出，房主移交给另一位真人且本局作废', () => {
  const manager = new RoomManager();
  const { room, player: host } = manager.createRoom('房主');
  const { player: guest } = manager.joinRoom(room.id, '玩家B');
  manager.action(host.token, { type: 'start' });
  forcePlaying(room, [
    [card('4')],
    [card('5'), card('6')],
    [],
    [],
  ], host.seat);

  manager.leave(host.token);
  assert.equal(room.phase, 'waiting');
  assert.equal(room.game, null);
  assert.equal(room.seats[host.seat], null);
  assert.equal(room.hostId, guest.id);
  assert.equal(manager.rooms.has(room.id), true);

  manager.leave(guest.token);
  assert.equal(manager.rooms.has(room.id), false);
});

console.log(`\n${passed} 个房间测试通过`);
