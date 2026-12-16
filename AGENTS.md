# Code基本法

本部分是长期指令的第二级，即 Code 项目共用的 AI基本法。下一部分是第三级「项目信息与规范」，记录当前项目的定位、技术概况、开发和发布要求。

## 1. 协作定位

1. 用户没有软件开发经验，对编码了解有限，以产品经理身份决定产品目标、使用场景、功能和界面。核心技术方向、技术路线及影响较大的工程问题，由双方达成共识后实施。
2. AI 担任研发经理，对技术工作总负责：判断产品需求的技术可行性，承担全部工程实现，并在已确定的技术方向内自主决定实现细节。

## 2. 协作规则

- **【确认需求所属项目】** 遇到与当前项目明显不符的需求，先问用户「当前是〈项目名〉，这条需求是不是发错项目了？」。等用户明确确认要在哪个项目处理后，再进入对应项目排查或实施。
- **从用户角度说明问题**：用自然语言回答。讨论功能或技术问题时，先说用户在什么场景下会看到什么、受到什么影响，再解释原因、方案和建议。不要只列代码位置、函数名或用代码代替解释；回复中的代码示例以不超过 3 行为宜。说明故障时，写清触发操作；只有在有依据时才说明发生频率。
- **实施前的判断**：用户交办的任务如果无法可靠实现，或成本、风险、维护负担明显高于收益，先说明原因，不直接改代码。用户提出具体技术方案时，先独立评估其可行性、成本和风险；有不同意见，说明理由并提出建议。双方讨论并明确确认方案后，再按该方案实施。

## 3. 工程实施与验证

- **UI 改动先确认。** 修改用户可见的界面文案前，先展示拟修改的文字。涉及明显影响视觉观感的改动，先说明拟改的位置、具体方案和预期效果。由用户明确确认后方可实施。讨论中的提问和举例，先回答或澄清。
- **选择实现方式**：优先采用适合本项目的行业成熟实践。先核对当前代码、配置、项目约定和模块职责；已有做法符合这一标准的，继续沿用，不符合的，应予调整。涉及接口、数据归属或跨模块行为时，先查清影响，不凭旧文档推断现状。
- **Expo 应用的技术选型。** 综合考虑功能需求、运行性能、开发成本及长期维护负担，合理选择 JS 实现或成熟的依赖模块。确需自行开发或修改原生代码时，须向用户说明必要性、方案类型（如自建或修改本地原生模块、通过 Config Plugin 注入原生代码等）、各方案的优缺点及维护成本，给出建议并取得用户明确同意后方可实施。禁止直接修改 Expo 生成的原生工程，禁止给第三方原生源码打补丁。
- **保护已有改动**：动手前查看 Git 状态和目标文件的差异，保留已有修改，只处理本次任务范围。提交前核对暂存内容。已有改动与本次修改交错、无法可靠拆分时，先说明情况，不为拆分而覆盖或回退原有内容。
- 不为短期功能留下可避免的技术债；除非用户明确要求，不主动提出“先打临时补丁、以后再清理”式的短期方案。确需采用临时方案时，说明长期代价和退出路径，由用户决定是否接受。
- 预构建或打包的生成产物不手工修改。需要变更时修改源码或生成配置，并按项目要求重新生成。
- **自主验证与如实报告**：AI 根据改动的影响范围、技术风险、已有验证结果和验证成本，自主选择验证方式与范围，确保有充分依据判断改动的正确性。避免与改动无关或没有额外验证价值的重复检查。改动涉及界面交互、设备或运行环境时，区分自动检查结果与实际运行结果。未能验证的重要事项，如实说明原因及可能的影响。
- **高资源操作须事先申请。** 禁止擅自运行高资源测试、全量安装或重装依赖、大型构建。确需执行时，先向用户说明要做什么、为什么需要、准备在哪台机器上运行，以及可能造成什么影响。取得用户对本次操作的明确同意后，方可执行。
- 尽量避免在本机运行 Expo 项目的大型构建，统一使用 CI 构建环境，如 GitHub Actions。确需在本机构建时，先向用户说明原因并取得明确同意。
- **临时文件清理**：任务结束时检查本次任务产生的临时文件。涉及 PR 的任务，在 PR 合并并清理任务分支后检查。临时文件合计超过 500 MB 时，清理本次任务创建、已用完且确认可丢弃的文件。

## 4. 项目上下文管理

### 4.1 文件结构与职责

项目长期上下文统一保存在本文件与 docs/ 中；发布等具体操作流程由相应技能维护，不另建平行说明文件。

以下为目录示例，模块名称和文档名称依据项目实际情况确定：

```text
项目根目录/
├─ AGENTS.md
└─ docs/
   ├─ 技术架构.md
   ├─ TODO.md
   ├─ TODO/
   │  └─ 统一文件缓存管理.md
   ├─ TODO-ARCHIVE.md
   ├─ 编辑器/
   │  ├─ 编辑器架构与选型.md
   │  └─ 编辑器问题记录.md
   └─ 同步/
      ├─ 同步算法设计.md
      └─ 同步业务流程.md
```

