'use strict';
// 只言片语前端脚本的单元测试：把脚本放进一个只有假 CNGP 和极简假 DOM 的沙箱里跑，
// 看它在各种接口返回下画出什么面板、发什么请求。跑法：node --test plugins/dixit/web/dixit.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const SCRIPT = fs.readFileSync(__dirname + '/dixit.js', 'utf8');
const API = '/api/plugins/dixit';
const CONV = 'room-1';
const GAMES = API + '/games/' + CONV;

// 极简假 DOM：供插件在沙箱里渲染面板
function node(tag) {
  const n = {
    tagName: tag, children: [], className: '', textContent: '', innerHTML: '', style: {}, disabled: false, type: '', id: '', title: '', value: '',
    appendChild(child) { this.children.push(child); return child; },
    append(...kids) { for (const k of kids) this.children.push(k); },
    replaceChildren() { this.children = []; },
    click() { if (!this.disabled && this.onclick) this.onclick(); },
    contains(x) { return x === this || this.children.some(c => c.contains(x)); },
    focus() { document.activeElement = this; },
    setSelectionRange() {},
    setAttribute() {},
    *walk() { for (const c of this.children) { yield c; yield* c.walk(); } },
  };
  n.classList = { add: (...cs) => { n.className += ' ' + cs.join(' '); } };
  return n;
}
const textOf = n => n.textContent + n.children.map(textOf).join('');
const withClass = (root, cls) => [...root.walk()].filter(n => n.className.split(/\s+/).includes(cls));
const buttonTexts = (root, cls) => withClass(root, cls).filter(n => n.tagName === 'button').map(textOf);
// 沙箱里造出来的对象原型不一样，比对内容走 JSON
const json = value => JSON.stringify(value);
const flush = () => new Promise(resolve => setImmediate(resolve));

// 起一个沙箱。respond(path, opts) 决定接口回什么；members 是群成员（is_bot 的不参与）
function boot({ members, respond }) {
  const calls = [];
  const events = {};
  const toasts = [];
  const sent = [];
  const confirms = [];
  let panel = null;
  let interval = null;
  const body = node('div');
  const document = { createElement: node, head: node('head'), activeElement: null };
  const CNGP = {
    roomMode: () => {},
    on: (name, fn) => { events[name] = fn; },
    context: () => ({ me: { id: 'me' }, conv: { id: CONV, kind: 1, members } }),
    toast: msg => toasts.push(msg),
    send: text => sent.push(text),
    api: async (path, opts) => { calls.push({ path, opts }); return respond(path, opts); },
    // 确认弹窗：只记下参数，由测试决定什么时候点确定
    confirm: opts => confirms.push(opts),
    drawer: {
      setPanel: spec => { panel = spec; },
      refresh: () => { if (panel) { body.replaceChildren(); panel.render(body); } },
    },
  };
  vm.runInNewContext(SCRIPT, {
    window: {}, CNGP, document,
    setInterval: fn => { interval = fn; return 1; }, clearInterval: () => { interval = null; },
  });
  return {
    calls, toasts, sent, confirms, body, document,
    open: () => { events['conv-opened']({ id: CONV, conv: { id: CONV, kind: 1 } }); },
    createRoom: mode => { events['room-created']({ mode, conv: { id: CONV } }); },
    tick: () => interval && interval(),
    draw: () => { if (!panel) return null; body.replaceChildren(); panel.render(body); return body; },
  };
}

const MEMBERS = [{ id: 'me', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'c', nickname: '丙' }];
const HAND = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
function game(extra) {
  const g = {
    conv_id: CONV, phase: 'story', round: 1, clue: '', story_nickname: '甲', last_result: '',
    vote_progress: '0/2', pick_progress: '0/3', table: [],
    players: [
      { id: 'me', nickname: '甲', score: 0, is_story: true },
      { id: 'b', nickname: '乙', score: 0, is_story: false },
      { id: 'c', nickname: '丙', score: 0, is_story: false },
    ],
    me: { idx: 0, hand: HAND.slice(), score: 0, is_story: true, played: false, voted: false },
  };
  for (const key of Object.keys(extra || {})) g[key] = extra[key];
  return g;
}
// 根接口带 dixit；操作接口只有 game
const isPost = opts => !!(opts && 'body' in opts);
const refreshing = view => (path, opts) => {
  assert.equal(path, API + '?conv=' + CONV, '面板刷新应该走根接口（带 dixit 的那个）');
  return { dixit: true, game: view };
};

