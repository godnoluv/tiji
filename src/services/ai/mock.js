/**
 * Mock AI provider —— 零外网依赖，结果确定，用于跑通整条链路。
 * 替换真实模型时，只需在 src/services/ai/ 下新增同签名的 adapter 并在 index.js 注册。
 *
 * 签名约定：
 *   recognize({ filePath?, mime?, sha256?, text? }) -> Recognized
 *   judgeSameQuestion({ stem, candidateStem }) -> { same: boolean, reason?: string }
 *   generateCause({ stem }) -> { cause: string }
 *   assessQuestions({ questions }) -> { items: [{ key, action, confidence, reason }] }
 */

import { config } from '../../config.js';
import { ruleBasedJudgement } from '../../domain/studyRules.js';

const CAUSES = ['概念不清', '审题偏差', '计算失误', '步骤遗漏', '公式记错', '单位换算错'];

function hashInt(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** 测试钩子：AI_MOCK_ANSWER_CORRECT=true|false 模拟"看图判断这次作答对不对" */
function mockAnswerCorrect() {
  const raw = process.env.AI_MOCK_ANSWER_CORRECT;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

/** 测试钩子：AI_MOCK_STUDENT_ANSWER 模拟"照片里学生写了什么" */
function mockStudentAnswer() {
  return process.env.AI_MOCK_STUDENT_ANSWER ?? '';
}

/** 测试钩子：AI_MOCK_SOURCE 模拟"识别到的题目出处" */
function mockSource() {
  return process.env.AI_MOCK_SOURCE ?? '';
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function guessFromText(text) {
  const t = String(text ?? '');
  const m = t.match(/(-?\d+)\s*([+\-*/×÷])\s*(-?\d+)/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[3]);
    const op = m[2];
    const value = op === '+' ? a + b : op === '-' ? a - b : op === '*' || op === '×' ? a * b : b === 0 ? NaN : a / b;
    if (Number.isFinite(value)) {
      return {
        answer: String(value),
        explanation: `${a} ${op} ${b} = ${value}`,
      };
    }
  }
  return { answer: '【AI 草稿】待补充答案', explanation: '【AI 草稿】待补充解析' };
}

export async function recognize(input) {
  if (process.env.AI_MOCK_FAIL === '1') {
    throw new Error('mock provider: 识别失败（AI_MOCK_FAIL=1）');
  }
  await delay(5);

  const seed = input?.text ? `t:${input.text}` : `s:${input?.sha256 ?? 'unknown'}`;
  const h = hashInt(seed);

  // 手动录入：题干已知
  if (input?.text) {
    const { answer, explanation } = guessFromText(input.text);
    return {
      subject: '数学',
      // 测试钩子：用于覆盖"科目未确认 → 跳过预筛"的分支
      subjectConfidence: Number(process.env.AI_MOCK_SUBJECT_CONFIDENCE ?? 0.95),
      questionType: /选择|A\.|B\./.test(input.text) ? 'choice' : 'solution',
      stem: String(input.text).trim(),
      source: mockSource(),
      answer,
      explanation,
      knowledgePoints: [
        { name: '四则运算', role: 'primary' },
        { name: '口算', role: 'secondary' },
      ],
      cause: null,
      studentAnswer: mockStudentAnswer(),
      // 测试钩子：模拟"AI 从照片判断对错"
      answerCorrect: mockAnswerCorrect(),
      multiQuestionCount: 1,
      confidence: 0.9,
      raw: { provider: 'mock', mode: 'text' },
    };
  }

  // 图片：确定性地造一道题
  const n = (h % 97) + 3;
  const m = (Math.floor(h / 97) % 89) + 2;
  const confidence = Number((0.5 + ((h >> 3) % 50) / 100).toFixed(2));
  const multiQuestionCount = h % 11 === 0 ? 2 : 1;

  return {
    subject: '数学',
    subjectConfidence: Number((0.6 + ((h >> 5) % 40) / 100).toFixed(2)),
    questionType: 'solution',
    stem: `计算 ${n} + ${m} 的值。`,
    source: mockSource(),
    answer: String(n + m),
    explanation: `${n} + ${m} = ${n + m}`,
    knowledgePoints: [
      { name: '整数加法', role: 'primary' },
      { name: '口算', role: 'secondary' },
    ],
    cause: null,
    studentAnswer: mockStudentAnswer(),
    answerCorrect: mockAnswerCorrect(),
    multiQuestionCount,
    confidence,
    raw: { provider: 'mock', mode: 'image', seed: h },
  };
}

export async function judgeSameQuestion({ stem, candidateStem }) {
  if (process.env.AI_MOCK_JUDGE_FAIL === '1') {
    throw new Error('mock provider: 云端判重失败（AI_MOCK_JUDGE_FAIL=1）');
  }
  await delay(5);
  const { dice } = await import('../../domain/similarity.js');
  const { normalizeStem } = await import('../../domain/normalize.js');
  const score = dice(normalizeStem(stem), normalizeStem(candidateStem ?? ''));
  return {
    same: score >= config.ai.cloudSameThreshold,
    score: Number(score.toFixed(4)),
    reason: `mock 云端判重：相似度 ${score.toFixed(4)}`,
  };
}

export async function generateCause({ stem }) {
  await delay(5);
  const h = hashInt(String(stem ?? ''));
  return { cause: CAUSES[h % CAUSES.length] };
}

/** mock 的详细解析同样保留分步结构，便于离线测试排版与回填流程。 */
export async function explainQuestion({ stem, answer, explanation = '' } = {}) {
  await delay(5);
  return {
    explanation: [
      '【思路】',
      '先看清题目给出的条件和所求目标，再选择对应的方法；这里按步骤写出推理依据。',
      '【详细步骤】',
      `1. 审题：${String(stem ?? '').trim()}`,
      `2. 根据题意完成推导或计算，得到标准答案：${String(answer ?? '（暂无）').trim()}。`,
      `3. 简要依据：${String(explanation ?? '').trim() || '逐步检查条件与计算结果。'}`,
      '【易错点】',
      '注意题目中的限制条件、运算符号和单位，最后把结果代回原题检查。',
    ].join('\n'),
  };
}

/**
 * 学情分拣的 mock：没有真实模型时也按同一套历史证据规则工作。
 * AI_MOCK_TRIAGE_ACTION=write|copy 可让测试模拟模型给出不同结论。
 */
export async function assessQuestions({ questions = [] } = {}) {
  if (process.env.AI_MOCK_TRIAGE_FAIL === '1') {
    throw new Error('mock provider: 学情判断失败（AI_MOCK_TRIAGE_FAIL=1）');
  }
  await delay(5);
  const forced = String(process.env.AI_MOCK_TRIAGE_ACTION ?? '').trim();
  return {
    items: questions.map((q) => {
      const base = ruleBasedJudgement({
        evidence: q.evidence,
        current: q.current,
        questionType: q.questionType,
        stem: q.stem,
      });
      if (['write', 'copy'].includes(forced)) {
        return { key: q.key, action: forced, confidence: 0.88, reason: `mock 学情判断：按测试设置给出 ${forced}。` };
      }
      return { key: q.key, ...base };
    }),
  };
}
