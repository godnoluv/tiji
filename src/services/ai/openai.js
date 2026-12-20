/**
 * OpenAI 兼容 provider —— 任何暴露 `POST {baseUrl}/chat/completions` 的服务都能接
 * （OpenAI、DeepSeek、通义、Kimi、硅基流动、Ollama / vLLM / LM Studio 等）。
 *
 * 配置（环境变量，见 README「接入真实识别」）：
 *   AI_PROVIDER=openai
 *   AI_BASE_URL=https://api.openai.com/v1
 *   AI_MODEL=gpt-4o-mini
 *   AI_API_KEY=sk-...
 *   AI_TIMEOUT_MS=60000  AI_MAX_TOKENS=1200
 *
 * 签名与 ./mock.js 完全一致：
 *   recognize({ filePath?, mime?, sha256?, text? }) -> Recognized
 *   judgeSameQuestion({ stem, candidateStem }) -> { same, score?, reason? }
 *   generateCause({ stem }) -> { cause }
 */

import { readFile } from 'node:fs/promises';
import { config } from '../../config.js';

export class AIError extends Error {
  constructor(message, detail = null) {
    super(message);
    this.name = 'AIError';
    this.detail = detail;
  }
}

const CAUSES = ['概念不清', '审题偏差', '计算失误', '步骤遗漏', '公式记错', '单位换算错'];
const QUESTION_TYPES = new Set(['choice', 'fill', 'solution', 'short', 'other']);

const RECOGNIZE_SYSTEM = `你是题目识别与解答助手。读取用户给的图片或文字，输出且只输出一个 JSON 对象（不要解释、不要 Markdown 代码块），字段如下：
{
  "subject": "科目，优先从 语文/数学/英语/物理/化学/生物 六门中选择；明显不属于这六门时按实际学科填写",
  "subjectConfidence": 0 到 1,
  "questionType": "choice | fill | solution | short | other",
  "stem": "题干全文（不含答案）",
  "source": "题目出处：书名/试卷名 + 页码或题号，如「五三 高中同步 P32 第 8 题」「XX 中学 2024 高三月考」；看不出就空字符串",
  "answer": "标准答案",
  "explanation": "解题解析",
  "knowledgePoints": [{"name": "知识点名", "role": "primary 或 secondary"}],
  "studentAnswer": "照片里学生写的作答，没有就空字符串",
  "answerCorrect": true 或 false 或 null（看不出/没有作答时 null）,
  "cause": "仅当图上能看出学生答错时给出错因，否则 null",
  "hasFigure": true 或 false（题目里带有图、表、坐标系、几何图形时为 true）,
  "multiQuestionCount": 1,
  "questions": [
    {"stem": "第 1 道题干", "questionType": "solution", "answer": "...", "explanation": "...", "subject": "数学", "hasFigure": false, "source": "出处，可空", "knowledgePoints": [{"name": "知识点", "role": "primary"}]}
  ],
  "confidence": 0 到 1
}
要求：
- stem 必须是图中/输入中真实出现的文字，不得编造；字迹不清就按看到的写并降低 confidence。
- stem 不要带题号、分值、页码、页眉页脚（如「3.」「（5分）」「第 2 页」）；只保留题干本身。
- 选择题：选项不要挤在题干同一行里。题干一行，然后每个选项单独一行，写成 "A. 内容" / "B. 内容"，用换行符 \\n 分隔；选项内容是公式时用 $...$ 包住，如 "A. $\\frac{1}{2}$"。判断题、填空题、解答题按原文换行即可。
- 有 A/B/C/D 选项的判断题、选择题用 choice；填空题用 fill；需要写过程的解答题用 solution；其它简答用 short。
- 公式一律用 LaTeX 写在 $...$ 里（行内），独立成行的推导可用 $$...$$，例如 $x^2$、$\\frac{1}{2}$、$\\sqrt{3}$、$a+2b=4$；不要把公式写成图片或纯文本。中文与公式混排时，$ 只包住公式部分。不要输出 Markdown 代码块。
- 题目里有配图、表格、几何图形或坐标系时：hasFigure 给 true，并在 stem 里保留"如图"这类文字引用；不要去描述图形细节，也不要编造图形内容。
- source 只抄图上真实出现的出处信息（卷头、页眉页脚、书名、章节、页码、「第 N 题」编号、学校与考试名称）；只看到一部分就只写看到的那部分；完全看不出来就空字符串，不要编。
- answer 给出可直接核对的结果（选择题给选项字母与内容）。explanation 写成长度适中的分步解析：通常 350–600 个汉字，复杂多选项题最多约 800 字。依次包含【思路】1–2 句；【关键步骤】用 1. 2. 3. 列出 3–5 个关键推导，写公式依据与必要计算；选择题只解释正确项和主要干扰项，不必逐项长篇展开；【易错点】只留 1–2 条。每个步骤单独换行，公式用 LaTeX 包在 $...$ 中。不要写完整教科书式长篇、不要重复同一推导；一图多题时每道题都按这个适中长度输出，并优先保证 JSON 完整闭合。确实看不出答案时两者都填空字符串，不要猜。
- 同时读照片里学生的作答：studentAnswer 抄下学生写的内容（没有作答留空），answerCorrect 只在"看得很清楚、能确定对错"时给 true/false，字迹看不清、空白、只有题目没作答时给 null，不要猜。
- knowledgePoints 给 1–3 个，第一个必须是 primary，其余 secondary，用学科通用叫法（如「一元二次方程」「整式乘法」「古诗默写」）。
- 一图多题时：multiQuestionCount 填总题数，questions 按从上到下的顺序逐题给出（顶层字段仍必须是第一道）；单题时 questions 只给一道即可。
- 多道题如果科目不同，可以在 questions[i].subject 里单独写。
- confidence 反映"题干文字是否清晰可读"，不是"答案是否正确"。`;

