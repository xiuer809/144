// 144 规则引擎：浏览器与服务端共用。
// 牌面大小：4 < 5 < ... < K < A < 2 < 3 < 小王 < 大王

export const RANKS = ['4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2', '3'];
export const SUITS = ['S', 'H', 'C', 'D'];
export const SUIT_SYMBOLS = { S: '♠', H: '♥', C: '♣', D: '♦', J: '' };
export const SUIT_NAMES = { S: '黑桃', H: '红桃', C: '梅花', D: '方块', J: '' };
export const RANK_LABELS = { SJ: '小王', BJ: '大王' };

export const POWER = Object.fromEntries([
  ...RANKS.map((rank, i) => [rank, i]),
  ['SJ', 13],
  ['BJ', 14],
]);

const SUIT_ORDER = { S: 0, H: 1, C: 2, D: 3, J: 4 };

export function rankPower(rank) {
  return POWER[rank] ?? -1;
}

export function rankText(rank) {
  return RANK_LABELS[rank] || rank;
}

export function cardText(card) {
  if (!card) return '';
  if (card.rank === 'SJ') return '小王';
  if (card.rank === 'BJ') return '大王';
  return `${SUIT_SYMBOLS[card.suit] || ''}${card.rank}`;
}

export function makeDeck() {
  const deck = [];
  for (const rank of RANKS) {
    for (const suit of SUITS) {
      deck.push({
        id: `${suit}-${rank}`,
        rank,
        suit,
        power: POWER[rank],
      });
    }
  }
  deck.push({ id: 'J-SJ', rank: 'SJ', suit: 'J', power: POWER.SJ });
  deck.push({ id: 'J-BJ', rank: 'BJ', suit: 'J', power: POWER.BJ });
  return deck;
}

// 两人局从去掉大小王的 52 张牌中随机取 26 张作为半副牌。
// 下一局使用另外 26 张，保证两局合起来正好是一整副 52 张。
export function makeDeckWithoutJokers() {
  return makeDeck().filter((card) => card.suit !== 'J');
}

export function splitTwoPlayerHalves(random = Math.random) {
  const deck = shuffle(makeDeckWithoutJokers(), random);
  return [deck.slice(0, 26), deck.slice(26)];
}

