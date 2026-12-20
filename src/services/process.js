import { one, all, run } from '../db/index.js';
import { newId, nowIso, mergeFlags } from '../domain/ids.js';
import { config, resolveDataPath } from '../config.js';
import * as structure from './structure.js';
import { ensureSubject } from './subjects.js';
import { resolveQuestion } from './dedupe.js';
import { addAnswerRecord, setKnowledge, addQuestionFlags, updateQuestion } from './questions.js';
import { createReviewItem } from './review.js';
import { latestUpload } from './images.js';
import { runStudyTriage } from './triage.js';
import { buildImageTitle } from './imageTitles.js';

export class ProcessError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ProcessError';
    this.statusCode = statusCode;
  }
}

/**
 * 启动自愈：进程被关掉时可能留下"processing 但没有活着的尝试"的图片。
 * 先把所有超时的 running 收敛掉，再给仍然卡住的图片补一次后台处理。
 */
export function resumeAfterRestart(db) {
  const images = all(db, "SELECT DISTINCT image_id FROM processing_attempts WHERE status = 'running'");
  for (const row of images) expireStaleAttempts(db, row.image_id);

  const stuck = all(
    db,
    "SELECT id, status FROM images WHERE status IN ('pending', 'processing') ORDER BY uploaded_at, rowid",
  );
  const triggered = [];
  for (const image of stuck) {
    const running = one(
      db,
      "SELECT id FROM processing_attempts WHERE image_id = ? AND status = 'running'",
      image.id,
    );
    if (running) continue;
    try {
      triggerProcessing(db, image.id, { idempotencyKey: `resume-${image.id}` });
      triggered.push(image.id);
    } catch (err) {
      console.warn(`[process] 启动自愈跳过 ${image.id}：${err?.message ?? err}`);
    }
  }
  return triggered;
}

/**
 * 惰性超时判定（v2 §4.5）：不跑定时任务，读到状态时算。
 */
export function expireStaleAttempts(db, imageId) {
  const now = Date.now();
  const running = all(
    db,
    "SELECT * FROM processing_attempts WHERE image_id = ? AND status = 'running'",
    imageId,
  );
  for (const attempt of running) {
    if (now - Date.parse(attempt.started_at) <= config.processingTimeoutMs) continue;
    run(
      db,
      "UPDATE processing_attempts SET status = 'timed_out', finished_at = ?, error = ? WHERE id = ?",
      nowIso(),
      '处理超时（惰性判定）',
      attempt.id,
    );
    run(db, "UPDATE images SET status = 'failed', updated_at = ? WHERE id = ?", nowIso(), imageId);
    createReviewItem(db, {
      kind: 'image_failed',
      targetType: 'processing_attempt',
      targetId: attempt.id,
      reason: '处理超时，可重新触发',
    });
  }
}

function latestRunning(db, imageId) {
  return one(
    db,
    `SELECT * FROM processing_attempts
      WHERE image_id = ? AND status = 'running'
      ORDER BY attempt_no DESC LIMIT 1`,
    imageId,
  );
}

/**
 * 手动触发处理（v2 §4）。
 * - 处理中且未超时 → 幂等返回现有尝试
 * - 失败 / 超时 → 新建尝试（attempt_no 自增）
 */
export async function triggerProcessing(
  db,
  imageId,
  { idempotencyKey = null, sync = false, force = false } = {},
) {
  const image = one(db, 'SELECT * FROM images WHERE id = ?', imageId);
  if (!image) throw new ProcessError('图片不存在', 404);
  if (image.status === 'done' && !force) {
    throw new ProcessError('图片已处理完成；如需重新识别请点「重新识别」，或重新上传', 409);
  }


  expireStaleAttempts(db, imageId);

  const running = latestRunning(db, imageId);
  if (running) {
    if (idempotencyKey && running.idempotency_key === idempotencyKey) {
      return { accepted: false, reason: 'idempotent_replay', attempt: running };
    }
    return { accepted: false, reason: 'already_running', attempt: running };
  }

  const last = one(
    db,
    'SELECT COALESCE(MAX(attempt_no), 0) AS n FROM processing_attempts WHERE image_id = ?',
    imageId,
  );
  const attemptId = newId('att');
  run(
    db,
    `INSERT INTO processing_attempts
       (id, image_id, attempt_no, idempotency_key, status, started_at)
     VALUES (?,?,?,?, 'running', ?)`,
    attemptId,
    imageId,
    (last?.n ?? 0) + 1,
    idempotencyKey ?? newId('idem'),
    nowIso(),
  );
  run(db, "UPDATE images SET status = 'processing', updated_at = ? WHERE id = ?", nowIso(), imageId);

  const attempt = one(db, 'SELECT * FROM processing_attempts WHERE id = ?', attemptId);

  if (sync) {
    const result = await runAttempt(db, attemptId);
    return { accepted: true, attempt, result };
  }

  setTimeout(() => {
    runAttempt(db, attemptId).catch((err) => {
      // 兜底：runAttempt 内部已记录失败，这里只防止未捕获异常
      console.error('[process] attempt crashed:', err?.message ?? err);
    });
  }, 0);

  return { accepted: true, attempt };
}

