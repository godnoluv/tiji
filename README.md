# 题迹 · TiJi

[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-orange)](LICENSE.md)
![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%E2%89%A522.5-339933?logo=nodedotjs&logoColor=white)
![npm dependencies: 0](https://img.shields.io/badge/npm%20dependencies-0-CB3837?logo=npm&logoColor=white)
[![GitHub stars](https://img.shields.io/github/stars/godnoluv/tiji?logo=github&logoColor=white)](https://github.com/godnoluv/tiji/stargazers)

题迹是一个面向个人学习的中文错题整理与复习应用。上传题目照片后，系统会识别题干、答案和解析，按科目与知识点归档，记录作答情况，并结合历史学习数据安排每道题应当「自己写」还是「可直接抄答案」。

业务后端只使用 Node.js 内置模块，前端资源直接随项目提供，不需要安装依赖或执行构建。数学公式使用项目内置的 KaTeX。

## 功能

- **拍照收集**：上传或拖入题目照片，自动完成识别、命名、判重与归档。
- **一图多题**：识别试卷或练习页中的多道题，并保留原图供后续查看。
- **错题复习**：按科目、知识点和错因整理错题，记录每次正确、错误或未作答。
- **知识点练习**：从多个知识点中并集抽题，支持排除已经做过的题。
- **学情分拣**：综合本次作答、同题历史和知识点练习记录，输出「自己写」或「可直接抄答案」。
- **人工审查**：管理员可以改题、改判、处理重复题和调整错挂的作答记录。
- **数学公式**：题干、答案和解析中的 LaTeX 公式由内置 KaTeX 排版。
- **账号权限**：提供管理员与普通用户两种角色，支持登录、注册、改密和停用账号。

## 环境要求

- Node.js 22.5 或更高版本
- 支持 `node:sqlite` 的运行环境
- 现代浏览器

项目没有第三方 npm 依赖，不需要执行 `npm install`。

## 快速开始

```bash
# 初始化六门科目与预置知识点
npm run seed

# 启动服务
npm start
```

打开 <http://127.0.0.1:3998>。

开发时可以运行 `npm run dev`，文件变化后服务会自动重启。

首次启动会创建 `admin` 管理员，随机密码显示在终端并写入 `data/initial-admin.txt`。登录后请在账号设置中修改密码。也可以首次启动前通过 `TIJI_ADMIN_PASSWORD` 指定初始密码。

## 配置

复制 `.env.example` 为 `.env` 后填写配置。`.env` 不会被 Git 跟踪。

```dotenv
AI_PROVIDER=openai
AI_BASE_URL=https://api.deepseek.com
AI_MODEL=deepseek-flash
AI_API_KEY=sk-...
AI_MAX_TOKENS=8192
```

只要服务提供 OpenAI 兼容的 `/chat/completions` 接口，就可以使用这里配置的模型。没有配置密钥时，服务使用本地 `mock` 提供方演示完整流程。

常用环境变量：

| 变量 | 用途 | 默认值 |
| --- | --- | --- |
| `PORT` | HTTP 端口 | `3998` |
| `HOST` | 监听地址 | `127.0.0.1` |
| `DATA_DIR` | 运行数据目录 | `data` |
| `AUTH_REQUIRED` | 是否要求登录 | `1` |
| `ALLOW_REGISTRATION` | 是否允许自助注册 | `1` |
| `AUTO_PROCESS` | 上传后是否自动识别 | `1` |
| `AUTO_TRIAGE` | 是否自动补做学情分拣 | `1` |
| `AI_PROVIDER` | `mock` 或 `openai` | `mock` |
| `AI_BASE_URL` | 模型接口地址 | — |
| `AI_MODEL` | 模型名称 | — |
| `AI_API_KEY` | 模型接口密钥 | — |
| `TIJI_ADMIN_PASSWORD` | 首次启动的管理员密码 | 随机生成 |

其他可调项集中定义在 [`src/config.js`](src/config.js)。

## 使用方式

| 页面 | 主要用途 |
| --- | --- |
| 上传 | 上传题目照片，自动识别对错、题干、答案和解析 |
| 题库 | 浏览、筛选、编辑、作废或删除题目 |
| 学情 | 查看每道题的写题安排、依据，并进行人工改判 |
| 手动录入 | 输入题干或生成 AI 草稿后保存题目 |
| 练习 | 选择一个或多个知识点抽题，提交作答结果 |
| 错题 | 按科目和错因复习错题，对照自己的作答与标准答案 |
| 待办 | 处理低置信度、失败识别、重复题等需要人工确认的项目 |
| 用户 | 管理员创建账号、调整角色、停用账号或重置密码 |

普通用户可以上传、录入、练习、查看题库与错题；修改题目、处理待办和管理账号仅限管理员。

## 数据目录

运行数据不进入 Git：

| 路径 | 内容 |
| --- | --- |
| `data/tiji.db` | 题目、作答记录、账号、判重记录和学情判断 |
| `data/images/` | 上传的原图 |
| `data/triage/` | 生成的 SVG 学情批注图 |
| `data/initial-admin.txt` | 首次启动生成的管理员密码 |

## 项目结构

```text
.
├─ docs/
│  ├─ AI学情分拣与交互设计.md
│  └─ 业务流程说明.md
├─ public/
│  ├─ index.html / app.js / style.css
│  ├─ login.html / login.js
│  ├─ math.js / stem.js
│  └─ vendor/katex/
├─ src/
│  ├─ server.js
│  ├─ config.js
│  ├─ seed.js
│  ├─ db/
│  ├─ domain/
│  ├─ http/
│  └─ services/
├─ .env.example
├─ package.json
└─ README.md
```

`src/services/` 按业务职责划分图片处理、判重、题目、练习、错题、审查、学情、账号和模型适配；`src/http/api.js` 定义全部 HTTP 接口及角色要求。

## 设计与安全

- 题目识别、判重、错因分析和学情分拣都要求模型返回结构化 JSON；模型异常不会破坏已经保存的题目与作答记录。
- 判重结果、模型推测、原始输出和人工改判均保留来源，便于审查。
- 密码使用 `scrypt` 加盐哈希，登录态保存在 HttpOnly、SameSite Cookie 中。
- 写请求检查同源来源，接口按角色鉴权，并设置登录、注册与全局请求限流。
- 静态文件服务限制在 `public/` 内，上传和 JSON 请求均设有大小上限。
- 上传后的后台处理使用持久化状态与幂等尝试记录，服务重启后可以继续未完成工作。

更完整的业务规则见 [`docs/业务流程说明.md`](docs/业务流程说明.md)，AI 学情分拣的输入、规则和交互见 [`docs/AI学情分拣与交互设计.md`](docs/AI学情分拣与交互设计.md)。

## 许可

本项目采用 [PolyForm Noncommercial License 1.0.0](LICENSE.md)。

个人、学校、教育机构、慈善组织、公共研究机构和政府机构可以将本项目用于非商业目的，并可以修改和再分发。本项目不提供商业授权；商业使用、将本项目包装成收费产品或向学校提供商业收费服务，均不符合本项目的许可范围。

这是一种源码公开的非商业许可证，不属于 OSI 批准的开源许可证。项目公开源代码的目的是方便学校和个人自行使用、学习、修改与共享，防止公共教育工具被直接转售为收费服务。