export function shuffle(cards, random = Math.random) {
  const arr = [...cards];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function sortCards(cards) {
  return [...cards].sort((a, b) => {
    if (a.power !== b.power) return a.power - b.power;
    return (SUIT_ORDER[a.suit] ?? 9) - (SUIT_ORDER[b.suit] ?? 9);
  });
}

function countByRank(cards) {
  const counts = new Map();
  for (const card of cards) {
    counts.set(card.rank, (counts.get(card.rank) || 0) + 1);
  }
  return counts;
}

function isConsecutiveRanks(ranks) {
  for (let i = 1; i < ranks.length; i += 1) {
    if (rankPower(ranks[i]) !== rankPower(ranks[i - 1]) + 1) return false;
  }
  return true;
}

function baseCombo(type, cards, extra = {}) {
  const sorted = sortCards(cards);
  return {
    type,
    cards: sorted,
    n: sorted.length,
    power: 0,
    rank: null,
    sequence: [],
    label: '',
    ...extra,
  };
}

/**
 * 识别一组牌的“基础牌型”（不含叉牌/点牌这种上下文牌型）。
 * 返回 null 表示不是合法牌型。
 */
export function parseCombo(inputCards) {
  if (!Array.isArray(inputCards) || inputCards.length === 0) return null;
  const cards = sortCards(inputCards);
  const n = cards.length;
  const counts = countByRank(cards);
  const ranks = [...counts.keys()];
  const unique = ranks.length === n;

  if (n === 1) {
    const card = cards[0];
    return baseCombo('single', cards, {
      rank: card.rank,
      power: POWER[card.rank] ?? card.power ?? 0,
      label: rankText(card.rank),
    });
  }

  // 对王是王炸，优先识别。
  if (n === 2 && cards[0].rank === 'SJ' && cards[1].rank === 'BJ') {
    return baseCombo('rocket', cards, {
      power: POWER.BJ + 1,
      label: '王炸',
    });
  }

  // 144：一张 A + 两张 4。
  if (n === 3 && (counts.get('A') || 0) === 1 && (counts.get('4') || 0) === 2) {
    return baseCombo('oneFourFour', cards, {
      power: 1000,
      rank: '144',
      sequence: ['A', '4', '4'],
      label: '144',
    });
  }

  if (n === 2 && ranks.length === 1) {
    return baseCombo('pair', cards, {
      rank: ranks[0],
      power: POWER[ranks[0]],
      label: `对 ${rankText(ranks[0])}`,
    });
  }

  if (n === 3 && ranks.length === 1) {
    return baseCombo('bomb3', cards, {
      rank: ranks[0],
      power: POWER[ranks[0]],
      label: `三张炸弹 ${rankText(ranks[0])}`,
    });
  }

  if (n === 4 && ranks.length === 1) {
    return baseCombo('bomb4', cards, {
      rank: ranks[0],
      power: POWER[ranks[0]],
      label: `四张炸弹 ${rankText(ranks[0])}`,
    });
  }

  // 双龙：连续的对子，最少三对，2 和 3 不参与。
  if (n >= 6 && n % 2 === 0 && ranks.every((r) => (counts.get(r) || 0) === 2)) {
    const sequence = ranks.slice().sort((a, b) => rankPower(a) - rankPower(b));
    const powered = sequence.map(rankPower);
    if (
      powered.every((p) => p >= 0 && p <= POWER.A) &&
      isConsecutiveRanks(sequence)
    ) {
      return baseCombo('doubleDragon', cards, {
        rank: sequence[sequence.length - 1],
        power: POWER[sequence[sequence.length - 1]],
        sequence,
        pairs: sequence.length,
        label: `双龙 ${sequence.map(rankText).join('')}`,
      });
    }
  }

  // 单龙：连续的单牌，最少三张，2 和 3 不参与。
  if (n >= 3 && unique) {
    const powered = ranks.map(rankPower).sort((a, b) => a - b);
    if (powered.every((p) => p >= 0 && p <= POWER.A) && isConsecutiveRanks(ranks.slice().sort((a, b) => rankPower(a) - rankPower(b)))) {
      const sequence = ranks.slice().sort((a, b) => rankPower(a) - rankPower(b));
      const topRank = sequence[sequence.length - 1];
      return baseCombo('dragon', cards, {
        rank: topRank,
        power: POWER[topRank],
        sequence,
        label: `龙 ${sequence.map(rankText).join('')}`,
      });
    }
  }

  return null;
}

/**
 * 结合当前牌面，识别叉牌 / 点牌等上下文牌型。
 * 注意：这里只判断“牌面和上下文是否构成特殊牌型”，不判断是否轮到你。
 */
export function classifyPlay(inputCards, currentPlay = null) {
  const base = parseCombo(inputCards);
  if (!base) return null;
  const current = currentPlay?.combo || currentPlay;
  if (!current) return base;

  // 当前是叉牌：同点数的最后一张单牌 = 点牌。
  if (current.special === 'cha') {
    if (base.type === 'single' && base.rank === current.rank) {
      return {
        ...base,
        type: 'dian',
        special: 'dian',
        baseType: 'single',
        power: 1100,
        label: `点牌 ${rankText(base.rank)}`,
      };
    }
    return base;
  }

  // 当前是一张单牌：同点数的对子 = 叉牌。
  if (current.type === 'single' && !current.special) {
    if (base.type === 'pair' && base.rank === current.rank) {
      return {
        ...base,
        type: 'cha',
        special: 'cha',
        baseType: 'pair',
        power: 1050,
        label: `叉牌 ${rankText(base.rank)}`,
      };
    }
  }

  return base;
}

function normalBeats(candidate, current) {
  if (candidate.type !== current.type) return false;
  if (candidate.type === 'single' || candidate.type === 'pair') {
    return candidate.power > current.power;
  }
  if (candidate.type === 'dragon' || candidate.type === 'doubleDragon') {
    if (candidate.n !== current.n) return false;
    return candidate.power > current.power;
  }
  return false;
}

/**
 * candidate 能否压过 current。
 * 只处理“跟牌”关系；领出任意合法牌型不受限制。
 */
export function canBeat(candidate, current) {
  if (!candidate) return false;
  if (!current) return true;
  const cur = current.combo || current;

  // 点牌一旦打出立刻通杀，不再给任何人响应。
  if (cur.special === 'dian') return false;

  // 点牌只能接在叉牌后。
  if (candidate.special === 'dian') {
    return cur.special === 'cha' && candidate.rank === cur.rank;
  }

  // 叉牌优先级高于其它所有牌型。
  if (cur.special === 'cha') return false;
  if (candidate.special === 'cha') {
    return cur.type === 'single' && candidate.rank === cur.rank;
  }

  if (cur.type === 'oneFourFour') return false;
  // 144 能管除叉牌/点牌外的所有牌型。
  if (candidate.type === 'oneFourFour') return true;

  if (cur.type === 'rocket') return false;
  if (candidate.type === 'rocket') return true;

  if (cur.type === 'bomb4') {
    return candidate.type === 'bomb4' && candidate.power > cur.power;
  }
  if (candidate.type === 'bomb4') return true;

  if (cur.type === 'bomb3') {
    return candidate.type === 'bomb3' && candidate.power > cur.power;
  }
  if (candidate.type === 'bomb3') {
    // 三张炸弹不能管双龙，但可以管单牌/对子/单龙。
    if (cur.type === 'doubleDragon') return false;
    return cur.type === 'single' || cur.type === 'pair' || cur.type === 'dragon';
  }

  // 双龙可以管任意长度的单龙；单龙不能反过来管双龙。
  if (candidate.type === 'doubleDragon' && cur.type === 'dragon') return true;
  if (candidate.type === 'dragon' && cur.type === 'doubleDragon') return false;

  return normalBeats(candidate, cur);
}

/**
 * 枚举一手牌的所有合法出牌。
 * 手牌最多 14 张，枚举 2^n 个子集足够快，也能保证不漏掉 144、叉牌等组合。
 * 相同牌型/点数只保留一个代表，方便提示和机器人决策。
 */
export function generateLegalMoves(hand, currentPlay = null, { includeAll = false } = {}) {
  if (!Array.isArray(hand) || hand.length === 0) return [];
  if (hand.length > 18) return [];
  const current = currentPlay?.combo || currentPlay || null;
  const byKey = new Map();
  const total = 1 << hand.length;

  for (let mask = 1; mask < total; mask += 1) {
    const cards = [];
    for (let i = 0; i < hand.length; i += 1) {
      if (mask & (1 << i)) cards.push(hand[i]);
    }
    const combo = classifyPlay(cards, current);
    if (!combo) continue;
    if (current && !canBeat(combo, current)) continue;
    const key = [
      combo.type,
      combo.special || '',
      combo.rank || '',
      combo.n,
      combo.sequence?.join('-') || '',
    ].join('|');
    if (!byKey.has(key)) byKey.set(key, combo);
  }

  const moves = [...byKey.values()];
  sortMoves(moves, Boolean(current));
  if (includeAll) return moves;

  // 人工提示不需要把每种花色组合都列出来；上面已经按牌型去重。
  return moves;
}

const DANGER = {
  single: 0,
  pair: 0,
  dragon: 0,
  doubleDragon: 0,
  cha: 1,
  bomb3: 3,
  bomb4: 4,
  rocket: 5,
  dian: 2,
  oneFourFour: 6,
};

export function sortMoves(moves, following = false) {
  moves.sort((a, b) => {
    const da = DANGER[a.type] ?? 2;
    const db = DANGER[b.type] ?? 2;
    if (da !== db) return da - db;
    if (!following) {
      // 领出时优先出更多张、点数更小的普通牌型。
      if (a.n !== b.n) return b.n - a.n;
    } else {
      // 跟牌时先出刚好能压住的最小牌。
      if (a.n !== b.n) return a.n - b.n;
    }
    if (a.power !== b.power) return a.power - b.power;
    return String(a.rank).localeCompare(String(b.rank));
  });
  return moves;
}

export function comboText(combo) {
  if (!combo) return '';
  return combo.label || combo.type;
}

export function findDiamondFourSeat(hands) {
  for (let seat = 0; seat < hands.length; seat += 1) {
    if (hands[seat].some((card) => card.suit === 'D' && card.rank === '4')) return seat;
  }
  return 0;
}

// 正常对局由红桃 3 的持有者先出。两人半副牌也包含红桃 3。
export function findHeartThreeSeat(hands) {
  for (let seat = 0; seat < hands.length; seat += 1) {
    if (hands[seat]?.some((card) => card.suit === 'H' && card.rank === '3')) return seat;
  }
  return 0;
}

export function evaluateHandStrength(hand) {
  let score = 0;
  const counts = countByRank(hand);
  for (const [rank, count] of counts) {
    if (rank === 'SJ' || rank === 'BJ') score += 2.2;
    else if (rank === '3') score += 1.6 * count;
    else if (rank === '2') score += 1.2 * count;
    else if (rank === 'A') score += 0.9 * count;
    else if (rank === 'K') score += 0.3 * count;
    if (count === 3) score += 2.7;
    if (count === 4) score += 5.2;
  }
  if (counts.get('SJ') && counts.get('BJ')) score += 3.5;
  if (counts.get('A') && (counts.get('4') || 0) >= 2) score += 4.5;
  return score;
}

export function removeCards(hand, selected) {
  const ids = new Set(selected.map((card) => card.id));
  return hand.filter((card) => !ids.has(card.id));
}
