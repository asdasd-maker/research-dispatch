# 自动科研操作指南

本指南针对 research-dispatch 2.4.1-rc.2。软件包括手动派工和自动任务两种方式。自动任务把一次研究方向、资源范围和计划指纹绑定到一个课题，从文献检索推进到有独立复验的候选。找不到合适基线或没有候选达标，也是正常的研究结果。

## 先启用项目

**DSH** 安装插件后，进入设置中的「科研派工」，勾选允许使用的项目，点击「保存范围」。重新加载确认名单。首次安装和从旧版升级默认全关，旧项目会提示已有配置。回到相应会话，空白会话在工作区选择行、已有会话在顶栏显示入口。未初始化的项目先点击「初始化科研」。

- 保存名单只改当前 DSH 用户目录中的 `research-dispatch/<profile>.projects.json`。可同时选择多个项目，也可全部取消。不要手动编辑授权文件。
- 普通子目录继承所属项目。单独的 DSH 工作区或嵌套 Git 仓库须另选。同一会话只允许查看本项目，切换到另一个项目请打开它的会话。会话路径缺失或宿主无法核对项目时，仅保留名单管理。
- 「保存范围」与详细阵容的「保存」不同。后者在会话有权限时才同步当前项目的 `dispatch/seats.json`，保存前核对文件版本。遇到冲突请先保留自己的内容，再重新读回。改动执行阵容会使当前计划失去继续授权的条件。
- 关闭项目后不再从该 DSH 项目开始新派工。独立 CLI 由启动它的人管理。在途作业按原限额继续。重新启用项目后选择任务，核对作业编号再继续。

**Codex、Claude Code 与独立 CLI** 在项目根运行 `research-dispatch init --topic demo`。初次安装后按下一节准备环境。已有项目执行 init 会保留同名文件，升级用户自定义角色或技能前请先对比差异。本仓开发时可将命令中的 `research-dispatch` 换为 `node plugin/research-dispatch/bin/dispatch.mjs`。不需要启用 DSH 才能使用 CLI。

## 一次性准备

1. 本地调度程序使用 Node.js 20 及以上。通过 `research-dispatch agents` 和 `research-dispatch lineup` 核对已安装且已授权的执行位。调研和查新应能检索公开论文，策划、合并、代码实现需可靠输出 JSON。默认从配置的发散执行位及评审阵容选取两个不同的执行位，建议在自动配置里指定不同的可用模型。
2. 选择专用执行环境。远端须可用 SSH 别名非交互登录，已在 SSH 客户端核对主机指纹，且非交互 PATH 有 `node`、`docker`。在线获取代码另需 Git。使用本机执行时同样需要 Docker Linux 容器。本地及远端执行目录均须已存在且为专用目录，不要指向项目根、私人主目录或系统目录。无需在服务器安装模型调用密钥。
3. 选用已审阅且固定摘要的 Linux 镜像，含指定解释器、GNU `timeout`、实验依赖与获准使用的模型运行组件。使用本地镜像可以通过 `docker image inspect --format '{{.Id}}' <镜像名>` 查完整 ID。默认禁止拉取。只有用户明确启用 `allowImagePull` 后，才允许拉取带完整内容摘要的镜像。镜像中不要嵌入密钥。
4. 新项目可复制 `dispatch/automation.example.json` 为 `dispatch/automation.json`，按实际情况填入目标。已安装的插件也在 [examples](../examples/automation.example.json) 下提供模板。不要把密码或 API Key 写入 JSON。仓库已有此文件时先核对，不要覆盖。DSH 新任务页也支持直接填写本次目标和预算。
5. 明确代码来源。允许访问公开 GitHub 时将 `target.allowGithub` 置为 `true`。离线运行则在 `target.repositories` 中逐个登记与论文中 URL 对应的本地代码快照。两种方式至少选一种。显式批准让调度器将选定来源里的 README、入口代码片段和文件清单交给配置的策划模型。只放授权且不含秘密的文件。

