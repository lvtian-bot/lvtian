# 企业微信日历同步 worker

这是绿天服务端的一次性子进程，不是模型工具、独立日历客户端或排程。Python 保留企业微信 CalDAV 与增量业务逻辑；Google 读写由持有 Google Workspace 授权的父进程完成。worker 不运行 GOG、不接收 Google 凭据，也不从命令行或环境变量接收日历选项。合集、日历范围、权限和写入保护由父进程控制。

## 运行入口和本机数据

由父进程以其受控 `HOME` 启动，指定工作区内脚本的绝对路径。实际执行命令如下（**必须由具备 fd 3/4 的父进程启动；不要在开发或排查中手工执行生产 `--apply`**）：

```text
$HOME/.local/state/lvtian/wecom-gcal/.venv-wecom/bin/python -I <repo>/server/scripts/wecom-calendar-sync/sync-wecom-caldav-delta.py --apply
```

要求 Linux/Unix、Python ≥ 3.11 和既有虚拟环境中的 `requests`、`icalendar`、`python-dateutil`。只使用原目录 `$HOME/.local/state/lvtian/wecom-gcal/`：

- `settings.json` 使用 `wecom_calendar_path`（`/calendar/<数字>/`）和原有的 `google_account` 邮箱。邮箱仅通过 fd 4 交父进程与现有授权账号核对，不进入 stdout、stderr 或模型；绑定和 Google 预检通过后才读取 CalDAV 凭据、同步状态或日历。CalDAV 固定为 `https://caldav.wecom.work`，不跟随重定向、不使用环境代理或 netrc。
- `wecom-caldav-cred.json` 保存 CalDAV `username`、`password`，必须是当前运行用户所属的普通文件，权限 `0600`。目录与其他输入文件也须归运行用户所有，不可由组或其他用户写入；目录末级和输入文件不接受符号链接。
- `.wecom-sync.lock` 沿用原进程互斥锁；`wecom-synced-hrefs.json` 保留版本 1 的 `{version, events, pending}` 和原 `href`/ETag/Google ID 结构，新记录为每条 Google 映射保存 `syncKey`。可选的 `scanAfter` 只记录扫描轮转位置，不代表该条目的 ETag 已确认。首次升级仍兼容旧 `{href: etag}` 及 `wecom-pending-review.json`。状态缺失或为空时不会重抓历史事件。保存采用同目录原子替换。仓库不包含任何这些本机数据。

默认或 `--dry-run` 只预览，不写日历或同步状态（仍获取工作锁、绑定 Google 账号、读取源数据，可做 Google 只读调用）；`--check-google` 只读取 `settings.json` 的账号绑定并经父进程做 Google 预检，不打开 CalDAV 凭据文件、锁或状态。`--apply` 必须显式启用。

## 管道协议

fd 3 读父端响应，fd 4 写子端请求，UTF-8，每帧一行 JSON。每作业从整数 `id: 1` 递增，一次只允许一个未完成请求。子端写 `{id,op,args}`，父端写 `{id,data}` 或 `{id,error}`；响应不得回显原始 Google 错误详情。请求最大 32 KiB，响应最大 8 MiB，均含换行。父进程负责作业总超时、取消和结束时关闭管道。

| `op` | `args` | `data` |
| --- | --- | --- |
| `check` | `{account}`，`settings.json` 中既有的 `google_account` 邮箱 | `{ok:true}`；父端确认同一账号及读权限 |
| `listWindow` | `{timeMin,timeMax}`，带时区的 RFC 3339 时间字符串 | `{events,complete:true}`；每项 `{id,start,summary?,status?,syncKey?}`，`syncKey` 为托管标记 `wecomSyncKey` 的值 |
| `findBySyncKey` | `{key}`，既有增量算法生成的 SHA-256 十六进制键 | `{events,complete:true}`；每项 `{id}`，必须是精确匹配，最多一条 |
| `getManaged` | `{eventId,expectedSyncKey}` | `{event:{id,start,end,recurrence?,recurringEventId?}}` |
| `insert` | `{syncKey,event}` | `{event:{id},reused}`；`reused:false` 才确认本次新建 |
| `patch` | `{eventId,expectedSyncKey,event,expectedRecurrence}`；非重复时用 `[]` | 与 `getManaged` 同形；必须确认预期的时间与重复规则 |
| `delete` | `{eventId,expectedSyncKey}` | `{status:"deleted"}` 或 `{status:"already_absent"}` |

