/* =========================================================
   144 · 2–4 人联机扑克 — 浏览器端
   无框架、无构建步骤；通过 SSE 接收自己的房间快照。
   ========================================================= */

import {
  SUIT_SYMBOLS,
  rankText,
  cardText,
  classifyPlay,
  canBeat,
  generateLegalMoves,
} from '/shared/rules.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const STORE = {
  session: 'poker144.session',
  name: 'poker144.name',
  sound: 'poker144.sound',
};

const SEAT_SLOTS = ['bottom', 'right', 'top', 'left'];
const CLOCK_TICK_MS = 250;
const TABLE_THEMES = [
  { id: 'green', name: '绿绒牌桌', note: '经典赌场' },
  { id: 'wood', name: '原木长桌', note: '温润木纹' },
  { id: 'dining', name: '家里的餐桌', note: '格子桌布' },
  { id: 'bed', name: '床上小桌', note: '柔软床品' },
  { id: 'sunset', name: '黄昏露台', note: '暖色晚风' },
];

const state = {
  token: null,
  snapshot: null,
  selected: new Set(),
  pending: false,
  sound: true,
  connected: false,
  stream: null,
  pollTimer: null,
  reconnectTimer: null,
  sessionCheckTimer: null,
  clockOffset: 0,
  hintIndex: 0,
  moveCache: null,
  lastHandSignature: '',
  lastAnnouncementKey: '',
  lastSpecialKey: '',
  lastDealKey: null,
  lastPhase: null,
  logInitialized: false,
  chatInitialized: false,
  lastChatId: null,
  resultShownKey: null,
  resultClosedKey: null,
  announcementTimer: null,
  confirmAction: null,
  lanBase: null,
  audio: null,
};

/* =========================================================
   基础工具
   ========================================================= */

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function initial(name) {
  const chars = [...String(name || '?').trim()];
  return (chars[0] || '?').toUpperCase();
}

function fmtScore(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '0';
}

function fmtSigned(value) {
  const n = Number(value) || 0;
  return `${n > 0 ? '+' : ''}${fmtScore(n)}`;
}

function fmtClock(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--:--';
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function setText(selector, text) {
  const el = $(selector);
  if (el) el.textContent = text;
}

function storeGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storeSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // localStorage 不可用时只影响刷新恢复，不影响牌局。
  }
}

function storeRemove(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // 同上。
  }
}

function nowMs() {
  return Date.now() + state.clockOffset;
}

function sanitizeKind(kind) {
  return String(kind || '').replace(/[^a-z0-9_-]/gi, '');
}

function comboTag(combo) {
  if (!combo) return '';
  if (combo.type === 'oneFourFour') return '144 · 通杀';
  if (combo.type === 'rocket') return '王炸';
  if (combo.special === 'cha') return '叉牌';
  if (combo.special === 'dian') return '点牌';
  return '';
}

function playerName(seat) {
  const snap = state.snapshot;
  if (!snap || seat == null) return '玩家';
  const player = snap.players?.[seat];
  return player?.name || `座位 ${Number(seat) + 1}`;
}

function myPlayer() {
  const snap = state.snapshot;
  if (!snap || snap.mySeat == null) return null;
  return snap.players?.[snap.mySeat] || null;
}

function isHost() {
  return Boolean(state.snapshot && state.snapshot.myId === state.snapshot.hostId);
}

/* =========================================================
   API / 会话
   ========================================================= */

async function api(path, options = {}) {
  const opts = { ...options };
  const headers = { ...(opts.headers || {}) };
  if (opts.body && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  opts.headers = headers;

  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new Error('无法连接服务器，请确认服务已启动');
  }

  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) {
    const error = new Error(data.error || `请求失败（${res.status}）`);
    error.status = res.status;
    throw error;
  }
  return data;
}

function friendlyError(error) {
  if (!error) return '操作失败，请稍后再试';
  if (error.status === 401) return '登录状态已失效，请重新进入房间';
  if (/Failed to fetch|NetworkError|Load failed/i.test(error.message || '')) {
    return '无法连接服务器，请检查网络';
  }
  return error.message || '操作失败，请稍后再试';
}

async function resumeSession(preferredRoom = '') {
  const token = storeGet(STORE.session);
  if (!token) return false;
  try {
    const data = await api(`/api/state?token=${encodeURIComponent(token)}`);
    if (!data.snapshot) throw new Error('房间不存在');
    // 从别的房间邀请链接进来时，不要把玩家强行拉回上一次的房间。
    if (preferredRoom && data.snapshot.roomId !== preferredRoom) return false;
    enterRoom(token, data.snapshot);
    return true;
  } catch (error) {
    if (error.status === 401) {
      storeRemove(STORE.session);
      toast('上次的房间已失效，请重新加入', 'error');
    } else {
      toast(friendlyError(error), 'error');
    }
    return false;
  }
}

function connectEvents() {
  closeEvents();
  if (!state.token) return;

  if (!('EventSource' in window)) {
    startPolling();
    return;
  }

  setConnection(false, '连接中');
  const source = new EventSource(`/api/events?token=${encodeURIComponent(state.token)}`);
  state.stream = source;

  source.addEventListener('open', () => {
    if (state.stream !== source) return;
    state.connected = true;
    setConnection(true);
  });

  source.addEventListener('state', (event) => {
    if (state.stream !== source) return;
    let snapshot;
    try {
      snapshot = JSON.parse(event.data);
    } catch {
      return;
    }
    state.connected = true;
    setConnection(true);
    applySnapshot(snapshot);
  });

  source.addEventListener('error', () => {
    if (state.stream !== source) return;
    state.connected = false;
    setConnection(false, '重连中');
    scheduleSessionCheck();
  });
}

function closeEvents() {
  if (state.stream) {
    state.stream.close();
    state.stream = null;
  }
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.sessionCheckTimer) {
    clearTimeout(state.sessionCheckTimer);
    state.sessionCheckTimer = null;
  }
  state.connected = false;
}

function scheduleSessionCheck() {
  if (state.sessionCheckTimer) clearTimeout(state.sessionCheckTimer);
  state.sessionCheckTimer = setTimeout(() => {
    state.sessionCheckTimer = null;
    if (state.token) verifySession();
  }, 3500);
}

async function verifySession() {
  if (!state.token) return;
  try {
    const data = await api(`/api/state?token=${encodeURIComponent(state.token)}`);
    state.connected = true;
    setConnection(true);
    if (data.snapshot) applySnapshot(data.snapshot);
  } catch (error) {
    if (error.status === 401) {
      leaveToHome(null);
      toast('登录状态已失效，请重新进入房间', 'error');
    } else {
      state.connected = false;
      setConnection(false, '重连中');
    }
  }
}

function startPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    if (!state.token) return;
    try {
      const data = await api(`/api/state?token=${encodeURIComponent(state.token)}`);
      state.connected = true;
      setConnection(true);
      if (data.snapshot) applySnapshot(data.snapshot);
    } catch (error) {
      state.connected = false;
      setConnection(false, '重连中');
      if (error.status === 401) {
        leaveToHome(null);
        toast('登录状态已失效，请重新进入房间', 'error');
      }
    }
  }, 2500);
}

function setConnection(connected, label) {
  state.connected = Boolean(connected);
  const el = $('#connection-status');
  if (!el) return;
  el.classList.toggle('is-offline', !state.connected);
  const text = el.querySelector('span');
  if (text) text.textContent = label || (state.connected ? '已连接' : '连接中');
  el.title = state.connected ? '与房间实时连接' : '正在尝试重新连接';
}

/* =========================================================
   快照渲染
   ========================================================= */

function applySnapshot(next) {
  if (!next || !next.roomId) return;
  const prev = state.snapshot;

  if (prev && prev.roomId === next.roomId) {
    const pv = Number(prev.version);
    const nv = Number(next.version);
    if (Number.isFinite(pv) && Number.isFinite(nv) && nv < pv) return;
    if (Number.isFinite(pv) && Number.isFinite(nv) && nv === pv) {
      state.snapshot = next;
      return;
    }
  }

  const sameRoom = prev?.roomId === next.roomId;
  const roundChanged = !sameRoom
    || !prev
    || prev.game?.round !== next.game?.round
    || prev.phase !== next.phase;

  state.clockOffset = Number(next.serverNow || Date.now()) - Date.now();
  state.snapshot = next;

  if (!sameRoom) {
    state.selected.clear();
    state.hintIndex = 0;
    state.moveCache = null;
    state.lastHandSignature = '';
    state.lastAnnouncementKey = '';
    state.lastSpecialKey = '';
    state.lastDealKey = null;
    state.logInitialized = false;
    state.chatInitialized = false;
    state.lastChatId = null;
    state.resultShownKey = null;
    state.resultClosedKey = null;
  }

  if (next.phase !== 'playing') {
    state.selected.clear();
  }

  const turnChanged = prev?.game?.turnSeat !== next.game?.turnSeat;
  if (turnChanged || roundChanged) {
    state.selected.clear();
    state.hintIndex = 0;
    state.moveCache = null;
  }

  if (roundChanged || !prev) {
    state.lastHandSignature = '';
    if (prev?.game?.round !== next.game?.round) {
      state.lastAnnouncementKey = '';
      state.lastSpecialKey = '';
    }
  }

  if (Array.isArray(next.hand)) {
    const handIds = new Set(next.hand.map((card) => card.id));
    state.selected = new Set([...state.selected].filter((id) => handIds.has(id)));
  } else {
    state.selected.clear();
  }

  renderAll(next);
  handleSnapshotEffects(prev, next);
}

function renderAll(snap) {
  if (!snap) return;
  setText('#room-code', snap.roomId || '----');
  applyTheme(snap);
  renderMyStrip(snap);
  renderSeats(snap);
  renderTrick(snap);
  renderHand(snap);
  renderActionBar(snap);
  renderPhasePanel(snap);
  renderLogs(snap);
  renderChat(snap);
  updateClocks();
  syncOverlayLock();
  runDealAnimation(snap);
}

