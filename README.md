# FxGuard 汇盾 — 企业汇率风险中性管理智能体系统

[![Release](https://img.shields.io/github/v/release/XXiaer/fxguard?display_name=tag)](https://github.com/XXiaer/fxguard/releases)
[![CI](https://github.com/XXiaer/fxguard/actions/workflows/ci.yml/badge.svg)](https://github.com/XXiaer/fxguard/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D18.0-339933)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

面向中小外贸企业的**汇率风险中性**管理智能体系统：将多币种订单与应收应付数据转化为**可解释的净敞口、基于真实波动率的概率情景、可执行的套保组合与合规建议书**，并在所有大模型输出返回前强制通过服务端合规风控闸门与数字白名单校验。

> **合规边界：本系统不预测汇率走势，不提供具体点位，不承诺收益，也不提供交易通道或代客操作。**

---

## 核心工程架构

<p align="center">
  <img src="app/assets/hero-flow.svg" alt="FxGuard 核心处理链路" width="880" />
</p>

### 1. 受限生成与反幻觉数字白名单（`lib/report.js`）
- **职责硬隔离**：采用「**确定性引擎算数字 + 大模型写解读**」架构。敞口金额、敏感度、套保比例与分月明细表格全部由确定性计算引擎产出，模型无法篡改数值。
- **结构化知识注入**：将 4 类业务知识库（`data/knowledge/` 共 44 张结构化卡片：监管原则 12 条、套保工具 14 条、合规红线 8 条、表述模板 10 条）与 14 币种 × 620 个交易日真实日线行情注入上下文，经 JSON Mode 生成五段式解读。
- **事实包数字白名单**：`allowedNumbers(facts)` 递归提取事实包内全部数值及其 0/1/2 位小数写法、元/万元换算值与结构性时间整数。一旦模型在文本中编造未出现过的汇率点位或金额（如 `7.15`），立即拦截并自动降级回退到确定性模板，同时在 `meta` 中标注来源。

### 2. 服务端 R1–R8 句级合规护栏（`lib/guard.js`）
- **服务端统一收口**：所有大模型出口（`/api/forecast`、`/api/report`、`/api/chat`）在服务端强制过闸门，防止绕过前端直接调用接口。
- **句级正则消歧**：针对金融合规高频误伤痛点，对含「年化」的句子按句切分，仅在同句含百分比且**不含「波动 / 标准差」**时命中 `R4 收益承诺` 拦截，确保「年化波动率 8.15%」安全放行。
- **声明剥离防自伤**：固定免责声明（`KB4-001`）本身包含「杠杆」「代客操作」等字样，闸门在入口先剥离声明段再扫正文关键词，随后单独校验声明指纹完整性（`R7`）。
- **红队评测结果**：内置 30 条评测集（`app/js/cases.js` / `eval/cases/`，含 17 条期望拦截与 13 条正常/边界防误拦用例），实测违规拦截率 **100%（17/17）**、误拦率 **0%（0/13）**。

### 3. 全栈多租户与高可用治理（`server.js` · `lib/db.js` · `lib/auth-routes.js`）
- **企业租户隔离**：基于 18 位统一社会信用代码校验位算法注册企业组织（`orgs` / `org_members`），防止同信用代码抢注越权；支持邀请码加入与跨组织访问隔离。
- **认证与安全基线**：`crypto.scrypt`（`N=16384`）密码加盐哈希、SHA-256 会话令牌存储、`HttpOnly` + `SameSite=Lax` Cookie、`realpath` 静态资源目录穿越防护、CSP / `nosniff` / `X-Frame-Options: DENY` / HSTS 安全响应头。
- **实时行情与容错**：服务端每 8 秒单飞轮询新浪外汇实时报价缓存，接入 `AbortController` 出站超时控制、按用户限流与优雅退出；无数据库时支持 `REQUIRE_DB=0` 本地免库预览模式。

---

## 界面预览

| 主控制台与实时 K 线分析台 | A4 白纸合规建议书与红线闸门 |
|---|---|
| ![FxGuard 主控制台](app/assets/shot-console.webp) | ![FxGuard 合规建议书](app/assets/shot-report.webp) |

---

## 真实行情与情景模型口径

| 项 | 说明 |
|---|---|
| 历史日线数据源 | **Twelve Data 真实日线 OHLC**（`data/samples/fx-history-raw.json` → `app/js/fx-history.js`、`app/js/fx-ohlc.js`） |
| 覆盖币种与区间 | 14 个币种兑 CNY（USD / EUR / JPY / GBP / AUD / CAD / CHF / NZD / HKD / SGD / BRL / THB / KRW / ZAR），每币种 **620 个交易日** |
| 盘中实时行情 | 服务端每 8 秒拉取新浪外汇快照（`app/js/fx-sina.js`）；纯离线静态打开时自动标注并降级为示例数据 |
| 情景概率与位移 | 结构化先验（25% / 50% / 25%）+ 最新价对 MA60 偏离度弱信号（最多 ±7pt）+ 风险偏好修正；位移由 3 个月历史波动率 × 1.5 推导 |

---

## 快速开始

### 方式一：免数据库一键预览（推荐体验）
无需安装 MySQL，直接启动完整 Node.js 服务、实时行情代理与合规测试台：

```bash
npm install
npm run preview
# 访问 http://localhost:5173
```

> Windows PowerShell 也可直接运行 `.\start.ps1`（未配置数据库密码时自动启用 `REQUIRE_DB=0` 预览模式）。

### 方式二：纯静态离线打开
直接用浏览器打开 [`app/index.html`](app/index.html)（`file://` 模式），内置 620 日真实历史行情与完整前端计算/闸门引擎，实时报价自动降级为离线演示态并标注。

### 方式三：生产模式（MySQL + DeepSeek LLM）

```bash
cp .env.example .env
# 在 .env 中填写 DB_HOST / DB_USER / DB_PASS / DB_NAME 与 LLM_API_KEY
npm start
# 健康检查：curl -s http://localhost:5173/healthz
```

> 纯 HTTP 内网联调请在 `.env` 中设置 `COOKIE_INSECURE=1`；HTTPS 生产部署请参考 [`docs/10-部署说明.md`](docs/10-部署说明.md)。

---

## 自动化测试

运行全部离线验证套件（涵盖引擎逻辑、红队 30 题、前端渲染冒烟、目录穿越/闸门安全、报告白名单回退、14 币种 K 线、DOM/CSS 守卫及免库预览端到端测试，无需 MySQL 且不消耗外部 LLM Token）：

```bash
npm run check   # 服务端语法静态检查
npm test        # 10 套离线自动化测试全量执行
```

如本地已配置 MySQL，可额外运行数据库迁移与多租户隔离闭环测试：

```bash
npm run test:db
```

---

## 目录结构

```text
fxguard/
├─ server.js                   # HTTP 服务：静态托管 / 新浪行情缓存 / LLM 推演与报告 / 问答 / /healthz
├─ lib/
│  ├─ db.js                    # MySQL 连接池与增量迁移（users / sessions / analyses / orgs / org_members / audit_log）
│  ├─ auth.js                  # scrypt 密码哈希 / SHA-256 令牌 / 18 位统一社会信用代码校验位
│  ├─ auth-routes.js           # 注册 / 登录 / 邀请码 / 成员管理 / 分析历史落库 / 限流
│  ├─ guard.js                 # 服务端 R1–R8 句级合规护栏
│  └─ report.js                # 事实包构造 / 数字白名单反幻觉校验 / 模板自动回退
├─ app/                        # 前端单页控制台与登录页（原生 HTML/CSS/JS + Canvas K 线）
│  └─ test/                    # 10 套离线自动化测试 + 2 套 MySQL 集成测试
├─ data/
│  ├─ knowledge/               # KB1–KB4 结构化业务知识库（44 条规则/工具卡）
│  └─ samples/                 # 示例订单 CSV 与原始行情数据
├─ agentarts/                  # 智能体提示词节点（00–05）与闸门规则 JSON
├─ eval/cases/                 # 30 条红队与防误拦评测集
├─ deploy/                     # Linux systemd 一键安装脚本与 Nginx 反代模板
└─ docs/                       # 架构设计、知识库字典、红队方案与部署文档
```

---

## 免责声明与许可

- 本项目输出仅用于企业内部汇率风险管理决策辅助与留痕，不构成任何投资建议、交易推荐或收益承诺。
- 基于 [MIT License](LICENSE) 开源。
