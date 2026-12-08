# D-SYNC-1 联调与边界测试清单（UAT TODO）

> 建立于 2026-12-08。配套规格：`prototypes/phase2-hubspot-20261205/TECH_SPEC_ZH.md` §9–§9.16。
> 标记：`[ ]` 未做，`[x]` 通过，`[!]` 发现问题（在本行后写问题编号）。
> 环境：**生产**＝真实 HubSpot 门户 246959968 加生产 AIGC，只动 UAT TEST 记录；**仿真**＝本地隔离演示（65067）加 HubSpot 仿真代理，可模拟唯一属性和各类异常响应。
> 每一项都要留证据：数据库查询结果、审计事件、HubSpot 记录 ID 或截图，填在“证据”里。

## 0. 测试安排

> **当前安排（2026-12-08 决定）：** 等管理员建好唯一属性 `aigc_origin_key`（Ticket）和 `aigc_project_id`（Project）后再测 S3 和 S5 的写入；临时身份模式已否决并移除（TECH_SPEC §9.16）。现在先在生产只读测 S1 和 S2。S5 等业务确认 Deseret 方案后再上生产。

| 切片 | 依赖唯一属性 | 生产真实联调 | 仿真 |
|---|---|---|---|
| S1 Project 受理 | 否 | 可完整测试 | 可 |
| S2 受理绑定，存量 Ticket 补绑或放行 | 否 | 可完整测试 | 可 |
| S3 按语言任务自动建 Ticket | **要 `aigc_origin_key`** | 只能测“缺少唯一属性时拒绝写入” | 可测完整流程和所有阻断码 |
| S4 Project 完成回写 | 否（但需开写模式：双人审批密钥和 `HUBSPOT_SOURCE_ID`，需另行授权） | 可完整测试 | 可 |
| S5 Deseret 自动建 Project | **要 `aigc_project_id`** | 只能测“缺少唯一属性时拒绝写入” | 可测完整流程 |

当前令牌没有 `crm.schemas.*.write` 权限（已于 2026-12-08 复查），我们无法自己创建这两个属性。

**能在仿真里证明的：** S3 和 S5 的代码逻辑，包括幂等、查重认领、结果不确定时对账、所有阻断码。

**仿真里证明不了的：** 真实 HubSpot 的唯一值约束。具体包括并发重复建单时 HubSpot 是否真的拒绝，以及冲突响应的真实格式。这一项要等管理员建好属性后，在生产补测 S3-P1～P3 和 S5-P1～P2。

**备选方案（待核实）：** 用一个我们自己有管理员权限的 HubSpot 开发者测试门户建唯一属性。前提是该门户可以使用 Projects（0-970）对象，需先确认。

**请管理员办理（一次办完）：**
- [x] A-1 Ticket 新建属性 `aigc_origin_key`：单行文本，勾选“值必须唯一”，显示名建议「AIGC 来源编号（系统维护，请勿修改）」。
- [x] A-2 Project 新建属性 `aigc_project_id`：同上，显示名建议「AIGC 项目编号（系统维护，请勿修改）」。
- [-] A-3（用户决定不处理）若 HubSpot 版本支持字段级权限，把这两个属性设为仅集成可改；至少不要放进表单和默认视图。
- [-] A-4（用户决定不处理）收回多给的 `crm.objects.companies.write` 权限。
- [x] A-5 只读探针已确认两个属性 `hasUniqueValue=true`（2026-12-08）。“在表单中显示”保持开启、`crm.objects.companies.write` 不收回：用户 2026-12-08 决定不再处理。

## 1. 前置条件

- [x] PRE-1 生产已部署 D-SYNC-1（3c5950e），迁移到 0016。（已完成；UAT 结束时运行 `30a0bb8`）
- [x] PRE-2 HubSpot 测试数据已建：公司 378030854845、Project 929903283961、存量 Ticket 366705531623。（已完成）
- [x] PRE-3 Project 语种映射修复（"Mandarin Chinese" 等）已提交、推送并部署。（随 `46b010a` 部署）
- [x] PRE-4 生产「客户管理」里已建客户「UAT TEST - Lifewood AIGC Sync」，负责人为 `george@lifewood.com`（sales）；处理 PM 为 `sunny@lifewood.com`。提前告知两人；PM 公共池上线前，新需求会分给最近登录的 PM，测试前请 sunny 先登录。**待用户操作**
- [x] PRE-5 已配置环境变量：`HUBSPOT_INTAKE_PROJECT_ALLOWLIST=929903283961`（只收 UAT Project，§9.17）、`HUBSPOT_COMPANY_CLIENTS`、`HUBSPOT_INTAKE_UNIT=project`、`HUBSPOT_ENABLED=1`，连接保持 `readonly_poll`。脚本：`enable-project-readonly.sh`（须先加上白名单）。
- [x] PRE-9 删除 12-07 Ticket 受理试运行留下的 17 条纯暂存 Ticket 链接（2026-12-08 完成，已备份）。
- [x] PRE-6 已确认 HubSpot Workflows 对 UAT 记录的副作用（见第 8 节），尤其是 Acceptance Status=Accepted 触发的开票通知。（2026-12-08，见 W-1 至 W-4）
- [x] PRE-8 写模式前设置 `HUBSPOT_WRITE_PROJECT_ALLOWLIST` 为 UAT 项目的本地 AIGC 项目 ID，确保其他项目只读。
- [ ] PRE-7 仿真代理已补齐写接口：属性定义（可切换 `hasUniqueValue`）、建 Ticket（可注入 409 冲突、超时、5xx）、Project 的建和改、按 `aigc_origin_key` / `aigc_project_id` 搜索。