function renderMyStrip(snap) {
  const me = myPlayer();
  const avatar = $('#my-avatar');
  if (avatar && me) {
    avatar.className = 'avatar avatar-me';
    avatar.dataset.tone = String(snap.mySeat ?? 0);
    avatar.textContent = initial(me.name);
    avatar.setAttribute('aria-hidden', 'true');
  }
  setText('#my-name', me?.name || '我');
  setText('#my-score', `${fmtScore(me?.score ?? 0)} 分`);

  let status = '已入座';
  if (snap.phase === 'waiting') {
    status = me?.ready ? '准备中' : '等待开局';
  } else if (snap.phase === 'declaring') {
    status = me?.sticker ? '本局立棍' : me?.ready ? '已选择不立棍' : '看牌决定立棍';
  } else if (snap.phase === 'playing') {
    const mine = snap.game?.turnSeat === snap.mySeat;
    status = mine ? '轮到你出牌' : `${playerName(snap.game?.turnSeat)} 正在出牌`;
  } else if (snap.phase === 'roundEnd') {
    status = snap.game?.winnerSeat === snap.mySeat ? '本局赢家' : '本局结束';
  }
  setText('#my-status', status);
}

function renderSeats(snap) {
  const layer = $('#seat-layer');
  if (!layer) return;

  const meSeat = Number(snap.mySeat ?? 0);
  const waiting = snap.phase === 'waiting';
  const host = isHost();
  const canAddBot = host && waiting;
  const activeCount = snap.players.filter(Boolean).length;

  layer.innerHTML = snap.players.map((player, seat) => {
    const isMe = seat === meSeat;
    // 两人局把唯一的对手放到正上方，牌桌更像一对一；三人/四人继续按顺时针方位。
    const slot = activeCount === 2 && !waiting && !isMe && player
      ? 'top'
      : SEAT_SLOTS[(seat - meSeat + 4) % 4];
    if (!player) {
      // 开局后未参与本局的空座不占桌面，避免 2/3 人局出现“等待入座”的假座位。
      if (!waiting) return '';
      return `
        <div class="seat seat-${slot} is-empty" data-seat="${seat}">
          <span class="empty-label">空座位</span>
          ${canAddBot ? `<button class="empty-add" type="button" data-action="addBot" data-seat="${seat}">+ 机器人</button>` : ''}
        </div>`;
    }

    const classes = ['seat', `seat-${slot}`];
    if (isMe) classes.push('is-me');
    if (snap.phase === 'playing' && snap.game?.turnSeat === seat) classes.push('is-turn');
    if (player.isWinner) classes.push('is-winner');
    if (!player.connected && !player.isBot) classes.push('is-offline');

    let actionText = '';
    let actionKind = '';
    let actionCards = [];
    if (snap.phase === 'declaring') {
      actionText = player.sticker ? '立棍！' : player.ready ? '不立棍' : '看牌中';
      actionKind = player.sticker ? 'stick' : 'ready';
    } else if (snap.phase === 'playing') {
      actionText = player.lastAction?.text || (player.isWinner ? '出完了' : '');
      actionKind = player.lastAction?.kind || (player.isWinner ? 'win' : '');
      actionCards = Array.isArray(player.lastPlayed) && player.lastPlayed.length
        ? player.lastPlayed
        : Array.isArray(player.lastAction?.cards) ? player.lastAction.cards : [];
    } else if (snap.phase === 'roundEnd') {
      actionText = player.isWinner ? '本局赢家' : player.lastAction?.text || '';
      actionKind = player.isWinner ? 'win' : player.lastAction?.kind || '';
      actionCards = Array.isArray(player.lastPlayed) && player.lastPlayed.length
        ? player.lastPlayed
        : Array.isArray(player.lastAction?.cards) ? player.lastAction.cards : [];
    }
    if (actionCards.length) actionText = '';

    const badges = [];
    if (player.isHost) badges.push('<span class="seat-badge">房主</span>');
    if (player.isBot) badges.push('<span class="seat-badge badge-bot">BOT</span>');
    if (player.sticker) badges.push('<span class="seat-badge seat-sticker">立棍</span>');

    const showCards = snap.phase !== 'waiting';
    return `
      <div class="${classes.join(' ')}" data-seat="${seat}">
        <div class="avatar${player.isBot ? ' avatar-bot' : ''}${isMe ? ' avatar-me' : ''}" data-tone="${seat}" aria-hidden="true">
          ${player.isBot ? '🤖' : esc(initial(player.name))}
        </div>
        <div class="seat-main">
          <div class="seat-name-row">
            <span class="seat-name" title="${esc(player.name)}">${esc(player.name)}</span>
            ${badges.join('')}
          </div>
          <div class="seat-meta">
            <span class="seat-score">${fmtScore(player.score)} 分</span>
            ${player.sticker && snap.phase === 'playing' ? '<span class="seat-sticker">立棍中</span>' : ''}
          </div>
        </div>
        ${showCards ? `
          <div class="seat-cards">
            <span class="card-stack" aria-hidden="true"><i></i><i></i></span>
            <span>${player.cardCount ?? 0} 张</span>
          </div>` : ''}
        <span class="seat-timer" aria-hidden="true"><i style="transform:scaleX(0)"></i></span>
        ${actionCards.length
          ? seatLastCardsMarkup(actionCards, player.lastAction?.text || '上一手牌')
          : actionText
            ? `<span class="seat-action action-${sanitizeKind(actionKind)}">${esc(actionText)}</span>`
            : ''}
        ${host && waiting && player.isBot ? `<button class="remove-bot" type="button" data-action="removeBot" data-seat="${seat}" title="移出机器人" aria-label="移出机器人">×</button>` : ''}
      </div>`;
  }).join('');
}

function seatLastCardsMarkup(cards, label) {
  const shown = cards.slice(0, 4);
  const more = cards.length - shown.length;
  return `
    <div class="seat-last-play" title="${esc(label)}" aria-label="${esc(label)}">
      ${shown.map((card, index) => cardMarkup(card, {
        index,
        interactive: false,
        extra: 'is-mini',
      })).join('')}
      ${more > 0 ? `<span class="mini-more">+${more}</span>` : ''}
    </div>`;
}

function cardMarkup(card, options = {}) {
  const { index = 0, selected = false, interactive = false, animate = false, extra = '' } = options;
  const isJoker = card.rank === 'SJ' || card.rank === 'BJ';
  const red = card.suit === 'H' || card.suit === 'D' || card.rank === 'BJ';
  const classes = ['pcard'];
  if (red) classes.push('red');
  if (isJoker) classes.push('joker');
  if (card.rank === 'BJ') classes.push('joker-big');
  if (selected) classes.push('is-selected');
  if (!interactive) classes.push('is-static');
  if (animate) classes.push('card-enter');
  if (extra) classes.push(extra);

  const style = `--i:${index}`;
  const label = `${cardText(card)}${selected ? '，已选中' : ''}`;

  let inner;
  if (isJoker) {
    inner = `
      <span class="joker-corner">JOKER</span>
      <span class="joker-word">${card.rank === 'BJ' ? 'BIG' : 'SMALL'}</span>
      <span class="joker-center"><span class="joker-glyph">${card.rank === 'BJ' ? '★' : '☆'}</span></span>`;
  } else {
    const suit = SUIT_SYMBOLS[card.suit] || '';
    const rank = rankText(card.rank);
    const tenClass = rank === '10' ? ' is-ten' : '';
    inner = `
      <span class="corner${tenClass}">${esc(rank)}<small>${suit}</small></span>
      <span class="center-suit" aria-hidden="true">${suit}</span>
      <span class="corner bottom${tenClass}">${esc(rank)}<small>${suit}</small></span>`;
  }

  if (interactive) {
    return `<button type="button" class="${classes.join(' ')}" style="${style}" data-card-id="${esc(card.id)}" aria-label="${esc(label)}" aria-pressed="${selected ? 'true' : 'false'}">${inner}</button>`;
  }
  return `<div class="${classes.join(' ')}" style="${style}" role="img" aria-label="${esc(label)}">${inner}</div>`;
}

function renderHand(snap) {
  const handEl = $('#hand');
  const emptyEl = $('#hand-empty');
  if (!handEl || !emptyEl) return;

  const hand = Array.isArray(snap.hand) ? snap.hand : [];
  const playing = snap.phase === 'playing';
  const myTurn = playing && snap.game?.turnSeat === snap.mySeat;
  const canSelect = myTurn && !state.pending;

  emptyEl.classList.toggle('hidden', hand.length > 0);
  handEl.classList.toggle('hidden', hand.length === 0);

  const emptyText = emptyEl.querySelector('p');
  if (emptyText) {
    if (snap.phase === 'waiting') emptyText.textContent = '发牌后在这里整理手牌';
    else if (snap.phase === 'declaring') emptyText.textContent = '正在发牌…';
    else if (snap.phase === 'roundEnd' && hand.length === 0) emptyText.textContent = '你已出完所有手牌';
    else if (snap.phase === 'roundEnd') emptyText.textContent = '本局结束';
    else emptyText.textContent = '等待下一张牌';
  }

  if (!hand.length) {
    handEl.innerHTML = '';
    state.lastHandSignature = '';
    return;
  }

  const signature = hand.map((card) => card.id).join(',');
  const animate = signature !== state.lastHandSignature;
  state.lastHandSignature = signature;

  handEl.classList.toggle('is-locked', !canSelect);
  handEl.innerHTML = hand.map((card, index) => cardMarkup(card, {
    index,
    selected: state.selected.has(card.id),
    interactive: true,
    animate,
  })).join('');

  requestAnimationFrame(layoutHand);
}

function layoutHand() {
  const handEl = $('#hand');
  if (!handEl || handEl.classList.contains('hidden')) return;
  const cards = [...handEl.querySelectorAll('.pcard')];
  if (!cards.length) return;

  const cardWidth = cards[0].offsetWidth || 76;
  const available = Math.max(180, handEl.clientWidth - 12);
  const count = cards.length;
  let step = cardWidth + 6;
  if (count > 1) {
    const fit = (available - cardWidth) / (count - 1);
    step = Math.min(cardWidth + 6, Math.max(15, fit));
  }
  const overlap = Math.max(0, cardWidth + 6 - step);

  cards.forEach((card, index) => {
    card.style.marginLeft = index === 0 ? '0px' : `${-overlap}px`;
  });
}

