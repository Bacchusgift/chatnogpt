// 调试小工具：打印几个关键元素的实际尺寸和页面报错。用法：node scripts/inspect.mjs [场景名]
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:5173';
const s = process.argv[2] || '';
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--hide-scrollbars', '--lang=zh-CN'] });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (['error', 'warning'].includes(m.type())) errors.push(m.type() + ': ' + m.text().slice(0, 300)); });
await page.setViewport({ width: 1440, height: 900 });
await page.goto(`${BASE}/?s=${s}`, { waitUntil: 'networkidle0' });
await new Promise(r => setTimeout(r, 900));
const sizes = await page.evaluate(() => {
  const sel = ['.cx-shell', '.cx-stage', '.cx-work', '.cx-chat', '.cx-head', '.cx-list-wrap', '.ant-bubble-list', '.ant-bubble-list-scroll-box', '.ant-bubble-list-scroll-content', '.cx-welcome', '.cx-composer-zone', '.cx-composer', '.ant-suggestion', '.ant-sender'];
  const out = {};
  for (const q of sel) {
    const el = document.querySelector(q);
    if (!el) { out[q] = 'MISSING'; continue; }
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    out[q] = `${Math.round(r.width)}x${Math.round(r.height)} @y=${Math.round(r.top)} display=${cs.display} overflowY=${cs.overflowY} scrollH=${el.scrollHeight} clientH=${el.clientHeight}`;
  }
  return out;
});
console.log(JSON.stringify(sizes, null, 1));
console.log(errors.slice(0, 12).join('\n') || 'no errors');
await browser.close();
