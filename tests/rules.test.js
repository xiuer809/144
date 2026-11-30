import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeDeck,
  makeDeckWithoutJokers,
  splitTwoPlayerHalves,
  findHeartThreeSeat,
  parseCombo,
  classifyPlay,
  canBeat,
  generateLegalMoves,
  sortCards,
} from '../shared/rules.js';

const C = (suit, rank) => ({ id: `${suit}-${rank}`, suit, rank, power: null });
// 测试用牌面补齐 power
const card = (suit, rank) => makeDeck().find((c) => c.suit === suit && c.rank === rank);
const hand = (names) => names.map((name) => {
  if (name === 'SJ') return card('J', 'SJ');
  if (name === 'BJ') return card('J', 'BJ');
  const [suit, rank] = name.split('-');
  return card(suit, rank);
});

test('一副牌 54 张，且牌 id 唯一', () => {
  const deck = makeDeck();
  assert.equal(deck.length, 54);
  assert.equal(new Set(deck.map((c) => c.id)).size, 54);
});

test('两人局从去掉王的 52 张中随机分成两个 26 张半副牌', () => {
  const deck = makeDeckWithoutJokers();
  assert.equal(deck.length, 52);
  assert.equal(new Set(deck.map((c) => c.id)).size, 52);
  assert.ok(deck.every((c) => c.suit !== 'J'));

  const [first, second] = splitTwoPlayerHalves();
  assert.equal(first.length, 26);
  assert.equal(second.length, 26);
  assert.equal(new Set(first.map((c) => c.id)).size, 26);
  assert.equal(new Set(second.map((c) => c.id)).size, 26);
  const union = new Set([...first, ...second].map((c) => c.id));
  assert.equal(union.size, 52);
  assert.ok([...first, ...second].every((c) => c.suit !== 'J'));
});

test('红桃 3 的持有者座位可以被找到', () => {
  assert.equal(findHeartThreeSeat([
    [card('S', '4')],
    [card('S', '4'), card('H', '3')],
    [card('C', '4')],
    [card('D', '4')],
  ]), 1);
  assert.equal(findHeartThreeSeat([[card('S', '4')], [card('S', '5')]]), 0);
});

test('基础牌型识别', () => {
  assert.equal(parseCombo(hand(['S-7'])).type, 'single');
  assert.equal(parseCombo(hand(['S-7', 'H-7'])).type, 'pair');
  assert.equal(parseCombo(hand(['S-7', 'H-7', 'C-7'])).type, 'bomb3');
  assert.equal(parseCombo(hand(['S-7', 'H-7', 'C-7', 'D-7'])).type, 'bomb4');
  assert.equal(parseCombo(hand(['SJ', 'BJ'])).type, 'rocket');
  assert.equal(parseCombo(hand(['S-4', 'H-5', 'C-6'])).type, 'dragon');
  assert.equal(parseCombo(hand(['S-4', 'H-4', 'S-5', 'H-5', 'S-6', 'H-6'])).type, 'doubleDragon');
  assert.equal(parseCombo(hand(['S-A', 'H-4', 'C-4'])).type, 'oneFourFour');
  assert.equal(parseCombo(hand(['S-2', 'H-3', 'C-4'])), null);
  assert.equal(parseCombo(hand(['S-10', 'H-J', 'C-Q'])).type, 'dragon');
  assert.equal(parseCombo(hand(['S-3', 'H-4', 'C-5'])), null);
});

test('单牌大小：4 < ... < A < 2 < 3 < 小王 < 大王', () => {
  const values = ['4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2', '3'];
  for (let i = 1; i < values.length; i += 1) {
    const low = parseCombo(hand([`S-${values[i - 1]}`]));
    const high = parseCombo(hand([`S-${values[i]}`]));
    assert.equal(canBeat(high, low), true, `${values[i]} 应大于 ${values[i - 1]}`);
  }
  assert.equal(canBeat(parseCombo(hand(['SJ'])), parseCombo(hand(['S-3']))), true);
  assert.equal(canBeat(parseCombo(hand(['BJ'])), parseCombo(hand(['SJ']))), true);
});

test('同长度龙才能互管，双龙管所有单龙', () => {
  const d456 = parseCombo(hand(['S-4', 'H-5', 'C-6']));
  const d789 = parseCombo(hand(['S-7', 'H-8', 'C-9']));
  const d78910 = parseCombo(hand(['S-7', 'H-8', 'C-9', 'D-10']));
  assert.equal(canBeat(d789, d456), true);
  assert.equal(canBeat(d78910, d456), false);
  const dd = parseCombo(hand(['S-4', 'H-4', 'S-5', 'H-5', 'S-6', 'H-6']));
  assert.equal(canBeat(dd, d78910), true);
  const ddBigger = parseCombo(hand(['S-7', 'H-7', 'S-8', 'H-8', 'S-9', 'H-9']));
  assert.equal(canBeat(ddBigger, dd), true);
});