const JUDGE_SYSTEM = `你是题库判重助手。判断 A 题与 B 题是否为同一道题：忽略排版、题号、分值标注、错别字与细微改写；题干主体与所问内容一致才算同一题。输出且只输出 JSON：{"same": true 或 false, "confidence": 0 到 1, "reason": "简短理由"}`;

const CAUSE_SYSTEM = `你是错因分析助手。根据题目从固定枚举中选一个最贴切的错因，输出且只输出 JSON：{"cause": "..."}。允许的枚举：${CAUSES.join('、')}。`;

const TRIAGE_SYSTEM = `你是自动排题的学习教练。用户只负责拍照，系统必须替学生决定每道题现在怎么练，绝不能把选择或“证据不足”丢回给用户。输出且只输出一个 JSON 对象：
{"items":[{"key":"q1","action":"write 或 copy","confidence":0.5到0.99,"reason":"一句具体、可执行的中文理由"}]}

抄答案不是逃避难题的工具。只有两个行动：
- write（自己写）：需要独立思考的题。难题、新题、综合题、多步骤证明、需要迁移或试错、当前方法不稳、本次做错，全部属于 write；题目越难越要自己想，绝不能因为难、长、步骤多或学生可能不会就安排 copy。
- copy（可直接抄答案）：只允许用于节省低价值重复劳动，且仅限两类：
  A. 同类题已经练到一定量并明显熟练：本地 history 显示同知识点/同题答对至少 3 次，且正确至少是错误的两倍；
  B. 题目过于基础：几乎直接背结论、抄公式、一步口算或机械辨认即可，继续写不会带来思考价值，纯粹浪费时间。

必须按以下顺序判断：
1. current.status 为 wrong，或从学生笔迹明显看出做错/没完成关键步骤：一律 write，让他自己订正和思考；错题绝不以“不会”为理由发答案。
2. 检查 history：只有达到 A 类“已练熟、重复劳动”标准才倾向 copy；如果只是错得多、正确少或练得不够，是薄弱/学习区域，必须 write。
3. 若 history 不足以证明练熟，再看题目本身是否真正属于 B 类“过于基础”。必须严格：题干短、直接回忆/辨认/一步套公式，不需要推理链。普通选择填空并不自动等于基础；需要受力分析、图像判断、函数性质比较、多条件推理的题，即使看起来短也属于 write。拿不准时选 write。
4. 当前未作答、看不出对错且没有历史时，难题/常规题/综合题一律 write；只有明确基础到写它纯属机械抄写的题才 copy。
5. 只能使用给出的本题信息、本次作答与历史，不得编造分数、排名或过去经历。禁止输出 uncertain、建议用户自己决定、问用户或留空。
6. 每个输入 key 必须且只能返回一次。reason 不超过 80 个汉字，要明确说“同类已练熟，可省重复”或“过于基础，写了浪费时间”，或说明为什么这题值得自己想；confidence 表示对行动安排的把握。`;