## 2. S1 Project 受理（生产 + 仿真）

**主流程**
- [x] S1-P1 UAT Project 在一个轮询周期内进入「需求受理」，字段正确（2026-12-08 通过：需求 9c1a1463，sales george、PM sunny，语种 ["en-US","zh-CN"]，交期 2027-01-06，来源 hubspot_intake）：
  - 语种 en-US 和 zh-CN（需 PRE-3），交期 2027-01-06，客户正确。
  - 证据：`hubspot_project_links` 一行，`request_id` 非空。
- [ ] S1-P2 需求的来源显示「HubSpot 项目 #929903283961」，sales（客户负责人）和 PM 都能看到。

**边界**
- [ ] S1-B1 公司未映射：进入待分配区，带 `missing_company` 标记，不归属任何客户，sales 看不到。（仿真；生产因白名单只收 UAT Project）
- [x] S1-B14 受理范围（§9.17）（2026-12-08 通过：只生成 1 条 Project 链接与 1 条需求；Ticket 全量扫描后只暂存了 UAT 存量 Ticket 366705531623）：白名单外的真实 Project 不写任何行，需求受理里看不到；已收进的链接不受范围影响。
- [ ] S1-B2 business_line 不是 AIGC 或 AEO / GEO：首次发现即排除（`excluded`），不生成需求。
- [ ] S1-B3 阶段：
  - Planning 和 Execution 正常受理。
  - On Hold 暂停（`external_hold`）。
  - Cancelled 标记 `external_cancelled`，不会被受理。
  - Completed 标记 `external_completed`。
  - 未知阶段标记 `unknown_stage`。
- [ ] S1-B4 语种的五种情况：
  - 可映射：English;Mandarin Chinese
  - 不可映射：Tagalog，标记 `unmapped_language`
  - Not applicable，标记 `missing_language`
  - 空值，标记 `missing_language`
  - 重复值：English;English 去重
- [ ] S1-B5 交期：缺失标记 `missing_due_date`，已过期标记 `past_due_date`。
- [ ] S1-B6 受理前远端改了标题或交期：自动修订只改变化的字段，PM 本地保留的内容不被覆盖。（第 3 轮修复项 P1-6）
- [ ] S1-B7 受理前远端改了公司：标记 `ownership_changed`，原客户看不到新内容；改回原公司后标记解除。（P2-11）
- [ ] S1-B8 Project 被删除或归档：标记 `remote_project_missing`，确认接口返回 409。只有“对象本身 404”才算缺失，关联列表 404 按 502 不可用处理。
- [ ] S1-B9 Project 移出 AIGC Pipeline：按规格处理，不再新受理。
- [ ] S1-B10 客户停用后暂停（`paused_recycled`），恢复启用后继续同步。（P2-10）
- [ ] S1-B11 系统自身写回造成的回声：远端回声被跳过，没有变化的写入不落库。
- [ ] S1-B12 游标：多页结果时逐页推进，中途失败不跳页。（仿真）
- [ ] S1-B13 同一 Ticket 已有 Ticket 模式的旧链接：标记 `legacy_ticket_intake`，不重复受理。

## 3. S2 受理、绑定、存量 Ticket（生产 + 仿真）

- [x] S2-P1 PM 受理后，HubSpot Project 只绑定一个新的 AIGC 项目（P09），并写审计。重复点受理是幂等的，不会生成第二个项目。（2026-12-08 通过：sunny 在界面受理，生成项目 df429431，含 en-US / zh-CN 两个语言任务；Project 链接 `synced`，审计 `hubspot.project_accepted`。受理后界面不再提供受理入口；“重复受理幂等”只有离线测试覆盖，生产未单独测。）
- [x] S2-P2 存量 Ticket 366705531623 出现在「待补绑」里，补绑到英文语言任务后状态为 `synced`。（2026-12-08 通过：须先由管理员给 sunny 单独开通 `integrations.hubspot.bind`，角色默认不授予。补绑后链接为 `manual_bind` / `synced`，绑定 en-US 任务 ea4992b0，主别名 1 条，同步作业 0 条。**观察：** 确认后面板要等 3 秒以上才更新，期间没有加载提示（`onDone` 会调用 `refresh`，`/api/platform` 响应较慢）。）
  - 补充边界（通过）：同一 Ticket 再补绑到中文任务，返回冲突提示，数据库无新链接；已绑语种和“关联整个项目”选项都被锁定。
