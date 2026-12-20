import { initMathAutoRender as initMath } from './math.js';
import { stemParts, stemLine } from './stem.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const STATUS_TEXT = { correct: '正确', wrong: '错误', unanswered: '未作答' };
const IMAGE_STATUS_TEXT = {
  pending: '待处理',
  processing: '处理中',
  done: '已完成',
  failed: '失败',
};
const QUESTION_STATUS_TEXT = { normal: '正常', needs_review: '需审查', invalid: '已作废' };
const QUESTION_TYPE_TEXT = { choice: '选择题', fill: '填空题', solution: '解答题', short: '简答题', other: '' };
const TRIAGE_TEXT = { write: '自己写', copy: '可直接抄答案' };
const TRIAGE_HINT = {
  write: '能独立完成',
  copy: '直接参考标准答案',
};

// 审查标记（review_flags）中文名；没列到的原样显示，方便加新标记时不用改前端
const FLAG_TEXT = {
  low_confidence: '识别置信度低',
  incomplete_fields: '答案/解析缺失',
  multi_question: '一图多题',
  multi_question_extra: '多题附加题',
  degraded_split: '结构化降级拆分',
  cause_guessed: '错因由 AI 推测',
  status_ai_judged: '对错由 AI 判断',
  reupload_answer: '重复上传补作答',
  subject_unconfirmed: '科目待确认',
  missing_primary_knowledge: '缺主知识点',
  revived_from_invalid: '从已作废恢复',
  invalidated: '已作废',
};

function flagText(flag) {
  return FLAG_TEXT[flag] ?? flag;
}

const REVIEW_KIND_TEXT = {
  answer: '作答',
  question: '题目',
  subject: '科目',
  image_multi: '一图多题',
  image_failed: '处理失败',
  dedupe_fallback: '判重兜底',
};

const ATTEMPT_STATUS_TEXT = { running: '进行中', succeeded: '成功', failed: '失败', timed_out: '超时' };

const TRIGGER_TEXT = { image: '上传图片', manual: '手动录入', practice_cause: '练题错因' };

const CONCLUSION_TEXT = {
  exact_reuse: '题干归一化后完全一致，直接复用',
  similar_reuse: '与相似题目判定为同一题，复用',
  no_candidate_created: '没有候选题目，新建',
  similar_created: '有相似题目但判定不同题，新建',
  fallback_reuse: '判重接口失败，按相似度兜底复用',
  fallback_created: '判重接口失败，按相似度兜底新建',
};

/** 当前登录用户：{id, username, role}；boot 时从 /api/auth/me 拿 */
let currentUser = null;
const isAdmin = () => currentUser?.role === 'admin';

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const init = { method, headers: { ...headers }, credentials: 'same-origin' };
  if (body !== undefined) {
    if (body instanceof Blob) {
      init.body = body;
    } else {
      init.body = JSON.stringify(body);
      init.headers['content-type'] = 'application/json';
    }
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (res.status === 401) {
    location.replace('/login.html');
    const err = new Error('登录已失效');
    err.status = 401;
    throw err;
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data.data;
}

/** 把 [data-admin] 的元素按角色显示/隐藏 */
function applyRole() {
  $$('[data-admin]').forEach((node) => {
    node.classList.toggle('hidden', !isAdmin());
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function say(node, text, kind = '') {
  node.textContent = text;
  node.className = `msg ${kind}`;
}

/** 右下角浮出的小通知，替代阻塞式 alert */
function toast(message, kind = 'info') {
  let box = document.getElementById('toasts');
  if (!box) {
    box = el('div', 'toasts');
    box.id = 'toasts';
    document.body.append(box);
  }
  const node = el('div', `toast ${kind}`, message);
  box.append(node);
  requestAnimationFrame(() => node.classList.add('in'));
  setTimeout(() => node.classList.add('out'), 2400);
  setTimeout(() => node.remove(), 2900);
}

/** 自绘轻弹层：替代浏览器原生 alert / confirm / prompt。 */
function uiDialog({ title = '', message = '', fields = [], confirmText = '确定', cancelText = '取消', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = el('div', 'ui-modal-backdrop');
    const modal = el('div', 'ui-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    if (title) modal.append(el('h3', 'ui-modal-title', title));
    if (message) modal.append(el('div', 'ui-modal-message', message));
    const inputs = [];
    fields.forEach((field, index) => {
      const label = el('label', 'ui-modal-field');
      label.append(el('span', '', field.label ?? ''));
      const input = document.createElement('input');
      input.type = field.type ?? 'text';
      input.value = field.value ?? '';
      input.placeholder = field.placeholder ?? '';
      input.autocomplete = field.autocomplete ?? 'off';
      input.id = `ui-modal-input-${Date.now()}-${index}`;
      label.append(input);
      inputs.push(input);
      modal.append(label);
    });
    const actions = el('div', 'ui-modal-actions');
    if (cancelText) {
      const cancel = el('button', 'btn ghost', cancelText);
      cancel.type = 'button';
      cancel.addEventListener('click', () => finish(null));
      actions.append(cancel);
    }
    const confirm = el('button', `btn ${danger ? 'danger' : 'primary'}`, confirmText);
    confirm.type = 'button';
    confirm.addEventListener('click', () => {
      if (fields.length) finish(inputs.map((x) => x.value));
      else finish(true);
    });
    actions.append(confirm);
    modal.append(actions);
    backdrop.append(modal);
    document.body.append(backdrop);
    requestAnimationFrame(() => backdrop.classList.add('in'));
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(null);
      } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey || inputs.length <= 1)) {
        event.preventDefault();
        confirm.click();
      }
    };
    function finish(value) {
      document.removeEventListener('keydown', onKey);
      backdrop.classList.remove('in');
      setTimeout(() => backdrop.remove(), 140);
      resolve(value);
    }
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('pointerdown', (event) => {
      if (event.target === backdrop) finish(null);
    });
    setTimeout(() => (inputs[0] ?? confirm).focus(), 30);
  });
}

const uiAlert = (message, title = '提示') => uiDialog({ title, message, confirmText: '知道了', cancelText: null });
const uiConfirm = (message, { title = '请确认', confirmText = '确定', danger = false } = {}) =>
  uiDialog({ title, message, confirmText, cancelText: '取消', danger }).then((value) => value === true);
const uiPrompt = (message, { title = '', type = 'text', placeholder = '', autocomplete = 'off' } = {}) =>
  uiDialog({ title: title || message, message: title ? message : '', fields: [{ label: title ? message : '输入内容', type, placeholder, autocomplete }], confirmText: '确定' }).then((values) =>
    values?.[0] ?? null,
  );

function badge(text, kind = '') {
  return el('span', `badge ${kind}`, text);
}

// ---------------- 自绘下拉框 ----------------
// 原生 select 只作为值和 change 事件的隐藏数据源；界面全部由项目自己的按钮、列表和键盘交互绘制。
let customSelectSeq = 0;
const customSelectControllers = [];

function closeAllCustomSelects(except = null) {
  for (const controller of customSelectControllers) if (controller !== except) controller.close();
}

function enhanceSelect(select) {
  if (select.dataset.enhanced === '1') return;
  select.dataset.enhanced = '1';
  select.classList.add('native-select');
  const id = `cselect-${++customSelectSeq}`;
  const wrap = el('div', 'cselect');
  const trigger = el('button', 'cselect-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', `${id}-menu`);
  const valueText = el('span', 'cselect-value');
  const arrow = el('span', 'cselect-arrow');
  arrow.setAttribute('aria-hidden', 'true');
  trigger.append(valueText, arrow);
  const menu = el('div', 'cselect-menu hidden');
  menu.id = `${id}-menu`;
  menu.setAttribute('role', 'listbox');
  menu.tabIndex = -1;
  wrap.append(trigger, menu);
  select.after(wrap);
  const nativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  const nativeDisabled = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'disabled');
  let activeIndex = -1;
  let typeBuffer = '';
  let typeTimer = null;

  const options = () => [...select.options];
  const sync = () => {
    const chosen = select.options[select.selectedIndex];
    valueText.textContent = chosen ? chosen.textContent.trim() : (select.getAttribute('placeholder') || '暂无可选项');
    trigger.disabled = Boolean(select.disabled);
    trigger.title = chosen ? chosen.textContent.trim() : '';
    if (!menu.classList.contains('hidden')) renderMenu();
  };
  const highlight = (index) => {
    const items = [...menu.querySelectorAll('.cselect-option')];
    if (!items.length) return;
    activeIndex = Math.max(0, Math.min(items.length - 1, index));
    items.forEach((item, i) => item.classList.toggle('active', i === activeIndex));
    items[activeIndex].scrollIntoView({ block: 'nearest' });
  };
  const choose = (index) => {
    const option = options()[index];
    if (!option || option.disabled) return;
    nativeValue.set.call(select, option.value);
    close();
    select.dispatchEvent(new Event('change', { bubbles: true }));
    sync();
    trigger.focus();
  };
  const renderMenu = () => {
    menu.innerHTML = '';
    const list = options();
    if (!list.length) {
      menu.append(el('div', 'cselect-empty', '暂无可选项'));
      return;
    }
    list.forEach((option, index) => {
      const item = el('button', 'cselect-option');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.dataset.index = String(index);
      const selected = index === select.selectedIndex;
      item.classList.toggle('selected', selected);
      item.setAttribute('aria-selected', selected ? 'true' : 'false');
      item.disabled = Boolean(option.disabled);
      item.append(el('span', 'cselect-option-text', option.textContent.trim()), el('span', 'cselect-check', selected ? '✓' : ''));
      item.addEventListener('mousemove', () => highlight(index));
      item.addEventListener('click', (event) => {
        event.stopPropagation();
        choose(index);
      });
      menu.append(item);
    });
    activeIndex = list.findIndex((_, i) => i === select.selectedIndex);
  };
  const close = (focus = false) => {
    if (menu.classList.contains('hidden')) return;
    menu.classList.add('hidden');
    wrap.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  };
  const open = () => {
    if (select.disabled) return;
    closeAllCustomSelects(controller);
    renderMenu();
    menu.classList.remove('hidden');
    wrap.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    const selected = options().findIndex((_, i) => i === select.selectedIndex && !options()[i].disabled);
    highlight(selected >= 0 ? selected : options().findIndex((o) => !o.disabled));
  };
  const move = (delta) => {
    const list = options();
    if (!list.length) return;
    let next = activeIndex;
    for (let tries = 0; tries < list.length; tries += 1) {
      next = (next + delta + list.length) % list.length;
      if (!list[next].disabled) return highlight(next);
    }
  };
  const controller = { close };
  customSelectControllers.push(controller);

  Object.defineProperty(select, 'value', {
    configurable: true,
    get() {
      return nativeValue.get.call(this);
    },
    set(next) {
      nativeValue.set.call(this, next);
      sync();
    },
  });
  Object.defineProperty(select, 'disabled', {
    configurable: true,
    get() {
      return nativeDisabled.get.call(this);
    },
    set(next) {
      nativeDisabled.set.call(this, Boolean(next));
      sync();
    },
  });
  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (menu.classList.contains('hidden')) open();
    else close();
  });
  trigger.addEventListener('keydown', (event) => {
    const isOpen = !menu.classList.contains('hidden');
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      if (!isOpen) open();
      else if (event.key === 'ArrowDown') move(1);
      else if (event.key === 'ArrowUp') move(-1);
      else choose(activeIndex);
    } else if (event.key === 'Home' && isOpen) {
      event.preventDefault();
      highlight(0);
    } else if (event.key === 'End' && isOpen) {
      event.preventDefault();
      highlight(options().length - 1);
    } else if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      close(true);
    } else if (isOpen && event.key.length === 1 && /\S/.test(event.key)) {
      event.preventDefault();
      clearTimeout(typeTimer);
      typeBuffer += event.key.toLowerCase();
      typeTimer = setTimeout(() => { typeBuffer = ''; }, 650);
      const match = options().findIndex((o) => !o.disabled && o.textContent.trim().toLowerCase().startsWith(typeBuffer));
      if (match >= 0) highlight(match);
    }
  });
  const label = select.closest('label');
  if (label) label.addEventListener('click', (event) => {
    if (event.target.closest('.cselect')) return;
    event.preventDefault();
    trigger.click();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!menu.classList.contains('hidden') && !wrap.contains(event.target)) close();
  });
  new MutationObserver(() => sync()).observe(select, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['disabled', 'label'],
  });
  sync();
}