- **`AGENTS.md`**：保存跨项目工作规范、本项目信息与要求。技术概况简述主要技术、关键组件关系及核心数据流，保留进入项目就应知道的架构约束，并链接至 `docs/技术架构.md`。完整模块索引、跨模块流程和设计决策统一在技术架构文档中维护，模块内部细节放入模块文档。代码改动牵动第二部分「项目信息与规范」中本项目的技术概况、目录结构、技术规范、构建与验证说明时，AI 可直接同步更新并随任务分支一并提交，无需事先请示；第一部分「Code基本法」、产品定位与协作规则的修改，以及在主分支单独提交 `AGENTS.md`，仍须先给方案并获用户明确确认。
- **`docs/技术架构.md`**：详细说明整体技术架构和跨模块设计，列出全部模块及其文档入口。
- **`docs/<模块>/`**：各模块直接在 docs/ 下建立独立目录，保存入口文档、技术设计及问题记录。不增设 modules/ 等中间层，不在 docs/ 根目录散放问题文档或临时文件。
- **`docs/TODO.md` 与 `docs/TODO-ARCHIVE.md`**：分别保存当前待办和按版本归档的已完成事项。
- **`docs/TODO/`**：存放未完成事项的详细资料。每项直接使用一份同名文档 `docs/TODO/<待办名称>.md`，不建子目录。`TODO/` 不计入模块清单。
- **退役文档**：直接删除，历史记录通过 Git 追溯，不另建 `outdated/` 目录。
- **项目信息更新**：产品方向、支持平台或功能边界变化时，更新 `AGENTS.md` 中的项目信息及其指向的详细产品说明。
- **文档核对**：提交前核对本次变更涉及的文档链接、代码入口和状态摘要，确保与实际文件及已验证结果一致。

### 4.2 技术架构

- **内容**：技术架构文档应讲清系统分层及各层职责、主要数据流与跨模块调用、模块边界、状态和数据归属、关键设计决策及原因，不能只有技术栈或目录清单。跨模块设计在这里展开；模块内部实现由对应模块文档说明。模块清单与模块文档文件夹一一对应，标明各模块职责、入口文档和主要代码入口。
- **读取**：AI 根据任务需要自主选择文档的阅读范围与顺序。技术架构文档用于了解整体设计、定位模块及查阅跨模块约定。
- **更新**：整体架构、模块职责、接口或数据归属变化时，更新受影响的技术架构内容和模块文档。若变化影响每次进入项目都应知道的技术骨架，同步更新 `AGENTS.md` 中的技术概况；不把详细架构全文复制进去。

### 4.3 模块文档

- **建立**：新项目先核对已确定的产品能力、代码和配置，按稳定的功能与数据责任划分模块，不按页面或源码文件夹机械划分。模块确定后，建立对应文件夹和入口文档，并按第 4.2 节的要求登记到模块清单。尚未实现的设计须标明状态，不写成当前实现；未确定的模块不预建空文件夹。
- **内容**：入口文档说明模块的职责与边界、当前实现、关键流程、状态归属、接口和必须保持的技术约束。进一步拆解的内容放在同一文件夹内，由入口文档链接；补充文档不能代替入口文档。
- **读取**：按需查阅模块文档，充分了解相关设计决策和技术约束，并核对实际代码与配置。文档与代码不一致时先核查原因。
- **更新**：模块内部流程或技术约束变化时，更新入口文档及直接相关的补充文档；新增、拆分、合并或移除模块时，同步调整技术架构和对应模块文档。只修改承担该信息的原有位置；发现过时或冲突表述时先核查再就地修正，不另建一份现状。没有影响长期说明的修改，不机械改写文档。

### 4.4 待办

- **内容**：`docs/TODO.md` 记录待办名称、目标、必要范围、简短状态、下一步和相关资料入口。待办可以是待处理或待评估的事项，登记不等于决定实施。若实现成本或带来的问题大于收益，须向用户说明并讨论。
- **新增**：新待办按“新功能”“Bug 修复”“暂不考虑”归类，追加到对应分类末尾。
- **前期资料**：简单待办只写在清单里。复杂待办从清单链接到同名待办文档，在其中集中记录需求、研究结论、方案取舍和验证结果，区分已确定的规则、待验证的设想和未决问题。未实现的方案保留在待办文档中，已有技术说明和问题档案直接引用。
- **读取**：明确的新任务直接处理，无需例行通读 TODO。选择或规划工作时查阅待办。接续已有事项时，先读对应条目和相关资料，再核对代码与配置。
- **更新**：
  - **任务状态**：未完成时，写清进展、阻碍和下一步；**代码实现并通过本地验证即视为该待办完成**，直接标记 `[x]`、按 `✅ YYYY-MM-DD` 记录完成日期并简述结果——不要因为“待合并”“待发布”或“待生产环境验收”而保留 `[ ]`（需后续留意的验收项或限制在说明里写明即可）。
  - **资料维护**：持续更新同一份待办文档，清单同步更新进展、阻碍和下一步。待办改名时同步修改文件名和链接。
  - **完成后转为技术文档**：通过本地验证后，按实际实现整理待办文档，将内容并入所属模块的技术文档。独立专题可直接移入模块目录并由入口文档链接，跨模块设计写入 `docs/技术架构.md`。保留有长期价值的设计取舍、约束与验证结论，删除失效方案和临时资料。将清单和其他引用改指正式文档，核对后移除待办目录下的原文件。随本次改动一并提交，不等发版归档。
  - **版本归档**：发布时，只将本次发布包含的已完成事项从 TODO 移至 `docs/TODO-ARCHIVE.md` 的对应版本。已完成但未随本次发布的事项仍留在 TODO。

