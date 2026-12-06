'use strict';
// 谁是卧底前端脚本的单元测试：把脚本放进一个只有假 CNGP 和极简假 DOM 的沙箱里跑，
// 看它在各种接口返回下画出什么面板。跑法：node --test plugins/undercover/web/undercover.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const SCRIPT = fs.readFileSync(__dirname + '/undercover.js', 'utf8');
const API = '/api/plugins/undercover';
const CONV = 'room-1';

// 极简假 DOM：供插件在沙箱里渲染面板
function node(tag) {
  return {
    tagName: tag, children: [], className: '', textContent: '', style: {}, disabled: false, type: '', id: '', dataset: {},
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren() { this.children = []; },
    click() { if (!this.disabled && this.onclick) this.onclick(); },
    *walk() { for (const c of this.children) { yield c; yield* c.walk(); } },
  };
}
const textOf = n => n.textContent + n.children.map(textOf).join('');
const withClass = (root, cls) => [...root.walk()].filter(n => n.className.split(/\s+/).includes(cls));
const buttonTexts = (root, cls) => withClass(root, cls).filter(n => n.tagName === 'button').map(textOf);
// 沙箱里造出来的对象原型不一样，比对内容走 JSON
const json = value => JSON.stringify(value);
const flush = () => new Promise(resolve => setImmediate(resolve));

// 起一个沙箱。respond(path, opts) 决定接口回什么；members 是群成员（is_bot 的不参与）；
// noSecureBlock 模拟太旧的基座（门面上没有伪装块）
function boot({ members, respond, noSecureBlock }) {
  const calls = [];
  const events = {};
  const toasts = [];
  const secure = [];
  const confirms = [];
  let panel = null;
  let interval = null;
  const body = node('div');
  const CNGP = {
    roomMode: () => {},
    on: (name, fn) => { events[name] = fn; },
    context: () => ({ me: { id: 'me' }, conv: { id: CONV, kind: 1, members } }),
    toast: msg => toasts.push(msg),
    api: async (path, opts) => { calls.push({ path, opts }); return respond(path, opts); },
    // 伪装块：记下每次的参数，返回一个节点（它长什么样由基座决定，这里不管）
    secureBlock: (text, opts) => {
      const n = node('div');
      n.className = 'msg-ai covered ' + (opts.className || '');
      n.dataset = { msgKey: opts.key, nickname: opts.tag };
      secure.push({ text, opts, node: n });
      return n;
    },
    // 确认弹窗：只记下参数，由测试决定什么时候点确定
    confirm: opts => confirms.push(opts),
    drawer: {
      setPanel: spec => { panel = spec; },
      refresh: () => { if (panel) { body.replaceChildren(); panel.render(body); } },
    },
  };
  if (noSecureBlock) delete CNGP.secureBlock;
  vm.runInNewContext(SCRIPT, {
    window: {}, CNGP, document: { createElement: node },
    setInterval: fn => { interval = fn; return 1; }, clearInterval: () => { interval = null; },
  });
  return {
    calls, toasts, body, secure, confirms,
    open: () => { events['conv-opened']({ id: CONV, conv: { id: CONV, kind: 1 } }); },
    createRoom: mode => { events['room-created']({ mode, conv: { id: CONV } }); },
    tick: () => interval && interval(),
    panel: () => panel,
    draw: () => { if (!panel) return null; body.replaceChildren(); panel.render(body); return body; },
  };
}

const MEMBERS = [
  { id: 'me', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'c', nickname: '丙' },
];
function game(extra) {
  return Object.assign({
    conv_id: CONV, phase: 'describe', round: 1, me: '苹果', alive: 3, described: 0, voted: 0, voted_count: 0,
    winner: '', last_event: '第 1 轮描述开始',
    players: [
      { id: 'me', nickname: '甲', alive: true, described: false, is_under: false, my_word: '苹果' },
      { id: 'b', nickname: '乙', alive: true, described: false, is_under: false },
      { id: 'c', nickname: '丙', alive: true, described: false, is_under: false },
    ],
  }, extra);
}
// 根接口带 uc；操作接口只有 game。两者返回的 game 可以不一样
const isPost = opts => !!(opts && 'body' in opts); // 请求体可能是空的 {}，不能拿真假来判断
function apiReplies(refreshGame, actionGame) {
  return (path, opts) => {
    if (isPost(opts)) return { game: actionGame || refreshGame };
    assert.equal(path, API + '?conv=' + CONV, '面板刷新应该走根接口（带 uc 的那个）');
    return { uc: true, game: refreshGame };
  };
}