function renderTrick(snap) {
  const banner = $('#turn-banner');
  const area = $('#trick-area');
  const caption = $('#trick-caption');
  const hint = $('#table-hint');
  if (!banner || !area || !caption || !hint) return;

  const phase = snap.phase;
  const game = snap.game;
  const winnerName = game?.results?.winnerName || playerName(game?.winnerSeat);

  if (phase === 'waiting') {
    banner.innerHTML = '<span class="turn-sub">LOBBY</span><span class="turn-name">等人上桌</span>';
  } else if (phase === 'declaring') {
    banner.innerHTML = '<span class="turn-sub">立棍阶段</span><span class="turn-name">看牌中</span>';
  } else if (phase === 'playing') {
    const cha = game?.chaWindow;
    const iAmActor = cha?.active && cha.actorSeat === snap.mySeat;
    const mine = game?.turnSeat === snap.mySeat && !cha?.active;
    if (cha?.active && !iAmActor) {
      banner.innerHTML = `
        <span class="turn-sub">${cha.eligible ? 'INTERRUPT' : 'CHANCE'}</span>
        <span class="turn-name is-mine">${cha.eligible
          ? '可以叉牌！'
          : `${esc(playerName(cha.actorSeat))} 正在思考`}</span>`;
    } else {
      banner.innerHTML = `
        <span class="turn-sub">${mine ? 'ACTION' : '当前牌权'}</span>
        <span class="turn-name${mine ? ' is-mine' : ''}">${mine ? '你的回合' : esc(playerName(game?.turnSeat))}</span>`;
    }
  } else if (phase === 'roundEnd') {
    banner.innerHTML = `<span class="turn-sub">ROUND OVER</span><span class="turn-name">${esc(winnerName)} 获胜</span>`;
  }

  let display = null;
  if (phase === 'playing') display = game?.currentPlay || game?.lastPlay || null;
  if (phase === 'roundEnd') display = game?.lastPlay || game?.currentPlay || null;

  if (display?.cards?.length) {
    area.innerHTML = `<div class="pile">${display.cards.map((card) => cardMarkup(card, { interactive: false })).join('')}</div>`;
    const tag = comboTag(display.combo);
    const name = playerName(display.seat);
    const label = display.combo?.label || '出牌';
    caption.innerHTML = `
      ${tag ? `<span class="special-tag">${esc(tag)}</span>` : ''}
      <strong>${esc(name)}</strong> · <span class="combo-rank">${esc(label)}</span>`;
  } else {
    let placeholder = '等待开局';
    if (phase === 'declaring') placeholder = '看牌中';
    else if (phase === 'playing') {
      placeholder = game?.turnSeat === snap.mySeat ? '轮到你领出' : `等待 ${playerName(game?.turnSeat)} 领出`;
    } else if (phase === 'roundEnd') placeholder = '本局结束';
    area.innerHTML = `
      <div class="trick-placeholder">
        <span class="trick-emblem">${phase === 'waiting' ? '144' : '♠'}</span>
        <p>${esc(placeholder)}</p>
      </div>`;
    caption.innerHTML = '';
  }

  const activeCount = snap.players.filter(Boolean).length;
  let hintText = '';
  if (phase === 'waiting') hintText = `${activeCount} 人已入座 · 2 人即可开局，2 人局使用随机半副牌`;
  else if (phase === 'declaring') hintText = '先点立棍者立即开局，也可以选择不立棍';
  else if (phase === 'playing') {
    if (game?.chaWindow?.eligible) {
      const secs = Math.max(0, Math.ceil((game.chaWindow.endsAt - nowMs()) / 1000));
      hintText = `你可以用一对 ${rankText(game.chaWindow.rank || '')} 叉牌抢权 · ${secs} 秒`;
    } else if (game?.chaWindow?.active) {
      hintText = game.chaWindow.actorSeat === snap.mySeat
        ? `等待 ${playerName(game.turnSeat)} 出牌`
        : '等待其他玩家决定是否叉牌…';
    } else if (game?.turnSeat === snap.mySeat) {
      hintText = '点击手牌选择，系统会提示是否可以出牌';
    } else {
      hintText = `等待 ${playerName(game?.turnSeat)} 出牌 · 其余 ${Math.max(1, activeCount - 1)} 家连续不要则重新领出`;
    }
  } else if (phase === 'roundEnd') {
    hintText = game?.results?.mode === 'stickerLoss'
      ? `${winnerName} 率先出完手牌；立棍失手，其余每家收 ${fmtScore(game.results.perPlayer || 0)} 分`
      : `${winnerName} 率先出完手牌，底池 ${fmtScore(game?.results?.pot ?? 0)} 分`;
  }
  hint.textContent = hintText;
}

function selectionInfo(snap) {
  const hand = Array.isArray(snap.hand) ? snap.hand : [];
  const cards = hand.filter((card) => state.selected.has(card.id));
  const currentPlay = snap.game?.currentPlay || null;
  const combo = cards.length ? classifyPlay(cards, currentPlay) : null;
  let valid = false;
  let reason = currentPlay ? '请选择要管的牌' : '请选择要出的牌';

  if (cards.length) {
    if (!combo) {
      reason = '这组牌不是合法牌型';
    } else if (currentPlay && !canBeat(combo, currentPlay)) {
      reason = `管不上 ${currentPlay.combo?.label || '上家'}`;
    } else {
      valid = true;
      reason = currentPlay ? '可以出牌' : '可以领出';
    }
  }

  return { cards, combo, currentPlay, valid, reason };
}

function renderActionBar(snap) {
  const bar = $('#action-bar');
  if (!bar) return;

  const phase = snap.phase;
  const game = snap.game;
  const mySeat = snap.mySeat;
  const myTurn = phase === 'playing' && game?.turnSeat === mySeat;
  const activeCount = snap.players.filter(Boolean).length;
  const dis = state.pending ? 'disabled' : '';

  if (phase === 'waiting') {
    bar.innerHTML = `<div class="waiting-actions">${isHost() ? '确认人数与初始分后，点击右侧开始' : '等待房主开始牌局'}</div>`;
    return;
  }

  if (phase === 'declaring') {
    const me = myPlayer();
    if (me?.sticker) {
      bar.innerHTML = '<div class="waiting-actions"><span class="pulse-dot"></span>你已立棍，即将开始</div>';
      return;
    }
    if (me?.ready) {
      bar.innerHTML = '<div class="waiting-actions">已选择不立棍，等待其他玩家</div>';
      return;
    }
    bar.innerHTML = `
      <div class="declare-actions">
        <span class="declare-copy"><strong>手牌够好？</strong>立棍，一人对抗其余 ${Math.max(1, activeCount - 1)} 家</span>
        <button class="btn btn-ghost" type="button" data-action="ready" ${dis}>不立棍</button>
        <button class="btn btn-danger" type="button" data-action="stick" ${dis}>立棍</button>
      </div>`;
    return;
  }

  if (phase === 'playing') {
    const cha = game?.chaWindow;
    if (cha?.active) {
      if (cha.eligible) {
        const secs = Math.max(0, Math.ceil((cha.endsAt - nowMs()) / 1000));
        bar.innerHTML = `
          <div class="cha-actions">
            <div class="cha-callout">
              <span class="cha-kicker">叉牌机会 · ${secs}s</span>
              <strong>用一对 ${esc(rankText(cha.rank || ''))} 抢走牌权</strong>
              <small>这张单牌已经打出、不会回到对方手里；你接着领出。</small>
            </div>
            <div class="action-buttons">
              <button class="btn btn-ghost btn-sm" type="button" data-action="chaPass" ${dis}>不叉</button>
              <button class="btn btn-danger btn-sm" type="button" data-action="cha" ${dis}>叉牌</button>
            </div>
          </div>`;
        return;
      }
      if (cha.declined) {
        bar.innerHTML = '<div class="waiting-actions cha-wait">你已放弃这次叉牌，等待其他玩家…</div>';
        return;
      }
    }
    if (!myTurn) {
      bar.innerHTML = `
        <div class="waiting-actions">
          <span class="pulse-dot"></span>等待 <strong>${esc(playerName(game?.turnSeat))}</strong> 出牌
        </div>`;
      return;
    }

    const info = selectionInfo(snap);
    const current = info.currentPlay;
    let currentText = '自由领出 · 选择任意合法牌型';
    if (current) {
      const tag = comboTag(current.combo);
      currentText = `当前 ${tag ? `[${esc(tag)}] ` : ''}<strong>${esc(current.combo?.label || '出牌')}</strong>`;
    }
    const previewClass = info.valid ? 'preview-hint' : 'preview-invalid';
    const previewText = info.valid ? `可出：${esc(info.combo.label)}` : esc(info.reason);

    bar.innerHTML = `
      <div class="action-left">
        <div class="combo-preview">
          <span class="preview-label">${currentText}</span>
          <span class="${previewClass}">${previewText}</span>
        </div>
      </div>
      <div class="action-buttons">
        <button class="btn btn-ghost btn-sm" type="button" data-action="hint" ${dis}>提示</button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="clear" ${state.selected.size && !state.pending ? '' : 'disabled'}>清空</button>
        ${current ? `<button class="btn btn-secondary btn-sm" type="button" data-action="pass" ${dis}>不要</button>` : ''}
        <button class="btn btn-primary btn-play" type="button" data-action="play" ${info.valid && !state.pending ? '' : 'disabled'}>出牌</button>
      </div>`;
    return;
  }

  if (phase === 'roundEnd') {
    const me = myPlayer();
    const won = game?.winnerSeat === mySeat;
    bar.innerHTML = `
      <div class="waiting-actions">
        <strong>${won ? '你赢了这一局' : '本局结束'}</strong>
        <button class="link-btn" type="button" data-action="view-results">查看结算</button>
        ${isHost() ? `<button class="btn btn-secondary btn-sm" type="button" data-action="start" ${dis}>再来一局</button>` : ''}
      </div>`;
  }
}