| 配置 | 作用与限制 |
| --- | --- |
| `target.kind`、`host`、`workDir` | `local` 或 `ssh`。SSH 只接受已配置的别名，工作目录使用执行机器上的绝对路径 |
| `target.image`、`interpreter` | 固定镜像摘要和镜像内解释器命令名，例如 `python3` 或 `node` |
| `target.devices` | GPU 整数编号数组。空数组为纯 CPU。GPU 任务需执行机预先具备驱动及容器运行支持 |
| `cpus`、`memoryMB`、`seconds`、`sourceMB` | 均在 target 下。CPU 核数、内存、单次作业秒数、仓库体积上限。单次最长 7,200 秒，初验和复验分别计入 |
| `repositories` | 列表项如 `{"url":"https://github.com/org/repo","folder":"approved-copy"}`。读 `<workDir>/repositories/approved-copy`。可加 `treeSha` 核对已知快照。显式登记的本地来源优先 |
| `assets` | 列表项如 `{"name":"data.jsonl","sha256":"<64 位十六进制>","sizeMB":10}`。预置文件位于 `<workDir>/datasets/`。下载需要在该项明确提供无凭据和无查询参数的 HTTPS `url`，必须通过指定指纹校验。禁止重定向 |
| `target.editableFiles` | 选填，默认空列表。只向模型提供经授权的方法或配置文件，允许修改隔离副本。每个源文件不超过 96 KiB，合计不超过 256 KiB，最多 24 个路径 |
| `policy` | 通过 `ranking` 选排序策略，`topK` 为目标候选数，`adaptive` 按剩余额度调节发散数量和重排，`minConfidence` 控制查新置信度下限 |
| `pricing` | 选填。指定统一币种、GPU 单价和模型价目。没有单价也能运行，缺失费用明确标为未知。见[计费示例](VALIDATION.md) |
| `workers` | `generators` 为 2–8 个独立发散执行位，`review` 为盲审阵容。单项形如 `codex:模型名`。还可定制 `scout`、`planner`、`coder`、`novelty`、每模型候选数 `perModel` 和是否使用失败摘要 `history` |
| `limits` | `modelCalls` 按启动的模型执行位收费单位预留，API 多票分别计入。`gpuHours` 按卡数乘执行时长。`wallMinutes` 从同意授权开始，包含等待验收和离线时间。`rounds` 按多模型发散及后续验证的整轮计 |
| `paperCount`、`maxRepairs` | 检索篇数与技术修复次数。技术修复限制 0–3。修复不改变评分器、判据或已验收基线 |
| `metric` | 可选的固定读数规则，优先于策划模型。缺失时由模型随基线提出，先核对再验收 |

模型用量计数的是插件向执行位提交的次数。外部 CLI 内部的多轮推理、工具调用、重试和供应商货币账单不可由此精确推算。需要金额硬上限时请同时使用供应商或所用执行位自身的限额。系统保留未知额度或按已预留的调用上界结算，避免把丢失的计费回执当成零。

