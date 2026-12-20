/**
 * AI 学情分拣。
 *
 * 每次图片识别完成后，对图里的每道题直接生成两个可执行动作之一：
 *   write 自己写 / copy 可直接抄答案。
 * 照片里本次对错是最强的新证据，历史统计仍只取
 * 本次上传之前的记录。没有历史时，AI 结合题型与复杂度直接安排；模型失败或漏题时
 * 自动退回 domain/studyRules.js 的自动二分规则。结论写库，并另存一张带原图的
 * SVG 存档图，题库页面不依赖浏览器临时状态。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { all, one, run, tx } from '../db/index.js';
import { newId, nowIso } from '../domain/ids.js';
import { normalizeStem } from '../domain/normalize.js';
import {
  TRIAGE_ACTIONS,
  TRIAGE_ACTION_TEXT,
  normalizeEvidence,
  ruleBasedJudgement,
} from '../domain/studyRules.js';
import { config, resolveDataPath, toStoredDataPath } from '../config.js';
import * as ai from './ai/index.js';

export class TriageError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'TriageError';
    this.statusCode = statusCode;
  }
}

function placeholders(list) {
  return list.map(() => '?').join(',');
}

/** 取一道题在「本次之前」的作答证据。answer/short/long 三种题型共用同一套统计口径。 */
export function collectEvidence(db, { questionId, knowledgeIds = [], excludeAnswerIds = [] } = {}) {
  const excluded = [...new Set(excludeAnswerIds.filter(Boolean))];
  const notIn = excluded.length ? ` AND a.id NOT IN (${placeholders(excluded)})` : '';
  const same = { correct: 0, wrong: 0 };
  if (questionId) {
    const rows = all(
      db,
      `SELECT a.status, COUNT(*) AS n
         FROM answer_records a
        WHERE a.question_id = ? AND a.status IN ('correct','wrong')${notIn}
        GROUP BY a.status`,
      questionId,
      ...excluded,
    );
    for (const row of rows) {
      if (row.status === 'correct') same.correct = Number(row.n) || 0;
      if (row.status === 'wrong') same.wrong = Number(row.n) || 0;
    }
  }

  const knowledge = { correct: 0, wrong: 0 };
  let causes = [];
  const ids = [...new Set((knowledgeIds ?? []).map(Number).filter(Number.isFinite))];
  if (ids.length) {
    const sameKnowledgeQuestions =
      `SELECT DISTINCT question_id FROM question_knowledge WHERE knowledge_id IN (${placeholders(ids)})`;
    const rows = all(
      db,
      `SELECT a.status, COUNT(*) AS n
         FROM answer_records a
        WHERE a.status IN ('correct','wrong')
          AND a.question_id IN (${sameKnowledgeQuestions})${notIn}
        GROUP BY a.status`,
      ...ids,
      ...excluded,
    );
    for (const row of rows) {
      if (row.status === 'correct') knowledge.correct = Number(row.n) || 0;
      if (row.status === 'wrong') knowledge.wrong = Number(row.n) || 0;
    }
    causes = all(
      db,
      `SELECT COALESCE(NULLIF(TRIM(a.cause), ''), '未标注') AS cause, COUNT(*) AS count
         FROM answer_records a
        WHERE a.status = 'wrong'
          AND a.question_id IN (${sameKnowledgeQuestions})${notIn}
        GROUP BY 1 ORDER BY count DESC, cause LIMIT 4`,
      ...ids,
      ...excluded,
    );
  }
  return normalizeEvidence({ same, knowledge, causes });
}

function parseJson(raw, fallback) {
  try {
    return JSON.parse(raw ?? '');
  } catch {
    return fallback;
  }
}

function clampConfidence(value, fallback = 0.6) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.min(0.99, Math.max(0.2, n)).toFixed(2));
}

function cleanReason(value, max = 120) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, max);
}