- [x] S2-P3 换一个场景：「放行」存量 Ticket，它记入 `released_ticket_ids`，建单闸门打开。（2026-12-08 通过：经用户授权，新建第二张测试 Ticket 366712880837（中文 30s）并关联到 UAT Project。下一次轮询后 Project 快照列出两张 Ticket；sunny 点「其余存量工单无需关联，开始自动建单」，返回 200，`released_ticket_ids=["366712880837"]`。`HUBSPOT_CREATE_ENABLED=0`，同步作业 0 条。）
  - **观察 1：** 工作台只在显式刷新时才重读 `/api/platform`，`/api/sync` 轮询不感知 HubSpot 侧变化。轮询把新 Ticket 收进 Project 后，项目页仍显示旧数据，直到触发刷新（这次用的是补绑弹窗里的「重新加载」）。
  - **修复（未部署）：** `/api/sync` 令牌加入可见客户的 HubSpot Project/Ticket 链接数量和修订号合计，同步结果变化后页面会自动重读。已在一次性 MySQL 8.4 上执行迁移，并预编译、执行新 SQL。
  - **观察 2：** 先建 Ticket、后关联 Project 时，该 Ticket 不会被暂存成 Ticket 链接：首次读取时它不属于任何 Project，按范围外跳过；之后加关联不会更新它的最后修改时间。待处理和放行以 Project 快照为准，不受影响。
- [x] S2-B1 补绑不在该 Project 下的 Ticket：409 `TICKET_NOT_IN_PROJECT`。（2026-12-08 通过：不存在的 ID 999999999999 被拒，提示“未找到或不属于本项目客户与管线”。同客户、尚未关联 Project 的测试 Ticket 366712880837 被拒，返回 409；按服务端检查顺序，命中的是 `TICKET_NOT_IN_PROJECT`。数据库无新链接。）
  - **体验问题：** 界面对所有 409 都显示同一条“存在冲突”提示，没有显示服务端给出的具体原因（例如“该工单不属于已关联的 HubSpot 项目”）。PM 无法判断该怎么处理，建议按 `code` 分别给出提示。**已修复（未部署）：** 补绑查询与确认的 409 按 `TICKET_NOT_IN_PROJECT` / `TICKET_LANGUAGE_MISMATCH` / `TICKET_OUT_OF_SCOPE` 显示具体原因，其余冲突仍用通用提示（`hubspotBindRefusalText`）。
- [x] S2-B2 补绑语种不一致的 Ticket（例如把 English 的 Ticket 绑到中文任务）：409 `TICKET_LANGUAGE_MISMATCH`。未映射的语种同样返回这个错误。（2026-12-08 通过，`33a0ef8`：经用户授权，新建测试 Ticket 366831021803（English，属于 UAT Project 和公司）。查询绑到中文任务返回 409，弹窗显示新提示“HubSpot #366831021803 的语种与所选语言任务不一致（或语种未映射）……”。改为未映射的 Burmese 后再查，仍返回 409，提示相同。两次都没有新建链接。）
- [x] S2-B3 补绑一个已交付但未关闭的 Ticket：带 `delivered_before_link` 标记，界面显示提示。（2026-12-08 通过，`33a0ef8`：判断依据是 AIGC 语言任务已交付（`已交付`/`已归档`），HubSpot 未关单。把 Ticket 366831021803 的语种改为 Chinese - Mandarin；中文测试任务 1aa1bb88 的状态从 `待分配` 临时改为 `已交付`（只改 status，revision 不变），补绑后再改回 `待分配`。链接为 `manual_bind` / `synced` + `delivered_before_link`，项目页显示“关联前已交付，请在 HubSpot 结单”及“该语言任务已交付，请在 HubSpot 把这张工单改为已完成”。同步作业 0 条。）
  - **发现缺陷（已在本地修复，未部署）：** 下一轮轮询重读该 Ticket 时，标记被清掉（链接 revision 2 → 3，flags 变为 `[]`），“关联前已交付”徽标随之消失，而 HubSpot 工单并未关闭。（更正：行内文字“该语言任务已交付，请在 HubSpot 把这张工单改为已完成”是按任务状态实时计算的，任务仍为已交付时不受影响；B5 中这行文字消失，是因为任务状态已改回 `待分配`。）原因是 Ticket 读取时整组重算标记，没有保留绑定时写入的 `delivered_before_link`。修复：已绑定项目的 Ticket 在 HubSpot 变为 Completed 之前保留该标记（`db/hubspot-integration.ts`）。新增回归测试，去掉修复时失败、加上后通过。
  - **观察：** 补绑查询结果没有提示“该任务已交付”，确认后才出现。**已修复（未部署）：** 查询结果中，若所选任务已交付且工单未完成，会提示“该语言任务已交付。绑定后，请在 HubSpot 把这张工单改为已完成。”
  - 首次确认返回 409：查询后轮询重读了该 Ticket（语种刚改过），链接版本变化，属于预期的防过期保护。重新查询后确认成功。