执行数据按[Docker 运行参数](https://docs.docker.com/reference/cli/docker/container/run/)配置只读挂载、只读根、独立临时空间、禁网、去除额外能力、非 root、CPU、内存和进程限制。源码准备与允许的下载发生在受控执行机，和候选程序的无网容器分开。SSH 使用[主机指纹核对和非交互模式](https://man.openbsd.org/ssh_config)，不转发代理或端口。只在受信任的专用执行机上运行已审阅的镜像，不能把容器或临时目录当作不可信多租户的完整安全边界。

## 开始一次研究

在 DSH 工作区选择「自动研究」，输入方向和上限，生成预览。对话宿主可以说「自动科研，研究自适应积分步长如何在轨迹误差不超过 0.02 m 时降低耗时，最多调用 60 次、0 GPU 卡时、240 分钟、3 轮，先给我预览」。同一任务可以从其他宿主接续。

以下为等价终端流程。尖括号参数必须替换为实际返回值。只演示到预览时就不会启动模型或远程作业。

```powershell
research-dispatch auto plan "研究自适应步长降低求解耗时，误差不超过 0.02 m" --topic solver --model-calls 60 --gpu-hours 0 --minutes 240 --rounds 3 --json
research-dispatch auto list
research-dispatch auto status --topic solver --json
```

预览时检查模型、目录、镜像、数据来源、权限和四项上限。省略 `--topic` 时返回自动分配的课题标识。一个课题保留一次独立任务，历史手动工单不会被重用。预览后换目标、输入或预算请生成新的预览。

```powershell
research-dispatch auto start --topic solver --revision <revision> --confirm <planSha>
```

授权后自动调研、精读、换选和复现。只有 `awaiting_baseline` 才允许确认基线。核对论文和主表、代码版本、环境、实测读数、偏差、容差和复验条件。**由人选择其中一项**。

```powershell
research-dispatch auto accept --topic solver --revision <revision> --confirm <baseline.confirm>
research-dispatch auto reject --topic solver --revision <revision> --confirm <baseline.confirm>
```

拒绝会尝试下一份基线。验收后自动发散、合并、评审、查新和执行。程序对每个模型的同名提案保留独立来源，合并时保留同构理由。检索失败会在限额内重查，检索记录不足或高度重合的候选不能进入自动实验。模型票仅影响顺序。默认按任务自动选择均衡或仿真权重，优先保留能完成两次实验的方案。技术错误先在限额内修复。机制不成立时保留反例和影响范围，下一轮可换思路。获得指定数量的可靠候选或触发上限后停止新增消耗。

若 `REPRO.md` 已写 `SIGNOFF: PASS` 但任务仍停在 `awaiting_baseline`（例如上次验收中断），直接执行 `accept` 或 `reject` 会被拒绝。请先人工核对签字、实测记录和引用证据没有变化，再按 `auto status`/`auto report` 给出的提示追加 `--recover`：恢复验收会继续正常流程；恢复拒绝会把该已签字基线降回 `SIGNOFF: PENDING`、保留拒绝恢复审计并换选下一项。仅适用于可恢复的待验收状态；签字文件、引用摘要或证据被改动等异常不适用，即使加 `--recover` 也会被拒绝。DSH 面板同样只对可恢复项显示核对提示和恢复按钮，篡改或无法恢复的证据不允许操作。

### 暂停、断线与恢复

```powershell
research-dispatch auto pause --topic solver
research-dispatch auto status --topic solver --json
research-dispatch auto resume --topic solver
research-dispatch auto report --topic solver
research-dispatch auto verify --topic solver --json
```

暂停阻止新工作，已提交的作业受原截止时间约束。打开旧窗口恢复会先核对原作业号。SSH 回执丢失时保留预留额度，不重复提交状态未知的任务。若进程仍在执行，第二个驱动不会同时接管。作业只在执行端确认缺失且原时限仍有效时，才允许按原编号补交。出现 `pending.diagnostic` 时优先核实主机连接、时钟、目录与 `<workDir>/research-dispatch/<task-id>/<job-id>` 的回执。不要删除任务文件、占用标记或手改计数。若模型响应在本机崩溃时丢失，保守扣除已预留用量，原请求不重发。

### 人工对账

当作业回执丢失、查询失败或原预留长期停在 `pending` 时，`auto status --json` 和 `auto report` 会列出作业号、请求指纹、时限、当前版本以及 `zeroConfirm`、`unknownConfirm` 两个确认指纹。人工重新核对执行机主机、时钟、目录和作业目录后，只能显式执行以下命令，参数以当前输出为准：

```powershell
research-dispatch auto reconcile --topic solver --revision <revision> --job <job-id> --request <requestSha> --usage zero --confirm <zeroConfirm>
research-dispatch auto reconcile --topic solver --revision <revision> --job <job-id> --request <requestSha> --usage unknown --confirm <unknownConfirm>
```

- 确认指纹绑定课题、任务版本、作业号、步骤编号、请求摘要、截止时间和 `zero`/`unknown` 方式，任一变化都会返回 `EVIDENCE_CHANGED`；旧版本返回 `STALE_TASK`，作业或请求编号不符返回 `JOB_MISMATCH`。对账期间持有任务驱动互斥锁，驱动仍在运行时返回 `DRIVER_BUSY`，须等驱动停止后再核对。
- 对账只向执行端查询指定作业，不重新提交、不调用模型，也不会自动继续流程或恢复暂停。这是人工 CLI 路径，不在模型可调用的自动工具白名单内。
- 查到终态（`succeeded`、`failed`、`timeout` 或 `cancelled`）且作业号、课题号与有限 `elapsedMs` 匹配时，保存并校验真实回执，按正常结算记录实际消耗和结果；即使命令传入 `zero` 或 `unknown` 也不按人工方式结案，不产生人工记录或永久占用。结果异常、已有回执冲突或消耗不明会被拒绝。
- 未取得终态时，`zero` 仅适用于查询明确返回 `missing`，且未结算记录确证从未提交或首次直接提交即明确缺失、没有曾运行或回执未知的证据。成功时按零用量关闭待结算并保留核对记录，不写成功回执；查询报错、曾提交结果未知或证据被修改都会返回 `RECONCILE_UNSAFE`，不得按零用量关闭。
- 本次查询明确答复作业仍为 `running` 时，不论传入 `zero` 还是 `unknown`，都会以 `RECONCILE_UNSAFE` 拒绝人工结案：保留待结算作业、原始请求证据和预算预留，不写人工结案记录、不新建永久占用、不触发失败分支或另开作业，因此之后的真实终态仍可按原作业号结算。请等待作业结束或由驱动重新查询取得真实终态后再对账；本机驱动锁只能说明驱动进程是否运行，不能证明远端作业已结束。已运行但目前查询失联或状态未知，与本次查询明确返回 `running` 不同。
- 无法确证未提交、且本次查询未明确返回 `running` 时，只可人工核对后显式使用 `unknown` 保守结案（例如查询明确返回 `missing` 却无法证明未提交、查询报错或超时，或作业曾运行但当前失联/状态未知）：不写作零用量或成功回执，原预留的调用和 GPU 额度（如有）转入永久占用，继续计入剩余额度与 `auto verify` 核对，不会因关闭待结算而释放。
- 每次人工结案都会写入核对记录、原预留快照和事件说明，不自动派工。同一作业重复核对且请求、方式、确认一致时幂等返回，不再次查询；已按其他方式结案或已按真实回执结算的作业返回 `ALREADY_SETTLED`，禁止二次结算或重复占用。不要手动编辑 `state.json`、删除 `pending` 或占用记录。

### 人工裁决

先用 `auto report` 审阅实测结果，以 `auto status --json` 查看当前版本和候选的 `evidenceSha`。若证据或任务版本变化先重新核对。人亲自执行对应操作，下面只展示语法。

```powershell
research-dispatch auto decide <go|revise|kill> --topic solver --idea <id> --revision <revision> --confirm <evidenceSha> --note "裁决依据"
```

GO 仅对已复验达标的当前候选开放，生成 `runs/auto/solver/handoff/`。在该目录运行 `node replay.mjs` 会重新计算既有原始结果，不会重训或申请 GPU。`auto export --topic solver` 可补齐缺失的导出文件，不覆盖内容不同的文件。REVISE、KILL 分别保存修订理由或人工否决，不启动新任务。正式研究契约草稿在 `handoff/contract-draft.md`，须另行确认、填写正式预算与数值信号、核对签字、按项目规程冻结并提交后才能启动正式实验。

## 指标、证据与失败保护

- `pilot-stats A.jsonl B.jsonl` 处理 0–1 比例。2σ 表示差异大小，正负方向另列。使用合规过滤时必须提供 `--compliant-field`。多次采样按题簇聚合。独立组数不足、噪声无法估计、相对差分母为零时显示证据不足。
- 有量纲时使用 `research-dispatch pilot-stats A.jsonl B.jsonl --metric dispatch/metric-latency.example.json --json`。见[耗时与误差示例](../examples/metric-latency.json)。两臂每行含同一 `id`、主读数和约束字段。同题重复采样须有独立 `rollout`。`goal` 取 min 或 max，`threshold` 为最低改善量，`change` 取 absolute、relative 或 pp。确定性用 deterministic，随机比较用 paired。约束通过 reduce 汇总为 max、min 或 mean，应用 <= 或 >=。合规过滤在指标里声明 `compliantField` 和 `minCoverage`。
- 运行方案由独立方法程序与固定评分器构成。解释器加 entry 在镜像内执行。方法从 stdin 获取 JSON 工况并逐行返回含 id、prediction 的 JSON。评分器从 stdin 获取 condition 和 predictions，逐行输出带主读数和约束的记录。方法文件在 `/rd/work`，代码快照在 `/rd/repo`，只读数据在 `/rd/data`，临时文件只写 `/tmp`。不要将原始样本标签、私有权重、密钥交给模型。初验与复验使用同一方法、评分器和先验方案，不得把已有数据再算一遍当成复验。
- 项目内 `runs/auto/<topic>/state.json` 保存带版本的任务、预留、回执索引与历史。`operations/` 保存有大小限制的请求及结果。`ideas/<topic>/` 保存工单和评审。`papers/cards/auto-<topic>/` 和 `papers/novelty/<topic>/` 保存调研与查新。`baselines/auto-*/` 保存复现证据。权重和大文件留在执行端。
- `auto verify` 会核对基线、来源快照、查新回执、代码改动、独立工况、作业与用量，并从三臂 JSONL 重新计算主读数、辅助判据和消融。若依据改变，不接受旧决定。不能从旧承诺推导授权。旧项目回退时先暂停、保存轻量证据、核对在途作业，保留原始状态和用户文件。手动入口可继续处理旧工单，切勿在自动课题上重复派工。

详细 JSON、计量方式、旧版记录和升级注意事项见[验证规范与升级说明](VALIDATION.md)。

## 开发者验收

```powershell
npm run build:client
npm run check:client-build
npm test
npm run test:auto
```

常规自动任务套件使用临时用户目录、固定模型回复和本地独立程序。浏览器套件需要本机 Puppeteer 和 Edge/Chromium，缺失时会报告跳过。可单独设置 `RD_TEST_IMAGE` 为**已有** Python 3 Linux 镜像的完整摘要，再执行 `npm run test:cpu`。该专项不拉取镜像，不需要 SSH、GPU 或收费后端。隔离宿主操作流程见项目验收记录。