function enhanceMultiSelect(select) {
  if (select.dataset.enhanced === '1') return;
  select.dataset.enhanced = '1';
  select.classList.add('native-select');
  select.setAttribute('aria-multiselectable', 'true');
  const wrap = el('div', 'cselect cselect-multi');
  const trigger = el('button', 'cselect-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const valueText = el('span', 'cselect-value');
  const arrow = el('span', 'cselect-arrow');
  arrow.setAttribute('aria-hidden', 'true');
  trigger.append(valueText, arrow);
  const menu = el('div', 'cselect-menu cselect-multi-menu hidden');
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-multiselectable', 'true');
  wrap.append(trigger, menu);
  select.after(wrap);
  let activeIndex = -1;

  const options = () => [...select.options];
  const selectable = () => options().map((option, index) => ({ option, index })).filter((x) => !x.option.disabled && x.option.value);
  const chosen = () => options().filter((o) => o.selected && !o.disabled);
  const renderMenu = () => {
    menu.innerHTML = '';
    const selected = chosen();
    const head = el('div', 'cselect-multi-head');
    head.append(el('span', '', `可多选 · 已选 ${selected.length} 个`));
    if (selected.length) {
      const clear = el('button', 'cselect-clear', '清空');
      clear.type = 'button';
      clear.addEventListener('click', (event) => {
        event.stopPropagation();
        options().forEach((o) => { o.selected = false; });
        sync();
        renderMenu();
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      head.append(clear);
    }
    menu.append(head);
    const available = selectable();
    if (!available.length) {
      menu.append(el('div', 'cselect-empty', '当前科目还没有可练习的知识点'));
      return;
    }
    available.forEach(({ option, index }, position) => {
      const item = el('button', 'cselect-option cselect-multi-option');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', option.selected ? 'true' : 'false');
      item.classList.toggle('selected', option.selected);
      item.disabled = Boolean(option.disabled);
      const mark = el('span', 'cselect-check', option.selected ? '✓' : '');
      item.append(mark, el('span', 'cselect-option-text', option.textContent.trim()));
      item.addEventListener('mousemove', () => {
        activeIndex = position;
        [...menu.querySelectorAll('.cselect-option')].forEach((x, i) => x.classList.toggle('active', i === position));
      });
      item.addEventListener('click', (event) => {
        event.stopPropagation();
        if (option.disabled) return;
        option.selected = !option.selected;
        activeIndex = position;
        sync();
        renderMenu();
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      menu.append(item);
    });
  };
  const close = (focus = false) => {
    if (menu.classList.contains('hidden')) return;
    menu.classList.add('hidden');
    wrap.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  };
  const open = () => {
    if (select.disabled) return;
    closeAllCustomSelects(controller);
    renderMenu();
    menu.classList.remove('hidden');
    wrap.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
  };
  const sync = () => {
    const selected = chosen();
    trigger.disabled = Boolean(select.disabled);
    if (!selected.length) valueText.textContent = select.getAttribute('placeholder') || '选择一个或多个知识点';
    else if (selected.length === 1) valueText.textContent = selected[0].textContent.trim();
    else valueText.textContent = `已选 ${selected.length} 个：${selected.slice(0, 2).map((o) => o.textContent.trim().replace(/（[^）]*）$/, '')).join('、')}${selected.length > 2 ? '…' : ''}`;
    trigger.title = selected.map((o) => o.textContent.trim()).join('、');
    if (!menu.classList.contains('hidden')) renderMenu();
  };
  const controller = { close };
  customSelectControllers.push(controller);
  select.multiSelectSync = sync;
  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (menu.classList.contains('hidden')) open();
    else close();
  });
  trigger.addEventListener('keydown', (event) => {
    const isOpen = !menu.classList.contains('hidden');
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!isOpen) return open();
      if (event.key === 'Escape') return close(true);
      const list = selectable();
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        if (activeIndex < 0) activeIndex = delta > 0 ? 0 : list.length - 1;
        else activeIndex = (activeIndex + delta + list.length) % list.length;
        renderMenu();
        menu.querySelectorAll('.cselect-option')[activeIndex]?.classList.add('active');
        menu.querySelectorAll('.cselect-option')[activeIndex]?.scrollIntoView({ block: 'nearest' });
      } else if (activeIndex >= 0 && list[activeIndex]?.option) {
        list[activeIndex].option.selected = !list[activeIndex].option.selected;
        sync();
        renderMenu();
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      close(true);
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (!menu.classList.contains('hidden') && !wrap.contains(event.target)) close();
  });
  new MutationObserver(() => sync()).observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
  sync();
}

function initCustomSelects(root = document) {
  $$('select', root).forEach((select) => (select.multiple ? enhanceMultiSelect(select) : enhanceSelect(select)));
}

/** 题干节点：正文按行保留换行，选项单独一块（compact 时只出题干，用于列表/候选） */
function stemNode(raw, { compact = false, numbered = null } = {}) {
  const { stem, options } = stemParts(raw);
  const wrap = el('div', compact ? 'stem compact' : 'stem');
  if (numbered != null) wrap.append(el('div', 'stem-no', `${numbered}.`));
  wrap.append(el('div', 'stem-text', stem || '（无题干）'));
  if (options.length && !compact) {
    const list = el('div', 'opts');
    for (const opt of options) {
      const m = /^([A-DＡ-Ｄ])[.、．]\s*(.*)$/.exec(opt);
      const row = el('div', 'opt');
      if (m) {
        row.append(el('span', 'opt-no', `${m[1]}.`), el('span', 'opt-text', m[2]));
      } else {
        row.append(el('span', 'opt-text', opt));
      }
      list.append(row);
    }
    wrap.append(list);
  }
  return wrap;
}

// ---------------- tabs ----------------
const TAB_NAMES = ['upload', 'library', 'triage', 'manual', 'practice', 'wrong', 'review', 'users'];

function activeTab() {
  return $$('#tabs button').find((b) => b.classList.contains('active'))?.dataset.tab ?? 'upload';
}

function initTabs() {
  const handlers = {
    upload: loadImages,
    library: initLibrary,
    triage: initTriage,
    manual: () => {},
    practice: initPractice,
    wrong: initWrong,
    review: loadReview,
    users: initUsers,
  };
  const activate = (name, { silent = false } = {}) => {
    if (!TAB_NAMES.includes(name) || (!isAdmin() && (name === 'review' || name === 'users'))) {
      name = 'upload';
    }
    $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
    if (!silent && location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
    handlers[name]?.();
  };
  $$('#tabs button').forEach((btn) => {
    btn.addEventListener('click', () => activate(btn.dataset.tab));
  });
  window.addEventListener('hashchange', () => {
    const name = location.hash.replace('#', '').split('?')[0];
    if (name && name !== activeTab()) activate(name);
  });
  // 支持深链/刷新后停留在同一页：http://host:3998/#library
  // 也支持直接打开某道题：#library?q=<questionId>
  activate(location.hash.replace('#', '').split('?')[0] || 'upload', { silent: true });
}

/** 供其它 tab 复用：切到某个 tab 并执行它的加载逻辑 */
function goto(name) {
  const btn = $$('#tabs button').find((b) => b.dataset.tab === name);
  if (btn) btn.click();
}

// ---------------- 上传 ----------------
async function loadImages() {
  const box = $('#imageList');
  box.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const items = await api('/api/images');
    box.innerHTML = '';
    if (!items.length) {
      box.append(el('div', 'empty', '还没有图片。上传一张题目图片开始。'));
      return;
    }
    for (const img of items) {
      const node = el('div', 'item upload-row');
      const head = el('div', 'head');
      const left = el('div', 'row upload-summary');
      const thumb = document.createElement('img');
      thumb.className = 'thumb';
      thumb.loading = 'lazy';
      thumb.alt = '原图';
      const thumbUrl = `/api/images/${img.id}/file`;
      thumb.src = thumbUrl;
      let thumbRetries = 0;
      thumb.addEventListener('error', () => {
        // 手机弱网/切换 Wi-Fi 时给缩略图两次重试；仍失败则显示自绘占位，不出现浏览器破图标。
        if (thumbRetries < 2) {
          thumbRetries += 1;
          setTimeout(() => { thumb.src = `${thumbUrl}?retry=${Date.now()}`; }, thumbRetries * 400);
          return;
        }
        const fallback = el('span', 'thumb thumb-fallback', '图');
        fallback.title = '原图暂时加载失败，点开重试';
        fallback.addEventListener('click', (e) => {
          e.stopPropagation();
          window.open(thumbUrl, '_blank');
        });
        thumb.replaceWith(fallback);
      });
      thumb.addEventListener('click', (e) => {
        e.stopPropagation();
        window.open(thumb.src, '_blank');
      });
      const leftText = el('div', 'upload-summary-text');
      const counts = img.triage?.counts ?? {};
      const brief = [];
      if (img.status === 'done') {
        if (img.latest_upload) brief.push(`本次${STATUS_TEXT[img.latest_upload.declared_status] ?? img.latest_upload.declared_status}`);
        if (img.triage) {
          if (counts.write) brief.push(`自己写 ${counts.write}`);
          if (counts.copy) brief.push(`抄答案 ${counts.copy}`);
        } else brief.push('AI 正在分诊');
      } else if (img.status === 'processing') brief.push('后台识别中');
      else if (img.status === 'failed') brief.push('识别失败，可重新处理');
      brief.push(new Date(img.uploaded_at).toLocaleString());
      leftText.append(
        el('div', 'title', img.title || `新上传的作业 · ${new Date(img.uploaded_at).toLocaleDateString()}`),
        el('div', 'sub', brief.join(' · ')),
      );
      left.append(thumb, leftText);
      const right = el('div', 'row');
      right.append(badge(IMAGE_STATUS_TEXT[img.status] ?? img.status, img.status));
      head.append(left, right);
      node.append(head);

      const actions = el('div', 'row upload-actions');
      if (img.status === 'pending' || img.status === 'failed') {
        const btn = el('button', 'btn primary small', img.status === 'failed' ? '重新处理' : '触发处理');
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          triggerProcess(img.id, btn);
        });
        right.append(btn);
      }
      if (img.status === 'done' || img.status === 'failed') {
        const detail = el('div', 'upload-detail hidden');
        node.append(detail);
        const toggle = el('button', 'btn ghost small', '详情');
        toggle.type = 'button';
        toggle.addEventListener('click', (e) => {
          e.stopPropagation();
          const open = detail.classList.toggle('hidden') === false;
          node.classList.toggle('open', open);
          toggle.textContent = open ? '收起' : '详情';
        });
        right.append(toggle);
        head.addEventListener('click', () => toggle.click());

        if (img.status === 'done') {
          const flags = safeJson(img.review_flags);
          if (flags.length) detail.append(el('div', 'sub upload-flags', `审查标记：${flags.map(flagText).join(' · ')}`));
          const q = img.question;
          if (q) {
            const recognized = el('div', 'recognized');
            recognized.append(stemNode(q.stem));
            recognized.append(el('div', 'sub', `${q.subject_name ?? '未分类'} · ${QUESTION_STATUS_TEXT[q.status] ?? q.status}`));
            recognized.append(el('div', '', `答案：${q.answer ?? '（暂无）'}`));
            recognized.append(el('div', 'explanation', `解析：${q.explanation ?? '（暂无）'}`));
            const kps = (q.knowledge ?? []).map((k) => `${k.name}${k.role === 'primary' ? '' : '（次）'}`);
            recognized.append(el('div', 'sub', `知识点：${kps.length ? kps.join('、') : '（暂无）'}`));
            if (q.source) recognized.append(el('div', 'sub', `出处：${q.source}`));
            const openBtn = el('button', 'btn ghost small', '在题库中查看');
            openBtn.addEventListener('click', async (e) => {
              e.stopPropagation();
              goto('library');
              await showQuestionDetail(q.id);
            });
            recognized.append(openBtn);
            detail.append(recognized);
          } else {
            detail.append(el('div', 'sub', '已处理完成，但没有关联题目。'));
          }
          if (img.triage) detail.append(triageInlineNode(img.triage, img.id));
          else detail.append(el('div', 'sub triage-pending', '学情分诊正在后台完成，稍后刷新即可。'));
        }
        const again = el('button', 'btn ghost small', '重新识别');
        again.title = '同一张图再跑一次 AI（识别错、换了模型、或想换一种判重结果时用）';
        again.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!(await uiConfirm('会再跑一次 AI，并重新判重；同一道题仍会复用已有题目。', { title: '重新识别这张图？', confirmText: '重新识别' }))) return;
          again.disabled = true;
          try {
            await api(`/api/images/${img.id}/reprocess`, {
              method: 'POST',
              headers: { 'idempotency-key': `ui-re-${img.id}-${Date.now()}` },
            });
            pollImages();
          } catch (err) {
            await uiAlert(err.message, '重新识别失败');
            again.disabled = false;
          }
        });
        const statusBtn = el('button', 'btn ghost small', '状态');
        statusBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const s = await api(`/api/images/${img.id}/status`);
          await uiAlert(
            `图片状态：${IMAGE_STATUS_TEXT[s.status] ?? s.status}\n` +
              s.attempts
                .map((a) => `第 ${a.attempt_no} 次：${a.status}${a.error ? `（${a.error}）` : ''}`)
                .join('\n'),
            '图片处理状态',
          );
        });
        actions.append(again, statusBtn);
        detail.append(actions);
      }
      box.append(node);
    }
    return items;
  } catch (err) {
    box.innerHTML = `<div class="empty">加载失败：${err.message}</div>`;
    return [];
  }
}

