'use strict';

/**
 * 「阅读」插件的前端（只依赖 window.CNGP 门面，契约见 plugins/README.md）。
 *
 * 玩法：每一本书是一个「对话方」（kind=speaker 的机器人账号）。启用插件后，详情页上
 * 「添加书目」建一本书；它出现在侧栏「机器人」分区里，和它聊天——每发一句，
 * 它把当前章节的下一段念出来（走基座的播放：思考中 → 已思考 → 逐字输出，最高档下是密文）。
 * 「下一章」「上一章」「目录」是翻章指令；其余任何话都是「往下读一段」。
 *
 * 章节正文来自你浏览器里登录着的番茄 / 晋江页面，由浏览器扩展读出来：
 * 聊天页这侧发 cngp-reader-request，扩展的 chat.js 转给后台，后台用 cngp-reader-response 回来
 * （扩展那一侧不改）。能不能连上看 html 上有没有 data-cngp-reader-bridge="ready"。
 *
 * 章节内容只放在页面内存里（不写 localStorage）；阅读进度（哪一章、第几段）存在插件
 * 自己的服务端存储里，换设备也能接着读。念出来的段落就是普通的聊天消息。
 */

(() => {
  const CNGP = window.CNGP;
  if (!CNGP || !CNGP.api || !CNGP.speakers) { window.__novelDegraded = true; return; }
  if (window.__cngpNovelReader) return;
  window.__cngpNovelReader = true;

  const PLUGIN = 'novel-reader';
  const API = '/api/plugins/novel-reader';

  // ---- 内存里的状态（刷新即重读；正文不落本机存储） ----

  /** speakerId → { id: 书 id, name, url, chapter: {url,title,text,paragraphs,fontURL}, index, saving } */
  const books = new Map();
  /** speakerId → 正在进行的那件事（同一本书一次只做一件事：读段落 / 翻章 / 连接） */
  const busy = new Map();
  /** speakerId → 排队的那句话（用户连着发时按先后一段一段念） */
  const queue = new Map();
  let bridgeAvailable = false;

  // ---- 扩展桥（协议照旧：cngp-reader-request / cngp-reader-response） ----

  const bridgePending = new Map();

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    if (event.data && event.data.channel === 'cngp-reader-ready') { bridgeAvailable = true; return; }
    if (!event.data || event.data.channel !== 'cngp-reader-response') return;
    bridgeAvailable = true;
    const pending = bridgePending.get(event.data.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    bridgePending.delete(event.data.id);
    pending.resolve(event.data.response);
  });

  const bridgeReady = () => document.documentElement.dataset.cngpReaderBridge === 'ready';

  function bridgeRequest(op, book, target) {
    return new Promise(resolve => {
      const id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random());
      const timer = setTimeout(() => {
        bridgePending.delete(id);
        resolve({ error: bridgeReady()
          ? '聊天页没有等到扩展的回复（桥接版本 ' + (document.documentElement.dataset.cngpReaderBridgeVersion || '未知') +
            '）；请重新加载扩展并刷新聊天页。'
          : '还没有连上浏览器扩展：先在插件详情页安装扩展，再到浏览器里打开这本书的章节页，然后点面板上的「连接 / 刷新」。' });
      }, bridgeAvailable ? 45000 : 2500);
      bridgePending.set(id, { resolve, timer });
      const chapterURL = book.chapter && book.chapter.url ? book.chapter.url : book.url;
      window.postMessage({ channel: 'cngp-reader-request', id, op, url: chapterURL, target: target || '',
        before: book.chapter && book.chapter.url ? { url: book.chapter.url, text: book.chapter.text } : null },
        location.origin);
    });
  }

  // ---- 来源 ----

  function sourceKind(raw) {
    if (!raw) return '';
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:') return '';
      if (url.hostname === 'fanqienovel.com' && /^\/(reader|page)\/\d+$/.test(url.pathname)) return 'fanqie';
      if ((url.hostname === 'www.jjwxc.net' || url.hostname === 'jjwxc.net') &&
          url.pathname === '/onebook.php' && /^\d+$/.test(url.searchParams.get('novelid') || '')) return 'jinjiang';
    } catch {}
    return '';
  }

  const sourceLabel = raw => (sourceKind(raw) === 'jinjiang' ? '晋江' : sourceKind(raw) === 'fanqie' ? '番茄' : raw ? '网页' : '未设置来源');

  // ---- 插件自己的存储（书与阅读进度） ----

  async function loadBooks() {
    let list = [];
    try {
      const d = await CNGP.api(API + '/models');
      list = d.models || [];
    } catch (e) { CNGP.toast(e && e.message ? e.message : '书目读不出来'); return; }
    let speakers = [];
    try { speakers = await CNGP.speakers.list(); } catch { speakers = []; }
    const byRef = new Map(list.map(m => [m.id, m]));
    const known = new Set();
    for (const sp of speakers) {
      const model = byRef.get(sp.ref);
      if (!model) continue; // 书被删了：对话方留着也没用
      known.add(sp.id);
      const cur = books.get(sp.id) || {};
      books.set(sp.id, {
        id: model.id, name: model.name, url: model.url || '',
        savedChapter: model.chapter_id || '', savedOffset: model.chapter_offset || 0,
        chapter: cur.chapter || null, index: cur.index || 0,
      });
    }
    for (const id of Array.from(books.keys())) if (!known.has(id)) books.delete(id);
  }

  const bookOfSpeaker = speakerId => books.get(speakerId) || null;

  function speakerOfConv(conv) {
    const peer = conv && conv.peer_id;
    if (!peer) return null;
    for (const [speakerId, book] of books) if (speakerId === peer) return speakerId;
    return null;
  }

  function saveProgress(book) {
    if (!book.chapter) return;
    // 按书的先后排队（翻章时一前一后两笔进度，后到的要盖住先到的）：接在上一笔后面发
    const body = { chapter_id: String(book.chapter.url || ''), offset: book.index };
    book.saving = Promise.resolve(book.saving)
      .then(() => CNGP.api(API + '/' + encodeURIComponent(book.id) + '/progress', { method: 'PUT', body }))
      .catch(() => {});
  }

  // ---- 念段落（经基座替对话方发出去；播放由基座负责） ----

  function say(speakerId, text, fontURL) {
    CNGP.textFont(fontURL || null);
    return CNGP.speakers.say(speakerId, [text]);
  }

  // ---- 章节 ----

  function paragraphsOf(text) {
    return String(text || '').split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  }

  /** 读一章（op：attach / refresh / next / previous / jump）。成功后记下章节和进度起点。 */
  async function loadChapter(speakerId, op, target) {
    const book = bookOfSpeaker(speakerId);
    if (!book) return { error: '这本书已经不在了' };
    const res = await bridgeRequest(op || 'attach', book, target);
    if (res && res.opened) return { opened: true, message: res.message };
    if (res && res.error) return res;
    if (!res || typeof res.text !== 'string' || res.text.length < 100) {
      return { error: sourceLabel(book.url) + '的标签页没有可显示的完整章节' };
    }
    if ((op === 'next' || op === 'previous') && book.chapter &&
        book.chapter.url === res.url && book.chapter.text === res.text) {
      return { error: '来源页面仍是当前章节，请检查来源标签页' };
    }
    const saved = book.savedChapter && book.savedChapter === res.url ? Number(book.savedOffset) || 0 : 0;
    book.chapter = { url: res.url, title: res.title || '', text: res.text, fontURL: res.fontURL || '', paragraphs: paragraphsOf(res.text) };
    book.index = Math.min(saved, book.chapter.paragraphs.length);
    saveProgress(book);
    CNGP.drawer.refresh();
    return { ok: true };
  }

  function noChapterHint(book) {
    return '还没有读到正文：' + (book.url
      ? '请在浏览器里打开这本书的章节页，然后点面板上的「连接 / 刷新」。'
      : '请先在插件详情页安装浏览器扩展，再给这本书填上来源链接（番茄或晋江的章节页）。');
  }

  /** 往下念一段；本章念完就提示翻章。返回是否说了话。 */
  async function speakNext(speakerId) {
    const book = bookOfSpeaker(speakerId);
    if (!book) return false;
    if (!book.chapter) {
      const res = await loadChapter(speakerId, 'attach');
      if (!res.ok) { await say(speakerId, res.error || noChapterHint(book)); return true; }
    }
    const ch = book.chapter;
    if (book.index >= ch.paragraphs.length) {
      await say(speakerId, '本章已读完，发送「下一章」继续');
      return true;
    }
    const paragraph = ch.paragraphs[book.index];
    book.index++;
    saveProgress(book);
    await say(speakerId, paragraph, ch.fontURL);
    CNGP.drawer.refresh();
    return true;
  }

  /** 翻章：念出新章节的第一段。 */
  async function turnChapter(speakerId, op, target) {
    const book = bookOfSpeaker(speakerId);
    if (!book) return false;
    const res = await loadChapter(speakerId, op, target);
    if (res.opened) { await say(speakerId, res.message); return true; }
    if (!res.ok) { await say(speakerId, res.error || '没有翻过去，请稍后再试'); return true; }
    return speakNext(speakerId);
  }

  /** 目录（bridge 的 catalog）。给面板的目录窗口用。 */
  async function fetchCatalog(speakerId) {
    const book = bookOfSpeaker(speakerId);
    if (!book) return { error: '这本书已经不在了' };
    const res = await bridgeRequest('catalog', book);
    if (res && res.opened) return { error: res.message };
    if (res && res.error) return res;
    if (!res || !Array.isArray(res.chapters) || !res.chapters.length) return { error: '来源页面没有可用目录' };
    return res;
  }

  // ---- 用户发了一句话（cngp:sent） ----

  function enqueue(speakerId, text) {
    const q = queue.get(speakerId) || [];
    q.push(text);
    queue.set(speakerId, q);
    if (busy.get(speakerId)) return;
    busy.set(speakerId, (async () => {
      try {
        while (true) {
          const next = queue.get(speakerId);
          if (!next || !next.length) break;
          const say0 = next.shift();
          const t = String(say0 || '').trim();
          if (/^(下一章|下章)$/.test(t)) await turnChapter(speakerId, 'next');
          else if (/^(上一章|上章)$/.test(t)) await turnChapter(speakerId, 'previous');
          else if (/^目录$/.test(t)) { openCatalog(speakerId); }
          else await speakNext(speakerId);
        }
      } catch (e) {
        try { await say(speakerId, (e && e.message) ? e.message : '没有念出来，请稍后再试'); } catch {}
      } finally {
        busy.delete(speakerId);
      }
    })());
  }

  window.addEventListener('cngp:sent', e => {
    const d = e.detail || {};
    const speakerId = speakerOfConv(d.conv);
    if (!speakerId) return;
    enqueue(speakerId, d.text);
  });

  // ---- 右侧面板 ----

  function row(label, value) {
    const el = document.createElement('div');
    el.className = 'novel-row';
    const l = document.createElement('span'); l.className = 'novel-row-label'; l.textContent = label;
    const v = document.createElement('span'); v.className = 'novel-row-value'; v.textContent = value;
    el.append(l, v);
    return el;
  }

  function openCatalog(speakerId) {
    const book = bookOfSpeaker(speakerId);
    if (!book) return;
    if (busy.get(speakerId)) { CNGP.toast('正在读取章节，请稍候'); return; }
    const picker = window.openPicker('目录 · ' + book.name);
    const note = document.createElement('p');
    note.className = 'novel-note';
    note.textContent = '正在读取来源网站目录…';
    picker.panel.appendChild(note);
    busy.set(speakerId, fetchCatalog(speakerId).then(res => {
      note.textContent = res && res.chapters ? '共 ' + res.chapters.length + ' 章' :
        (res && res.error) || '来源页面没有可用目录';
      if (!res || !res.chapters) return;
      const list = document.createElement('div');
      list.className = 'novel-catalog';
      for (const ch of res.chapters) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'novel-catalog-item';
        b.textContent = ch.title;
        b.title = ch.title;
        if (book.chapter && book.chapter.url === ch.url) b.classList.add('is-current');
        b.onclick = () => {
          if (busy.get(speakerId)) { CNGP.toast('正在读取，请稍候'); return; }
          picker.close();
          busy.set(speakerId, turnChapter(speakerId, 'jump', ch.url).finally(() => busy.delete(speakerId)));
        };
        list.appendChild(b);
      }
      picker.panel.appendChild(list);
    }).finally(() => busy.delete(speakerId)));
  }

  function renderPanel(el, speakerId) {
    const book = bookOfSpeaker(speakerId);
    el.classList.add('novel-panel');
    if (!book) {
      const p = document.createElement('p');
      p.className = 'novel-note';
      p.textContent = '正在读取书目…';
      el.appendChild(p);
      void loadBooks().then(() => CNGP.drawer.refresh());
      return;
    }
    const connected = bridgeReady();
    const hasChapter = !!(book.chapter && book.chapter.paragraphs.length);

    const head = document.createElement('div');
    head.className = 'novel-panel-head';
    const name = document.createElement('strong');
    name.className = 'novel-panel-name';
    name.textContent = book.name;
    head.appendChild(name);
    el.appendChild(head);

    el.appendChild(row('来源', sourceLabel(book.url)));
    el.appendChild(row('扩展', connected ? '已连接' : '未连接'));
    el.appendChild(row('章节', book.chapter ? (book.chapter.title || book.chapter.url) : '还没读到'));
    el.appendChild(row('进度', hasChapter ? '第 ' + (book.index + 1) + ' 段 / 共 ' + book.chapter.paragraphs.length + ' 段' : '—'));

    const actions = document.createElement('div');
    actions.className = 'novel-panel-actions';
    const mk = (label, fn, primary) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = primary ? 'novel-btn is-primary' : 'novel-btn';
      b.textContent = label;
      b.onclick = () => { if (busy.get(speakerId)) { CNGP.toast('正在读取，请稍候'); return; } fn(); };
      actions.appendChild(b);
      return b;
    };
    mk('连接 / 刷新', () => { busy.set(speakerId, loadChapter(speakerId, 'attach').then(() => { busy.delete(speakerId); })); }, true);
    mk('上一章', () => turnChapter(speakerId, 'previous'));
    mk('下一章', () => turnChapter(speakerId, 'next'));
    mk('目录', () => openCatalog(speakerId));
    el.appendChild(actions);

    if (book.url) {
      const link = document.createElement('a');
      link.className = 'novel-note';
      link.href = book.chapter && book.chapter.url ? book.chapter.url : book.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '打开来源章节页 ↗';
      el.appendChild(link);
    }

    const tip = document.createElement('p');
    tip.className = 'novel-note';
    if (!connected) {
      tip.textContent = '还没有连上浏览器扩展：在插件详情页下载并安装扩展（步骤就在详情页里），' +
        '然后在浏览器里打开这本书的章节页，回到这里发一句「继续」或点「连接 / 刷新」。';
    } else if (!hasChapter) {
      tip.textContent = '扩展已连接：到浏览器里打开这本书的章节页，然后点「连接 / 刷新」或发一句「继续」。';
    } else {
      tip.textContent = '发任何一句话念下一段；「下一章」「上一章」「目录」翻章。';
    }
    el.appendChild(tip);
  }

  // ---- 会话打开：认出这是哪本书，挂面板 ----

  function attachPanel(speakerId) {
    const book = bookOfSpeaker(speakerId);
    CNGP.drawer.setPanel({
      title: book ? book.name : '阅读',
      render: el => renderPanel(el, speakerId),
    });
  }

  window.addEventListener('cngp:conv-opened', e => {
    const d = e.detail || {};
    const speakerId = speakerOfConv(d.conv);
    if (speakerId) { attachPanel(speakerId); return; }
    // 书目列表可能还没取到（脚本刚加载、或是在别的设备上加的书）：先对一遍再挂
    void loadBooks().then(() => {
      const again = speakerOfConv(d.conv);
      if (again) attachPanel(again);
    });
  });

  // ---- 详情页的「添加书目」按钮（cngp:plugin-action） ----

  function openAddBook() {
    const picker = window.openPicker('添加书目');
    const form = document.createElement('form');
    form.className = 'novel-form';
    const name = document.createElement('input');
    name.type = 'text';
    name.maxLength = 40;
    name.required = true;
    name.placeholder = '书名（比如「三体」）';
    name.setAttribute('aria-label', '书名');
    const url = document.createElement('input');
    url.type = 'url';
    url.placeholder = '来源链接（番茄或晋江的章节页，可留空）';
    url.setAttribute('aria-label', '来源链接');
    const hint = document.createElement('p');
    hint.className = 'novel-note';
    hint.textContent = '添加后它会出现在侧栏「机器人」分区里，和它聊天就能读。';
    const actions = document.createElement('div');
    actions.className = 'novel-form-actions';
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'novel-btn is-primary';
    submit.textContent = '添加';
    actions.appendChild(submit);
    form.append(name, url, hint, actions);
    picker.panel.appendChild(form);
    form.onsubmit = async ev => {
      ev.preventDefault();
      const bookName = name.value.trim();
      const src = url.value.trim();
      if (!bookName) return;
      if (src) {
        try {
          const u = new URL(src);
          if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname || u.username || src.length > 2048) {
            throw new Error('请输入有效的 http 或 https 链接');
          }
        } catch (err) { CNGP.toast(err.message || '链接无效'); return; }
      }
      submit.disabled = true;
      try {
        const d = await CNGP.api(API + '/models', { body: { name: bookName, url: src } });
        const model = d.model;
        // 给书配上它的对话方（幂等：同一本书只配一个）；会话列表随后刷新，侧栏就有了
        await CNGP.speakers.create({ name: bookName, plugin: PLUGIN, ref: model.id });
        await loadBooks();
        picker.close();
        CNGP.toast('已添加「' + bookName + '」，到侧栏找它开始阅读');
      } catch (e) {
        CNGP.toast(e && e.message ? e.message : '没有添加成功');
        submit.disabled = false;
      }
    };
    name.focus();
  }

  window.addEventListener('cngp:plugin-action', e => {
    if ((e.detail || {}).plugin === PLUGIN) openAddBook();
  });

  // ---- 样式（只管自己面板里的东西；见 plugins/README.md 的样式边界） ----

  const style = document.createElement('style');
  style.textContent = [
    '.novel-panel{display:flex;flex-direction:column;gap:10px;font-size:var(--cngp-fs-ui, 14px);line-height:1.6}',
    '.novel-panel-head{display:flex;align-items:baseline;gap:8px}',
    '.novel-panel-name{font-size:var(--cngp-fs-ui, 14px);font-weight:600}',
    '.novel-row{display:flex;gap:10px}',
    '.novel-row-label{flex:0 0 3.5em;color:var(--cngp-t3, #888)}',
    '.novel-row-value{flex:1;min-width:0;word-break:break-all;color:var(--cngp-t1, #222)}',
    '.novel-panel-actions{display:flex;flex-wrap:wrap;gap:8px}',
    '.novel-btn{padding:4px 12px;border:1px solid rgba(127,127,127,.45);border-radius:999px;background:transparent;color:inherit;cursor:pointer;font-size:var(--cngp-fs-ui, 14px)}',
    '.novel-btn.is-primary{border-color:transparent;background:var(--cngp-accent, #6b5bd2);color:#fff}',
    '.novel-btn:disabled{opacity:.5;cursor:default}',
    '.novel-note{margin:0;font-size:var(--cngp-fs-caption, 12px);font-weight:400;line-height:1.6;color:var(--cngp-t3, #888)}',
    'a.novel-note{color:var(--cngp-t2, #555)}',
    '.novel-form{display:flex;flex-direction:column;gap:10px}',
    '.novel-form input{width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid rgba(127,127,127,.45);border-radius:8px;background:transparent;color:inherit;font-size:var(--cngp-fs-ui, 14px)}',
    '.novel-form-actions{display:flex;justify-content:flex-end}',
    '.novel-catalog{display:flex;flex-direction:column;gap:2px;max-height:44vh;overflow:auto}',
    '.novel-catalog-item{padding:6px 10px;border:0;border-radius:8px;background:transparent;color:inherit;text-align:left;cursor:pointer;font-size:var(--cngp-fs-ui, 14px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.novel-catalog-item:hover{background:rgba(127,127,127,.14)}',
    '.novel-catalog-item.is-current{color:var(--cngp-accent, #6b5bd2)}',
  ].join('\n');
  document.head.appendChild(style);

  // 脚本加载完先把书目对一遍（对话方列表、阅读进度），后面打开会话就不用等
  void loadBooks();
})();
