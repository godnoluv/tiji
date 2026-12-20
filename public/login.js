const $ = (sel) => document.querySelector(sel);

async function jsonFetch(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
    ...options,
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    /* 非 JSON 响应（比如 502）走下面的兜底 */
  }
  if (!res.ok || payload?.ok === false) {
    const err = new Error(payload?.error ?? `请求失败（${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return payload?.data;
}

function setMsg(node, text, kind = '') {
  node.textContent = text;
  node.className = kind ? `auth-msg ${kind}` : 'auth-msg';
}

// 已经登录过就直接进主页
jsonFetch('/api/auth/me')
  .then((data) => {
    if (data?.user) location.replace('/');
  })
  .catch(() => {});

// ---------------- 登录 ----------------
$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const btn = $('#loginBtn');
  const msg = $('#loginMsg');
  const username = $('#username').value.trim();
  const password = $('#password').value;
  if (!username || !password) {
    setMsg(msg, '用户名和密码都要填', 'error');
    return;
  }
  btn.disabled = true;
  btn.textContent = '登录中…';
  setMsg(msg, '');
  try {
    await jsonFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    location.replace('/');
  } catch (err) {
    setMsg(msg, err.message, 'error');
    btn.disabled = false;
    btn.textContent = '登录';
    $('#password').select();
  }
});

// ---------------- 注册 ----------------
$('#registerForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const btn = $('#registerBtn');
  const msg = $('#regMsg');
  const username = $('#regUsername').value.trim();
  const password = $('#regPassword').value;
  const again = $('#regPassword2').value;

  if (!username || !password) {
    setMsg(msg, '用户名和密码都要填', 'error');
    return;
  }
  if (password !== again) {
    setMsg(msg, '两次输入的密码不一样', 'error');
    $('#regPassword2').select();
    return;
  }
  if (password.length < 8) {
    setMsg(msg, '密码至少 8 位', 'error');
    return;
  }

  btn.disabled = true;
  btn.textContent = '注册中…';
  setMsg(msg, '');
  try {
    await jsonFetch('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    location.replace('/');
  } catch (err) {
    setMsg(msg, err.message, 'error');
    btn.disabled = false;
    btn.textContent = '注册并登录';
  }
});

// ---------------- 两个面板互切 ----------------
function showRegister(show) {
  $('#loginForm').classList.toggle('hidden', show);
  $('#registerForm').classList.toggle('hidden', !show);
  if (show) $('#regUsername').focus();
  else $('#username').focus();
}

$('#toRegister').addEventListener('click', async () => {
  // 站点如果不开放自助注册，直接把按钮藏掉，省得填一半才发现
  try {
    const me = await jsonFetch('/api/auth/me');
    if (me && me.registrationOpen === false) {
      setMsg($('#loginMsg'), '本站没有开放自助注册，请联系管理员要账号', 'error');
      return;
    }
  } catch {
    /* 取不到就按开放处理，后端仍会兜底 */
  }
  showRegister(true);
});

$('#toLogin').addEventListener('click', () => showRegister(false));

// 支持直接从 /login.html#register 打开注册面板（分享链接用）
if (location.hash === '#register') showRegister(true);
