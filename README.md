# 对话用量 Lean（Orca 插件）

只显示**当前对话**的用量：面板一页看当前会话摘要（含最后对话时间）、回合明细（近 15 回合）；底部状态栏当前工作区 branch + 精简三项（`⎇ <branch> │ 上下文 tokens • 缓存% │ tok/s`），点击展开面板。没有历史统计、热力图、项目/模型聚合、CSV 导出、刊例价。

基于 [lciop123/orca-turn-metrics](https://github.com/lciop123/orca-turn-metrics) v1.10.0（commit `310c12f`）裁剪，MIT。插件 id `turn-metrics-lean`，可与原版并存。

## 保留

- 聚焦会话锁定 / 防串台（selection + orca-domain 原样保留识别表）
- pi（`~/.pi/agent/sessions/**/*.jsonl`）、codex（`~/.codex/sessions`）、hermes（`~/.hermes/state.db`，含 profiles 与 legacy JSONL）、opencode（`~/.local/share/opencode/opencode*.db`，含 OpenCode Go 会话）、mcode / MiniMax Code（`~/.minimax/v2/sessions/<年>/<月>/<日>/<会话>/messages.jsonl`，`MINIMAX_DATA_DIR` 可改；上游无此适配器，lean 版按公开日志格式新写，防御性解析、无 TTFT；工作区目录从同目录 `v2/sqlite/runtime-state.sqlite` 注册表只读补齐，否则聚焦匹配认不出它属于哪个 workspace）本地日志读取
- 最后对话时间（绝对时间 + 相对时长，如 `21:43 · 12 分钟前`，随刷新更新；不再估算缓存窗口——见 v0.13.0）
- 当前工作区 branch 一眼可见（状态栏 `⎇` 前缀 + 面板会话区全名；WSL 工作区在 Orca 里 branch 不直观，见 v0.14.0）
- 会话名跟 Orca 改名（含 WSL 里改的名，见 v0.12.0 / v0.15.0）
- magpie 后端归因（served 实际模型显示、换后端/兜底重试标注）
- 思考占比、上下文占用（日志上报窗口时）、3 秒轮询（运行中 1 秒）

## 砍掉

- 其余 16 类 agent 适配器（Claude/DSH/Gemini 等）；这些 agent 仍被识别，聚焦时显示「无本地日志」，绝不借其他 agent 的数字串台。CodeBuddy 本就无本地日志，同理（识别表中有它）。
- 365 天历史/热力图、项目/模型聚合、CSV 导出、刊例价与成本估算、悬浮窗、英文 i18n（只留中文）、主题手动切换（配色按 GitHub Primer default 深/浅 token，跟随系统深浅）、全部 Agent 近期会话列表。

## 安装

```bash
# 解压后在插件目录外执行（本地目录安装）
orca plugin install ./orca-turn-metrics-lean
# 或开发模式加载
orca plugin dev load ./orca-turn-metrics-lean
```

已装旧版的直接用新目录重装即可：插件 id 同为 `turn-metrics-lean`，按同 id 覆盖旧版。设置存于同 id 名下、预期保留，但重装后请到设置里确认 `extraHomeRoots` 还在（面板诊断行会显示当前生效值，未设置会明确提示）；丢了就按下面格式重填。不要新旧两个目录同时 dev load。

要求 Orca >= 1.4.259。权限：storage:own、settings:own、workspace:read、agent:read（已去掉原版的 history:read）。纯本地只读日志、`.git/HEAD` 与会话名库，不联网、不 spawn git。

## 已知限制

- 读的是**本机** agent 日志。Pi 跑在远程机器、Orca 界面在本机走 tunnel 时，要把插件装到 Pi 所在机器的 Orca 里，否则看到的是本机会话。
- 同 workspace 多会话切换靠原版的聚焦锁定逻辑；Orca 插件 API 拿不到当前聚焦 tab 时可能停在上一个会话（上游已知限制）。
- mcode 长会话压缩后 `messages.jsonl` 可能只剩压缩后的尾部，总量会少算（权威账本在 runtime-state.sqlite，本插件只读它查工作区，不读账本）。
- 设置里保留：轮询间隔、额外日志根目录、magpie 归因开关/目录、pi 会话路径、启用 pi/codex（hermes/opencode/mcode 默认启用，无单独开关）。旧版的缓存预警相关设置键（`enableCacheExpiryWarning`/`cacheTtlMinutes`/`cacheTtlRules`/`compactRecommendK`）留在 Orca 设置存储里无害，v0.13.0 起不再读取。

## 开发

```bash
npm test   # node --test，69 个用例（pi/codex/hermes/opencode/mcode 解析、防串台、最后对话时间、当前工作区 branch、WSL 会话名库、mcode 回合/工作区、额外日志根目录/WSL 回退回归）
```

## v0.10.0

v9 自查修复（真机装 v9 前先装这版）：

- **状态栏标注非当前**：v9 回退显示 WSL 会话时面板标了「非当前工作区」，状态栏三项却无标注、看起来像当前工作区用量；现状态栏加 `非当前·` 前缀，面板回退标签在会话超过 1 小时未活跃时附年龄（如「最近活跃 · 3天前」，回退候选最旧可达 30 天）。
- **防串台补洞**：聚焦工作区的 domain 记录若全部是无本地日志 agent（CodeBuddy/Claude/Cursor 等），即使聚焦提示缺失（agents.list 退避期间）也不再借额外根会话，诚实显示无日志；记录全为 lean agent 时回退只借对应 agent 的会话。已知的新空聊天 tab（provider 已记录、无 native 会话）保持空，不借上一会话；provider 未知的未同步 tab 仍走回退。
- **magpie 不再每轮猛 stat UNC**：v8/v9 每轮刷新对每个会话都 stat 一遍 routing 文件（24 会话 × 2 目录 × 2 天 = 96 次/轮，WSL 形态一半走 UNC，绕过了额外根 15 秒降频、可能把发行版一直唤醒）。现每轮只加载一次，UNC 目录 stat 结果（含文件不存在）缓存 15 秒，归因最多滞后一个额外根扫描周期。
- **额外根缓存时间一致性**：缓存命中的会话按 `updatedAt` 重算 `running`（pi/codex/mcode 窗口 8 秒 < 缓存 15 秒，v9 会把已结束的 WSL 会话多显示约 15 秒「运行中」并压住缓存预警、维持 1 秒轮询）；opencode `live` 同理。禁用 pi/codex 立即失效额外根缓存，不再等 15 秒。
- **agents.list 退避按工作区分开记**：v9 单槽 + 切工作区重置，在两个失败工作区之间来回切（或失败→本地成功→切回）每次都重试刷一条 `selector_not_found`；现各工作区独立退避 60 秒。代价：runtime 恢复后切回该工作区最多等满剩余退避才重试。
- **UNC 解析加固**：双重转义的 `\\\\wsl.localhost\...`（把 JSON 写法粘进设置 UI）自动折叠为 `\\wsl.localhost\...`，v9 下会被 path 规范化成盘符根路径、静默扫不到；重复根目录去重、尾部分隔符归一。

## v0.9.0

- **WSL 跨界显示修复**：聚焦工作区无匹配会话时，回退显示额外日志根目录（WSL home）里最近活跃的会话，面板标注「非当前工作区（最近活跃）· 来源 <根目录>」，不再空面板；本机其他工作区的会话仍不借（防串台不变），聚焦无本地日志 agent（CodeBuddy 等）仍诚实显示无日志。WSL 会话 cwd 是 `/home/...`、与 Windows 工作区路径永不匹配，这条回退是跨界显示的前提。
- **设置重读**：worker 每 30 秒重读一次设置，手写 `settings.json`（如直接写 `extraHomeRoots`）无需重启插件、30 秒内生效；`extraHomeRoots` 也接受 JSON 数组写法，UNC 路径 `\\wsl.localhost\Ubuntu\home\<user>` 解析不拆反斜杠。仍建议优先经 Orca 设置 UI 修改。
- **agents.list 退避**：host 拒绝 selector（如聚焦工作区属于 WSL runtime）时记住失败、60 秒内不再重试，工作区变化立即重置，日志不再每 3 秒刷 `selector_not_found`。

## v0.4.0

- 面板重做：会话/用量/速率/思考分组纵向排布，单列指标行，中文行高 1.65、tabular-nums，按钮未选中态高对比边框+文字、选中态填充+✓，点击乐观更新后由 worker 状态确认。
- 测试隔离真实 home（stub HOME/USERPROFILE 到空目录），有真实 hermes/opencode/mcode 日志的机器上 npm test 不再被污染。
- 无聚焦工作区时跳过 agents.list，消除每轮 selector_not_found 日志噪声。

## v0.5.0

- **删状态栏**：manifest 的 statusBarItems、worker 的 statusBar.update 推送、状态栏口径/档位/字段/Agent 前缀设置与面板对应按钮全部移除，面板为唯一显示面（打开面板命令保留）。旧设置值留在 Orca 设置存储里无害，不再读取。
- **配色按 GitHub Primer default**：面板变量换成 Primer functional token（@primer/primitives 11.10.1 核实），深/浅两套，按钮 6px 圆角、1px 边框、14px/500、hover/active/focus-visible 焦点环，选中态 primary 语义。
- **额外日志根目录 `extraHomeRoots`**（WSL 场景）：WSL 的 Orca runtime 无插件服务，插件只能装 Windows 侧、但 pi/codex 日志在 WSL home 时，在设置里填 `\\wsl.localhost\Ubuntu\home\<user>`（或 `\\wsl$\Ubuntu\home\<user>`，逗号分隔可多个），worker 会扫这些根目录下的 `.pi/agent/sessions`、`.codex/sessions`、`.hermes`、`.local/share/opencode`、`.minimax`。额外根最多每 15 秒扫一次（访问 UNC 会唤醒 WSL 发行版，不跟 3 秒轮询）；路径不存在/不可读静默跳过。额外根的会话在面板标注来源根目录；cwd 是 WSL 形态 `/home/...` 时与 Windows 工作区路径匹配不上，靠最近活跃/聚焦提示选会话，不串台到别的 agent。不做自动探测发行版：枚举 `\\wsl.localhost` 本身就会拉起 WSL 且多发行版时选哪个 home 有歧义，手动填一次更可控。

## v0.7.0

- **恢复底部状态栏小字，精简三项**：`175.6k • 89% 缓存 │ 100 tok/s`（上下文 tokens、缓存命中率、最近 tok/s），不再带推理/回合/TTFT 折三行；无会话显示 `—`。面板保持分组版，无 hero 冗余行，口径/档位设置不恢复，格式写死。
- **缓存窗口估算修正**：新增可配置别名规则设置 `cacheTtlRules`（模型名子串=分钟，逗号分隔，优先于内置家族规则），默认 `deepseek=60, group/=60`——group/executor 等网关别名按 60 分钟（实测空闲 664 秒后命中率仍 96.5%，网关侧自动前缀缓存）。pi 未知模型兜底 5→60 分钟（多模型 harness，已知 5 分钟家族已被模型名规则覆盖，5 分钟兜底只会误报）。预警文案标注估算：`估算窗口 X 分钟（实测可能更长）`、已过期改「缓存可能已过期」。

## v0.8.0

- **magpie 后端归因**：pi/codex 会话日志只有路由别名（`group/executor`），实际后端在 magpie 网关的逐请求日志 `~/.config/magpie/routing/YYYY-MM-DD.jsonl`。插件按 session id 匹配最近一条 routing 记录，面板会话行显示 `group/executor → opencode-go/deepseek-v4.1-flash`；缓存窗口优先按 served 实际模型判定（deepseek→60 分钟），别名规则降为兜底；上轮换后端/兜底重试（`tries.length>1`）或亲和未保持时，用量区标注「miss 非 TTL」及原因，避免把切后端误读成缓存过期。只读今天+昨天文件、增量解析（文件大小/mtime 缓存、尾部读取），额外日志根目录下同相对路径也扫；无日志静默无增强。设置：`enableMagpieAttribution`（默认开）、`magpieRoutingDir`（留空自动）。
- TTL 背景：实测空闲 664 秒（11.1 分钟）后命中率仍 96.5%（opencode-go/deepseek-v4.1-flash，`cache_write=0`），是网关侧自动前缀缓存（DeepSeek 式磁盘缓存，按未使用时间淘汰，无公开硬 TTL），5 分钟显式 `cache_control` 规则不适用；60 分钟仍是估算窗口，不是实测上限。

## v0.11.0

- 修面板会话选择滞后/粘滞：事件 focused hint 10 秒过期（同工作区切 tab 不再钉住第一个对话）；pin 在聚焦明确指向其他会话时让位；workspace/agent 状态事件失效 extra-root 15 秒扫描缓存，切换后一轮内更新。

## v0.12.0

- **对话名跟 Orca 改名**：面板会话名优先用 Orca 的显式会话名，不再只是首条用户消息。来源优先级：`agent-session-domain.db` 的 `conversationName`（`orca chat rename` 写入，`conversationNameSource='user'` 的手动名最高；插件本来就每轮只读该库做会话匹配，现同时取名字段，改名下一轮刷新即生效，不依赖会话日志 mtime）> 宿主 API `agents.list`/`agent.listSessions` 的 `title`（通用占位名如 `pi`/`Codex` 过滤；注：`agent.listSessions` 需 `history:read` 权限，lean 版未声明、该调用被宿主拒绝时静默跳过，不为标题扩大权限）> 适配器首条消息推导。按 sessionId/别名匹配，五适配器同理。
- **WSL 诊断行**：面板新增小字诊断行，常驻显示 `extraHomeRoots` 生效值、每个额外根扫到的会话数/上次扫描时间/路径是否可读、本机会话数，以及额外根会话扫到却没显示的原因（聚焦 agent 无本地日志被挡、聚焦空对话未借、当前显示本机匹配会话等）；未设置时明确提示并给出填写格式。WSL 内容不显示时先看这行：未设置=去设置填 `\\wsl.localhost\Ubuntu\home\<user>`（设置 UI 里照此原样填，开头两个反斜杠、其余单个；手写 `settings.json` 才需要 JSON 转义成 `\\\\wsl.localhost\\Ubuntu\\home\\<user>`，30 秒内自动重读生效）；扫到 0 且路径不可读=发行版名/用户名不对或 WSL 未启动；扫到 >0 没显示=看回退被挡原因。不自动探测发行版（枚举 UNC 会唤醒 WSL）。

## v0.13.0

- **删缓存窗口估算，改记最后对话时间**：缓存保鲜预警全套移除（`cache-health` 判定、TTL 别名规则 `cacheTtlRules`、面板倒计时/「可能过期」文案、状态栏 warning tone、回合「疑似缓存失效」标记、/compact 建议与对应设置/RPC）。原因：DS 经 magpie 网关是自动前缀缓存（`cache_write=0`，DeepSeek 式磁盘缓存按未使用时间淘汰，无公开硬 TTL），实测空闲 664 秒（11.1 分钟）后命中率仍 96.5%，60 分钟窗口纯属估算、还误报过。窗口算不准，不如记事实：面板会话区显示**最后对话时间**（最后一轮的绝对时间 + 相对时长，如 `21:43 · 12 分钟前`，跨天带日期，随刷新更新），空闲多久自己判断。数据源是各适配器已有的最后 step/usage 时间（`lastTurnAt`，无时间戳时回退 `updatedAt`），五适配器统一走 `buildSessionMetrics`。状态栏三项不变，不塞时间。magpie 的 served 显示与换后端/兜底重试归因标注保留，只删 TTL 判定部分。旧设置键残留无害、不再读取。

## v0.14.0

- **当前工作区 branch 一眼可见**：状态栏加 `⎇ <branch> │` 前缀（branch 名超过 24 字符截断加 `…`，三项指标不变；无会话时显示 `⎇ <branch> │ —`，聚焦无本地日志 agent 也能看 branch），面板会话区加「当前工作区 branch」一行显示全名（无会话卡片同样显示）。只做当前 workspace 的 branch 一瞥，不做 Git 客户端（不装 orca-git-extension 那种全功能 Git 插件）。
- **来源优先级**：宿主 API（`workspace.readContext` / `workspace.list`）上报的 branch 优先——worker 本来就拿到了、之前没渲染；宿主没上报时（WSL runtime 可能不上报，未实机验证）兜底直读 `.git/HEAD`：工作区路径是 Linux 形态 `/home/<user>/...` 时经 `extraHomeRoots` 的 UNC 根映射（`\\wsl.localhost\<发行版>\home\<user>` ↔ `/home/<user>`，WSL UNC 根可映射发行版内任意路径），UNC/盘符路径直读，Mac/Linux 本机 POSIX 路径直读；向上找 `.git`，`.git` 文件（linked worktree）的 `gitdir:` 相对/Linux 绝对路径同样重映射；detached HEAD 显示 `detached@<短 SHA>`。不 spawn git、不新增轮询：兜底读结果按工作区缓存 15 秒（与额外根扫描同节拍，不因状态栏把 WSL 发行版一直唤醒），切工作区立即失效重读，同工作区内 checkout 最多滞后 15 秒。
- **防串台**：branch 永远是聚焦工作区自己的，绝不借选中/回退会话的；指标回退显示非当前会话时状态栏为 `⎇ <当前 branch> │ 非当前·<指标>`，`非当前·` 只修饰指标段，面板 branch 行明确标注「当前工作区」。
- **未知时不占位**：branch 拿不到时状态栏整段省略、面板不显示该行，原因进面板诊断行（如 Linux 路径无法经 `extraHomeRoots` 映射、向上未找到 `.git`、HEAD 不可读），照诊断行排查即可。

## v0.15.0

- **WSL 改名跟得上**：Smart Chat Namer 在 WSL 里改的会话名写在 WSL 的 Orca 数据库（`~/.orca/agent-session-domain.db` 的 `conversationName`），插件在 PC 上只读本机那份库、里面没有 WSL 记录，面板就一直显示首条消息推导的旧名。现对每个 `extraHomeRoots` 根目录同路径只读其 `.orca/agent-session-domain.db`（UNC 形态 `\\wsl.localhost\<发行版>\home\<user>\.orca\agent-session-domain.db`），取 `conversationName`（含手动名 source）按 session id/别名合入现有标题优先级（手动名 > 自动名 > 宿主 API 标题 > 首条消息，不变）。
- **只合名字**：额外根数据库的 workspace/活动 tab/打开标签数据一概不合，会话选择（防串台）逻辑零变化；id 撞车时本机名永远赢，额外根只填空，且不污染本机索引缓存。
- **节拍与失败**：名库读取与额外根扫描同 15 秒节流（不每轮刷新 stat UNC 唤醒发行版），切工作区/改设置立即失效重读，所以手动改名最多约 15 秒跟上、切一下工作区更快；库缺失/不可读/被锁时保留该根上次读到的名字、静默不刷日志，面板诊断行显示「会话名库 N 个名字」或「会话名库不可读（保留 N 个名字）· 原因 …」。不 spawn orca CLI 轮询标题。
- **WSL 聚焦工作区识别**：Windows 宿主给的 WSL 工作区路径可能是 UNC（`\\wsl.localhost\...`）或干脆没有 path（只有 `repoUuid::/home/...` 组合 id），导致当前工作区自己的 WSL 会话无法按 cwd 匹配，只能走「非当前工作区（最近活跃）」全量兜底，看起来像串到别的项目。现从组合 workspaceId 兜底提取路径，并把 WSL UNC 路径与 POSIX cwd 规范化后比较，当前工作区会话正确命中 `workspace-recent`，不再落到别的项目。
- **WAL over UNC 修复**：Windows 侧 `node:sqlite` 只读直开 UNC（`\\wsl.localhost\...`）上处于 WAL 模式的 SQLite 会失败（WAL/shm 锁与共享内存不支持），导致 WSL 名字库一直显示「不可读」。现直读失败时自动把 `.db`、`.db-wal`、`.db-shm` 复制到本机临时目录，再从临时副本读 `conversationName`（读完即删；本地路径直读成功不走副本），失败时把直读与副本的具体原因写进状态与面板诊断行。
