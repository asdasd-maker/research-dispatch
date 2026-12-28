# research-dispatch

**自动科研与隔离派工 · 2.4.1-rc.2 本地候选版本**

从一句研究方向生成带总预算的计划。插件选择并复现基线，等待人验收，随后独立发散、合并候选、盲审、查新、生成代码改动、跑对照实验和独立复验。最终由人决定是否投入正式研究。

自动模式现在为每项假设预先登记支持信号、独立失败条件和消融干预。执行器分别运行基线、完整方法和消融，并从冻结评分器的实际样本检查独立性。查新不全、机制高度重合或复验样本重叠时暂停该候选。费用分列接口回报、按单价估算和未知项。可在配置中指定仓库副本允许改动的文件及 1–10 个目标候选。详见[验证规范与升级说明](docs/VALIDATION.md)。

请从 [自动科研操作指南](docs/AUTOMATION.md) 开始。它说明了项目启用范围、执行环境、授权上限、复现、暂停、恢复和裁决。**升级后 DSH 项目默认全关**，在设置中打开「科研派工」，勾选并保存项目，然后回到对应会话。独立 CLI 不受这个名单限制。

```powershell
research-dispatch init --topic demo
# 按指南配置 dispatch/automation.json，先核对预览，不启动任务
research-dispatch auto plan "研究自适应积分步长，在误差不超过 0.02 m 时降低耗时" --topic demo --json
research-dispatch auto status --topic demo --json
```

核心派工和统计使用 Node.js。自动实验的实际执行环境还需准备容器镜像、Docker 和适用的解释器。远端另需 SSH。

---

## 手动流程和共享组件

- **四大 AI 阶段全流程独立编排（`scout` / `diverge` / `review` / `novelty`）**：
  - **S0 文献调研（`scout`）**：自动读取 `roles/scout.md`、注入已有文献去重清单、要求优先提取 arXiv LaTeX/HTML/Markdown 源码信息，自动切分多卡、逐张执行 `check-paper`（坏卡隔离至 `rejected/`），支持 `--pool` 一键刷新 `papers/cards/_pool.md`。
  - **S2 想法发散（`diverge`）**：支持在 `dispatch/seats.json` 或设置面板持久化默认单轮条数（`count`，默认 `10`）与死胡同过滤开关（`use_dead_ends: true|false`），既可常规挂载 `<=60` 行 `dead-ends.md` 防重复踩坑，也可切换 `--no-dead-ends` 纯空白零历史锚定模式。
  - **S4 多票隔离盲审（`review`）**：支持同一 CLI 排多票对比不同模型（如 `codex:gpt-5,codex:o3` → `codex1.md` + `codex2.md`）与跨工具自由组合；默认 `require_unique_models: false` 在 `.manifest` 如实记录 `shared_models` 留痕而不强行毁票；`summary` 按五维正向总均分（`/25`）自动降序 Ranking。
  - **S4.5 前置查重（`novelty`）**：按工单路径或工单 ID 单单推式隔离派工外部查新（仅可见 `roles/novelty.md` + 当前唯一 `brief` + `_pool.md`，零同批工单串味），落盘 `papers/novelty/<id>.md` 并自动运行 `check-novelty` 校验闸门。
- **五大 CLI 执行者 + 本地模型自动发现与缓存同步**：
  - 原生支持 **`codex`（Codex CLI）**、**`claude`（Claude Code）**、**`dsh`（DeepSeek Harness）**、**`agy`（Antigravity CLI，`--output-format text --disable-slash-commands`）**、**`kimi`（Kimi Code，`--output-format text`）** 五大真实 CLI 工具（底层仍兼容编程式 `api` / `delivery` 座位）。
  - 毫秒级本地配置与模型目录扫描（零密钥值读取）：自动聚合 `~/.codex/{config.toml,models_cache.json,cc-switch-model-catalog.json}`、`~/.claude/settings.json`（含 `ANTHROPIC_*MODEL` / `CLAUDE_CODE_SUBAGENT_MODEL` / `availableModels`）、`~/.dsh/{settings.yaml,storages/*catalog*.json}` 与 `cordis.patch.yml` 模型 ID、`~/.gemini/antigravity-cli/{settings.json,cache/models_cache.json}`（支持 `agy models` 异步实时刷新缓存）、`~/.kimi/config.toml`（顶层与 `[models.*]` 节）。
