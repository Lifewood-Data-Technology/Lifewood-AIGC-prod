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

- [ ] PRE-1 生产已部署 D-SYNC-1（3c5950e），迁移到 0016。（已完成）
- [ ] PRE-2 HubSpot 测试数据已建：公司 378030854845、Project 929903283961、存量 Ticket 366705531623。（已完成）
- [ ] PRE-3 Project 语种映射修复（"Mandarin Chinese" 等）已提交、推送并部署。**待用户授权**
- [ ] PRE-4 生产「客户管理」里已建客户「UAT TEST - Lifewood AIGC Sync」，负责人为 `george@lifewood.com`（sales）；处理 PM 为 `sunny@lifewood.com`。提前告知两人；PM 公共池上线前，新需求会分给最近登录的 PM，测试前请 sunny 先登录。**待用户操作**
- [ ] PRE-5 已配置环境变量：`HUBSPOT_INTAKE_PROJECT_ALLOWLIST=929903283961`（只收 UAT Project，§9.17）、`HUBSPOT_COMPANY_CLIENTS`、`HUBSPOT_INTAKE_UNIT=project`、`HUBSPOT_ENABLED=1`，连接保持 `readonly_poll`。脚本：`enable-project-readonly.sh`（须先加上白名单）。
- [x] PRE-9 删除 12-07 Ticket 受理试运行留下的 17 条纯暂存 Ticket 链接（2026-12-08 完成，已备份）。
- [ ] PRE-6 已确认 HubSpot Workflows 对 UAT 记录的副作用（见第 8 节），尤其是 Acceptance Status=Accepted 触发的开票通知。
- [ ] PRE-8 写模式前设置 `HUBSPOT_WRITE_PROJECT_ALLOWLIST` 为 UAT 项目的本地 AIGC 项目 ID，确保其他项目只读。
- [ ] PRE-7 仿真代理已补齐写接口：属性定义（可切换 `hasUniqueValue`）、建 Ticket（可注入 409 冲突、超时、5xx）、Project 的建和改、按 `aigc_origin_key` / `aigc_project_id` 搜索。

## 2. S1 Project 受理（生产 + 仿真）

**主流程**
- [ ] S1-P1 UAT Project 在一个轮询周期内进入「需求受理」，字段正确：
  - 语种 en-US 和 zh-CN（需 PRE-3），交期 2027-01-06，客户正确。
  - 证据：`hubspot_project_links` 一行，`request_id` 非空。
- [ ] S1-P2 需求的来源显示「HubSpot 项目 #929903283961」，sales（客户负责人）和 PM 都能看到。

**边界**
- [ ] S1-B1 公司未映射：进入待分配区，带 `missing_company` 标记，不归属任何客户，sales 看不到。（仿真；生产因白名单只收 UAT Project）
- [ ] S1-B14 受理范围（§9.17）：白名单外的真实 Project 不写任何行，需求受理里看不到；已收进的链接不受范围影响。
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

- [ ] S2-P1 PM 受理后，HubSpot Project 只绑定一个新的 AIGC 项目（P09），并写审计。重复点受理是幂等的，不会生成第二个项目。
- [ ] S2-P2 存量 Ticket 366705531623 出现在「待补绑」里，补绑到英文语言任务后状态为 `synced`。
- [ ] S2-P3 换一个场景：「放行」存量 Ticket，它记入 `released_ticket_ids`，建单闸门打开。
- [ ] S2-B1 补绑不在该 Project 下的 Ticket：409 `TICKET_NOT_IN_PROJECT`。
- [ ] S2-B2 补绑语种不一致的 Ticket（例如把 English 的 Ticket 绑到中文任务）：409 `TICKET_LANGUAGE_MISMATCH`。未映射的语种同样返回这个错误。
- [ ] S2-B3 补绑一个已交付但未关闭的 Ticket：带 `delivered_before_link` 标记，界面显示提示。
- [ ] S2-B4 Ticket 被移到同一客户的另一个 Project：标记 `ownership_changed`，原项目差异接口 409，不泄露正文。（第 4 轮阻断项）
- [ ] S2-B5 Ticket 被换到另一家公司：同上，交付视图和交期也一起隐藏。
- [ ] S2-B6 「确认复核」只清除可以确认的原因；旧链接确认后转为 `history_only`；冻结但从未发送的写入被清除（P41）。
- [ ] S2-B7 权限：
  - 其他客户的 sales 看不到这个需求或项目。
  - 不管这个项目的 PM 看不到。
  - 删除锁定时这一行不可见。