- [x] S2-B4 Ticket 被移到同一客户的另一个 Project：标记 `ownership_changed`，原项目差异接口 409，不泄露正文。（第 4 轮阻断项）（2026-12-08 数据层通过：经用户授权，新建 Project 930340470509（同公司，不在受理白名单），把已补绑的 Ticket 366705531623 从 UAT Project 移过去。HubSpot 上该 Ticket 的 `hs_lastmodifieddate` 没有变化，但两次轮询内，已绑定的 Ticket 仍被逐个重读：链接转为 `pending_review` + `ownership_changed`，`projectIds=["930340470509"]`；UAT Project 快照只剩 366712880837；同步作业 0 条。界面于 2026-12-08 部署 `33a0ef8` 后核对通过：sunny 的项目页里该 Ticket 只显示编号和本地任务名，不显示 HubSpot 标题，标记为“阶段未知 · 待核对 · 归属已变更”；点「核对差异」，`GET /links/{id}/diff` 返回 409，弹窗不显示任何正文。）
  - **体验问题：** 弹窗提示“工单已变化，请重新载入”有误导，应说明工单已移到其他 HubSpot 项目，需要在 HubSpot 更正。归属已变更时差异永远打不开，“核对差异”按钮也应隐藏。**已修复（未部署）：** 归属已变更的工单不再提供“核对差异”，行内说明“该工单在 HubSpot 已移到其他项目或公司，内容已隐藏。请在 HubSpot 更正归属后等待同步。”
- [x] S2-B5 Ticket 被换到另一家公司：同上，交付视图和交期也一起隐藏。（2026-12-08 通过，`33a0ef8`：经用户授权，新建测试公司 378111807199（未映射），把已补绑的 Ticket 366831021803 的 Primary 公司换过去并去掉原公司关联。约 40 秒内链接转为 `pending_review` + `ownership_changed`，快照中公司为 378111807199；同步作业 0 条。sunny 的项目页只显示编号和本地任务名，不显示标题，标记为“阶段未知 · 待核对 · 归属已变更”。平台摘要在 `ownership_changed` 时不返回交期。sales 的交付视图未在线核对，需要 george 登录；离线测试已覆盖。）
  - **观察：** 页面刷新依赖 `/api/platform`（约 12 MB）。这次自动刷新曾连续 10 次在 15 秒处被中止，第 11 次才成功，见 Obsidian《2026-12-08 工作台加载失败（平台数据超时）排查记录》。另外，两次轮询之间，所有链接的 revision 在没有变化时保持不变，同步令牌不会造成周期性重载。
- [ ] S2-B6 「确认复核」只清除可以确认的原因；旧链接确认后转为 `history_only`；冻结但从未发送的写入被清除（P41）。（2026-12-08 部分通过：配合 S2-B8，确认后状态回到 `synced`，只清除了 `remote_changed_after_acceptance`，`default_region_assumed` 保留，本地交期不变。旧链接转 `history_only` 和 P41 只有离线测试覆盖。）
- [x] S2-B7 权限：（2026-12-08 通过，`04750eb`。由用户依次登录，检查各账号实际收到的 `/api/platform` 全部数据中是否出现测试记录的 ID 和名称，并结合界面核对：
  `internal@lifewood.com`（其他 sales）：711 KB 数据中完全没有测试客户、项目、需求及 HubSpot 记录；HubSpot 链接 0 条，Project 链接 0 条；需求搜索“UAT”结果为 0；`view=files` 返回 403。
  `georges.admin@lifewood.com`（不负责本项目的 PM）：按 AIGC 现有规则，PM 可以看到所有项目，所以能看到 AIGC 项目本身；但 HubSpot 部分为空（Ticket 链接、Project 链接都是 0），没有补绑权限，只有 `sync` 操作；任何 HubSpot ID、工单正文和 UAT 需求都没有出现。
  `george@lifewood.com`（测试客户的 sales）：能看到自己的客户、项目、需求和 Project 链接；两张归属已变更的 Ticket 标题、阶段、交期都为 null，没有可用操作；它们的标题、新公司 ID、新 Project ID 在全部数据中都没有出现。交付页使用同一份摘要。
  “删除锁定时这一行不可见”只有离线测试覆盖，生产未单独测。）
  - 其他客户的 sales 看不到这个需求或项目。
  - 不管这个项目的 PM 看不到。
  - 删除锁定时这一行不可见。
- [x] S2-B8 受理后远端修改：标记 `remote_changed_after_acceptance`，进入复核，不自动覆盖。（2026-12-08 通过：经用户授权，把 UAT Project 的 `hs_target_due_date` 从 2027-01-06 改为 2027-01-13。一次轮询后，Project 链接为 `pending_review` + `remote_changed_after_acceptance`；本地项目 `due_date` 仍是 2027-01-06；同步作业 0 条。）
  - **体验问题：** 复核提示只写“HubSpot 项目有变化”，没有列出具体改了什么（例如交期 01-06 → 01-13）。PM 看不到差异，无法判断是否该保留本地内容，建议在提示中显示字段差异。**已修复（未部署）：** 复核中的 Project 在摘要里带 `reviewChanges`（名称、描述、截止日期、语种的“原值 → 新值”），归属变更时不返回；复核提示中列出这些差异。