test('房间登记了、还没开局：面板出来，显示「还没有对局」和「开始游戏」', async () => {
  const app = boot({ members: MEMBERS, respond: refreshing(null) });
  app.open();
  await flush();
  const dom = app.draw();
  assert.match(textOf(withClass(dom, 'dx-tag')[0]), /未开始/);
  assert.match(textOf(dom), /还没有对局/);
  assert.deepEqual(buttonTexts(dom, 'primary'), ['开始游戏']);
  assert.equal(withClass(dom, 'primary')[0].disabled, false);
});

test('人数不够 3 个、或者超过 6 个：按钮不可点，并说明原因；机器人列成不参与', async () => {
  let members = [{ id: 'me', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'bot', nickname: '小助手', is_bot: true }];
  let app = boot({ members, respond: refreshing(null) });
  app.open();
  await flush();
  let dom = app.draw();
  assert.equal(withClass(dom, 'primary')[0].disabled, true);
  assert.match(textOf(dom), /还差 1 人/);
  assert.match(textOf(dom), /不参与（机器人）：小助手/);

  members = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(id => ({ id, nickname: id }));
  app = boot({ members, respond: refreshing(null) });
  app.open();
  await flush();
  dom = app.draw();
  assert.equal(withClass(dom, 'primary')[0].disabled, true);
  assert.match(textOf(dom), /最多够 6 个人玩/);
});

test('不是只言片语房间（dixit=false）不出面板；建房时只有选了「只言片语」才登记房间', async () => {
  let app = boot({ members: MEMBERS, respond: () => ({ dixit: false }) });
  app.open();
  await flush();
  app.tick();
  await flush();
  assert.equal(app.draw(), null);

  // 基座的顺序是先打开会话（conv-opened），再发 room-created
  app = boot({ members: MEMBERS, respond: (path, opts) => (isPost(opts) ? { ok: true } : { dixit: true, game: null }) });
  app.open();
  await flush();
  app.createRoom('undercover');
  await flush();
  assert.equal(app.calls.filter(c => c.path === API + '/rooms').length, 0, '别的插件的模式不该登记');
  app.createRoom('dixit');
  await flush();
  const rooms = app.calls.filter(c => c.path === API + '/rooms');
  assert.equal(rooms.length, 1);
  assert.equal(json(rooms[0].opts.body), json({ conv_id: CONV }));
  assert.notEqual(app.draw(), null, '登记完面板就出来');
  assert.match(textOf(app.body), /还没有对局/);
});

test('点「开始游戏」：玩家是群里的真人成员（不带机器人），点的人是讲者，看得到 10 张手牌', async () => {
  const members = MEMBERS.concat([{ id: 'bot', nickname: '小助手', is_bot: true }]);
  const app = boot({ members, respond: (path, opts) => (isPost(opts) ? { game: game() } : { dixit: true, game: null }) });
  app.open();
  await flush();
  withClass(app.draw(), 'primary')[0].click();
  await flush();
  const start = app.calls.find(c => c.path === API + '/games' && isPost(c.opts));
  assert.equal(json(start.opts.body), json({
    conv_id: CONV, players: [{ id: 'me', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'c', nickname: '丙' }],
  }));
  const dom = app.draw();
  assert.match(textOf(withClass(dom, 'dx-tag')[0]), /第 1 轮 · 讲者出牌/);
  assert.equal(withClass(dom, 'dx-hand-card').length, 10);
  assert.match(textOf(dom), /你是讲者/);
  assert.deepEqual(app.toasts, ['只言片语开局！你是本轮讲者']);
});