const EXPLAIN_SYSTEM = `你是一位耐心的学科老师。请根据题目、标准答案和已有解析，重写一份长度适中、能看懂的分步解析。只输出 JSON：{"explanation":"解析正文"}。
要求：
1. 篇幅严格控制：一般题目 350–600 个汉字，步骤特别多的复杂题最多约 800 字，绝不能写成上千字长篇。
2. 正文只按三段组织：【思路】1–2 句说明切入点；【关键步骤】用 1. 2. 3. 列出 3–5 个关键推导，每个关键公式写出来源或依据；【易错点】只留 1–2 条，指出最关键的符号、条件、分类或审题陷阱。
3. 选择题只解释正确项和主要干扰项，不要每个错误选项都写一大段；计算题不能从条件直接跳到答案，但也不要展开无关背景、重复计算或写完整教科书。
4. 如果已有解析特别长，请删掉重复和次要细节，保留能帮助理解的最短完整推理链，而不是继续扩写。
5. 公式继续用 $...$ LaTeX，换行用 \\n；语言清楚、面向没弄懂的学生，适中、精炼、不重复套话。
6. 必须忠实于题干和答案；若原答案或旧解析可能错误，用一两句指出关键问题并给正确推演，不能硬编理由。`;

const COMPACT_EXPLANATION_SYSTEM = `你是一位耐心的学科老师。请把给出的过长解析压缩成 250–450 个汉字（复杂题最多 550 字）的适中版本，只输出 JSON：{"explanation":"压缩后的解析"}。
硬限制：explanation 字符串的原始总长度（包括 LaTeX 反斜杠命令）不得超过 800 个字符！
必须保留【思路】【关键步骤】【易错点】三段；关键步骤 3–4 条，只保留核心公式依据、正确结论和最关键易错点；删除重复推导、逐项长篇点评、背景铺垫和空话。公式仍用 $...$ LaTeX，换行用 \\n。不能只给答案，也不能超过800字符。`;

function snippet(text, size = 300) {
  const s = String(text ?? '');
  return s.length > size ? `${s.slice(0, size)}…` : s;
}

function assertReady() {
  if (!config.ai.baseUrl) throw new AIError('AI 未配置：AI_BASE_URL 为空');
  // OpenAI 官方端点必须带 key；本地推理服务（Ollama/vLLM）通常不需要，因此只在官方端点强校验
  if (!config.ai.apiKey && /api\.openai\.com/.test(config.ai.baseUrl)) {
    throw new AIError('AI 未配置：请设置 AI_API_KEY（或 OPENAI_API_KEY），见 README「接入真实识别」');
  }
}