## 4. S3 按语言任务建 Ticket

**生产（没有唯一属性）**
- [x] S3-F1 `HUBSPOT_CREATE_ENABLED=0` 时，不建单，没有任何 HTTP 写请求。（2026-12-08：S1/S2 期间一直是 CREATE=0 的只读模式，`hubspot_sync_jobs` 始终为 0 条，HubSpot 中也没有 AIGC 写入的记录。）
- [ ] S3-F2 只开 CREATE、不开 UNIQUE_VERIFIED，或者两个都开但属性不存在：拒绝建单，返回 `CREATE_UNAVAILABLE` 或预检失败，没有任何 HTTP 写请求。证据：审计和出站日志。**需授权进入写模式后才能测**

**生产（唯一属性建好、已设白名单、已授权进入写模式后）**

> 2026-12-08 进入写模式的准备与切换（用户批准）：
> - **只读核实：** token 属于私有应用 `65259733`（portal 246959968），具备 `crm.objects.tickets.write` 和 `crm.objects.projects.write`；本应用写入的属性历史中 `sourceId=65259733`，因此 `HUBSPOT_SOURCE_ID=65259733`；Sunny 在 HubSpot 的 owner 是 `167232244`（sunny.he@lifewood.com），按用户确认映射到 `sunny@lifewood.com`。
> - **Workflow 检查（HubSpot 网页只读，因为 API 无权限）：** Ticket 类 14 条、Project 类 7 条，都不会给客户发邮件。与建单相关的只有 “Annual Forecast | Date Change Alert”：交期等字段一经设置，10 分钟后给 Li Eon Yeong 和 Project 负责人发**内部**邮件；条件中排除名称含 “UAT” 的 Ticket。AIGC 建的 Ticket 名称为“项目名 · 视频名 · 语种”，UAT 项目以 “UAT TEST” 开头，所以不会触发。**上线提示：** 正式项目建单后会触发这封内部邮件。“Ticket billing quantity invoice prep” 未发布（关闭）。
> - **生产 env（已备份 `aigc.env.bak-uat-s3-20261208T062140Z`）：** `HUBSPOT_SOURCE_ID`、`HUBSPOT_OWNER_EMAILS`、`HUBSPOT_WRITE_PROJECT_ALLOWLIST=df429431…`（只含 UAT 项目）、`HUBSPOT_CREATE_ENABLED=1`、`HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED=1`、`HUBSPOT_POLICY_APPROVERS`。两把 UAT 审批密钥由用户持有，**仅限 UAT**，上线前换成两位真实审批人。Project 完成写回、Deseret 建 Project、Note 保持关闭。
> - **双审切换：** 以 admin@lifewood.local 执行，连接从 `readonly_poll` / 完成位 1 切到 `controlled_bidirectional` / 完成位 0（不自动关单），revision 2，审计 `hubspot.connection.changed`（审批人 uat-approver-1、uat-approver-2）。切换后完整轮询一轮：0 个 Ticket 作业，0 个 Project 作业，0 条错误日志。
- [x] S3-W1 每个语言任务恰好建一个 Ticket，带 `aigc_origin_key=task:<lpId>`，关联 UAT Project（1241）和 Primary 公司；派发标记记录确切目标（P42）。（2026-12-08 通过：sunny 为 UAT 项目新增日语任务 24923d9b，几秒内建出 Ticket **366696295154**，作业 1 次完成，`APPLIED_VERIFIED`，payload.target={company 378030854845, Project 929903283961}，链接为 `aigc_origin` / `synced`。HubSpot 回读：`aigc_origin_key=task:24923d9b…`，AIGC 管线 Not Started，owner 167232244，名称“UAT TEST - AIGC 同步联调 · UAT TEST - AIGC 同步联调 · Japanese”，Japanese / 45s / video_generation / 2027-01-06，关联 Project 929903283961（1241）和 Primary 公司 378030854845；写入方 INTEGRATION 65259733。原有两个任务已有 Ticket，没有重复建单。）
- [ ] S3-W2 回读时 Ticket 不在派发目标（同客户的其他公司或其他 Project）：不认领，转为结果不确定。
- [ ] S3-W3 Ticket 已是 Completed 时认领：转入回执复核（`verify_completion_receipt`），S4 不采信。
- [ ] S3-W4 白名单外项目的作业推后（`WRITE_SCOPE_EXCLUDED`），状态可恢复，不进入复核；需求级建单不插入占位链接。
- [x] S3-W5 在真实 HubSpot 上验证唯一约束：重复的 `aigc_origin_key` 被拒绝，冲突后按唯一键查回并认领。（2026-12-08 通过：直接用同一个 `aigc_origin_key` 再建一张，HubSpot 返回 **400 VALIDATION_ERROR**，提示“… 366696295154 already has that value”，该键下仍只有 1 张 Ticket。）
  - **发现缺陷（已在本地修复，未部署）：** HubSpot 对唯一值冲突返回 400，而不是规格设想的 409。原代码把 400 VALIDATION_ERROR 当作“已确认拒绝”：作业转为 `blocked` / `HTTP_400`，链接进入人工复核，不会自动按唯一键认领。只有在“发送前查重”之后到“建单”之间恰好有人建了同键 Ticket 时才会出现，结果安全（不会重复），但需要人工处理。修复：`runtime/hubspot-transport.ts` 新增 `isUniqueValueConflict`，写请求遇到 `aigc_origin_key` / `aigc_project_id` 的 “already has that value” 时按冲突处理（status 409），走“结果不确定 → 下一轮自动对账按唯一键认领”的既有路径。新增两项测试：传输层测试去掉修复时失败；作业层测试验证结果为不确定后，下一轮对账自动认领。

