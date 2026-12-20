import http from 'node:http';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { config } from './config.js';
import { openDb } from './db/index.js';
import { createApi, serveStatic } from './http/api.js';
import { resumeAfterRestart } from './services/process.js';
import { backfillStudyTriage } from './services/triage.js';
import { backfillImageTitles } from './services/imageTitles.js';
import * as auth from './services/auth.js';
import { parseCookies, securityHeaders } from './http/security.js';

mkdirSync(config.dataDir, { recursive: true });
mkdirSync(config.imageDir, { recursive: true });

const db = openDb({ dbFile: config.dbFile, schemaFile: config.schemaFile });

// 旧图片按已有科目/知识点补可读标题（纯本地，不调用模型）。
try {
  backfillImageTitles(db);
} catch (err) {
  console.warn(`[tiji] 图片标题补全失败（忽略）：${err?.message ?? err}`);
}

// 第一次启动时建管理员账号（密码打印到控制台并写到 data/initial-admin.txt）
try {
  auth.ensureBootstrapAdmin(db);
} catch (err) {
  console.warn(`[tiji] 初始化管理员失败：${err.message}`);
}

// 配了真实 provider 但没填 key：退回 mock，别让"上传就失败"成为第一印象
if (config.ai.provider !== 'mock' && !config.ai.apiKey) {
  console.warn(
    `[tiji] AI_PROVIDER=${config.ai.provider} 但没有 AI_API_KEY，暂时退回 mock；` +
      '把 key 写进项目根目录的 .env 再重启即可切回真实识别',
  );
  config.ai.provider = 'mock';
}

const handleApi = createApi(db);

// 启动自愈：上次关机时没跑完的图片补一次处理（受 AUTO_PROCESS 控制）
if (config.autoProcessOnUpload) {
  try {
    const resumed = resumeAfterRestart(db);
    if (resumed.length) console.log(`[tiji] 启动自愈：继续处理 ${resumed.length} 张图片`);
  } catch (err) {
    console.warn(`[tiji] 启动自愈失败（忽略）：${err.message}`);
  }
}

// 旧版数据升级：后台为已识别但还没有学情判断的图片补做一轮，不阻塞服务启动。
if (config.autoBackfillTriage) {
  setImmediate(async () => {
    try {
      const completed = await backfillStudyTriage(db);
      if (completed.length) console.log(`[tiji] 学情分拣补做完成：${completed.length} 张图片`);
    } catch (err) {
      console.warn(`[tiji] 学情分拣补做失败（忽略）：${err?.message ?? err}`);
    }
  });
}

// 过期的会话不必一直留在库里
setInterval(() => {
  try {
    const n = auth.cleanupSessions(db);
    if (n) console.log(`[tiji] 清理过期会话 ${n} 条`);
  } catch {
    /* ignore */
  }
}, 6 * 60 * 60 * 1000).unref();

/** 不用登录就能拿到的静态资源（登录页自己要用） */
const PUBLIC_FILES = ['/login.html', '/login.js', '/style.css', '/favicon.ico', '/favicon.svg', '/robots.txt'];
const isPublicFile = (pathname) =>
  PUBLIC_FILES.includes(pathname) || pathname.startsWith('/vendor/');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (url.pathname.startsWith('/api/')) {
    const handled = await handleApi(req, res, url);
    if (!handled) {
      securityHeaders(res);
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: `未知接口 ${url.pathname}` }));
    }
    return;
  }

  if (req.method !== 'GET') {
    res.writeHead(405);
    res.end('Method Not Allowed');
    return;
  }

  const isHtml = url.pathname === '/' || url.pathname.endsWith('.html');
  securityHeaders(res, { isHtml });

  if (config.authRequired && !isPublicFile(url.pathname)) {
    const cookies = parseCookies(req.headers.cookie);
    const user = auth.sessionUser(db, cookies[auth.SESSION_COOKIE]);
    if (!user) {
      res.writeHead(302, { location: '/login.html' });
      res.end();
      return;
    }
  }

  const served = await serveStatic(config.publicDir, req, res, url);
  if (!served) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
});

server.listen(config.port, config.host, () => {
  console.log(`[tiji] http://${config.host}:${config.port}`);
  console.log(`[tiji] db: ${config.dbFile}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    });
  });
}

export { server, db };