// 上传后自动处理：轮询到没有 pending/processing 为止（最多 2 分钟）
let imagePollTimer = null;
function pollImages() {
  clearTimeout(imagePollTimer);
  const deadline = Date.now() + 120 * 1000;
  const tick = async () => {
    const items = await loadImages();
    const busy = items.some((i) => i.status === 'processing' || i.status === 'pending');
    if (busy && Date.now() < deadline) {
      imagePollTimer = setTimeout(tick, 1500);
    } else if (!busy) {
      // 识别完成 → 题库页若已初始化就顺手刷新
      if (libraryInitialized) loadLibrary({ reset: true });
    }
  };
  imagePollTimer = setTimeout(tick, 700);
}

function safeJson(raw) {
  try {
    const v = JSON.parse(raw ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// ---------------- AI 学情分拣 ----------------
function triageConfidence(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${Math.round(n * 100)}%` : '';
}

function triageEvidenceText(item) {
  const evidence = item?.evidence ?? item ?? {};
  const same = evidence?.same ?? { correct: 0, wrong: 0 };
  const knowledge = evidence?.knowledge ?? { correct: 0, wrong: 0 };
  const causes = (evidence?.causes ?? []).slice(0, 2).map((x) => `${x.cause}×${x.count}`).join('、');
  const current = item?.current_status ? `本次作答：${STATUS_TEXT[item.current_status] ?? item.current_status} · ` : '';
  return `${current}历史同题：对 ${same.correct ?? 0} / 错 ${same.wrong ?? 0} · 同知识点：对 ${knowledge.correct ?? 0} / 错 ${knowledge.wrong ?? 0}` + (causes ? ` · 错因：${causes}` : '');
}

function triageBadge(action) {
  return el('span', `triage-badge ${action}`, TRIAGE_TEXT[action] ?? action);
}

function triageCountsNode(counts) {
  const wrap = el('div', 'triage-counts');
  for (const action of ['write', 'copy']) {
    if (!counts?.[action]) continue;
    const chip = el('span', `triage-count ${action}`);
    chip.append(el('b', '', String(counts[action])), document.createTextNode(` ${TRIAGE_TEXT[action]}`));
    wrap.append(chip);
  }
  return wrap;
}

/** 上传列表里的简版：一眼看出这张图怎么安排，并可打开完整批注图。 */
function triageInlineNode(run, imageId) {
  const wrap = el('div', 'triage-inline');
  const head = el('div', 'triage-inline-head');
  const title = el('div', 'triage-inline-title');
  title.append(el('span', 'triage-spark', '✦'), el('strong', '', 'AI 学情分拣'));
  head.append(title, triageCountsNode(run.counts));
  wrap.append(head);

  const decisions = el('div', 'triage-mini-list');
  for (const item of run.items) {
    const row = el('div', `triage-mini ${item.action}`);
    const top = el('div', 'triage-mini-top');
    top.append(el('span', 'triage-mini-no', `第 ${item.question_index} 题`), triageBadge(item.action));
    if (item.overridden) top.append(el('span', 'triage-manual', '人工改判'));
    const faith = triageConfidence(item.confidence);
    if (faith) top.append(el('span', 'triage-faith', `置信度 ${faith}`));
    row.append(top, el('div', 'triage-mini-stem', stemLine(item.stem)), el('div', 'triage-mini-reason', item.reason));
    decisions.append(row);
  }
  wrap.append(decisions);

  const foot = el('div', 'triage-inline-foot');
  const art = el('a', 'btn ghost small', '查看批注存档图');
  art.href = `/api/images/${imageId}/triage-artifact?v=${encodeURIComponent(run.created_at)}`;
  art.target = '_blank';
  art.rel = 'noopener';
  const open = el('button', 'btn ghost small', '去学情页逐题看');
  open.type = 'button';
  open.addEventListener('click', () => {
    triageState.selectedImageId = imageId;
    goto('triage');
  });
  foot.append(art, open);
  wrap.append(foot);
  return wrap;
}

const triageState = { items: [], ready: false, selectedImageId: null };

async function initTriage() {
  if (!triageState.ready) {
    triageState.ready = true;
    $('#triageFilter').addEventListener('change', renderTriage);
    $('#triageRunSelect').addEventListener('change', (e) => {
      triageState.selectedImageId = e.target.value;
      renderTriage();
    });
    $('#triageRefresh').addEventListener('click', () => loadTriage(true));
  }
  await loadTriage();
}

async function loadTriage(showToast = false) {
  const box = $('#triageList');
  if (!triageState.items.length) box.innerHTML = '<div class="empty">正在整理学情判断…</div>';
  try {
    triageState.items = await api('/api/triage');
    renderTriage();
    if (showToast) toast('学情分拣已刷新', 'ok');
  } catch (err) {
    box.innerHTML = '';
    box.append(el('div', 'empty', `加载失败：${err.message}`));
  }
}

function renderTriage() {
  const box = $('#triageList');
  const stats = $('#triageStats');
  if (!box || !stats) return;
  const runs = triageState.items;
  const totals = { total: 0, write: 0, copy: 0 };
  for (const run of runs) {
    for (const item of run.items ?? []) {
      totals.total += 1;
      if (item.action === 'write' || item.action === 'copy') totals[item.action] += 1;
    }
  }
  stats.innerHTML = '';
  const tiles = [
    ['批注存档', runs.length, '张图片', ''],
    ['自动安排', totals.write + totals.copy, '道题', ''],
    ['自己写', totals.write, '道题', 'write'],
    ['可直接抄答案', totals.copy, '道题', 'copy'],
  ];
  for (const [label, value, unit, kind] of tiles) {
    const tile = el('div', `triage-stat ${kind}`.trim());
    const line = el('div', 'triage-stat-line');
    line.append(el('strong', '', String(value)), el('span', '', unit));
    tile.append(line, el('div', 'triage-stat-label', label));
    stats.append(tile);
  }

  const filter = $('#triageFilter')?.value ?? '';
  const visible = filter ? runs.filter((run) => (run.items ?? []).some((item) => item.action === filter)) : runs;
  const picker = $('#triageRunSelect');
  picker.innerHTML = '';
  box.innerHTML = '';
  if (!runs.length) {
    const empty = el('div', 'empty triage-empty');
    empty.append(el('strong', '', '还没有带学情判断的图片'), el('span', '', '上传一张作业照片，识别完成后这里会自动出现逐题建议和批注存档图。'));
    box.append(empty);
    return;
  }
  if (!visible.length) {
    picker.disabled = true;
    box.append(el('div', 'empty', '当前筛选下没有对应判断，换一个分类看看。'));
    return;
  }
  picker.disabled = false;
  for (const run of visible) {
    const option = new Option(run.image?.title || `作业照片 · ${new Date(run.image?.uploaded_at ?? run.created_at).toLocaleDateString()}`, run.image_id);
    picker.append(option);
  }
  const selected = visible.find((run) => run.image_id === triageState.selectedImageId) ?? visible[0];
  triageState.selectedImageId = selected.image_id;
  picker.value = selected.image_id;
  box.append(triageSheet(selected, filter));
}

function triageDecisionNode(item, run) {
  const card = el('details', `triage-decision ${item.action}`);
  const summary = el('summary', 'triage-decision-summary');
  const main = el('div', 'triage-summary-main');
  const head = el('div', 'triage-decision-head');
  const order = el('span', 'triage-order', `第 ${item.question_index} 题`);
  head.append(order, triageBadge(item.action));
  if (item.overridden) head.append(el('span', 'triage-manual', '人工改判'));
  const faith = triageConfidence(item.confidence);
  if (faith) head.append(el('span', 'triage-faith', `置信度 ${faith}`));
  main.append(head);
  if (item.stem) {
    const stem = stemNode(item.stem, { compact: true });
    stem.classList.add('triage-summary-stem');
    main.append(stem);
  }
  const more = el('span', 'triage-expand-hint', '详情');
  summary.append(main, more);
  card.append(summary);
  card.addEventListener('toggle', () => {
    more.textContent = card.open ? '收起' : '详情';
  });
  const body = el('div', 'triage-decision-body');
  body.append(el('p', 'triage-reason', item.reason));
  const ev = el('div', 'triage-evidence');
  ev.append(el('span', 'triage-evidence-dot'), document.createTextNode(triageEvidenceText(item)));
  body.append(ev);
  const provenance = item.overridden
    ? `人工改判 · AI 原判：${item.ai_action_text}`
    : `${item.source === 'ai' ? 'AI 判断' : '本地规则兜底'}${run.source_model ? ` · ${run.source_model}` : run.model ? ` · ${run.model}` : ''}`;
  body.append(el('div', 'triage-provenance', provenance));

  if (isAdmin()) {
    const controls = el('div', 'triage-override');
    controls.append(el('span', 'triage-override-label', '人工改判'));
    for (const action of ['write', 'copy']) {
      const btn = el('button', `triage-pick ${action}`, action === item.ai_action && item.overridden ? `恢复 AI（${TRIAGE_TEXT[action]}）` : TRIAGE_TEXT[action]);
      btn.type = 'button';
      btn.disabled = item.action === action && !(item.overridden && action === item.ai_action);
      btn.title = btn.disabled ? '当前已经是这个结论' : '管理员人工改判，立即更新批注存档图';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const restore = item.overridden && action === item.ai_action;
        try {
          await api(`/api/triage/judgements/${item.id}`, { method: 'PATCH', body: { action: restore ? null : action } });
          toast(restore ? `第 ${item.question_index} 题已恢复 AI 原判` : `第 ${item.question_index} 题已改判为「${TRIAGE_TEXT[action]}」`, 'ok');
          await loadTriage();
        } catch (err) {
          toast(err.message, 'error');
          btn.disabled = false;
        }
      });
      controls.append(btn);
    }
    body.append(controls);
  }
  card.append(body);
  return card;
}

function triageSheet(run, filter = '') {
  const sheet = el('article', 'triage-sheet');
  const artUrl = `/api/images/${run.image_id}/triage-artifact?v=${encodeURIComponent(run.created_at)}`;
  const head = el('header', 'triage-sheet-head');
  const title = el('div', 'triage-sheet-title');
  const model = run.model ? ` · ${run.model}` : '';
  title.append(
    el('span', 'eyebrow', `自动安排 · ${new Date(run.created_at).toLocaleString()}`),
    el('h2', '', run.image?.title || `作业照片 · ${new Date(run.image?.uploaded_at ?? run.created_at).toLocaleDateString()}`),
    el('p', '', `${run.status === 'ai' ? 'AI 综合本次作答、历史与难度判断' : run.status === 'fallback' ? '本地自动规则兜底' : 'AI 与本地规则混合判断'}${model} · 点任意一题展开理由`),
  );
  const side = el('div', 'triage-sheet-side');
  side.append(triageCountsNode(run.counts));
  head.append(title, side);
  sheet.append(head);

  const decisions = el('div', 'triage-decisions');
  const shown = filter ? run.items.filter((item) => item.action === filter) : run.items;
  for (const item of shown) decisions.append(triageDecisionNode(item, run));
  sheet.append(decisions);

  const foot = el('footer', 'triage-sheet-foot');
  const links = el('div', 'triage-sheet-links');
  const original = el('a', 'btn ghost small', '查看原图 ↗');
  original.href = `/api/images/${run.image_id}/file`;
  original.target = '_blank';
  original.rel = 'noopener';
  const archive = el('a', 'btn ghost small', '打开完整批注存档图 ↗');
  archive.href = artUrl;
  archive.target = '_blank';
  archive.rel = 'noopener';
  links.append(original, archive);
  const right = el('div', 'triage-sheet-actions');
  right.append(el('span', '', '记录最新练习后，可一键重新安排'));
  const again = el('button', 'btn ghost small', '重新自动判断');
  again.type = 'button';
  again.addEventListener('click', async () => {
    again.disabled = true;
    again.textContent = '正在重新安排…';
    try {
      const next = await api(`/api/triage/${run.image_id}/recheck`, { method: 'POST' });
      toast(`已重新安排 ${next.items.length} 道题`, 'ok');
      await loadTriage();
    } catch (err) {
      toast(err.message, 'error');
      again.disabled = false;
      again.textContent = '重新自动判断';
    }
  });
  right.append(again);
  foot.append(links, right);
  sheet.append(foot);
  return sheet;
}

async function triggerProcess(imageId, btn) {
  btn.disabled = true;
  try {
    await api(`/api/images/${imageId}/process`, {
      method: 'POST',
      headers: { 'idempotency-key': `ui-${imageId}-${Date.now()}` },
    });
    await loadImages();
  } catch (err) {
    await uiAlert(err.message, '处理失败');
    btn.disabled = false;
  }
}

function initUpload() {
  const input = $('#fileInput');
  const camera = $('#cameraInput');
  const dropzone = $('#dropzone');
  const msg = $('#uploadMsg');

  const pick = () => input.click();
  dropzone.addEventListener('click', pick);
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pick();
    }
  });
  $('#pickBtn').addEventListener('click', pick);
  $('#cameraBtn').addEventListener('click', () => camera.click());

  input.addEventListener('change', () => {
    addFiles([...input.files]);
    input.value = '';
  });
  camera.addEventListener('change', () => {
    addFiles([...camera.files]);
    camera.value = '';
  });

  for (const type of ['dragenter', 'dragover']) {
    dropzone.addEventListener(type, (e) => {
      e.preventDefault();
      dropzone.classList.add('drag');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    dropzone.addEventListener(type, (e) => {
      e.preventDefault();
      dropzone.classList.remove('drag');
    });
  }
  dropzone.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(f.name));
    if (!files.length) return say(msg, '拖进来的不是图片', 'error');
    addFiles(files);
  });

  $('#refreshImages').addEventListener('click', loadImages);

  updateNetBanner();
  window.addEventListener('online', () => {
    updateNetBanner();
    say(msg, '网络恢复了。', 'ok');
  });
  window.addEventListener('offline', () => {
    updateNetBanner();
    say(msg, '网络断了：已经选好的图片会留着，联网后自动接着传。', 'error');
  });
}

// 待上传队列：选完立刻开始上传，不需要再点一次按钮
const pending = [];

function addFiles(files) {
  const room = 12 - pending.length;
  const accepted = files.slice(0, Math.max(0, room));
  if (files.length > accepted.length) say($('#uploadMsg'), `一次最多 12 张，多出的 ${files.length - accepted.length} 张没有加入。`, 'error');
  for (const file of accepted) pending.push({ file, url: URL.createObjectURL(file), state: 'waiting' });
  renderPending();
  if (accepted.length) runUploadQueue();
}

function renderPending() {
  const box = $('#preview');
  box.innerHTML = '';
  pending.forEach((item, index) => {
    const wrap = document.createElement('div');
    wrap.className = 'shot';
    const img = document.createElement('img');
    img.src = item.url;
    img.alt = item.file.name;
    const state =
      item.state === 'uploading'
        ? '上传中'
        : item.state === 'failed'
          ? `失败：${item.error ?? ''}`
          : item.state === 'done'
            ? '已上传'
            : '待上传';
    const del = el('button', '', '×');
    del.title = '移除这张';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      URL.revokeObjectURL(item.url);
      pending.splice(index, 1);
      renderPending();
    });
    const tag = el('span', 'tag', `${index + 1}. ${state}`);
    tag.title = item.file.name;
    wrap.append(img, del, tag);
    if (item.state === 'failed') wrap.title = item.error ?? '';
    box.append(wrap);
  });
}

// 断网时挂起，联网后继续（返回后调用方继续重试）
function waitOnline() {
  if (navigator.onLine) return Promise.resolve();
  say($('#uploadMsg'), '等待网络恢复…');
  return new Promise((resolve) => window.addEventListener('online', resolve, { once: true }));
}

function updateNetBanner() {
  const banner = $('#netBanner');
  if (!banner) return;
  banner.classList.toggle('hidden', navigator.onLine);
  if (!navigator.onLine) banner.textContent = '当前离线：拍照、看题库都不受影响，上传会在联网后自动重试。';
}

// 客户端归一化：HEIC 解不开就明确提示；大图缩到长边 2000、统一转 jpeg（顺带按 EXIF 方向摆正）
const MAX_SIDE = 2000;

async function prepareImage(file) {
  if (!file.size) throw new Error('这张图是空的（0 字节）');
  const heic = /heic|heif/i.test(file.type) || /\.(heic|heif)$/i.test(file.name);
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    if (heic) {
      throw new Error('浏览器解不开 HEIC。请在 iPhone「设置 → 相机 → 格式」里选「兼容性最佳」，或者先把图片截图/转成 JPG 再传。');
    }
    return file; // 其它格式交给服务端判定，别在客户端拦
  }
  const { width, height } = bitmap;
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  if (scale === 1 && /jpeg|jpg/i.test(file.type || '')) {
    bitmap.close?.();
    return file;
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  if (!blob) return file;
  const name = file.name.replace(/\.[^.]+$/, '') || 'photo';
  return new File([blob], `${name}.jpg`, { type: 'image/jpeg' });
}

async function uploadOne(file, status) {
  const prepared = await prepareImage(file);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await waitOnline();
    try {
      const res = await api(`/api/images?status=${status}`, {
        method: 'POST',
        body: prepared,
        headers: { 'content-type': prepared.type || 'image/jpeg' },
      });
      return { res, prepared };
    } catch (err) {
      lastError = err;
      if (err.status && err.status < 500) throw err; // 4xx 重试没意义
      if (attempt < 3) await new Promise((r) => setTimeout(r, 700 * 2 ** (attempt - 1)));
    }
  }
  throw lastError ?? new Error('上传失败');
}

async function runUploadQueue() {
  const status = $('#uploadStatus').value;
  if (!pending.length || uploadBusy) return;
  uploadBusy = true;
  const total = pending.length;
  const done = [];
  const failed = [];
  const notes = [];
  say($('#uploadMsg'), `上传中… 0/${total}`);
  for (let i = 0; i < pending.length; i += 1) {
    const item = pending[i];
    item.state = 'uploading';
    renderPending();
    say($('#uploadMsg'), `上传中… ${i + 1}/${total}（${item.file.name}）`);
    try {
      const { res } = await uploadOne(item.file, status);
      item.state = 'done';
      done.push(item);
      if (res?.message) notes.push(res.message);
    } catch (err) {
      item.state = 'failed';
      item.error = err.message;
      failed.push({ item, message: err.message });
    }
    renderPending();
  }
  for (const item of done) {
    URL.revokeObjectURL(item.url);
    pending.splice(pending.indexOf(item), 1);
  }
  renderPending();
  uploadBusy = false;
  const lines = done.length ? [`已上传 ${done.length} 张，正在后台识别。`] : [];
  if (failed.length) lines.push(`失败 ${failed.length} 张：\n` + failed.map((f) => `· ${f.item.file.name}：${f.message}`).join('\n'));
  if (notes.length) lines.push(...notes);
  if (done.length) lines.push('识别完成后这一页会自动刷新。');
  if (lines.length) say($('#uploadMsg'), lines.join('\n'), failed.length ? 'error' : 'ok');
  if (done.length) {
    await loadImages();
    pollImages();
  }
}

let uploadBusy = false;


// ---------------- 手动录入 ----------------
let draft = null;

function initManual() {
  $('#draftBtn').addEventListener('click', async () => {
    const stem = $('#manualStem').value.trim();
    const msg = $('#manualMsg');
    if (stem.length < 2) return say(msg, '请先填写题目原文', 'error');
    say(msg, 'AI 生成中…');
    try {
      draft = await api('/api/manual/draft', { method: 'POST', body: { stem } });
      $('#draftBox').classList.remove('hidden');
      $('#draftAnswer').value = draft.answer ?? '';
      $('#draftExplanation').value = draft.explanation ?? '';
      $('#draftKnowledge').value = (draft.knowledgePoints ?? []).map((k) => k.name).join('、');
      say(msg, '草稿已生成，可修改后提交', 'ok');
    } catch (err) {
      say(msg, `生成失败：${err.message}`, 'error');
    }
  });

  $('#submitManualBtn').addEventListener('click', async () => {
    const msg = $('#manualMsg');
    const stem = $('#manualStem').value.trim();
    if (stem.length < 2) return say(msg, '题目原文不能为空', 'error');

    const names = $('#draftKnowledge').value
      .split(/[、,，;；\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const body = {
      stem,
      declaredStatus: $('#manualStatus').value,
      source: $('#manualSource').value.trim() || null,
      answer: $('#draftAnswer').value.trim() || null,
      explanation: $('#draftExplanation').value.trim() || null,
      knowledgePoints: names.map((name, i) => ({ name, role: i === 0 ? 'primary' : 'secondary' })),
    };
    if (draft?.subject) body.subjectName = draft.subject;
    if (draft?.questionType) body.questionType = draft.questionType;

    say(msg, '提交中…');
    try {
      const result = await api('/api/manual', { method: 'POST', body });
      say(
        msg,
        result.created ? '已新建题目并写入作答记录' : '命中已有题目（判重复用），已新增作答记录',
        'ok',
      );
    } catch (err) {
      say(msg, `提交失败：${err.message}`, 'error');
    }
  });
}

// ---------------- 练题 ----------------
async function initPractice() {
  const countInput = $('#pracCount');
  const setCount = (value) => {
    const n = Math.min(50, Math.max(1, Math.round(Number(value) || 10)));
    countInput.value = String(n);
    return n;
  };
  if (!countInput.dataset.customStepper) {
    countInput.dataset.customStepper = '1';
    $('#pracCountDown').addEventListener('click', () => setCount(Number(countInput.value) - 1));
    $('#pracCountUp').addEventListener('click', () => setCount(Number(countInput.value) + 1));
    countInput.addEventListener('input', () => { countInput.value = countInput.value.replace(/[^0-9]/g, '').slice(0, 2); });
    countInput.addEventListener('blur', () => setCount(countInput.value));
    countInput.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowUp') { event.preventDefault(); setCount(Number(countInput.value) + 1); }
      if (event.key === 'ArrowDown') { event.preventDefault(); setCount(Number(countInput.value) - 1); }
    });
    setCount(countInput.value);
  }
  const subjects = await api('/api/subjects').catch(() => []);
  const subjSel = $('#pracSubject');
  if (!subjSel.dataset.ready) {
    subjSel.dataset.ready = '1';
    for (const s of subjects) subjSel.append(new Option(`${s.name}（${s.question_count ?? 0}）`, s.id));
    subjSel.addEventListener('change', loadPracticeKnowledge);
    $('#pracStart').addEventListener('click', startPractice);
    $('#pracPaper').addEventListener('click', exportPaper);
    // 默认选中第一个有题的科目，省得用户多点一次
    const withQuestions = subjects.find((s) => (s.question_count ?? 0) > 0);
    if (withQuestions) subjSel.value = String(withQuestions.id);
    await loadPracticeKnowledge();
  }
}

async function loadPracticeKnowledge() {
  const subjectId = $('#pracSubject').value;
  const sel = $('#pracKnowledge');
  const keep = new Set([...sel.selectedOptions].map((o) => o.value).filter(Boolean));
  sel.innerHTML = '<option value="" disabled>选择知识点</option>';
  if (!subjectId) {
    sel.multiSelectSync?.();
    return;
  }
  const list = await api(`/api/knowledge?subjectId=${subjectId}`).catch(() => []);
  for (const k of list) {
    const opt = new Option(`${k.name}（${k.question_count ?? 0} 道）`, k.id);
    opt.disabled = (k.question_count ?? 0) === 0;
    sel.append(opt);
  }
  const first = [...sel.options].find((o) => o.value && !o.disabled);
  const restored = [...sel.options].filter((o) => keep.has(o.value) && !o.disabled);
  if (restored.length) restored.forEach((o) => { o.selected = true; });
  else if (first) first.selected = true;
  sel.multiSelectSync?.();
}

async function startPractice() {
  const knowledgeIds = [...$('#pracKnowledge').selectedOptions].map((o) => o.value).filter(Boolean);
  const box = $('#pracList');
  if (!knowledgeIds.length) return toast('请至少选择一个知识点', 'warn');
  box.innerHTML = '<div class="empty">抽题中…</div>';
  try {
    const knowledgeParam = encodeURIComponent(knowledgeIds.join(','));
    const result = await api(
      `/api/practice?knowledgeIds=${knowledgeParam}${$('#pracExclude').checked ? '&excludeDone=1' : ''}`,
    );
    box.innerHTML = '';
    if (!result.picked.length) {
      box.append(el('div', 'empty', '该知识点下还没有题目，可以先上传图片或手动录入。'));
      return;
    }
    result.picked.forEach((q, i) => box.append(practiceCard(q, i + 1)));
  } catch (err) {
    box.innerHTML = `<div class="empty">抽题失败：${err.message}</div>`;
  }
}

function practiceCard(q, index) {
  const card = el('div', 'item practice-card');
  card.append(stemNode(q.stem, { numbered: index }));
  card.append(el('div', 'sub', `已作答 ${q.answer_count} 次`));
  if (q.last_image_id) {
    const link = el('a', 'figure-link');
    link.href = `/api/images/${q.last_image_id}/file`;
    link.target = '_blank';
    link.rel = 'noreferrer';
    const thumb = el('img', 'shot');
    thumb.src = link.href;
    thumb.alt = '题目原图';
    link.append(thumb);
    card.append(link);
  }

  const actions = el('div', 'row');
  const answer = el('div', 'answer');
  answer.append(
    el('div', '', `答案：${q.answer ?? '（暂无）'}`),
    el('div', '', `解析：${q.explanation ?? '（暂无）'}`),
    ...(q.source ? [el('div', 'sub', `出处：${q.source}`)] : []),
  );

  const mark = async (status) => {
    try {
      await api('/api/practice/answer', { method: 'POST', body: { questionId: q.id, status } });
      card.classList.add('revealed');
      actions.innerHTML = '';
      actions.append(
        el('span', 'hint', status === 'correct' ? '已记为正确' : '已记为错误（错因由 AI 补生成，待复核）'),
      );
    } catch (err) {
      await uiAlert(err.message, '回填失败');
    }
  };

  const ok = el('button', 'btn small', '答对');
  ok.addEventListener('click', () => mark('correct'));
  const bad = el('button', 'btn danger small', '答错');
  bad.addEventListener('click', () => mark('wrong'));
  actions.append(ok, bad);
  card.append(actions, answer);
  return card;
}

// ---------------- 导出试卷 ----------------

const escHtml = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function paperQuestionHtml(q, index) {
  const { stem, options } = stemParts(q.stem);
  const stemHtml = escHtml(stem).replace(/\n/g, '<br />');
  const opts = options
    .map((opt) => {
      const m = /^([A-DＡ-Ｄ])[.、．]\s*(.*)$/.exec(opt);
      const no = m ? `${m[1]}.` : '';
      const body = m ? m[2] : opt;
      return `<div class="q-opt"><span class="q-opt-no">${escHtml(no)}</span><span>${escHtml(body)}</span></div>`;
    })
    .join('');
  // 解答题按题目长度给答题空间（大概每 2 行文字给一屏 18mm）
  const need = q.question_type === 'solution' || q.question_type === 'short' ? Math.min(70, 22 + stem.length / 12) : 0;
  const space = need ? `<div class="q-space" style="height:${need}mm"></div>` : '';
  return `<article class="q">
    <div class="q-head"><span class="q-no">${index}.</span><span class="q-tag">${QUESTION_TYPE_TEXT[q.question_type] ?? ''}</span></div>
    <div class="q-stem">${stemHtml}</div>
    ${opts}
    ${space}
  </article>`;
}

function paperAnswerHtml(q, index) {
  return `<div class="ans">
    <div class="ans-head"><span class="q-no">${index}.</span><span class="ans-answer">${escHtml(q.answer || '（暂无）')}</span></div>
    <div class="ans-exp">${escHtml(q.explanation || '（暂无解析）').replace(/\n/g, '<br />')}</div>
    ${q.source ? `<div class="ans-src">出处：${escHtml(q.source)}</div>` : ''}
  </div>`;
}

/** 生成一份可直接打印的试卷：第一页起是题目，答案解析单独另起一页 */
function paperHtml({ subjectName, knowledgeName, items, excludeDone }) {
  const today = new Date().toLocaleDateString('zh-CN');
  const title = `${subjectName || '题目'} · ${knowledgeName || '综合练习'}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escHtml(title)} · 试卷</title>
<link rel="stylesheet" href="/vendor/katex/katex.min.css" />
<style>
  @page { size: A4; margin: 16mm 15mm 14mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0 auto; max-width: 190mm; padding: 8mm 0 24mm;
    font-family: "Times New Roman", "Songti SC", "Noto Serif CJK SC", serif;
    color: #111; line-height: 1.75; font-size: 15px;
    background: #fff;
  }
  h1 { font-size: 20px; text-align: center; margin: 0 0 4px; letter-spacing: 0.05em; }
  .sub { text-align: center; font-size: 12.5px; color: #555; margin-bottom: 14px; }
  .meta { display: flex; gap: 24px; font-size: 13px; border-bottom: 1px solid #999; padding-bottom: 10px; margin-bottom: 16px; }
  .meta span { flex: 1; }
  .meta .line { display: inline-block; min-width: 90px; border-bottom: 1px solid #bbb; }
  .q { margin: 0 0 14px; page-break-inside: avoid; }
  .q-head { display: flex; align-items: baseline; gap: 8px; }
  .q-no { font-weight: 700; }
  .q-tag { font-size: 11.5px; color: #777; border: 1px solid #ccc; border-radius: 3px; padding: 0 4px; }
  .q-stem { margin: 2px 0 4px; }
  .q-opt { display: flex; gap: 6px; padding-left: 6mm; }
  .q-opt-no { flex: 0 0 auto; min-width: 5mm; color: #555; }
  .q-space { border-bottom: 1px dashed #ddd; margin: 4px 0 2px; }
  .answer-page { page-break-before: always; }
  .answer-page h2 { font-size: 17px; text-align: center; border-bottom: 1px solid #999; padding-bottom: 6px; margin-bottom: 14px; }
  .ans { margin-bottom: 12px; page-break-inside: avoid; }
  .ans-head { display: flex; gap: 8px; align-items: baseline; }
  .ans-answer { font-weight: 600; }
  .ans-exp { color: #333; font-size: 14px; }
  .ans-src { color: #777; font-size: 12.5px; }
  .bar { position: fixed; right: 16px; top: 16px; display: flex; gap: 8px; }
  .bar button {
    height: 34px; padding: 0 14px; border-radius: 8px; border: 1px solid #333;
    background: #fff; font-size: 14px; cursor: pointer;
  }
  .bar button.primary { background: #1b1d21; color: #fff; border-color: #1b1d21; }
  .foot { margin-top: 18px; font-size: 12px; color: #888; text-align: center; }
  @media print {
    .bar { display: none; }
    body { padding: 0; }
  }
</style>
</head>
<body>
<div class="bar no-print">
  <button class="primary" id="paperPrint">打印 / 另存为 PDF</button>
  <button id="paperClose">关闭</button>
</div>
<h1>${escHtml(title)}</h1>
<div class="sub">共 ${items.length} 题 · 导出日期 ${escHtml(today)}${excludeDone ? ' · 已排除做过的题' : ''}</div>
<div class="meta">
  <span>姓名：<span class="line"></span></span>
  <span>班级：<span class="line"></span></span>
  <span>得分：<span class="line"></span></span>
</div>
${items.map((q, i) => paperQuestionHtml(q, i + 1)).join('\n')}
<section class="answer-page">
  <h2>答案与解析</h2>
  ${items.map((q, i) => paperAnswerHtml(q, i + 1)).join('\n')}
  <div class="foot">题迹 · ${escHtml(today)}</div>
</section>
<script src="/vendor/katex/katex.min.js"></script>
<script src="/vendor/katex/contrib/auto-render.min.js"></script>
</body>
</html>`;
}

/**
 * 打印窗口里的公式排版。
 * 不写成内联 <script>：新窗口会继承主页面的 CSP（script-src 'self'），内联脚本会被拦掉；
 * 从打开方这边等外部脚本就绪后调用 renderMathInElement 更稳。
 */
function renderPaperMath(win, tries = 0) {
  try {
    if (win.renderMathInElement) {
      win.renderMathInElement(win.document.body, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '\\[', right: '\\]', display: true },
          { left: '$', right: '$', display: false },
          { left: '\\(', right: '\\)', display: false },
        ],
        throwOnError: false,
      });
      return;
    }
  } catch {
    return;
  }
  if (tries < 50) setTimeout(() => renderPaperMath(win, tries + 1), 60);
}

async function exportPaper() {
  const selected = [...$('#pracKnowledge').selectedOptions].filter((o) => o.value);
  const knowledgeIds = selected.map((o) => o.value);
  if (!knowledgeIds.length) return toast('请至少选择一个知识点', 'warn');
  const count = Math.min(50, Math.max(1, Number($('#pracCount').value) || 10));
  const subjectName = $('#pracSubject').selectedOptions[0]?.textContent ?? '';
  const knowledgeName = selected.map((o) => o.textContent).join('、');
  const excludeDone = $('#pracExclude').checked;
  let result;
  try {
    result = await api(
      `/api/practice?knowledgeIds=${encodeURIComponent(knowledgeIds.join(','))}&count=${count}${excludeDone ? '&excludeDone=1' : ''}`,
    );
  } catch (err) {
    return toast(`导出失败：${err.message}`, 'error');
  }
  if (!result.picked.length) return toast('所选知识点下还没有题目', 'warn');
  const win = window.open('', '_blank');
  if (!win) return uiAlert('浏览器拦截了新窗口。请允许本站打开弹出窗口，然后再点一次导出。', '无法导出试卷');
  win.document.open();
  win.document.write(
    paperHtml({ subjectName, knowledgeName, items: result.picked, excludeDone }),
  );
  win.document.close();
  // 不用内联 onclick（会被 CSP 拦），从这边挂事件
  win.document.getElementById('paperPrint')?.addEventListener('click', () => win.print());
  win.document.getElementById('paperClose')?.addEventListener('click', () => win.close());
  renderPaperMath(win);
}

// ---------------- 题库 ----------------
const library = { offset: 0, total: 0, items: [] };
// #library?q=<id> 打开时自动展开这道题
let pendingQuestionId = new URLSearchParams((location.hash.split('?')[1] ?? '').trim()).get('q');
let libraryInitialized = false;

async function initLibrary() {
  libraryInitialized = true;
  const sel = $('#libSubject');
  if (!sel.dataset.ready) {
    sel.dataset.ready = '1';
    const subjects = await api('/api/subjects').catch(() => []);
    for (const s of subjects) sel.append(new Option(s.name, s.id));
    $('#libSearch').addEventListener('click', () => loadLibrary({ reset: true }));
    $('#libKeyword').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadLibrary({ reset: true });
    });
    $('#libMore').addEventListener('click', () => loadLibrary());
    sel.addEventListener('change', async () => {
      await loadLibKnowledge();
      loadLibrary({ reset: true });
    });
    $('#libKnowledge').addEventListener('change', () => loadLibrary({ reset: true }));
    await loadLibKnowledge();
  }
  if (!library.items.length) await loadLibrary({ reset: true });
}

async function loadLibKnowledge() {
  const subjectId = $('#libSubject').value;
  const sel = $('#libKnowledge');
  const keep = sel.value;
  sel.innerHTML = '<option value="">全部知识点</option>';
  const list = await api(`/api/knowledge${subjectId ? `?subjectId=${subjectId}` : ''}`).catch(() => []);
  for (const k of list) sel.append(new Option(`${k.name}（${k.question_count ?? 0}）`, k.id));
  if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
}

function libraryParams(offset) {
  const params = new URLSearchParams();
  if ($('#libSubject').value) params.set('subjectId', $('#libSubject').value);
  if ($('#libStatus').value) params.set('status', $('#libStatus').value);
  if ($('#libKnowledge').value) params.set('knowledgeId', $('#libKnowledge').value);
  if ($('#libKeyword').value.trim()) params.set('q', $('#libKeyword').value.trim());
  params.set('limit', '20');
  params.set('offset', String(offset));
  return params;
}

async function loadLibrary({ reset = false } = {}) {
  const box = $('#libList');
  if (reset) {
    library.offset = 0;
    library.items = [];
    box.innerHTML = '<div class="empty">加载中…</div>';
  }
  try {
    const result = await api(`/api/questions?${libraryParams(library.offset)}`);
    library.items = library.items.concat(result.items);
    library.total = result.total;
    library.offset += result.items.length;
    renderLibraryList();
    loadLibraryStats();
  } catch (err) {
    box.innerHTML = `<div class="empty">加载失败：${err.message}</div>`;
  }
}

async function loadLibraryStats() {
  const box = $('#libStats');
  if (!box) return;
  try {
    const [all, review, invalid] = await Promise.all([
      api('/api/questions?limit=1'),
      api('/api/questions?status=needs_review&limit=1'),
      api('/api/questions?status=invalid&limit=1'),
    ]);
    const tiles = [
      ['题目总数', all.total, ''],
      ['待审阅', review.total, review.total ? 'warn' : ''],
      ['已作废', invalid.total, ''],
    ];
    box.innerHTML = '';
    for (const [label, value, kind] of tiles) {
      const tile = el('div', `stat ${kind}`.trim());
      tile.append(el('div', 'stat-value', String(value ?? 0)));
      tile.append(el('div', 'stat-label', label));
      box.append(tile);
    }
  } catch {
    box.innerHTML = '';
  }
}

function renderLibraryList() {
  const box = $('#libList');
  box.innerHTML = '';
  if (!library.items.length) box.append(el('div', 'empty', '没有符合条件的题目。'));
  for (const q of library.items) {
    const node = el('div', 'item clickable');
    const head = el('div', 'head');
    const text = el('div');
    text.append(el('div', 'title', stemLine(q.stem)));
    const kp = (q.knowledge ?? []).map((k) => k.name).join('、');
    const sub = el('div', 'sub');
    sub.append(el('span', 'chip', q.subject_name ?? '未分类'));
    sub.append(el('span', 'sub-meta', `作答 ${q.answer_count} · 错误 ${q.wrong_count}`));
    if (kp) sub.append(el('span', 'sub-kp', kp));
    text.append(sub);
    head.append(text);
    const right = el('div', 'row');
    if (q.status !== 'normal') right.append(badge(QUESTION_STATUS_TEXT[q.status] ?? q.status, 'warn'));
    const open = el('button', 'btn ghost small', '详情');
    right.append(open);
    head.append(right);
    node.append(head);

    const detail = el('div', 'detail hidden');
    node.append(detail);
    const toggle = async () => {
      detail.classList.toggle('hidden');
      const opened = !detail.classList.contains('hidden');
      node.classList.toggle('open', opened);
      open.textContent = opened ? '收起' : '详情';
      if (opened) await showQuestionDetail(q.id, detail);
    };
    open.addEventListener('click', (e) => {
      e.stopPropagation();
      toggle();
    });
    node.addEventListener('click', toggle);
    node.tabIndex = 0;
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggle();
      }
    });
    detail.addEventListener('click', (e) => e.stopPropagation());
    box.append(node);
    // 深链 #library?q=<id>：进来就把这道题展开
    if (pendingQuestionId && q.id === pendingQuestionId) {
      pendingQuestionId = null;
      setTimeout(() => toggle().catch(() => {}), 0);
    }
  }
  $('#libMore').classList.toggle('hidden', library.items.length >= library.total);
}

/**
 * 题目详情（内联展开）。host 是这一行里的容器，不再单开一块"底部详情"。
 */
async function showQuestionDetail(questionId, host) {
  host.innerHTML = '<div class="empty">加载中…</div>';
  let d;
  try {
    d = await api(`/api/questions/${questionId}`);
  } catch (err) {
    host.innerHTML = '';
    host.append(el('div', 'empty', `加载失败：${err.message}`));
    return;
  }
  const paint = (detail) => {
    host.innerHTML = '';
    host.append(stemNode(detail.stem));
    host.append(
      el('div', 'sub', `${detail.subject_name ?? '未分类'} · ${QUESTION_STATUS_TEXT[detail.status] ?? detail.status} · 作答 ${detail.answers?.length ?? 0} 次`),
    );
    host.append(el('div', 'body', `答案：${detail.answer ?? '（暂无）'}`));
    host.append(el('div', 'body', `解析：${detail.explanation ?? '（暂无）'}`));
    host.append(el('div', 'body', `出处：${detail.source ?? '（无）'}`));
    host.append(
      el(
        'div',
        'sub',
        `知识点：${
          (detail.knowledge ?? []).map((k) => `${k.name}（${k.role === 'primary' ? '主' : '次'}）`).join('、') || '（无）'
        }`,
      ),
    );
    if (detail.answers?.length) {
      host.append(
        el(
          'div',
          'sub',
          `最近作答：${detail.answers
            .slice(0, 3)
            .map(
              (a) =>
                `${STATUS_TEXT[a.status] ?? a.status}${a.student_answer ? `「${a.student_answer}」` : ''}${a.cause ? `（${a.cause}）` : ''} · ${new Date(a.answered_at).toLocaleString()}`,
            )
            .join('；')}`,
        ),
      );
    }
    // 带配图的题：文字里只有"如图"，图形还在原照片上，给一个缩略图入口
    const flagged =
      String(detail.review_flags ?? '').includes('has_figure') || /如图|图所示|图形|下图|上图/.test(detail.stem ?? '');
    const figureImage = flagged ? (detail.answers ?? []).find((a) => a.image_id)?.image_id : null;
    if (figureImage) {
      const row = el('div', 'figure-row');
      const link = el('a', 'figure-link');
      link.href = `/api/images/${figureImage}/file`;
      link.target = '_blank';
      link.rel = 'noreferrer';
      const thumb = el('img', 'shot');
      thumb.src = link.href;
      thumb.alt = '题目原图';
      link.append(thumb);
      row.append(link, el('span', 'hint', '这道题带配图，点开看原图'));
      host.append(row);
    }
    if (detail.decisions?.length) {
      host.append(
        el(
          'div',
          'sub',
          `判重留痕：${detail.decisions.map((x) => `${TRIGGER_TEXT[x.trigger] ?? x.trigger} · ${CONCLUSION_TEXT[x.conclusion] ?? x.conclusion}`).join('；')}`,
        ),
      );
    }

    const actions = el('div', 'row');
    if (isAdmin()) {
      const edit = el('button', 'btn ghost small', '编辑');
      edit.addEventListener('click', () => paintForm(detail));
      actions.append(edit);

      const willInvalid = detail.status !== 'invalid';
      const toggle = el('button', 'btn ghost small', willInvalid ? '作废' : '恢复');
      toggle.title = willInvalid ? '作废后不参与练习与错题，作答记录保留' : '恢复为正常状态';
      toggle.addEventListener('click', async () => {
        if (!(await uiConfirm(willInvalid ? '作废后不再参与练习，已有作答记录会保留。' : '恢复后重新参与题库、练习与错题视图。', {
          title: willInvalid ? '作废这道题？' : '恢复这道题？',
          confirmText: willInvalid ? '作废' : '恢复',
          danger: willInvalid,
        }))) return;
        try {
          await api(`/api/questions/${detail.id}`, {
            method: 'PATCH',
            body: { status: willInvalid ? 'invalid' : 'normal' },
          });
          await loadLibrary({ reset: true });
        } catch (err) {
          await uiAlert(err.message, '操作失败');
        }
      });
      actions.append(toggle);

      const remove = el('button', 'btn danger small', '删除');
      remove.addEventListener('click', async () => {
        const count = detail.answers?.length ?? 0;
        const tip = count
          ? `删除这道题？它的 ${count} 条作答记录会一起删掉，原图保留。\n\n（判重留痕会保留，但不再指向任何题目）`
          : '删除这道题？';
        if (!(await uiConfirm(tip, { title: '删除这道题？', confirmText: '确认删除', danger: true }))) return;
        remove.disabled = true;
        try {
          await api(`/api/questions/${detail.id}?withAnswers=1`, { method: 'DELETE' });
          library.items = library.items.filter((x) => x.id !== detail.id);
          library.total = Math.max(0, library.total - 1);
          await loadLibrary({ reset: true });
        } catch (err) {
          remove.disabled = false;
          toast(`删除失败：${err.message}`, 'error');
        }
      });
      actions.append(remove);
    }
    host.append(actions);
  };

  const paintForm = (detail) => {
    host.innerHTML = '';
    const form = el('div', 'editor');
    const subjectsSel = el('select');
    api('/api/subjects')
      .catch(() => [])
      .then((subjects) => {
        for (const s of subjects) {
          const opt = el('option', '', s.name);
          opt.value = String(s.id);
          if (s.id === detail.subject_id) opt.selected = true;
          subjectsSel.append(opt);
        }
      });
    const stem = textArea(detail.stem, 3);
    const answer = textInput(detail.answer);
    const explanation = textArea(detail.explanation, 2);
    const source = textInput(detail.source);
    const knowledge = textInput((detail.knowledge ?? []).map((k) => k.name).join(', '));

    form.append(
      field('科目', subjectsSel),
      field('题干', stem),
      field('答案', answer),
      field('解析', explanation),
      field('出处', source),
      field('知识点（逗号分隔，第一个为主）', knowledge),
    );
    const row = el('div', 'row');
    const save = el('button', 'btn primary small', '保存');
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        const points = knowledge.value
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((name, i) => ({ name, role: i === 0 ? 'primary' : 'secondary' }));
        await api(`/api/questions/${detail.id}`, {
          method: 'PATCH',
          body: {
            subjectId: subjectsSel.value ? Number(subjectsSel.value) : undefined,
            stem: stem.value,
            answer: answer.value,
            explanation: explanation.value,
            source: source.value,
            knowledgePoints: points,
          },
        });
        await loadLibrary({ reset: true });
      } catch (err) {
        save.disabled = false;
        toast(`保存失败：${err.message}`, 'error');
      }
    });
    const cancel = el('button', 'btn ghost small', '取消');
    cancel.addEventListener('click', () => paint(detail));
    row.append(save, cancel);
    form.append(row);
    host.append(form);
  };

  paint(d);
}

// ---------------- 错题 ----------------
async function initWrong() {
  const sel = $('#wrongSubject');
  if (!sel.dataset.ready) {
    sel.dataset.ready = '1';
    const subjects = await api('/api/subjects').catch(() => []);
    for (const s of subjects) sel.append(new Option(s.name, s.id));
    $('#wrongSearch').addEventListener('click', loadWrong);
  }
  await loadWrong();
}

async function loadWrong() {
  const box = $('#wrongList');
  const params = new URLSearchParams();
  if ($('#wrongSubject').value) params.set('subjectId', $('#wrongSubject').value);
  if ($('#wrongCause').value.trim()) params.set('cause', $('#wrongCause').value.trim());
  box.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const result = await api(`/api/wrong?${params}`);
    box.innerHTML = '';
    if (!result.items.length) {
      box.append(el('div', 'empty', '没有符合条件的错题。'));
      return;
    }
    for (const item of result.items) {
      const node = el('div', 'item clickable');
      const head = el('div', 'head');
      const text = el('div');
      text.append(el('div', 'title', stemLine(item.stem)));
      text.append(
        el(
          'div',
          'sub',
          [item.subject_name ?? '未分类', `错因 ${item.cause ?? '未标注'}`, new Date(item.answered_at).toLocaleString()]
            .filter(Boolean)
            .join(' · '),
        ),
      );
      head.append(text, badge(item.cause_origin === 'ai_guessed' ? 'AI 推测' : '手标'));
      const detail = el('div', 'detail hidden');
      node.append(head, detail);
      const toggle = async () => {
        detail.classList.toggle('hidden');
        if (!detail.classList.contains('hidden')) await showWrongDetail(item.id, detail);
      };
      node.addEventListener('click', toggle);
      detail.addEventListener('click', (e) => e.stopPropagation());
      box.append(node);
    }
  } catch (err) {
    box.innerHTML = `<div class="empty">加载失败：${err.message}</div>`;
  }
}

async function showWrongDetail(answerId, host) {
  host.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const d = await api(`/api/wrong/${answerId}`);
    host.innerHTML = '';
    host.append(el('div', 'body', '题目：'));
    host.append(stemNode(d.question.stem));
    if (d.answer.student_answer) {
      host.append(el('div', 'body', `你的作答：${d.answer.student_answer}`));
    }
    host.append(el('div', 'body', `答案：${d.question.answer ?? '（暂无）'}`));
    host.append(el('div', 'body', `解析：${d.question.explanation ?? '（暂无）'}`));
    host.append(el('div', 'body', `错因：${d.answer.cause ?? '（未标注）'}`));
    host.append(
      el(
        'div',
        'sub',
        `知识点：${d.knowledge.map((k) => `${k.name}（${k.role === 'primary' ? '主' : '次'}）`).join('、') || '（无）'}`,
      ),
    );
    if (d.image) {
      const img = el('img', 'thumb');
      img.src = `/api/images/${d.image.id}/file`;
      img.alt = '原图';
      img.style.width = '84px';
      img.style.height = '84px';
      img.addEventListener('click', () => window.open(img.src, '_blank'));
      host.append(img);
    }
  } catch (err) {
    host.innerHTML = `<div class="empty">加载失败：${err.message}</div>`;
  }
}

// ---------------- 审查：内联编辑（v2 §10.4 可编辑范围） ----------------
function field(label, control) {
  const wrap = el('label', 'field');
  wrap.append(el('span', '', label), control);
  return wrap;
}

function textInput(value, placeholder) {
  const input = el('input');
  input.type = 'text';
  input.value = value ?? '';
  if (placeholder) input.placeholder = placeholder;
  return input;
}

function textArea(value, rows = 2) {
  const area = el('textarea');
  area.rows = rows;
  area.value = value ?? '';
  return area;
}

/** 题目类审查项：科目 / 题干 / 答案 / 解析 / 出处 / 知识点 全部可改 */
function questionEditor(item) {
  const wrap = el('div', 'editor hidden');
  const toggle = el('button', 'btn ghost small', '编辑题目');
  toggle.addEventListener('click', async () => {
    if (!wrap.dataset.ready) {
      wrap.innerHTML = '<div class="hint">加载中…</div>';
      try {
        const [detail, subjects] = await Promise.all([
          api(`/api/questions/${item.target_id}`),
          api('/api/subjects'),
        ]);
        const subjectSel = el('select');
        for (const s of subjects) {
          const opt = el('option', '', s.name);
          opt.value = String(s.id);
          if (s.id === detail.subject_id) opt.selected = true;
          subjectSel.append(opt);
        }
        const stem = textArea(detail.stem, 3);
        const answer = textInput(detail.answer);
        const explanation = textArea(detail.explanation, 2);
        const source = textInput(detail.source);
        const kp = textInput(
          (detail.knowledge ?? []).map((k) => k.name).join('，'),
          '知识点，多个用逗号分隔（第一个为主）',
        );
        const msg = el('span', 'msg');
        const save = el('button', 'btn primary small', '保存');
        save.addEventListener('click', async () => {
          try {
            const knowledgePoints = kp.value
              .split(/[，,、;；\s]+/)
              .map((s) => s.trim())
              .filter(Boolean)
              .map((name, i) => ({ name, role: i === 0 ? 'primary' : 'secondary' }));
            await api(`/api/questions/${item.target_id}`, {
              method: 'PATCH',
              body: {
                subjectId: Number(subjectSel.value),
                stem: stem.value,
                answer: answer.value || null,
                explanation: explanation.value || null,
                source: source.value || null,
                knowledgePoints,
              },
            });
            loadReview();
          } catch (err) {
            say(msg, err.message, 'error');
          }
        });

        wrap.innerHTML = '';
        wrap.append(
          field('科目', subjectSel),
          field('题干', stem),
          field('答案', answer),
          field('解析', explanation),
          field('出处', source),
          field('知识点', kp),
        );
        const row = el('div', 'row');
        row.append(save, msg);
        wrap.append(row);
        wrap.dataset.ready = '1';
      } catch (err) {
        wrap.innerHTML = `<div class="hint">加载失败：${err.message}</div>`;
        return;
      }
    }
    wrap.classList.toggle('hidden');
  });
  return { toggle, wrap };
}

/** 作答记录类审查项：错因可改（cause_origin 记为 manual） */
function causeEditor(item, target) {
  const wrap = el('div', 'editor hidden');
  const toggle = el('button', 'btn ghost small', '编辑错因');
  const input = textInput(target.cause, '例如：计算错误');
  const msg = el('span', 'msg');
  const save = el('button', 'btn primary small', '保存');
  save.addEventListener('click', async () => {
    try {
      await api(`/api/answers/${item.target_id}`, {
        method: 'PATCH',
        body: { cause: input.value.trim() || null },
      });
      loadReview();
    } catch (err) {
      say(msg, err.message, 'error');
    }
  });
  const row = el('div', 'row');
  row.append(save, msg);
  wrap.append(field('错因', input), row);
  toggle.addEventListener('click', () => wrap.classList.toggle('hidden'));
  return { toggle, wrap };
}

// ---------------- 审查 ----------------
const batch = { selected: new Set(), questionId: null, booted: false };

async function loadReview() {
  const box = $('#reviewList');
  batch.selected.clear();
  updateBatchApply();
  box.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const kind = $('#reviewKind')?.value ?? '';
    const items = await api(`/api/review${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`);
    box.innerHTML = '';
    if (!items.length) {
      box.append(el('div', 'empty', '暂无待审查项。'));
      return;
    }
    for (const item of items) {
      const node = el('div', 'item');
      const head = el('div', 'head');
      head.append(badge(REVIEW_KIND_TEXT[item.kind] ?? item.kind, 'warn'));
      head.append(el('div', 'title', item.reason));
      const right = el('div', 'row');
      if (item.kind === 'answer' && item.target_type === 'answer_record') {
        const pick = document.createElement('input');
        pick.type = 'checkbox';
        pick.title = '选中后可批量改挂';
        pick.addEventListener('change', () => {
          if (pick.checked) batch.selected.add(item.id);
          else batch.selected.delete(item.id);
          updateBatchApply();
        });
        right.append(pick);
      }
      right.append(badge(`风险 ${item.risk ?? '—'}`, 'warn'));
      head.append(right);
      node.append(head);
      const t = item.target ?? {};
      const summary =
        item.target_type === 'answer_record'
          ? `作答：#${item.target_id} · ${t.stem ?? ''}`
          : item.target_type === 'image'
            ? `图片：${String(t.sha256 ?? '').slice(0, 10)}… · ${IMAGE_STATUS_TEXT[t.status] ?? t.status ?? ''}`
            : item.target_type === 'processing_attempt'
              ? `处理尝试 #${t.attempt_no ?? ''} · ${ATTEMPT_STATUS_TEXT[t.status] ?? t.status ?? ''}${t.error ? ` · ${t.error}` : ''}`
              : item.target_type === 'question'
                ? `题目：${t.stem ?? item.target_id}`
                : `${item.target_type}：${item.target_id}`;
      node.append(el('div', 'sub', summary));

      const actions = el('div', 'row');
      const done = el('button', 'btn primary small', '标记已处理');
      done.addEventListener('click', async () => {
        await api(`/api/review/${item.id}/resolve`, { method: 'POST', body: { status: 'resolved' } });
        loadReview();
      });
      const ignore = el('button', 'btn ghost small', '忽略');
      ignore.addEventListener('click', async () => {
        await api(`/api/review/${item.id}/resolve`, { method: 'POST', body: { status: 'ignored' } });
        loadReview();
      });
      actions.append(done, ignore);
      node.append(actions);

      if (item.target_type === 'question' && item.target_id) {
        const ed = questionEditor(item);
        actions.append(ed.toggle);
        node.append(ed.wrap);
      }
      if (item.target_type === 'answer_record' && item.target_id) {
        const ed = causeEditor(item, t);
        actions.append(ed.toggle);
        node.append(ed.wrap);
        const edit = el('button', 'btn ghost small', '在题库里看这道题');
        edit.addEventListener('click', async () => {
          try {
            const d = await api(`/api/wrong/${item.target_id}`);
            goto('library');
            $('#libKeyword').value = d.question.stem.slice(0, 24);
            await loadLibrary({ reset: true });
          } catch (err) {
            await uiAlert(err.message, '加载失败');
          }
        });
        actions.append(edit);
      }
      box.append(node);
    }
  } catch (err) {
    box.innerHTML = `<div class="empty">加载失败：${err.message}</div>`;
  }
}

function updateBatchApply() {
  const btn = $('#batchApply');
  if (!btn) return;
  btn.textContent = `批量改挂（${batch.selected.size}）`;
  btn.disabled = batch.selected.size === 0 || !batch.questionId;
}

async function searchBatchCandidates() {
  const box = $('#batchCandidates');
  const kw = $('#batchKeyword').value.trim();
  box.innerHTML = '<div class="empty">搜索中…</div>';
  try {
    const data = await api(`/api/questions?limit=8${kw ? `&q=${encodeURIComponent(kw)}` : ''}`);
    const items = data.items ?? [];
    box.innerHTML = '';
    if (!items.length) {
      box.append(el('div', 'empty', kw ? '没有匹配的题目。' : '题库还是空的，先上传或手动录入。'));
      return;
    }
    for (const q of items) {
      const node = el('div', 'item');
      node.append(el('div', 'title', stemLine(q.stem)));
      node.append(el('div', 'sub', `${q.subject_name ?? ''} · ${QUESTION_STATUS_TEXT[q.status] ?? q.status} · 作答 ${q.answer_count ?? 0} 次`));
      const picked = batch.questionId === q.id;
      const pick = el('button', picked ? 'btn primary small' : 'btn ghost small', picked ? '已选中' : '选为目标');
      pick.addEventListener('click', () => {
        batch.questionId = q.id;
        $('#batchMsg').textContent = `目标题目：${q.stem.slice(0, 40)}`;
        box.innerHTML = '';
        updateBatchApply();
      });
      const row = el('div', 'row');
      row.append(pick);
      node.append(row);
      box.append(node);
    }
  } catch (err) {
    box.innerHTML = `<div class="empty">搜索失败：${err.message}</div>`;
  }
}

async function applyBatchRetarget() {
  const ids = [...batch.selected];
  if (!ids.length || !batch.questionId) return;
  const btn = $('#batchApply');
  btn.disabled = true;
  try {
    const r = await api('/api/review/batch-retarget', {
      method: 'POST',
      body: { ids, questionId: batch.questionId },
    });
    const moved = r.moved?.length ?? 0;
    const skipped = r.skipped?.length ?? 0;
    $('#batchMsg').textContent = `已改挂 ${moved} 条${skipped ? `，跳过 ${skipped} 条` : ''}`;
    batch.questionId = null;
    await loadReview();
    await searchBatchCandidates();
  } catch (err) {
    $('#batchMsg').textContent = `批量改挂失败：${err.message}`;
  } finally {
    updateBatchApply();
  }
}

function initReview() {
  if (batch.booted) return;
  batch.booted = true;
  $('#batchSearch').addEventListener('click', searchBatchCandidates);
  $('#batchKeyword').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchBatchCandidates();
  });
  $('#batchApply').addEventListener('click', applyBatchRetarget);
  $('#reviewKind').addEventListener('change', loadReview);
}

// ---------------- 用户（仅管理员） ----------------
function renderUserBox() {
  const box = $('#userBox');
  box.innerHTML = '';
  if (!currentUser) return;
  box.append(
    el('span', 'who', currentUser.username),
    badge(currentUser.role === 'admin' ? '管理员' : '普通用户', currentUser.role === 'admin' ? 'done' : ''),
  );
  const pwd = el('button', 'btn ghost small', '改密码');
  pwd.addEventListener('click', async () => {
    const current = await uiPrompt('请输入当前密码', { title: '修改密码', type: 'password', autocomplete: 'current-password' });
    if (!current) return;
    const next = await uiPrompt('请输入新密码，至少 8 位', { title: '设置新密码', type: 'password', autocomplete: 'new-password', placeholder: '至少 8 位' });
    if (!next) return;
    try {
      await api('/api/auth/password', { method: 'POST', body: { current, next } });
      toast('密码已修改', 'ok');
    } catch (err) {
      toast(`修改失败：${err.message}`, 'error');
    }
  });
  box.append(pwd);
  const out = el('button', 'btn ghost small', '退出');
  out.addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      /* 退出失败也照样回登录页 */
    }
    location.replace('/login.html');
  });
  box.append(out);
}

async function initUsers() {
  if (!isAdmin()) return;
  const box = $('#userList');
  box.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const users = await api('/api/users');
    box.innerHTML = '';
    for (const u of users) {
      const row = el('div', 'item');
      const head = el('div', 'head');
      head.append(el('div', 'title', u.username));
      head.append(badge(u.role === 'admin' ? '管理员' : '普通用户', u.role === 'admin' ? 'done' : ''));
      if (u.status === 'disabled') head.append(badge('已停用', 'danger'));
      if (u.id === currentUser?.id) head.append(badge('当前账号', 'processing'));
      head.append(el('span', 'sub', u.last_login_at ? `最近登录 ${new Date(u.last_login_at).toLocaleString()}` : '从未登录'));
      const row2 = el('div', 'row');
      if (u.id !== currentUser?.id) {
        const toggleRole = el('button', 'btn ghost small', u.role === 'admin' ? '降为普通用户' : '设为管理员');
        toggleRole.addEventListener('click', async () => {
          try {
            await api(`/api/users/${u.id}`, {
              method: 'PATCH',
              body: { role: u.role === 'admin' ? 'user' : 'admin' },
            });
            await initUsers();
          } catch (err) {
            say($('#nuMsg'), err.message, 'error');
          }
        });
        const toggleStatus = el('button', 'btn ghost small', u.status === 'active' ? '停用' : '启用');
        toggleStatus.addEventListener('click', async () => {
          try {
            await api(`/api/users/${u.id}`, {
              method: 'PATCH',
              body: { status: u.status === 'active' ? 'disabled' : 'active' },
            });
            await initUsers();
          } catch (err) {
            say($('#nuMsg'), err.message, 'error');
          }
        });
        const reset = el('button', 'btn ghost small', '重置密码');
        reset.addEventListener('click', async () => {
          const next = await uiPrompt(`给 ${u.username} 设置新密码，至少 8 位`, { title: '重置密码', type: 'password', autocomplete: 'new-password', placeholder: '至少 8 位' });
          if (!next) return;
          try {
            await api(`/api/users/${u.id}`, { method: 'PATCH', body: { password: next } });
            say($('#nuMsg'), `已重置 ${u.username} 的密码（该用户已下线）`, 'ok');
          } catch (err) {
            say($('#nuMsg'), err.message, 'error');
          }
        });
        row2.append(toggleRole, toggleStatus, reset);
      }
      row.append(head, row2);
      box.append(row);
    }
    if (!users.length) box.append(el('div', 'empty', '还没有账号。'));
  } catch (err) {
    box.innerHTML = `<div class="empty">加载失败：${err.message}</div>`;
  }
}

function initUsersForm() {
  const btn = $('#nuCreate');
  if (!btn || btn.dataset.ready) return;
  btn.dataset.ready = '1';
  const submit = async () => {
    const username = $('#nuName').value.trim();
    const password = $('#nuPassword').value;
    if (!username || !password) {
      say($('#nuMsg'), '用户名和初始密码都要填', 'error');
      return;
    }
    try {
      await api('/api/users', { method: 'POST', body: { username, password, role: $('#nuRole').value } });
      $('#nuName').value = '';
      $('#nuPassword').value = '';
      say($('#nuMsg'), `已添加 ${username}`, 'ok');
      await initUsers();
    } catch (err) {
      say($('#nuMsg'), err.message, 'error');
    }
  };
  btn.addEventListener('click', submit);
  $('#nuPassword').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
}

// ---------------- boot ----------------
async function loadAiBanner() {
  const node = $('#aiBanner');
  try {
    const health = await api('/api/health');
    const ai = health.ai ?? {};
    if (ai.provider === 'mock') {
      node.className = 'banner warn';
      node.innerHTML =
        '当前识别用的是 <b>mock 演示模式</b>（哈希造题，不是真识别）。想真识别：设置 ' +
        '<code>AI_PROVIDER=openai</code>、<code>AI_BASE_URL</code>、<code>AI_MODEL</code>、<code>AI_API_KEY</code> 后重启，' +
        '见 README「接入真实识别」。';
      return;
    }
    if (ai.configured === false) {
      node.className = 'banner warn';
      node.textContent = `识别模型 ${ai.model} 未配置 API key（AI_API_KEY），上传会失败并在列表里显示原因。`;
      return;
    }
    node.className = 'banner';
    node.textContent = `识别模型：${ai.model}（${ai.baseUrl ?? ''}）${health.autoProcessOnUpload ? ' · 上传即自动识别' : ' · 自动识别已关闭'}`;
  } catch {
    node.classList.add('hidden');
  }
}

async function boot() {
  try {
    const me = await api('/api/auth/me');
    currentUser = me?.user ?? null;
    if (!currentUser) {
      location.replace('/login.html');
      return;
    }
  } catch {
    location.replace('/login.html');
    return;
  }
  renderUserBox();
  applyRole();
  initCustomSelects();
  initUsersForm();
  initTabs();
  initUpload();
  initManual();
  initReview();
  loadAiBanner();
  initMath().catch(() => {});
  // Esc 收起所有展开的行，顺手把焦点退回行本身
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    $$('.item.open').forEach((row) => {
      const btn = row.querySelector(':scope > .head button');
      if (btn) btn.click();
      else row.classList.remove('open');
    });
  });
}

boot();