test('房间登记了、还没开局：面板出来，显示「还没有对局」和「开始游戏」', async () => {
  const app = boot({ members: MEMBERS, respond: apiReplies(null) });
  app.open();
  await flush();
  assert.equal(app.panel() && app.panel().title, '谁是卧底');
  const dom = app.draw();
  assert.match(textOf(withClass(dom, 'dx-tag')[0]), /未开始/);
  assert.match(textOf(dom), /还没有对局/);
  assert.deepEqual(buttonTexts(dom, 'primary'), ['开始游戏']);
  assert.equal(withClass(dom, 'primary')[0].disabled, false);
  assert.match(textOf(dom), /甲（我）/);
});

test('真人不够 3 个：按钮不可点，并说差几个人；机器人列成不参与', async () => {
  const app = boot({
    members: [{ id: 'me', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'bot', nickname: '小助手', is_bot: true }],
    respond: apiReplies(null),
  });
  app.open();
  await flush();
  const dom = app.draw();
  const btn = withClass(dom, 'primary')[0];
  assert.equal(textOf(btn), '开始游戏');
  assert.equal(btn.disabled, true);
  assert.match(textOf(dom), /还差 1 人/);
  assert.match(textOf(dom), /不参与（机器人）：小助手/);
});

test('不是谁是卧底房间（uc=false）：不出面板', async () => {
  const app = boot({ members: MEMBERS, respond: () => ({ uc: false }) });
  app.open();
  await flush();
  app.tick();
  await flush();
  assert.equal(app.panel(), null);
});

test('建房：只有选了「谁是卧底」才登记房间，登记完面板就出来', async () => {
  const app = boot({ members: MEMBERS, respond: apiReplies(null) });
  app.open();
  await flush();
  app.createRoom('turtle-soup');
  await flush();
  assert.equal(json(app.calls.filter(c => c.path === API + '/rooms')), '[]', '别的插件的模式不该登记');
  app.createRoom('undercover');
  await flush();
  const rooms = app.calls.filter(c => c.path === API + '/rooms');
  assert.equal(rooms.length, 1);
  assert.equal(json(rooms[0].opts.body), json({ conv_id: CONV }));
  assert.equal(app.panel() && app.panel().title, '谁是卧底');
});

test('点「开始游戏」：玩家是群里的真人成员（不带机器人），画出来的就是返回里的 game', async () => {
  const members = MEMBERS.concat([{ id: 'bot', nickname: '小助手', is_bot: true }]);
  const app = boot({ members, respond: apiReplies(null, game()) });
  app.open();
  await flush();
  withClass(app.draw(), 'primary')[0].click();
  await flush();
  const start = app.calls.find(c => c.path === API + '/games' && c.opts && c.opts.body);
  assert.equal(json(start.opts.body), json({
    conv_id: CONV, players: [{ id: 'me', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'c', nickname: '丙' }],
  }));
  const dom = app.draw();
  assert.match(textOf(withClass(dom, 'dx-tag')[0]), /第 1 轮 · 描述阶段/);
  assert.equal(withClass(dom, 'uc-word')[0], app.secure[app.secure.length - 1].node, '词语节点是伪装块');
  assert.deepEqual(buttonTexts(dom, 'primary'), ['我说完了']);
  assert.deepEqual(app.toasts, ['谁是卧底开局！']);
});