function stepperMarkup(snap) {
  const current = Number(snap.config?.baseMultiplier || 1);
  const host = isHost();
  if (!host) return `<strong class="gold">${current}×</strong>`;
  const dis = state.pending ? 'disabled' : '';
  return `
    <div class="stepper">
      <button type="button" data-action="multiplier" data-delta="-1" aria-label="降低倍率" ${current <= 1 || state.pending ? 'disabled' : ''}>−</button>
      <b>${current}×</b>
      <button type="button" data-action="multiplier" data-delta="1" aria-label="提高倍率" ${current >= 20 || state.pending ? 'disabled' : ''}>+</button>
    </div>`;
}

function miniSeatList(snap) {
  return snap.players.map((player, seat) => {
    if (!player) return '';
    const me = seat === snap.mySeat;
    const isTurn = snap.phase === 'playing' && snap.game?.turnSeat === seat;
    const classes = ['seat-mini'];
    if (isTurn) classes.push('is-ready');
    if (player.sticker) classes.push('is-stick');

    let status = '';
    if (snap.phase === 'waiting') status = player.isHost ? '房主' : player.isBot ? '机器人' : `${fmtScore(player.score)} 分`;
    else if (snap.phase === 'declaring') status = player.sticker ? '立棍' : player.ready ? '不立棍' : '看牌中';
    else if (snap.phase === 'playing') status = `${player.cardCount ?? 0} 张`;
    else if (snap.phase === 'roundEnd') status = player.isWinner ? '赢家' : `${player.cardCount ?? 0} 张`;

    return `
      <div class="${classes.join(' ')}">
        <span class="dot"></span>
        <span>${esc(player.name)}${me ? '（你）' : ''}</span>
        <em>${esc(status)}</em>
      </div>`;
  }).join('');
}

function renderPhasePanel(snap) {
  const panel = $('#phase-panel');
  if (!panel) return;
  const phase = snap.phase;
  const game = snap.game;
  const me = myPlayer();

  if (phase === 'waiting') {
    const players = snap.players.filter(Boolean).length;
    const startDisabled = state.pending || players < 2;
    const modeText = players < 2
      ? '等待 2–4 人'
      : players === 2
        ? '2 人 · 随机半副牌 26 张'
        : `${players} 人 · 整副牌 54 张`;
    const activeInput = document.activeElement?.id === 'score-input'
      ? document.activeElement
      : null;
    const draftScore = activeInput ? { value: activeInput.value } : null;
    panel.innerHTML = `
      <p class="panel-kicker">LOBBY · ${players} / 4</p>
      <h2 class="phase-title">${snap.roundNo === 0 ? '开桌之前' : '准备开局'}</h2>
      <p class="phase-desc">把房间码发给朋友，或在空位补机器人。2–4 人即可开局；2 人局从 52 张中随机取一半，下一局换另一半。</p>
      <div class="phase-divider"></div>
      <div class="phase-info-row"><span>本局人数与牌组</span><strong>${modeText}</strong></div>
      <div class="phase-info-row"><span>每张牌底分</span>${stepperMarkup(snap)}</div>
      <div class="phase-big-number"><b>${fmtScore(snap.config?.baseMultiplier || 1)}×</b><span>当前倍率</span></div>
      <div class="phase-divider"></div>
      <div class="config-block">
        <div class="config-label">我的初始分</div>
        ${snap.scoreEditable ? `
          <form id="score-form" class="score-form">
            <input id="score-input" class="score-input" type="number" min="0" max="1000000" step="1" inputmode="numeric" value="${Number(me?.score ?? 100)}" aria-label="我的初始分数">
            <button class="btn btn-secondary btn-sm" type="submit">保存</button>
          </form>` : `<p class="phase-note">初始分已锁定：${fmtScore(me?.score ?? 0)} 分</p>`}
      </div>
      <div class="phase-actions">
        ${isHost()
          ? `<button class="btn btn-primary btn-block" type="button" data-action="start" ${startDisabled ? 'disabled' : ''}>${players < 2 ? '至少 2 人才能开始' : `开始发牌 · ${players} 人`}</button>`
          : '<div class="waiting-actions">等待房主开始</div>'}
        ${isHost() && players < 4 ? '<button class="btn btn-ghost btn-block" type="button" data-action="addBot">添加机器人</button>' : ''}
      </div>
      <p class="phase-note">2 人局随机 26 张，可能有三/四张炸弹、叉牌、点牌和 144，但没有王炸；3–4 人由红桃 3 先出，2 人局随机先手，立棍者始终优先。</p>`;
    if (draftScore) {
      const input = $('#score-input');
      if (input) {
        input.value = draftScore.value;
        input.focus({ preventScroll: true });
      }
    }
    return;
  }

  if (phase === 'declaring') {
    const others = Math.max(1, snap.players.filter(Boolean).length - 1);
    panel.innerHTML = `
      <p class="panel-kicker">DECLARING · ROUND ${snap.roundNo}</p>
      <h2 class="phase-title">立棍时刻</h2>
      <div class="phase-big-number"><b data-clock="declare">--</b><span>秒后自动开始</span></div>
      <p class="phase-desc">先点立棍者立即开局，并由立棍者先出牌；其余 ${others} 家暂时联手。</p>
      <div class="phase-divider"></div>
      <div class="seat-mini-list">${miniSeatList(snap)}</div>
      <p class="phase-note">立棍大胜：其余 ${others} 家各付双倍；立棍失手：立棍者按“剩余手牌 × 底倍 × 2”赔给其余每一家。</p>`;
    return;
  }

  if (phase === 'playing') {
    const leader = game?.currentPlay?.seat ?? game?.turnSeat;
    panel.innerHTML = `
      <p class="panel-kicker">PLAYING · ROUND ${snap.roundNo}</p>
      <h2 class="phase-title">第 ${snap.roundNo} 局</h2>
      <div class="phase-big-number"><b>${fmtScore(game?.baseMultiplier || snap.config?.baseMultiplier || 1)}×</b><span>本局底倍</span></div>
      <div class="phase-info-row"><span>我的剩牌</span><strong>${Array.isArray(snap.hand) ? snap.hand.length : 0} 张</strong></div>
      <div class="phase-info-row"><span>当前牌权</span><strong class="gold">${esc(playerName(leader))}</strong></div>
      <div class="phase-divider"></div>
      <div class="seat-mini-list">${miniSeatList(snap)}</div>
      <p class="phase-note">叉牌、点牌、144 和炸弹都可能瞬间改写牌权；先出完手牌者获胜，立棍局按双倍赔付规则结算。</p>`;
    return;
  }

  if (phase === 'roundEnd') {
    const results = game?.results;
    const stickerName = results?.stickerSeat != null ? playerName(results.stickerSeat) : '';
    const stickerLoss = results?.mode === 'stickerLoss';
    panel.innerHTML = `
      <p class="panel-kicker">SETTLED · ROUND ${snap.roundNo}</p>
      <h2 class="phase-title">本局结束</h2>
      <p class="phase-desc">${stickerLoss
        ? `<strong>${esc(stickerName)}</strong> 立棍失手，剩余 ${results.stickerRemaining} 张，其余每家收 ${fmtScore(results.perPlayer)} 分。`
        : `<strong>${esc(results?.winnerName || playerName(game?.winnerSeat))}</strong> 率先出完手牌，收下 ${fmtScore(results?.pot ?? 0)} 分。`}</p>
      ${results?.stickerSeat != null ? `<div class="phase-info-row"><span>立棍</span><strong class="gold">${esc(stickerName)} · ${results.stickerWon ? '大胜' : '失手'}</strong></div>` : ''}
      <div class="phase-divider"></div>
      <div class="phase-info-row"><span>下一局底倍</span>${stepperMarkup(snap)}</div>
      <div class="phase-info-row"><span>我的总分</span><strong class="gold">${fmtScore(me?.score ?? 0)}</strong></div>
      <div class="phase-actions">
        <button class="btn btn-ghost btn-block" type="button" data-action="view-results">查看本局结算</button>
        ${isHost() ? `<button class="btn btn-primary btn-block" type="button" data-action="start" ${state.pending ? 'disabled' : ''}>再来一局</button>` : ''}
      </div>
      <p class="phase-note">${isHost() ? '调整倍率后开始下一局。' : '等待房主开始下一局。'}</p>`;
  }
}

function renderLogs(snap) {
  const list = $('#log-list');
  const round = $('#log-round');
  if (!list || !round) return;

  const game = snap.game;
  if (!game) {
    round.textContent = '等待开局';
    list.innerHTML = '<div class="log-empty">牌局开始后，这里会记录每一步。</div>';
    return;
  }

  round.textContent = snap.phase === 'roundEnd' ? `第 ${game.round} 局 · 结算` : `第 ${game.round} 局`;
  const logs = Array.isArray(game.logs) ? game.logs.slice(-60) : [];
  if (!logs.length) {
    list.innerHTML = '<div class="log-empty">还没有出牌记录。</div>';
    return;
  }

  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 24;
  list.innerHTML = logs.map((entry) => `
    <div class="log-entry kind-${sanitizeKind(entry.kind)}">
      <span class="log-time">${fmtClock(entry.at)}</span>
      <span class="log-text">${esc(entry.text)}</span>
    </div>`).join('');

  if (!state.logInitialized || atBottom) {
    list.scrollTop = list.scrollHeight;
    state.logInitialized = true;
  }
}

function currentTheme(snap = state.snapshot) {
  return TABLE_THEMES.some((item) => item.id === snap?.theme) ? snap.theme : 'green';
}

function applyTheme(snap) {
  const theme = currentTheme(snap);
  const felt = $('#table-felt');
  if (felt && felt.dataset.theme !== theme) felt.dataset.theme = theme;
  const button = document.querySelector('[data-action="themes"]');
  const meta = TABLE_THEMES.find((item) => item.id === theme);
  if (button) button.title = `更换桌布 · 当前：${meta?.name || '绿绒牌桌'}`;
}