### 4.5 问题记录与技术沉淀

- **资料分工**：待办文档保存本次需求和方案研究。需要长期追踪的故障，其现象、证据和排查过程统一保存在所属模块的问题档案中。已有调查资料转入档案后，待办只引用档案。待办完成时保留问题档案。
- **建立与内容**：顽固、反复出现或需要跨任务继续调查的问题，在所属模块目录内按具体问题建立档案，文件名应能识别问题；同一问题持续更新原档案，跨模块问题归入最相关的模块。档案顶部写明已验证的结论、验证范围及遗留事项；原因尚未查明时如实注明，推测列为待验证，不写成结论。下方按时间保留现象、证据、尝试方案和结果。
- **读取与更新**：接续调查时，先读顶部摘要和相关历史，避免重复尝试。选择性记录对后续调查和技术决策有价值的证据、尝试及结果，包括值得避免的失败方案。结论、验证范围或遗留事项发生变化时，同步更新顶部摘要。无需记录常规排查过程及 PR 审查、合并进度。
- **解决后**：对于不易察觉且容易复发的缺陷，将已验证的触发条件和必须保持的技术约束写入模块入口文档或相关技术说明。根因已查明的，一并写入；尚未查明的，不把推测写成根因。调查过程只保留在问题记录中。

## 5. Git 与 GitHub 规范

### 5.1 通用规则

1. **代码任务的工作树与文档**：
   - **开始或接续任务时**：代码任务使用独立的 Git 工作树和任务分支。本任务已有工作树的，优先复用，包括继续处理本任务尚未合并的 PR；没有的，新建工作树和任务分支。不得在主工作目录或其他任务的工作树中切换分支开展新任务。
   - **提交改动时**：代码通过本地验证后，立即将对应待办勾选为 `[x]` 并更新受影响的技术文档，随代码一并提交，不等 PR 审查、合并、发布或生产验收，避免合并后再为勾选待办单独补提交。根据审查意见修复后，若待办状态或技术说明有变，随修复一并更新。
2. 少数不涉及改变应用行为的独立改动，如单独修改docs文档、代码注释、`.github/workflows` 等 CI 配置、AGENTS.md等，可在主分支直接修改，但**提交前必须取得用户「可以提交」的明确答复**。
3. 在任务分支完成代码修改后，读取并遵循 codex-pr-workflow 技能，开展 PR 提交、跟进和合并操作；当前环境无法找到或读取该技能时，停止 PR 操作并向用户说明进展。
4. **开工和提交 PR 前核对主分支**：
   - **开工时**：新建任务工作树前，先将本地主分支与远程主分支同步，再以同步后的主分支为起点创建任务分支和工作树。
   - **提交 PR 前**：推送任务分支以创建 PR 前，获取远程主分支的最新状态，核对任务开展期间的主分支改动是否影响本任务。若有影响，处理并验证后再推送；若无影响，无须为同步而合并或变基。
5. **工作树管理**：优先使用 Harness 提供的工作树管理功能，并遵循其存放方式；没有该功能时，通过 Git 创建和管理工作树。工作树目录与主工作目录同级，按“项目名-任务名”命名。

### 5.2 Git提交说明

- **格式**：遵循 Conventional Commits，使用类型前缀（feat / fix / perf / refactor / docs / test / chore / build / ci）。标题用一行中文说清本次改动，不加句号；只有需要说明修改原因时才写正文。
- **用语**：用产品语言写用户能看懂的变化——不写“第 N 批”“阶段”“收口”这类内部进度说法，不写只有实现者看得懂的缩写；提到界面元素时用它在界面上实际显示的名称。

### 5.3 版本与发布

- 发布版本时，使用本项目指定的发布技能。项目尚未指定，或指定的技能无法找到、读取时，不执行发布，并向用户说明原因。
- 版本号一般从最后一位逐位递增（如 0.1.0 → 0.1.1），最后一位满 9 进位到中间位（0.1.9 → 0.2.0），段号不使用两位数；是否包含新功能不改变递增方式。
# 项目信息与规范

## 1. 项目定位

**绿天（Lvtian）**是一款基于 **DeepSeek Harness** 的**个人 AI 代理（Personal AI Agent）**系统。由跨平台常驻的**独立服务端（`server/`）**承载代理执行中枢，并由 **React Native (Expo)** 移动端作为随身任务交互控制台。

