// 只言片语（Dixit）插件前端：右侧抽屉面板（开局 / 手牌 / 桌面 / 投票 / 计分）。
// 卡牌插画：程序化生成艺术 SVG（原创，按牌号确定性渲染）。
// 只经 window.CNGP 门面和基座说话（契约见 plugins/README.md）。
(function () {
  if (window.__dixitLoaded) return;
  window.__dixitLoaded = true;
  const API = '/api/plugins/dixit';

  CNGP.roomMode({ id: 'dixit', label: '只言片语' });

  // ---- 程序化卡牌艺术：seeded 生成 SVG ----
  const PALETTES = [
    ['#0f2027', '#2c5364', '#e96f43', '#f9d423'],
    ['#3a1c71', '#d76d77', '#ffaf7b', '#ffe3d8'],
    ['#0b8793', '#360033', '#f8b195', '#f67280'],
    ['#1a2a6c', '#b21f1f', '#fdbb2d', '#fefcea'],
    ['#134e5e', '#e8ca8d', '#71b280', '#eae8c8'],
    ['#41295a', '#2f0743', '#f64f59', '#ffc3a0'],
    ['#0d3b66', '#faf0ca', '#f4d35e', '#ee964b'],
    ['#283048', '#85a7b2', '#f6f0ea', '#e2b6a3'],
    ['#1d976c', '#f2c94c', '#fdf3d8', '#2f7351'],
    ['#2b5876', '#4e4376', '#f9c5c8', '#fdeff9'],
    ['#16222a', '#3a6073', '#f0c27b', '#fcf3cf'],
    ['#5f2c82', '#49a09d', '#f8e9a1', '#ffffff'],
    ['#3e1e68', '#f39c6b', '#99d5cf', '#2b3a67'],
    ['#ff9966', '#ff5e62', '#fff2e1', '#704e2e'],
    ['#0f0c29', '#302b63', '#f64f59', '#f2c94c'],
    ['#232526', '#c8a27a', '#efe6d5', '#7a5c3e']
  ];
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  window.dixitCardArt = function (id, w) {
    w = w || 120;
    const h = Math.round(w * 1.45);
    const rnd = mulberry32((id * 2654435761) >>> 0);
    const pal = PALETTES[id % PALETTES.length];
    const bg = pal[id % 2 === 0 ? 0 : 1];
    const c1 = pal[2], c2 = pal[3];
    let shapes = '';
    const blobs = 2 + Math.floor(rnd() * 3);
    for (let b = 0; b < blobs; b++) {
      const cx = 20 + rnd() * (w - 40), cy = 20 + rnd() * (h - 40);
      const rr = 12 + rnd() * (w * 0.22);
      let p = 'M' + cx.toFixed(1) + ' ' + cy.toFixed(1);
      let a0 = rnd() * 6.28;
      for (let k = 0; k < 3; k++) {
        const a = a0 + (k * 6.28) / 3 + (rnd() - 0.5);
        const mx = cx + Math.cos(a) * rr * 1.6, my = cy + Math.sin(a) * rr * 1.6;
        p += ' Q' + mx.toFixed(1) + ' ' + my.toFixed(1) + ' ' + (cx + Math.cos(a + 2.1) * rr).toFixed(1) + ' ' + (cy + Math.sin(a + 2.1) * rr).toFixed(1);
      }
      p += ' Z';
      shapes += '<path d="' + p + '" fill="' + (b % 2 ? c2 : c1) + '" opacity="' + (0.35 + rnd() * 0.4).toFixed(2) + '"/>';
    }
    const dots = 4 + Math.floor(rnd() * 5);
    for (let d = 0; d < dots; d++) {
      const x = (rnd() * w).toFixed(1), y = (rnd() * h).toFixed(1), rr2 = (1.5 + rnd() * 4).toFixed(1);
      shapes += rnd() < 0.5
        ? '<circle cx="' + x + '" cy="' + y + '" r="' + rr2 + '" fill="' + c1 + '" opacity="' + (0.5 + rnd() * 0.4).toFixed(2) + '"/>'
        : '<circle cx="' + x + '" cy="' + y + '" r="' + rr2 + '" fill="none" stroke="' + c2 + '" stroke-width="1.4" opacity="0.8"/>';
    }
    if (rnd() < 0.6) {
      const y0 = (h * (0.3 + rnd() * 0.4)).toFixed(1);
      shapes += '<path d="M0 ' + y0 + ' Q ' + (w * 0.25).toFixed(1) + ' ' + (h * rnd() * 0.6).toFixed(1) + ' ' + (w * 0.5).toFixed(1) + ' ' + y0 + ' T ' + w + ' ' + y0 + '" fill="none" stroke="' + c2 + '" stroke-width="1.2" opacity="0.55"/>';
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '">' +
      '<rect width="' + w + '" height="' + h + '" fill="' + bg + '"/>' + shapes +
      '<text x="6" y="' + (h - 6) + '" font-size="' + Math.max(9, w * 0.09) + '" fill="' + c2 + '" opacity="0.85">' + id + '</text></svg>';
  };

  // ---- 面板里写描述用的输入框、选中的手牌：基座没有现成的样式，由插件自己带（不动基座的样式表） ----
  const style = document.createElement('style');
  style.textContent = `
.dx-clue-input { width: 100%; margin: 4px 0 10px; padding: 9px 11px; border-radius: 9px; font: inherit; font-size: 13.5px;
  color: #e6e6e6; background: #1e1e1e; border: 1px solid rgba(255,255,255,.14); outline: none; }
.dx-clue-input:focus { border-color: rgba(155,231,196,.6); }
.dx-btn-row { display: flex; gap: 8px; }
.dx-panel .dx-hand-card.picked { cursor: default; }
.dx-panel .dx-hand-card.picked:hover { transform: none; box-shadow: none; }
.dx-panel .dx-btn:disabled { opacity: .5; cursor: not-allowed; }
`;
  document.head.appendChild(style);

  const MIN_PLAYERS = 3;
  const MAX_PLAYERS = 6;
  const CLUE_MAX = 60;
  const POLL_MS = 5000;
  // gs.view 一律是接口返回里的 game（phase / round / players / me / table …）；
  // 这个房间登记了、但还没有对局时是 null，面板显示「还没有对局」和「开始游戏」。
  // pickCard / draft：讲者选中的手牌和写到一半的描述，重画面板时不丢。
  // gs.members 是接口最近一次返回的群成员：基座手里的会话信息在群成员变化后可能还是旧的，
  // 列开局玩家和发开局名单都以接口的为准，没有才退回会话信息。
  const gs = { conv: null, view: null, members: null, key: null, panel: false, seq: 0, timer: null, pickCard: null, draft: '' };

  const ctx = () => CNGP.context();
  const curConv = () => { const c = ctx().conv; return c ? c.id : null; };
  const isGroup = () => { const c = ctx().conv; return !!(c && c.kind === 1); };
  const members = () => ((gs.members && gs.members.length) ? gs.members : (ctx().conv && ctx().conv.members) || []);
  // 机器人不会出牌也不会投票：不把它算作玩家
  const humans = () => members().filter(m => !m.is_bot);
  const bots = () => members().filter(m => m.is_bot);

  // ---- 基座 hook ----
  CNGP.on('conv-opened', detail => {
    clearInterval(gs.timer); gs.timer = null;
    gs.conv = (detail && detail.id) || curConv();
    gs.view = null; gs.members = null; gs.key = null; gs.panel = false; gs.pickCard = null; gs.draft = '';
    if (!isGroup() || curConv() !== gs.conv) return;
    void ensureDeck(); // 牌库清单：进房间时对一遍（后台中途传图也能跟上）
    dxRefresh();
    gs.timer = setInterval(() => {
      if (isGroup() && curConv() === gs.conv) dxRefresh();
      else { clearInterval(gs.timer); gs.timer = null; }
    }, POLL_MS);
  });

  // 新建房间时选了「只言片语」：把房间登记下来，面板才会在所有成员那里出来
  CNGP.on('room-created', detail => {
    if (!detail || detail.mode !== 'dixit' || !detail.conv || !detail.conv.id) return;
    CNGP.api(API + '/rooms', { body: { conv_id: detail.conv.id } })
      .then(() => dxRefresh())
      .catch(() => {});
  });

  // 面板出不出来，看根接口的 dixit：这个房间是不是登记过的「只言片语」房间。
  // 登记了就一定有面板：没开局是开局面板，开了局是对局面板。
  async function dxRefresh() {
    const conv = ctx().conv;
    if (!isGroup() || !conv) return;
    const id = conv.id;
    const seq = ++gs.seq;
    let d = null;
    try { d = await CNGP.api(API + '?conv=' + encodeURIComponent(id)); } catch (e) { return; }
    // 期间换了会话，或者有更新的状态（操作的结果、更新的轮询）先到了：这份旧的丢掉
    if (seq !== gs.seq || gs.conv !== id || curConv() !== id) return;
    if (!d.dixit) return;
    if (Array.isArray(d.members)) gs.members = d.members;
    apply(d.game || null, true);
  }

  // apply 把一份视图画到面板上。skipIfSame：和屏幕上的一样就不重画（开着输入框的时候重画会打断输入）。
  function apply(view, skipIfSame) {
    const key = view
      ? 'game:' + JSON.stringify(view)
      : 'lobby:' + JSON.stringify(members().map(m => [m.id, m.nickname, !!m.is_bot]));
    if (skipIfSame && key === gs.key) return;
    gs.key = key;
    gs.view = view;
    if (!gs.panel) {
      gs.panel = true;
      CNGP.drawer.setPanel({ title: '只言片语', render: dixitRenderInto });
    } else {
      CNGP.drawer.refresh();
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function phaseLabel(g) {
    return { story: '讲者出牌', pick: '成员出牌', vote: '投票中', reveal: '结算' }[g.phase] || g.phase;
  }
  function phaseText(g, inGame) {
    if (!inGame) return '观战中：你不是这一局的玩家。';
    if (g.me.is_story) {
      if (g.phase === 'story') return '你是讲者：出一张牌，配一句描述（别太直白，也别无人猜中）。';
      if (g.phase === 'pick') return '你是讲者：等其他人从手牌里选出最像的牌（' + g.pick_progress + '）…';
      if (g.phase === 'vote') return '你是讲者：等大家投票猜哪张是你的牌（' + g.vote_progress + '）…';
      return '本回合结束。';
    }
    if (g.phase === 'story') return '等待讲者出牌…';
    if (g.phase === 'pick') return g.me.played ? '你已出牌，等待其他成员出牌（' + g.pick_progress + '）…' : '从下面的手牌里点一张最贴合描述的牌打出。';
    if (g.phase === 'vote') return g.me.voted ? '你已投票，等其他人投完就亮牌（' + g.vote_progress + '）…' : '哪一张是讲者的牌？点击桌面上的卡片投票。';
    return '回合结束。';
  }

  // ---- 卡牌 ----
  // 牌号来自接口，只当数字用。后台管理上传了「牌库」素材时（v2.9.0），有图的牌用图，没图的牌照旧用矢量卡面。
  // 图片只能登录以后取（接口走门面的鉴权头，令牌不在地址里），取回来是 dataURL，缓存在内存里。
  const deckCards = new Set(); // 有图的牌号（接口的清单）
  const deckImgs = new Map(); // 牌号 → dataURL（取到才放）
  const deckPending = new Set(); // 正在取的牌号
  let deckListed = false;
  async function ensureDeck() {
    try {
      const d = await CNGP.api(API + '/deck');
      deckListed = true;
      deckCards.clear();
      for (const c of d.cards || []) deckCards.add(Number(c) || 0);
    } catch (e) {
      deckListed = true; // 取不到清单：全部照旧矢量，不再反复问
    }
  }
  // 取一张牌的图；这一批全取完就重画一次面板（换上图）
  async function fetchDeckImg(card) {
    if (deckImgs.has(card) || deckPending.has(card)) return;
    deckPending.add(card);
    try {
      const d = await CNGP.api(API + '/deck/' + card);
      if (d && d.src) deckImgs.set(card, d.src);
    } catch (e) { /* 没取到：这张照旧矢量 */ }
    deckPending.delete(card);
    if (!deckPending.size) CNGP.drawer.refresh();
  }
  // 画面板时对眼前出现的牌号触发取图（清单还没取就先取清单）
  function requestDeck(cards) {
    if (!deckListed) {
      void ensureDeck().then(() => requestDeck(cards));
      return;
    }
    for (const c of cards) {
      const n = Number(c) || 0;
      if (n > 0 && deckCards.has(n) && !deckImgs.has(n) && !deckPending.has(n)) void fetchDeckImg(n);
    }
  }
  function cardArt(card, w) {
    const n = Number(card) || 0;
    const url = deckImgs.get(n);
    if (url) {
      const h = Math.round(w * 1.45);
      return '<img src="' + url + '" alt="牌 ' + n + '" style="width:100%;height:auto;display:block;border-radius:6px"/>';
    }
    return window.dixitCardArt(n, w);
  }
  // 桌面上的暗牌（出牌阶段不下发牌面）：一张固定的牌背
  function cardBack(w) {
    const h = Math.round(w * 1.45);
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '">' +
      '<rect width="' + w + '" height="' + h + '" fill="#1b1f2a"/>' +
      '<rect x="5" y="5" width="' + (w - 10) + '" height="' + (h - 10) + '" rx="5" fill="none" stroke="rgba(255,255,255,.22)"/>' +
      '<text x="' + (w / 2) + '" y="' + (h / 2) + '" text-anchor="middle" dominant-baseline="central" font-size="' + Math.round(w * 0.42) + '" fill="rgba(255,255,255,.4)">?</text></svg>';
  }
  function handCard(card, onclick, picked) {
    const c = el('div', 'dx-hand-card' + (picked ? ' picked' : ''));
    c.innerHTML = cardArt(card, 92);
    c.title = onclick ? '打出这张牌' : '';
    if (onclick) c.onclick = onclick;
    return c;
  }

  // ---- 抽屉面板 ----
  function dixitRenderInto(elBody) {
    // 重画前焦点在面板里（正在写描述）：画完把焦点放回去
    const hadFocus = elBody.contains(document.activeElement);
    elBody.replaceChildren();
    const wrap = el('div', 'dx-panel');
    wrap.id = 'dixitPanel';
    elBody.appendChild(wrap);
    if (!gs.view) renderLobby(wrap);
    else renderGame(wrap, gs.view, hadFocus);
  }

  // 还没有对局：列出会拿到手牌的成员，和一个「开始游戏」。人数不够或太多时按钮不可点，并说明原因。
  function renderLobby(wrap) {
    const me = ctx().me;
    const people = humans();
    const robots = bots();
    const need = MIN_PLAYERS - people.length;
    const tooMany = people.length > MAX_PLAYERS;
    wrap.appendChild(el('span', 'dx-tag', '🎴 只言片语 · 未开始'));
    wrap.appendChild(el('div', 'dx-hint', need > 0
      ? '还没有对局。至少 ' + MIN_PLAYERS + ' 名真人成员才能开局（机器人不参与），还差 ' + need + ' 人：再拉几个人进群。'
      : tooMany
        ? '还没有对局。一副牌最多够 ' + MAX_PLAYERS + ' 个人玩，现在有 ' + people.length + ' 名真人成员。'
        : '还没有对局。开局后每人发 10 张手牌，点「开始游戏」的人是第一位讲者。'));
    const list = el('div', 'dx-score');
    for (const m of people) list.appendChild(el('div', 'dx-score-row', m.nickname + (me && m.id === me.id ? '（我）' : '')));
    wrap.appendChild(list);
    if (robots.length) wrap.appendChild(el('div', 'dx-hint', '不参与（机器人）：' + robots.map(m => m.nickname).join('、')));
    const bar = el('div', 'dx-actions');
    const b = el('button', 'dx-btn primary', '开始游戏');
    b.type = 'button';
    if (need > 0 || tooMany) b.disabled = true;
    b.onclick = startGame;
    bar.appendChild(b);
    wrap.appendChild(bar);
  }

  function renderGame(wrap, g, hadFocus) {
    const me = ctx().me;
    const myID = me && me.id;
    // 开局时不在群里的人：没有手牌，只能看
    const inGame = !!(g.me && typeof g.me.idx === 'number');
    const iAmStory = !!(inGame && g.me.is_story);
    // 眼前出现的牌号（手牌 + 桌上亮开的）：后台传了图的先去取，取到重画换图
    const visible = [];
    if (g.table) for (const t of g.table) if (t.card) visible.push(t.card);
    if (g.me && g.me.hand) visible.push(...g.me.hand);
    if (gs.pickCard != null) visible.push(gs.pickCard);
    requestDeck(visible);
    wrap.appendChild(el('span', 'dx-tag', '🎴 只言片语 · 第 ' + g.round + ' 轮 · ' + phaseLabel(g)));
    wrap.appendChild(el('div', 'dx-riddle', phaseText(g, inGame)));
    if (g.phase !== 'story' && g.clue) wrap.appendChild(el('div', 'dx-clue', '讲者的描述：「' + g.clue + '」'));

    // 桌面：出牌阶段全是暗牌；投票时亮牌（自己出的那张标出来，不能投）；结算后标出每张是谁的
    if (g.table && g.table.length) {
      const tbl = el('div', 'dx-table');
      const voting = g.phase === 'vote' && inGame && !iAmStory && !g.me.voted;
      for (const t of g.table) {
        const cell = el('div', 'dx-cell' + (t.mine ? ' mine' : ''));
        const shown = !!t.card;
        cell.innerHTML = shown ? cardArt(t.card, 74) : cardBack(74);
        cell.title = shown ? '第 ' + t.pos + ' 张' : '暗牌';
        if (g.phase === 'reveal' && t.nickname) {
          cell.appendChild(el('div', 'dx-who', t.nickname));
        } else if (g.phase === 'vote') {
          if (t.mine) {
            cell.appendChild(el('div', 'dx-who', '你出的'));
          } else if (voting) {
            cell.classList.add('votable');
            cell.title = '投给第 ' + t.pos + ' 张';
            cell.onclick = () => apiAction('/games/' + encodeURIComponent(curConv()) + '/vote', { pos: t.pos });
          }
        }
        tbl.appendChild(cell);
      }
      wrap.appendChild(tbl);
      if (g.phase === 'pick') wrap.appendChild(el('div', 'dx-hint', '桌上已有 ' + g.pick_progress + ' 张牌，全部出完之前都是暗牌。'));
    }

    // 手牌和操作
    const act = el('div', 'dx-actions');
    if (g.phase === 'story' && iAmStory) renderStoryHand(act, g, hadFocus);
    else if (g.phase === 'pick' && inGame && !iAmStory && !g.me.played) renderPickHand(act, g);
    if (g.phase === 'reveal') wrap.appendChild(el('div', 'dx-clue', g.last_result || '本回合结束。'));
    // 结算以后有「下一轮」；在局的人随时有「结束本局」（点了先确认）。旁观的人两个都没有
    const buttons = [];
    if (g.phase === 'reveal') {
      const nx = el('button', 'dx-btn primary', '下一轮');
      nx.type = 'button';
      nx.onclick = () => {
        nx.disabled = true;
        apiAction('/games/' + encodeURIComponent(curConv()) + '/next', {}).then(d => { if (!d) nx.disabled = false; });
      };
      buttons.push(nx);
    }
    if (inGame) {
      buttons.push(endButton('结束后这一局的手牌和比分清掉，回到开局面板，可以按群里现在的成员重新开局。'));
    }
    if (buttons.length) {
      const row = el('div', 'dx-btn-row');
      row.append(...buttons);
      act.appendChild(row);
    }
    wrap.appendChild(act);

    // 计分（讲者出牌之前不标出谁是讲者）
    if (g.players && g.players.length) {
      const sc = el('div', 'dx-score');
      for (const p of g.players) {
        sc.appendChild(el('div', 'dx-score-row',
          p.nickname + (p.id === myID ? '（我）' : '') + ' · ' + p.score + ' 分' + (g.phase !== 'story' && p.is_story ? ' · 讲者' : '')));
      }
      wrap.appendChild(sc);
    }
  }

  // 「结束本局」：先弹确认，确认后删掉这一局，面板回到开局面板
  function endButton(body) {
    const b = el('button', 'dx-btn', '结束本局');
    b.type = 'button';
    b.onclick = () => CNGP.confirm({
      title: '结束本局',
      body,
      okText: '结束本局',
      danger: true,
      onOk: () => apiAction('/games/' + encodeURIComponent(curConv()) + '/end', {}),
    });
    return b;
  }

  // 讲者出牌：先点一张手牌，再写一句描述
  function renderStoryHand(act, g, hadFocus) {
    const hand = g.me.hand || [];
    if (gs.pickCard === null || hand.indexOf(gs.pickCard) < 0) {
      act.appendChild(el('div', 'dx-hint', '点一张手牌打出，然后写一句话描述它。'));
      for (const card of hand) {
        act.appendChild(handCard(card, () => { gs.pickCard = card; CNGP.drawer.refresh(); }));
      }
      return;
    }
    act.appendChild(handCard(gs.pickCard, null, true));
    act.appendChild(el('div', 'dx-hint', '用一句话描述这张牌：别太直白，也别让人一张都猜不中。描述会作为聊天消息发到群里。'));
    const form = el('form');
    form.className = 'dx-actions';
    form.onsubmit = e => {
      e.preventDefault();
      const clue = (input.value || '').trim();
      if (!clue) { CNGP.toast('描述不能为空'); return; }
      ok.disabled = true;
      playStory(gs.pickCard, clue).then(d => { if (!d) ok.disabled = false; });
    };
    const input = document.createElement('input');
    input.className = 'dx-clue-input';
    input.type = 'text';
    input.maxLength = CLUE_MAX;
    input.placeholder = '写一句描述…';
    input.setAttribute('aria-label', '描述这张牌的一句话');
    input.value = gs.draft;
    input.oninput = () => { gs.draft = input.value; ok.disabled = !input.value.trim(); };
    const row = el('div', 'dx-btn-row');
    const ok = el('button', 'dx-btn primary', '打出这张牌');
    ok.type = 'submit';
    ok.disabled = !gs.draft.trim();
    const cancel = el('button', 'dx-btn', '换一张');
    cancel.type = 'button';
    cancel.onclick = () => { gs.pickCard = null; gs.draft = ''; CNGP.drawer.refresh(); };
    row.append(ok, cancel);
    form.append(input, row);
    act.appendChild(form);
    if (hadFocus) {
      input.focus();
      try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* 某些输入类型不支持，忽略 */ }
    }
  }

  // 成员出牌：从手牌里点一张
  function renderPickHand(act, g) {
    act.appendChild(el('div', 'dx-hint', '点一张手牌打出。'));
    for (const card of g.me.hand || []) {
      act.appendChild(handCard(card, () => apiAction('/games/' + encodeURIComponent(curConv()) + '/pick', { card })));
    }
  }

  // 开局：玩家是群里现在的真人成员，点的人是第一位讲者
  function startGame() {
    const conv = ctx().conv;
    if (!conv || !conv.id) return;
    const players = humans().map(m => ({ id: m.id, nickname: m.nickname }));
    if (players.length < MIN_PLAYERS) {
      CNGP.toast('至少 ' + MIN_PLAYERS + ' 名真人成员才能开局（机器人不参与）');
      return;
    }
    if (players.length > MAX_PLAYERS) {
      CNGP.toast('一副牌最多够 ' + MAX_PLAYERS + ' 个人玩');
      return;
    }
    CNGP.api(API + '/games', { body: { conv_id: conv.id, players } })
      .then(d => {
        if (curConv() !== conv.id) return;
        gs.seq++; // 这份结果比在途的轮询新
        gs.pickCard = null; gs.draft = '';
        apply(d.game || null, false);
        CNGP.toast(d.game && d.game.me && d.game.me.is_story ? '只言片语开局！你是本轮讲者' : '只言片语开局！');
      })
      .catch(e => CNGP.toast(e.message));
  }

  // 讲者出牌：描述不合规就不出；打出后记下描述，再把它作为聊天消息发到群里（走正常通道）
  async function playStory(card, clue) {
    const conv = curConv();
    const path = API + '/games/' + encodeURIComponent(conv);
    try {
      const played = await CNGP.api(path + '/story', { body: { card } });
      const withClue = await CNGP.api(path + '/clue', { body: { clue } });
      if (curConv() !== conv) return null;
      gs.seq++; // 这份结果比在途的轮询新
      gs.pickCard = null; gs.draft = '';
      apply(withClue.game || played.game || null, false);
      CNGP.send('🎴 我出了一张牌，描述是：「' + clue + '」');
      return withClue;
    } catch (e) {
      CNGP.toast(e.message);
      dxRefresh(); // 被拒多半是状态已经变了：对一下最新的
      return null;
    }
  }

  // 面板上的操作（出牌 / 投票 / 下一轮）。投票不往群里发消息：票没亮之前说出去，后面的人就不用猜了
  async function apiAction(path, body) {
    const conv = curConv();
    try {
      const d = await CNGP.api(API + path, { body });
      if (curConv() !== conv) return null;
      gs.seq++; // 这份结果比在途的轮询新
      apply(d.game || null, false);
      return d;
    } catch (e) {
      CNGP.toast(e.message);
      dxRefresh(); // 被拒多半是状态已经变了：对一下最新的
      return null;
    }
  }
})();
