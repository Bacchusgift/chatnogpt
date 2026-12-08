/**
 * 站点公告条：管理员在后台开了公告时，聊天界面最上面一条安静的、可以关掉的提示。
 * 中性色、不打扰；关掉以后同一个公告不再回来（换了内容会再出现）。
 */

import { useEffect, useState } from 'react';
import { api } from '../../api/http';
import { app } from '../../store/app';

const DONE_KEY = 'cx-announce-done';

/** 用内容本身当关掉的凭据：公告的文字变了，关过也再显示。 */
const sigOf = (text: string) => {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return String(h);
};

export function AnnouncementBar() {
  const authed = app.use(s => s.authed);
  const [text, setText] = useState('');
  const [sig, setSig] = useState('');
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (!authed) return;
    let alive = true;
    api<{ announcement?: { on?: boolean; text?: string } }>('/api/site')
      .then(d => {
        if (!alive) return;
        const a = d.announcement;
        const t = (a?.text ?? '').trim();
        if (a?.on && t) {
          const sig = sigOf(t);
          setText(t);
          setSig(sig);
          setHidden(localStorage.getItem(DONE_KEY) === sig);
        } else {
          setText('');
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [authed]);

  if (!authed || !text || hidden) return null;
  return (
    <div className="cx-announce" role="status">
      <span className="cx-announce-text">{text}</span>
      <button
        type="button"
        className="cx-announce-close"
        aria-label="关闭公告"
        onClick={() => {
          localStorage.setItem(DONE_KEY, sig);
          setHidden(true);
        }}
      >
        ×
      </button>
    </div>
  );
}