function renderChat(snap) {
  const list = $('#chat-list');
  if (!list) return;
  const messages = Array.isArray(snap?.chat) ? snap.chat.slice(-60) : [];
  if (!messages.length) {
    list.innerHTML = '<div class="chat-empty">这里可以聊天、发表情；对手也能看到。</div>';
    return;
  }

  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 30;
  list.innerHTML = messages.map((entry) => {
    const mine = entry.seat === snap.mySeat;
    return `
      <div class="chat-item${mine ? ' is-me' : ''}">
        <span class="chat-avatar" data-tone="${entry.seat}">${esc(initial(entry.name))}</span>
        <div class="chat-bubble">
          <div class="chat-meta"><span>${esc(entry.name)}</span><time>${fmtClock(entry.at)}</time></div>
          <p>${esc(entry.text)}</p>
        </div>
      </div>`;
  }).join('');
  if (!state.chatInitialized || atBottom) list.scrollTop = list.scrollHeight;
  state.chatInitialized = true;
}

function openThemePicker() {
  const snap = state.snapshot;
  if (!snap?.roomId) return;
  const theme = currentTheme(snap);
  const host = isHost();
  openModal(`
    <div class="modal-card theme-card" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <button class="modal-close" type="button" data-action="close-modal" aria-label="关闭">×</button>
      <p class="modal-kicker">TABLE STYLE</p>
      <h2 class="modal-title" id="modal-title">换一张桌子</h2>
      <p class="modal-lead">${host ? '选一款桌布，全房间立即同步。' : '只有房主可以更换桌布，先看看这一局坐得舒不舒服。'}</p>
      <div class="theme-grid">
        ${TABLE_THEMES.map((item) => `
          <button class="theme-option${item.id === theme ? ' is-active' : ''}" type="button"
            ${host ? `data-action="set-theme" data-theme="${item.id}"` : 'disabled'}>
            <span class="theme-swatch" data-swatch="${item.id}" aria-hidden="true"></span>
            <span class="theme-copy"><strong>${item.name}</strong><small>${item.note}</small></span>
            ${item.id === theme ? '<span class="theme-check">✓</span>' : ''}
          </button>`).join('')}
      </div>
      ${host ? '<p class="theme-note">桌布会随房间保存，下一局仍然生效。</p>' : ''}
    </div>`);
}

async function setTableTheme(themeId) {
  if (!isHost()) {
    toast('只有房主可以换桌布', 'error');
    return;
  }
  if (!TABLE_THEMES.some((item) => item.id === themeId)) return;
  const data = await sendAction({ type: 'setTheme', theme: themeId });
  if (data) {
    closeModal();
    toast(`已换成${TABLE_THEMES.find((item) => item.id === themeId)?.name || '新桌布'}`);
  }
}

function sendEmoji(emoji) {
  if (!emoji) return;
  sendAction({ type: 'chat', text: emoji });
}

async function onChatSubmit(event) {
  event.preventDefault();
  const input = $('#chat-input');
  const text = input?.value.trim() || '';
  if (!text) return;
  if (text.length > 120) {
    toast('一次最多发 120 个字', 'error');
    return;
  }
  const data = await sendAction({ type: 'chat', text });
  if (data && input) {
    input.value = '';
    input.focus();
  }
}

function dealCardCount(player) {
  return Math.max(0, Math.min(18, Number(player?.cardCount) || 0));
}

function runDealAnimation(snap) {
  const layer = $('#deal-layer');
  const felt = $('#table-felt');
  if (!layer || !felt || snap?.phase !== 'declaring') {
    if (layer && snap?.phase !== 'declaring') layer.innerHTML = '';
    return;
  }
  const players = (snap.players || []).filter(Boolean);
  const counts = players.map(dealCardCount);
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (!total) return;
  const key = `${snap.roomId}:${snap.roundNo}:${snap.game?.declareEndsAt || ''}:${total}`;
  if (state.lastDealKey === key) return;
  state.lastDealKey = key;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

  const layerRect = layer.getBoundingClientRect();
  const seatCenters = players.map((player) => {
    const seat = $(`#seat-layer .seat[data-seat="${player.seat}"]`);
    const target = seat ? $('.seat-cards', seat) || seat : null;
    const rect = target?.getBoundingClientRect();
    if (!rect) return { x: layerRect.width / 2, y: layerRect.height / 2 };
    return {
      x: rect.left - layerRect.left + rect.width / 2,
      y: rect.top - layerRect.top + rect.height / 2,
    };
  });

  layer.innerHTML = '';
  let cardIndex = 0;
  const maxCards = Math.min(total, 54);
  for (let round = 0; round < 18; round += 1) {
    for (let seatIndex = 0; seatIndex < players.length; seatIndex += 1) {
      if (round >= counts[seatIndex]) continue;
      if (cardIndex >= maxCards) break;
      const center = seatCenters[seatIndex];
      const node = document.createElement('span');
      node.className = 'deal-card';
      node.style.setProperty('--dx', `${center.x}px`);
      node.style.setProperty('--dy', `${center.y}px`);
      node.style.setProperty('--rot', `${(Math.random() * 18 - 9).toFixed(1)}deg`);
      node.style.animationDelay = `${cardIndex * 55}ms`;
      layer.appendChild(node);
      cardIndex += 1;
    }
    if (cardIndex >= maxCards) break;
  }
  playSound('deal');
  const cleanupDelay = 900 + cardIndex * 55;
  window.setTimeout(() => {
    if (state.lastDealKey === key && layer) layer.innerHTML = '';
  }, cleanupDelay);
}

/* =========================================================
   倒计时 / 座位计时条
   ========================================================= */

function updateClocks() {
  const snap = state.snapshot;
  if (!snap) return;
  const game = snap.game;
  const now = nowMs();
  const clock = $('#turn-clock');
  let urgent = false;

  if (snap.phase === 'declaring' && game?.declareEndsAt) {
    const seconds = Math.max(0, Math.ceil((game.declareEndsAt - now) / 1000));
    urgent = seconds <= 5;
    if (clock) clock.innerHTML = `<strong>${seconds}s</strong> 立棍`;
    $$('[data-clock="declare"]').forEach((el) => { el.textContent = String(seconds); });
  } else if (snap.phase === 'playing' && game?.turnEndsAt) {
    const cha = game.chaWindow;
    const iAmActor = cha?.active && cha.actorSeat === snap.mySeat;
    const deadline = cha?.active && !iAmActor ? cha.endsAt : game.turnEndsAt;
    const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
    const mine = game.turnSeat === snap.mySeat;
    urgent = seconds <= 8;
    if (clock) {
      clock.innerHTML = cha?.active && !iAmActor
        ? `<strong>${seconds}s</strong> ${cha.eligible ? '叉牌机会' : '等待叉牌'}`
        : `<strong>${seconds}s</strong> ${mine ? '你的回合' : esc(playerName(game.turnSeat))}`;
    }
  } else if (snap.phase === 'waiting') {
    if (clock) clock.innerHTML = '<strong>等待</strong> 开局';
  } else if (snap.phase === 'roundEnd') {
    if (clock) clock.innerHTML = '<strong>本局</strong> 已结束';
  }
  if (clock) clock.classList.toggle('is-urgent', urgent);

  const chaActive = snap.phase === 'playing' && game?.chaWindow?.active;
  const iAmActor = chaActive && game.chaWindow.actorSeat === snap.mySeat;
  const timerSeat = chaActive && !iAmActor ? game.chaWindow.actorSeat : game?.turnSeat;
  $$('#seat-layer .seat[data-seat]').forEach((seatEl) => {
    const bar = seatEl.querySelector('.seat-timer i');
    if (!bar) return;
    let active = false;
    let ratio = 0;
    if (snap.phase === 'playing' && timerSeat === Number(seatEl.dataset.seat)) {
      active = true;
      const start = Number(chaActive && !iAmActor ? game.chaWindow.startedAt : game.turnStartedAt || now);
      const end = Number(chaActive && !iAmActor ? game.chaWindow.endsAt : game.turnEndsAt || now);
      ratio = end > start ? Math.max(0, Math.min(1, (end - now) / (end - start))) : 0;
    }
    seatEl.classList.toggle('is-turn', active);
    bar.style.transform = `scaleX(${active ? ratio : 0})`;
  });
}

/* =========================================================
   快照副作用：音效 / 公告 / 彩带 / 结算
   ========================================================= */

function handleSnapshotEffects(prev, snap) {
  if (!prev) {
    maybeShowResult(null);
    return;
  }

  const game = snap.game;
  if (!game) {
    maybeShowResult(prev);
    return;
  }

  if (snap.phase === 'playing'
    && game.turnSeat === snap.mySeat
    && prev.game?.turnSeat !== snap.mySeat) {
    playSound('turn');
    haptic(28);
  }

  const last = game.lastPlay;
  if (last?.at && last.at !== prev.game?.lastPlay?.at) {
    const tag = comboTag(last.combo);
    if (tag) {
      const key = `${game.round}:${last.at}:${last.combo?.type || ''}`;
      if (key !== state.lastSpecialKey) {
        state.lastSpecialKey = key;
        showAnnouncement(tag, `${playerName(last.seat)} · ${last.combo?.label || tag}`, true);
        playSound('special');
      }
    } else if (last.combo?.type === 'bomb4') {
      playSound('special');
    } else {
      playSound('play');
    }
  }

  if (game.chaWindow?.active && !prev.game?.chaWindow?.active) {
    playSound('cha');
    haptic(18);
  }

  const lastChat = Array.isArray(snap.chat) ? snap.chat[snap.chat.length - 1] : null;
  if (lastChat?.id) {
    if (state.lastChatId != null && lastChat.id !== state.lastChatId && lastChat.seat !== snap.mySeat) {
      playSound('chat');
    }
    state.lastChatId = lastChat.id;
  }

  const announcement = game.announcement;
  if (announcement?.at && announcement.at !== prev.game?.announcement?.at) {
    const key = `${game.round}:${announcement.at}:${announcement.kind || ''}`;
    if (key !== state.lastAnnouncementKey) {
      state.lastAnnouncementKey = key;
      showAnnouncement('立棍', announcement.text || `${playerName(announcement.seat)} 立棍`, true);
      playSound('stick');
    }
  }

  maybeShowResult(prev);
}

function reportKey(snap = state.snapshot) {
  const results = snap?.game?.results;
  if (!results) return '';
  return `${snap.roundNo}:${results.finishedAt || 'result'}`;
}