test('讲者出牌：点一张手牌 → 在面板里写一句描述 → 出牌、记下描述、把描述发到群里（不用浏览器的 prompt）', async () => {
  const pickView = clue => game({ phase: 'pick', clue, pick_progress: '1/3', table: [{ pos: 1, card: 0, player_idx: -1 }] });
  const app = boot({
    members: MEMBERS,
    respond: (path, opts) => {
      if (path === GAMES + '/story') return { game: pickView('') };
      if (path === GAMES + '/clue') return { game: pickView('一轮明月') };
      return { dixit: true, game: game() };
    },
  });
  app.open();
  await flush();
  assert.equal(app.document.head.children.length, 1, '输入框的样式由插件自己注入');
  withClass(app.draw(), 'dx-hand-card')[0].click();
  let dom = app.draw();
  assert.equal(withClass(dom, 'picked').length, 1, '选中的那张标出来');
  const input = withClass(dom, 'dx-clue-input')[0];
  const ok = buttonTexts(dom, 'primary');
  assert.deepEqual(ok, ['打出这张牌']);
  const okButton = withClass(dom, 'primary')[0];
  assert.equal(okButton.disabled, true, '还没写描述时不能出牌');
  const form = [...dom.walk()].find(n => n.tagName === 'form');

  form.onsubmit({ preventDefault() {} }); // 空描述
  await flush();
  assert.deepEqual(app.toasts, ['描述不能为空']);
  assert.equal(app.calls.filter(c => isPost(c.opts)).length, 0, '描述不合规就不出牌');

  input.value = '一轮明月';
  input.oninput();
  assert.equal(okButton.disabled, false);
  form.onsubmit({ preventDefault() {} });
  await flush();
  const posts = app.calls.filter(c => isPost(c.opts));
  assert.deepEqual(posts.map(c => c.path.slice(GAMES.length)), ['/story', '/clue'], '先出牌，再记描述');
  assert.equal(json(posts[0].opts.body), json({ card: HAND[0] }));
  assert.equal(json(posts[1].opts.body), json({ clue: '一轮明月' }));
  assert.deepEqual(app.sent, ['🎴 我出了一张牌，描述是：「一轮明月」'], '描述走正常消息通道发到群里');
  dom = app.draw();
  assert.match(textOf(withClass(dom, 'dx-tag')[0]), /成员出牌/);
  assert.match(textOf(dom), /讲者的描述：「一轮明月」/);
  assert.equal(withClass(dom, 'dx-hand-card').length, 0, '出过牌以后手牌收起来');
  assert.equal(withClass(dom, 'dx-btn').filter(b => textOf(b) === '换一张').length, 0);
});