test('词语只经 CNGP.secureBlock 交给基座：面板里没有明文的词节点，重画时 key 不变', async () => {
  let view = game();
  const app = boot({ members: MEMBERS, respond: (path, opts) => ({ uc: true, game: view }) });
  app.open();
  await flush();
  const dom = app.draw();
  const last = () => app.secure[app.secure.length - 1];
  assert.equal(withClass(dom, 'uc-word').length, 1);
  assert.equal(withClass(dom, 'uc-word')[0], last().node, '面板上的词语节点就是 secureBlock 返回的那个');
  assert.equal(last().text, '苹果');
  assert.equal(last().opts.tag, '暗词');
  assert.equal(last().opts.key, 'uc-word-' + CONV + '-me');
  assert.equal(last().opts.className, 'uc-word');
  assert.match(textOf(dom), /显示成密文时悬停查看/);
  // 除了交给 secureBlock 的文字，面板里没有任何节点写着这个词
  assert.equal([...dom.walk()].filter(n => n.textContent.includes('苹果')).length, 0);
  view = game({ described: 1 });
  app.tick(); // 轮询拿到新状态，重画
  await flush();
  assert.equal(app.secure.length, 2);
  assert.equal(new Set(app.secure.map(s => s.opts.key)).size, 1, '同一个会话里 key 不变');
  // 分出胜负以后伪装块变灰（uc-word over）
  const over = boot({ members: MEMBERS, respond: apiReplies(game({ phase: 'result', winner: 'civ' })) });
  over.open();
  await flush();
  over.draw();
  assert.equal(over.secure[0].opts.className, 'uc-word over');
  // 基座太旧、门面上没有伪装块：不退回明文
  const old = boot({ members: MEMBERS, respond: apiReplies(game()), noSecureBlock: true });
  old.open();
  await flush();
  const oldDom = old.draw();
  assert.equal(withClass(oldDom, 'uc-word').length, 0);
  assert.doesNotMatch(textOf(oldDom), /苹果/);
  assert.match(textOf(oldDom), /词语暂不显示/);
});

test('刷新拿到的和操作拿到的都是取 game 来画：两种返回先后到达，面板都画得出来', async () => {
  // 原来的问题：刷新存的是 d.game，渲染却读 view.game，操作又存整个 d —— 三处对不上，渲染时抛出 TypeError
  const app = boot({ members: MEMBERS, respond: apiReplies(game(), game({ described: 1 })) });
  app.open();
  await flush();
  assert.match(textOf(app.draw()), /第 1 轮 · 描述阶段/, '刷新之后要画得出来');
  withClass(app.draw(), 'primary')[0].click(); // 我说完了
  await flush();
  assert.match(textOf(app.draw()), /描述进度 1\/3/, '操作之后要画得出来');
  app.tick(); // 再轮询一次
  await flush();
  assert.match(textOf(app.draw()), /第 1 轮 · 描述阶段/, '轮询之后还要画得出来');
});

test('操作按钮只给在局里、没出局的人；投完票「投他」就没了，进度照 voted_count 显示', async () => {
  const voteView = extra => game(Object.assign({ phase: 'vote' }, extra));
  const spectate = voteView({});
  spectate.players = spectate.players.filter(p => p.id !== 'me');
  spectate.me = '';
  let app = boot({ members: MEMBERS, respond: apiReplies(spectate) });
  app.open();
  await flush();
  let dom = app.draw();
  assert.equal(withClass(dom, 'uc-word').length, 0, '旁观的人没有词语，也就没有伪装块');
  assert.equal(app.secure.length, 0);
  assert.match(textOf(dom), /观战中，没有词语/);
  assert.deepEqual(buttonTexts(dom, 'dx-btn'), [], '旁观的人不该有「投他」和「结束本局」');

  // 在局的人：只有其他存活玩家那一行有「投他」；在局的人还有「结束本局」
  const oneDead = voteView({ voted_count: 1, alive: 2 });
  oneDead.players[2].alive = false;
  app = boot({ members: MEMBERS, respond: apiReplies(oneDead) });
  app.open();
  await flush();
  dom = app.draw();
  assert.deepEqual(buttonTexts(dom, 'dx-btn'), ['投他', '结束本局']);
  assert.match(textOf(dom), /已投 1\/2/);

  // 投完票：「投他」没了，「结束本局」还在
  app = boot({ members: MEMBERS, respond: apiReplies(voteView({ voted: 1, voted_count: 1 })) });
  app.open();
  await flush();
  dom = app.draw();
  assert.deepEqual(buttonTexts(dom, 'dx-btn'), ['结束本局']);
  assert.match(textOf(dom), /你已投票/);

  // 已出局的人也算在局的人：还能点「结束本局」，但没有「投他」
  const iAmDead = voteView({});
  iAmDead.players[0].alive = false;
  iAmDead.alive = 2;
  app = boot({ members: MEMBERS, respond: apiReplies(iAmDead) });
  app.open();
  await flush();
  assert.deepEqual(buttonTexts(app.draw(), 'dx-btn'), ['结束本局']);
});