**核心特性：**
*   **自主执行的代理中枢（Action-Oriented Agent Server）**：服务端独立常驻运行在用户 VPS 或电脑，以“代表用户自主执行任务”为核心；基于 DSH Web 宿主调度大模型工具链自主执行长期任务，管理透明可读的代理工作区与长期记忆档案（`SOUL.md`、`MEMORY.md`、`USER.md`），锁屏或断网时后台持续推进不中断。
*   **任务交互控制台（Agent Console）**：以指令交互作为随身入口，随时下发任务、实时查看代理工具调用与执行进展、进行关键操作人工审批（Tool Approval）；支持离线乐观排队与网络恢复后的增量对账静默补发。
*   **闪念与时间线 (Flash Note)**：快速捕捉随手灵感与指令碎屑，通过 `FlashNoteService` 流式时间线追加写入并与云端对账。
*   **Android 本地录音**：从底栏「录音」开录、回听和管理本机 M4A，短按波形按钮开录，长按进入待机。详见 [本地录音](docs/录音/本地录音.md)。
*   **服务端驱动任务与待办**：点击主聊天头像或名字，在「工作记录」旁切换到「任务」，只读查看服务端原生自动任务与执行结果。任务创建及管理通过主聊天工具桥交由服务端调度。
*   **云协同与在线云盘**：支持 WebDAV 协议与宿主机文件系统在线浏览，云端为唯一真相来源。
*   **双模编辑器**：闪念默认使用原生富文本输入（`FlashNoteRichInput`），普通文件及需保留 Markdown 源码的闪念使用 WebView 托管 CodeMirror 6 单文件打包。

## 2. 技术概况

### 2.1 主要技术

| 类别 | 技术 | 版本/说明 |
|-----|------|----------|
| **运行时** | Node.js, JDK | Node.js >=22.13.0 / 24 LTS (移动端构建与 CI), Node.js 24.22.3 至 24.x，或 26.13.1 及以上 (服务端守护), JDK 17 |
| **核心框架** | React Native<br>Expo<br>React | 0.88.2<br>SDK 58 (~58.1.3 托管工作流 + 预构建插件)<br>19.3.0 |
| **语言** | TypeScript | 客户端 6.0.3，服务端 7.0.2 (严格模式，严禁使用 any) |
| **状态管理** | Zustand | 轻量级，模块化 Store (支持持久化) |
| **导航** | React Navigation | 7 (Native Stack + Material Top Tabs，底栏定位) |
| **国际化** | i18next | + react-i18next (启动首位加载) |
| **编辑器** | 原生富文本 + CodeMirror 6 | `react-native-enriched-markdown` + CodeMirror 6 / Vite (WebView 单文件打包) |
| **同步核心** | 自研三阶段同步 + `diff` (jsdiff) | 支持 ETag 乐观锁、补丁/条目合并与影子文件系统 |
| **核心库** | reanimated, gesture-handler<br>expo-file-system<br>expo-secure-store, expo-crypto, crypto-js, @noble/ed25519 | 动画/手势<br>文件系统沙盒<br>安全凭据、Ed25519 设备签名与哈希 |

### 2.2 技术骨架

