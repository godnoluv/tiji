/**
 * 数学公式渲染：本地 vendored KaTeX（public/vendor/katex），不依赖外网 CDN。
 * 用法：页面启动时 initMathAutoRender()，之后任何 DOM 里出现 $...$ / $$...$$ /
 * \(...\) / \[...\] 都会被自动排成公式；KaTeX 缺失时静默降级为原文。
 */
const DELIMITERS = [
  { left: '$$', right: '$$', display: true },
  { left: '\\[', right: '\\]', display: true },
  { left: '$', right: '$', display: false },
  { left: '\\(', right: '\\)', display: false },
];

let loading = null;
let busy = false;

function loadScript(src) {
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.head.append(s);
  });
}

export function ensureMath() {
  if (window.renderMathInElement) return Promise.resolve(true);
  if (loading) return loading;
  loading = (async () => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = './vendor/katex/katex.min.css';
    document.head.append(css);
    const ok = await loadScript('./vendor/katex/katex.min.js');
    if (!ok) return false;
    const ok2 = await loadScript('./vendor/katex/contrib/auto-render.min.js');
    return ok2 && Boolean(window.renderMathInElement);
  })();
  return loading;
}

export function renderMath(node) {
  if (!window.renderMathInElement) return;
  try {
    window.renderMathInElement(node, {
      delimiters: DELIMITERS,
      throwOnError: false,
      errorColor: '#e06c75',
      trust: false,
    });
  } catch (err) {
    console.warn('[math] 渲染失败', err);
  }
}

/** 对整个页面做一次自动渲染，并监听后续动态插入的内容。 */
export function initMathAutoRender(root = document.body) {
  return ensureMath().then((ok) => {
    if (!ok) {
      console.warn('[math] KaTeX 未加载，公式会以原文显示');
      return;
    }
    const run = () => {
      if (busy) return;
      busy = true;
      try {
        renderMath(root);
      } finally {
        busy = false;
      }
    };
    let timer = null;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(run, 40);
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    run();
  });
}