/** 把模型输出收敛成可执行的两个动作之一；模型返回第三态/乱判/漏题时走本地自动二分。 */
function chooseJudgement(rawItem, context) {
  const fallback = ruleBasedJudgement(context);
  if (!rawItem || !TRIAGE_ACTIONS.includes(rawItem.action)) {
    return { ...fallback, source: 'fallback' };
  }
  const reason = cleanReason(rawItem.reason);
  if (!reason) return { ...fallback, source: 'fallback' };
  // 本次已经做错仍要求“自己写”：错题不能用抄答案绕过思考，模型误判时强制纠正。
  if (context.current?.status === 'wrong' && rawItem.action === 'copy') {
    return { ...fallback, source: 'fallback' };
  }
  return {
    action: rawItem.action,
    confidence: clampConfidence(rawItem.confidence, fallback.confidence),
    reason,
    source: 'ai',
  };
}

/** 执行一轮分拣：读历史 → AI/规则判断 → 写结论 → 生成并保存批注图。 */
export async function runStudyTriage(db, { imageId, attemptId = null, targets = [] } = {}) {
  const image = one(db, 'SELECT * FROM images WHERE id = ?', imageId);
  if (!image) throw new TriageError('图片不存在', 404);
  const validTargets = (targets ?? []).filter((t) => t?.answerRecordId && t?.questionId);
  if (!validTargets.length) throw new TriageError('没有可判断的题目');

  const excludeAnswerIds = validTargets.map((t) => t.answerRecordId);
  const promptQuestions = validTargets.map((target, index) => {
    const key = `q${index + 1}`;
    const question = one(db, 'SELECT * FROM questions WHERE id = ?', target.questionId);
    if (!question) throw new TriageError(`题目不存在：${target.questionId}`, 404);
    const knowledge = all(
      db,
      `SELECT kp.id, kp.name, qk.role
         FROM question_knowledge qk JOIN knowledge_points kp ON kp.id = qk.knowledge_id
        WHERE qk.question_id = ? ORDER BY qk.role`,
      target.questionId,
    );
    const evidence = collectEvidence(db, {
      questionId: target.questionId,
      knowledgeIds: knowledge.map((k) => k.id),
      excludeAnswerIds,
    });
    const answerRecord = one(db, 'SELECT status, student_answer FROM answer_records WHERE id = ?', target.answerRecordId);
    const status = answerRecord?.status ?? 'unanswered';
    const current = {
      status,
      studentAnswer: String(target.studentAnswer ?? answerRecord?.student_answer ?? '').trim(),
      answerCorrect: status === 'correct' ? true : status === 'wrong' ? false : null,
    };
    return {
      key,
      target,
      question,
      knowledge,
      evidence,
      current,
      stem: String(target.stem ?? question.stem ?? ''),
      questionType: target.questionType ?? question.question_type,
      knowledgePoints: knowledge.map((k) => ({ name: k.name, role: k.role })),
      answerAvailable: Boolean(question.answer ?? target.answer),
    };
  });

  const aiByKey = new Map();
  let aiError = null;
  try {
    const result = await ai.assessQuestions({
      questions: promptQuestions.map((q) => ({
        key: q.key,
        stem: q.stem,
        questionType: q.questionType,
        knowledgePoints: q.knowledgePoints,
        answerAvailable: q.answerAvailable,
        current: q.current,
        evidence: q.evidence,
      })),
    });
    for (const item of Array.isArray(result?.items) ? result.items : []) {
      const key = String(item?.key ?? '').trim();
      if (key && !aiByKey.has(key)) aiByKey.set(key, item);
    }
  } catch (err) {
    aiError = String(err?.message ?? err);
    console.warn(`[triage] AI 判断不可用，改用本地自动规则：${aiError}`);
  }

  const decided = promptQuestions.map((q) => ({
    ...q,
    judgement: chooseJudgement(aiByKey.get(q.key), {
      evidence: q.evidence,
      current: q.current,
      questionType: q.questionType,
      stem: q.stem,
    }),
  }));
  const sources = new Set(decided.map((q) => q.judgement.source));
  const status = sources.size === 1 ? [...sources][0] : 'mixed';
  const runId = newId('tri');
  const createdAt = nowIso();
  const model = config.ai.provider === 'mock' ? 'mock' : config.ai.model;

  tx(db, () => {
    run(
      db,
      `INSERT INTO study_triage_runs (id, image_id, attempt_id, status, model, annotated_path, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      runId,
      imageId,
      attemptId,
      status,
      model,
      null,
      createdAt,
    );
    for (const q of decided) {
      run(
        db,
        `INSERT INTO study_judgements
           (id, run_id, image_id, question_id, answer_record_id, question_index,
            ai_action, action, confidence, reason, evidence, source, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        newId('sj'),
        runId,
        imageId,
        q.target.questionId,
        q.target.answerRecordId,
        Number(q.target.questionIndex) || q.target.index || 1,
        q.judgement.action,
        q.judgement.action,
        q.judgement.confidence,
        q.judgement.reason,
        JSON.stringify(q.evidence),
        q.judgement.source,
        createdAt,
      );
    }
  });

  let annotatedPath = null;
  try {
    annotatedPath = regenerateTriageArtifact(db, runId);
  } catch (err) {
    console.warn(`[triage] 批注图生成失败（判断结果已保存）：${err?.message ?? err}`);
  }
  return getTriageRun(db, runId, { annotatedPath });
}

