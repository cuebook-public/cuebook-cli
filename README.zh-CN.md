<p align="center">
  <a href="https://cuebook.app">
    <img
      src="https://cuebook.app/marketing/og-card.jpg"
      width="720"
      alt="Cuebook — Every trade starts with a Cue"
    />
  </a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<h1 align="center">Cuebook CLI (<code>cbk</code>)</h1>

<p align="center">
  <strong>面向终端、自动化脚本与 AI Agent 的机构级投研与市场情报命令行工具。</strong><br/>
  零运行时依赖 · 服务端动态命令目录 · 零密钥泄露 Split-Flow 登录 · 写入强制确认门禁
</p>

<p align="center">
  <a href="https://github.com/cuebook-public/cuebook-cli/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/cuebook-public/cuebook-cli?style=flat-square&amp;color=F6C500&amp;labelColor=111111" /></a>
  <a href="https://github.com/cuebook-public/cuebook-cli/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/cuebook-public/cuebook-cli/ci.yml?branch=main&amp;style=flat-square&amp;label=CI&amp;labelColor=111111" /></a>
  <img alt="Node.js 20 or newer" src="https://img.shields.io/badge/Node.js-%E2%89%A520-3C873A?style=flat-square&amp;labelColor=111111" />
  <img alt="Zero runtime dependencies" src="https://img.shields.io/badge/dependencies-0-4C6FFF?style=flat-square&amp;labelColor=111111" />
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-111111?style=flat-square" /></a>
</p>

<p align="center">
  <strong>原生支持宿主</strong><br/>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/codex.md"><img alt="Codex" src="https://img.shields.io/badge/Codex-111111?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/claude-code.md"><img alt="Claude Code" src="https://img.shields.io/badge/Claude_Code-D97757?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/cursor.md"><img alt="Cursor" src="https://img.shields.io/badge/Cursor-111111?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/hermes.md"><img alt="Hermes" src="https://img.shields.io/badge/Hermes-6D5CE7?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/openclaw.md"><img alt="OpenClaw" src="https://img.shields.io/badge/OpenClaw-E85D3F?style=flat-square" /></a>
  <a href="https://github.com/cuebook-public/cuebook-skills/blob/main/plugins/cuebook/platforms/generic-agent-skills.md"><img alt="Agent Skills" src="https://img.shields.io/badge/Agent_Skills-2B5B84?style=flat-square" /></a>
</p>

<p align="center">
  <a href="#快速开始"><strong>快速开始</strong></a> ·
  <a href="#业务域与权限范围">业务域与权限</a> ·
  <a href="#常用查询示例">常用示例</a> ·
  <a href="#安全门禁与退出码">安全门禁</a> ·
  <a href="#环境变量配置">环境变量</a> ·
  <a href="https://github.com/cuebook-public/cuebook-skills">官方 Agent Skills</a>
</p>

---