/**
 * 执行一次处理尝试：识别 → 判重 → 作答记录 → 知识点 → 状态/标记。
 */
export async function runAttempt(db, attemptId) {
  const attempt = one(db, 'SELECT * FROM processing_attempts WHERE id = ?', attemptId);
  if (!attempt) throw new ProcessError('处理尝试不存在', 404);
  const image = one(db, 'SELECT * FROM images WHERE id = ?', attempt.image_id);
  const upload = latestUpload(db, image.id);
  let declaredStatus = upload?.declared_status ?? 'unanswered';

  try {
    const recognized = await structure.recognizeStructured({
      filePath: resolveDataPath(image.file_path),
      mime: image.mime,
      sha256: image.sha256,
    });
    const data = recognized.data;

    // 「拍完就结束」：用户上传时没标对错（默认"未作答"）时，由 AI 从照片判断这次作答对不对
    const judgedStatus =
      typeof data.answerCorrect === 'boolean' ? (data.answerCorrect ? 'correct' : 'wrong') : null;
    const aiJudged = declaredStatus === 'unanswered' && judgedStatus;
    if (aiJudged) {
      declaredStatus = judgedStatus;
      if (upload?.id) {
        run(db, 'UPDATE image_uploads SET declared_status = ? WHERE id = ?', judgedStatus, upload.id);
      }
    }

    const imageFlags = [];
    if (aiJudged) imageFlags.push('status_ai_judged');
    const confidence = Number(data.confidence ?? 1);
    if (confidence < config.ai.lowConfidence) imageFlags.push('low_confidence');
    if (!data.answer || !data.explanation) imageFlags.push('incomplete_fields');
    if ((data.multiQuestionCount ?? 1) > 1) imageFlags.push('multi_question');
    if (recognized.degraded) imageFlags.push('degraded_split');

    const subject = ensureSubject(db, data.subject);
    const subjectUnconfirmed =
      Number(data.subjectConfidence ?? 1) < config.ai.subjectLowConfidence || !data.subject;

    const dedupe = await resolveQuestion(db, {
      subjectId: subject.id,
      stem: data.stem,
      questionType: data.questionType,
      trigger: 'image',
      skipPreselect: subjectUnconfirmed,
      source: String(data.source ?? '').trim() || null,
    });

    // 答案与解析落库：新建题直接写入，复用题只补空字段，不覆盖已有内容（v2 §5.2）
    const existing = one(db, 'SELECT * FROM questions WHERE id = ?', dedupe.questionId);
    if (dedupe.created) {
      const patch = {};
      if (data.answer != null) patch.answer = data.answer;
      if (data.explanation != null) patch.explanation = data.explanation;
      if (Object.keys(patch).length) updateQuestion(db, dedupe.questionId, patch);
    } else {
      const patch = {};
      if (!existing?.answer && data.answer) patch.answer = data.answer;
      if (!existing?.explanation && data.explanation) patch.explanation = data.explanation;
      // 出处：复用的旧题没记出处时，用手上这次识别到的补上（不覆盖已有）
      if (!existing?.source && data.source) patch.source = String(data.source).trim();
      if (Object.keys(patch).length) updateQuestion(db, dedupe.questionId, patch);
    }

    // 错因：仅错误时有值；AI 未给出则补生成一次并标记 AI 推测
    let cause = null;
    let causeOrigin = null;
    const answerFlags = [];
    if (declaredStatus === 'wrong') {
      if (data.cause) {
        cause = data.cause;
        causeOrigin = 'ai';
      } else {
        cause = await structure.suggestCause(data.stem);
        causeOrigin = 'ai_guessed';
        answerFlags.push('cause_guessed');
      }
    }

    const record = addAnswerRecord(db, {
      questionId: dedupe.questionId,
      status: declaredStatus,
      imageId: image.id,
      imageUploadId: upload?.id ?? null,
      studentAnswer: String(data.studentAnswer ?? '').trim() || null,
      cause,
      causeOrigin,
      reviewFlags: answerFlags,
      origin: 'image',
    });

    // 学情分拣目标：先收集本次产生的作答记录，后面统一作为「本次」从历史证据里排除。
    const triageTargets = [
      {
        answerRecordId: record.id,
        questionId: dedupe.questionId,
        questionIndex: 1,
        stem: data.stem,
        questionType: data.questionType,
        answer: data.answer,
      },
    ];

    // 知识点：主知识点唯一且必填，缺失留空并打标
    const points = Array.isArray(data.knowledgePoints) ? data.knowledgePoints : [];
    const hasPrimary = points.some((p) => p.role === 'primary');
    setKnowledge(db, dedupe.questionId, subject.id, points);
    if (!hasPrimary) {
      imageFlags.push('missing_primary_knowledge');
      addQuestionFlags(db, dedupe.questionId, ['missing_primary_knowledge']);
    }
    // 题目自带配图（图/表/坐标系/几何图形）：标出来后前端在详情里贴原图
    if (data.hasFigure === true) {
      addQuestionFlags(db, dedupe.questionId, ['has_figure']);
    }

    // 一图多题：模型给了按题拆分的结果时，把第 2..N 道一并落库（增量，失败不影响第一道）
    const extraQuestions = Array.isArray(data.questions) ? data.questions.slice(1) : [];
    const extraQuestionIds = [];
    for (const extra of extraQuestions) {
      const extraStem = String(extra?.stem ?? '').trim();
      if (extraStem.length < 2) continue;
      try {
        const extraSubject = ensureSubject(db, extra?.subject || data.subject);
        const extraDedupe = await resolveQuestion(db, {
          subjectId: extraSubject.id,
          stem: extraStem,
          questionType: extra?.questionType ?? data.questionType,
          trigger: 'image',
          skipPreselect: subjectUnconfirmed || !extra?.subject,
          source: String(extra?.source ?? data.source ?? '').trim() || null,
        });
        const patch = {};
        if (extra?.answer) patch.answer = String(extra.answer);
        if (extra?.explanation) patch.explanation = String(extra.explanation);
        if (Object.keys(patch).length) updateQuestion(db, extraDedupe.questionId, patch);
        const extraPoints = Array.isArray(extra?.knowledgePoints) ? extra.knowledgePoints : [];
        setKnowledge(db, extraDedupe.questionId, extraSubject.id, extraPoints);
        if (extra?.hasFigure === true) addQuestionFlags(db, extraDedupe.questionId, ['has_figure']);
        const extraRecord = addAnswerRecord(db, {
          questionId: extraDedupe.questionId,
          status: 'unanswered',
          imageId: image.id,
          imageUploadId: upload?.id ?? null,
          cause: null,
          causeOrigin: null,
          reviewFlags: ['multi_question_extra'],
          origin: 'image',
        });
        triageTargets.push({
          answerRecordId: extraRecord.id,
          questionId: extraDedupe.questionId,
          questionIndex: 1 + extraQuestionIds.length + 1,
          stem: extraStem,
          questionType: extra?.questionType ?? data.questionType,
          answer: extra?.answer ?? null,
        });
        extraQuestionIds.push(extraDedupe.questionId);
      } catch (extraErr) {
        console.warn('[process] 第 2..N 道落库失败：', extraErr?.message ?? extraErr);
      }
    }

    // 自动给照片起一个看得懂的名字，随后立刻显示在列表、学情页和批注存档图。
    const imageTitle = buildImageTitle(db, triageTargets.map((x) => x.questionId), data.subject);
    run(db, 'UPDATE images SET title = ? WHERE id = ?', imageTitle, image.id);

    // 学情分拣：本次照片对错 + 上传前历史，为每道题直接安排「自己写 / 可直接抄答案」。
    // AI 超时或输出不合格时 triage 服务自己降级为本地规则，不拖垮识别入库。
    let triage = null;
    try {
      triage = await runStudyTriage(db, {
        imageId: image.id,
        attemptId,
        targets: triageTargets,
      });
    } catch (triageErr) {
      console.warn(`[process] 学情分拣失败（识别结果不受影响）：${triageErr?.message ?? triageErr}`);
    }

    const ts = nowIso();
    run(
      db,
      `UPDATE images SET status = 'done', review_flags = ?, last_question_id = ?, updated_at = ?
        WHERE id = ?`,
      mergeFlags(image.review_flags, imageFlags),
      dedupe.questionId,
      ts,
      image.id,
    );
    run(
      db,
      `UPDATE processing_attempts SET status = 'succeeded', finished_at = ?, raw_output = ?
        WHERE id = ?`,
      ts,
      JSON.stringify(data),
      attemptId,
    );

    // 审查条目（非阻塞）
    if (imageFlags.includes('low_confidence')) {
      createReviewItem(db, {
        kind: 'answer',
        targetType: 'answer_record',
        targetId: record.id,
        reason: `识别置信度偏低（${confidence}）`,
        confidence,
      });
    }
    if (imageFlags.includes('incomplete_fields')) {
      createReviewItem(db, {
        kind: 'answer',
        targetType: 'answer_record',
        targetId: record.id,
        reason: '答案或解析缺失',
        confidence,
      });
    }
    if (imageFlags.includes('multi_question')) {
      createReviewItem(db, {
        kind: 'image_multi',
        targetType: 'image',
        targetId: image.id,
        reason:
          extraQuestionIds.length > 0
            ? `一图多题（识别到 ${data.multiQuestionCount} 道），已自动落库 ${1 + extraQuestionIds.length} 道，其余待补录`
            : `一图多题（识别到 ${data.multiQuestionCount} 道），仅落库第一道，其余待补录`,
        confidence,
      });
    }
    if (answerFlags.includes('cause_guessed')) {
      createReviewItem(db, {
        kind: 'answer',
        targetType: 'answer_record',
        targetId: record.id,
        reason: '错因由 AI 推测，建议复核',
        confidence,
      });
    }

    return {
      ok: true,
      questionId: dedupe.questionId,
      answerRecordId: record.id,
      conclusion: dedupe.conclusion,
      flags: imageFlags,
      additionalQuestionIds: extraQuestionIds,
      triageRunId: triage?.id ?? null,
    };
  } catch (err) {
    const ts = nowIso();
    const raw = err?.rawOutput ?? null;
    run(
      db,
      `UPDATE processing_attempts
          SET status = 'failed', finished_at = ?, error = ?, raw_output = ?
        WHERE id = ?`,
      ts,
      String(err?.message ?? err),
      raw ?? attempt.raw_output ?? null,
      attemptId,
    );
    run(db, "UPDATE images SET status = 'failed', updated_at = ? WHERE id = ?", ts, image.id);
    createReviewItem(db, {
      kind: 'image_failed',
      targetType: 'processing_attempt',
      targetId: attemptId,
      reason: `处理失败：${String(err?.message ?? err)}`,
    });
    return { ok: false, error: String(err?.message ?? err) };
  }
}

/**
 * 处理状态查询（含惰性超时收敛）。
 */
export function getProcessingStatus(db, imageId) {
  const image = one(db, 'SELECT * FROM images WHERE id = ?', imageId);
  if (!image) return null;
  expireStaleAttempts(db, imageId);
  const attempts = all(
    db,
    'SELECT * FROM processing_attempts WHERE image_id = ? ORDER BY attempt_no',
    imageId,
  );
  const latest = attempts.at(-1) ?? null;
  const current = one(db, 'SELECT status FROM images WHERE id = ?', imageId);
  return {
    imageId,
    status: current.status,
    latestAttempt: latest,
    attempts,
    canRetry: ['pending', 'failed'].includes(current.status),
  };
}