/** 查询一轮分拣的完整结果；兼容调用方拿到旧对象时直接读取最新批注路径。 */
export function getTriageRun(db, runId, { annotatedPath } = {}) {
  const row = one(db, 'SELECT * FROM study_triage_runs WHERE id = ?', runId);
  if (!row) return null;
  const items = all(
    db,
    `SELECT sj.*, q.stem, q.question_type, q.answer, q.status AS question_status,
            a.status AS current_status, a.student_answer AS current_student_answer
       FROM study_judgements sj
       LEFT JOIN questions q ON q.id = sj.question_id
       LEFT JOIN answer_records a ON a.id = sj.answer_record_id
      WHERE sj.run_id = ? ORDER BY sj.question_index, sj.rowid`,
    runId,
  ).map((item) => ({
    ...item,
    evidence: parseJson(item.evidence, {}),
    action_text: TRIAGE_ACTION_TEXT[item.action] ?? item.action,
    ai_action_text: TRIAGE_ACTION_TEXT[item.ai_action] ?? item.ai_action,
    overridden: Boolean(item.overridden_at),
  }));
  const counts = { write: 0, copy: 0, total: items.length };
  for (const item of items) if (item.action in counts) counts[item.action] += 1;
  return {
    ...row,
    ...(annotatedPath !== undefined
      ? { annotated_path: annotatedPath }
      : { annotated_path: row.annotated_path ? resolveDataPath(row.annotated_path) : row.annotated_path }),
    items,
    counts,
  };
}

export function getTriageForImage(db, imageId) {
  const row = one(
    db,
    'SELECT id FROM study_triage_runs WHERE image_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    imageId,
  );
  return row ? getTriageRun(db, row.id) : null;
}

