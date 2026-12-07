/**
 * 安装到桌面（PWA）。什么时候给安装提示由浏览器说了算：这里只把它给的那一次机会留着，
 * 等人在「个人设置」里点「安装应用」时拿出来用。桌面端（Electron 壳）里本来就是独立窗口，不用装。
 *
 * 浏览器给提示之前会先派发 beforeinstallprompt；照惯例拦下它（不弹浏览器自己的那一枚横幅），
 * 什么时候装由这里决定。装好以后浏览器再派发 appinstalled。
 */

export type InstallState = 'ready' | 'app' | 'ios' | 'none';

interface InstallPrompt {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: InstallPrompt | null = null;
let listening = false;
/** 这次打开页面以后装过了。装完浏览器不会把当前这个标签页换成独立窗口，光看运行方式还看不出来 */
let installed = false;
const listeners = new Set<() => void>();

/** 已经是独立的应用：装成 PWA 以后，或者在桌面壳里 */
const standalone = () =>
  !!window.matchMedia?.('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
const isDesktop = () => (window as unknown as { chatnogptDesktop?: { isDesktop?: boolean } }).chatnogptDesktop?.isDesktop === true;

/** 开始听浏览器给不给安装提示。页面一打开就听：给的那一下可能来得比「个人设置」早 */
export function initInstall(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferred = e as unknown as InstallPrompt;
    for (const fn of listeners) fn();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    installed = true;
    for (const fn of listeners) fn();
  });
}

export function installState(): InstallState {
  if (isDesktop() || standalone() || installed) return 'app';
  if (deferred) return 'ready';
  return /iPhone|iPad|iPod/.test(navigator.userAgent || '') ? 'ios' : 'none';
}

/** 浏览器给了安装提示（或者装好了）的时候调一次 onChange。返回的函数调用以后不再调 */
export function onInstallChange(onChange: () => void): () => void {
  initInstall();
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 用户点了「安装应用」：把浏览器留的那次机会用掉。它只管弹出来，装没装成看返回值 */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferred) return 'unavailable';
  const prompt = deferred;
  deferred = null;
  try {
    await prompt.prompt();
    const choice = await prompt.userChoice;
    return choice.outcome === 'accepted' ? 'accepted' : 'dismissed';
  } catch {
    return 'dismissed';
  }
}