- **仓外临时目录物理隔离（`os.tmpdir()`）**：全部外部 CLI 子进程默认在系统临时目录（项目 `.git` 树之外）启动，向上遍历父目录永远读不到项目根 `AGENTS.md` 或 `CLAUDE.md`。
- **DSH 按项目启用的科研工作区**
  - **官方原语与离线矢量双栖**：安全接入 `@deepseek-ai/dsh-client-ui-primitives`（`Button`、`Switch`、`Menu`、`Tag`、`StateDot`、`Icon*`）及 `uiWorkspace.pickDirectory` 原生文件夹选择，离线自检环境自动降级为 1.5px 精细矢量 SVG 与无障碍 HTML，零原生 `<select>`、零刺眼渐变与 Unicode 伪图标，全量数值启用 `tabular-nums`。
  - **按会话打开**。已启用的项目可以从新会话工作区选择行、会话顶栏或项目详情打开。弹出工作区内可以切换「自动研究」和「科研拓扑」。非科研项目不显示任务入口。
  - **S0→S6 联动拓扑与人类唯一裁决台**：顶部八阶段进度轨联动四列三次贝塞尔扇出图（四类节点专属矢量图标 + `working` 连线流动微光脉冲），右侧内置人工 `GO / REVISE / KILL` 原子签写台，自动拉黑 `.dsh/profiles/*` 内部目录并在保存时写穿 `dispatch/seats.json`。

---

## 安装

```bash
# 方式 A：在科研项目内作为开发依赖安装（推荐）
npm i -D git+https://github.com/asdasd-maker/research-dispatch.git

# 本地候选版本使用交付的安装包，远程仓库可能未包含当前工作树
npm i -D ./research-dispatch-2.4.1-rc.2.tgz

# 方式 C：克隆仓库后全局 link（多课题共用）
git clone https://github.com/asdasd-maker/research-dispatch.git
cd research-dispatch && npm link
```

---

## 主流宿主一键接入指南（`npx research-dispatch init`）

进入任意空目录或现有科研代码仓，一行命令完成全套工作流骨架初始化（已有同名文件默认保留不覆盖，传 `--force` 强制更新模板）：

```bash
npx research-dispatch init --topic my-topic
```

`init` 会自动生成跨宿主统一入口与标准模板：
- `AGENTS.md`：主控会话完整科研规程、七步确定性命令速查与四条硬约束；
- `CLAUDE.md`：单行 `@AGENTS.md` 引用桥接（让 Claude Code 与其它遵循 `AGENTS.md` 的宿主零分叉共享同一份规范）；
- `skills/research-flow/SKILL.md`：交互式向导技能（「开始科研 / 继续科研」）；
- `dispatch/seats.json`：单一真源座位与四阶段阵容配置（`scout` / `diverge` / `review` / `novelty`）；
- `dispatch/automation.example.json` 和 `dispatch/metric-latency.example.json` 提供未授权的执行配置与指标示例。
- `roles/{scout,diverger,reviewer,novelty}.md`：四个阶段的独立角色提示词；
- `papers/novelty/`、`baselines/TEMPLATE.{REPRO,BRIEF_BLOCK}.md`、`contract/{TEMPLATE,CHANGELOG}.md`、`ideas/my-topic/dead-ends.md`。

| 宿主环境 | 接入方式与体验 |
| --- | --- |
| **Antigravity（反重力 / `agy`）** | 打开项目即自动识别根 `AGENTS.md` 与 `skills/research-flow/SKILL.md`；同时原生支持调用 `agy -p` 作为后台调研/发散/评审/查重执行器，自动同步 `agy models` 模型目录。 |
| **Claude Code** | 启动自动加载根 `CLAUDE.md`（`@AGENTS.md`）与 `skills/`；当流水线后台调用 `claude -p` 跑调研/发散/盲审/查重时，子进程运行在 `os.tmpdir()` 仓外空目录，不会递归读取项目根 `CLAUDE.md`。 |
| **Codex CLI / Kimi Code** | 自动读取根 `AGENTS.md` 担任主控编排；后台派工调用物理脱离 `.git` 树，保证每张工单零先验泄露。 |
| **Cursor / Cline / Windsurf** | 主会话遵循根 `AGENTS.md` 规程，通过内置终端执行 `npx research-dispatch` 全套纯 Node 闸门（Windows PowerShell / macOS / Linux 原生直跑）。 |
| **DeepSeek Harness (DSH)** | 安装到选定的 profile 后，进入「科研派工」设置勾选并保存项目。关闭的项目只保留名单管理。 |

---

## 四阶段多 Agent 与模型编排（`agents` & `lineup`）

### 1. 深度扫描本机可用 Agent 与模型目录

```bash
npx research-dispatch agents
# 或输出机器可读 JSON（含四阶段生效阵容与候选模型列表）：
npx research-dispatch agents --json
```

