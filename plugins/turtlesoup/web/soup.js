// 海龟汤插件前端：群聊内嵌游戏面板 + 主持人快捷回复。
// 伪装约定：谜底只出现在主持人本机的面板里；快捷按钮只对主持人渲染；
// 开局/揭晓走普通消息通道（与普通聊天相同的密文/圆孔/通知伪装）。
(function () {
  if (window.__tsLoaded) return;
  window.__tsLoaded = true;
  // 降级守卫：基座过旧（无 CNGP 门面或缺成员）时静默退出，不影响普通聊天
  if (!window.CNGP || !CNGP.actions || !CNGP.drawer || !CNGP.api || !CNGP.send) return;
  const API = '/api/plugins/turtle-soup';
  const VERDICTS = ['是', '不是', '是也不是', '无关'];
  const gs = { conv: null, game: null, stats: null, timer: null };

  // 注册群聊创建模式（新建对话时可选：普通对话 / 海龟汤对话）
  CNGP.roomMode({ id: 'turtle-soup', label: '海龟汤' });

  // ---- 样式 ----
  // 面板的骨架用基座样式表里的 cx-soup-*（设计稿同一套），这里只放基座没有的：
  // 颜色和字号一律跟着基座的 CSS 变量走，不写死（字号五档见基座 global.css 的 --cngp-fs-*）。
  const style = document.createElement('style');
  style.textContent = `
/* 面板里的按钮（基座 cx-soup 没有的部分）；按钮上的字是可点击文字，跟界面档 14 */
.ts-btn { padding: 6px 14px; border-radius: 10px; font-size: var(--cngp-fs-ui); border: 1px solid var(--cngp-line-strong);
  color: var(--cngp-t1); background: transparent; cursor: pointer; }
.ts-btn.primary { background: var(--cngp-t1); color: var(--cngp-n1); border-color: var(--cngp-t1); font-weight: 600; }
.ts-btn.primary:hover { opacity: 0.85; }
.ts-btn:hover { background: rgba(255, 255, 255, 0.08); }
.ts-row { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
/* 面板底部动作条：薄一点，不抢谜面的戏 */
.cx-plugin-body .ts-actions { display: flex; gap: 8px; flex-wrap: wrap; }
/* 待回答一行的裁决按钮：四个，手机上换行排开不溢出；同样是可点击文字，14 档 */
.cx-plugin-body .cx-soup-q-btns { flex-wrap: wrap; }
.cx-plugin-body .cx-soup-q-btns .ts-verdict { padding: 4px 12px; border-radius: 9px; font-size: var(--cngp-fs-ui);
  border: 1px solid var(--cngp-line-strong); color: var(--cngp-t2); background: transparent; cursor: pointer; }
.cx-plugin-body .cx-soup-q-btns .ts-verdict:hover { color: var(--cngp-t1); background: rgba(255, 255, 255, 0.08); }
.cx-plugin-body .cx-soup-q-btns .ts-verdict:disabled { opacity: 0.5; cursor: default; }
/* 待回答里的原文用基座的伪装块（ts-q-secure 是它在这一行里的占位） */
.cx-plugin-body .ts-q-secure { flex: 1; min-width: 0; margin: 0; }
/* 圆孔的用法提示只在伪装真的盖着的时候才有意义：伪装块没盖住（没开最高档）就不显示，开关一变它跟着走 */
.cx-plugin-body .cx-secure:not(.is-covered) + .cx-soup-hint { display: none; }
/* 面板顶上的一行状态（进行中 / 已揭晓） */
.cx-plugin-body .ts-phase { align-self: flex-start; margin: 0 0 2px; padding: 2px 10px; border-radius: 999px;
  font-size: var(--cngp-fs-caption); color: var(--cngp-t3); background: rgba(255, 255, 255, 0.07); }
/* 提问过的人那一行的次数 */
.cx-plugin-body .ts-ask-count { color: var(--cngp-t3); font-size: var(--cngp-fs-caption); }
/* 选本窗口里的故事本列表和上传表单 */
.ts-list { display: flex; flex-direction: column; gap: 8px; max-height: 300px; overflow-y: auto; margin: 10px 0; }
.ts-story { text-align: left; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--cngp-line);
  background: rgba(255, 255, 255, 0.04); }
.ts-story .r { color: var(--cngp-t1); font-size: var(--cngp-fs-ui); line-height: 1.6; }
.ts-story .m { margin-top: 6px; font-size: var(--cngp-fs-caption); color: var(--cngp-t3); display: flex; gap: 8px; align-items: center; }
.ts-story .m .pick { margin-left: auto; }
.ts-upform { border-top: 1px solid var(--cngp-line); margin-top: 12px; padding-top: 12px; display: flex; flex-direction: column; gap: 8px; }
.ts-upform textarea { width: 100%; min-height: 64px; resize: vertical; background: rgba(255, 255, 255, 0.04);
  color: var(--cngp-t1); border: 1px solid var(--cngp-line-strong); border-radius: 10px; padding: 8px 10px; }
.ts-upform .lbl { font-size: var(--cngp-fs-caption); color: var(--cngp-t3); }
`;
  document.head.appendChild(style);

  // ---- 工具 ----
  const ctx = () => CNGP.context();
  const curConv = () => { const c = ctx().conv; return c ? c.id : null; };
  function isSoupCandidate() { const c = ctx().conv; return c && c.kind === 1; }
  function amHost() { const c = ctx().conv; return c && c.creator_id === ctx().me.id; }
  function sendText(t, replyTo) { CNGP.send(t, { replyTo: replyTo || '' }); }

  // ---- 基座 hook：cngp:conv-opened（契约见 plugins/README.md） ----
  CNGP.on('conv-opened', detail => {
    clearInterval(gs.timer); gs.timer = null;
    tsOnConv(detail && detail.id);
  });

  function tsOnConv(id) {
    gs.conv = id; gs.game = null; gs.stats = null;
    if (!isSoupCandidate() || curConv() !== id) return;
    tsRefresh();
    gs.timer = setInterval(() => {
      if (isSoupCandidate() && curConv() === gs.conv) tsRefresh();
      else { clearInterval(gs.timer); gs.timer = null; }
    }, 15000);
  }

  async function tsRefresh() {
    if (!isSoupCandidate() || !curConv()) return;
    const requestedConv = curConv();
    let soup = false, g = null, stats = null;
    try {
      const d = await CNGP.api(API + '/games?conv_id=' + encodeURIComponent(requestedConv));
      soup = !!d.soup;
      g = d.game || null;
      stats = { questions: d.questions ?? 0, tally: d.tally ?? [], pending: d.pending ?? [], askers: d.askers ?? [] };
    } catch (e) { return; }
    if (curConv() !== requestedConv || gs.conv !== requestedConv) return;
    gs.game = g;
    gs.stats = stats;
    if (soup) {
      CNGP.drawer.setPanel({ title: '海龟汤', render: el => tsRenderInto(el) });
    }
    CNGP.actions.refresh();
  }

  // ---- 游戏面板 ----
  // 照设计稿（web-next 的 SoupDrawer.tsx）的样子：谜面、谜底、提问进度、待回答、提问过的人，底部是主持人动作。
  // 骨架用基座样式表里的 cx-soup-*；待回答的原文是聊天内容，用基座的伪装块盖住（最高档下是密文）。

  /** 一块 cx-soup-sec 小节，带标题（可选图标、可选右上角数字），挂进根节点。 */
  function tsSection(root, label, opts = {}) {
    const s = document.createElement('section'); s.className = 'cx-soup-sec';
    const head = document.createElement('div'); head.className = 'cx-soup-label';
    if (opts.icon) {
      const i = document.createElement('span'); i.setAttribute('aria-hidden', 'true'); i.textContent = opts.icon;
      head.appendChild(i);
    }
    const t = document.createElement('span'); t.textContent = label;
    head.appendChild(t);
    if (typeof opts.count === 'number') {
      const c = document.createElement('span'); c.className = 'cx-soup-count cngp-tabular'; c.textContent = String(opts.count);
      head.appendChild(c);
    }
    s.appendChild(head);
    root.appendChild(s);
    return s;
  }

  /** 触屏设备：伪装块的提示语按这个换（手机上是按一下短暂显示）。 */
  function isTouch() {
    try { return window.matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window; } catch (e) { return false; }
  }

  function tsRenderInto(el) {
    el.replaceChildren();
    const root = document.createElement('div');
    root.className = 'cx-soup';
    el.appendChild(root);
    const stats = gs.stats || { questions: 0, tally: [], pending: [], askers: [] };
    const ended = !!gs.game && gs.game.phase === 2;
    const tag = document.createElement('span'); tag.className = 'ts-phase';
    tag.textContent = ended ? '🍲 海龟汤 · 已揭晓' : '🍲 海龟汤 · 进行中';
    root.appendChild(tag);

    if (!gs.game) {
      const s = tsSection(root, '海龟汤', { icon: '🍲' });
      const p = document.createElement('p'); p.className = 'cx-soup-riddle';
      p.textContent = amHost()
        ? '选一个故事本开始游戏：系统会把谜面发到群里，只有你能看到谜底。'
        : '等待主持人选故事本开始游戏。';
      s.appendChild(p);
      if (amHost()) {
        const row = document.createElement('div'); row.className = 'ts-row';
        const b = document.createElement('button'); b.type = 'button'; b.className = 'ts-btn primary'; b.textContent = '选择故事本';
        b.onclick = () => tsOpenStoryPicker(curConv());
        row.appendChild(b);
        root.appendChild(row);
      }
      return;
    }

    // 谜面：本来就是公开的，不盖
    const riddleSec = tsSection(root, '谜面');
    const riddle = document.createElement('p'); riddle.className = 'cx-soup-riddle';
    riddle.textContent = gs.game.riddle;
    riddleSec.appendChild(riddle);

    // 谜底：进行中只有主持人拿得到（伪装块，跟随思考伪装开关）；揭晓以后全员可见、不再盖
    if (gs.game.answer) {
      const hostOnly = !ended;
      const ansSec = tsSection(root, hostOnly ? '谜底 · 仅主持人可见' : '谜底', hostOnly ? { icon: '🔒' } : {});
      if (hostOnly) {
        ansSec.appendChild(CNGP.secureBlock(gs.game.answer, {
          tag: '谜底', key: 'ts-ans-' + gs.game.story_id, className: 'cx-soup-answer ts-answer-block',
        }));
        const hint = document.createElement('div'); hint.className = 'cx-soup-hint';
        hint.textContent = isTouch() ? '按住谜底，圆孔里短暂显示原文' : '把鼠标移上去，用圆孔看原文';
        ansSec.appendChild(hint);
      } else {
        const a = document.createElement('p'); a.className = 'cx-soup-answer';
        a.textContent = gs.game.answer;
        ansSec.appendChild(a);
      }
    } else if (!ended) {
      const tip = document.createElement('p'); tip.className = 'cx-soup-tip';
      tip.textContent = '直接在群里提问，主持人会回复「是 / 不是 / 是也不是 / 无关」。';
      root.appendChild(tip);
    }

    // 提问进度：这一局问了几次，四种裁决各答了几次（揭晓以后冻结在最后一局上）
    const progSec = tsSection(root, '提问进度', { count: stats.questions });
    const tallyBox = document.createElement('div'); tallyBox.className = 'cx-soup-tally';
    const tally = stats.tally.length ? stats.tally : VERDICTS.map(v => ({ label: v, count: 0 }));
    for (const t of tally) {
      const item = document.createElement('span'); item.className = 'cx-soup-tally-item';
      const b = document.createElement('b'); b.textContent = t.label;
      const n = document.createElement('span'); n.className = 'cngp-tabular'; n.textContent = String(t.count ?? 0);
      item.append(b, n);
      tallyBox.appendChild(item);
    }
    progSec.appendChild(tallyBox);

    // 待回答：成员问了、主持人还没答的。原文用伪装块盖住（最高档下是密文，手机按一下短暂显示）；
    // 主持人这一行右边有四个裁决按钮，点了替主持人发一条引用着那条提问的回复
    const pendSec = tsSection(root, '待回答', { count: stats.pending.length });
    if (!stats.pending.length) {
      const none = document.createElement('p'); none.className = 'cx-soup-tip';
      none.textContent = ended ? '这一局的提问都答完了。' : '还没有等着的提问。成员在群里提问就会出现在这里。';
      pendSec.appendChild(none);
    }
    for (const q of stats.pending) {
      const row = document.createElement('div'); row.className = 'cx-soup-q';
      const line = document.createElement('div'); line.className = 'cx-soup-q-text';
      const name = document.createElement('b'); name.textContent = q.nickname;
      line.appendChild(name);
      line.appendChild(CNGP.secureBlock(q.text, { tag: q.nickname, key: 'ts-q-' + q.id, className: 'ts-q-secure' }));
      row.appendChild(line);
      if (gs.game.is_host && !ended) {
        const btns = document.createElement('div'); btns.className = 'cx-soup-q-btns';
        for (const v of VERDICTS) {
          const b = document.createElement('button'); b.type = 'button'; b.className = 'ts-verdict'; b.textContent = v;
          b.onclick = async () => {
            if (row.dataset.sent) return;
            row.dataset.sent = '1';
            for (const x of btns.children) x.disabled = true;
            if (!sendText(v, q.id)) {
              delete row.dataset.sent;
              for (const x of btns.children) x.disabled = false;
              return;
            }
            await tsRefresh();
          };
          btns.appendChild(b);
        }
        row.appendChild(btns);
      }
      pendSec.appendChild(row);
    }

    // 提问过的人：谁问过、各问几次（门面没有头像接口，只写名字）
    if (stats.askers.length) {
      const askSec = tsSection(root, '提问过的人', { count: stats.askers.length });
      const list = document.createElement('div'); list.className = 'cx-soup-players';
      for (const a of stats.askers) {
        const item = document.createElement('div'); item.className = 'cx-soup-player';
        const nm = document.createElement('span'); nm.className = 'cngp-ellipsis'; nm.textContent = a.nickname;
        const n = document.createElement('span'); n.className = 'ts-ask-count cngp-tabular'; n.textContent = '×' + a.count;
        item.append(nm, n);
        list.appendChild(item);
      }
      askSec.appendChild(list);
    }

    // 底部：主持人的动作（进行中揭晓、揭晓后再来一局）；再来一局是第一部分加的，这里照旧
    if (gs.game.is_host) {
      const actions = document.createElement('div'); actions.className = 'ts-actions';
      if (ended) {
        const again = document.createElement('button'); again.type = 'button'; again.className = 'ts-btn primary'; again.textContent = '再来一局';
        again.onclick = () => tsOpenStoryPicker(curConv());
        actions.appendChild(again);
      } else {
        const end = document.createElement('button'); end.type = 'button'; end.className = 'ts-btn'; end.textContent = '结束游戏并揭晓';
        end.onclick = async () => {
          end.disabled = true;
          try {
            const d = await CNGP.api(API + '/games/' + encodeURIComponent(curConv()) + '/end', { method: 'POST' });
            gs.game = d.game;
            sendText('谜底揭晓：' + gs.game.answer);
            await tsRefresh();
          } catch (e) { CNGP.toast(e.message); end.disabled = false; }
        };
        actions.appendChild(end);
        const tip = document.createElement('p'); tip.className = 'cx-soup-tip';
        tip.textContent = '对成员的消息悬停，用快捷按钮回复「是 / 不是 / 是也不是 / 无关」，回复会以引用的形式发到群里。';
        root.appendChild(tip);
      }
      root.appendChild(actions);
    }
  }

  // ---- 故事本选择 + 上传（主持人开局） ----
  function tsOpenStoryPicker(convID) {
    const { panel, close } = openPicker('选择海龟汤故事本');
    const list = document.createElement('div'); list.className = 'ts-list';
    const upload = document.createElement('div'); upload.className = 'ts-upform';
    const lbl1 = document.createElement('span'); lbl1.className = 'ts-upform lbl'; lbl1.textContent = '上传自己的故事本（谜底只有你能看到，别人可以拿它玩）';
    const riddle = document.createElement('textarea'); riddle.placeholder = '谜面（5–2000 字）';
    const answer = document.createElement('textarea'); answer.placeholder = '谜底（2–2000 字，仅保存，不公开）';
    const upBtn = document.createElement('button'); upBtn.type = 'button'; upBtn.className = 'ts-btn primary'; upBtn.textContent = '上传故事本';
    const status = document.createElement('span'); status.className = 'ts-upform lbl';

    upBtn.onclick = async () => {
      upBtn.disabled = true; status.textContent = '';
      try {
        await CNGP.api(API + '/stories', { body: { riddle: riddle.value.trim(), answer: answer.value.trim() } });
        CNGP.toast('故事本已上传');
        riddle.value = ''; answer.value = '';
        await fillList();
      } catch (e) { status.textContent = e.message; }
      upBtn.disabled = false;
    };

    async function fillList() {
      list.replaceChildren();
      const loading = document.createElement('div'); loading.className = 'ts-story'; loading.textContent = '加载中…';
      list.appendChild(loading);
      let stories = [];
      try { stories = (await CNGP.api(API + '/stories')).stories || []; }
      catch (e) { loading.textContent = '加载失败：' + e.message; return; }
      list.replaceChildren();
      if (!stories.length) { list.textContent = '暂无故事本'; return; }
      for (const s of stories) {
        const item = document.createElement('div'); item.className = 'ts-story';
        const r = document.createElement('div'); r.className = 'r'; r.textContent = s.riddle;
        const meta = document.createElement('div'); meta.className = 'm';
        const tag = document.createElement('span'); tag.textContent = s.system ? '内置' : (s.mine ? '我上传的' : '他人上传');
        const del = document.createElement('button'); del.type = 'button'; del.className = 'ts-btn'; del.textContent = '删除';
        del.onclick = async () => {
          try { await CNGP.api(API + '/stories/' + encodeURIComponent(s.id), { method: 'DELETE' }); await fillList(); }
          catch (e) { CNGP.toast(e.message); }
        };
        const pick = document.createElement('button'); pick.type = 'button'; pick.className = 'ts-btn primary pick'; pick.textContent = '用它开局';
        pick.onclick = async () => {
          pick.disabled = true;
          try {
            const d = await CNGP.api(API + '/games', { body: { conv_id: convID || curConv(), story_id: s.id } });
            gs.game = d.game;
            gs.stats = null; // 新的一局：上一局的统计作废，等刷新回来再画
            close();
            sendText('🍲 海龟汤开锅！谜面：\n' + d.game.riddle + '\n（主持人已拿到谜底，大家开始提问吧）');
            tsRefresh();
          } catch (e) { CNGP.toast(e.message); pick.disabled = false; }
        };
        meta.append(tag);
        if (s.mine) meta.append(del);
        meta.append(pick);
        item.append(r, meta);
        list.appendChild(item);
      }
    }
    fillList();
    upload.append(lbl1, riddle, answer, upBtn, status);
    panel.append(list, upload);
  }
  window.tsOpenStoryPicker = tsOpenStoryPicker;

  // 新建房间时选择了海龟汤模式：进入房间自动打开选本
  CNGP.on('room-created', detail => {
    if (detail && detail.mode === 'turtle-soup' && detail.conv) {
      CNGP.api(API + '/rooms', { body: { conv_id: detail.conv.id } })
        .then(() => { tsOnConv(detail.conv.id); tsRefresh(); })
        .catch(() => {});
      if (ctx().me && detail.conv.creator_id === ctx().me.id) tsOpenStoryPicker(detail.conv.id);
    }
  });

  // ---- 主持人快捷回复：在他人消息的操作条上注入 是/不是/是也不是/无关 ----
  // 快捷裁决：CNGP.actions 注册表——覆盖基座点赞/点踩能力，追加两个新裁决
  // （match 在按钮渲染时求值；游戏状态更新后调 CNGP.actions.refresh() 重建操作条）
  const tsThumbIcon = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" aria-hidden="true"><path d="M7 10v10H4a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2h3Zm0 0 4-7a2 2 0 0 1 2-1c1.1 0 2 .9 2 2v5h4a3 3 0 0 1 2.9 3.8l-1.7 6A3 3 0 0 1 17.3 21H7" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  const tsBothIcon = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6"/><path d="M12 3.5v17" stroke="currentColor" stroke-width="1.6"/></svg>';
  const tsIrrelevantIcon = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6"/><path d="M5.8 5.8l12.4 12.4" stroke="currentColor" stroke-width="1.6"/></svg>';
  function tsVerdictOk() {
    return isSoupCandidate() && gs.game && gs.game.phase === 1 && gs.game.is_host;
  }
  function tsSendVerdict(ctx2, label) {
    CNGP.send(label, { replyTo: ctx2.msgId });
  }
  CNGP.actions.register({ id: 'ts-verdict-up', placement: 'replace:vote-up', className: 'ts-quick',
    icon: tsThumbIcon, title: '是', match: () => tsVerdictOk(), onClick: c => tsSendVerdict(c, '是') });
  CNGP.actions.register({ id: 'ts-verdict-down', placement: 'replace:vote-down', className: 'ts-quick thumb-down',
    icon: tsThumbIcon, title: '不是', match: () => tsVerdictOk(), onClick: c => tsSendVerdict(c, '不是') });
  CNGP.actions.register({ id: 'ts-verdict-both', placement: 'append', className: 'ts-quick',
    icon: tsBothIcon, title: '是也不是', match: () => tsVerdictOk(), onClick: c => tsSendVerdict(c, '是也不是') });
  CNGP.actions.register({ id: 'ts-verdict-none', placement: 'append', className: 'ts-quick',
    icon: tsIrrelevantIcon, title: '无关', match: () => tsVerdictOk(), onClick: c => tsSendVerdict(c, '无关') });

})();
