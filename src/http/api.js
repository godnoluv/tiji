import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { one } from '../db/index.js';
import { config, resolveDataPath } from '../config.js';
import * as subjects from '../services/subjects.js';
import * as images from '../services/images.js';
import * as processSvc from '../services/process.js';
import * as manual from '../services/manual.js';
import * as practice from '../services/practice.js';
import * as wrongbook from '../services/wrongbook.js';
import * as review from '../services/review.js';
import * as reviewActions from '../services/reviewActions.js';
import * as questions from '../services/questions.js';
import * as auth from '../services/auth.js';
import { listDecisionsForQuestion } from '../services/dedupe.js';
import * as triage from '../services/triage.js';
import { clientIp, parseCookies, RateLimiter, sameOrigin, securityHeaders } from './security.js';

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function setSessionCookie(res, token, expiresAt) {
  res.setHeader(
    'set-cookie',
    `${auth.SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Expires=${new Date(expiresAt).toUTCString()}`,
  );
}

function clearSessionCookie(res) {
  res.setHeader('set-cookie', `${auth.SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function fail(res, err) {
  const status = err?.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  json(res, status, { ok: false, error: String(err?.message ?? err) });
}

async function readBody(req, limit = config.maxUploadBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error('请求体过大');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buf = await readBody(req, 4 * 1024 * 1024);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const err = new Error('JSON 解析失败');
    err.statusCode = 400;
    throw err;
  }
}

/** 极简路由表 */
export function createApi(db) {
  const routes = [];
  /**
   * role: 'public' 不登录也能访问；'user' 需要登录；'admin' 只有管理员。
   * 写操作默认 admin（普通用户只能浏览、上传、录入、练题）。
   */
  const on = (method, pattern, handler, { role = 'user' } = {}) => {
    routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, role });
  };

  const limiter = new RateLimiter();

  const match = (route, parts) => {
    if (route.parts.length !== parts.length) return null;
    const params = {};
    for (let i = 0; i < parts.length; i++) {
      const seg = route.parts[i];
      if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(parts[i]);
      else if (seg !== parts[i]) return null;
    }
    return params;
  };

  // ---------- 账号 ----------
  on(
    'GET',
    '/api/auth/me',
    async (req, res) =>
      json(res, 200, {
        ok: true,
        data: {
          user: req.user ?? null,
          authRequired: config.authRequired,
          registrationOpen: config.registrationOpen,
        },
      }),
    { role: 'public' },
  );

  on(
    'POST',
    '/api/auth/login',
    async (req, res) => {
      const ip = clientIp(req);
      const limit = limiter.take(`login:${ip}`, { limit: 30, windowMs: 60_000 });
      if (!limit.allowed) {
        return json(res, 429, {
          ok: false,
          error: `登录尝试太频繁，请 ${Math.ceil(limit.retryAfterMs / 1000)} 秒后再试`,
        });
      }
      const body = await readJson(req);
      const result = auth.login(db, {
        username: body.username,
        password: body.password,
        ip,
        userAgent: req.headers['user-agent'],
      });
      setSessionCookie(res, result.token, result.expiresAt);
      json(res, 200, { ok: true, data: { user: result.user, expiresAt: result.expiresAt } });
    },
    { role: 'public' },
  );

  // 自助注册：只发普通用户角色，注册完直接登录
  on(
    'POST',
    '/api/auth/register',
    async (req, res) => {
      if (!config.registrationOpen) {
        return json(res, 403, { ok: false, error: '本站没有开放自助注册，请联系管理员要账号' });
      }
      const ip = clientIp(req);
      const limit = limiter.take(`register:${ip}`, { limit: 5, windowMs: 60 * 60 * 1000 });
      if (!limit.allowed) {
        return json(res, 429, {
          ok: false,
          error: `注册太频繁，请 ${Math.ceil(limit.retryAfterMs / 60_000)} 分钟后再试`,
        });
      }
      const body = await readJson(req);
      const result = auth.registerUser(db, {
        username: body.username,
        password: body.password,
        ip,
        userAgent: req.headers['user-agent'],
      });
      setSessionCookie(res, result.token, result.expiresAt);
      json(res, 201, { ok: true, data: { user: result.user, expiresAt: result.expiresAt } });
    },
    { role: 'public' },
  );

  on(
    'POST',
    '/api/auth/logout',
    async (req, res) => {
      const cookies = parseCookies(req.headers.cookie);
      auth.destroySession(db, cookies[auth.SESSION_COOKIE]);
      clearSessionCookie(res);
      json(res, 200, { ok: true, data: { ok: true } });
    },
    { role: 'public' },
  );

  // 自助改密码：改完旧会话全失效，顺手发一个新的，不把用户踢下线
  on(
    'POST',
    '/api/auth/password',
    async (req, res) => {
      const body = await readJson(req);
      const row = one(db, 'SELECT * FROM users WHERE id = ?', req.user.id);
      if (!row || !auth.verifyPassword(body.current, row.password_hash)) {
        return json(res, 400, { ok: false, error: '当前密码不正确' });
      }
      auth.updateUser(db, req.user.id, { password: body.next });
      const session = auth.createSession(db, req.user.id, { ip: clientIp(req) });
      setSessionCookie(res, session.token, session.expiresAt);
      json(res, 200, { ok: true, data: { ok: true } });
    },
    { role: 'user' },
  );

  // ---------- 用户管理（仅管理员） ----------
  on(
    'GET',
    '/api/users',
    async (req, res) => json(res, 200, { ok: true, data: auth.listUsers(db) }),
    { role: 'admin' },
  );

  on(
    'POST',
    '/api/users',
    async (req, res) => {
      const body = await readJson(req);
      const user = auth.createUser(db, {
        username: body.username,
        password: body.password,
        role: body.role ?? 'user',
      });
      json(res, 201, { ok: true, data: user });
    },
    { role: 'admin' },
  );

  on(
    'PATCH',
    '/api/users/:id',
    async (req, res, params) => {
      const body = await readJson(req);
      if (params.id === req.user.id && body.status === 'disabled') {
        return json(res, 400, { ok: false, error: '不能停用自己' });
      }
      const user = auth.updateUser(db, params.id, {
        role: body.role,
        status: body.status,
        password: body.password,
      });
      json(res, 200, { ok: true, data: user });
    },
    { role: 'admin' },
  );

  // ---------- 基础 ----------
  on('GET', '/api/health', async (req, res) =>
    json(res, 200, {
      ok: true,
      at: new Date().toISOString(),
      ai: {
        provider: config.ai.provider,
        model: config.ai.provider === 'mock' ? 'mock（哈希造题，仅跑通链路）' : config.ai.model,
        baseUrl: config.ai.provider === 'mock' ? null : config.ai.baseUrl,
        configured: config.ai.provider === 'mock' ? true : Boolean(config.ai.apiKey) || !/api\.openai\.com/.test(config.ai.baseUrl),
      },
      autoProcessOnUpload: config.autoProcessOnUpload,
      autoBackfillTriage: config.autoBackfillTriage,
    }),
    { role: 'public' },
  );

  on('GET', '/api/subjects', async (req, res) =>
    json(res, 200, { ok: true, data: subjects.listSubjects(db) }),
  );

  on('GET', '/api/knowledge', async (req, res, params, query) =>
    json(res, 200, { ok: true, data: subjects.listKnowledgePoints(db, query.get('subjectId')) }),
  );

  // ---------- 图片 ----------
  on('POST', '/api/images', async (req, res, params, query) => {
    const buffer = await readBody(req);
    const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim();
    const declaredStatus =
      query.get('status') ?? String(req.headers['x-answer-status'] ?? 'unanswered');
    const result = images.uploadImage(db, { buffer, mime, declaredStatus });
    const record = result.answerRecord
      ? await images.fillCauseIfNeeded(db, result.answerRecord)
      : null;

    // 自动处理（v2 §3）：新图、上次失败的图、或"已作废题目被重新上传"时立刻排一次识别，用户无需再点"触发"
    let autoProcessing = false;
    if (
      config.autoProcessOnUpload &&
      (result.created || result.image.status === 'failed' || result.revivedQuestion)
    ) {
      const auto = await processSvc.triggerProcessing(db, result.image.id, {
        idempotencyKey: result.revivedQuestion ? null : `auto-${result.image.id}`,
        force: Boolean(result.revivedQuestion),
      });
      autoProcessing = auto.accepted;
    }

    const message = autoProcessing
      ? result.revivedQuestion
        ? '这张图之前识别过，题目已被作废；已恢复题目并重新识别'
        : '已上传，正在识别并判断哪些题适合自己写…'
      : record
        ? `这张图之前已经识别过（题目：${result.question?.stem ?? '已有题目'}），本次只记了一条作答记录，不会重复建题`
        : result.reused
          ? '这张图之前上传过，本次按同一张处理'
          : '已上传';

    json(res, result.created ? 201 : 200, {
      ok: true,
      data: {
        imageId: result.image.id,
        sha256: result.image.sha256,
        status: result.image.status,
        created: result.created,
        reused: result.reused,
        revivedQuestion: result.revivedQuestion ?? null,
        uploadId: result.upload.id,
        declaredStatus,
        answeredDirectly: Boolean(record),
        answerRecord: record,
        autoProcessing,
        message,
      },
    });
  });

  on('GET', '/api/images', async (req, res, params, query) =>
    json(res, 200, { ok: true, data: images.listImages(db, { status: query.get('status') }) }),
  );

  on('GET', '/api/images/:id', async (req, res, params) => {
    const image = images.getImage(db, params.id);
    if (!image) return json(res, 404, { ok: false, error: '图片不存在' });
    json(res, 200, { ok: true, data: image });
  });

  on('GET', '/api/images/:id/file', async (req, res, params) => {
    const image = one(db, 'SELECT * FROM images WHERE id = ?', params.id);
    if (!image) return json(res, 404, { ok: false, error: '图片不存在' });
    const buf = await readFile(resolveDataPath(image.file_path));
    res.writeHead(200, { 'content-type': image.mime, 'content-length': buf.length });
    res.end(buf);
  });

  // 学情分拣存档图：原图 + 逐题结论 + 历史证据，持久化在 data/triage/。
  on('GET', '/api/images/:id/triage-artifact', async (req, res, params) => {
    const run = triage.getTriageForImage(db, params.id);
    if (!run) return json(res, 404, { ok: false, error: '这张图片还没有学情判断' });
    let file = run.annotated_path;
    if (!file || !existsSync(file) || !triage.triageArtifactIsCurrent(file)) {
      file = triage.regenerateTriageArtifact(db, run.id);
    }
    const buf = await readFile(file);
    res.writeHead(200, {
      'content-type': 'image/svg+xml; charset=utf-8',
      'content-length': buf.length,
      'cache-control': 'no-store',
    });
    res.end(buf);
  });

  on('POST', '/api/images/:id/process', async (req, res, params) => {
    const key = String(req.headers['idempotency-key'] ?? '') || null;
    const result = await processSvc.triggerProcessing(db, params.id, { idempotencyKey: key });
    json(res, 202, { ok: true, data: result });
  });

  on('POST', '/api/images/:id/reprocess', async (req, res, params) => {
    const key = String(req.headers['idempotency-key'] ?? '') || null;
    const result = await processSvc.triggerProcessing(db, params.id, {
      idempotencyKey: key,
      force: true,
    });
    json(res, 202, { ok: true, data: result });
  });

  on('GET', '/api/images/:id/status', async (req, res, params) => {
    const status = processSvc.getProcessingStatus(db, params.id);
    if (!status) return json(res, 404, { ok: false, error: '图片不存在' });
    json(res, 200, { ok: true, data: status });
  });

  // ---------- 手动录入 ----------
  on('POST', '/api/manual/draft', async (req, res) => {
    const body = await readJson(req);
    const draft = await manual.draftFromStem(body.stem);
    json(res, 200, { ok: true, data: draft });
  });

  on('POST', '/api/manual', async (req, res) => {
    const body = await readJson(req);
    const result = await manual.submitManual(db, body);
    json(res, 201, { ok: true, data: result });
  });

  // ---------- 题目 ----------
  on('GET', '/api/questions', async (req, res, params, query) =>
    json(res, 200, {
      ok: true,
      data: questions.listQuestions(db, {
        subjectId: query.get('subjectId'),
        knowledgeId: query.get('knowledgeId'),
        status: query.get('status'),
        q: query.get('q'),
        limit: query.get('limit'),
        offset: query.get('offset'),
      }),
    }),
  );
  on('GET', '/api/questions/:id', async (req, res, params) => {
    const detail = practice.getQuestionDetail(db, params.id);
    if (!detail) return json(res, 404, { ok: false, error: '题目不存在' });
    json(res, 200, {
      ok: true,
      data: { ...detail, decisions: listDecisionsForQuestion(db, params.id) },
    });
  });

  on('PATCH', '/api/questions/:id', async (req, res, params) => {
    const body = await readJson(req);
    let updated = questions.updateQuestion(db, params.id, body);
    if (!updated) return json(res, 404, { ok: false, error: '题目不存在' });

    // 改科目：subjectId 或 subjectName（v2 §10.4、附录 B）
    let subjectId = body.subjectId != null && body.subjectId !== '' ? Number(body.subjectId) : null;
    if (subjectId == null && body.subjectName) {
      subjectId = subjects.ensureSubject(db, body.subjectName).id;
    }
    const subjectChanged = subjectId != null && subjectId !== updated.subject_id;
    if (subjectChanged) {
      updated = questions.changeQuestionSubject(db, params.id, subjectId, {
        knowledgePoints: body.knowledgePoints ?? null,
      });
    }
    // 只要请求里明确给了科目，就视为人工确认：结掉"科目待确认"审查项并清标记
    if (subjectId != null && updated) {
      questions.removeQuestionFlag(db, params.id, 'subject_unconfirmed');
      review.resolveItemsForTarget(db, 'question', params.id, { kind: 'subject' });
      updated = one(db, 'SELECT * FROM questions WHERE id = ?', params.id);
    }
    // 科目没变时知识点单独更新；变了则由 changeQuestionSubject 一并处理
    if (Array.isArray(body.knowledgePoints) && !subjectChanged) {
      questions.setKnowledge(db, params.id, updated.subject_id, body.knowledgePoints);
    }

    json(res, 200, {
      ok: true,
      data: { ...updated, knowledge: questions.getQuestionKnowledge(db, params.id) },
    });
  }, { role: 'admin' });

  // 硬删除一道题（会连带删掉它的作答记录；判重留痕与图片只解绑不删）
  on('DELETE', '/api/questions/:id', async (req, res, params, query) => {
    const withAnswers = ['1', 'true', 'yes'].includes(String(query.get('withAnswers') ?? ''));
    const result = questions.deleteQuestion(db, params.id, { withAnswers });
    json(res, 200, { ok: true, data: result });
  }, { role: 'admin' });

  // ---------- 作答记录（v2 §10.4：审查视图可编辑错因） ----------
  on('PATCH', '/api/answers/:id', async (req, res, params) => {
    const body = await readJson(req);
    const existing = one(db, 'SELECT * FROM answer_records WHERE id = ?', params.id);
    if (!existing) return json(res, 404, { ok: false, error: '作答记录不存在' });

    const patch = {};
    if ('cause' in body) {
      const cause = body.cause == null || body.cause === '' ? null : String(body.cause).trim() || null;
      if (existing.status !== 'wrong' && cause) {
        return json(res, 400, { ok: false, error: '只有错误作答才允许有错因' });
      }
      patch.cause = cause;
      patch.cause_origin = cause ? 'manual' : null;
    }
    if (Array.isArray(body.review_flags)) patch.review_flags = body.review_flags;
    const updated = questions.updateAnswerRecord(db, params.id, patch);
    if (!updated) return json(res, 400, { ok: false, error: '没有可更新的字段' });
    review.resolveItemsForTarget(db, 'answer_record', params.id, { kind: 'answer' });
    json(res, 200, { ok: true, data: updated });
  }, { role: 'admin' });

  // ---------- 错题 ----------
  on('GET', '/api/wrong', async (req, res, params, query) =>
    json(res, 200, {
      ok: true,
      data: wrongbook.listWrongAnswers(db, {
        subjectId: query.get('subjectId'),
        knowledgeId: query.get('knowledgeId'),
        cause: query.get('cause'),
        from: query.get('from'),
        to: query.get('to'),
        limit: query.get('limit') ?? 100,
        offset: query.get('offset') ?? 0,
      }),
    }),
  );

  on('GET', '/api/wrong/:id', async (req, res, params) => {
    const detail = wrongbook.getWrongAnswerDetail(db, params.id);
    if (!detail) return json(res, 404, { ok: false, error: '作答记录不存在' });
    json(res, 200, { ok: true, data: detail });
  });

  // ---------- 练题 ----------
  on('GET', '/api/practice', async (req, res, params, query) => {
    try {
      const multiIds = String(query.get('knowledgeIds') ?? '')
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      const result = practice.pickPracticeQuestions(db, {
        knowledgeId: query.get('knowledgeId'),
        knowledgeIds: multiIds,
        excludeDone: query.get('excludeDone') === '1',
        count: query.get('count'),
      });
      json(res, 200, { ok: true, data: result });
    } catch (err) {
      fail(res, err);
    }
  });

  on('POST', '/api/practice/answer', async (req, res) => {
    const body = await readJson(req);
    const result = await practice.submitPracticeAnswer(db, {
      questionId: body.questionId,
      status: body.status,
    });
    json(res, 201, { ok: true, data: result });
  });

  // ---------- 审查 ----------
  on('GET', '/api/review', async (req, res, params, query) =>
    json(res, 200, {
      ok: true,
      data: review.listReviewItems(db, {
        status: query.get('status') ?? 'open',
        kind: query.get('kind'),
      }),
    }), { role: 'admin' },
  );

  on('POST', '/api/review/batch-retarget', async (req, res) => {
    const body = await readJson(req);
    if (!body.questionId) return json(res, 400, { ok: false, error: '需要 questionId' });
    const result = reviewActions.retargetMany(db, body.ids, body.questionId);
    json(res, 200, { ok: true, data: result });
  }, { role: 'admin' });

  on('POST', '/api/review/:id/resolve', async (req, res, params) => {
    const body = await readJson(req);
    const item = review.resolveReviewItem(db, params.id, { status: body.status ?? 'resolved' });
    if (!item) return json(res, 404, { ok: false, error: '审查项不存在' });
    json(res, 200, { ok: true, data: item });
  }, { role: 'admin' });

  on('POST', '/api/review/:id/retarget', async (req, res, params) => {
    const body = await readJson(req);
    if (!body.answerId || !body.questionId) {
      return json(res, 400, { ok: false, error: '需要 answerId 与 questionId' });
    }
    const updated = reviewActions.retargetAnswer(db, body.answerId, body.questionId);
    review.resolveReviewItem(db, params.id);
    json(res, 200, { ok: true, data: updated });
  }, { role: 'admin' });

  on('POST', '/api/review/:id/new-question', async (req, res, params) => {
    const body = await readJson(req);
    const result = reviewActions.createQuestionFromReview(db, body);
    review.resolveReviewItem(db, params.id);
    json(res, 201, { ok: true, data: result });
  }, { role: 'admin' });

  // ---------- 判重留痕 ----------
  on('GET', '/api/dedupe', async (req, res, params, query) => {
    if (!query.get('questionId')) return json(res, 400, { ok: false, error: '需要 questionId' });
    json(res, 200, { ok: true, data: listDecisionsForQuestion(db, query.get('questionId')) });
  });

  // ---------- AI 学情分拣（根据历史错题决定先自己写还是参考答案） ----------
  on('GET', '/api/triage', async (req, res, params, query) => {
    json(res, 200, { ok: true, data: triage.listTriage(db, { limit: query.get('limit') }) });
  });

  on('GET', '/api/triage/:imageId', async (req, res, params) => {
    const result = triage.getTriageForImage(db, params.imageId);
    if (!result) return json(res, 404, { ok: false, error: '这张图片还没有学情判断' });
    json(res, 200, { ok: true, data: result });
  });

  on('POST', '/api/triage/:imageId/recheck', async (req, res, params) => {
    const result = await triage.rerunStudyTriage(db, params.imageId);
    json(res, 201, { ok: true, data: result });
  });

  on('PATCH', '/api/triage/judgements/:id', async (req, res, params) => {
    const body = await readJson(req);
    const result = triage.overrideJudgement(db, params.id, {
      action: 'action' in body ? body.action : undefined,
      reason: body.reason ?? null,
      userId: config.authRequired ? req.user?.id ?? null : null,
    });
    json(res, 200, { ok: true, data: result });
  }, { role: 'admin' });

  return async function handle(req, res, url) {
    securityHeaders(res);
    const parts = url.pathname.split('/').filter(Boolean);

    // ① 全局限流：单 IP 每分钟 600 次请求，超了直接 429（上传/识别另有自己的节流）
    const ip = clientIp(req);
    const ipLimit = limiter.take(`api:${ip}`, { limit: 600, windowMs: 60_000 });
    if (!ipLimit.allowed) {
      json(res, 429, {
        ok: false,
        error: `请求太频繁，请 ${Math.ceil(ipLimit.retryAfterMs / 1000)} 秒后再试`,
      });
      return true;
    }

    // ② 解析登录态（关闭鉴权时按管理员处理，测试用）
    const cookies = parseCookies(req.headers.cookie);
    req.user = config.authRequired ? auth.sessionUser(db, cookies[auth.SESSION_COOKIE]) : { id: 'test', username: 'test', role: 'admin' };

    for (const route of routes) {
      if (route.method !== req.method) continue;
      const params = match(route, parts);
      if (!params) continue;

      // ③ 写操作要同源（挡 CSRF；SameSite=Lax 之外再加一道）
      const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      if (config.authRequired && isWrite && !sameOrigin(req)) {
        json(res, 403, { ok: false, error: '跨站请求被拒绝' });
        return true;
      }

      // ④ 权限：public < user < admin
      if (config.authRequired && route.role !== 'public') {
        if (!req.user) {
          json(res, 401, { ok: false, error: '请先登录', needLogin: true });
          return true;
        }
        if (route.role === 'admin' && req.user.role !== 'admin') {
          json(res, 403, { ok: false, error: '只有管理员可以做这个操作' });
          return true;
        }
      }

      try {
        await route.handler(req, res, params, url.searchParams);
      } catch (err) {
        if (!res.headersSent) fail(res, err);
      }
      return true;
    }
    return false;
  };
}

/** 静态文件 */
export async function serveStatic(publicDir, req, res, url) {
  let rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = path.join(publicDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(publicDir)) return false;
  try {
    const buf = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.ttf': 'font/ttf',
      '.json': 'application/json; charset=utf-8',
    };
    const cacheControl = ext === '.html' ? 'no-store' : ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600';
    res.writeHead(200, { 'content-type': types[ext] ?? 'application/octet-stream', 'cache-control': cacheControl });
    res.end(buf);
    return true;
  } catch {
    return false;
  }
}