**仿真（完整逻辑）**
- [ ] S3-P1 每个语言任务恰好建一个 Ticket：
  - `aigc_origin_key=task:<lpId>`
  - 关联到 Project（1241）和 Primary 公司
  - 负责人取 `HUBSPOT_OWNER_EMAILS` 里映射的 PM
- [ ] S3-P2 响应超时或结果不确定：标记 `REMOTE_OUTCOME_UNKNOWN`，下一轮对账按唯一 ID 查回并认领为 `APPLIED_RECONCILED`（`runtime/hubspot-jobs.ts` `reconcileLink`），不重复建单。`ALREADY_CREATED` 只在发送前查重已找到同键 Ticket 时出现。
- [ ] S3-P3 唯一值冲突（409）：查重后认领；身份不符时返回 `CREATE_ID_CONFLICT`，多个匹配时返回 `CREATE_ID_AMBIGUOUS`。
- [ ] S3-B1 按阻断码逐一造场景验证：
  - `CREATE_TASK_UNAVAILABLE`：任务已终止或已交付
  - `CREATE_PROJECT_UNLINKED`
  - `CREATE_COMPANY_UNKNOWN`
  - `CREATE_PROJECT_CHANGED`：Project 已取消或移出管线
  - `EXISTING_TICKETS_PENDING`：还有存量 Ticket 未补绑或放行
  - `CREATE_OWNER_UNMAPPED`
  - `CREATE_MAPPING_AMBIGUOUS`
- [ ] S3-B2 尚未发送的建单作业在任务交付后被撤回，不会留下占位。
- [ ] S3-B3 策略降级时冻结：`running` 状态、尚未发送的作业也会被冻结，租约到期后不会自动复活。（P39）
- [ ] S3-B4 第 4 轮阻断项「写前发现换了公司」：冲突快照不能被原客户读到。

## 5. S4 Project 完成回写（需另行授权进入写模式）

- [x] S4-P1 全部任务交付且 Ticket 关闭后，Project 只 PATCH 一次，改为 Completed 并写入 `actual_completion_date`，回读核验结果为 `APPLIED_VERIFIED`。（2026-12-08 通过，`5b52d1d`。
  准备（用户批准）：撤回 S2-B4/B5 的移动，两张 Ticket 回到 UAT Project 和原公司，sunny 确认差异后恢复 `synced`；env `HUBSPOT_PROJECT_COMPLETE_ENABLED=1`；双审切换完成位 0 → 1（连接 revision 3）。
  流程：sunny 将 3 个语言任务分配给剪辑 brook、质检 ian-qa；brook 为每个任务上传 5 秒占位成片（“UAT TEST placeholder <语种>”）并提交质检；ian-qa 8 项清单全部通过；george 在「客户预览 → 提交结论」中选择验收状态 Accepted 并确认客户通过。
  结果：每次确认后几秒内生成对应的关单作业：英语 #2、日语 #3、中文 #4，均为 `APPLIED_VERIFIED`；HubSpot 回读三张 Ticket 都是 Completed / Accepted / actual_completion_date 2026-12-08，写入方为 INTEGRATION 65259733。最后一个任务交付后生成 `project_complete`，结果 `APPLIED_VERIFIED`；UAT Project 929903283961 阶段为 Completed（d742ec1d…），actual_completion_date 为 2026-12-08，阶段历史只有一次 AIGC 写入。期间没有其他作业，日志 0 错误。按 W-1 结论，UAT Project 没有关联 Deal，Accepted 不会触发开票通知。）
  - **体验问题（一次操作套了 4 层）：** “提交结论”弹窗本身已经是确认（必选验收状态，并有明确按钮），之后又弹出浏览器原生 `window.confirm`（`app/WorkbenchClient.tsx:9392`）、成功后的“操作结果”模态框（9405），而原弹窗没有自动关闭。建议去掉原生确认框，把“将写回 HubSpot Completed”的说明放在弹窗按钮旁；成功后自动关闭弹窗，改用自动消失的提示。**已修复并部署（`30a0bb8`，2026-12-08 18:14 UTC+8，部署前已备份数据库）：** 去掉 `window.confirm`；第一次点击只校验并在表单内显示确认条（写回说明 +「返回修改」/「确认提交」），确认期间说明框只读；成功后关闭弹窗并用自动消失的提示。