### 2. 一行命令编排四阶段阵容与发散策略

```bash
# 独立指定文献调研(scout)、想法发散(diverge + 默认条数与死胡同开关)、多票盲审(review)与前置查重(novelty)，支持可选 @<effort> 思考强度后缀（low/medium/high/xhigh/max）：
npx research-dispatch lineup \
  --scout agy:gemini-4-carbon-high \
  --diverge agy:gemini-4-carbon-high \
  --diverge-count 10 \
  --use-dead-ends \
  --review codex:gpt-5@high,claude:claude-sonnet-4-5@max,kimi:kimi-k2.5 \
  --novelty claude:claude-sonnet-4-5@high

# 单次运行覆盖或清除思考强度（传 --effort default 显式回退工具默认，不再继承 lineup 或席位环境变量）：
npx research-dispatch diverge "方向" 10 --topic <slug> --baseline baselines/<name> --effort high --dry
npx research-dispatch diverge "方向" 10 --topic <slug> --baseline baselines/<name> --effort default --dry

# 切换默认发散策略为纯空白零历史锚定模式（默认不挂载 dead-ends.md）：
npx research-dispatch lineup --diverge-count 8 --no-dead-ends

# 查看当前四阶段生效阵容：
npx research-dispatch lineup

# 清空自定义 lineup，恢复 default_backends 默认阵容：
npx research-dispatch lineup --reset
```

上述命令原子更新项目内 `dispatch/seats.json` 的四阶段 `lineup` 结构（若引用了 `agy` 或 `kimi` 且座位表尚未声明，会自动补入内置 CLI 座位定义）：

```json
{
  "version": 2,
  "policy": {
    "require_unique_models": false
  },
  "lineup": {
    "scout": { "seat": "agy", "model": "gemini-4-carbon-high" },
    "diverge": {
      "seat": "agy",
      "model": "gemini-4-carbon-high",
      "count": 10,
      "use_dead_ends": true
    },
    "review": [
      { "seat": "codex", "model": "gpt-5", "effort": "high" },
      { "seat": "claude", "model": "claude-sonnet-4-5", "effort": "max" },
      { "seat": "kimi", "model": "kimi-k2.5" }
    ],
    "novelty": { "seat": "claude", "model": "claude-sonnet-4-5", "effort": "high" }
  }
}
```

- **配置与思考强度（Reasoning Effort）优先级**：
  - 阵容优先级：`单次 CLI 参数 / 环境变量（BACKENDS / --agent / --effort / SCOUT_AGENT / DIVERGE_AGENT / NOVELTY_AGENT / *_EFFORT）` > `（DSH 宿主内）设置面板实时值（保存时同步写穿 seats.json）` > `dispatch/seats.json 的 lineup` > `dispatch/seats.json 的 default_backends`。
  - 思考强度规则：支持 `low / medium / high / xhigh / max`（不同 CLI 按各自能力映射，如 `claude` 支持 `max`、`codex`/`agy` 支持 `xhigh`、`dsh` 按激活 profile `cordis.patch.yml` 白名单安全过滤）；传入 `--effort default` 会显式清除阵容与环境变量覆盖并回退工具默认；模型名已内置档位（如 `*-high`、`*-thinking`）时自动锁定随模型，不支持独立参数的席位（如 `kimi`、`api`）安全忽略；非法档位直接报错不静默回退。

---

## 全链路七步纯 Node 科研流水线速查

```text
S0 文献调研成池：优先取 arXiv LaTeX / HTML / Markdown，自动去重切卡入池 (scout / check-paper / pool)
 ↓
S1 基线复现与锚点签字 (repro-watch / SIGNOFF: PASS)
 ↓
S2 双模式候选发散：继承 lineup 默认条数(10)与死胡同策略，或传 --no-dead-ends 纯空白发散 (diverge)
 ↓
S3 按课题拆出自包含盲审工单 (briefs → ideas/<topic>/briefs/)
 ↓
S4 自由多 Agent 隔离评审 + 五维正向(/25)自动降序 Ranking 总表 (plan → run → summary & status)
 ↓
S4.5 单单隔离前置查重 + ≤2h Pilot 配对 2σ 统计探针 (novelty / check-novelty + pilot-stats)
 ↓
S5 人类唯一裁决 (ideas/<topic>/verdict-<id>.md)
 ↓
S6 实验与消融契约哈希冻结 (check-contract --record)
```

### 常用命令全表

