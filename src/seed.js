/**
 * 预置高中理科六门（语数外 + 理化生）与常用知识点，可重复执行（幂等）。
 * 知识点按科目平铺；识别过程中 AI 遇到未预置的知识点仍可自动增补。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { openDb } from './db/index.js';
import { ensureSubject, ensureKnowledge } from './services/subjects.js';

export const SUBJECT_SEED = {
  数学: [
    '有理数',
    '整式',
    '一元一次方程',
    '几何初步',
    '三角形',
    '函数初步',
    '集合与逻辑',
    '不等式',
    '函数与导数',
    '三角函数',
    '平面向量',
    '数列',
    '立体几何',
    '解析几何',
    '计数原理与概率统计',
  ],
  语文: ['字音字形', '词语运用', '古诗文默写', '文言实词', '现代文阅读', '写作'],
  英语: ['时态', '非谓语动词', '从句', '词汇辨析', '阅读理解', '书面表达'],
  物理: [
    '运动的描述',
    '匀变速直线运动',
    '相互作用与受力分析',
    '牛顿运动定律',
    '曲线运动',
    '万有引力与航天',
    '机械能守恒',
    '动量与冲量',
    '电场与电势',
    '恒定电流与电路',
    '磁场与电磁感应',
    '交变电流',
    '机械振动与机械波',
    '光学',
    '热学',
    '原子物理',
    '实验与误差分析',
  ],
  化学: [
    '物质的分类与转化',
    '化学计量与物质的量',
    '离子反应',
    '氧化还原反应',
    '元素周期律',
    '化学键与物质结构',
    '化学反应速率与限度',
    '化学平衡',
    '水溶液中的离子平衡',
    '电化学',
    '常见元素及其化合物',
    '有机化学基础',
    '烃与烃的衍生物',
    '化学实验基本操作',
    '物质结构与性质',
    '化学与生活',
    '实验探究与计算',
  ],
  生物: [
    '细胞的结构与功能',
    '细胞代谢',
    '细胞的生命历程',
    '遗传的细胞基础',
    '遗传的基本规律',
    '基因的表达与变异',
    '生物的进化',
    '内环境与稳态',
    '神经调节',
    '体液调节',
    '免疫调节',
    '植物激素调节',
    '种群和群落',
    '生态系统',
    '生物技术与工程',
    '分子与基因工程',
    '实验探究',
  ],
};

/** 写入预置科目与知识点；已有科目只补缺失知识点，不删除、不覆盖题目关联。 */
export function seedSubjects(db, { onSubject = null } = {}) {
  const summary = [];
  for (const [subjectName, points] of Object.entries(SUBJECT_SEED)) {
    const subject = ensureSubject(db, subjectName);
    let added = 0;
    for (const point of points) {
      const before = db.prepare('SELECT id FROM knowledge_points WHERE subject_id = ? AND name = ?').get(subject.id, point);
      ensureKnowledge(db, subject.id, point);
      if (!before) added += 1;
    }
    const total = db.prepare('SELECT COUNT(*) AS n FROM knowledge_points WHERE subject_id = ?').get(subject.id).n;
    const row = { subject: subjectName, total, added };
    summary.push(row);
    if (onSubject) onSubject(row);
  }
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const db = openDb({ dbFile: config.dbFile, schemaFile: config.schemaFile });
  try {
    seedSubjects(db, {
      onSubject: (row) => console.log(`[seed] ${row.subject}: 当前 ${row.total} 个知识点，本次新增 ${row.added} 个`),
    });
    console.log('[seed] done');
  } finally {
    db.close();
  }
}