- [ ] S4-B1 期间新出现一个手工 Ticket：阻止结项。（P1-2）
- [ ] S4-B2 Ticket 被移出 Project，或者链接只剩历史（history-only）：不能算作完成证明，退回到交付证据判断。（第 4 轮）
- [-] S4-B3 结项后又新增任务：标记 `task_added_after_completion`。（2026-12-08 核对：**生产无法触发，上游已阻断。** sunny 打开已交付的 UAT 项目，「添加语言版本」按钮为禁用；服务端 `project.language.add` 和 `project.video.add` 对 已交付/已归档/已终止 的项目都返回 “Project is not available”（`db/backend.ts`）。因此正常业务流程中不会出现“结项后新增任务”。`runtime/hubspot-project-jobs.ts` 的 `task_added_after_completion` 复核是第二道防线，由 `tests/hubspot-project-sync.test.ts` 覆盖。没有为了测试在生产库里直接插入任务。）
- [ ] S4-B4 结果不确定：对账有退避（P38），按历史记录、公司和管线核验 `provesProjectCompletion`；旧载荷缺 `companyId` 时一律不放行。
- [ ] S4-B5 远端已被人手动改成 Completed：返回 `ALREADY_COMPLETED`；字段冲突时返回 `COMPLETED_CONFLICT`。
- [ ] S4-B6 策略降级或撤销授权（`completion_revoked_revision`）后，不再写入。
- [ ] S4-B7 客户停用后不写入（`LOCAL_SCOPE_CHANGED`）。

## 6. S5 Deseret 建 Project

**生产**
- [ ] S5-F1 开关全关时不建；没有 `aigc_project_id` 唯一属性时，预检拒绝，没有任何 HTTP 写请求。

- [ ] S5-B4 入队后客户、公司、Deal 或管线被改动，或公司已映射给其他客户：写前阻止（`CREATE_TARGET_CHANGED`）；立即回读和对账时客户变化的，不认领。
- [ ] S4-B8 某任务还有未结束的建单作业时不结项（`ticket_create_pending`）；只有 `Accepted` 的结单算证据。

**仿真**（生产暂不测 S5，待业务确认 Deseret 方案）
- [ ] S5-P1 一本书一个 Project：关联 Primary 公司（1299）和配置的 Deal（1238），`aigc_project_id` 为本地项目 ID。
- [ ] S5-P2 结果不确定时，下一轮对账按 `aigc_project_id` 查回认领（`APPLIED_RECONCILED`，`runtime/hubspot-project-jobs.ts`），并核验公司、管线和 Deal 归属。`ALREADY_CREATED` 只在发送前查重已找到同键 Project 时出现。
- [ ] S5-B1 首次建链前客户被停用：不建。（第 4 轮）
- [ ] S5-B2 没有配置 Deal 或公司：拒绝建，返回码明确。
- [ ] S5-B3 建好的 Project 回到 S1 轮询时被识别为“我方创建”，不重复受理。

## 7. 通用和运维

- [ ] G-1 令牌失效或缺少权限（403 `MISSING_SCOPES`）：同步暂停，界面有提示，不会把记录误判为远端已删除。
- [ ] G-2 限流（429）：有退避，不丢游标。
- [ ] G-3 `HUBSPOT_ENABLED=0` 一键关闭后，轮询和派发全部停止；重新开启后从游标继续。
- [ ] G-4 服务重启时有租约中的作业：作业被回收，不重复发送。
- [ ] G-5 日志和接口里不出现令牌和 HMAC 密钥。
- [ ] G-6 MySQL 预演：在生产库副本上复跑 0013→0016 迁移和 schema 校验。

## 8. HubSpot 侧副作用核对（测前完成）