`cbk`（同时注册别名 `cuebook`）是 [Cuebook](https://cuebook.app) 官方零依赖薄壳 CLI。所有接口统一返回带一手溯源引用 `citations` 与 `meta.asOf` 时间戳的结构化 JSON 信封，既适合终端与 `jq` 脚本批处理，也专为各类 AI 编程与投研 Agent 设计。

| 核心特性 | 设计机制 |
| --- | --- |
| **零依赖单文件分发** | 构建为经 SHA-256 校验的单一 ESM 文件（`cbk.mjs`），仅需原生 Node.js 20+ 即可运行，无需 `sudo` 或安装第三方依赖包。 |
| **动态目录自动同步** | 实时从 `/api/v1/cli/catalog` 发现全部业务域、子命令与参数契约，支持 `ETag` 协商缓存与 `X-Cuebook-Schema-Version` 变更即时刷新。 |
| **零秘密泄露登录** | Split-Flow 设备授权（`--no-wait` / `--complete`）确保 `deviceCode` 与 `cbk_at_*` / `cbk_rt_*` 凭证永不输出至 `stdout` 或 Agent 上下文。 |
| **写入强制确认门禁** | 默认只读（自动重试瞬时网络抖动）；任何修改服务端状态的命令未带 `--yes` 时直接在本地以退出码 `10` 阻断，且绝不自动重放。 |

---

## 快速开始

### 1. 一键安装 `cbk` 与官方 Skills（无需 `sudo`）

**macOS / Linux**

```bash
curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex
```

<details>
<summary>可选：固定安装版本号（如 <code>v0.4.0</code>）或仅安装 CLI 本体</summary>

```bash
# macOS / Linux — 锁定指定版本
CUEBOOK_CLI_VERSION=v0.4.0 curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh

# macOS / Linux — 仅安装 cbk，跳过官方 Cuebook Skills
curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh -s -- --no-skills
```

```powershell
# Windows PowerShell — 锁定指定版本
$env:CUEBOOK_CLI_VERSION = "v0.4.0"; irm https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.ps1 | iex
```

安装脚本会自动校验 `cbk.mjs` 的 SHA-256 摘要并落盘至 `~/.local/share/cuebook/cbk.mjs`，在 `~/.local/bin` 创建 `cbk` 与 `cuebook` 可执行入口，并默认同步安装 5 个官方 [Cuebook Agent Skills](https://github.com/cuebook-public/cuebook-skills)。
</details>

### 2. 登录与账号授权

> 调用数据接口需具备 Cuebook **Pro 会员**（或白名单权限），可在 `https://cuebook.app/cli/auth` 使用稳定币（USDC/USDT）自助开通。

**终端交互式登录**

```bash
cbk auth login
```

**AI Agent 零密钥泄露分步登录（Split-Flow）**

```bash
# 第一步：发起设备授权，仅返回公开 userCode 与 verificationUrl
cbk auth login --no-wait --json

# 第二步：用户在浏览器 https://cuebook.app/cli/auth 确认授权后完成换票
cbk auth login --complete --json
```

**CI / 无头服务器静态个人访问令牌（`stdin`）**

```bash
printf '%s\n' "$CBK_PAT" | cbk auth login --token-stdin
```

### 3. 自检与动态命令探索

```bash
cbk whoami
cbk schema --json
cbk tools list --format table
```

---

## 业务域与权限范围

`cbk` 从 `/api/v1/cli/catalog` 动态加载 **10 个业务域**与 **11 项细粒度权限范围**（10 个只读 `:read` 权限 + 1 个受确认门禁保护的 `watch:write`）。登录时可通过 `--domain market,filings` 或 `--scope market:read,smart:read` 按最小权限申请授权。

| 业务域 | 权限范围 | 子命令（Actions） | 数据覆盖 |
| --- | --- | --- | --- |
| **`market`** | `market:read` | `quote` `candles` `technicals` `flow` `overview` `options` `short` `etf-flows` `derivatives` `screener` | 美股（含盘前/盘后）与加密实时报价/K 线、技术位、主动资金流、美股/ETF 期权链与 GEX 墙、做空比例与 FTD、ETF 及现货加密 ETF 申赎流向、加密永续持仓/费率/爆仓、美股多因子筛选 |
| **`assets`** | `assets:read` | `search` `profile` `chain` `financials` `discussion` `lockup` `onchain` `etf-holdings` `etf-exposure` `comps` `private-search` `private-compare` `guidance` `estimates` | 代码检索、业务画像与主题纯度、10-K 产业链与企业交叉持股、SEC XBRL 标准化财务、跨平台社媒/播客讨论、IPO 锁定期与代币解锁、DeFi TVL/收入/稳定币、ETF 持仓与股票被动资金暴露、可比公司估值、SEC Form D 一级市场私企检索对比、管理层指引与一致预期修正曲线 |
| **`filings`** | `filings:read` | `list` `transcripts` | 公司公告、SEC 监管披露与分段财报电话会全文（管理层陈述、分析师问答及可选毫秒级时间戳） |
| **`smart`** | `smart:read` | `holders` `insiders` `form144` `congress` `person` `onchain` | 13F 机构持仓变动、Form 4 高管公开市场真买卖、Form 144 拟减持通知、美国国会议员交易披露、投资人/高管档案及 CEX 储备净流向与 Hyperliquid 巨鲸仓位 |
| **`kol`** | `kol:read` | `stances` `shifts` `profile` | 标的看多/看空观点比例、近期立场反转记录与频道历史结算胜率 |
| **`scout`** | `scout:read` | `hot` `cues` `web` `odds` `opportunities` `opportunity` | 升温叙事聚类、高信号 Cue 卡片、带溯源缓存的财经网页搜索、Polymarket 预测市场赔率及三大引擎结构化市场机会（`intuition` / `clues` / `consensus`） |
| **`calendar`** | `calendar:read` | `upcoming` `ipo` `macro` `macro-vintages` `macro-nowcasts` | 财报、解禁解锁、拆股、分红、FDA 与公司催化剂日程（含期权隐含波动 `expectedMove`）、美股 IPO 日程、宏观经济数据、ALFRED 历史修正链与美联储 GDP/通胀 Nowcast |
| **`pack`** | `pack:read` | `+ticker` `+story` `+variant` | 一键复合研究包：单标的完整档案、多源叙事时间线、市场共识 vs 一手事实预期差对撞 |
| **`me`** | `me:read` | `watchlist` `following` `cues` | 当前登录用户的自选列表、已关注资产与 KOL、个人收藏 Cues |
| **`watch`** | `watch:read`<br/>`watch:write` | `compile` `list`<br/>`create` `stop` | 自然语言盯盘规则只读编译与活跃列表（`watch:read`）；创建与停止资产盯盘哨兵（`watch:write`，强制要求 `--yes`） |

---

## 常用查询示例

```bash
# 行情微观结构、期权 GEX 敞口墙与加密永续爆仓扫描
cbk market quote NVDA BTC 0700 --json
cbk market options NVDA --section exposure --json
cbk market derivatives BTC --section liquidations --json
cbk market screener --sic-code 3674 --positive-fcf-only --sort-by revenue_growth --json

# 标准化财务、一致预期修正、财报电话会问答与可比公司估值
cbk assets financials NVDA --limit 8 --json
cbk assets estimates NVDA --quarters 12 --json
cbk filings transcripts NVDA --limit 1 --section qa --json
cbk assets comps --anchor NVDA --auto-peers --json

# 聪明钱、结构化市场机会、联储实时 Nowcast 与盯盘规则编译
cbk smart insiders NVDA --non-plan-only --json
cbk smart form144 NVDA --non-plan-only --days 90 --json
cbk scout opportunities --view clues --symbols NVDA,TSM --json
cbk calendar macro-nowcasts --metric-code gdp_qoq_saar_pct --json
cbk watch compile "Alert me when NVDA breaks above 150" --sym NVDA --json
```

随时可通过 `cbk schema <domain> <action> --json` 或 `cbk <domain> <action> --help` 查看任意命令的实时参数契约。

---

## 安全门禁与退出码

1. **只读命令（`risk === "read"`）**：直接执行，并对瞬时网络抖动自动安全重试。
2. **状态修改命令（`risk !== "read"` 或非 `GET` 的 `cbk api`）**：未显式传入 `--yes`（或 `--confirm`）时直接在本地以退出码 `10` 拒绝执行，且发送后**绝不自动重试**（`attempts = 1`）。
3. **凭证源绑定保护**：`Authorization` 请求头默认仅允许发送至 `https://cuebook.app`、`https://cuebook.xyz` 与本机回环地址；连接自定义 HTTPS 服务须显式声明 `CUEBOOK_ALLOW_CUSTOM_SERVER=1`。

| 退出码 | 输出流 | 含义 |
| :---: | :---: | --- |
| `0` | `stdout` | 执行成功（返回 `{ ok: true, data, citations, warnings, meta }` JSON 信封） |
| `1` | `stderr` | 参数校验失败、限流、配额耗尽或网络传输错误 |
| `2` | `stderr` | 未登录/凭证过期、需开通 Pro 订阅（`SUBSCRIPTION_REQUIRED`）或权限范围不足（`INSUFFICIENT_SCOPE`） |
| `10` | `stderr` | 触发写操作保护门禁（`CONFIRMATION_REQUIRED`），需获用户确认后追加 `--yes` |

---

## 环境变量配置

| 变量名 | 默认值 | 用途 |
| --- | --- | --- |
| `CUEBOOK_SERVER_URL` | `https://cuebook.app` | 覆盖服务端网关地址（本地凭证按网关源独立分桶存储） |
| `CUEBOOK_ACCESS_TOKEN` | — | 通过内存注入外部 Bearer Token / PAT（绝不落盘） |
| `CUEBOOK_CONFIG_DIR` | `~/.config/cuebook` | 覆盖本地凭证与命令目录缓存路径 |
| `CUEBOOK_ALLOW_CUSTOM_SERVER` | `0` | 设为 `1` 时允许向自定义 HTTPS 源发送鉴权凭证 |
| `CUEBOOK_CLI_VERSION` | `latest` | 安装时锁定指定 CLI 版本标签（例如 `v0.4.0`） |
| `CUEBOOK_CLI_RELEASE_REPO` | `cuebook-public/cuebook-cli` | 安装时覆盖 GitHub Release 仓库（`owner/repo`） |
| `CUEBOOK_CLI_DOWNLOAD_BASE` | — | 安装时覆盖二进制包下载基础 URL |
| `CUEBOOK_SKIP_SKILLS` | `0` | 安装时设为 `1` 可跳过官方 Cuebook Skills 安装 |

---

## 本地开发

```bash
npm ci
npm run check
```

## 开源许可

MIT License — 详见 [LICENSE](LICENSE)。
