// 谁是卧底插件前端：右侧抽屉面板（开局 / 我的词语 / 玩家 / 投票）。
// 只经 window.CNGP 门面和基座说话（契约见 plugins/README.md）。
(function () {
  if (window.__ucLoaded) return;
  window.__ucLoaded = true;
  const API = '/api/plugins/undercover';
  const MIN_PLAYERS = 3;
  const POLL_MS = 5000;
  // gs.view 一律是接口返回里的 game（phase / round / players / me …）；
  // 这个房间登记了、但还没有对局时是 null，面板显示「还没有对局」和「开始游戏」。
  // gs.members 是接口最近一次返回的群成员：基座手里的会话信息在群成员变化后可能还是旧的，
  // 列开局玩家和发开局名单都以接口的为准，没有才退回会话信息。
  const gs = { conv: null, view: null, members: null, key: null, panel: false, seq: 0, timer: null };

  CNGP.roomMode({ id: 'undercover', label: '谁是卧底' });

  const ctx = () => CNGP.context();
  const curConv = () => { const c = ctx().conv; return c ? c.id : null; };
  const isGroup = () => { const c = ctx().conv; return !!(c && c.kind === 1); };
  const members = () => ((gs.members && gs.members.length) ? gs.members : (ctx().conv && ctx().conv.members) || []);
  // 机器人不会描述也不会投票：不把它算作玩家
  const humans = () => members().filter(m => !m.is_bot);
  const bots = () => members().filter(m => m.is_bot);

  CNGP.on('conv-opened', detail => {
    clearInterval(gs.timer); gs.timer = null;
    gs.conv = (detail && detail.id) || curConv();
    gs.view = null; gs.members = null; gs.key = null; gs.panel = false;
    if (!isGroup() || curConv() !== gs.conv) return;
    ucRefresh();
    gs.timer = setInterval(() => {
      if (isGroup() && curConv() === gs.conv) ucRefresh();
      else { clearInterval(gs.timer); gs.timer = null; }
    }, POLL_MS);
  });

  // 新建房间时选了「谁是卧底」：把房间登记下来，面板才会在所有成员那里出来
  CNGP.on('room-created', detail => {
    if (!detail || detail.mode !== 'undercover' || !detail.conv || !detail.conv.id) return;
    CNGP.api(API + '/rooms', { body: { conv_id: detail.conv.id } })
      .then(() => ucRefresh())
      .catch(() => {});
  });

  // 面板出不出来，看根接口的 uc：这个房间是不是登记过的「谁是卧底」房间。
  // 登记了就一定有面板：没开局是开局面板，开了局是对局面板。
  async function ucRefresh() {
    const conv = ctx().conv;
    if (!isGroup() || !conv) return;
    const id = conv.id;
    const seq = ++gs.seq;
    let d = null;
    try { d = await CNGP.api(API + '?conv=' + encodeURIComponent(id)); } catch (e) { return; }
    // 期间换了会话，或者有更新的状态（操作的结果、更新的轮询）先到了：这份旧的丢掉
    if (seq !== gs.seq || gs.conv !== id || curConv() !== id) return;
    if (!d.uc) return;
    if (Array.isArray(d.members)) gs.members = d.members;
    apply(d.game || null, true);
  }

  // apply 把一份视图画到面板上。skipIfSame：和屏幕上的一样就不重画（开局面板还要看群成员有没有变）。
  function apply(view, skipIfSame) {
    const key = view
      ? 'game:' + JSON.stringify(view)
      : 'lobby:' + JSON.stringify(members().map(m => [m.id, m.nickname, !!m.is_bot]));
    if (skipIfSame && key === gs.key) return;
    gs.key = key;
    gs.view = view;
    if (!gs.panel) {
      gs.panel = true;
      CNGP.drawer.setPanel({ title: '谁是卧底', render: ucRenderInto });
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

  function ucRenderInto(elBody) {
    elBody.replaceChildren();
    const wrap = el('div', 'uc-panel');
    wrap.id = 'ucPanel';
    elBody.appendChild(wrap);
    if (!gs.view) renderLobby(wrap);
    else renderGame(wrap, gs.view);
  }

  // 还没有对局：列出会拿到词的成员，和一个「开始游戏」。真人不够时按钮不可点，并说差几个人。
  function renderLobby(wrap) {
    const me = ctx().me;
    const people = humans();
    const robots = bots();
    const need = MIN_PLAYERS - people.length;
    wrap.appendChild(el('span', 'dx-tag', '🕵 谁是卧底 · 未开始'));
    wrap.appendChild(el('div', 'dx-hint', need > 0
      ? '还没有对局。至少 ' + MIN_PLAYERS + ' 名真人成员才能开局（机器人不参与），还差 ' + need + ' 人：再拉几个人进群。'
      : '还没有对局。开局后每人拿到一个词语：多数人是平民词，1 人是相近的卧底词，只有自己看得到。'));
    const list = el('div', 'uc-players');
    for (const m of people) {
      const row = el('div', 'uc-player');
      row.appendChild(el('span', 'uc-name', m.nickname + (me && m.id === me.id ? '（我）' : '')));
      list.appendChild(row);
    }
    wrap.appendChild(list);
    if (robots.length) {
      wrap.appendChild(el('div', 'dx-hint', '不参与（机器人）：' + robots.map(m => m.nickname).join('、')));
    }
    const bar = el('div', 'dx-actions');
    const b = el('button', 'dx-btn primary', '开始游戏');
    b.type = 'button';
    if (need > 0) {
      b.disabled = true;
      b.style.opacity = '.5';
      b.style.cursor = 'not-allowed';
    }
    b.onclick = startGame;
    bar.appendChild(b);
    wrap.appendChild(bar);
  }

  function renderGame(wrap, g) {
    const me = ctx().me;
    const myID = me && me.id;
    const mine = (g.players || []).find(p => p.id === myID);
    // 只有在局里、又没出局的人，才有「我说完了」「投他」；旁观的人和出局的人只看
    const playing = !!(mine && mine.alive);
    const phaseName = { describe: '描述阶段', vote: '投票阶段', result: '已结束' }[g.phase] || g.phase;
    wrap.appendChild(el('span', 'dx-tag', '🕵 谁是卧底 · 第 ' + g.round + ' 轮 · ' + phaseName));

    // 我的词：只有自己看得到。按 plugins/README.md 规则 1 以伪装块呈现（开着思考伪装时是密文，悬停查看），
    // 不明文展示。key 按会话和人固定：同一个会话里重画面板，密文不会变。
    if (g.me && CNGP.secureBlock) {
      wrap.appendChild(CNGP.secureBlock(g.me, {
        tag: '暗词',
        key: 'uc-word-' + g.conv_id + '-' + myID,
        className: 'uc-word' + (g.winner ? ' over' : ''),
      }));
      wrap.appendChild(el('div', 'dx-hint', '↑ 你的词语（只有你能看到；显示成密文时悬停查看）'));
    } else {
      wrap.appendChild(el('div', 'dx-hint', g.me ? '当前基座不支持伪装显示，词语暂不显示。' : '观战中，没有词语。'));
    }

    // 事件说明
    if (g.last_event) wrap.appendChild(el('div', 'dx-clue', g.last_event));

    // 玩家列表（存活 / 出局 / 已描述 / 操作按钮）
    const list = el('div', 'uc-players');
    for (const p of g.players || []) {
      const row = el('div', 'uc-player' + (p.alive ? '' : ' dead'));
      row.appendChild(el('span', 'uc-name', p.nickname + (p.id === myID ? '（我）' : '') + (p.alive ? '' : '（出局）')));
      if (playing && g.phase === 'describe' && p.id === myID && !p.described) {
        row.appendChild(actionButton('我说完了', 'primary', '/described', {}));
      }
      if (playing && g.phase === 'vote' && p.alive && p.id !== myID && !g.voted) {
        row.appendChild(actionButton('投他', '', '/vote', { target: p.id }));
      }
      if (g.phase === 'describe' && p.described) row.appendChild(el('span', 'uc-desc', '已描述'));
      list.appendChild(row);
    }
    wrap.appendChild(list);

    // 阶段提示
    const h = el('div', 'dx-hint');
    if (g.winner === 'civ') h.textContent = '🎉 平民胜利！';
    else if (g.winner === 'under') h.textContent = '🕵 卧底胜利！';
    else if (g.phase === 'describe') {
      h.textContent = (playing ? '在聊天里用一句话描述你的词（别说出词本身），说完了点「我说完了」。' : '大家在聊天里描述自己的词，全员说完进入投票。')
        + '描述进度 ' + g.described + '/' + g.alive + '。';
    } else if (g.phase === 'vote') {
      const progress = typeof g.voted_count === 'number' ? '（已投 ' + g.voted_count + '/' + g.alive + '）' : '';
      h.textContent = (g.voted ? '你已投票，等其他人投完就结算。' : playing ? '觉得谁是卧底，就点他那一行的「投他」。' : '等大家投票。') + progress;
    }
    wrap.appendChild(h);

    // 中途结束：一局还没分出胜负时，在局的人（含已出局的）都能点，点了先确认。
    // 有人退群、对局卡住时靠它回到开局面板
    if (mine && !g.winner) {
      const bar = el('div', 'dx-actions');
      bar.appendChild(endButton('这一局还没分出胜负。结束后回到开局面板，可以按群里现在的成员重新开局。'));
      wrap.appendChild(bar);
    }

    // 再来一局
    if (g.winner) {
      const bar = el('div', 'dx-actions');
      const again = el('button', 'dx-btn primary', '再来一局');
      again.type = 'button';
      again.onclick = startGame;
      bar.appendChild(again);
      wrap.appendChild(bar);
    }
  }

  // 面板上的操作按钮：点下去先禁用，免得连点两下（第二下会撞上「你已经操作过了」）
  function actionButton(label, kind, action, body) {
    const b = el('button', 'dx-btn' + (kind ? ' ' + kind : ''), label);
    b.type = 'button';
    b.onclick = () => {
      b.disabled = true;
      apiAction('/games/' + encodeURIComponent(curConv()) + action, body).then(d => { if (!d) b.disabled = false; });
    };
    return b;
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

  // 开局 / 再来一局：玩家是群里现在的真人成员
  function startGame() {
    const conv = ctx().conv;
    if (!conv || !conv.id) return;
    const players = humans().map(m => ({ id: m.id, nickname: m.nickname }));
    if (players.length < MIN_PLAYERS) {
      CNGP.toast('至少 ' + MIN_PLAYERS + ' 名真人成员才能开局（机器人不参与）');
      return;
    }
    CNGP.api(API + '/games', { body: { conv_id: conv.id, players } })
      .then(d => {
        if (curConv() !== conv.id) return;
        gs.seq++; // 这份结果比在途的轮询新
        apply(d.game || null, false);
        CNGP.toast('谁是卧底开局！');
      })
      .catch(e => CNGP.toast(e.message));
  }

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
      ucRefresh(); // 被拒多半是状态已经变了（别人先投完、对局结束了）：对一下最新的
      return null;
    }
  }
})();