/** 学情页：每张图只取最新一轮判断，并带图片基础信息。 */
export function listTriage(db, { limit = 50 } = {}) {
  const rows = all(
    db,
    `SELECT r.id, i.title, i.sha256, i.mime, i.bytes, i.uploaded_at, i.status AS image_status
       FROM study_triage_runs r JOIN images i ON i.id = r.image_id
      WHERE r.id = (
        SELECT r2.id FROM study_triage_runs r2
         WHERE r2.image_id = r.image_id ORDER BY r2.created_at DESC, r2.rowid DESC LIMIT 1
      )
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
    Math.min(100, Math.max(1, Number(limit) || 50)),
  );
  return rows.map((meta) => ({ ...getTriageRun(db, meta.id), image: meta }));
}

/** 人工改判（管理员）；传 action=null 恢复 AI 原判。 */
export function overrideJudgement(db, judgementId, { action = undefined, reason = null, userId = null } = {}) {
  const current = one(db, 'SELECT * FROM study_judgements WHERE id = ?', judgementId);
  if (!current) throw new TriageError('学情判断不存在', 404);
  if (action === undefined) throw new TriageError('缺少 action');
  if (action !== null && !TRIAGE_ACTIONS.includes(action)) throw new TriageError('action 只能是 write / copy 或 null');
  const ts = nowIso();
  if (action === null) {
    run(
      db,
      `UPDATE study_judgements SET action = ai_action, override_reason = NULL,
              overridden_by = NULL, overridden_at = NULL WHERE id = ?`,
      judgementId,
    );
  } else {
    run(
      db,
      `UPDATE study_judgements SET action = ?, override_reason = ?, overridden_by = ?, overridden_at = ?
        WHERE id = ?`,
      action,
      cleanReason(reason, 120) || null,
      userId,
      ts,
      judgementId,
    );
  }
  try {
    regenerateTriageArtifact(db, current.run_id);
  } catch (err) {
    console.warn(`[triage] 改判后批注图更新失败：${err?.message ?? err}`);
  }
  return getTriageRun(db, current.run_id);
}

function xml(value) {
  return String(value ?? '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch]);
}

function clipText(value, max) {
  const chars = [...String(value ?? '')];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

function wrapText(value, max = 52, maxLines = 2) {
  const chars = [...cleanReason(value, max * maxLines + 8)];
  const lines = [];
  for (let i = 0; i < chars.length; i += max) lines.push(chars.slice(i, i + max).join(''));
  if (!lines.length) lines.push('暂无说明');
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = clipText(lines[maxLines - 1], max);
  }
  return lines;
}

// 批注存档 SVG 不再把 $...$ 当普通文字。这里在服务端用随项目内置的 KaTeX
// 把公式预先排成 HTML，再嵌进 SVG foreignObject；字体以 data URL 内嵌，
// 所以直接打开 SVG、离线打开或作为 <img> 预览都不需要请求外部 CDN。
const ARTIFACT_REVISION = 'tiji-triage-artifact-v3-math-evidence';
const KATEX_FONT_DATA = new Map();
let cachedKatex = null;
let cachedKatexCss = null;

function katexEngine() {
  if (cachedKatex) return cachedKatex;
  const code = readFileSync(new URL('../../public/vendor/katex/katex.min.js', import.meta.url), 'utf8');
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(code, sandbox, { filename: 'katex.min.js' });
  const engine = sandbox.module.exports;
  if (!engine?.renderToString || !engine?.version) throw new Error('内置 KaTeX 未能初始化');
  cachedKatex = engine;
  return engine;
}

function fontData(file) {
  if (!/^KaTeX_[A-Za-z0-9-]+\.woff2$/.test(file)) throw new Error(`非法字体文件：${file}`);
  if (!KATEX_FONT_DATA.has(file)) {
    const buf = readFileSync(new URL(`../../public/vendor/katex/fonts/${file}`, import.meta.url));
    KATEX_FONT_DATA.set(file, `data:font/woff2;base64,${buf.toString('base64')}`);
  }
  return KATEX_FONT_DATA.get(file);
}

function embeddedKatexCss() {
  if (cachedKatexCss) return cachedKatexCss;
  const raw = readFileSync(new URL('../../public/vendor/katex/katex.min.css', import.meta.url), 'utf8');
  cachedKatexCss = raw.replace(
    /src:url\(fonts\/([^)]+\.woff2)\) format\("woff2"\),url\([^)]+\.woff\) format\("woff"\),url\([^)]+\.ttf\) format\("truetype"\)/g,
    (_all, file) => `src:url(${fontData(file)}) format("woff2")`,
  );
  if (/url\(fonts\//.test(cachedKatexCss)) throw new Error('KaTeX 字体仍存在外部地址');
  return cachedKatexCss;
}

const STEM_LAYOUT_CSS = `.triage-stem{box-sizing:border-box;width:100%;font-family:"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif;font-size:18px;font-weight:600;line-height:34px;color:#27221c;overflow-wrap:anywhere;word-break:normal;}.triage-stem .katex{font-size:1.08em;line-height:1.2;color:#27221c;}.triage-stem .katex-display{margin:0;}.triage-stem .katex-error{color:#9f3b27!important;}`;

const MATH_TOKEN = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?:\\[\s\S]|[^$\\])+?\$/g;

function stripMathDelimiters(token) {
  if (token.startsWith('$$')) return token.slice(2, -2);
  if (token.startsWith('\\[')) return token.slice(2, -2);
  if (token.startsWith('\\(')) return token.slice(2, -2);
  return token.slice(1, -1);
}

/** 将含 $...$ / $$...$$ / \(...\) / \[...\] 的题干变为安全的内嵌 HTML。 */
function renderStemMarkup(raw) {
  const text = String(raw || '（无题干）');
  let cursor = 0;
  let mathCount = 0;
  let html = '';
  for (const match of text.matchAll(MATH_TOKEN)) {
    const index = match.index ?? 0;
    if (index > cursor) html += xml(text.slice(cursor, index)).replace(/\r?\n/g, '<br/>');
    const token = match[0];
    try {
      const katex = katexEngine();
      html += katex.renderToString(stripMathDelimiters(token), {
        displayMode: false,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        output: 'html',
        errorColor: '#9f3b27',
      });
      mathCount += 1;
    } catch {
      // KaTeX 自身异常时保留原始公式，不让一个坏公式拖垮整张批注图。
      html += xml(token);
    }
    cursor = index + token.length;
  }
  if (cursor < text.length) html += xml(text.slice(cursor)).replace(/\r?\n/g, '<br/>');
  return { html, hasMath: mathCount > 0 };
}

/** 估算实际排版行数，给 foreignObject 与后续理由留出足够高度；宁可略宽，不裁切公式。 */
function estimateStemLines(raw) {
  const plain = String(raw || '')
    .replace(/\\[a-zA-Z]+/g, 'xx')
    .replace(/\\[,;:! ]/g, ' ')
    .replace(/[{}^_&]/g, '');
  let total = 0;
  let lines = 1;
  for (const ch of plain) {
    if (ch === '\n' || ch === '\r') {
      lines += 1;
      total = 0;
      continue;
    }
    const unit = /[\u2e80-\uffef]/.test(ch) ? 1.08 : /\s/.test(ch) ? 0.34 : /[A-Z]/.test(ch) ? 0.7 : 0.56;
    if (total + unit > 52) {
      lines += 1;
      total = 0;
    }
    total += unit;
  }
  return Math.max(1, lines);
}

export function triageArtifactIsCurrent(file) {
  try {
    return readFileSync(file, 'utf8').startsWith(`<?xml version="1.0" encoding="UTF-8"?>\n<!-- ${ARTIFACT_REVISION} -->`);
  } catch {
    return false;
  }
}

function buildTriageSvg(run, image, items) {
  const W = 1200;
  const M = 48;
  const IW = W - M * 2;
  const imageTop = 152;
  const imageH = 680;
  const listTop = imageTop + imageH + 78;
  const cardBaseH = 212;
  const stemLineH = 44;
  const gap = 16;
  const layouts = items.map((item) => {
    const rich = renderStemMarkup(item.stem);
    const stemLines = estimateStemLines(item.stem);
    const stemH = stemLines * stemLineH + 8;
    return { rich, stemLines, stemH, cardH: cardBaseH + (stemLines - 1) * stemLineH };
  });
  const cardsHeight = layouts.length
    ? layouts.reduce((sum, item) => sum + item.cardH, 0) + (layouts.length - 1) * gap
    : cardBaseH;
  const H = listTop + cardsHeight + 74;
  const colors = {
    write: { main: '#35664a', soft: '#edf4ee', border: '#bed6c4' },
    copy: { main: '#9f3b27', soft: '#fbede7', border: '#e9c2b4' },
    uncertain: { main: '#86601b', soft: '#fbf2df', border: '#e7d3a4' },
  };
  const counts = { write: 0, copy: 0 };
  for (const item of items) if (item.action in counts) counts[item.action] += 1;
  const photo = readFileSync(resolveDataPath(image.file_path)).toString('base64');
  const when = new Date(run.created_at).toLocaleString('zh-CN', { hour12: false });
  const parts = [];
  parts.push('<?xml version="1.0" encoding="UTF-8"?>');
  parts.push(`<!-- ${ARTIFACT_REVISION} -->`);
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="题迹 AI 学情分拣图">`);
  const hasMath = layouts.some((item) => item.rich.hasMath);
  parts.push(`<style><![CDATA[${STEM_LAYOUT_CSS}${hasMath ? embeddedKatexCss() : ''}]]></style>`);
  parts.push(`<defs><clipPath id="photoClip"><rect x="${M}" y="${imageTop}" width="${IW}" height="${imageH}" rx="22"/></clipPath><filter id="shadow" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="8" stdDeviation="12" flood-color="#392d1b" flood-opacity="0.10"/></filter></defs>`);
  parts.push(`<rect width="${W}" height="${H}" fill="#f4efe4"/><circle cx="1120" cy="32" r="180" fill="#ece2ce" opacity="0.55"/><circle cx="30" cy="${H - 10}" r="160" fill="#e8ddc8" opacity="0.45"/>`);
  parts.push(`<rect x="${M}" y="38" width="42" height="42" rx="12" fill="#211d17"/><text x="69" y="67" text-anchor="middle" font-size="23" font-weight="700" fill="#fffaf0">题</text>`);
  parts.push(`<text x="104" y="58" font-family="Songti SC,Noto Serif SC,Georgia,serif" font-size="31" font-weight="700" fill="#211d17">题迹 · AI 学情分拣图</text>`);
  parts.push(`<text x="104" y="86" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="16" fill="#716759">${xml(image.title || '作业照片')} · 结合本次作答与历史自动安排 · ${xml(when)}</text>`);
  const summary = [
    ['write', `自己写 ${counts.write}`],
    ['copy', `可抄答案 ${counts.copy}`],
  ];
  let sx = W - M - 14;
  for (const [key, label] of [...summary].reverse()) {
    const c = colors[key];
    parts.push(`<rect x="${sx - 124}" y="48" width="124" height="32" rx="16" fill="${c.soft}" stroke="${c.border}"/><text x="${sx - 62}" y="70" text-anchor="middle" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="15" font-weight="700" fill="${c.main}">${xml(label)}</text>`);
    sx -= 134;
  }
  parts.push(`<rect x="${M}" y="${imageTop}" width="${IW}" height="${imageH}" rx="22" fill="#e8dfcf"/><image href="data:${xml(image.mime)};base64,${photo}" x="${M}" y="${imageTop}" width="${IW}" height="${imageH}" preserveAspectRatio="xMidYMid meet" clip-path="url(#photoClip)"/>`);
  parts.push(`<rect x="${M}" y="${imageTop}" width="${IW}" height="${imageH}" rx="22" fill="none" stroke="#d8ccb8" stroke-width="2"/>`);
  parts.push(`<text x="${M}" y="${imageTop + imageH + 48}" font-family="Songti SC,Noto Serif SC,Georgia,serif" font-size="25" font-weight="700" fill="#211d17">逐题判断</text>`);
  parts.push(`<text x="${W - M}" y="${imageTop + imageH + 47}" text-anchor="end" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="15" fill="#716759">${run.status === 'ai' ? 'AI 判断' : run.status === 'fallback' ? '本地规则兜底' : 'AI 与本地规则混合'} · ${xml(run.model ?? '')}</text>`);

  let cursorY = listTop;
  items.forEach((item, index) => {
    const layout = layouts[index];
    const cardH = layout.cardH;
    const y = cursorY;
    cursorY += cardH + gap;
    const c = colors[item.action] ?? colors.uncertain;
    const ev = item.evidence ?? {};
    const same = ev.same ?? {};
    const know = ev.knowledge ?? {};
    const causeText = (ev.causes ?? []).slice(0, 2).map((x) => `${x.cause}×${x.count}`).join('、');
    const reasonLines = wrapText(item.reason, 54, 2);
    const confidence = item.confidence == null ? '' : ` · ${Math.round(Number(item.confidence) * 100)}%`;
    const sourceText = item.overridden
      ? `人工改判 · AI 原判：${item.ai_action_text}`
      : `${item.source === 'ai' ? 'AI 判断' : '规则兜底'}${confidence}`;
    parts.push(`<g filter="url(#shadow)"><rect x="${M}" y="${y}" width="${IW}" height="${cardH}" rx="20" fill="#fffdf8" stroke="${c.border}" stroke-width="2"/></g>`);
    parts.push(`<rect x="${M}" y="${y + 18}" width="7" height="${cardH - 36}" rx="3.5" fill="${c.main}"/>`);
    parts.push(`<circle cx="${M + 36}" cy="${y + 39}" r="17" fill="${c.main}"/><text x="${M + 36}" y="${y + 45}" text-anchor="middle" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="17" font-weight="700" fill="#ffffff">${item.question_index}</text>`);
    parts.push(`<text x="${M + 66}" y="${y + 47}" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="23" font-weight="700" fill="${c.main}">${xml(TRIAGE_ACTION_TEXT[item.action] ?? item.action)}</text>`);
    parts.push(`<text x="${W - M - 24}" y="${y + 45}" text-anchor="end" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="15" fill="#716759">${xml(sourceText)}</text>`);
    parts.push(`<foreignObject x="${M + 24}" y="${y + 60}" width="${IW - 48}" height="${layout.stemH}" overflow="visible"><div xmlns="http://www.w3.org/1999/xhtml" class="triage-stem">${layout.rich.html}</div></foreignObject>`);
    const reasonTop = y + 60 + layout.stemH + 16;
    reasonLines.forEach((line, i) => parts.push(`<text x="${M + 24}" y="${reasonTop + i * 25}" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="18" fill="#463e34">${xml(line)}</text>`));
    const currentLabel = item.current_status === 'correct' ? '正确' : item.current_status === 'wrong' ? '错误' : '未作答/看不出';
    const evLine = `本次作答：${currentLabel}　·　历史同题 对 ${same.correct ?? 0} / 错 ${same.wrong ?? 0}　·　同知识点 对 ${know.correct ?? 0} / 错 ${know.wrong ?? 0}${causeText ? `　·　错因 ${causeText}` : ''}`;
    parts.push(`<text x="${M + 24}" y="${y + cardH - 18}" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="15" fill="${c.main}">${xml(evLine)}</text>`);
  });
  parts.push(`<text x="${W / 2}" y="${H - 30}" text-anchor="middle" font-family="Microsoft YaHei,PingFang SC,sans-serif" font-size="14" fill="#857968">原图、逐题结论与证据已保存在题迹题库 · 判断只作练习安排参考，可人工改判</text>`);
  parts.push('</svg>');
  return parts.join('\n');
}

/** 生成并写入存档图；返回文件路径。 */
export function regenerateTriageArtifact(db, runId) {
  const runRow = one(db, 'SELECT * FROM study_triage_runs WHERE id = ?', runId);
  if (!runRow) throw new TriageError('学情判断轮次不存在', 404);
  const image = one(db, 'SELECT * FROM images WHERE id = ?', runRow.image_id);
  const imagePath = image ? resolveDataPath(image.file_path) : null;
  if (!image || !existsSync(imagePath)) throw new TriageError('原图不存在，无法生成批注图', 404);
  const result = getTriageRun(db, runId);
  const file = path.join(config.triageDir, `${image.id}.svg`);
  mkdirSync(config.triageDir, { recursive: true });
  writeFileSync(file, buildTriageSvg(runRow, image, result.items), 'utf8');
  run(db, 'UPDATE study_triage_runs SET annotated_path = ? WHERE id = ?', toStoredDataPath(file), runId);
  return file;
}

/** 从已保存的成功识别输出里，恢复「识别题 → 作答记录」映射；不改任何旧数据。 */
export function inferTriageTargets(db, imageId) {
  const image = one(db, 'SELECT id, last_question_id FROM images WHERE id = ?', imageId);
  const attempt = one(
    db,
    `SELECT * FROM processing_attempts
      WHERE image_id = ? AND status = 'succeeded' AND raw_output IS NOT NULL
      ORDER BY attempt_no DESC LIMIT 1`,
    imageId,
  );
  if (!attempt) return { attemptId: null, targets: [] };
  const data = parseJson(attempt.raw_output, null);
  if (!data || typeof data !== 'object') return { attemptId: attempt.id, targets: [] };
  const detected = [data, ...(Array.isArray(data.questions) ? data.questions.slice(1) : [])].filter(
    (q) => q && String(q.stem ?? '').trim(),
  );
  const answers = all(
    db,
    `SELECT a.*, q.stem, q.question_type
       FROM answer_records a JOIN questions q ON q.id = a.question_id
      WHERE a.image_id = ? AND a.origin = 'image'
      ORDER BY a.rowid DESC`,
    imageId,
  );
  const used = new Set();
  const targets = [];
  detected.forEach((item, index) => {
    const norm = normalizeStem(item.stem);
    let match = answers.find((a) => !used.has(a.id) && normalizeStem(a.stem) === norm);
    // 老数据里人工改过题干、或旧版只落了第一题时，原始识别文本会对不上当前题干。
    // 第一题仍可通过 images.last_question_id 确认身份，不能因此让整张图漏掉判断。
    if (!match && index === 0 && image?.last_question_id) {
      match = answers.find((a) => !used.has(a.id) && a.question_id === image.last_question_id);
    }
    if (!match) return;
    used.add(match.id);
    targets.push({
      answerRecordId: match.id,
      questionId: match.question_id,
      questionIndex: index + 1,
      stem: match.stem,
      questionType: item.questionType ?? match.question_type,
      answer: item.answer ?? null,
    });
  });
  return { attemptId: attempt.id, targets };
}

/** 为旧版已完成图片补做判断；旧版第三态也会自动重判为二选一。后台调用，不阻塞监听端口。 */
export async function backfillStudyTriage(db, { limit = 50 } = {}) {
  const images = all(
    db,
    `SELECT i.* FROM images i
      WHERE i.status = 'done'
        AND (
          NOT EXISTS (SELECT 1 FROM study_triage_runs r WHERE r.image_id = i.id)
          OR EXISTS (
            SELECT 1 FROM study_judgements sj
             WHERE sj.action = 'uncertain'
               AND sj.run_id = (
                 SELECT r.id FROM study_triage_runs r
                  WHERE r.image_id = i.id ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
               )
          )
        )
      ORDER BY i.uploaded_at, i.rowid LIMIT ?`,
    Math.min(200, Math.max(1, Number(limit) || 50)),
  );
  const completed = [];
  for (const image of images) {
    try {
      if (getTriageForImage(db, image.id)) {
        const rerun = await rerunStudyTriage(db, image.id);
        completed.push(rerun.id);
        continue;
      }
      const inferred = inferTriageTargets(db, image.id);
      if (!inferred.targets.length) continue;
      const result = await runStudyTriage(db, {
        imageId: image.id,
        attemptId: inferred.attemptId,
        targets: inferred.targets,
      });
      completed.push(result.id);
    } catch (err) {
      console.warn(`[triage] 补做学情判断跳过 ${image.id}：${err?.message ?? err}`);
    }
  }
  return completed;
}

/** 对已处理图片按当前错题历史重新判断一轮，不重新识别、不改题目。 */
export async function rerunStudyTriage(db, imageId) {
  const image = one(db, 'SELECT * FROM images WHERE id = ?', imageId);
  if (!image) throw new TriageError('图片不存在', 404);
  if (image.status !== 'done') throw new TriageError('图片尚未处理完成', 409);
  const latest = getTriageForImage(db, imageId);
  let targets = [];
  let attemptId = latest?.attempt_id ?? null;
  if (latest) {
    targets = latest.items
      .filter((item) => item.answer_record_id && item.question_id)
      .map((item) => ({
        answerRecordId: item.answer_record_id,
        questionId: item.question_id,
        questionIndex: item.question_index,
        stem: item.stem,
        questionType: item.question_type,
      }));
  }
  if (!targets.length) {
    const inferred = inferTriageTargets(db, imageId);
    targets = inferred.targets;
    attemptId = inferred.attemptId;
  }
  if (!targets.length) throw new TriageError('这张图片没有可判断的题目', 409);
  return runStudyTriage(db, { imageId, attemptId, targets });
}