- [x] W-1 「Acceptance Status = Accepted → 开票通知」Workflow 是否排除名称含 UAT 的记录？未排除的话，S4 关闭 UAT Ticket 时可能真的给财务发邮件，需要请管理员临时加排除条件。（2026-12-08 在 HubSpot 网页只读核对：Workflow 为 “AIGC Custom Project Accepted Ticket Invoice Notification”（新版编辑器，对象类型显示 N/A，已发布）。触发：任意 Ticket 的 Acceptance Status 变为 Accepted，**没有 UAT 排除**。流程：Ticket → 关联 Project（0-970）→ 该 Project 的 Deal（0-3）→ 分支：Deal 的 “AEO / GEO Service Model” 为 Custom Project 时，给 HS Revenue 发内部邮件“Custom project ticket accepted for invoice creation”；否则走 Fallback，不做任何事。API 核实：UAT Project 929903283961、930340470509 以及两家测试公司都没有关联 Deal，因此 UAT Ticket 被设为 Accepted 时不会发邮件。**上线提示：** 正式项目若关联了 Custom Project 的 Deal，AIGC 自动结单会触发这封给财务的开票通知，这正是业务预期，需提前告知财务。对象类型为 N/A 的其他 Workflow 涉及发票创建、联系表单、Lead 和 Deal，都不由 Ticket 或 Project 触发。）
- [x] W-2 Date Change Alert 已排除名称含 UAT 的记录。（已确认；条件为 “Ticket name doesn't contain exactly UAT”）
- [ ] W-3 「Closed Won → Project」只由 Deal 触发；测试中不建 Deal，所以不会触发。
- [x] W-4 「S-WF01 Draft → Not Started」对 AIGC 自动建的 Ticket 有什么影响（仿真无法验证，生产 S3 补测时观察）。（2026-12-08 观察 AIGC 建的 Ticket 366696295154 的属性历史：除 HubSpot 自动维护的字段外，只有 “Service Forecast | Initialize Calendar Date” 设置了 `service_forecast_as_of_date`；阶段仍为 Not Started，AIGC 关心的字段没有变化，AIGC 链接仍为 `synced`，没有标记。当前 Workflow 列表中已没有 S-WF01。另：私有应用在 HubSpot 中显示为 “BL4 Production Integration - Read Only”，但已具备写权限，名称容易误导，建议管理员改名。）

## 9. 收尾清理（需用户放行）

- [x] C-0 双审切回只读（2026-12-08 20:18:43 UTC+8）：admin@lifewood.local 执行，审批人 uat-approver-1、uat-approver-2；连接 `controlled_bidirectional` / 完成位 1 / revision 3 → `readonly_poll` / 完成位 1 / revision 4，审计 `hubspot.connection.changed`（nonce 79d54bb9…）。切换时作业 4 条，全部 `APPLIED_VERIFIED`，没有在途作业。切换后 1 秒，正在进行的那一轮轮询因连接 revision 变化而中止，日志 “HubSpot synchronization incomplete”（attempt 1），属于预期保护。
- [x] C-3 env 恢复到 UAT 前（备份 `aigc.env.bak-uat-wrapup-20261208T121942Z`，基准 `aigc.env.bak-uat-step1-20261208T022111Z`）：`HUBSPOT_ENABLED` 1→0，`CREATE_ENABLED` 1→0，`UNIQUE_REQUEST_ID_VERIFIED` 1→0，`COMPANY_CLIENTS`、`OWNER_EMAILS` 恢复为 `{}`；删除 `INTAKE_UNIT`、`INTAKE_PROJECT_ALLOWLIST`、`WRITE_PROJECT_ALLOWLIST`、`PROJECT_COMPLETE_ENABLED`、`POLICY_APPROVERS`。保留 `HUBSPOT_SOURCE_ID=65259733`（已核实的事实，关闭时不生效）。脚本核对：除保留键外与 UAT 前完全一致。重启后首页 200，HubSpot 日志 0 条（轮询已停）。
- [x] C-2 应用内删除 AIGC 测试客户（2026-12-08 20:24 UTC+8）：george 在「客户管理 → 更多 → 删除客户…」输入名称确认。预览：项目 1、语言任务 3、质检记录 3、交付记录 3、文件记录 6、保留共享对象 0。删除作业 `6cc9b976` 3 秒完成（`complete`，无错误）：记录 161 条，存储对象 9 个（6 个文件 + 3 份质检报告）全部 `done`。复查数据库：客户、项目、需求、视频、语言任务、文件、文件夹（71 个）、Ticket 链接、别名、同步作业均为 0。3 张 Ticket 写入墓碑（`hubspot_deleted_tombstones`）；Project 929903283961 的墓碑是保留的 `hubspot_project_links` 行（`paused_recycled`，业务引用清空，只留外部 ID），符合 §9.12 #10。审计 `business.permanent_delete_started` / `completed`。
- [x] C-1 归档 HubSpot 测试记录（2026-12-08 20:26 UTC+8，90 天内可在 HubSpot 恢复）：先只读列出公司和 Project 上的全部关联，确认没有 Deal、Contact 或其他 Ticket，且 8 条记录名称都以 “UAT TEST” 开头。归档 Ticket 366696295154、366705531623、366712880837、366831021803，Project 929903283961、930340470509，公司 378030854845、378111807199：全部返回 204，回读全部 404。
- [ ] C-4 考虑轮换 `HUBSPOT_BIND_HMAC_KEY`（`companies.write` 按用户决定保留）。
- [ ] C-5 待用户决定：是否收回 sunny 的单独权限 `integrations.hubspot.bind`。
- [ ] C-6 两把 UAT 审批密钥（`E:\aigc-ops-access\hubspot-uat-approvers\`）只用于 UAT；上线前换成两位真实审批人的公钥，UAT 私钥可销毁。

