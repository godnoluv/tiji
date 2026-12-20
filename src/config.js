import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)); // .../src
export const projectRoot = path.resolve(here, '..');

/**
 * 极简 .env 读取（零依赖）：只认 `KEY=VALUE` 与 `#` 注释，不覆盖已存在的环境变量。
 * 这样「改一次配置」不用每次开终端都 export，也不会让 .env 里写了却生效到不该生效的地方。
 */
function loadDotEnv(file) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv(path.join(projectRoot, '.env'));

const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(projectRoot, 'data');

export const config = {
  projectRoot,
  dataDir,
  dbFile: process.env.DB_FILE || path.join(dataDir, 'tiji.db'),
  imageDir: path.join(dataDir, 'images'),
  // 学情分拣生成的批注图（由原图 + 判断结果生成的独立 SVG，派生数据，可重建）
  triageDir: path.join(dataDir, 'triage'),
  schemaFile: path.join(here, 'db', 'schema.sql'),
  publicDir: path.join(projectRoot, 'public'),
  port: Number(process.env.PORT || 3998),
  host: process.env.HOST || '127.0.0.1',

  // 单次处理的惰性超时阈值
  processingTimeoutMs: Number(process.env.PROCESS_TIMEOUT_MS || 3 * 60 * 1000),

  // 受限：body 上限 20MB
  maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES || 20 * 1024 * 1024),

  // 上传即自动处理（v2 §3）：拍照/上传后无需再点"触发处理"
  autoProcessOnUpload: process.env.AUTO_PROCESS !== '0',

  // 启动后在后台为旧版已处理、但还没有学情判断的图片补做分拣（AI 不可用时自动走本地规则）
  autoBackfillTriage: process.env.AUTO_TRIAGE !== '0',

  // 是否要求登录（AUTH_REQUIRED=0 可关闭，仅建议本机调试时使用）
  authRequired: process.env.AUTH_REQUIRED !== '0',

  // 是否允许用户自助注册（ALLOW_REGISTRATION=0 关闭，只能由管理员开号）
  registrationOpen: process.env.ALLOW_REGISTRATION !== '0',

  // 会话有效期
  sessionDays: Number(process.env.SESSION_DAYS || 7),

  ai: {
    provider: process.env.AI_PROVIDER || 'mock',
    // 真实 provider（OpenAI 兼容 /chat/completions）连接参数，见 README「接入真实识别」
    baseUrl: String(process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: process.env.AI_MODEL || 'gpt-4o-mini',
    apiKey: process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '',
    timeoutMs: Number(process.env.AI_TIMEOUT_MS || 90_000),
    // 长试卷一图多题需要完整 JSON；4000 会在中间截断，8192 为常用兼容上限。
    maxTokens: Number(process.env.AI_MAX_TOKENS || 8192),
    // 推理模型（deepseek-flash / v4）默认会先写 reasoning_content，结构化抽取里既慢又容易把
    // max_tokens 吃光导致 content 为空，所以默认关掉；需要思考过程时设 AI_THINKING=on。
    thinking: process.env.AI_THINKING === 'on' ? 'on' : 'off',
    lowConfidence: 0.75,
    subjectLowConfidence: 0.75,
    // 按题型分层的相似度预筛阈值
    // TODO: 上线前用真实历史数据校准，这些值是先验估计
    similarityThreshold: {
      choice: 0.86,
      fill: 0.88,
      solution: 0.8,
      short: 0.82,
      other: 0.82,
    },
    preselectLimit: 3,
    // 预筛时单科目内参与打分的题目上限（骨架期全量，后续按前缀/倒排索引收敛）
    preselectScanLimit: 500,
    // 云端判重判定同题的相似度门槛（mock provider 使用）
    cloudSameThreshold: 0.95,
  },

  practice: {
    min: 3,
    max: 5,
  },

  review: {
    // 风险分：数字越大越先看
    risk: {
      image_failed: 100,
      image_multi: 90,
      dedupe_fallback: 80,
      subject: 60,
      answer: 40,
      question: 50,
    },
  },
};

/**
 * 数据库只保存 data/ 下的跨平台相对路径（统一用 /）。
 * 文件读写时再按当前设备的 dataDir 解析，Windows 与 Linux 可以共享同一份记录。
 */
export function resolveDataPath(storedPath) {
  if (storedPath == null || storedPath === '') return storedPath;
  const portable = String(storedPath).replaceAll('\\', '/');
  const legacyFolder = portable.match(/(?:^|\/)(images|triage)\/([^/]+)$/);
  if (/^(?:[A-Za-z]:\/|\/)/.test(portable)) {
    if (legacyFolder) return path.join(config.dataDir, legacyFolder[1], legacyFolder[2]);
    return path.normalize(storedPath);
  }
  const parts = portable.split('/').filter(Boolean);
  if (parts.some((part) => part === '..')) throw new Error('数据文件路径非法');
  return path.resolve(config.dataDir, ...parts);
}

export function toStoredDataPath(filePath) {
  const relative = path.relative(config.dataDir, path.resolve(filePath));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('数据文件必须位于 DATA_DIR 内');
  }
  return relative.split(path.sep).join('/');
}

export function thresholdFor(questionType) {
  const map = config.ai.similarityThreshold;
  return map[questionType] ?? map.other;
}