function maybeShowResult(prev) {
  const snap = state.snapshot;
  if (!snap || snap.phase !== 'roundEnd' || !snap.game?.results) {
    if (!$('#result-root')?.classList.contains('hidden')) closeResult(true);
    return;
  }
  const key = reportKey(snap);
  if (!key || key === state.resultClosedKey || key === state.resultShownKey) return;
  state.resultShownKey = key;
  renderResultModal(snap);
  if (prev && prev.phase !== 'roundEnd') {
    playSound('win');
    launchConfetti();
  }
}

function renderResultModal(snap) {
  const root = $('#result-root');
  if (!root) return;
  const results = snap.game?.results;
  if (!results) return;
  const rows = Array.isArray(results.rows) ? results.rows : [];
  const stickerName = results.stickerSeat != null ? playerName(results.stickerSeat) : '';
  const stickerLoss = results.mode === 'stickerLoss';
  const beneficiaryCount = Math.max(1, rows.length - 1);

  root.innerHTML = `
    <div class="result-card" role="dialog" aria-modal="true" aria-labelledby="result-title">
      <button class="result-close" type="button" data-action="close-results" aria-label="关闭结算">×</button>
      ${results.stickerSeat != null ? `<div class="result-sticker-badge ${results.stickerWon ? 'is-win' : 'is-lose'}">立棍 · ${results.stickerWon ? '大胜' : '失手'} · ${esc(stickerName)}</div>` : ''}
      <p class="result-eyebrow">ROUND ${snap.roundNo} · SETTLEMENT</p>
      <h2 class="result-title" id="result-title"><span>${esc(stickerLoss ? stickerName : results.winnerName || playerName(results.winnerSeat))}</span> ${stickerLoss ? '立棍失手' : '收下底池'}</h2>
      <p class="result-subtitle">${stickerLoss
        ? `立棍者剩余 ${results.stickerRemaining} 张，其余 ${beneficiaryCount} 家各收 ${fmtScore(results.perPlayer)} 分`
        : `先出完手牌者获胜 · 其余 ${beneficiaryCount} 家按剩余手牌付分`}</p>
      <div class="result-pot"><span>${stickerLoss ? '其余每家获得' : '本局底池'}</span><b>+${fmtScore(stickerLoss ? results.perPlayer : results.pot)}</b></div>
      <div class="result-table">
        <div class="result-row result-head">
          <span>玩家</span><span>剩牌</span><span>倍率</span><span>本局</span><span>总分</span>
        </div>
        ${rows.map((row) => {
          const winner = row.seat === results.winnerSeat;
          const me = row.seat === snap.mySeat;
          const deltaClass = row.delta > 0 ? 'plus' : row.delta < 0 ? 'minus' : '';
          const rate = row.rate > 0 ? `×${row.rate}` : '—';
          return `
            <div class="result-row${winner ? ' is-winner' : ''}">
              <div class="result-player">
                ${winner ? '<span class="crown" aria-label="赢家">♛</span>' : ''}
                <span class="mini-avatar" data-tone="${row.seat}">${row.isBot ? '🤖' : esc(initial(row.name))}</span>
                <span>${esc(row.name)}</span>
                ${me ? '<span class="you-tag">你</span>' : ''}
              </div>
              <span>${row.remaining} 张</span>
              <span class="result-rate${row.rate > 1 ? ' double' : ''}">${rate}</span>
              <span class="result-delta ${deltaClass}">${fmtSigned(row.delta)}</span>
              <span class="result-score">${fmtScore(row.scoreAfter)}</span>
            </div>`;
        }).join('')}
      </div>
      <div class="result-actions">
        <button class="btn btn-ghost" type="button" data-action="close-results">先看看牌桌</button>
        ${isHost() ? `<button class="btn btn-primary" type="button" data-action="start">再来一局</button>` : ''}
      </div>
      <p class="result-hint">${stickerLoss
        ? `立棍赔付按双倍计算 · 共分出 ${fmtScore(results.pot)} 分 · 分数跨局累计`
        : `分数跨局累计 · 底倍 ${fmtScore(results.baseMultiplier)} · 房主可调整下一局倍率`}</p>
    </div>`;

  root.classList.remove('hidden');
  syncOverlayLock();
}

function closeResult(silent = false) {
  const root = $('#result-root');
  if (!root || root.classList.contains('hidden')) return;
  if (!silent) state.resultClosedKey = reportKey();
  state.resultShownKey = null;
  root.classList.add('hidden');
  root.innerHTML = '';
  syncOverlayLock();
}

function reopenResult() {
  if (state.snapshot?.phase !== 'roundEnd') {
    toast('本局结算还未生成', 'error');
    return;
  }
  state.resultClosedKey = null;
  state.resultShownKey = null;
  maybeShowResult(null);
}

/* =========================================================
   弹窗 / 提示 / 公告
   ========================================================= */

function openModal(html) {
  const root = $('#modal-root');
  if (!root) return;
  root.innerHTML = html;
  root.classList.remove('hidden');
  syncOverlayLock();
}

function closeModal() {
  const root = $('#modal-root');
  if (!root || root.classList.contains('hidden')) return;
  root.classList.add('hidden');
  root.innerHTML = '';
  state.confirmAction = null;
  syncOverlayLock();
}

function syncOverlayLock() {
  const modalOpen = !$('#modal-root')?.classList.contains('hidden');
  const resultOpen = !$('#result-root')?.classList.contains('hidden');
  document.body.classList.toggle('modal-open', Boolean(modalOpen || resultOpen));
}

function openConfirm({ title, lead, confirmLabel = '确定', action, danger = true }) {
  state.confirmAction = action;
  openModal(`
    <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <button class="modal-close" type="button" data-action="close-modal" aria-label="关闭">×</button>
      <p class="modal-kicker">CONFIRM</p>
      <h2 class="modal-title" id="modal-title">${esc(title)}</h2>
      <p class="modal-lead">${esc(lead)}</p>
      <div class="result-actions">
        <button class="btn btn-ghost" type="button" data-action="close-modal">取消</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" type="button" data-action="confirm">${esc(confirmLabel)}</button>
      </div>
    </div>`);
}

function openRules() {
  state.confirmAction = null;
  openModal(`
    <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <button class="modal-close" type="button" data-action="close-modal" aria-label="关闭">×</button>
      <p class="modal-kicker">144 · RULEBOOK</p>
      <h2 class="modal-title" id="modal-title">规则速查</h2>
      <p class="modal-lead">2–4 人实时联机。2 人局从去掉王的 52 张中随机取 26 张，下一局换另一半；3–4 人用整副 54 张。先出完手牌的人赢下底池。</p>
      <div class="rules-body">
        <section class="rules-section">
          <h3><span>01</span>牌型与大小</h3>
          <div class="rule-table">
            <div><span>单牌</span><span>4 &lt; 5 &lt; … &lt; K &lt; A &lt; 2 &lt; 3 &lt; 小王 &lt; 大王</span></div>
            <div><span>对牌</span><span>两张同点数，大小顺序同单牌；对王最大</span></div>
            <div><span>炸弹</span><span>三张或四张同点数；四炸管三炸；王炸最大</span></div>
            <div><span>单龙</span><span>三张起连续单牌，2 和 3 不参与；同长度比大小，最长 4–A</span></div>
            <div><span>双龙</span><span>连续点数各两张，如 445566；可管任意长度单龙</span></div>
          </div>
        </section>
        <section class="rules-section">
          <h3><span>02</span>首出与出牌流程</h3>
          <p>3–4 人正常局由红桃 3 的持有者先出，2 人局随机先手；若有人立棍，由立棍者先出。首出可出任意合法牌型，之后顺时针跟牌，必须同牌型且更大；管不上就点“不要”。其余玩家连续不要，最后出牌者重新领出。</p>
          <p>炸弹可以管单牌、对牌和单龙；三炸不能管双龙，四炸可以。双龙只能被同长度双龙、四炸、王炸或 144 管。</p>
        </section>
        <section class="rules-section">
          <h3><span>03</span>特殊牌</h3>
          <div class="rule-table">
            <div><span>叉牌</span><span>有人出单牌时，用手里的同点数对子管，优先级高于其他牌型</span></div>
            <div><span>点牌</span><span>叉牌之后，手握该点数最后一张单牌的人可点牌，立刻夺回牌权</span></div>
            <div><span>144</span><span>一张 A + 两张 4，可管除叉牌、点牌外的所有牌型，包括双王</span></div>
          </div>
          <p class="rules-note">叉牌打出后，只有同点数的最后一张单牌可以点；点牌后立即取得牌权并重新领出。144 打出后同样立即取得牌权并继续领出。2 人随机半副牌没有大小王，但可能出现三/四张炸弹、叉牌、点牌和 144。</p>
        </section>
        <section class="rules-section">
          <h3><span>04</span>立棍与计分</h3>
          <p>发牌后、正式出牌前，认为自己牌足够好的玩家可以点“立棍”，立棍者先出牌，其他玩家视为同盟。立棍者获胜为大胜，其他每家按双倍付分；立棍者失败，则按自己剩余手牌 × 底倍 × 2，分别赔给其余每一家。</p>
          <p>每局只有第一个出完手牌的人获胜，其他家每剩一张牌按底倍付分；立棍局按上面的双倍规则结算。初始分和底倍由玩家在开局前设置，分数跨局累计。</p>
          <p class="rules-note">初版约定：3–4 人首出红桃 3、2 人随机先手（立棍者优先）；双龙可管任意长度单龙；三炸不能管双龙；144 不能被反管。出牌者及其不能叉的下家会正常看到已出的单牌，其余不能叉的玩家只看到出牌者思考；任何手牌都不会退回或被收走。</p>
        </section>
      </div>
    </div>`);
}

function toast(message, type = 'info') {
  const root = $('#toast-root');
  if (!root) return;
  while (root.children.length >= 4) root.firstElementChild?.remove();
  const el = document.createElement('div');
  el.className = `toast${type === 'error' ? ' is-error' : type === 'success' ? ' is-success' : ''}`;
  el.setAttribute('role', 'status');
  el.textContent = message;
  root.append(el);
  setTimeout(() => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 280);
  }, 3600);
}