写入草稿 `event` 包含 `summary`、`description`、可选 `location`、`start`、`end`；仅插入重复主系列时附加 `recurrence`（字符串数组）。补丁始终给出 `location`，空字符串表示清除。全天时间形如 `{date:"YYYY-MM-DD"}`，结束日期为排他；定时时间为 `{dateTime:<带偏移的 RFC3339>,timeZone:"Asia/Shanghai"}`。读回日期同样必须能确定唯一类型（可附 Google 返回的时区）；读取没有 `recurrence` 与空数组等价。补丁不写 `recurrence`，不发送旧类型字段或 `null`：父进程验证托管归属及当前规则，负责日期类型切换清理、保留其他属性、设置插入托管标记和避免发送日历通知。

`expectedSyncKey` 必须与 Google 当前事件的 `wecomSyncKey` 完全匹配，不能只检查事件是否带有任意托管标记。键沿用 `href`、UID、`RECURRENCE-ID`、原始开始日及是否重复主系列的算法。旧映射只有在单一、无歧义的源编辑时才可用旧行日期重算候选键；父端确认后先保存该键，后续改期不重算。旧消失或取消条目无键时不删除、不移除映射，交人工复核。删除同一 href 内的候选项前先确认该组所有本地映射有键，再逐条验证 Google 所有权；删除时父端再核验。删除预检的明确 `calendar_sync_not_found` 只允许按同一 ID 和键继续确认 `already_absent`。

`calendar_sync_not_managed` 或 `calendar_sync_owner_mismatch` 只把相应 href 标记为 `google-ownership-unconfirmed` 待人工复核，保留其未确认的映射与增量状态，并继续其他 href。遇到其他协议、预检、列表完整性、状态或写入确认错误则停止作业；已完成的写入不能回滚。个别源事件下载/解析失败保留旧 ETag 待重试，整体报告错误。

- 保留原有窗口（上海时区今天前 4 天到后 730 天，含首尾）。单条映射从窗口外改期回窗口时，按原 ID 和同步键原地更新，写入确认后才更新 ETag。重复事项去重按上海自然日。CalDAV 未提供 `DTEND` 时，使用有效的 `DURATION` 推导结束；全天日期以排他结束日表示。
- 新 href 如果包含 `RECURRENCE-ID`、`EXDATE` 或 `RDATE`，整个 href 进入 `new-recurrence-exception` 人工复核，不创建主系列或例外项。若查重命中已有同步键或父端响应 `reused:true`，只保留已确认的 ID 与键，并标记 `unconfirmed-prior-insert`，不把最新 ETag 绑定到旧事件内容。这两类事项不自动续写，其他 href 正常处理。
- 每轮最多处理 30 个变更 href；源下载阶段使用 75 秒软预算（不打断正在进行的请求），先应用并保存已取得的工作。后续从上次扫描位置继续并在到尾时轮回。健康检查仍基于完整 CalDAV 列表；如果未扫描变更中还可能存在取消的已映射事件，则推迟本轮自动删除，不把同组候选拆成各自不超过 5 条的批次。

## 输出和离线检查

常规退出时 stdout 恰为一行 JSON：`{status,mode,added,deleted,pending,updated,errors,deferred}`。`mode` 是 `apply`、`dry-run` 或 `check-google`，各计数为非负整数。`added` 只计确认新建，`deleted` 包含已确认不存在；预览的计数是计划数。`deferred` 是本轮未扫描的变更及为完整评估删除上限而推迟的资源数，大于 0 表示还有后续工作。错误或中断时计数可能是部分结果，不代表已回滚。stderr 只用于不含事件内容、ID、凭据或外部错误详情的诊断。没有正常结束记录时，父端应判为结果不明。

- `0`：`status:"ok"`；存在待人工审核不是失败。
- `1`：`status:"error"`；本次运行或预检失败，或存在待重试的源条目。
- `2`：参数非法，由 argparse 打印用法，不输出 JSON；若进程被结束或解释器无法启动，则没有本协议定义的正常结果。

```bash
"$HOME/.local/state/lvtian/wecom-gcal/.venv-wecom/bin/python" -IB -m unittest discover -s server/scripts/wecom-calendar-sync -v
```

测试使用合成数据、模拟父端和临时状态，不读取真实凭据或访问日历。
