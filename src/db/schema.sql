-- ============================================================
-- 题目收集与复习系统 - 初始 schema
-- 题迹的核心数据结构
-- 全部 IF NOT EXISTS：启动时幂等执行
-- ============================================================

-- ---------- 科目 ----------
CREATE TABLE IF NOT EXISTS subjects (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

-- ---------- 知识点（预置 + 可增长） ----------
CREATE TABLE IF NOT EXISTS knowledge_points (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id INTEGER NOT NULL REFERENCES subjects(id),
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (subject_id, name)
);

-- ---------- 图片（原图附件，按内容哈希去重） ----------
CREATE TABLE IF NOT EXISTS images (
  id                TEXT PRIMARY KEY,
  sha256            TEXT NOT NULL UNIQUE,
  file_path         TEXT NOT NULL,
  mime              TEXT NOT NULL,
  bytes             INTEGER NOT NULL,
  title             TEXT,                  -- 自动生成的可读名称，如「数学 · 函数单调性等 6 题」
  status            TEXT NOT NULL CHECK (status IN ('pending','processing','done','failed')),
  review_flags      TEXT NOT NULL DEFAULT '[]',
  last_question_id  TEXT REFERENCES questions(id),
  uploaded_at       TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_images_status ON images(status);

-- ---------- 上传事件（一次上传一个作答状态） ----------
CREATE TABLE IF NOT EXISTS image_uploads (
  id              TEXT PRIMARY KEY,
  image_id        TEXT NOT NULL REFERENCES images(id),
  declared_status TEXT NOT NULL CHECK (declared_status IN ('correct','wrong','unanswered')),
  note            TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_uploads_image ON image_uploads(image_id, created_at);

-- ---------- 处理尝试（每次触发一次，含 AI 原始输出） ----------
CREATE TABLE IF NOT EXISTS processing_attempts (
  id              TEXT PRIMARY KEY,
  image_id        TEXT NOT NULL REFERENCES images(id),
  attempt_no      INTEGER NOT NULL,
  idempotency_key TEXT UNIQUE,
  status          TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','timed_out')),
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  raw_output      TEXT,
  error           TEXT,
  UNIQUE (image_id, attempt_no)
);
CREATE INDEX IF NOT EXISTS idx_attempts_image ON processing_attempts(image_id, attempt_no);

-- ---------- 科目在题目表之前被引用的问题：SQLite 允许前向引用，此处保持可读性 ----------

-- ---------- 题目 ----------
CREATE TABLE IF NOT EXISTS questions (
  id              TEXT PRIMARY KEY,
  subject_id      INTEGER NOT NULL REFERENCES subjects(id),
  question_type   TEXT NOT NULL,
  stem            TEXT NOT NULL,
  stem_normalized TEXT NOT NULL,
  stem_prefix     TEXT NOT NULL,          -- 归一化题干前 24 字，仅用于预筛粗筛
  answer          TEXT,
  explanation     TEXT,
  source          TEXT,                   -- 出处：只由手动录入产生
  status          TEXT NOT NULL DEFAULT 'normal'
                  CHECK (status IN ('normal','needs_review','invalid')),
  review_flags    TEXT NOT NULL DEFAULT '[]',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  -- 严格归一化原文判重的机器级保证（并发兜底）
  UNIQUE (subject_id, stem_normalized)
);
CREATE INDEX IF NOT EXISTS idx_questions_subject ON questions(subject_id, status);
CREATE INDEX IF NOT EXISTS idx_questions_prefix  ON questions(subject_id, stem_prefix);

-- ---------- 题目 ↔ 知识点 ----------
CREATE TABLE IF NOT EXISTS question_knowledge (
  question_id  TEXT NOT NULL REFERENCES questions(id),
  knowledge_id INTEGER NOT NULL REFERENCES knowledge_points(id),
  role         TEXT NOT NULL CHECK (role IN ('primary','secondary')),
  PRIMARY KEY (question_id, knowledge_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_qk_primary
  ON question_knowledge(question_id) WHERE role = 'primary';

-- ---------- 作答记录（只追加） ----------
CREATE TABLE IF NOT EXISTS answer_records (
  id              TEXT PRIMARY KEY,
  question_id     TEXT NOT NULL REFERENCES questions(id),
  image_id        TEXT REFERENCES images(id),          -- 本次作答的原图（手动/练题为 NULL）
  image_upload_id TEXT REFERENCES image_uploads(id),
  status          TEXT NOT NULL CHECK (status IN ('correct','wrong','unanswered')),
  student_answer  TEXT,                                 -- 照片里学生写的作答（识别得到时才有）
  cause           TEXT,                                 -- 错因：属于作答记录
  cause_origin    TEXT CHECK (cause_origin IN ('ai','ai_guessed','manual')),
  review_flags    TEXT NOT NULL DEFAULT '[]',
  origin          TEXT NOT NULL CHECK (origin IN ('image','manual','practice')),
  answered_at     TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_answers_question ON answer_records(question_id, answered_at);
CREATE INDEX IF NOT EXISTS idx_answers_status   ON answer_records(status, answered_at);
CREATE INDEX IF NOT EXISTS idx_answers_image    ON answer_records(image_id);

-- ---------- 判重决策留痕（只追加） ----------
CREATE TABLE IF NOT EXISTS dedupe_decisions (
  id            TEXT PRIMARY KEY,
  trigger       TEXT NOT NULL CHECK (trigger IN ('image','manual','practice_cause')),
  subject_id    INTEGER NOT NULL,
  question_id   TEXT REFERENCES questions(id),      -- 最终题目
  exact_hit     INTEGER NOT NULL DEFAULT 0,
  candidates    TEXT NOT NULL DEFAULT '[]',         -- [{question_id, score}]
  cloud_used    INTEGER NOT NULL DEFAULT 0,
  cloud_ok      INTEGER,
  cloud_raw     TEXT,
  conclusion    TEXT NOT NULL CHECK (conclusion IN (
                  'exact_reuse','similar_reuse','created',
                  'no_candidate_created','fallback_reuse','fallback_created')),
  note          TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dedupe_question ON dedupe_decisions(question_id);
CREATE INDEX IF NOT EXISTS idx_dedupe_time     ON dedupe_decisions(created_at);

-- ---------- AI 学情分拣（每次处理 / 重新判断产生一轮，保留历史） ----------
CREATE TABLE IF NOT EXISTS study_triage_runs (
  id              TEXT PRIMARY KEY,
  image_id        TEXT NOT NULL REFERENCES images(id),
  attempt_id      TEXT REFERENCES processing_attempts(id),
  status          TEXT NOT NULL CHECK (status IN ('ai','fallback','mixed')),
  model           TEXT,
  annotated_path  TEXT,                    -- data/triage/<image_id>.svg，带原图与逐题结论的存档图
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_triage_runs_image ON study_triage_runs(image_id, created_at);

-- ---------- 逐题学情结论 ----------
-- action 是当前生效结论；ai_action 保留模型原始结论，方便人工改判后可恢复。
CREATE TABLE IF NOT EXISTS study_judgements (
  id              TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL REFERENCES study_triage_runs(id),
  image_id        TEXT NOT NULL REFERENCES images(id),
  question_id     TEXT REFERENCES questions(id),
  answer_record_id TEXT REFERENCES answer_records(id),
  question_index  INTEGER NOT NULL,
  ai_action       TEXT NOT NULL CHECK (ai_action IN ('write','copy')),
  action          TEXT NOT NULL CHECK (action IN ('write','copy')),
  confidence      REAL,
  reason          TEXT NOT NULL,
  evidence        TEXT NOT NULL DEFAULT '{}',
  source          TEXT NOT NULL CHECK (source IN ('ai','fallback')),
  override_reason TEXT,
  overridden_by   TEXT REFERENCES users(id),
  overridden_at   TEXT,
  created_at      TEXT NOT NULL,
  UNIQUE (run_id, answer_record_id)
);
CREATE INDEX IF NOT EXISTS idx_judgements_run ON study_judgements(run_id, question_index);
CREATE INDEX IF NOT EXISTS idx_judgements_image ON study_judgements(image_id, created_at);
CREATE INDEX IF NOT EXISTS idx_judgements_answer ON study_judgements(answer_record_id);

-- ---------- 审查条目（统一五类） ----------
CREATE TABLE IF NOT EXISTS review_items (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN (
                'answer','question','subject','dedupe_fallback','image_multi','image_failed')),
  target_type TEXT NOT NULL CHECK (target_type IN (
                'answer_record','question','image','processing_attempt')),
  target_id   TEXT NOT NULL,
  reason      TEXT NOT NULL,
  risk        INTEGER NOT NULL DEFAULT 0,
  confidence  REAL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','ignored')),
  created_at  TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_review_open ON review_items(status, risk, confidence);
CREATE INDEX IF NOT EXISTS idx_review_target ON review_items(target_type, target_id);

-- ---------- 用户（管理员 / 普通用户） ----------
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,                      -- scrypt$N$r$p$salt$hash
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);

-- ---------- 登录会话（HttpOnly cookie 里只放随机 token） ----------
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip         TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp  ON sessions(expires_at);