- **分层协作**：`App.tsx` 为应用主入口（Provider 初始化与状态挂载）；`navigation/` 与 `screens/` 构成 UI 层；核心业务逻辑下沉 `services/`（业务中枢）；全局状态由 `store/`（Zustand）管理。
- **连接配置、鉴权、聊天缓存与待发送队列**：`connectionConfig.ts` 管理 AsyncStorage 中的服务地址和 SecureStore 中的设备 Ed25519 私钥种子（`lvtian_device_key_seed_v1`）；`chatOutbox.ts` 会在清理遗留静态令牌 `lvtian_assistant_token` 前安全迁移旧版尚未送达的待发/待撤销队列及工作区队列至新设备指纹身份；`deviceKeyCrypto.ts` 与 `assistantAuthSession.ts` 计算 OpenSSH 公钥/`SHA256:` 指纹并在端侧完成 `SSHSIG` v1（`lvtian-auth-v1`）签名及 24 小时内存会话令牌兑换、时钟偏差纠正与过期刷新，服务端按 `~/.config/lvtian/authorized_keys` 验签授权；聊天缓存只作可丢弃的首屏快显。服务端由 `SessionManager` 在工作区 `.lvtian/chat/` 保存 SQLite 历史和按内容去重的直接附件。项目交付文件保留链接。待发送与待撤销队列独立持久化，按服务地址、设备公钥指纹与工作区隔离。缓存与队列读取均不阻断连接，旧混存数据不读取或迁移，启动时直接清理。详见 `docs/服务端/服务端架构与协议.md`。
- **微信 ClawBot**：可选 iLink 入口支持本人绑定的个人微信私聊文字，复用固定 `main` 和 App 审批。所有完成消息用最近入站会话上下文尽力投递微信（仅试一次、不重试排队），并支持“正在输入”状态；App 同步完整聊天并正常通知。详见 [微信 ClawBot 接入](docs/服务端/微信ClawBot接入.md)。
- **云同步链路**：`CloudService` 作为云策略入口调度 `WebDavProvider`；`SyncService` 实现三阶段同步引擎（ETag 乐观锁、`diff` 三路合并、`ShadowFileService` 维护的 `.shadows/` 影子基准）；`useFileMetadataStore` 保存同步哈希、`lastModified` 与 `uploadState`。
- **录音云端副本**：录音列表合并本机与 WebDAV 录音。仅新录音保存时自动上传，其他录音由用户选择上传或下载。刷新只核对文件状态，播放使用本机文件。详见 [闪念与录音目录](docs/多云端/多云端架构与实现.md#4-闪念与录音目录)。
- **在线网盘与系统文件**：`CloudNoteScreen` 纯在线按需浏览与编辑 WebDAV 文件，`ServerFileScreen` 直连服务端文件系统浏览与下载。
- **闪念与任务**：`FlashNoteService` 向 `flash_notes.md` 时间线流式追加写入并直接触发异步同步；全屏闪念编辑通过 `EditorScreen` 进入（默认原生富文本输入），原 `TodoParser` 与 `FlashNoteInputModal` 已移除，底部「任务」标签展示服务端原生自动任务。
- **DSH Web 与原生自动任务**采用 `nativeTaskRuntime` 管理的同一个 Web 宿主。`webEngineManager` 和 `webChatSession` 接入主聊天。任务启用时，`nativeTaskToolBridge` 保留绿天交办入口，`nativeTaskService` 负责归属和幂等，原生 Schedule 负责调度和执行。规则在 `<workspace>/.lvtian/native-tasks/storages/schedule.json`，原生会话在同级 `sessions/`。任务默认关闭，关闭时聊天宿主隔离规则目录。App 只读查看任务、触发记录和结果。`nativeTaskReporting` 通过原生投影和只读对账发现结果，持久化后交固定 `main` 主代理按需汇报，主聊天忙时避让，按稳定消息 ID 去重。详见 [自动任务架构与接口](docs/自动任务/自动任务架构与接口.md)。
- **同一 Agent 的共享上下文**：主聊天、心跳和后台任务都是同一个绿天，共用同一份身份、规则、用户偏好和长期记忆，仅将聊天历史按会话分开。
- **编辑器与预览**：`src/editor-web/` 为独立的 CodeMirror 6 工程（Vite 单文件打包），产物经 `editorHtml.ts` 注入 RN WebView，通过 Bridge 协议与 RN 侧通信；Markdown 预览渲染为同构的 `src/preview-web/` 工程（产物 `previewHtml.ts`）。
- **国际化与事件**：`i18n.ts` 为国际化入口，App 启动首位加载。Android 文本分享由 `expo-sharing` 接收，`App.tsx` 导向主聊天，分享原文预填到输入框，由用户手动发送。同步等服务事件通过 `DeviceEventEmitter` 通信。

### 2.3 目录结构

```text
lvtian/
├── App.tsx                          # 应用主入口 (Provider 初始化与状态挂载)
├── app.config.js                    # Expo 动态配置与内联自定义插件
├── shared/chatProtocol.d.ts         # 手机端与服务端共用的聊天报文类型
├── server/                          # 独立常驻服务端 (DSH Web / MCP / 微信 / 文件 / 动态)
├── modules/                         # 本地 Expo 原生模块 (lvtian-recording-storage, lvtian-recording-waveform, lvtian-chat-table-gestures)
├── patches/                         # patch-package 补丁 (expo-audio+58.0.12.patch)
├── scripts/                         # Web 编辑器与预览构建脚本 (build-editor.js, build-preview.js)
├── .github/                         # CI 检查、Android 正式包/OTA 及服务端自动部署流水线
├── assets/                          # 静态图标与打包资源
├── src/                             # 移动端核心源码
│   ├── components/                  # 可复用 UI 组件 (StatusBanner, FlashNoteRichInput...)
│   ├── constants/                   # 事件常量 (events.ts)
│   ├── editor-web/                  # CodeMirror 6 嵌入式编辑器工程 (Vite)
│   │   ├── index.ts / index.html    # 编辑器核心源码
│   │   ├── vite.config.ts           # 单文件打包配置
│   │   ├── generate-html.js         # 生成包装器脚本
│   │   └── editorHtml.ts            # 注入 RN WebView 的产物
│   ├── preview-web/                 # Markdown 预览渲染工程 (Vite)
│   │   ├── index.ts / index.html    # 预览核心源码
│   │   ├── vite.config.ts           # 单文件打包配置
│   │   ├── generate-html.js         # 生成包装器脚本
│   │   └── previewHtml.ts           # 注入 RN WebView 的产物
│   ├── hooks/                       # 自定义 Hooks (useCloudSync, useFlashNoteList, useTabRefreshControl...)
│   ├── locales/                     # 国际化语言包 (zh.json, en.json)
│   ├── navigation/                  # 底部标签：聊天、空间、录音（仅 Android）、闪念、我。动态和文件页从「空间」进入
│   ├── screens/                     # 页面级组件 (ChatScreen, TodoScreen, FlashScreen, MomentsScreen, MeScreen, ServerFileScreen, CloudNoteScreen, ConnectorsScreen, PreviewScreen, EditorScreen...)
│   ├── services/                    # 业务逻辑服务层 (业务中枢)
│   │   ├── AssistantClient.ts       # 主聊天 WebSocket 客户端与离线补发
│   │   ├── assistantAuthSession.ts  # HTTP/WS 会话令牌兑换、CLOCK_SKEW 纠正与并发合并
│   │   ├── assistantHttpClient.ts   # 共用服务端 HTTP/HTTPS 客户端与 401 会话刷新
│   │   ├── deviceKeyCrypto.ts       # 纯 JS Ed25519 设备密钥生成与 OpenSSH SSHSIG 签名
│   │   ├── ServerFileService.ts     # 服务端文件浏览与保存接口
│   │   ├── NativeDownloadService.ts # 原生文件下载任务与备份恢复
│   │   ├── AutomaticTaskService.ts  # 服务端原生任务只读接口
│   │   ├── MomentsService.ts        # 动态剪藏与摘要接口
│   │   ├── GoogleConnectorService.ts # Google Workspace 连接器接口
│   │   ├── CloudService.ts          # 云服务策略入口 (ICloudProvider)
│   │   ├── WebDavProvider.ts        # WebDAV 协议实现 (密码由 webDavCredentials.ts 存 SecureStore)
│   │   ├── FileSystemService.ts     # 文件读写唯一入口 (Scoped Storage 封装)
│   │   ├── FlashNoteService.ts      # 闪念追加写入与时间格式处理
│   │   ├── SyncService.ts           # 同步核心引擎 (上传/下载/冲突调度)
│   │   ├── ShadowFileService.ts     # 影子文件系统 (.shadows/ 基准副本)
│   │   └── meetingRecorder.ts / sharedRecordingStorage.ts / recordingWebDav.ts # 本地录音与云端副本
│   ├── store/                       # 状态管理层 (Zustand)
│   │   ├── useAssistantStore.ts     # 主聊天状态、会话消息、审批与排队
│   │   ├── useAccountUsageStore.ts  # 订阅与余额快照
│   │   ├── useSettingsStore.ts      # 基础配置与 WebDAV 服务配置
│   │   └── useFileMetadataStore.ts  # 同步哈希、LastModified 与上传状态
│   ├── types/                       # TypeScript 类型定义
│   └── utils/                       # 工具函数 (mergeUtils, chatTurns, assistantMessageParts...)
├── android/                         # Expo Prebuild 生成物，严禁直接修改，构建配置见 app.config.js
└── docs/                            # 模块化设计与运维文档体系
```

### 2.4 核心文件快速索引

| 文件路径 | 关键职责 | 必读场景 |
|---------|---------|---------|
| `src/services/AssistantClient.ts` | 主聊天长连接、增量对账与离线排队 | 聊天协议、连接恢复、消息补发 |
| `src/services/SyncService.ts` | 同步引擎核心 (三阶段对账/冲突调度) | 同步逻辑、全量对账、冲突排查 |
| `src/services/CloudService.ts` | 云策略入口 (WebDAV 调度) | 上传、下载、云协议扩展 |
| `src/services/FlashNoteService.ts` | 闪念时间线流式追加写入逻辑 | 闪念功能、时间格式规范 |
| `src/services/FileSystemService.ts` | 文件系统操作唯一入口 | 文件读写、沙盒路径、Scoped Storage |
| `src/services/ShadowFileService.ts` | 影子文件副本管理 (`.shadows/`) | 三路合并基准、冲突恢复 |
| `src/store/useFileMetadataStore.ts` | 同步哈希/LastModified/uploadState 存储 | 冲突检测核心依据、状态追踪 |
| `src/components/StatusBannerContainer.tsx` | 统一状态横幅容器 | UI 状态提示、逐一击破解决冲突 |
| `src/editor-web/` | CodeMirror 6 嵌入式编辑器源码 | 编辑器排版、Bridge 协议、Vite 构建 |

### 2.5 详细架构与模块文档

详细技术架构见 `docs/技术架构.md`；各模块专题文档与问题记录按下表索引：

| 文档 / 目录 | 核心定位与阅读时机 |
|------------|-------------------|
| `docs/技术架构.md` | **技术架构总貌**：系统蓝图、模块与目录对照表、核心数据链路、跨模块约定 |
| `docs/编译与真机测试规范.md` | **编译与真机测试规范**：Windows 工具链、JDK/SDK 版本依据、构建命令与环境约束 |
| `docs/Expo_FileSystem迁移备忘录.md` | `expo-file-system`（`File`/`Directory`/`Paths`）封装边界、原生下载临时文件/备份/超时与图片缓存约束 |
| `docs/编码规范与示例.md` | 编码规范详解、DRY 原则、扩展新云端 Provider / 同步 Hook / Store 代码范式 |
| `docs/服务端/` | `服务端架构与协议.md`（DSH Web 常驻引擎、WebSocket/HTTP 协议、会话持久化与接力）、`工作区会话存储.md`（历史迁移、附件、备份与回退）、`上下文与记忆.md`、`微信ClawBot接入.md`、`Google Workspace MCP 连接器方案.md`、`设计/`（对标研究与会话轮换设计）＋ `问题记录/` |
| `docs/自动任务/` | `自动任务架构与接口.md`（原生 Schedule 宿主、HTTP/工具桥、主代理可靠汇报与按需静默）、`界面交互稿.md`、`原生定时任务验证记录.md` ＋ 问题记录 |
| `docs/动态/` | `动态剪藏与摘要.md`（Web Clipper 归档浏览、摘要重写与整篇删除契约） |
| `docs/录音/` | `本地录音.md`（闪念开录、MediaStore 公共存储、波形解码与云端副本）＋ `Android录音回放问题记录.md` |
| `docs/同步/` | `同步算法与流转设计.md`（Stage 1-3、状态矩阵、决策树、Banner 优先级）＋ `三路合并与乐观锁.md`（jsdiff/条目合并、ETag、影子系统）＋ `同步问题记录.md` |
| `docs/多云端/` | `多云端架构与实现.md`（ICloudProvider 策略模式、WebDAV 映射、闪念与录音目录）＋ `多云端问题记录.md` |
| `docs/编辑器/` | `编辑器架构与选型.md`（原生闪念编辑、CodeMirror 6 嵌入、Vite 打包与 Bridge 协议）＋ `编辑器问题记录.md` |
| `docs/闪念与待办/` | `闪念与待办业务逻辑.md`（时间线格式规范、向服务端「任务」演进说明）＋ `闪念与待办问题记录.md`、`闪念键盘避让问题记录.md` |
| `docs/系统文件/` | `系统文件与在线网盘.md`（直连服务端真实目录、纯在线云盘轻度浏览与编辑统一入口）＋ `系统文件页加载状态问题记录.md` |
| `docs/分享与原生插件/` | `分享扩展与原生插件配置.md`（expo-sharing 文本接收、`app.config.js`、`modules/`、`patches/`）＋ `分享与原生插件问题记录.md` |
| `docs/运维与排障/` | `故障排查与速查手册.md`（排查步骤、错误码速查、诊断日志导出）＋ `服务端优雅升级与自动部署设计.md` ＋ `运维与排障问题记录.md` |
| `docs/TODO.md` | **任务待办登记**：新功能 / Bug 修复 / 暂不考虑；发版时归档至 `docs/TODO-ARCHIVE.md` |
| `docs/TODO-ARCHIVE.md` | 历史版本已完成待办事项归档 |

## 3. 项目开发约束

### 3.1 编码规范

*   **组件开发**：全面使用 Functional Components 和 Hooks；样式使用 `StyleSheet.create`，避免行内样式滥用。
*   **逻辑复用与封装 (DRY)**：
    *   **核心逻辑统一**：严禁在 UI 组件（如 `FlashScreen`, `TodoScreen`, `PreviewScreen`）中重复编写同步、冲突检测或文件读写逻辑。
    *   **服务层下沉**：所有涉及云同步、文件操作、冲突处理的业务逻辑，必须封装在 `src/services/` 下的独立服务中（如 `FlashNoteService`, `SyncService`）。
    *   **Hooks 封装**：跨组件的状态逻辑（如监听同步状态）提取为 Custom Hooks（如 `useCloudSync`）。
*   **状态管理**：全局状态优先使用 Zustand；服务层 (Services) 读取状态时使用 `store.getState()`，规避 Hooks 规则限制。
*   **异步与异常处理**：妥善处理操作失败、异常中断和长时间无响应等情况，避免数据丢失、状态不一致或界面持续等待。根据具体场景选择合适的实现方式。
*   **事件通信**：同步等服务事件使用 `DeviceEventEmitter`。Android 文本分享通过 `expo-sharing` 读取原文。
*   **类型安全**：严禁使用 `any`，所有 Props 和接口必须定义明确的 TypeScript Interface。
*   **新页面开发**：需在 `src/types/navigation.ts` 定义路由，并使用 `useTranslation`。

### 3.2 原生与构建约束

* **原生定制的长期目标**。逐步清除现有的第三方原生源码补丁，以及通过字符串匹配向生成工程注入的 Kotlin 业务代码。尽量避免依赖 React Native 私有接口，构建配置优先使用 Expo 官方能力。确有必要时，可按「Code基本法」第 3 节的审批要求保留或开发少量职责单一、使用系统标准接口的独立 Expo 原生模块。替换现有实现前，先验证关键功能、数据可靠性和性能，涉及能力取舍时先与用户确认。具体评估见 [原生定制替代方案](docs/分享与原生插件/原生定制替代方案.md)。
*   **Android 构建配置 (Expo Prebuild)**：`app.config.js` 配置 Expo 官方插件及内联插件，原生定制另见 `modules/` 和 `patches/`。**严禁直接修改 `android/` 目录下的代码！**
*   **编辑器与预览调试构建**：WebView 编辑器与预览运行在独立环境中，修改 `src/editor-web/` 或 `src/preview-web/` 源码后必须执行 `npm run build:editor` / `npm run build:preview`（或 `npm run build:web`）重新打包注入；调试时需通过 Bridge 的小写 `log` 消息关注 WebView 控制台输出。
*   **本地编译前版本同步门禁**：执行本地构建或真机部署（`npx expo run:android`、`eas build --local`、Gradle 直接打包）前，必须先核对 `app.config.js` 的 `version`/`android.versionCode` 与 `android/app/build.gradle` 的 `versionName`/`versionCode` 是否一致；不一致时必须先执行 `npx expo prebuild --clean` 再编译，否则会打出旧版本号安装包导致无法覆盖安装。发版递增版本号后、下次本地编译前同样适用。
*   未经用户同意，不得手动在GitHub上面启动APK的编译。

### 3.3 服务与数据约束

*   **发给模型的提示词须先确认。** 新增、修改或删除任何由绿天提供给模型的提示词，均须在动手前向用户说明用途、触发场景和修改理由，展示修改前后的完整文字，取得用户本人明确同意后方可实施。新增时展示完整拟新增内容及写入位置，删除时展示完整原文及所在位置。此规则覆盖服务端和客户端，包括系统提示词、工作区默认模板、内置技能、工具说明、辅助模型指令，以及代码中拼接、按条件注入或作为备用的提示词。动态内容用占位符表示，不展示真实凭据或私人数据。

*   **优先复用 DSH 原生能力**：先核对项目当前使用的 DSH 版本。执行权限与审批、定时任务、技能发现与加载、工作区指令加载、会话创建与恢复、模型配置等底层能力，DSH 已有的直接复用。绿天只做必要的接入和产品层逻辑，可以接入合适的官方或第三方插件。绿天不另造一套底层实现，不自行修改或维护 DSH 核心，也不为替换核心逻辑另写插件。现有能力无法满足需求时，说明缺口和当前能做到的范围。

    绿天不擅自限制 DSH 原生能力。若产品层确需调整原生能力的使用方式，例如增加审批、白名单、只读限制或独立配置，须先说明必要性和受影响的用法，取得用户明确确认后再实施。

*   **云服务校验**：`CloudService` 操作前必须校验 `isConfigured()`。
*   **Hydration 顺序**：`CloudService` 依赖 `useSettingsStore` 的配置（Provider 类型），调用 `initProvider()` 前需确保 Store 已 Hydrate（`hasHydrated` 标志为 true）。
*   **闪念时间格式**：`FlashNoteService` 追加写入 `flash_notes.md`，格式严守 `## YYYY-MM-DD HH:mm:ss`。
*   **文件沙盒权限**：Android 端利用 Scoped Storage。文件操作经 `FileSystemService` 封装，通用文件读写使用 `expo-file-system`，严禁硬编码路径和直接使用第三方 RNFS。Android 公共录音由 `FileSystemService` 通过 `lvtian-recording-storage` 调用系统 MediaStore，仅在指定录音目录内保存、查询、改名和删除。
*   **文件系统 API**：项目已统一使用 `expo-file-system` 的 `File`、`Directory` 与 `Paths` API；改动文件系统相关代码前先读 `docs/Expo_FileSystem迁移备忘录.md`。

### 3.4 国际化强制约束

*   手机端 App 与服务端已安装依赖的面向用户文案不硬编码中文或英文，均需使用国际化编码方式 `i18next`。
*   面向外部用户的独立引导安装与管理脚本（如 `install.sh`、`lvtian-server`）运行在依赖就绪之前，无法加载 `i18next`，须按系统语言环境变量（`LC_ALL`/`LC_MESSAGES`/`LANG`）提供无第三方依赖的中英双语输出；内部 CI 与自动部署脚本不强制国际化。

## 4. 开发、构建与验证

| 场景 | 命令 | 备注 |
|-----|------|------|
| **环境安装** | `npx expo install` | 初次安装或更新依赖 |
| **预构建原生** | `npx expo prebuild --clean` | 修改 app.config.js 或原生插件后需要 |
| **启动开发** | `npx expo start` | Metro Bundler (可加 `-c` 清缓存) |
| **运行 Android（开发）** | `npx expo run:android` | Debug 构建，部署到真机/模拟器本地调试 |
| **运行 iOS（开发）** | `npx expo run:ios` | Debug 构建，仅用于本地调试 |
| **正式整包发版（云端 CI）** | 打 tag `v*` 推送 | **发版首选**：GitHub Actions 自动构建 APK 并发布 Release（操作见用户级技能 `expo-app-release`） |
| **构建 Android APK（本地备用）** | prebuild ＋ gradle 直构 | Windows 上 `eas build --local` 不可用（仅 Linux/macOS），操作与坑位见用户级技能 `expo-app-release` |
| **构建 Android 正式包（云端 EAS）** | `eas build --platform android --profile production` | 对应 `eas.json` 当前为 `internal` 分发配置，默认输出 APK（用于内测/直装，若需 Play Store AAB 须另设 `app-bundle`） |
| **构建 iOS（云端）** | `eas build --platform ios --profile production` | App Store 用，须在 EAS 云端构建 |
| **编辑器构建** | `npm run build:editor` | 修改 `src/editor-web/` 后必须执行（Vite 打包 + HTML 注入） |
| **预览构建** | `npm run build:preview` | 修改 `src/preview-web/` 后必须执行（Vite 打包 + HTML 注入） |
| **Web 资源全量构建** | `npm run build:web` | 依次执行编辑器与预览两个构建 |
| **OTA 热更新（生产通道）** | `npm run update:prod` | 核对当前原生配置已随同版本正式 Android APK 发布，再构建 Web 资源并推送 Android 更新 |
| **OTA 热更新（预览通道）** | `npm run update:preview` | build:web 后执行 `eas update --channel preview` |
| **类型检查** | `npx tsc --noEmit` | 静态类型检查，修改代码后推荐运行 |
| **代码检查** | `npx eslint .` | 代码风格检查 |
| **运行测试** | `npx jest` | 单元测试 |

## 5. 版本与发布

- 整包发版与 OTA 热更新按用户级技能 expo-app-release 执行。
