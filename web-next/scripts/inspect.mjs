// 调试小工具：按手机或桌面尺寸打开某个场景，打印一组元素的尺寸和页面报错。
//   node scripts/inspect.mjs [场景名] [--mobile] [--click=data-shot 名]
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(p => fs.existsSync(p));
const BASE = process.env.BASE || 'http://127.0.0.1:5173';
const args = process.argv.slice(2);
const scenario = args.find(a => !a.startsWith('--')) ?? '';
const mobile = args.includes('--mobile');
const clickArg = args.find(a => a.startsWith('--click='));
const SEL = [
  '.cx-shell', '.cx-stage', '.cx-work', '.cx-chat', '.cx-head', '.cx-list-wrap', '.ant-bubble-list', '.ant-bubble-list-scroll-box',
  '.ant-bubble-list-scroll-content', '.cx-msg-ai', '.cx-msg-ai .ant-bubble-body', '.cx-msg-ai .ant-bubble-content', '.cx-msg .cx-text',
  '.cx-foot', '.cx-composer-zone', '.cx-composer', '.ant-sender', '.ant-sender-content', '.cx-bar',
];

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--hide-scrollbars', '--lang=zh-CN'] });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (['error', 'warning'].includes(m.type())) errors.push(m.type() + ': ' + m.text().slice(0, 240)); });
await page.setViewport(mobile ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { width: 1440, height: 900 });
await page.goto(`${BASE}/?s=${scenario}`, { waitUntil: 'networkidle0' });
await new Promise(r => setTimeout(r, 800));
if (clickArg) {
  await page.click(`[data-shot="${clickArg.slice('--click='.length)}"]`);
  await new Promise(r => setTimeout(r, 700));
}
const sizes = await page.evaluate((sel) => {
  const out = { layoutWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth };
  for (const q of sel) {
    const el = document.querySelector(q);
    if (!el) { out[q] = 'MISSING'; continue; }
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    out[q] = `${Math.round(r.width)}x${Math.round(r.height)} x=${Math.round(r.left)} y=${Math.round(r.top)} scrollW=${el.scrollWidth} clientW=${el.clientWidth} overflowX=${cs.overflowX} minW=${cs.minWidth} w=${cs.width} pad=[${cs.paddingLeft},${cs.paddingRight}]`;
  }
  return out;
}, SEL);
console.log(JSON.stringify(sizes, null, 1));
console.log(errors.slice(0, 12).join('\n') || 'no errors');
await browser.close();