function unfence(text) {
  return String(text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

/** 为被截断的 JSON 补闭合符；完整输出永远走正常 JSON.parse，不会调用这里。 */
function closeTruncatedJson(fragment) {
  let text = fragment;
  let inString = false;
  let escaped = false;
  const stack = [];
  for (const ch of text) {
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const open = stack.pop();
      if ((ch === '}' && open !== '{') || (ch === ']' && open !== '[')) return null;
    }
  }
  if (inString) {
    if (escaped) text = text.slice(0, -1);
    text += '"';
  }
  while (stack.length) text += stack.pop() === '{' ? '}' : ']';
  return text;
}

/**
 * 最后一道保险：长卷输出在某个字符串/数组元素中间断开时，依次尝试补闭合，
 * 或退回上一个完整逗号边界，恢复已经完整输出的题目。只用于 recognize。
 */
export function salvageTruncatedJson(text) {
  const source = unfence(text);
  const start = source.search(/[[{]/);
  if (start < 0) return null;
  const body = source.slice(start);
  const candidates = [body.length];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === ',') candidates.push(i);
  }
  for (const end of candidates.reverse()) {
    const closed = closeTruncatedJson(body.slice(0, end));
    if (!closed) continue;
    try {
      const value = JSON.parse(closed);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      /* 回退到更早的逗号边界 */
    }
  }
  return null;
}

/** 从模型输出里抠出 JSON：容忍 ```json 围栏与前后废话；salvage 仅供可恢复的识别输出使用。 */
export function parseJson(text, { salvage = false } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new AIError('AI 返回空内容');
  const unfenced = unfence(raw);
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.search(/[[{]/);
    const end = Math.max(unfenced.lastIndexOf('}'), unfenced.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(unfenced.slice(start, end + 1));
      } catch {
        /* 落到下面继续尝试截断恢复或报错 */
      }
    }
    if (salvage) {
      const recovered = salvageTruncatedJson(unfenced);
      if (recovered) return recovered;
    }
    const err = new AIError(`AI 返回的不是合法 JSON：${snippet(unfenced)}`);
    err.rawOutput = unfenced;
    throw err;
  }
}

/**
 * 调一次 /chat/completions，返回 message.content。
 * 部分网关不认 response_format，遇到 400 时去掉它重试一次。
 */
async function chat(messages, { jsonMode = true } = {}) {
  assertReady();
  const body = {
    model: config.ai.model,
    messages,
    temperature: 0.1,
    max_tokens: config.ai.maxTokens,
  };
  if (jsonMode) body.response_format = { type: 'json_object' };
  // deepseek 系（deepseek-flash / v4）是推理模型：默认先写一大段 reasoning_content，
  // 长题干时经常把 max_tokens 耗光、content 变成空串。结构化抽取不需要思考过程，默认关掉。
  if (config.ai.thinking === 'off') body.thinking = { type: 'disabled' };

  const attempt = async (payload) => {
    const headers = { 'content-type': 'application/json' };
    if (config.ai.apiKey) headers.authorization = `Bearer ${config.ai.apiKey}`;
    let res;
    try {
      res = await fetch(`${config.ai.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(config.ai.timeoutMs),
      });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? `超时（${config.ai.timeoutMs}ms）` : String(err?.message ?? err);
      throw new AIError(`AI 接口请求失败：${reason}`, err);
    }
    const text = await res.text();
    if (!res.ok) {
      const err = new AIError(`AI 接口返回 ${res.status}：${snippet(text)}`);
      err.status = res.status;
      throw err;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new AIError(`AI 接口返回的不是 JSON：${snippet(text)}`);
    }
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string') {
      throw new AIError(`AI 接口返回缺少 choices[0].message.content：${snippet(text)}`);
    }
    if (!content.trim()) {
      const reasoning = String(choice?.message?.reasoning_content ?? '').trim();
      const reason = choice?.finish_reason ? `finish_reason=${choice.finish_reason}` : '无 finish_reason';
      throw new AIError(
        reasoning
          ? `AI 只返回了思考过程、正文为空（${reason}）：把 AI_THINKING 设为 off，或调大 AI_MAX_TOKENS（思考吃掉了 ${reasoning.length} 字）`
          : `AI 返回空内容（${reason}）`,
      );
    }
    return { content, usage: data?.usage ?? null, finishReason: choice?.finish_reason ?? null };
  };

  try {
    return await attempt(body);
  } catch (err) {
    // 网关不认 response_format / thinking 字段时逐个去掉重试一次
    if (jsonMode && err?.status === 400) {
      try {
        return await attempt({ ...body, response_format: undefined });
      } catch (err2) {
        if (body.thinking && err2?.status === 400) {
          return attempt({ ...body, response_format: undefined, thinking: undefined });
        }
        throw err2;
      }
    }
    if (body.thinking && err?.status === 400) return attempt({ ...body, thinking: undefined });
    throw err;
  }
}

function normalizeOne(data, usage) {
  const points = Array.isArray(data?.knowledgePoints) ? data.knowledgePoints : [];
  const cleanedPoints = points
    .map((p) => ({
      name: String(p?.name ?? '').trim(),
      role: p?.role === 'secondary' ? 'secondary' : 'primary',
    }))
    .filter((p) => p.name);
  if (cleanedPoints.length && !cleanedPoints.some((p) => p.role === 'primary')) {
    cleanedPoints[0].role = 'primary';
  }
  const type = String(data?.questionType ?? '').toLowerCase().trim();
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const clamp01 = (v, fallback) => Math.min(1, Math.max(0, num(v, fallback)));
  const multi = Math.max(1, Math.round(num(data?.multiQuestionCount, 1)));

  return {
    subject: String(data?.subject ?? '').trim(),
    subjectConfidence: clamp01(data?.subjectConfidence, 0.9),
    questionType: QUESTION_TYPES.has(type) ? type : 'other',
    stem: String(data?.stem ?? '').trim(),
    source: data?.source == null ? '' : String(data.source).trim(),
    answer: data?.answer == null ? '' : String(data.answer).trim(),
    explanation: data?.explanation == null ? '' : String(data.explanation).trim(),
    knowledgePoints: cleanedPoints,
    studentAnswer: data?.studentAnswer == null ? '' : String(data.studentAnswer).trim(),
    answerCorrect:
      typeof data?.answerCorrect === 'boolean'
        ? data.answerCorrect
        : data?.answerCorrect === 'true'
          ? true
          : data?.answerCorrect === 'false'
            ? false
            : null,
    cause: data?.cause ? String(data.cause).trim() : null,
    hasFigure:
      typeof data?.hasFigure === 'boolean'
        ? data.hasFigure
        : data?.hasFigure === 'true'
          ? true
          : data?.hasFigure === 'false'
            ? false
            : null,
    multiQuestionCount: multi,
    confidence: clamp01(data?.confidence, 0.9),
    raw: { provider: 'openai', model: config.ai.model, usage },
  };
}

/** 顶层字段 + 可选的按题拆分列表（questions[0] 即顶层那道） */
function normalizeRecognized(data, usage) {
  const first = normalizeOne(data, usage);
  const list = Array.isArray(data?.questions) ? data.questions : [];
  first.questions = list.map((q) => normalizeOne(q, usage)).filter((q) => q.stem);
  return first;
}

export async function recognize(input = {}) {
  const content = [];
  if (input?.text) {
    content.push({ type: 'text', text: String(input.text) });
  } else if (input?.filePath) {
    const buffer = await readFile(input.filePath);
    const mime = input.mime || 'image/jpeg';
    content.push({
      type: 'image_url',
      image_url: { url: `data:${mime};base64,${buffer.toString('base64')}` },
    });
    content.push({ type: 'text', text: '识别这张图片里的题目，并按约定输出 JSON。' });
  } else {
    throw new AIError('recognize 需要 input.text 或 input.filePath');
  }

  const messages = [
    { role: 'system', content: RECOGNIZE_SYSTEM },
    { role: 'user', content },
  ];
  let combined = '';
  let firstPiece = '';
  let usage = null;
  let lastError = null;
  // 长试卷常因 max_tokens 截断。finish_reason=length 时让模型从截断处续写，
  // 最多续 3 段；完整内容拼接后按正常 JSON 解析。
  for (let part = 0; part < 4; part += 1) {
    const result = await chat(messages, { jsonMode: part === 0 });
    usage = result.usage ?? usage;
    const piece = part === 0 ? result.content : unfence(result.content);
    if (part === 0) firstPiece = piece;
    if (part > 0) {
      // 少数网关不按“只续后缀”返回，而是重新给了一份完整 JSON；这里也接住。
      try {
        const fresh = parseJson(piece);
        if (fresh && typeof fresh === 'object' && fresh.subject && fresh.stem) return normalizeRecognized(fresh, usage);
      } catch {
        /* 正常情况是后缀，拼到 combined 再解析 */
      }
    }
    combined += piece;
    try {
      return normalizeRecognized(parseJson(combined), usage);
    } catch (err) {
      lastError = err;
      if (result.finishReason !== 'length') break;
      messages.push({ role: 'assistant', content: result.content });
      messages.push({
        role: 'user',
        content: '继续。上一条回答是完整 JSON 的前半段，因 max_tokens 被截断。请从被截断的准确位置继续输出剩余 JSON 字符，只输出后缀；不要重复已输出内容，不要解释，不要 Markdown 围栏。',
      });
    }
  }
  // 续写仍失败时，最后尝试补闭合/退到最后一个完整元素，绝不把已完整输出的题目全丢掉。
  for (const candidate of [combined, firstPiece]) {
    try {
      const recovered = normalizeRecognized(parseJson(candidate, { salvage: true }), usage);
      recovered.raw = { ...(recovered.raw ?? {}), recoveredFromTruncation: true };
      return recovered;
    } catch {
      /* 尝试下一个候选 */
    }
  }
  if (lastError?.rawOutput == null) lastError = new AIError(lastError?.message ?? 'AI 识别输出无法解析', lastError);
  lastError.rawOutput = combined || firstPiece;
  throw lastError;
}

export async function judgeSameQuestion({ stem, candidateStem }) {
  const { content } = await chat([
    { role: 'system', content: JUDGE_SYSTEM },
    { role: 'user', content: `A：${String(stem ?? '')}\n\nB：${String(candidateStem ?? '')}` },
  ]);
  const data = parseJson(content);
  const score = Number.isFinite(Number(data?.confidence)) ? Number(data.confidence) : undefined;
  return {
    same: data?.same === true,
    score,
    reason: data?.reason ? String(data.reason) : undefined,
  };
}

export async function generateCause({ stem }) {
  const { content } = await chat([
    { role: 'system', content: CAUSE_SYSTEM },
    { role: 'user', content: `题目：${String(stem ?? '')}` },
  ]);
  const data = parseJson(content);
  const cause = String(data?.cause ?? '').trim();
  return { cause: CAUSES.includes(cause) ? cause : null };
}

/** 将简析扩写成分步骤、讲依据和易错点的详细解析。 */
export async function explainQuestion({ stem, answer, explanation = '', knowledgePoints = [] } = {}) {
  const messages = [
    { role: 'system', content: EXPLAIN_SYSTEM },
    { role: 'user', content: JSON.stringify({ stem, answer, briefExplanation: explanation, knowledgePoints }) },
  ];
  let combined = '';
  let lastError = null;
  let parsedText = null;
  for (let part = 0; part < 4; part += 1) {
    const result = await chat(messages, { jsonMode: part === 0 });
    combined += part === 0 ? result.content : unfence(result.content);
    try {
      const data = parseJson(combined);
      const text = String(data?.explanation ?? '').trim();
      if (!text) throw new AIError('AI 详细解析为空');
      parsedText = text;
      break;
    } catch (err) {
      lastError = err;
      if (result.finishReason !== 'length') break;
      messages.push({ role: 'assistant', content: result.content });
      messages.push({
        role: 'user',
        content: '继续。上一条是在 JSON 字符串中被 max_tokens 截断的详细解析，请从准确断点继续输出剩余 JSON 字符，只输出后缀，不要重复已输出内容，不要 Markdown 围栏。',
      });
    }
  }
  if (!parsedText) throw new AIError(lastError?.message ?? 'AI 详细解析过长且续写失败');
  // 模型偶尔仍会写成上千字论文；超过 800 字再单独压到适中版本，保留完整结构与关键推理。
  if ([...parsedText].length <= 800) return { explanation: parsedText };
  const compacted = await chat(
    [
      { role: 'system', content: COMPACT_EXPLANATION_SYSTEM },
      { role: 'user', content: JSON.stringify({ stem, answer, draft: parsedText }) },
    ],
    { jsonMode: true },
  );
  const compactText = String(parseJson(compacted.content)?.explanation ?? '').trim();
  if (!compactText) throw new AIError('AI 压缩解析为空');
  // 压缩结果若反而比原文更长则保留较短的原文，绝不继续膨胀。
  return { explanation: compactText.length < parsedText.length ? compactText : parsedText };
}

/**
 * AI 学情分拣。输入里每题都带本次观察 current、题目信息与上传前历史 evidence；
 * 模型必须给出 write/copy 二选一，最终仍由 services/triage.js 校验与兜底。
 */
export async function assessQuestions({ questions = [] } = {}) {
  const compact = questions.map((q) => ({
    key: q.key,
    stem: snippet(q.stem, 700),
    questionType: q.questionType,
    knowledgePoints: q.knowledgePoints,
    answerAvailable: Boolean(q.answerAvailable),
    current: q.current,
    history: q.evidence,
  }));
  const { content } = await chat([
    { role: 'system', content: TRIAGE_SYSTEM },
    { role: 'user', content: JSON.stringify({ questions: compact }) },
  ]);
  const data = parseJson(content);
  const items = Array.isArray(data?.items) ? data.items : [];
  if (!items.length) throw new AIError('AI 学情判断缺少 items');
  return { items };
}