```bash
# S0：派工 Agent 检索文献并自动切分校验落卡（加 --pool 顺手拼出 papers/cards/_pool.md；先 --dry 预演）
npx research-dispatch scout "可验证奖励下推理长度自适应惩罚" 5 --pool --dry
npx research-dispatch scout "可验证奖励下推理长度自适应惩罚" 5 --pool
# 手写或外部导入单卡时也可单独校验与拼池：
npx research-dispatch check-paper papers/cards/smith2025.md
npx research-dispatch pool --cards papers/cards --out papers/cards/_pool.md

# S1：监控基线复现实验心跳与数据哈希（配置 baselines/<name>/REPRO.md 并签 SIGNOFF: PASS）
npx research-dispatch repro-watch baselines/qwen-math --log baselines/qwen-math/train.log

# S2（常规模式）：省略条数时自动继承 lineup.diverge.count（默认 10 条），挂载 ≤60 行 dead-ends.md
npx research-dispatch diverge "推理长度自适应惩罚" \
  --topic length-penalty \
  --baseline baselines/qwen-math

# S2（纯空白模式）：传 --no-dead-ends 跳过 dead-ends.md，上下文仅含文献池与基线，零历史讨论/否决锚定
npx research-dispatch diverge "推理长度自适应惩罚" \
  --topic length-penalty \
  --baseline baselines/qwen-math \
  --no-dead-ends

# S3：校验溯源指纹与自包含性（拦截跨条引用其它 idea_XX），拆分为独立盲审工单
npx research-dispatch briefs ideas/length-penalty/raw-20261114-120000.md \
  --topic length-penalty \
  --baseline baselines/qwen-math

# S4：免费预演计划 → 正式多 Agent 盲审落卡（五维 1-5 正向计分）→ 生成五维 /25 均分与自动降序 Ranking 总表 _summary.md
npx research-dispatch plan ideas/length-penalty/briefs/idea_01.md
npx research-dispatch run  ideas/length-penalty/briefs/idea_01.md
npx research-dispatch summary --topic length-penalty                 # 默认 --sort rank（按 go/kill/revise 票型与 /25 均分降序排 #1, #2...）
npx research-dispatch summary --topic length-penalty --sort id       # 按工单编号自然序排列
npx research-dispatch status  --topic length-penalty

# S4.5：对入围候选执行单单推式隔离前置查重（自动落盘 papers/novelty/idea_01.md 并运行 check-novelty）+ Pilot 配对统计
npx research-dispatch novelty idea_01 --topic length-penalty --dry
npx research-dispatch novelty idea_01 --topic length-penalty
npx research-dispatch check-novelty papers/novelty/idea_01.md
npx research-dispatch pilot-stats pilot/base.jsonl pilot/treatment.jsonl --compliant-field format_ok

# S5 & S6：人工写入 ideas/<topic>/verdict-idea_01.md（决定: go）后，校验并哈希冻结正式实验与消融契约
npx research-dispatch check-contract contract/exp01.md --record
npx research-dispatch check-contract contract/exp01.md --re-record --reason "修正验证集采样随机种子说明"
```

### 退出码契约

| 退出码 | 含义 |
| --- | --- |
| `0` | 校验/派工正常通过（`status` 无待办旧账） |
| `1` | 卡片/报告/契约内容不合规，或派工 `PARTIAL` 部分座位降级，或 `status` 存在待人工裁决/未派工工单 |
| `2` | 基础设施或配置/输入文件缺失（一票未出；或显式开启 `require_unique_models: true` 时预检撞同模型） |
| `3` | 显式开启 `require_unique_models: true` 时实跑多票塌缩为同一模型，或外部校验器故障导致整轮 `VOID` |
| `8` | 工单未通过前置基线/锚点闸门（缺少带数值的 `### Baseline` 或基线 `REPRO.md` 未签 `SIGNOFF: PASS`） |

---

## DeepSeek Harness (DSH) 插件能力说明

要在本机启用源码版，可用 `dsh plugin --profile desktop add "link:/abs/path/to/research-dispatch"` 挂载本地插件。替换为你自己的绝对路径和目标 profile，重启宿主。启用只保存当前用户的项目名单，旧的全局路径和已有配置不会自动开通权限。

- 普通子目录继承启用状态，独立 DSH 项目或嵌套 Git 仓库需另行选择。会话、阵容、任务、裁决和缓存按当前项目隔离。身份未知时拒绝读取和派工。
- 模型配置沿用四阶段阵容。点击「保存」按版本写回当前项目 `dispatch/seats.json`。自动任务可在项目配置里进一步指定独立发散和代码执行位。
- 对话向导 `research_dispatch` 保留分类、探测、汇总、预览与断点动作，另有 `auto_plan`、`auto_list`、`auto_status`、`auto_report`、`auto_verify`。预算授权、基线签字与终裁由人通过界面或 CLI 操作。
- 手动模式先预演再确认单次调用，自动模式在预算和权限范围内执行。取消项目启用后停止该项目的新派工。