test('龙可以连到 A，2 和 3 不参与组龙', () => {
  const d10A = parseCombo(hand(['S-10', 'H-J', 'C-Q', 'D-K', 'S-A']));
  assert.equal(d10A.type, 'dragon');
  assert.equal(d10A.n, 5);
  const d4A = parseCombo(hand(['S-4', 'H-5', 'C-6', 'D-7', 'S-8', 'H-9', 'C-10', 'D-J', 'S-Q', 'H-K', 'C-A']));
  assert.equal(d4A.type, 'dragon');
  assert.equal(d4A.n, 11);
  const low = parseCombo(hand(['S-4', 'H-5', 'C-6', 'D-7', 'S-8']));
  assert.equal(canBeat(d10A, low), true);
  assert.equal(canBeat(low, d10A), false);
  const dd = parseCombo(hand(['S-J', 'H-J', 'S-Q', 'H-Q', 'S-K', 'H-K', 'S-A', 'H-A']));
  assert.equal(dd.type, 'doubleDragon');
  assert.equal(dd.n, 8);
  const ddLow = parseCombo(hand(['S-4', 'H-4', 'S-5', 'H-5', 'S-6', 'H-6', 'S-7', 'H-7']));
  assert.equal(ddLow.type, 'doubleDragon');
  assert.equal(canBeat(dd, ddLow), true);
  assert.equal(canBeat(ddLow, dd), false);
});

test('炸弹与王炸的压制关系', () => {
  const single = parseCombo(hand(['S-9']));
  const pair = parseCombo(hand(['S-9', 'H-9']));
  const dragon = parseCombo(hand(['S-4', 'H-5', 'C-6']));
  const doubleDragon = parseCombo(hand(['S-4', 'H-4', 'S-5', 'H-5', 'S-6', 'H-6']));
  const b3 = parseCombo(hand(['S-7', 'H-7', 'C-7']));
  const b4 = parseCombo(hand(['S-7', 'H-7', 'C-7', 'D-7']));
  const b3High = parseCombo(hand(['S-3', 'H-3', 'C-3']));
  const rocket = parseCombo(hand(['SJ', 'BJ']));
  assert.equal(canBeat(b3, single), true);
  assert.equal(canBeat(b3, pair), true);
  assert.equal(canBeat(b3, dragon), true);
  assert.equal(canBeat(b3, doubleDragon), false);
  assert.equal(canBeat(b4, doubleDragon), true);
  assert.equal(canBeat(b4, b3), true);
  assert.equal(canBeat(b3High, b3), true);
  assert.equal(canBeat(rocket, b4), true);
  assert.equal(canBeat(b4, rocket), false);
});

test('144 能管王炸与炸弹，但管不了叉牌/点牌', () => {
  const one = parseCombo(hand(['S-A', 'H-4', 'C-4']));
  const rocket = parseCombo(hand(['SJ', 'BJ']));
  const bomb = parseCombo(hand(['S-7', 'H-7', 'C-7', 'D-7']));
  assert.equal(canBeat(one, rocket), true);
  assert.equal(canBeat(one, bomb), true);
  const cha = classifyPlay(hand(['S-7', 'H-7']), parseCombo(hand(['C-7'])));
  assert.equal(cha.type, 'cha');
  assert.equal(canBeat(one, cha), false);
});

test('叉牌与点牌识别、优先级', () => {
  const singleSeven = parseCombo(hand(['D-7']));
  const cha = classifyPlay(hand(['S-7', 'H-7']), singleSeven);
  assert.equal(cha.type, 'cha');
  assert.equal(cha.special, 'cha');
  assert.equal(canBeat(cha, singleSeven), true);
  const bomb = parseCombo(hand(['S-9', 'H-9', 'C-9']));
  assert.equal(canBeat(bomb, cha), false);

  const dian = classifyPlay(hand(['C-7']), cha);
  assert.equal(dian.type, 'dian');
  assert.equal(dian.special, 'dian');
  assert.equal(canBeat(dian, cha), true);
  assert.equal(canBeat(bomb, dian), false);
  assert.equal(canBeat(parseCombo(hand(['S-A', 'H-4', 'C-4'])), dian), false);
});

test('提示枚举能找到叉牌、点牌和 144', () => {
  const singleSeven = parseCombo(hand(['D-7']));
  const handSeven = hand(['S-7', 'H-7', 'C-7', 'S-9']);
  const moves = generateLegalMoves(handSeven, singleSeven);
  assert.ok(moves.some((m) => m.type === 'cha'));
  const cha = moves.find((m) => m.type === 'cha');
  const handLast = hand(['C-7', 'S-9', 'H-10']);
  const dianMoves = generateLegalMoves(handLast, cha);
  assert.ok(dianMoves.some((m) => m.type === 'dian'));
  const oneHand = hand(['S-A', 'H-4', 'C-4', 'S-9']);
  const oneMoves = generateLegalMoves(oneHand, parseCombo(hand(['SJ', 'BJ'])));
  assert.ok(oneMoves.some((m) => m.type === 'oneFourFour'));
  assert.equal(sortCards(oneHand)[0].rank, '4');
});