function showAnnouncement(kicker, text, special = false) {
  const root = $('#announce-root');
  if (!root) return;
  if (state.announcementTimer) clearTimeout(state.announcementTimer);
  root.innerHTML = `
    <div class="announce-card${special ? ' is-special' : ''}">
      <p class="announce-kicker">${esc(kicker)}</p>
      <p class="announce-text">${esc(text)}</p>
    </div>`;
  state.announcementTimer = setTimeout(() => {
    root.innerHTML = '';
    state.announcementTimer = null;
  }, 1900);
}

function launchConfetti() {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const root = $('#confetti-root');
  if (!root) return;
  const colors = ['#e5bf7b', '#f7dfad', '#7dc5a1', '#e07063', '#d9d2c3'];
  for (let i = 0; i < 38; i += 1) {
    const piece = document.createElement('i');
    piece.className = 'confetti';
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = colors[i % colors.length];
    piece.style.setProperty('--dur', `${2.1 + Math.random() * 1.8}s`);
    piece.style.setProperty('--delay', `${Math.random() * 0.5}s`);
    piece.style.setProperty('--drift', `${(Math.random() * 2 - 1) * 110}px`);
    root.append(piece);
    setTimeout(() => piece.remove(), 4800);
  }
}

/* =========================================================
   音效（WebAudio 合成，不加载素材）
   ========================================================= */

const SOUND_NOTES = {
  select: [[980, 0.03]],
  turn: [[660, 0.06], [880, 0.1]],
  play: [[520, 0.05], [680, 0.07]],
  pass: [[260, 0.08]],
  stick: [[330, 0.1], [440, 0.1], [660, 0.15]],
  win: [[523, 0.09], [659, 0.09], [784, 0.12], [1047, 0.2]],
  special: [[880, 0.06], [1175, 0.1], [1397, 0.12]],
  deal: [[392, 0.025], [523, 0.03]],
  chat: [[740, 0.035], [988, 0.05]],
  cha: [[440, 0.04], [660, 0.05], [990, 0.09]],
};

function initAudio() {
  if (state.audio || !state.sound) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    state.audio = new Ctx();
  } catch {
    state.audio = null;
  }
}

function playSound(name) {
  if (!state.sound) return;
  initAudio();
  const ctx = state.audio;
  const notes = SOUND_NOTES[name];
  if (!ctx || !notes) return;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const start = ctx.currentTime + 0.01;
  const gain = ctx.createGain();
  gain.gain.value = name === 'select' ? 0.018 : 0.045;
  gain.connect(ctx.destination);

  let at = start;
  for (const [frequency, duration] of notes) {
    const osc = ctx.createOscillator();
    const envelope = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = frequency;
    envelope.gain.setValueAtTime(0.0001, at);
    envelope.gain.exponentialRampToValueAtTime(name === 'select' ? 0.05 : 0.12, at + 0.012);
    envelope.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    osc.connect(envelope);
    envelope.connect(gain);
    osc.start(at);
    osc.stop(at + duration + 0.02);
    at += duration + 0.015;
  }
}

function haptic(pattern = 10) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // 不支持震动的浏览器忽略即可。
  }
}

function updateSoundUI() {
  $$('[data-action="sound"]').forEach((button) => {
    button.classList.toggle('sound-off', !state.sound);
    button.setAttribute('aria-pressed', String(state.sound));
    button.title = state.sound ? '关闭音效' : '打开音效';
  });
}

/* =========================================================
   用户操作
   ========================================================= */

function isSelectable() {
  return state.snapshot?.phase === 'playing'
    && state.snapshot.game?.turnSeat === state.snapshot.mySeat
    && !state.pending;
}

function currentMoves() {
  const snap = state.snapshot;
  if (!snap || !Array.isArray(snap.hand)) return [];
  const handKey = snap.hand.map((card) => card.id).join(',');
  const key = `${handKey}|${snap.game?.currentPlay?.at || ''}|${snap.game?.turnSeat ?? ''}`;
  if (state.moveCache?.key === key) return state.moveCache.moves;
  let moves = [];
  try {
    moves = generateLegalMoves(snap.hand, snap.game?.currentPlay || null, { includeAll: true });
  } catch {
    moves = [];
  }
  state.moveCache = { key, moves };
  return moves;
}

function selectMove(move) {
  if (!move?.cards?.length) return;
  state.selected = new Set(move.cards.map((card) => card.id));
  renderHand(state.snapshot);
  renderActionBar(state.snapshot);
}

async function sendAction(payload) {
  if (!state.token || state.pending) return null;
  state.pending = true;
  renderActionBar(state.snapshot);
  try {
    const data = await api('/api/action', {
      method: 'POST',
      body: { token: state.token, ...payload },
    });
    if (data.snapshot) applySnapshot(data.snapshot);
    return data;
  } catch (error) {
    if (error.status === 401) {
      leaveToHome(null);
      toast('登录状态已失效，请重新进入房间', 'error');
    } else {
      toast(friendlyError(error), 'error');
    }
    return null;
  } finally {
    state.pending = false;
    if (state.snapshot) renderActionBar(state.snapshot);
  }
}

async function startGame() {
  if (state.pending) return;
  if (state.snapshot?.phase === 'roundEnd') {
    const key = reportKey();
    closeResult(true);
    state.resultClosedKey = key;
  }
  await sendAction({ type: 'start' });
}

async function playSelected() {
  if (!isSelectable()) return;
  const info = selectionInfo(state.snapshot);
  if (!info.valid) {
    toast(info.reason, 'error');
    return;
  }
  const cards = info.cards.map((card) => card.id);
  haptic(14);
  await sendAction({ type: 'play', cards });
}

async function passTurn() {
  if (!isSelectable()) return;
  if (!state.snapshot?.game?.currentPlay) {
    toast('你是本轮领出者，必须出牌', 'error');
    return;
  }
  state.selected.clear();
  renderHand(state.snapshot);
  haptic(10);
  await sendAction({ type: 'pass' });
}

function hintMove() {
  if (!isSelectable()) return;
  const moves = currentMoves();
  if (!moves.length) {
    toast(state.snapshot?.game?.currentPlay ? '没有能管上的牌，只能不要' : '没有可出的牌', 'error');
    return;
  }
  const move = moves[state.hintIndex % moves.length];
  state.hintIndex += 1;
  selectMove(move);
}

function toggleCard(cardId) {
  if (!isSelectable()) return;
  if (!state.snapshot?.hand?.some((card) => card.id === cardId)) return;
  if (state.selected.has(cardId)) state.selected.delete(cardId);
  else state.selected.add(cardId);
  playSound('select');
  haptic(8);
  renderHand(state.snapshot);
  renderActionBar(state.snapshot);
}

function clearSelection() {
  if (!state.selected.size) return;
  state.selected.clear();
  renderHand(state.snapshot);
  renderActionBar(state.snapshot);
}

function setScore(event) {
  event.preventDefault();
  if (!state.snapshot?.scoreEditable || state.pending) return;
  const input = $('#score-input');
  const raw = input?.value?.trim() ?? '';
  const score = Number(raw);
  if (!raw || !Number.isInteger(score) || score < 0 || score > 1000000) {
    toast('初始分需要是 0–1000000 的整数', 'error');
    input?.focus();
    return;
  }
  sendAction({ type: 'setScore', score });
}

function changeMultiplier(delta) {
  if (!isHost() || state.pending) return;
  const current = Number(state.snapshot?.config?.baseMultiplier || 1);
  const next = Math.max(1, Math.min(20, current + delta));
  if (next === current) return;
  sendAction({ type: 'setMultiplier', multiplier: next });
}

function requestLeave() {
  const phase = state.snapshot?.phase;
  const inRound = phase === 'playing' || phase === 'declaring';
  openConfirm({
    title: inRound ? '退出并结束本局？' : '离开房间？',
    lead: inRound
      ? '你退出后本局立即作废、不计分，其他玩家会回到等待状态，可以重新开局。'
      : '你会让出座位；重新进入需要输入房间码。',
    confirmLabel: inRound ? '退出并结束本局' : '离开',
    action: performLeave,
  });
}

async function performLeave() {
  closeModal();
  if (!state.token) {
    leaveToHome();
    return;
  }
  const inRound = ['playing', 'declaring'].includes(state.snapshot?.phase);
  try {
    await api('/api/leave', { method: 'POST', body: { token: state.token } });
  } catch (error) {
    // 服务端未同意退房时保留当前座位，避免界面显示已离开但占位还在。
    toast(friendlyError(error), 'error');
    return;
  }
  leaveToHome(inRound ? '已退出，本局作废' : '已离开房间');
}

async function getInviteBase() {
  const host = window.location.hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (!local) return window.location.origin;
  try {
    const health = await api('/api/health');
    const base = health.publicUrl || health.lanUrls?.[0] || health.lanUrl;
    if (base) state.lanBase = String(base).replace(/\/$/, '');
  } catch {
    // 健康检查失败时退回当前 origin。
  }
  return state.lanBase || window.location.origin;
}

async function copyInvite() {
  if (!state.snapshot) return;
  const base = await getInviteBase();
  const url = `${base}/?room=${encodeURIComponent(state.snapshot.roomId)}`;
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied) copied = fallbackCopy(url);
  if (copied) {
    toast('邀请链接已复制，发给朋友即可入座', 'success');
  } else {
    toast(`复制失败，请手动分享：${url}`, 'error');
  }
}