test('一局进行中点「结束本局」：先弹确认，确认后才结束，面板回到开局面板', async () => {
  const app = boot({
    members: MEMBERS,
    respond: (path, opts) => (path.endsWith('/end') ? { game: null } : apiReplies(game())(path, opts)),
  });
  app.open();
  await flush();
  const endButtonOf = dom => withClass(dom, 'dx-btn').filter(b => textOf(b) === '结束本局')[0];
  endButtonOf(app.draw()).click();
  assert.equal(app.confirms.length, 1, '点了先弹确认');
  assert.equal(app.confirms[0].title, '结束本局');
  assert.equal(app.confirms[0].danger, true);
  assert.match(app.confirms[0].body, /重新开局/);
  assert.equal(app.calls.filter(c => c.path.endsWith('/end')).length, 0, '还没确认，不发请求');
  assert.match(textOf(app.draw()), /第 1 轮 · 描述阶段/, '还没确认，对局还在');
  app.confirms[0].onOk();
  await flush();
  const posts = app.calls.filter(c => c.path === API + '/games/' + CONV + '/end');
  assert.equal(posts.length, 1);
  assert.equal(json(posts[0].opts.body), '{}');
  const dom = app.draw();
  assert.match(textOf(dom), /还没有对局/);
  assert.deepEqual(buttonTexts(dom, 'primary'), ['开始游戏'], '回到开局面板，可以按群里的现有成员重新开局');
  assert.equal(endButtonOf(dom), undefined);
  // 被拒时（比如别人已经结束了）：原因显示出来，面板对一次最新的状态
  const refused = boot({
    members: MEMBERS,
    respond: (path, opts) => {
      if (path.endsWith('/end')) throw new Error('本房间还没有开始谁是卧底');
      return apiReplies(game())(path, opts);
    },
  });
  refused.open();
  await flush();
  endButtonOf(refused.draw()).click();
  refused.confirms[0].onOk();
  await flush();
  assert.deepEqual(refused.toasts, ['本房间还没有开始谁是卧底']);
});

test('结束以后出「再来一局」，点下去重新开局', async () => {
  const app = boot({ members: MEMBERS, respond: apiReplies(game({ phase: 'result', winner: 'civ' })) });
  app.open();
  await flush();
  const dom = app.draw();
  assert.match(textOf(dom), /平民胜利/);
  assert.deepEqual(buttonTexts(dom, 'primary'), ['再来一局']);
  assert.deepEqual(buttonTexts(dom, 'dx-btn'), ['再来一局'], '分出胜负以后没有「结束本局」，只有「再来一局」');
  withClass(dom, 'primary')[0].click();
  await flush();
  assert.ok(app.calls.some(c => c.path === API + '/games' && c.opts && c.opts.body));
});

test('群成员以接口返回的为准：基座手里的会话信息是旧的，开局面板和开局名单也跟着接口走', async () => {
  const serverMembers = [{ id: 'me', nickname: '甲' }, { id: 'b', nickname: '乙' }, { id: 'new', nickname: '新来的' }];
  // 基座手里的会话信息还是两个人（有一个人刚进群），接口说已经有三个：按钮可以点，名单里有新来的
  let app = boot({
    members: MEMBERS.slice(0, 2),
    respond: (path, opts) => (isPost(opts) ? { game: game() } : { uc: true, game: null, members: serverMembers }),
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
    respond: (path, opts) => (isPost(opts) ? { game: game() } : { uc: true, game: null, members: serverMembers.slice(0, 2) }),
  });
  app.open();
  await flush();
  dom = app.draw();
  assert.equal(withClass(dom, 'primary')[0].disabled, true);
  assert.doesNotMatch(textOf(dom), /已经退群/);
  assert.match(textOf(dom), /还差 1 人/);
});

test('晚到的旧轮询结果不会把操作结果盖回去', async () => {
  let hang = false;
  const pending = [];
  const app = boot({
    members: MEMBERS,
    respond: (path, opts) => {
      if (isPost(opts)) return { game: game({ described: 1 }) };
      if (!hang) return { uc: true, game: game() };
      return new Promise(resolve => { pending.push(() => resolve({ uc: true, game: game() })); });
    },
  });
  app.open();
  await flush();
  assert.match(textOf(app.draw()), /描述进度 0\/3/);
  hang = true;
  app.tick(); // 这次轮询挂在路上
  await flush();
  withClass(app.draw(), 'primary')[0].click(); // 我说完了，操作的结果先到
  await flush();
  assert.match(textOf(app.draw()), /描述进度 1\/3/);
  assert.equal(pending.length, 1);
  pending[0](); // 旧的轮询结果这才到
  await flush();
  assert.match(textOf(app.draw()), /描述进度 1\/3/, '旧结果不能把操作结果盖回去');
});
