import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { one, all, run } from '../db/index.js';
import { newId, nowIso } from '../domain/ids.js';
import { config, toStoredDataPath } from '../config.js';
import { addAnswerRecord, getQuestionKnowledge, updateAnswerRecord } from './questions.js';
import { createReviewItem } from './review.js';
import { suggestCause } from './structure.js';
import { getTriageForImage } from './triage.js';

const ALLOWED_MIME = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/heic', '.heic'],
  ['image/heif', '.heif'],
  ['image/gif', '.gif'],
]);

export const ANSWER_STATUSES = ['correct', 'wrong', 'unanswered'];

export class UploadError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'UploadError';
    this.statusCode = statusCode;
  }
}

function assertStatus(status) {
  if (!ANSWER_STATUSES.includes(status)) {
    throw new UploadError(`作答状态非法：${status}（可用：correct / wrong / unanswered）`);
  }
}

/**
 * 上传图片（v2 §3）。
 * - 按内容哈希去重，命中则复用图片记录
 * - 每次上传都产生一条"上传事件"（携带本次作答状态）
 * - 图片已完成时，直接为本次上传补一条作答记录（v2 §3.1）
 */
export function uploadImage(db, { buffer, mime, declaredStatus = 'unanswered', note = null }) {
  assertStatus(declaredStatus);
  if (!buffer?.length) throw new UploadError('空文件');
  if (buffer.length > config.maxUploadBytes) {
    throw new UploadError(`文件过大（上限 ${Math.round(config.maxUploadBytes / 1024 / 1024)}MB）`, 413);
  }
  if (!ALLOWED_MIME.has(mime)) {
    throw new UploadError(`不支持的图片格式：${mime}`, 415);
  }

  const sha256 = createHash('sha256').update(buffer).digest('hex');
  let image = one(db, 'SELECT * FROM images WHERE sha256 = ?', sha256);
  const created = !image;

  if (created) {
    mkdirSync(config.imageDir, { recursive: true });
    const filePath = path.join(config.imageDir, sha256 + ALLOWED_MIME.get(mime));
    writeFileSync(filePath, buffer);
    const storedPath = toStoredDataPath(filePath);

    const IID = newId('img');
    const ts = nowIso();
    run(
      db,
      `INSERT INTO images
         (id, sha256, file_path, mime, bytes, status, review_flags, uploaded_at, updated_at)
       VALUES (?,?,?,?,?, 'pending', '[]', ?, ?)`,
      IID,
      sha256,
      storedPath,
      mime,
      buffer.length,
      ts,
      ts,
    );
    image = one(db, 'SELECT * FROM images WHERE id = ?', IID);
  }

  const uploadId = newId('up');
  run(
    db,
    'INSERT INTO image_uploads (id, image_id, declared_status, note, created_at) VALUES (?,?,?,?,?)',
    uploadId,
    image.id,
    declaredStatus,
    note,
    nowIso(),
  );
  const upload = one(db, 'SELECT * FROM image_uploads WHERE id = ?', uploadId);

  // 已完成图片再次上传：默认只补一次作答记录，不重跑 AI、不改题目。
  // 例外：关联题目已被作废（invalid）—— 再次拍同一张通常是"这张我要收回来"，复活题目并交给上层重新识别。
  if (!created && image.status === 'done') {
    const questionId = image.last_question_id ?? latestAnsweredQuestionId(db, image.id);
    if (questionId) {
      const question = one(db, 'SELECT id, stem, status FROM questions WHERE id = ?', questionId);
      if (question?.status === 'invalid') {
        run(db, "UPDATE questions SET status = 'normal', updated_at = ? WHERE id = ?", nowIso(), questionId);
        return {
          image,
          upload,
          created,
          reused: true,
          answerRecord: null,
          revivedQuestion: { ...question, status: 'normal' },
        };
      }
      const record = addAnswerRecord(db, {
        questionId,
        status: declaredStatus,
        imageId: image.id,
        imageUploadId: upload.id,
        origin: 'image',
        reviewFlags: ['reupload_answer'],
      });
      return { image, upload, created, reused: true, answerRecord: record, question };
    }
  }

  return { image, upload, created, reused: !created, answerRecord: null };
}

/**
 * 已完成但 last_question_id 为空的兜底：从上一条作答记录反查题目。
 * 没有这层兜底会静默丢掉"再记一次作答"，用户以为记上了。
 */
function latestAnsweredQuestionId(db, imageId) {
  return (
    one(
      db,
      `SELECT question_id FROM answer_records
        WHERE image_id = ? ORDER BY answered_at DESC, rowid DESC LIMIT 1`,
      imageId,
    )?.question_id ?? null
  );
}

/**
 * 重复上传补记的作答若为"错误"却没有错因，补生成一次并标记为 AI 推测（v2 §3.1 / §5.5）。
 */
export async function fillCauseIfNeeded(db, answerRecord) {
  if (!answerRecord || answerRecord.status !== 'wrong' || answerRecord.cause) return answerRecord;
  const question = one(db, 'SELECT stem FROM questions WHERE id = ?', answerRecord.question_id);
  if (!question) return answerRecord;
  const cause = await suggestCause(question.stem);
  const updated = updateAnswerRecord(db, answerRecord.id, {
    cause,
    cause_origin: 'ai_guessed',
    review_flags: ['cause_guessed', 'reupload_answer'],
  });
  createReviewItem(db, {
    kind: 'answer',
    targetType: 'answer_record',
    targetId: answerRecord.id,
    reason: '重复上传补记的错因由 AI 推测，建议复核',
  });
  return updated;
}

export function latestUpload(db, imageId) {  return one(
    db,
    'SELECT * FROM image_uploads WHERE image_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    imageId,
  );
}

export function listImages(db, { status = null, limit = 100 } = {}) {
  const rows = status
    ? all(db, 'SELECT * FROM images WHERE status = ? ORDER BY uploaded_at DESC LIMIT ?', status, limit)
    : all(db, 'SELECT * FROM images ORDER BY uploaded_at DESC LIMIT ?', limit);
  return rows.map((img) => {
    const upload = latestUpload(db, img.id);
    const attempts = one(
      db,
      'SELECT COUNT(*) AS n FROM processing_attempts WHERE image_id = ?',
      img.id,
    );
    // done 的图片直接带出识别结果，前端不必再为每张图单独请求题目详情
    const question =
      img.status === 'done' && img.last_question_id
        ? one(
            db,
            `SELECT q.id, q.stem, q.answer, q.explanation, q.source, q.status, q.updated_at, s.name AS subject_name
               FROM questions q JOIN subjects s ON s.id = q.subject_id WHERE q.id = ?`,
            img.last_question_id,
          )
        : null;
    return {
      ...img,
      latest_upload: upload,
      attempt_count: attempts?.n ?? 0,
      triage: getTriageForImage(db, img.id),
      question: question
        ? { ...question, knowledge: getQuestionKnowledge(db, question.id) }
        : null,
    };
  });
}

export function getImage(db, imageId) {
  const image = one(db, 'SELECT * FROM images WHERE id = ?', imageId);
  if (!image) return null;
  return {
    ...image,
    triage: getTriageForImage(db, image.id),
    uploads: all(db, 'SELECT * FROM image_uploads WHERE image_id = ? ORDER BY created_at', imageId),
    attempts: all(
      db,
      'SELECT * FROM processing_attempts WHERE image_id = ? ORDER BY attempt_no',
      imageId,
    ),
    answers: all(db, 'SELECT * FROM answer_records WHERE image_id = ? ORDER BY created_at', imageId),
  };
}