---

## 编程式导出入口（Subpath Exports）

| 导入路径 | 对应模块 | 核心导出能力 |
| --- | --- | --- |
| `research-dispatch` | `./lib/index.js` | DSH 宿主入口（`Config`、`apply`、`executorCatalog`、`executorStatus`、`plainValue`） |
| `research-dispatch/run` | `./lib/run.mjs` | `run`（多票盲审）、`runDiverge`（候选发散）、`runScout`（文献调研）、`runNovelty`（前置查重）、`splitScoutOutputCards` |
| `research-dispatch/workflow` | `./lib/workflow.mjs` | `initProject`、`checkPaperCard`、`assemblePaperPool`、`makeBriefs`、`checkNoveltyReport`、`checkContractFile`、`watchRepro` |
| `research-dispatch/pilot-stats` | `./lib/pilot-stats.mjs` | `computePairedStats`、`formatPairedStatsReport`（配对 Bootstrap、`2σ MDE` 与合规子集分析） |
| `research-dispatch/validators` | `./lib/validators.mjs` | `checkAnchor`、`extractCardVerdict`、`checkCardFile`、`scanPendingVerdicts`、`summarizeTopic`、`maskSecrets`、`apiChatCompletion` |
| `research-dispatch/models` | `./lib/models.mjs` | 本地模型探测与缓存同步（`probeAgentModelsFromConfigs`、`refreshAgyModelsCache`、`agyConfigModel`）、模型归一化、家族归属与署名核验 |
| `research-dispatch/telemetry` | `./lib/telemetry.mjs` | 实时沙箱 Worker 遥测账本、DSH 工作区发现、`S0→S6` 盘面快照 `buildSwarmSnapshot` 与人工裁决原子落盘 `writeHumanVerdict` |
| `research-dispatch/auto` | `./lib/auto/service.mjs` | `workflowRequest`、`loadProfile`、`printSummary` |
| `research-dispatch/outcomes` | `./lib/outcomes.mjs` | `validateMetric`、`measure`、`compareReplications` |
| `research-dispatch/bin` | `./bin/dispatch.mjs` | CLI 主入口 |
| `research-dispatch/client` | `./lib/client.js` | DSH 纵向阶段路径全流程编排工作台 + `/swarm` 科研拓扑星图客户端 bundle |

---

## 开发与离线自检

使用者请参阅[自动科研操作指南](docs/AUTOMATION.md)和[验证规范](docs/VALIDATION.md)。npm 包包含可直接加载的客户端、运行依赖、初始化模板和科研工作流技能。完整源码另含开发脚本、设计约定与测试。

| 职责 | 源码位置 |
| --- | --- |
| 命令行、宿主装配与工具 | `bin/dispatch.mjs`、`lib/index.js`、`lib/flow-tools.mjs` |
| 授权与保存 | `lib/project-scope.mjs` 负责会话授权和项目级保存。兼容适配器使用独立的 `lib/legacy-settings.mjs` |
| 研究派工、校验和证据 | `lib/run.mjs`、`lib/validators.mjs`、`lib/workflow.mjs`、`lib/telemetry.mjs` |
| 自动探索、预算、执行和复算 | `lib/auto/`、`lib/experiment-checks.mjs`、`lib/replication.mjs`、`lib/replay.mjs` |
| DSH 界面 | `src/client/` 为源码，`lib/client.js` 为提交和分发的单文件产物 |
| 测试与设计规范 | `test/` 与 `docs/CARD-STYLE.md` 只在源码树中维护 |

在插件源码目录安装锁定的开发依赖后执行以下命令。

```bash
npm run build:client
npm run check:client-build
npm test
```

浏览器测试在系统临时目录生成独立夹具并自动清理。需要手工预览时再运行 `node test/preview.mjs`，本地生成的 `test/preview.html`、`test/preview-states/` 和截图不纳入版本控制。历史界面证据另存于 `research-dispatch-design-history.zip`。

自动流程可单独执行 `npm run test:auto`。准备好独立且已链接插件的 DSH 测试配置后，先运行 `npm run test:dsh`，再运行 `node test/tools/dsh-concurrent.mjs`。本地容器专项 `npm run test:cpu` 仅使用明确指定的现有镜像和 CPU。

## License

MIT