- [ ] S2-B8 受理后远端修改：标记 `remote_changed_after_acceptance`，进入复核，不自动覆盖。

## 4. S3 按语言任务建 Ticket

**生产（没有唯一属性）**
- [ ] S3-F1 `HUBSPOT_CREATE_ENABLED=0` 时，不建单，没有任何 HTTP 写请求。
- [ ] S3-F2 只开 CREATE、不开 UNIQUE_VERIFIED，或者两个都开但属性不存在：拒绝建单，返回 `CREATE_UNAVAILABLE` 或预检失败，没有任何 HTTP 写请求。证据：审计和出站日志。**需授权进入写模式后才能测**

**生产（唯一属性建好、已设白名单、已授权进入写模式后）**
- [ ] S3-W1 每个语言任务恰好建一个 Ticket，带 `aigc_origin_key=task:<lpId>`，关联 UAT Project（1241）和 Primary 公司；派发标记记录确切目标（P42）。
- [ ] S3-W2 回读时 Ticket 不在派发目标（同客户的其他公司或其他 Project）：不认领，转为结果不确定。
- [ ] S3-W3 Ticket 已是 Completed 时认领：转入回执复核（`verify_completion_receipt`），S4 不采信。
- [ ] S3-W4 白名单外项目的作业推后（`WRITE_SCOPE_EXCLUDED`），状态可恢复，不进入复核；需求级建单不插入占位链接。
- [ ] S3-W5 在真实 HubSpot 上验证唯一约束：重复的 `aigc_origin_key` 被拒绝，冲突后按唯一键查回并认领。

**仿真（完整逻辑）**
- [ ] S3-P1 每个语言任务恰好建一个 Ticket：
  - `aigc_origin_key=task:<lpId>`
  - 关联到 Project（1241）和 Primary 公司
  - 负责人取 `HUBSPOT_OWNER_EMAILS` 里映射的 PM
- [ ] S3-P2 响应超时或结果不确定：标记 `REMOTE_OUTCOME_UNKNOWN`，之后按唯一 ID 查回并认领为 `ALREADY_CREATED`，不重复建单。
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

- [ ] S4-P1 全部任务交付且 Ticket 关闭后，Project 只 PATCH 一次，改为 Completed 并写入 `actual_completion_date`，回读核验结果为 `APPLIED_VERIFIED`。
- [ ] S4-B1 期间新出现一个手工 Ticket：阻止结项。（P1-2）
- [ ] S4-B2 Ticket 被移出 Project，或者链接只剩历史（history-only）：不能算作完成证明，退回到交付证据判断。（第 4 轮）
- [ ] S4-B3 结项后又新增任务：标记 `task_added_after_completion`。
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
- [ ] S5-P2 结果不确定时按 `aigc_project_id` 查回认领（`ALREADY_CREATED`），并核验公司、管线和 Deal 归属。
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

- [ ] W-1 「Acceptance Status = Accepted → 开票通知」Workflow 是否排除名称含 UAT 的记录？未排除的话，S4 关闭 UAT Ticket 时可能真的给财务发邮件，需要请管理员临时加排除条件。
- [ ] W-2 Date Change Alert 已排除名称含 UAT 的记录。（已确认）
- [ ] W-3 「Closed Won → Project」只由 Deal 触发；测试中不建 Deal，所以不会触发。
- [ ] W-4 「S-WF01 Draft → Not Started」对 AIGC 自动建的 Ticket 有什么影响（仿真无法验证，生产 S3 补测时观察）。

## 9. 收尾清理（需用户放行）

- [ ] C-1 删除 HubSpot 测试记录：公司、Project、全部 UAT Ticket。
- [ ] C-2 走应用的删除流程删除 AIGC 测试客户及其项目。
- [ ] C-3 从 env 里移除测试映射；决定 `HUBSPOT_ENABLED` 和 `HUBSPOT_INTAKE_UNIT` 的最终值。
- [ ] C-4 考虑轮换 `HUBSPOT_BIND_HMAC_KEY`（`companies.write` 按用户决定保留）。