test('成员出牌：未出牌的人看得到手牌，点一张就出；桌上的牌是暗的；旁观的人只看', async () => {
  const picker = game({
    phase: 'pick', clue: '一轮明月', pick_progress: '1/3', table: [{ pos: 1, card: 0, player_idx: -1 }],
    me: { idx: 1, hand: [21, 22, 23], score: 0, is_story: false, played: false, voted: false },
  });
  let app = boot({ members: MEMBERS, respond: (path, opts) => (isPost(opts) ? { game: game({ phase: 'pick' }) } : { dixit: true, game: picker }) });
  app.open();
  await flush();
  let dom = app.draw();
  const cards = withClass(dom, 'dx-hand-card');
  assert.equal(cards.length, 3);
  const cell = withClass(dom, 'dx-cell')[0];
  assert.match(cell.innerHTML, /#1b1f2a/, '出牌阶段桌上画的是牌背');
  assert.doesNotMatch(cell.innerHTML, /<text[^>]*>\d/, '牌背上不该有牌号');
  cards[1].click();
  await flush();
  const pick = app.calls.find(c => c.path === GAMES + '/pick');
  assert.equal(json(pick.opts.body), json({ card: 22 }));
  assert.deepEqual(app.sent, [], '出牌不往群里发消息');

  // 讲者：等其他人；出过牌的人：等其他人；旁观的人：观战中，都没有手牌
  const waiting = [
    game({ phase: 'pick', clue: '一轮明月', pick_progress: '2/3', table: [{ pos: 1, card: 0 }, { pos: 2, card: 0 }] }),
    game({
      phase: 'pick', clue: '一轮明月', pick_progress: '2/3', table: [{ pos: 1, card: 0 }, { pos: 2, card: 0 }],
      me: { idx: 1, hand: [21, 22], score: 0, is_story: false, played: true, voted: false },
    }),
    game({ phase: 'pick', clue: '一轮明月', pick_progress: '2/3', table: [{ pos: 1, card: 0 }, { pos: 2, card: 0 }], me: {} }),
  ];
  const expects = [/等其他人从手牌里/, /你已出牌/, /观战中/];
  for (let i = 0; i < waiting.length; i++) {
    app = boot({ members: MEMBERS, respond: refreshing(waiting[i]) });
    app.open();
    await flush();
    dom = app.draw();
    assert.equal(withClass(dom, 'dx-hand-card').length, 0);
    assert.equal(withClass(dom, 'dx-cell').length, 2);
    assert.match(textOf(dom), expects[i]);
  }
});

test('投票：桌上的牌能点，自己出的那张标出来、不能投；投票不往群里发消息', async () => {
  const voting = game({
    phase: 'vote', clue: '一轮明月', vote_progress: '0/2',
    table: [{ pos: 1, card: 41, player_idx: -1 }, { pos: 2, card: 42, player_idx: -1, mine: true }, { pos: 3, card: 43, player_idx: -1 }],
    me: { idx: 1, hand: [], score: 0, is_story: false, played: true, voted: false },
  });
  const app = boot({ members: MEMBERS, respond: (path, opts) => (isPost(opts) ? { game: game({ phase: 'vote', vote_progress: '1/2' }) } : { dixit: true, game: voting }) });
  app.open();
  await flush();
  let dom = app.draw();
  const votable = withClass(dom, 'votable');
  assert.equal(votable.length, 2, '自己出的那张不可投');
  const mine = withClass(dom, 'mine')[0];
  assert.match(textOf(mine), /你出的/);
  assert.equal(mine.onclick, undefined);
  assert.match(textOf(dom), /哪一张是讲者的牌/);
  votable[0].click();
  await flush();
  const vote = app.calls.find(c => c.path === GAMES + '/vote');
  assert.equal(json(vote.opts.body), json({ pos: 1 }));
  assert.deepEqual(app.sent, [], '票没亮之前不往群里说投给了谁');

  // 投过票 / 讲者：桌面上的牌不能点
  for (const view of [
    game({ phase: 'vote', table: [{ pos: 1, card: 41 }, { pos: 2, card: 42 }, { pos: 3, card: 43 }], me: { idx: 1, hand: [], is_story: false, played: true, voted: true } }),
    game({ phase: 'vote', table: [{ pos: 1, card: 41, mine: true }, { pos: 2, card: 42 }, { pos: 3, card: 43 }] }),
  ]) {
    const other = boot({ members: MEMBERS, respond: refreshing(view) });
    other.open();
    await flush();
    assert.equal(withClass(other.draw(), 'votable').length, 0);
  }
});

test('结算：看得出每张牌是谁出的、这回合的得分，点「下一轮」进入下一轮', async () => {
  const reveal = game({
    phase: 'reveal', clue: '一轮明月', last_result: '讲者卡：第 1 张。全员猜中——众人各 +2。',
    table: [{ pos: 1, card: 41, player_idx: 0, nickname: '甲' }, { pos: 2, card: 42, player_idx: 1, nickname: '乙' }, { pos: 3, card: 43, player_idx: 2, nickname: '丙' }],
    me: { idx: 0, hand: HAND.slice(), score: 0, is_story: true, played: true, voted: false },
  });
  const app = boot({
    members: MEMBERS,
    respond: (path, opts) => (isPost(opts) ? { game: game({ round: 2 }) } : { dixit: true, game: reveal }),
  });
  app.open();
  await flush();
  let dom = app.draw();
  assert.match(textOf(dom), /全员猜中/);
  assert.equal(withClass(dom, 'dx-who').map(textOf).join(','), '甲,乙,丙');
  assert.deepEqual(buttonTexts(dom, 'primary'), ['下一轮']);
  assert.deepEqual(withClass(dom, 'dx-btn-row')[0].children.map(textOf), ['下一轮', '结束本局'], '结算以后「下一轮」和「结束本局」并排');
  withClass(dom, 'primary')[0].click();
  await flush();
  assert.ok(app.calls.some(c => c.path === GAMES + '/next' && isPost(c.opts)));
  dom = app.draw();
  assert.match(textOf(withClass(dom, 'dx-tag')[0]), /第 2 轮/);
});

test('群成员以接口返回的为准：基座手里的会话信息是旧的，开局面板和开局名单也跟着接口走', async () => {
  const serverMembers = [{ id: 'me', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'new', nickname: '新来的' }];
  // 基座手里的会话信息还是两个人（有一个人刚进群），接口说已经有三个：按钮可以点，名单里有新来的
  let app = boot({
    members: MEMBERS.slice(0, 2),
    respond: (path, opts) => (isPost(opts) ? { game: game() } : { dixit: true, game: null, members: serverMembers }),
  });
  app.open();
  await flush();
  let dom = app.draw();
  assert.equal(withClass(dom, 'primary')[0].disabled, false);
  assert.match(textOf(dom), /新来的/);
  withClass(dom, 'primary')[0].click();
  await flush();
  const start = app.calls.find(c => c.path === API + '/games' && isPost(c.opts));
  assert.equal(json(start.opts.body.players), json(serverMembers), '开局名单是接口返回的成员');

  // 反过来：会话信息里还有一个已经退群的人，接口说只剩两个：按钮不可点
  app = boot({
    members: MEMBERS.slice(0, 2).concat([{ id: 'gone', nickname: '已经退群' }]),
    respond: () => ({ dixit: true, game: null, members: serverMembers.slice(0, 2) }),
  });
  app.open();
  await flush();
  dom = app.draw();
  assert.equal(withClass(dom, 'primary')[0].disabled, true);
  assert.doesNotMatch(textOf(dom), /已经退群/);
  assert.match(textOf(dom), /还差 1 人/);
});

test('在局的人随时可以点「结束本局」：先弹确认，确认后回到开局面板；旁观的人没有这个按钮', async () => {
  const endOf = dom => withClass(dom, 'dx-btn').filter(b => textOf(b) === '结束本局')[0];
  const app = boot({
    members: MEMBERS,
    respond: (path, opts) => {
      if (path === GAMES + '/end') return { game: null };
      return isPost(opts) ? { game: game() } : { dixit: true, game: game() };
    },
  });
  app.open();
  await flush();
  let dom = app.draw();
  assert.ok(endOf(dom), '讲者出牌阶段就有「结束本局」');
  endOf(dom).click();
  assert.equal(app.confirms.length, 1, '点了先弹确认');
  assert.equal(app.confirms[0].title, '结束本局');
  assert.equal(app.confirms[0].danger, true);
  assert.equal(app.calls.filter(c => c.path === GAMES + '/end').length, 0, '还没确认，不发请求');
  app.confirms[0].onOk();
  await flush();
  const posts = app.calls.filter(c => c.path === GAMES + '/end');
  assert.equal(posts.length, 1);
  assert.equal(json(posts[0].opts.body), '{}');
  dom = app.draw();
  assert.match(textOf(dom), /还没有对局/);
  assert.deepEqual(buttonTexts(dom, 'primary'), ['开始游戏'], '回到开局面板，可以重新开局');
  assert.equal(endOf(dom), undefined);

  // 开局时不在群里的人（旁观）：没有「结束本局」
  const spectate = game({ me: {} });
  const other = boot({ members: MEMBERS, respond: () => ({ dixit: true, game: spectate }) });
  other.open();
  await flush();
  assert.equal(endOf(other.draw()), undefined);
  assert.match(textOf(other.draw()), /观战中/);
});

test('写到一半的描述，面板重画（轮询拿到新状态）时不丢', async () => {
  let view = game();
  const app = boot({ members: MEMBERS, respond: (path, opts) => (isPost(opts) ? { game: view } : { dixit: true, game: view }) });
  app.open();
  await flush();
  withClass(app.draw(), 'dx-hand-card')[2].click();
  let input = withClass(app.draw(), 'dx-clue-input')[0];
  input.value = '月';
  input.oninput();
  view = game({ players: [game().players[0], { id: 'b', nickname: '乙', score: 1, is_story: false }, game().players[2]] });
  app.tick();
  await flush();
  const dom = app.draw();
  input = withClass(dom, 'dx-clue-input')[0];
  assert.equal(input.value, '月');
  assert.equal(withClass(dom, 'picked').length, 1);
  // 换一张：清掉选中的牌和描述
  withClass(dom, 'dx-btn').filter(b => textOf(b) === '换一张')[0].click();
  const again = app.draw();
  assert.equal(withClass(again, 'dx-hand-card').length, 10);
  assert.equal(withClass(again, 'dx-clue-input').length, 0);
});