function fallbackCopy(text) {
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function toggleSound() {
  state.sound = !state.sound;
  storeSet(STORE.sound, state.sound ? 'on' : 'off');
  updateSoundUI();
  if (state.sound) {
    initAudio();
    playSound('turn');
  }
}

/* =========================================================
   页面切换
   ========================================================= */

function showHome() {
  closeResult(true);
  closeModal();
  if (state.announcementTimer) {
    clearTimeout(state.announcementTimer);
    state.announcementTimer = null;
  }
  const announce = $('#announce-root');
  if (announce) announce.innerHTML = '';
  state.token = null;
  state.snapshot = null;
  state.selected.clear();
  state.pending = false;
  state.connected = false;
  state.lastHandSignature = '';
  state.moveCache = null;
  state.resultShownKey = null;
  state.resultClosedKey = null;
  state.lastPhase = null;

  $('#room-screen')?.classList.add('hidden');
  $('#home-screen')?.classList.remove('hidden');
  document.body.classList.remove('room-open');
  document.body.classList.remove('modal-open');
  document.title = '144 · 联机扑克';

  const seatLayer = $('#seat-layer');
  if (seatLayer) seatLayer.innerHTML = '';
  const hand = $('#hand');
  if (hand) hand.innerHTML = '';
  const handEmpty = $('#hand-empty');
  if (handEmpty) handEmpty.classList.remove('hidden');
  const actionBar = $('#action-bar');
  if (actionBar) actionBar.innerHTML = '';
  const phasePanel = $('#phase-panel');
  if (phasePanel) phasePanel.innerHTML = '';
  const logList = $('#log-list');
  if (logList) logList.innerHTML = '';
  const chatList = $('#chat-list');
  if (chatList) chatList.innerHTML = '<div class="chat-empty">这里可以聊天、发表情；对手也能看到。</div>';
  const dealLayer = $('#deal-layer');
  if (dealLayer) dealLayer.innerHTML = '';
  const felt = $('#table-felt');
  if (felt) felt.dataset.theme = 'green';
  state.chatInitialized = false;
  state.lastChatId = null;
  const trickArea = $('#trick-area');
  if (trickArea) trickArea.innerHTML = '<div class="trick-placeholder"><span class="trick-emblem">144</span><p>等待开局</p></div>';
  const trickCaption = $('#trick-caption');
  if (trickCaption) trickCaption.innerHTML = '';
  const turnBanner = $('#turn-banner');
  if (turnBanner) turnBanner.innerHTML = '';
  setText('#room-code', '----');
  setText('#my-name', '我');
  setText('#my-score', '0 分');
  setText('#my-status', '已入座');
  setText('#turn-clock', '');
  setText('#log-round', '等待开局');
  setText('#table-hint', '创建房间或输入房间码加入');
  setConnection(false, '连接中');

  if (!storeGet(STORE.name)) $('#nickname-input')?.focus();
}

function showRoom(snap) {
  $('#home-screen')?.classList.add('hidden');
  $('#room-screen')?.classList.remove('hidden');
  document.body.classList.add('room-open');
  document.title = `房间 ${snap.roomId} · 144`;
  setText('#room-code', snap.roomId || '----');
  setConnection(state.connected);
}

function enterRoom(token, snapshot) {
  closeEvents();
  closeResult(true);
  closeModal();
  state.token = token;
  state.snapshot = null;
  state.selected.clear();
  state.pending = false;
  state.lastHandSignature = '';
  state.lastAnnouncementKey = '';
  state.lastSpecialKey = '';
  state.lastDealKey = null;
  state.logInitialized = false;
  state.chatInitialized = false;
  state.lastChatId = null;
  state.resultShownKey = null;
  state.resultClosedKey = null;
  state.moveCache = null;
  state.hintIndex = 0;
  storeSet(STORE.session, token);
  if (snapshot?.name) storeSet(STORE.name, snapshot.name);

  showRoom(snapshot);
  applySnapshot(snapshot);
  connectEvents();
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('room', snapshot.roomId);
    window.history.replaceState({}, '', url);
  } catch {
    // URL 更新失败不影响游戏。
  }
  $('#nickname-input')?.blur();
}

function leaveToHome(message) {
  const token = state.token;
  closeEvents();
  closeResult(true);
  closeModal();
  state.token = null;
  state.snapshot = null;
  if (token) storeRemove(STORE.session);
  showHome();
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('room');
    window.history.replaceState({}, '', url);
  } catch {
    // ignore
  }
  if (message) toast(message);
}

/* =========================================================
   事件绑定
   ========================================================= */

function bindEvents() {
  $('#create-form')?.addEventListener('submit', onCreate);
  $('#join-form')?.addEventListener('submit', onJoin);
  document.addEventListener('submit', (event) => {
    if (event.target?.id === 'score-form') setScore(event);
  });
  $('#chat-form')?.addEventListener('submit', onChatSubmit);

  $('#room-code-input')?.addEventListener('input', (event) => {
    const input = event.currentTarget;
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  });

  $('#hand')?.addEventListener('click', (event) => {
    const card = event.target.closest('[data-card-id]');
    if (!card) return;
    toggleCard(card.dataset.cardId);
  });

  document.addEventListener('click', onDocumentClick);
  $('#modal-root')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeModal();
  });
  $('#result-root')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeResult();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!$('#modal-root')?.classList.contains('hidden')) closeModal();
    else if (!$('#result-root')?.classList.contains('hidden')) closeResult();
  });

  window.addEventListener('resize', debounce(() => {
    layoutHand();
    updateClocks();
  }, 120));

  window.addEventListener('online', verifySession);
  window.addEventListener('offline', () => {
    state.connected = false;
    setConnection(false, '离线');
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.token) verifySession();
  });

  const initAudioOnce = () => initAudio();
  window.addEventListener('pointerdown', initAudioOnce, { once: true, capture: true });
  window.addEventListener('keydown', initAudioOnce, { once: true, capture: true });

  setInterval(updateClocks, CLOCK_TICK_MS);
}

async function onCreate(event) {
  event.preventDefault();
  const name = $('#nickname-input')?.value.trim() || '';
  if (!name) {
    toast('先给自己取一个昵称', 'error');
    $('#nickname-input')?.focus();
    return;
  }
  const button = $('#create-form button[type="submit"]');
  setBusy(button, true, '创建中…');
  try {
    const oldToken = storeGet(STORE.session);
    const data = await api('/api/create', { method: 'POST', body: { name, oldToken } });
    storeSet(STORE.name, name);
    enterRoom(data.token, data.snapshot);
  } catch (error) {
    toast(friendlyError(error), 'error');
  } finally {
    setBusy(button, false);
  }
}

async function onJoin(event) {
  event.preventDefault();
  const name = $('#nickname-input')?.value.trim() || '';
  const roomId = $('#room-code-input')?.value.trim().toUpperCase() || '';
  if (!name) {
    toast('先给自己取一个昵称', 'error');
    $('#nickname-input')?.focus();
    return;
  }
  if (roomId.length !== 4) {
    toast('房间码是 4 位字母或数字', 'error');
    $('#room-code-input')?.focus();
    return;
  }
  const button = $('#join-form button[type="submit"]');
  setBusy(button, true, '加入中…');
  try {
    const oldToken = storeGet(STORE.session);
    const data = await api('/api/join', { method: 'POST', body: { roomId, name, oldToken } });
    storeSet(STORE.name, name);
    enterRoom(data.token, data.snapshot);
  } catch (error) {
    toast(friendlyError(error), 'error');
  } finally {
    setBusy(button, false);
  }
}

function setBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    button.dataset.originalLabel = button.textContent;
    button.textContent = label;
    button.disabled = true;
  } else {
    if (button.dataset.originalLabel) button.textContent = button.dataset.originalLabel;
    button.disabled = false;
  }
}

function onDocumentClick(event) {
  const target = event.target.closest('[data-action]');
  if (!target) return;
  const action = target.dataset.action;
  if (!action) return;
  event.preventDefault();
  if (target.disabled) return;

  if (action === 'rules') {
    openRules();
  } else if (action === 'themes') {
    openThemePicker();
  } else if (action === 'set-theme') {
    setTableTheme(target.dataset.theme);
  } else if (action === 'emoji') {
    sendEmoji(target.dataset.emoji || '');
  } else if (action === 'sound') {
    toggleSound();
  } else if (action === 'leave') {
    requestLeave();
  } else if (action === 'copy-invite') {
    copyInvite();
  } else if (action === 'close-modal') {
    closeModal();
  } else if (action === 'confirm') {
    const callback = state.confirmAction;
    closeModal();
    if (typeof callback === 'function') Promise.resolve(callback()).catch(() => {});
  } else if (action === 'start') {
    startGame();
  } else if (action === 'addBot') {
    sendAction({ type: 'addBot' });
  } else if (action === 'removeBot') {
    sendAction({ type: 'removeBot', seat: Number(target.dataset.seat) });
  } else if (action === 'multiplier') {
    changeMultiplier(Number(target.dataset.delta || 0));
  } else if (action === 'ready') {
    sendAction({ type: 'ready' });
  } else if (action === 'stick') {
    openConfirm({
      title: '确定立棍？',
      lead: '立棍后你先出牌，其他玩家暂时联手。大胜时其他每家双倍付分，失手时你双倍付分。',
      confirmLabel: '立棍',
      action: () => sendAction({ type: 'stick' }),
    });
  } else if (action === 'hint') {
    hintMove();
  } else if (action === 'clear') {
    clearSelection();
  } else if (action === 'play') {
    playSelected();
  } else if (action === 'pass') {
    passTurn();
  } else if (action === 'cha') {
    sendAction({ type: 'cha' });
  } else if (action === 'chaPass') {
    sendAction({ type: 'chaPass' });
  } else if (action === 'view-results') {
    reopenResult();
  } else if (action === 'close-results') {
    closeResult();
  }
}

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

/* =========================================================
   启动
   ========================================================= */

async function init() {
  state.sound = storeGet(STORE.sound) !== 'off';
  updateSoundUI();
  bindEvents();
  showHome();

  const savedName = storeGet(STORE.name);
  if (savedName) {
    const input = $('#nickname-input');
    if (input) input.value = savedName;
  }

  const roomCode = new URLSearchParams(window.location.search).get('room');
  const preferredRoom = String(roomCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (preferredRoom) {
    const input = $('#room-code-input');
    if (input) input.value = preferredRoom;
  }

  const resumed = await resumeSession(preferredRoom);
  if (resumed) return;

  // resumeSession 失败后仍停留在首页；若 URL 带邀请码，直接聚焦昵称。
  if (roomCode) {
    const nameInput = $('#nickname-input');
    if (nameInput && !nameInput.value.trim()) nameInput.focus();
    else $('#join-form button[type="submit"]')?.focus();
  }
}

init();
