# HubSpot Ticket 接入与受控修订

Gate 2 评审稿 · 2026-12-05　基线 `feat/hubspot-integration @ cdb41b02bab30a94a1183e0cf237d4ed617c1203`。本文的接口、DDL、预算及验收断言供 Gate 3 实施。图库只使用人工合成的工单、人员代号、项目和公司。

2026-12-07 补订：新增 §7.1 导航与页面结构（含决策记录 D-IA-1、D-IA-2、D-IA-3）及 §8 对应验收行，其余章节不变。

2026-12-07 二次补订：新增 §9「按 Project 受理与 AIGC 建单」（决策记录 D-SYNC-1）。§9 与前文冲突时以 §9 为准；§9 未提及的规则（锁序、租约、作业队列、拒收分流、回声识别、删除墓碑）全部沿用前文。

## 1　证据与基线差异

联合方案记录 Portal 246959968 的 94 条 Ticket。视频 86、SEO 3、网站 2、其他 1、空服务 2。Completed 62、Draft 11、In Progress / Client Review / Rework 各 6、Not Started 2、Ready for Delivery 1。78 条历史交期、17 条有正文、0 条有片数、16 条缺语种。阶段活跃候选最多 21 条，仍须逐单校验服务和归属。属性依据用户提供的 hubspot-ticket-properties-schema.json，导出于 2026-12-05T06:35:27.538Z，SHA-256 为 `01cfa320ff2485864b56ed544bc85e054592ce89a5f13715a86cea03c9ca07a3`。条件必填来自 Gate 1 Chrome 勘察，Create 弹窗必填仍待确认。aigc_language 为单选，门户有自定义对象「关联项目」。Gate 5 评估它的 objectTypeId、主键、Ticket 关联方向/基数及最小只读权限，作为项目级锚点。上线前以人工核准的本地项目和语言任务作为绑定范围。

对比 D:/lifewood-aigc-production-workbench 的当前工作副本（含未提交及非忽略新增），旧 HEAD 为 `eca82fa5545b1ee3df0fcbf7e4e8c655c253d6ed`，旧仓无 cdb41b0 对象。两侧按 git ls-files --cached --others --exclude-standard 取 app、db、lib、runtime、scripts、tests、package.json，CRLF→LF 后按内容比较。共存 360 项，290 同、70 异，旧仓独有 378、基线独有 131（两边测试树不同）。当前仓库根目录无 AGENTS.md，使用会话中用户提供的全局规则。

| 文件 / 范围 | 实际核查（SHA-256 前 12 位，基线 / 旧工作副本） | 前置或本轮处置 |
|---|---|---|
| 2.5 / 3 · UI 与协作验收 | Claude（t7t）主导前端 UI 修改与 Chrome 视觉闭环，保持原生信息密度，覆盖加载、空态、错误、禁用、差异态、键盘焦点与多端布局 | 1440 / 1366 / 390 视口、中英及明暗实拍。Codex（t7s）主导后端、0014、隔离测试与压测；Gemini 总控复测，组织跨模块交叉复审，Claude 与 Codex 互审界面和后端契约 |
| runtime/server.ts | cba74a104c5b / f7ec2e229b8f。基线有 publicIngress、trustedProxy 互斥及 Deseret 维护器启停 | 沿用现有可信入口及鉴权链，增加 worker 启停；整文件回移会丢失公网保护 |
| lib/request-security.ts、runtime/trusted-proxy.ts | 分别同为 37969b842ff4、5c3482220500。trusted-proxy 虽在旧仓未跟踪，内容已合入 | 无需 cherry-pick |
| lib/server-auth.ts、runtime/audit-request.ts | a1d5dc57aa50 / e2fc26d4c187，1afc3a89ee1a / b8e329d9bedc | 复用基线精确路由、身份剥离、响应审计 |
| app/WorkbenchClient.tsx、PM 工作区、db/backend.ts | backend 726b833d974e / 9e4e2da62f5b；基线已有 Phase 1 签批、人员安排和规划并发 | 仅在基线增补专用动作；上传恢复、预览、制作工作区修正单独评估 |
| db/business-deletion*、direct-upload*、runtime/wasabi.ts、db/mysql/config.ts、sql.ts、package.json、旧测试入口 | 两侧存在非迁移差异；基线有删除保护、直传及 prepared 限额 | 使用基线事务与权限；无必需前置拣选，不引入旧部署和测试脚本 |
| migrations.mjs、schema-contract.json、verify-schema、cleanup-inventory | 基线注册到 0013，旧设计以 0008 收尾 | 从基线追加 0014、契约及清理登记 |
| 已发布 0001–0013 | 0009 Deseret 接入、0010 归档、0011 状态修复、0012 来源追踪、0013 task-share-review。0013 发布摘要 9b34a55fe093a0658dc88462c259509507199fea9a31fff01d62b1f2f59f1457 | 冻结原字节、编号和摘要；禁引入旧 0008/0009 方案 |

视觉锚点为 SalesProjectBriefModal（WorkbenchClient.tsx:3612）和 ProjectRequestsPage（5027）。工单信息、交付规格和文档作为现有弹窗分区；状态徽章、差异弹窗、附属来源标签嵌入 AIGC 工作台。纸底 #FAFAF7、主绿 #045538、深底 #15231E、墨色 #18342A、暖提示 #FFF0D4 / #744516。移动端单列，弹窗内容独立滚动。视觉锚点只约束组件外观，不约束页面归属与菜单位置，后者以 §7.1 为准。

## 2　Ticket ↔ AIGC 字段与状态

2539430644 是 hs_pipeline，工单 id 独立按字符串传输。只允许 Ticket，Portal、管线、内部服务值都精确匹配。初次发现 Draft、历史 Completed、其他管线均不建待办。已绑定单逐 ID 单独查，退 Draft、改非视频、归档或移管线则 paused_scope_mismatch，停出站。非视频留痕仅在有业务归属的既有链接下可见。未知阶段待核。

| 外部输入 | 入站保存 / AIGC 落点 | 写回或保护 |
|---|---|---|
| id、archived、hs_merged_object_ids、hs_lastmodifieddate、hs_pipeline、hs_pipeline_stage | 主键、别名、改动时刻和阶段逐单验证；ID 不转 JS Number | 只写获准的目标阶段 |
| subject、content | title；原始正文原样留存（区分 null、空串与缺字段）；requirements 保留来源 | 不上传拼装文案 |
| Primary Company、hubspot_owner_id | 关联 ID + 已核准客户映射；owner ID 映到启用的本地销售；展示 Primary 标签。公司读取 403 时使用经验证 Workflow 的关联线索，再用可信映射复核 | 缺客户挂 missing_company；缺 owner 待认领。凭公司名/联系人文本不得创建归属 |
| createdate、最近客户回复 | 时间信息只读；属性清单未给出最近回复的已确认内部名，缺失留空 | 不写 |
| hs_ticket_priority、service_type | LOW/MEDIUM → standard，HIGH → high，URGENT → urgent；原值保留。严格检查 video_generation | standard 不足以反推 LOW/MEDIUM；原值优先 |
| aigc_language | 单选→language_codes；异常多值/未知值留在 raw_snapshot，unmapped_language 只读，空语种待确认 | 本地多语须显式择主或省略此属性；禁止默认取第一个 |
| aigc_video_duration、aigc_video_style | 按原始枚举入规格；Custom / Other 不推算 | 仅表列枚举，可保留外部原值 |
| planned_video_quantity | 空串/null 与明确的 0 分别保存，均挂 missing_quantity，videos_json='[]'；负数、小数、超业务上限待核。PM 核定正整数后建逐片规格 | 不默认为 1，不把空序列化成 0 |
| aigc_start_date、target_completion_date | schema 类型 datetime。保留原始时间和 external_due_date，按业务时区取日历日。历史日期放行并挂 past_due_date。缺失或无效则保留外部原值并挂 missing_due_date，停在 staging，不创建请求 | 界面显示外部原值；PM 必须显式核定有效排产日；只提交核定日期。时区及午夜往返在 Gate 5 校核 |
| actual_completion_date、acceptance_status、acceptance_date | 两个日期为 datetime；保存原始时间与本地交付收据 | 仅在已获准的完成动作提交；可选日期空则省略 |
| aigc_rework_required、rework_reason、rework_status、rework_notes、hold_reason | 保留外部布尔值、7 项多选原因、3 项状态、意见与选填挂起原因。布尔缺失与 false 分开 | 首版只读。销售修改意见保存在本地反馈；将来专项开启返修写回时，多选去重并按属性顺序用分号连接 |
| 参考文档 / Note | 浏览器直传 Wasabi，单个需求文档 ≤25 MB，本地留 request_revision、object_key、checksum 与权限 | 默认仅本地时间线。单独获准启用 Note 后仅附 AIGC 受控深链及回执 ID，禁文件名、人名、签名 URL、正文和存储键 |

**原文稀疏。** content 为空时按名称、服务、语种、时长、风格、片数、目标日期固定顺序拼摘要，缺值标待核定。PM 分开显示「原始 Ticket description」与「[系统按结构化字段拼装]」。提炼器标注 original_content / structured_fallback；原始快照和外部 Note 都不得用派生说明冒充客户原文。

**同步摘要。** 固定版本、白名单键序、UTF-8 JSON、显式存在位；枚举保持大小写，多选去重按选项顺序归一，日期/数量规范化可比投影。原始值另存。SHA-256 仅计算规范原始业务属性，排除本地文案、抓取时间、版本计数；修改时间独立作并发证据。写后 GET 带 propertiesWithHistory；按 §3.3 核清写入次序后才以同一完整投影登记 last_outbound_hash；比较期望变更与未写字段，第三方附带差异进入 pending_review。回声匹配才标 ignored_echo。

### 2.1　语言对照（25 个源值；16 个映射到本地代码，9 个为 unmapped_language）

| HubSpot 内部值 | 默认制作代码 | 受理规则 |
|---|---|---|
| English | en-US | 默认地区，PM 可核定具体地区 |
| Chinese - Mandarin | zh-CN | 直接映射 |
| Chinese - Cantonese | yue-HK | 直接映射 |
| Japanese | ja-JP | 直接映射 |
| Korean | ko-KR | 直接映射 |
| Malay | ms-MY | 直接映射 |
| Indonesian | id-ID | 直接映射 |
| Thai | th-TH | 直接映射 |
| Vietnamese | vi-VN | 直接映射 |
| Filipino / Tagalog | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |
| Burmese | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |
| Khmer | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |
| Lao | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |
| Spanish | es-ES | 默认地区，PM 可核定具体地区 |
| French | fr-FR | 直接映射 |
| German | de-DE | 直接映射 |
| Portuguese | pt-BR | 默认地区，PM 核实 |
| Italian | it-IT | 直接映射 |
| Dutch | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |
| Polish | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |
| Russian | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |
| Arabic | ar-SA | 默认地区，PM 核实（历史任务的无地区代码 ar 仍视为同一语种） |
| Hindi | hi-IN | 直接映射 |
| Turkish | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |
| Other | — | unmapped_language，锁定远端原值，PM 核定实际制作语种 |

English、Spanish、Arabic、Portuguese 四项均挂 `default_region_assumed`。2026-12-07 勘误：Arabic 已改为默认 ar-SA，`sameHubSpotLanguage` 把历史任务的 ar 视为匹配，前端可选语种为 19 个本地代码（16 个 HubSpot 映射代码，加前端补充的 en-GB、zh-TW、es-419），ar 仅作历史只读标签；本地明确核定后保留决策。外部属性始终使用原始无地区枚举。反向 en-US / en-GB → English；es-ES / es-419 → Spanish；ar-SA / ar → Arabic。保留本地已核准的地区，重拉不能重置。zh-TW 仅指繁体书写，不能据此猜出口语，须显式选口语或省略该属性。其他 13 个映射代码按表反查。用户补发口径优先于早期 English → en-GB。Indonesian 与 Vietnamese 均可映射；Filipino / Tagalog 是一个选项。hs_ticket_language_ai_tag 不参与制作语种映射。

### 2.2　受控枚举及阶段

- `acceptance_status`（5）　`Not Submitted`、`Under Review`、`Revision Required`、`Partially Accepted`、`Accepted`
- `aigc_rework_required`（2）　`true`、`false`
- `aigc_video_duration`（10）　`5s`、`10s`、`15s`、`30s`、`45s`、`60s`、`90s`、`120s`、`180s`、`Custom`
- `aigc_video_style`（9）　`Corporate`、`Lifestyle`、`Medical`、`UGC`、`Social Media`、`Promotional`、`Educational`、`Other`、`Custom`
- `hs_ticket_priority`（4）　`LOW`、`MEDIUM`、`HIGH`、`URGENT`
- `rework_reason`（7）　`Client Requirement Change`、`Quality Issue`、`Content Error`、`Language / Localization Issue`、`Style Mismatch`、`Technical Issue`、`Other`
- `rework_status`（3）　`Pending`、`In Rework`、`Rework Completed`
- `service_type`（5）　`video_generation`、`website_development`、`hosting_and_website_care`、`seo_aeo_geo`、`other`

**Policy B 已定案。** 入站识别全部九阶段。首版出站只在符合条件时从 submitted 外建 Not Started，以及在本地完成交付后写 Completed。以下“来源”指写前 GET 读到的远端阶段。

| HubSpot 阶段 | ID | 入站识别与本地处理 | 首版出站契约 |
|---|---|---|---|
| Draft | 4324594375 | 首次发现跳过；已绑定退回 Draft 保留快照并暂停 | 不建 Draft；尝试关单转人工 |
| Not Started | 4243065534 | 按 §3.1 校验接单条件 | 可选外建的唯一初始阶段；允许从此阶段直结 Completed |
| In Progress | 4243065535 | 外部阶段只读徽章，保留快照 | 允许作为关单来源 |
| Internal Review | 4243065536 | 外部阶段只读徽章，保留快照 | 不在关单来源白名单，转人工 |
| Ready for Delivery | 4243065537 | 外部阶段只读徽章，保留快照 | 允许作为关单来源 |
| Client Review | 4243065538 | 外部阶段只读徽章，保留快照 | 允许作为关单来源 |
| Rework | 4247902939 | 展示外部返修徽章与原因，进入 pending_review 提示核对，暂停自动关单 | 首版不写；关单转人工 |
| On Hold | 4243065540 | 展示「HubSpot 外部挂起」徽章，暂停该工单的自动关单及所有出站写入 | 首版不写；关单转人工 |
| Completed | 4243065539 | 历史仅显式补绑；已绑定单核对回执，永不反推本地交付 | 仅作最终关单目标；已完成且证据一致则幂等，冲突转人工 |

四个只读生产阶段均不设出站位。外部徽章不改变本地规划、QC、签批、返修或暂停状态。Rework / On Hold 的快照与阻断独立于出站开关，§4 的预留位不改变首版行为。

## 3　事务边界、受理与写回

**驱动契约。** cdb41b0 的 db/mysql/driver.ts:22–33 在每个交互事务开始时于同一池连接执行 `GET_LOCK(CONCAT(DATABASE(), ':lifewood-batch'),30)`，设置 SERIALIZABLE 后才 beginTransaction，finally 释放命名锁。Statement.bind（约 213 行）接受 null、string、有限 number，拒绝 Buffer。0014 的全部模板通过 `env.DB.transaction(async c => c.execute(SQL, binds))` 的原始 mysql2 连接执行，包括 FOR UPDATE、ON DUPLICATE KEY、BINARY(32) 摘要绑定。复合事务在同一回调依次 await；禁止回调内再调用会另开连接的 db.prepare/batch/guardedMutation。基线权限、审计与通知所需语句在此连接上执行固定等价文本。事务内不联网。

Gate 3 在原 transaction/acquireBatchLock 上增加受限的锁等待参数，默认值仍为 30 秒。Webhook E01 选 2 秒（允许 2–3 秒），原锁名称、隔离级别及 finally 语义一致。超时返回 503 + Retry-After；禁止用 Promise.race 包装后台仍可能提交的 30 秒请求。进程内或数据库连接租约只负责选出一个 worker，不能替代全库锁。监测锁等待/持有时间，E01 事务只做有界回执登记。

### 3.1　轮询、暂存、修订

1. 定时/手动同步共享 lease_owner（每次新 UUID）、固定 windowStart/upper/after 与活跃链接游标。按页取远端快照在事务外进行，**每单一个短事务**：C01 校核连接身份、租约及模式，校验 scope、主/合并 ID 墓碑，按 L01 → L02 查链接，以对象身份、原始 hash 和本地版本幂等提交。整页每项都已持久处理或明确忽略后，**最后独立小事务**持 C01 核对旧游标、租约及数据库时钟，以 C06 推进；一单失败不推进，崩溃重读已提交项无副作用。重叠窗覆盖边界时刻，同毫秒满页按 ID 切片或报警保留水位。另按 L03 逐 ID 复核已绑定单，覆盖移管线、退 Draft、归档与合单。60 秒租期、20 秒续租、10 秒网络超时为初始配置。
2. 首次发现的活跃视频单需要**可用本地客户、启用的销售归属、有效外部日历交期、至少一项受支持制作语种**。缺任一项仅写 link（staging）、alias 和缺项 flags，不写 request、revision 或待受理通知。PM 授权范围内的暂存记录单列，不能立项；暂存不开放给没有客户范围的销售。历史有效交期放行并标记，缺量挂旗但不阻塞其余条件齐全的入站。补齐后在一次单工单事务内写 B02、B04、L06、审计及通知；重复投递返回同一请求。已建请求若远端后来缺项，保留原业务版本进 pending_review，禁止用空值覆盖。
3. 新创建模式为 `hubspot_intake`。B04 入站主体固定 `hubspot:ticket`，真实销售修订走单独的既有具名修订写入。Gate 3 必审 backend.ts:5741（pm_direct 仅限符合派单条件的负责人直建）、5784（分别复查销售归属、上传能力和创建模式）、5822（legacy-only 文档 CAS；HubSpot 单只在受控 submitted 修订内明确授权，不能泛化为所有非直建）、6211（pm_direct 专有文档集守卫；外部修订以快照、文档版本与 planning CAS 防分析漂移）。逐分支测试 legacy / pm_direct / hubspot_intake，回归现有人工表单与 rejected / needs_supplement 重提。
4. 未受理、未发生本地或规划修改且无出站作业的外部变化可追加新修订。新增 sales.project_request.revise_submitted 限本人且 requests.create，带 revision、plan_version、recycle_revision。B03 根据变化字段对旧 planning_json 做最小合并，仅删除依赖已变输入的裁决/分析引用；规划内容变化才推进 plan_version。在同一修订事务内，B05 读取上一版有效文档，逐条用 B09 将元数据带入新版本。每条分配新 ID 与创建时间，保留原 object_key、校验值与上传者。每次须插入一行，否则回滚整次修订。已规划/受理、存在未确认写回、过期版本一律保留 base/local/remote，进入 pending_review。裁决时重取双方版本，冲突 409 保留输入。已立项的远端更新只记变更申请。正式立项继续走 project.request.accept，有效排期、片数、制作语种及分析裁决均须核定。
5. 轮询、Webhook 后的读取和绑定复核均按 §2.2 保存有权记录的外部阶段快照。单纯阶段变化更新快照与徽章，不据此创建业务修订或推进制作。Rework 将符合准入的活动链接置 pending_review；On Hold 将外部挂起原因持久化到链接核查标记。缺少准入字段时保留 staging 及对应标记，不提前创建请求。每次入队、派发均检查当前快照、标记及待核状态。远端解除挂起后重新 GET 并复核范围、版本和待核原因，不回放挂起期间的动作。

### 3.2　工单范围与历史绑定

每个 Ticket 对应一个 (project_id, language_project_id)；明确选整项目时后者为 NULL。同一项目可有多个各自独立的单语 Ticket。未绑定项目时 __uq_scope 返回 SQL NULL；已绑定时对含 JSON null 的完整元组计算哈希，因此整项目占位最多一行。B07 锁项目，B08 验语言任务归属，L04 枚举该项目既有范围。整项目占位与任何语种范围互斥；两个不同语言任务可共存，同范围重复绑定返回 409。单 Ticket 限一个活动范围。变更范围需带原版本显式确认，再次验证客户和删除锁。

补绑 lookup / confirm 均要求角色 project、projects.manage、`integrations.hubspot.bind` 及目标项目管理范围。能力仅授业务项目负责人/经理，Sales、system 永不授予。只读 lookup 验目标并写第一条审计；服务端签发 5 分钟 HMAC 票据，绑定 actor、projectId、languageProjectId 或整项目、外部 ID、远端 hash/mtime、本地版本、用途、nonce、到期时间。confirm 校验 HMAC/时限、重读远端、租约与权限，再以唯一范围及幂等收据原子补绑并写第二条审计。重放同一成功请求返回原收据，ID、范围或版本变化报 409。历史 Completed 进入 history_only，不进队列。

成片签批沿用 signoffAuthority、当前文件及 workflow_revision、Deseret 出版方签批。sales.customer_feedback 的修改意见按原业务动作保存在本地。project.deliver 只聚合**此 Ticket 关联范围**内的必需成片；集合须非空，全部完成当前版本签批及交付。整项目占位才覆盖全项目。actual_completion_date 取使该范围完成的最后一份交付回执日期，acceptance_status 须为 Accepted。可选 acceptance_date 留空则省略，填写时须为有效日历日期且不早于回执日。Partially Accepted 进 pending_review，其他非确认值禁止关单。本地资格由这些证据决定，远端来源另按 §3.3 校验。

### 3.3　远端写入与结果不确定

首版阶段写回仅有两条路径。① 已提交（submitted）且获准外建的需求创建 Not Started，草稿与本地修订不生成阶段写回。外建要求 controlled_bidirectional、独立建单能力及可检索且可写的门户唯一属性 aigc_origin_key，以本地请求稳定 ID 查重；该属性未就绪时关闭自动外建。② 已关联 Ticket 的 project.deliver 满足 §3.2 后，按 Bit 0 请求写 Completed。外建与 Bit 0 独立。Note 默认只记本地时间线，未来独立授权的 Note 能力只附受控深链与回执 ID，不能借此写阶段。

**Completed 写前分支。** GET 确认对象、范围、版本后，仅允许远端 Not Started、In Progress、Ready for Delivery、Client Review 四个来源直接 PATCH Completed 及验收字段。首要验证路径为 `Not Started → Completed`。远端 Draft、Rework、On Hold、Internal Review 或未知阶段均停止写入，保留快照并进入 pending_review 人工核对；已暂停的链接保留原暂停原因，并在核对事项中登记关单冲突。远端已 Completed 且范围、验收字段及回执证据一致时返回幂等结果，零 PATCH；证据冲突或不足时进入 pending_review。门户明确因阶段规则拒绝直结则记录拒收依据并转人工，限流和结果未知按 §5 分流，严禁自动补写任何中间阶段。外部结果不回滚已完成的本地交付。

入队和 J08 派发前都以 C01 重读连接。里程碑 PATCH 同时要求 `mode='controlled_bidirectional'`、对应 bit 已开启、当前版本已获准使用该目标，以及来源、范围、冲突和权限检查通过。调用者通过通用 patch、后台重试或手动同步均不得绕过这些条件。Gate 5 核查通过前，服务器只接受首版目标，不因预留位存在而启用 Rework / On Hold。将来经专项批准的 Rework 动作仍须校验来源 Client Review、至少一项 rework_reason、非空 rework_notes 与 Pending / In Rework 状态；获准的 On Hold 动作须验证活跃非终态，hold_reason 可选。两者均需显式业务意图，不从原销售反馈或本地暂停自动推导。

每次 PATCH/Note 前 GET 主 Ticket，核验 portal、archived、hs_merged_object_ids、pipeline、service_type、当前 stage、mtime、范围与 expected_revision。主键变更先处理别名，拒绝任意外部重定向。写前短事务再检查租约、开关、回收/停用和版本，J08 先提交 dispatched_ms 才发 HTTP。PATCH 后 GET 时用 `propertiesWithHistory` 请求所写字段、阶段和关键范围字段，以写前历史基点、期望值、时间及可得 sourceType/sourceId 比较期间各版本；即使最终值相同也检查第三方插队。历史缺项、归属不可辨、同刻顺序不清或有未写字段漂移，即保留证据进 pending_review。仅完整证据吻合时更新 last_outbound_hash 并忽略回声。写操作收到能证明整次未生效的拒收回执时按 §5 J13 处理。超时、中断、5xx 或丢失响应时保留派发证据并只读对账。

## 4　0014-hubspot-integration.sql 完整建表草案

六张表采用 InnoDB 和 utf8mb4_0900_bin。模式、状态、动作和别名类型使用 VARCHAR(32)，索引按全值。长正文/原始 JSON 不入检索索引，保留 0001–0013 既有前缀索引。引用存在性、作用域和删除顺序由同库事务与 verify-schema 保证。业务 ID 按字符串绑定，哈希按 32 字节 Buffer 绑定。主键/别名索引哈希使用与 0001 相同的 UTF-8 JSON_ARRAY 序列化。

```sql
CREATE TABLE hubspot_connections (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  portal_id VARCHAR(255) NOT NULL,
  pipeline_id VARCHAR(255) NOT NULL,
  mode VARCHAR(32) NOT NULL,
  outbound_milestones TINYINT UNSIGNED NOT NULL DEFAULT 1,
  cursor_json LONGTEXT NOT NULL,
  lease_owner VARCHAR(255) NULL,
  lease_until_ms BIGINT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  singleton TINYINT NOT NULL DEFAULT 1,
  UNIQUE KEY uq_hs_singleton (singleton),
  CHECK (singleton=1),
  CHECK (mode IN ('off','readonly_poll','controlled_bidirectional')),
  CHECK (outbound_milestones BETWEEN 0 AND 7),
  CHECK (JSON_VALID(cursor_json) AND revision>0),
  CHECK ((lease_owner IS NULL) = (lease_until_ms IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_object_links (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  external_object_type VARCHAR(32) NOT NULL DEFAULT 'ticket',
  external_object_id VARCHAR(255) NULL,
  hs_merged_object_ids LONGTEXT NOT NULL DEFAULT ('[]'),
  client_id VARCHAR(255) NULL,
  request_id VARCHAR(255) NULL,
  project_id VARCHAR(255) NULL,
  language_project_id VARCHAR(255) NULL,
  head_sequence_no BIGINT NULL,
  binding_mode VARCHAR(32) NOT NULL,
  sync_state VARCHAR(32) NOT NULL,
  external_due_date VARCHAR(255) NULL,
  raw_snapshot_json LONGTEXT NOT NULL,
  conflict_snapshot_json LONGTEXT NULL,
  intake_flags_json LONGTEXT NOT NULL,
  inbound_sync_hash BINARY(32) NULL,
  last_outbound_hash BINARY(32) NULL,
  remote_modified_ms BIGINT NULL,
  base_request_revision BIGINT NULL,
  base_plan_version BIGINT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  __uq_scope BINARY(32) GENERATED ALWAYS AS
    (IF(project_id IS NULL,NULL,UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,project_id,language_project_id) AS CHAR CHARACTER SET utf8mb4),256)))) STORED,
  __uq_origin BINARY(32) GENERATED ALWAYS AS
    (IF(binding_mode='aigc_origin',UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,request_id) AS CHAR CHARACTER SET utf8mb4),256)),NULL)) STORED,
  UNIQUE KEY uq_hs_scope (__uq_scope),
  UNIQUE KEY uq_hs_origin (__uq_origin),
  UNIQUE KEY uq_hs_request (request_id),
  KEY ix_hs_project_scope (project_id,language_project_id),
  KEY ix_hs_head (head_sequence_no),
  KEY ix_hs_links (connection_id,sync_state,id),
  KEY ix_hs_customer (client_id),
  CHECK (external_object_type='ticket' AND revision>0),
  CHECK (external_object_id IS NOT NULL OR (binding_mode='aigc_origin' AND request_id IS NOT NULL)),
  CHECK (language_project_id IS NULL OR project_id IS NOT NULL),
  CHECK (head_sequence_no IS NULL OR head_sequence_no>0),
  CHECK (sync_state<>'staging' OR (request_id IS NULL AND project_id IS NULL)),
  CHECK (binding_mode<>'aigc_origin' OR request_id IS NOT NULL),
  CHECK (binding_mode IN ('auto_intake','manual_bind','aigc_origin')),
  CHECK (sync_state IN ('synced','pending_review','paused_scope_mismatch','outbox_pending','error','history_only','paused_recycled','staging')),
  CHECK (JSON_VALID(raw_snapshot_json) AND JSON_VALID(intake_flags_json) AND JSON_VALID(hs_merged_object_ids)),
  CHECK (conflict_snapshot_json IS NULL OR JSON_VALID(conflict_snapshot_json)),
  CHECK (sync_state<>'history_only' OR (binding_mode='manual_bind' AND project_id IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_object_aliases (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  external_object_type VARCHAR(32) NOT NULL,
  external_object_id VARCHAR(255) NOT NULL,
  link_id VARCHAR(255) NOT NULL,
  alias_kind VARCHAR(32) NOT NULL,
  __uq_alias BINARY(32) GENERATED ALWAYS AS
    (UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,external_object_type,external_object_id) AS CHAR CHARACTER SET utf8mb4),256))) STORED,
  __uq_primary BINARY(32) GENERATED ALWAYS AS
    (IF(alias_kind='primary',UNHEX(SHA2(CAST(JSON_ARRAY(link_id) AS CHAR CHARACTER SET utf8mb4),256)),NULL)) STORED,
  UNIQUE KEY uq_hs_alias (__uq_alias),
  UNIQUE KEY uq_hs_primary (__uq_primary),
  KEY ix_hs_alias_link (link_id,alias_kind),
  CHECK (alias_kind IN ('primary','merged') AND external_object_type='ticket' AND CHAR_LENGTH(external_object_id)>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_sync_jobs (
  sequence_no BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  link_id VARCHAR(255) NOT NULL,
  idempotency_key VARCHAR(255) NOT NULL,
  operation VARCHAR(32) NOT NULL,
  payload_json LONGTEXT NOT NULL,
  expected_revision BIGINT NOT NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'pending',
  attempts BIGINT NOT NULL DEFAULT 0,
  next_ms BIGINT NOT NULL,
  lease_owner VARCHAR(255) NULL,
  lease_until_ms BIGINT NULL,
  dispatched_ms BIGINT NULL,
  remote_object_id VARCHAR(255) NULL,
  result_code VARCHAR(64) NULL,
  CHECK (dispatched_ms IS NULL OR dispatched_ms>=0),
  CHECK (remote_object_id IS NULL OR (dispatched_ms IS NOT NULL AND CHAR_LENGTH(remote_object_id)>0)),
  CHECK (result_code IS NULL OR CHAR_LENGTH(result_code)>0),
  CHECK (state NOT IN ('uncertain','applied','not_applied') OR (dispatched_ms IS NOT NULL AND result_code IS NOT NULL)),
  CHECK (state NOT IN ('pending','retry','blocked','superseded') OR dispatched_ms IS NULL),
  __uq_job BINARY(32) GENERATED ALWAYS AS
    (UNHEX(SHA2(CAST(JSON_ARRAY(link_id,idempotency_key) AS CHAR CHARACTER SET utf8mb4),256))) STORED,
  UNIQUE KEY uq_hs_job (__uq_job),
  KEY ix_hs_job_due (state,next_ms,sequence_no),
  KEY ix_hs_job_order (link_id,sequence_no),
  CHECK (operation IN ('create','patch','note')),
  CHECK (state IN ('pending','running','retry','applied','superseded','uncertain','blocked','not_applied')),
  CHECK ((state='running') = (lease_owner IS NOT NULL) AND (lease_owner IS NULL) = (lease_until_ms IS NULL)),
  CHECK (expected_revision>0 AND attempts>=0 AND JSON_VALID(payload_json))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_webhook_events (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  external_object_id VARCHAR(255) NOT NULL,
  event_key VARCHAR(255) NOT NULL,
  payload_hash BINARY(32) NOT NULL,
  received_ms BIGINT NOT NULL,
  next_ms BIGINT NOT NULL,
  attempts BIGINT NOT NULL DEFAULT 0,
  state VARCHAR(32) NOT NULL,
  __uq_delivery BINARY(32) GENERATED ALWAYS AS
    (UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,event_key) AS CHAR CHARACTER SET utf8mb4),256))) STORED,
  UNIQUE KEY uq_hs_delivery (__uq_delivery),
  KEY ix_hs_event_due (connection_id,state,next_ms),
  KEY ix_hs_event_ticket (connection_id,external_object_id),
  CHECK (attempts>=0 AND state IN ('received','applied','ignored_echo','ignored_scope','ignored_tombstone','conflict','failed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_deleted_tombstones (
  external_object_type VARCHAR(32) NOT NULL,
  external_object_id VARCHAR(255) NOT NULL,
  deleted_at VARCHAR(255) NOT NULL,
  PRIMARY KEY (external_object_type,external_object_id),
  CHECK (external_object_type='ticket' AND CHAR_LENGTH(external_object_id)>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
```

**连接里程碑位。** outbound_milestones 为三位掩码：Bit 0（值 1）Completed，Bit 1（值 2）Rework，Bit 2（值 4）On Hold。默认值 1 仅开启 Completed 位；0 关闭全部里程碑写回。In Progress、Internal Review、Ready for Delivery、Client Review 永不分配写回位。C02 依赖列默认值，以 readonly_poll 建立连接。

C01 每次按 singleton 读取并与启动配置的 portal_id / pipeline_id 严格对照。身份不符停机隔离连接；有链接、墓碑或历史收据时禁止原地切换门户。别名为主键/合并 ID 的权威索引；hs_merged_object_ids 只作远端快照。一次事务中先检查所有新旧 alias 的墓碑、L01 和 L02，再将旧 primary 降为 merged、插入或提升新 primary、更新链接快照。冲突必须回滚全组，标记相关链接待核，不能覆盖别名所属 link。自动建单尚未取得远端 ID 时可无 primary，此后每个有外部 ID 的 link 恰有一个 primary 且 ID 对应；恢复演练校验此不变量。

`uq_hs_request` 对所有非空 request_id 排重，覆盖 auto_intake 与 aigc_origin 跨模式竞争。暂存或历史补绑可有多条 request_id 为 NULL 的记录。

迁移器按五个 statement-breakpoint 切为六次 DDL。Gate 3 从 83 表验证至 89 表，保留 76 个原触发器；核查原迁移摘要、6 表生成列和索引、CHECK、引用孤儿、scope 所属、primary/merged 唯一性、head 是否为同 link 的首个未解决作业。verify-schema 按 project_id 分组，任何已绑定项目同时含 language_project_id 为 NULL 的整项目占位和非 NULL 的语种绑定均报错。另检查 head_sequence_no 非空且 sync_state 为 synced 的链接。两项须零命中，异常列出项目或链接 ID 并阻断放行。半途失败比对真实定义后恢复；备份包含触发器，回退先停 worker 并保留新增元数据。

回收、项目/客户停用先将 link 置 paused_recycled，J06 取消尚未发出的工作、J09 隔离已发未定工作；恢复时逐 ID GET 并重验范围/版本。永久删除在业务删除锁及同一事务内办理：若存在已发未定结果则暂停删除、先调和；A03 枚举所有主/合并 ID，逐一 T02 写墓碑及 E05 清回执，然后 J07 → A04 → L08 清作业、别名和链接，再删业务记录。入站始终先查整组墓碑。墓碑仅存外部类型、ID、删除时间。专项业务管理员要重导入时必须显式选本地目标和外部 ID，执行 §3.2 两步授权及审计，记录操作者、原因、时间、旧删除时间、整个别名集合和结果。confirm 事务校核整组未变、按 T03 的原删除时间 CAS 清除，并原子执行已有准入/历史补绑规则。失败全回滚；轮询、普通认领及系统管理员均无此覆写能力。

## 5　固定 SQL 登记与运行红线

模板均为绑定参数的固定文本，按实际最终 execute 文本去重计数。**53 条**由连接 C 7、链接 L 11、别名 A 4、作业 J 13、事件 E 5、墓碑 T 3、业务 B 9、数据库时钟 K 1 构成。六段 DDL 由迁移连接执行。已有审计、权限、通知及驱动 query 的锁/事务控制与新 execute 模板分别统计；所有常驻热语句均参与运行放行测量。批量 ID、语言与多选参数逐项复用固定模板，不展开动态 IN 或字段列表。

```sql
-- A01
INSERT INTO hubspot_object_aliases(id,connection_id,external_object_type,external_object_id,link_id,alias_kind) VALUES(?,?,'ticket',?,?,?);
-- A02
UPDATE hubspot_object_aliases SET alias_kind=? WHERE id=? AND link_id=? AND alias_kind=?;
-- A03
SELECT id,external_object_id,alias_kind FROM hubspot_object_aliases WHERE link_id=? ORDER BY external_object_id FOR UPDATE;
-- A04
DELETE FROM hubspot_object_aliases WHERE link_id=?;
-- B01
SELECT * FROM project_requests WHERE id=? AND deleted_at IS NULL FOR UPDATE;
-- B02
INSERT INTO project_requests(id,client_id,sales_email,title,title_zh,title_en,language_codes,videos_json,requirements,due_date,status,creation_mode,pm_email,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,'submitted','hubspot_intake',?,?,?,1);
-- B03
UPDATE project_requests SET title=?,title_zh=?,title_en=?,language_codes=?,videos_json=?,requirements=?,due_date=?,planning_json=?,revision=revision+1,plan_version=plan_version+?,updated_at=? WHERE id=? AND status='submitted' AND revision=? AND plan_version=? AND recycle_revision=? AND deleted_at IS NULL;
-- B04
INSERT INTO project_request_revisions(id,request_id,revision_number,title,title_zh,title_en,language_codes,videos_json,requirements,due_date,submitted_by,change_notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'hubspot:ticket',?,?);
-- B05
SELECT * FROM project_request_documents WHERE request_id=? AND request_revision=? AND deleted_at IS NULL ORDER BY created_at,id;
-- B06
SELECT * FROM clients WHERE id=? AND deleted_at IS NULL AND status<>'Disabled' FOR UPDATE;
-- B07
SELECT * FROM projects WHERE id=? AND deleted_at IS NULL FOR UPDATE;
-- B08
SELECT id FROM language_projects WHERE id=? AND project_id=? FOR UPDATE;
-- B09
INSERT INTO project_request_documents(id,request_id,request_revision,original_name,mime_type,size_bytes,checksum_sha256,object_key,uploaded_by,created_at) SELECT ?,request_id,?,original_name,mime_type,size_bytes,checksum_sha256,object_key,uploaded_by,? FROM project_request_documents WHERE id=? AND request_id=? AND request_revision=? AND deleted_at IS NULL;
-- C01
SELECT * FROM hubspot_connections WHERE singleton=1 FOR UPDATE;
-- C02
INSERT INTO hubspot_connections(id,portal_id,pipeline_id,mode,cursor_json) VALUES(?,?,?,'readonly_poll',?);
-- C03
UPDATE hubspot_connections SET mode=?,outbound_milestones=?,revision=revision+1,lease_owner=NULL,lease_until_ms=NULL WHERE id=? AND revision=?;
-- C04
UPDATE hubspot_connections SET lease_owner=?,lease_until_ms=? WHERE id=? AND mode<>'off' AND (lease_owner IS NULL OR lease_until_ms<=?);
-- C05
UPDATE hubspot_connections SET lease_until_ms=? WHERE id=? AND lease_owner=? AND lease_until_ms>?;
-- C06
UPDATE hubspot_connections SET cursor_json=? WHERE id=? AND lease_owner=? AND lease_until_ms>?;
-- C07
UPDATE hubspot_connections SET lease_owner=NULL,lease_until_ms=NULL WHERE id=? AND lease_owner=?;
-- E01
INSERT INTO hubspot_webhook_events(id,connection_id,external_object_id,event_key,payload_hash,received_ms,next_ms,state) VALUES(?,?,?,?,?,?,?,'received');
-- E02
SELECT payload_hash,state FROM hubspot_webhook_events WHERE __uq_delivery=UNHEX(SHA2(CAST(JSON_ARRAY(?,?) AS CHAR CHARACTER SET utf8mb4),256));
-- E03
SELECT * FROM hubspot_webhook_events WHERE connection_id=? AND state='received' AND next_ms<=? ORDER BY next_ms,id LIMIT 25;
-- E04
UPDATE hubspot_webhook_events SET state=?,attempts=attempts+1,next_ms=? WHERE id=? AND state='received';
-- E05
DELETE FROM hubspot_webhook_events WHERE connection_id=? AND external_object_id=?;
-- J01
INSERT INTO hubspot_sync_jobs(link_id,idempotency_key,operation,payload_json,expected_revision,next_ms) VALUES(?,?,?,?,?,?);
-- J02
SELECT * FROM hubspot_sync_jobs WHERE __uq_job=UNHEX(SHA2(CAST(JSON_ARRAY(?,?) AS CHAR CHARACTER SET utf8mb4),256));
-- J03
SELECT j.* FROM hubspot_object_links l STRAIGHT_JOIN hubspot_sync_jobs j FORCE INDEX (PRIMARY) ON j.sequence_no=l.head_sequence_no AND j.link_id=l.id WHERE l.connection_id=? AND l.head_sequence_no IS NOT NULL AND l.sync_state NOT IN ('paused_scope_mismatch','paused_recycled','history_only','staging') AND ((j.state IN ('pending','retry') AND j.next_ms<=?) OR (j.state='running' AND j.lease_until_ms<=?)) ORDER BY j.next_ms,j.sequence_no LIMIT 1 FOR UPDATE;
-- J04
UPDATE hubspot_sync_jobs SET state=IF(dispatched_ms IS NULL,'running','uncertain'),lease_owner=IF(dispatched_ms IS NULL,?,NULL),lease_until_ms=IF(dispatched_ms IS NULL,?,NULL),result_code=CASE WHEN dispatched_ms IS NULL THEN NULL WHEN operation='patch' THEN 'PATCH_READBACK' ELSE 'REMOTE_OUTCOME_UNKNOWN' END,attempts=attempts+1 WHERE sequence_no=? AND ((state IN ('pending','retry') AND next_ms<=?) OR (state='running' AND lease_until_ms<=?));
-- J05
UPDATE hubspot_sync_jobs SET state=?,result_code=?,remote_object_id=COALESCE(?,remote_object_id),next_ms=?,lease_owner=NULL,lease_until_ms=NULL WHERE sequence_no=? AND state='running' AND lease_owner=? AND lease_until_ms>?;
-- J06
UPDATE hubspot_sync_jobs SET state='superseded',result_code='SUPERSEDED_BEFORE_SEND',lease_owner=NULL,lease_until_ms=NULL WHERE link_id=? AND dispatched_ms IS NULL AND state IN ('pending','retry','blocked','running');
-- J07
DELETE FROM hubspot_sync_jobs WHERE link_id=? AND state IN ('applied','superseded','not_applied');
-- J08
UPDATE hubspot_sync_jobs SET dispatched_ms=?,remote_object_id=? WHERE sequence_no=? AND state='running' AND lease_owner=? AND lease_until_ms>? AND dispatched_ms IS NULL;
-- J09
UPDATE hubspot_sync_jobs SET state='uncertain',result_code='RECONCILE_DISPATCH',lease_owner=NULL,lease_until_ms=NULL WHERE link_id=? AND state='running' AND dispatched_ms IS NOT NULL;
-- J10
SELECT * FROM hubspot_sync_jobs WHERE link_id=? AND state='uncertain' ORDER BY sequence_no FOR UPDATE;
-- J11
UPDATE hubspot_sync_jobs SET state=?,remote_object_id=COALESCE(?,remote_object_id),result_code=? WHERE sequence_no=? AND link_id=? AND state='uncertain' AND dispatched_ms=? AND result_code<=>?;
-- J12
SELECT sequence_no FROM hubspot_sync_jobs WHERE link_id=? AND sequence_no>? AND state NOT IN ('applied','superseded','not_applied') ORDER BY sequence_no LIMIT 1;
-- J13
UPDATE hubspot_sync_jobs SET state=?,dispatched_ms=NULL,remote_object_id=NULL,result_code=?,next_ms=?,lease_owner=NULL,lease_until_ms=NULL WHERE sequence_no=? AND state='running' AND lease_owner=? AND lease_until_ms>? AND dispatched_ms=?;
-- K01
SELECT FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000) AS now_ms;
-- L01
SELECT link_id,alias_kind FROM hubspot_object_aliases WHERE __uq_alias=UNHEX(SHA2(CAST(JSON_ARRAY(?,?,?) AS CHAR CHARACTER SET utf8mb4),256)) FOR UPDATE;
-- L02
SELECT * FROM hubspot_object_links WHERE id=? FOR UPDATE;
-- L03
SELECT * FROM hubspot_object_links WHERE connection_id=? AND id>? AND sync_state<>'history_only' ORDER BY id LIMIT 50;
-- L04
SELECT id,request_id,language_project_id FROM hubspot_object_links WHERE project_id=? ORDER BY id FOR UPDATE;
-- L05
INSERT INTO hubspot_object_links(id,connection_id,external_object_id,client_id,request_id,project_id,language_project_id,binding_mode,sync_state,external_due_date,raw_snapshot_json,intake_flags_json,inbound_sync_hash,remote_modified_ms,base_request_revision,base_plan_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?);
-- L06
UPDATE hubspot_object_links SET external_object_id=?,hs_merged_object_ids=?,client_id=?,request_id=?,project_id=?,language_project_id=?,sync_state=?,external_due_date=?,raw_snapshot_json=?,conflict_snapshot_json=?,intake_flags_json=?,inbound_sync_hash=?,last_outbound_hash=?,remote_modified_ms=?,base_request_revision=?,base_plan_version=?,revision=revision+1 WHERE id=? AND revision=?;
-- L07
SELECT id FROM hubspot_object_links WHERE client_id=? OR request_id=? OR project_id=? ORDER BY id FOR UPDATE;
-- L08
DELETE FROM hubspot_object_links WHERE id=? AND revision=?;
-- L09
SELECT l.* FROM hubspot_object_links l JOIN project_requests r ON r.id=l.request_id JOIN clients c ON c.id=r.client_id WHERE l.id=? AND r.deleted_at IS NULL AND c.status<>'Disabled' AND EXISTS (SELECT 1 FROM clients c1 WHERE c1.id=r.client_id AND c1.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d1 WHERE d1.scope_id=CONCAT('customer:',c1.id))) AND (NULLIF(r.project_id,'') IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id=r.project_id AND p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d2 WHERE d2.scope_id=CONCAT('project:',p.id)) AND EXISTS (SELECT 1 FROM clients c2 WHERE c2.id=p.client_id AND c2.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d3 WHERE d3.scope_id=CONCAT('customer:',c2.id))))) AND r.sales_email=? AND c.owner_email=?;
-- L10
SELECT l.* FROM hubspot_object_links l JOIN project_requests r ON r.id=l.request_id JOIN clients c ON c.id=r.client_id WHERE l.id=? AND r.deleted_at IS NULL AND c.status<>'Disabled' AND EXISTS (SELECT 1 FROM clients c1 WHERE c1.id=r.client_id AND c1.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d1 WHERE d1.scope_id=CONCAT('customer:',c1.id))) AND (NULLIF(r.project_id,'') IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id=r.project_id AND p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d2 WHERE d2.scope_id=CONCAT('project:',p.id)) AND EXISTS (SELECT 1 FROM clients c2 WHERE c2.id=p.client_id AND c2.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM business_deletion_locks d3 WHERE d3.scope_id=CONCAT('customer:',c2.id))))) AND (r.pm_email=? OR r.pm_email IS NULL);
-- L11
UPDATE hubspot_object_links SET head_sequence_no=?,sync_state=? WHERE id=? AND head_sequence_no<=>?;
-- T01
SELECT deleted_at FROM hubspot_deleted_tombstones WHERE external_object_type='ticket' AND external_object_id=? FOR UPDATE;
-- T02
INSERT INTO hubspot_deleted_tombstones(external_object_type,external_object_id,deleted_at) VALUES('ticket',?,?) ON DUPLICATE KEY UPDATE deleted_at=deleted_at;
-- T03
DELETE FROM hubspot_deleted_tombstones WHERE external_object_type='ticket' AND external_object_id=? AND deleted_at=?;
```

- C01 检查配置身份后才允许 C03–C07。L01 使用 __uq_alias 的等值唯一索引及字符串绑定，命中后 L02 锁 link。Gate 3 用 EXPLAIN 验证 primary / merged / 未命中均走点查。L09、L10 列出构建期静态展开的两个授权模板，代码须复用 db/business-visibility.ts 的 visibleRequestSql 及 backend.ts:2969/2978/3008 的角色分支，并结合 accessibleProjectRequest 的客户有效、销售所有权约束。SQL 中 CONCAT 与驱动 PIPES_AS_CONCAT 下的连接表达式等价。PM 可见本人及未认领的可见请求；独立 staging/历史链接须先检查目标客户/项目的管理范围。权限、回收锁、版本在写事务内重验。
- C03 在一个带 revision 的 CAS 中更新 mode 和 outbound_milestones，推进版本并使旧连接租约失效。仅后端管理动作可改位，须有两名独立审核人的批准，记录变更前后 mode/掩码、理由、双方身份、执行结果及时间，和配置变更同事务审计。拒绝 0–7 之外的值；首版拒绝置 Bit 1 / Bit 2。Gate 5 专项批准后按位独立放行。关闭位时冻结该目标未发作业；在途作业按 §5 保留派发证据并只读对账，重新开位不批量补发。首版 UI 不提供配置控件。
- J01 与业务事件同事务，J02 处理同键重投。新队列从空 head CAS 至首个 sequence；每次终结或取消后，以原 head 为下界执行 J12 找下一未解决项，L11 对旧值执行 NULL 安全 CAS。批量 J06 后若旧 head 仍为未定结果，保留原 head；无后续才置 NULL。J03 按非空 head 点查队首，排除暂停、回收、仅历史与暂存四种状态。L06 在 L02 锁内依据当前 head 合并入站状态；存在 head 时保留冲突或暂停原因，正常活跃链接使用 outbox_pending。L11 的 sync_state 参数取自 L02 锁内确认的业务状态，入队或清空 head 时与指针一起更新，只有无 head 且已完成同步才可记 synced。队首被发现仅代表可处理；pending_review 禁止发送，未发的冲突作业以 J05 置 blocked 待裁决，已发作业走只读核对。blocked/uncertain 挡住后续事件。队首指针维护不递增业务 revision，避免令其自身作业失效。enqueue 时 expected_revision 使用落库后的业务版本。
- J04 回收已过期 running 时按 dispatched_ms 分流：未发送可重新领租约；已发送 create/Note 直接 uncertain；已发送 PATCH → uncertain/PATCH_READBACK，只准 GET 对账。J04 后必须按 J02 读回并验证仍为 running 且 lease_owner 为本次 token。J08 于发起 HTTP **之前独立提交**，且写入零行即停止发送。J05 仅当前有效租约可写。已派发作业用 J05 记有证据的 applied 或结果未知的 uncertain，并保留 dispatched_ms。提交派发标记后崩溃同样进入不确定路径。J06 只 supersede 未标记的任务；在途任务由 J09 转 uncertain。降级、删除与停用执行同一组规则。多个作业同时入队时执行连接 → link → job 的一致锁序。
- J13 专用于当前派发尝试收到 HubSpot 明确拒收、且能证明整次写操作未生效的响应。应用在绑定参数前同时校验目标状态与拒收证据：429 限流可置 retry，401/403 鉴权拒绝、400/422 明确的字段预校验失败可置 blocked。例外：唯一属性 `aigc_origin_key` / `aigc_project_id` 的唯一值冲突（HubSpot 实测返回 400 VALIDATION_ERROR “already has that value”）不是“整次未生效”的拒收，按身份冲突处理，见 §9.16「唯一值冲突」。只接受上述响应，须能与本次操作对应；批次部分成功、未知错误体或仅有状态码均不足为据。用 K01 当前时间、原租约 token 和原 dispatched_ms 做 CAS，影响一行时同事务审计原派发标记、结果码与拒收依据。影响零行则丢弃迟到回执，由当前租约或过期回收流程处理。超时、中断、5xx、响应丢失均保留标记，转 uncertain 并只读对账。
- J10 供受权业务管理员/调和 worker 枚举不确定项。人工核对先只读匹配唯一 aigc_origin_key、Note 回执或 PATCH 的属性历史，收集证据；在锁定 link、重新校验权限后 J11 以 sequence、link、dispatched_ms、旧 result_code CAS，限定终态 applied 或 not_applied，登记远端 ID、结果码及原子审计。只有证明原请求未生效且不会迟到才可 not_applied；查不到/超时本身不构成证明。需要重做时另建具新核对收据的作业、再作写前 GET；旧 dispatched 标记永久保留。无法辨别的保持 uncertain，禁止自动重发。确认成功/缺失后才前移 head。历史外部内容有争议留 pending_review。
- B03 接收从锁定快照派生的新规划 JSON 及服务端确定的 0/1 增量；未经改变的规划字段原样传入。staging 的入站提升须确保 link.request_id 仍为空、revision 一致，B02/B04 与 L06 同事务。历史补绑不调用 B02。各 CAS 失配全事务回滚；幂等重复与业务变更分别返回。

**预算验收。** 旧 39/73/16 仅为上一稿软参考。本稿登记新增文本 53 条，不能据此推定已有工作集或空余容量。db/mysql/config.ts 的 128 是 mysql2 每连接 LRU 上限。Gate 3 在隔离 MySQL 固定 instances、pool，记录冷/热循环、全连接并发、批量别名/删除、权限分支及驱动转换后的 execute 指纹。三项同时成立方可放行：实测活跃模板 **≤112/连接**（至少 16 条余量），服务器 **Prepared_stmt_count ≤ instances × pool × 128**，**零 1461**。独占测试库记录全局计数基线和峰值，不减去其他客户端来制造通过结果。超限收敛模板/池后复测。

## 6　Webhook 入站与签名

沿用单一 HTTP 路径：runtime/server.ts 既有 publicRequestContext 验证同机代理、HTTPS origin、代理令牌和来源，再构造标准 Request、去除代理头。只在可信 publicIngress 启用且本请求已通过该入口时开放精确 POST /api/integrations/hubspot/webhook；用既有请求上下文传递服务端布尔值，LAN/test-proxy/直达路由均拒绝，不采信客户端自报 ingress 标记。server.ts 不读正文，不增加第二个处理器。lib/server-auth.ts:17 的 isPublicApi 精确放行该 POST，:33–34 清除 x-lifewood-actor-*。runtime/audit-request.ts:66 因无 actor 跳过用户变更审计。路由内复用 deseret-book/_service.ts:15–30 的有界 reader，逐 chunk 计字节，上限 1 MiB（含无长度头），超限 cancel 返回 413，finally releaseLock。拒绝压缩、错误 MIME 和签名字段的重复值；入口使用现有 rawHeaders 重复字段检查机制。rawBody 仅消费一次，先就原始字节验签，再 fatal UTF-8 解码与 JSON.parse；禁止 request.json、重序列化签名或记录 body。

| 签名模式 | 验证依据 | 部署边界 |
|---|---|---|
| v3（唯一默认） | 单一 X-HubSpot-Signature-v3 及毫秒时间戳；绝对偏差 ≤300 秒。method + URI + 原始 body + 原样时间戳，HMAC-SHA256 后 Base64，同长度恒时比较 | 直接取可信标准化 request.url，仅按官方表单次解码 %3A/%2F/%3F/%40/%21/%24/%27/%28/%29/%2A/%2C/%3B。保持参数顺序、重复项和加号，不从 Host/Forwarded 再造 URL。允许伴随旧版头但只验证 v3，失败不回退 |
| Workflow v2（显式切换） | X-HubSpot-Signature-Version: v2 与 X-HubSpot-Signature；SHA256(secret + method + 完整原始 URI + rawBody) 以十六进制恒时比较 | 仅在专用单确认投递模式、稳定事件身份及回查策略后启用。v2 无签名时戳，禁止借用 v3 的 300 秒保证；稳定回执去重及最新对象 GET 必需 |
| v1、缺失或矛盾 | 401/403，无业务写入 | 保留只读轮询 |

旧 Webhooks 入口目前重定向到 Journal；验签细节以官方认证指南为准。[原 Webhooks 入口](https://developers.hubspot.com/docs/guides/api/app-management/webhooks#signature-validation) · [Validating Requests](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/request-validation)

签后校验 portal/app、Ticket 类型、稳定事件身份、数目及大小；仅按固定主机 GET，拒绝任意 URL。事件身份包括门户、订阅/Workflow 执行、对象和变更标识。E01 回执唯一冲突用 E02 核稳定属性 hash（排除投递次数），同值幂等，不同值隔离；全部持久才 2xx，繁忙/存储失败 503 可重投。无稳定键仅作轮询提示。机器日志仅记 requestId、耗时、数量、结果码。凭据仅在服务端注入。CRM 默认只读 Tickets，可选 Primary company 只读；无 files、automation、contacts、deals.write 或 companies.write。Wasabi 字节由浏览器直传直读，应用只处理授权和元数据，无正文中转或回读。

## 7　接口、授权与降级

| 拟议接口或动作 | 输入、守卫 | 结果 |
|---|---|---|
| POST /api/integrations/hubspot/sync | 有业务范围 Sales/PM，CSRF/Origin、会话、速率限制；服务端确定管线，调用者无任意对象 ID 扫描能力 | 202 runId，进行中合并为同 run；完成摘要仅返回有权集合中的新增/更新/待核数 |
| revise_submitted、sales.customer_feedback、本地项目暂停 | 复用原动作的角色、范围、版本与幂等校验。返修意见由销售反馈保存，暂停由现有项目状态处理 | 默认策略下，返修与本地暂停各产生 0 条 HubSpot 作业，submitted 修订不改变外部阶段 |
| project.deliver | 按 §3.2 核对范围签批、Accepted 与交付回执。绑定 Ticket 的关单请求另按 §3.3 校验连接策略及远端来源 | 返回本地交付收据及独立的同步结果；外部拒收或冲突进入核对，本地交付保留 |
| GET /api/integrations/hubspot/links/:id/diff | 可见需求与项目绑定；返回白名单 base / local / remote、版本、hash、可用裁决 | 200，私有 no-store；排除内部 token、无关远端属性 |
| POST 同路径 /resolve | 明确选择 keep_local / accept_remote，带 baseHash、remoteHash、expectedRevision、expectedPlanVersion、linkRevision 和收据 | 200 裁决版本；已建项目另建变更申请；幂等重投返回原收据 |
| POST /api/integrations/hubspot/bind/lookup、/confirm | projects.manage + integrations.hubspot.bind + 项目管理范围，projectId、语言任务或整项目、Ticket ID；前者只读查远端，后者带短效确认票据并复核双方 | 200 只读详情 / 绑定结果，冲突 409；历史绑定永不触发同步任务 |
| POST /api/integrations/hubspot/webhook | 上节机器签名；与用户会话无关 | 2xx 持久接收，异步 GET，不向外返回本地项目数据 |

| 身份 | Gate 3 隔离 / readonly_poll | controlled_bidirectional 专项开启之后 |
|---|---|---|
| Sales（client） | requests.create、本人的客户/请求；草稿、submitted 修订、本人范围同步；按原规则反馈/交付 | 本人获准的外建或最终交付事件可入 outbox，返修意见仅留本地；不得裁决 PM 规划或补绑 |
| PM（project） | projects.manage、本人可管理的队列、核定、受理及冲突裁决 | 允许其业务范围内的裁决；交付仍须原有签批资格 |
| Admin | system 只看配置、游标健康及匿名计数，禁止业务正文。图库中的 Admin 指**另有专项补绑授权的业务项目管理员**；必须同时具备 projects.manage、integrations.hubspot.bind 与项目管理范围 | lookup / confirm 每次重验业务授权；任一权限不足即隐藏入口并拒绝访问；system 无业务例外 |
| Editor（production） | 原制作任务，无集成查询或绑定权限 | 同左 |
| QC（quality） | 原质检任务，无集成查询或绑定权限 | 同左 |

**首版 UI 契约（仅本次 HubSpot 接入）。** 移除独立跨系统「更新交付阶段（返修 / 完成 / 挂起）」弹窗。销售返修沿用 sales.customer_feedback，直接记录修改意见，零出站入队；本地暂停沿用原项目状态。将「同步结单至 HubSpot」收拢至 project.deliver 已关联 Ticket 的交付区，仅展示只读交付回执日、已确认的 Accepted 验收状态与可选验收日。队列用只读外部阶段徽章，Rework 提示核对，On Hold 显示「HubSpot 外部挂起」。连接状态栏只读展示实际模式；默认掩码在受控双向下显示「当前写回策略：仅最终交付写回 Completed」。只读或关闭时如实标明写回停用。四个内部工序不提供同步按钮，里程碑配置没有前端入口。保留差异核对及待核详情。

### 7.1　导航与页面结构

本节与上述首版 UI 契约同级，属于验收项。凡改动菜单、页面归属、面包屑或新建入口，先改本节或追加决策记录，再改代码；实测修复也不例外。

**原则**

1. 一类业务对象只有一个归属页面。需求（project_requests）是项目的前置阶段，受理队列与项目列表同属「项目管理」。
2. 一类对象只有一个新建流程。可以在上下文中另设入口（例如客户详情内提交项目资料），但必须打开同一个对话框，不得分叉成不同流程。
3. 一级菜单只随角色和部署级能力开关变化，不随数据条数、客户归属等运行数据出现或消失；数量变化用分区角标表达。
4. 菜单与页面标题不使用「项目立项」。立项是受理或新建的结果，不是一个独立页面。

**各角色结构**

| 角色 | 一级菜单（本接入相关） | 页面内结构 | 新建入口 |
|---|---|---|---|
| PM（project） | 项目管理。无独立需求菜单 | 列表页标题下设两个分区：「项目列表」「需求受理」，后者角标为当前可办的待受理条数（需求 submitted + Deseret 待受理，见 D-IA-2）；名称与原型页面标题「需求受理」一致，避免与分区内的「待受理需求」状态页签重名。「需求受理」分区须具备 projects.manage，与 HubSpot 开关无关：HubSpot 需求能力开启时，分区内显示连接状态栏、同步、暂存与差异核对；关闭时列销售提报的需求。无论 HubSpot 是否开启，Deseret Book 项目的受理状态都并入本分区（D-IA-2） | 项目管理页头唯一「新增项目」（UnifiedProjectCreateDialog），两个分区共用；受理队列内不再放新建项目按钮 |
| Sales（client） | 我的制作需求。HubSpot 需求能力开启（hubspotIntakeActive）时显示；交付专用视图（requestsAccess=false）不显示 | 本人需求列表、状态、submitted 修订 | 「我的制作需求」页头「新建需求」；客户页「提交项目资料」为上下文入口，二者共用 SalesProjectBriefModal |
| Editor、QC、system | 不变，无需求入口 | 不变 | 不变 |

**地址与跳转**

| 地址或来源 | 角色 | 结果 |
|---|---|---|
| `/?view=projects` | PM | 项目列表分区 |
| `/?view=projects&section=intake` | PM | 需求受理分区；无 projects.manage 时显示项目列表 |
| `/?view=requests` | PM | 原地替换为 `/?view=projects&section=intake`，兼容旧书签与 Gate 5 链接 |
| `/?view=requests` | Sales | 我的制作需求；HubSpot 需求能力关闭时回到工作台 |
| 通知 targetType=request | PM / Sales | PM 进入需求受理分区；Sales 进入我的制作需求，不可用时进入客户管理 |

分区切换写入地址栏，浏览器后退可回到上一分区。离开含未保存规划草稿的分区时，沿用现有草稿离开确认。

**决策记录**

D-IA-1（2026-12-07）：撤回 Gate 5 提交 `f3ce585` 为 PM 新增的一级菜单「项目立项」，受理队列并入项目管理的「需求受理」分区。

- 依据：原型 `intake.js` 的面包屑为「项目管理 / 待受理需求」；需求文档 2026-12-04 第 18、190 行写的是「项目管理/待受理需求队列」。
- 偏离成因：需求文档第 55 行称「PM 在 ProjectRequestsPage 查看 project_requests」，与当时代码不符（`a3e6372` 中 PM 无该菜单，`view=requests` 重定向到项目管理）；本规格 §1 只把 ProjectRequestsPage 列为视觉锚点，未定页面归属；Gate 5 修复未回写规格。
- 附带修复：未开 HubSpot 时，客户页显示「待受理 N」，但 PM 没有可进入的受理页面。分区不再受 HubSpot 开关控制后，该缺口一并消除。
- Sales 菜单更名为「我的制作需求」，与原型销售页标题一致；显示条件去掉与 hubspotIntakeActive 重复的客户归属判断，只随部署级能力开关变化。

D-IA-2（2026-12-07）：Deseret Book 项目的受理状态并入「需求受理」分区，形成汇总受理视图。后端与数据模型不变。

- 分区定位：项目列表回答「有哪些项目」，需求受理回答「哪份资料在等谁处理」。同一项目可以同时出现在两个分区，但在受理队列内只有一行。
- 现状：Deseret 入站即由 intakeOwnerEmail 调用 project.create 建成原生项目（`db/deseret-integration.ts`），受理状态存于集成 state_json，前端受理在项目详情「出版社资料与审核」页签。project.create 同一事务会写一条 `accepted / pm_direct` 的 project_requests（`db/backend.ts` 立项写入），导致受理负责人在出版社资料仍待受理时就于「历史已立项」看到该项目。该显示错误由本决策一并修正。
- 合并规则（`lib/intake-queue.ts`，仅前端展示）：PM 视图中，按 project_id 折叠 Deseret 项目对应的 pm_direct 记录，改以集成状态归栏。pending →「待受理需求」，状态「待受理」，操作「去受理」；needsSupplement →「待补充资料」，状态「待出版社补充」，操作「查看」；accepted →「历史已立项」，状态「已受理」。项目已暂停、交付、归档或终止且未受理的，只出现在「全部」，不计入可办数。
- 计数：分区角标、摘要卡与页签均基于折叠后的同一份结果。角标只计可办的待受理（需求 submitted + Deseret 待受理）。
- 权限：沿用各来源现有可见范围与服务端校验，不改写权限。需求按 pm_email 为本人或空；Deseret 项目按项目可见范围对 PM 开放，团队共享，行内显示项目负责人。受理动作仍在项目详情内完成，服务端照旧校验 projects.manage、阶段与版本。
- 排序：Deseret 行以集成 updated_at（受理状态变更时间）参与「最近更新」排序，项目查询为此只读补出 `deseret_updated_at`。合并后再筛选、排序。
- 跳转：Deseret 行打开 `/projects/:id?projectTab=publisher&returnSection=intake`。从该项目返回时回到需求受理分区；分区内的筛选条件不保留。
- 生命周期：出版社有效补件使同一项目回到待受理，不新增行；重复推送不产生重复行。
- 待办（本次不做）：PM 目前收不到 Deseret 到达及补件的站内通知（建项通知只发销售）。如需提醒，另立需求。

D-IA-3（2026-12-07）：需求受理队列不再显示 PM 直接新建项目时自动写入的 `pm_direct` 记录。

- 依据：PM 每直接新建一个项目，`project.create` 都会写一条 `accepted / pm_direct` 记录。这类项目从未经过受理。2026-12-07 生产库共 68 条，全部属于这一类；其中 PM「Sunny」的队列里有 50 条，42 条显示为「历史已立项」，与「项目列表」重复，不符合 D-IA-2 的分区定位。
- 规则：PM 视图的受理队列只列真正经过受理的来源，即销售提报、HubSpot 工单、Deseret Book 项目。`pm_direct` 记录本身保留，不删除、不迁移，销售视图不变。Deseret 项目的 `pm_direct` 记录已按 D-IA-2 折叠，不受影响。
- 功能保留：直接新建且尚未分配人员的项目（后端 `direct_editable`）原本只能在受理详情里补传原始需求文档、运行 AI 提炼。现在改为项目页头部的「原始需求与 AI 提炼」按钮（仅 PM 直建项目；Deseret 项目的资料仍在「出版社资料与审核」），打开同一个详情弹窗，地址为 `/?view=projects&section=intake&request=<id>`；分配人员后按钮消失，与原有规则一致。新建项目时上传原始需求文档的入口（统一新建弹窗）不变。2026-12-07 生产数据显示，这个补传和提炼入口尚未被使用（文档 0、提炼 0），共 14 个项目仍处于可补充阶段。

对未认证返 401，角色禁用 403，越出本人范围 404，版本、合并、占用冲突 409，字段错误 422。按 authorityGuard + guardedMutation 的语义在同一原生事务内执行等价断言复查账号、能力、项目归属、客户状态和回收锁；UI 隐藏不构成授权。历史原文仅按业务范围访问，日志保留关联 ID 与结果码。

已派发写请求按 §5 白名单使用 J13。确认整次未生效的 429 → retry，next_ms 计入 Retry-After（秒数或 HTTP-date）及抖动；确认未生效的 401/403 或 400/422 字段预校验拒收 → blocked，记录结果码并处理权限或字段问题（唯一值冲突除外，见 §9.16）。J13 只接受 retry、blocked。其他含糊的写响应、超时、连接中断、5xx 和响应丢失一律保留 dispatched_ms，进入 uncertain，只读对账。只读请求的瞬态失败可限次指数退避（1 秒起至 15 分钟，8 次后人工处理）。401/403 关闭受影响能力并告警，读权限不足暂停游标，Note 权限不足只阻断该 Note。合并碰撞、墓碑、归档一律停止发送。管理员降回 readonly_poll 时使连接租约失效，未发送作业冻结，重新开写逐笔复核；已在途作业记录 uncertain 并对账，不批量补发历史单。


## 8　Gate 2.5–5 验收与放行

| 门 | 重点验收 | 通过证据 |
|---|---|---|
| 3 · 驱动与迁移 | 隔离 MySQL 8.4.13 从带数据 0013 升 0014；核 89 表、原 76 触发器、6 表定义、无孤儿、生成列、完整索引、备份/恢复。验证原生 Buffer 绑定、单单短事务，页中断后重读及最后独立推进；人为占库级锁，E01 在 2–3 秒等待后返回 503，稍后重投 | 原迁移字节不变，重复/并发无双入库；保存 EXPLAIN、锁等待与预算三条红线的实测报告 |
| 3 · 作用域和删除 | 同项目两种语言分别绑定、重复语种、两个 NULL 整项目、范围重叠、跨项目语言 ID、两个链接争抢一个 merged ID；回收/停用、恢复、删除后迟到事件、墓碑显式覆写与双步审计 | 无串单关单、别名冲突回滚、一主多别名一致；未经批准的重导入无业务写入 |
| 3 · 暂存和修订 | 四个准入条件各缺一项及联合缺失；历史有效日期、0/null 片数、25→20 及四种地区标签；补齐重投；三种 creation_mode 的四个代码分支、文档沿用、规划字段级失效、并发裁决 | staging 不创建业务单；一次提升一次修订，真实 due_date、固定入站主体；未改规划与手工规则保留 |
| 3 · 投递与签批 | 在 claim、J08 提交前后、HTTP 发出后和回执前注入崩溃；降级时在途、过期 PATCH 读历史、create/Note uncertain 人工裁决、并发第三方改回相同值。本地返修缺 comments；Completed 缺签批、非目标 scope、部分验收、非法来源和回执日期被篡改 | J06 仅取消未发作业，队首无越过；propertiesWithHistory 有证据才抑制回声，未知结果不重发；仅 Accepted 且同范围签批完成关单 |
| 3 · 默认策略与入站九态 | 隔离环境逐态读取快照。outbound_milestones=1 下调用 sales.customer_feedback(revision) 与本地暂停；入站 Rework / On Hold 后尝试关单及处理旧队首 | 两个本地动作各入队 0 条 HubSpot 作业。外部返修仅展徽章、提示核对，外部挂起仅展徽章、暂停该单所有出站。两者均阻断自动关单，外部阶段不改本地业务状态 |
| 3 · 直结与开关 | 隔离验证 Not Started → Completed 及其余三个允许来源，各直接一次 PATCH。重投已一致的 Completed、已完成但冲突、非法来源、门户因阶段规则拒收。覆盖只读模式、掩码 0 / 1、非法掩码、未授权改位与 J08 前关位 | 有完整本地收据、全范围签批及 Accepted 才发。已完成且一致零 PATCH，冲突转人工；无中间阶段写入。关闭位、只读连接或未批准预留位均零派发。C03 保留双审审计与旧 revision 拒绝证据 |
| 3 · 拒收与队首 | J08 后分别送入明确 429、鉴权或字段预校验拒收、无结论的 4xx、5xx、断连和丢失回执。重放过期 token、旧派发时间。入站 L06 改变活跃状态与暂停状态，加入 blocked/uncertain 队首、两链接争抢同一请求以及多个空请求 | 明确拒收按 J13 退回或阻断，迟到回执影响零行，未知结果保留标记；活动队首仍可发现，四种排除状态不领取，冲突不发送、后项不越序。非空请求唯一，verify-schema 两项不变量零违例 |
| 3 · 入站权限和界面 | v3 URI、±300s、重放、v2 开关、单次读体、1 MiB、伪 actor、LAN/test-proxy 拒绝；五角色视图，PM 未认领可见性、移交项目/禁用客户、补绑票据过期与替换 ID。明暗/中英/三个视口，草稿、不可写字段与显式裁决 | 无未授权读取/立项，机器身份不进入用户审计；外部 Note 默认零，服务端文件字节零；归档测试、截图及 typecheck/lint/build/test 结果 |
| 4 · 独立复核 | Opus 核锁、租约、权限、生命周期、SQL 和 UI，Gemini 独立构建/隔离回归 | 记录被审 revision、缺陷修复及复测证据 |
| 5 · 专用 Ticket | 验 Create 必填、时区、Workflow 签名、主公司、授权范围；评估门户自定义对象「关联项目」的 ID、基数、可读能力及与项目级锚点的吻合度。验证唯一 aigc_origin_key 上线前外建关闭；授权后只读→专用单受控双向，验证写入历史和回滚 | 比对本地/远端回执、范围、Note 隐私与读写开关；业务用户确认后再扩大范围 |
| 5 · 直结与预留位 | 专用 Ticket 首先验证 Not Started → Completed，保存回执及 propertiesWithHistory。启用 Bit 1 或 Bit 2 前，逐条盘点门户 65 条 Workflow 对 hs_pipeline_stage 的触发、重入及后续写阶段规则；查明 2026-11-21 与 2026-12-01sourceType=INTEGRATION 写入方的 sourceId、归属及碰撞规则 | 留存触发器清单、写入方与阶段归属、碰撞处理和专用单验证记录。任一写入方或依赖未查明，两位均保持关闭；证据齐全后按 C03 双审、按位启用。直结被拒保持人工核对，不以补写中间阶段通过验收 |
| 5 · 导航与页面结构（2026-12-07 补） | 五个角色分别在 HubSpot 关闭、readonly_poll、controlled_bidirectional 下截取菜单；PM 列表两个分区、角标、唯一「新增项目」；PM 无 projects.manage 时的分区回退；旧 `view=requests` 替换；通知跳转；后退恢复分区；与原型 `intake.js` 的面包屑和分区对照截图。D-IA-2：混合 HubSpot、销售与 Deseret 数据，Deseret 首次入站只计一条、退补减一、有效重提加一，pending Deseret 不出现在「历史已立项」，暂停或终止的未受理项目不计数；D-IA-3：PM 直建项目不出现在受理队列，未分配人员的直建项目在项目页可打开「原始需求与 AI 提炼」；本人、其他 PM、无 projects.manage 三种身份；中英文与窄屏 | 菜单与页面结构和 §7.1 表格逐项一致；任何偏离先有决策记录，再改代码 |

Gate 2 已定案的六项为专项补绑能力及 5 分钟双审计票据、四个默认语种映射、基于工单范围签批和 Accepted 的闭环、唯一 aigc_origin_key、默认本地 Note、三项实测 SQL 红线。后续门控验证实现与门户配置。

## 9　按 Project 受理与 AIGC 建单（D-SYNC-1）

**决策记录 D-SYNC-1（2026-12-07）。** 受理单位从 HubSpot Ticket 改为 HubSpot Project；Ticket 由 AIGC 按语言任务自动创建（讨论稿「方案甲」）。依据：2026-12-07 只读实测，HubSpot 94 张工单 0 张由 Workflow 创建、全部由制作团队手工录入，同一份工作在两个系统各录一遍；90/94 张挂在 Project 下，一个 Project 1–13 张，而 AIGC 把每张 Ticket 受理成一个项目，粒度错位。业务讨论稿：[HubSpot 与 AIGC 同步方式讨论稿](https://claude.ai/artifact/LoBYZPfQPEVqpUdFrq9Mt8)。讨论稿中尚待业务确认的问题，本节一律给出默认值并做成开关或配置，确认后只改配置或在本节追加决策，不另起设计。

### 9.1　对象对应

| HubSpot | AIGC | 谁创建 | 说明 |
|---|---|---|---|
| Deal（交易单） | 无对应 | 销售 | 只读。Workflow「AIGC / AEO-GEO Closed Won → Project」在 Closed Won 或 Project Start Authorized=True 时建 Project |
| Project（0-970，AIGC Pipeline） | projects（一条项目） | 普通客户：HubSpot Workflow；Deseret：AIGC（§9.7） | 受理单位。一个 Project 只对应一个 AIGC 项目 |
| Ticket（管线 2539430644） | language_projects（一个视频的一个语言版本，即一个成片） | AIGC（§9.5）；存量手工单经补绑（§9.4） | 沿用 §3.2 的 (project_id, language_project_id) 范围；自动建单一律按语言任务，不建整项目占位单 |

默认粒度（讨论稿第 12 题，待确认）：一张 Ticket = 一个语言任务。以后增加语言只是多建 Ticket，结构不变。

### 9.2　实测门户元数据（2026-12-07，只读）

| 项目 | 值 |
|---|---|
| 应用 | 旧版私有应用 App ID 65259733；当前 8 项只读权限。首版写入需加开 `crm.objects.tickets.write`、`crm.objects.projects.write`、`crm.objects.companies.read` |
| Project 管线 | AIGC Pipeline `139663aa-09ee-418e-b67d-c8cfcd3e5ce3` |
| Project 阶段 | Planning `acc364b5-d367-49f4-a957-cc4fbf7e8e4b`、Execution `c51bb66c-8141-44ef-82ec-703ae9c3a19f`、Review `6480a063-31a5-4beb-bce8-12e2edb48f83`、Completed `d742ec1d-2e4d-4e7f-81e7-d33314c0074e`（closed）、On Hold `f70c1fd3-a302-4ee2-be4f-33dc703631e7`、Cancelled `7cb8b001-0085-44a7-9ff1-9540614e98f0`（closed） |
| Project 属性（本节用到） | `hs_name`、`hs_pipeline`、`hs_pipeline_stage`、`hs_target_due_date`（datetime）、`hs_start_date`、`hs_description`、`hubspot_owner_id`、`language`（多选）、`business_line`、`aigc_service_type`（多选）、`actual_completion_date`（date）、`hs_lastmodifieddate` |
| 关联类型 | Ticket→Project 1241、Project→Ticket 1240；Project→Deal 1238（另有 1383 Deal Plan、USER_DEFINED 18 Billing Run，均不使用）；Project→Company 1236、Primary 1299 |
| 唯一属性 | Ticket `aigc_origin_key`、Project `aigc_project_id` 均未建（GET 404）。管理员建好且 `hasUniqueValue=true` 前，对应的自动创建保持关闭 |

阶段 ID、关联类型和属性名写入 `lib/hubspot-contract.ts`，与 Ticket 阶段同样大小写敏感、写死，变化即停机待核。

### 9.3　入站：按 Project 受理（切片 S1）

1. **开关。** `HUBSPOT_INTAKE_UNIT=project`（默认 `ticket`，即前文行为）。为 project 时，Ticket 入站不再新建 project_requests，§3.1 第 2 条的“提升”改由 Project 完成；Ticket 的快照、别名、墓碑、阶段徽章、Rework / On Hold 阻断和关单规则不变。
2. **轮询。** 与 Ticket 共用连接、租约和 60 秒周期，在同一次运行内先 Project 后 Ticket。Project 游标单独保存在 `hubspot_connections.project_cursor_json`，格式与 §3.1 的 Ticket 游标相同（重叠窗、整页落库后再推进、同毫秒满页报警）。搜索条件：`hs_pipeline = 139663aa-…`，按 `hs_lastmodifieddate` 窗口。逐个 GET 时一并读取 Primary 公司（关联 1299）和关联的 Ticket ID 列表（关联 1241，只存 ID）。**Ticket 列表只保留 AIGC 服务管线（`HUBSPOT_PIPELINE_ID`）的 Ticket**（2026-12-09 W-3 核对补订）：Project 还可能挂着 Support、Annual Forecast Plan、Project Progress Update 等其他管线的 Ticket，它们永远不能补绑，不得算作存量单而挡住建单、结项或出现在补绑候选里。批量读取管线；读不到管线的 Ticket 仍计入（宁可挡住，不可重复建单）。
3. **准入（四项全满足才新建需求）。** ① 阶段为 Planning 或 Execution；② Primary 公司在 `HUBSPOT_COMPANY_CLIENTS` 中有映射且客户有效；③ 该客户的销售负责人（clients.owner_email）为启用的销售账号；④ `hs_target_due_date` 可换算为业务日历日。缺项只写 project link（staging）与缺项标记，不写需求。语言取 `language` 多选按 §2.1 映射；缺失或未映射只挂 `missing_language` 等标记，不阻塞准入，因为制作语种在受理时由 PM 定。
4. **排除。** 带 `aigc_project_id` 的 Project（AIGC 自己建的，§9.7）不进入受理；Completed、Cancelled 首次发现即跳过；On Hold 首次发现停在 staging 并挂 `external_hold`；`business_line` 不是 AIGC 或 AEO / GEO 的跳过。Deseret Book 公司不配映射（§9.7），其手工 Project 自然停在 staging，供 PM 只读查看与手工关联。
5. **建需求。** 准入后在单 Project 事务内写 project_requests（`creation_mode='hubspot_intake'`，修订主体 `hubspot:project`）、首条修订、审计与待受理通知，规则同 B02/B04。**PM 归属（2026-12-09 上线规则）：** 需求不预先指派 PM（`pm_email` 为空，进入 PM 公共池），所有可用 PM 都能看到并收到待受理通知，谁受理就归谁（受理时写入受理人）。原先指派给最近登录 PM 的做法会让其他 PM 看不到需求。标题取 `hs_name`，需求正文取 `hs_description`；为空时按“项目名、语种、交期”拼摘要并标注 `[系统按项目字段拼装]`（界面显示为“项目摘要（按字段整理）”）。`videos_json='[]'`，片数与视频由 PM 在受理时核定。
6. **修订与差异。** 未受理时远端变化按 §3.1 第 4 条追加修订；已受理后远端变化只进 pending_review，不覆盖 AIGC 项目。
7. **Ticket 在 project 模式下。** 新发现的活跃 Ticket 写 link（staging）并挂 `awaiting_project`。其所属 HubSpot Project 已与 AIGC 项目关联时，改挂 `bind_candidate`，在该项目的补绑列表中出现（§9.4）。AIGC 自建的 Ticket 由 `aigc_origin_key` 识别，按 §3.3 原有规则只由发送作业或 J11 认领。

### 9.4　受理与存量关联（切片 S2）

- PM 用现有 project.request.accept 受理该需求：核定视频、时长、制作语种和交期后建 AIGC 项目。同一事务内把 project link 的 `project_id` 写为新项目 ID，`sync_state` 置 synced。一个 HubSpot Project 只能关联一个 AIGC 项目，反之亦然（唯一键保证）。
- 存量 Ticket 沿用 §3.2 的补绑两步（lookup / confirm、5 分钟票据、双审计），并增加一条：Ticket 必须关联到该 AIGC 项目对应的 HubSpot Project（读取关联 1241 核对），否则 409。补绑目标默认为语言任务。
- 已有 AIGC 项目（受理前已在 AIGC 直建）可由 PM 手工关联到一个 staging 中的 HubSpot Project，规则同补绑：两步确认、校验客户一致、双审计。

### 9.5　自动建 Ticket（切片 S3）

- **触发。** 见 §9.11、§9.12：worker 每轮为已关联 Project 的未交付语言任务补齐建单，存量 Ticket 全部关联或放行之后才开始。
- **链接。** hubspot_object_links 新增一行，`binding_mode='aigc_origin'`，`project_id`、`language_project_id` 为该任务，`request_id` 为空。0015 放宽 0014 的两条约束：aigc_origin 允许 `request_id` 为空但须有 `language_project_id`；`__uq_origin` 改为对 `(connection_id, IFNULL(request_id, language_project_id))` 求哈希。
- **写入属性。** `aigc_origin_key` = `task:<语言任务 ID>`（唯一属性，用于查重和对账，§9.12 第 15 项）；`subject` = 「项目名 · 视频名 · 语言」；`hs_pipeline` 2539430644；`hs_pipeline_stage` Not Started（4243065534）；`service_type` video_generation；`aigc_language` 按 §2.1 反查；`aigc_video_duration` 由 `duration_seconds` 映射到 §2.2 枚举，无对应值时写 Custom；`target_completion_date` = 任务交期；`hubspot_owner_id` = 项目负责人（PM）在 `HUBSPOT_OWNER_EMAILS` 中的映射（讨论稿第 13 题默认值），无映射则作业 blocked。关联：Project（1241）、Primary 公司（0014 已有逻辑）。
- **发送与对账。** 沿用 §3.3 与 §5：写前按 `aigc_origin_key` 查重，命中唯一且范围一致则直接认领；结果不确定时只读对账，不重发。
- **开关。** `HUBSPOT_CREATE_ENABLED=1`、`HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED=1`（管理员建好唯一属性并经 `prepareCreate` 实测）、连接为 controlled_bidirectional，三者同时满足才派发。
- **已知副作用（Workflow 盘点，2026-12-07）。** 带目标日期的新 Ticket 会在 10 分钟后触发「Annual Forecast | Date Change Alert」，给 Leon 与 Project 负责人发内部邮件；名称含 UAT 的工单被该 Workflow 排除。必填齐全的 Draft 会被 S-WF01 自动转 Not Started，AIGC 直接建在 Not Started，不经 Draft。测试单名称一律含「UAT TEST」。是否排除集成建的单由业务决定（讨论稿第 11 题），不影响本节实现。

### 9.6　结单与 Project 完成（切片 S3、S4）

- **Ticket 结单。** 完全沿用 §3.2、§3.3 的 Bit 0 路径，范围为该语言任务。写入 Acceptance Status = Accepted 会触发「AIGC Custom Project Accepted Ticket Invoice Notification」（关联交易单服务模式为 Custom Project 时邮件通知 HS Revenue），这是预期的开票触发点，待财务确认（讨论稿第 10 题）。
- **Project 完成（S4）。** 当 AIGC 项目全部有效语言任务已交付，且该项目范围内每个 Ticket 链接的结单作业都已 applied、没有 pending_review 时，对 HubSpot Project 入队 project_complete 作业：`hs_pipeline_stage` = Completed（d742ec1d-…），`actual_completion_date` = 各 Ticket 实际完成日期中最晚的一天。写前 GET：远端阶段须为 Planning、Execution 或 Review；On Hold、Cancelled 或未知阶段转 pending_review；已 Completed 且日期一致按幂等处理，零 PATCH。写后用 propertiesWithHistory 核对来源，规则同 §3.3。
- **开关。** `HUBSPOT_PROJECT_COMPLETE_ENABLED=1`，与连接模式同时满足才派发。不复用 outbound_milestones 的三个位。
- **边界默认值（讨论稿第 4 题，待确认）。** Project 已 Completed 后又新增语言任务：不自动重开，项目链接进入 pending_review 由 PM 处理；On Hold 的任务阻止 Project 完成；已终止的任务不计入。
- 本节不写回中间状态（讨论稿第 9 题默认），也不写 Project 的数量字段（第二步，另立决策）。

### 9.7　Deseret（切片 S5）

- 需求入口不变：Deseret 系统推送，一本书 = 一个 AIGC 项目（0009 起的现状）。
- PM 受理一本书后，若 `HUBSPOT_DESERET_PROJECT_ENABLED=1`，AIGC 入队 project_create：`hs_name` = 书名，管线 AIGC Pipeline，阶段 Execution，`hubspot_owner_id` = PM 映射，`hs_target_due_date` = 项目交期，`business_line` = AIGC，`aigc_project_id` = AIGC 项目 ID（唯一属性，查重与对账用）；关联 Deseret Book 公司（Primary 1299，`HUBSPOT_DESERET_COMPANY_ID`）与框架交易单（1238，`HUBSPOT_DESERET_DEAL_ID`）。建成后按 §9.5 为每个语言任务建 Ticket，按 §9.6 结单与完成。
- Deseret Book 公司不进入 `HUBSPOT_COMPANY_CLIENTS`，避免销售手工建的 Deseret Project 被当成新需求重复受理。
- 待业务确认（讨论稿第 5 题）：是否接受一本书一个 Project；挂哪个交易单；「Deseret Book Client System」系统开发项目排除在外。确认前该开关保持关闭。

### 9.8　数据模型（0015，按切片分段发布）

S1 新增 Project 链接表，并给连接表加 Project 游标：

```sql
ALTER TABLE hubspot_connections ADD COLUMN project_cursor_json LONGTEXT NOT NULL DEFAULT ('{}'),
  ADD CONSTRAINT ck_hs_project_cursor CHECK (JSON_VALID(project_cursor_json));
--> statement-breakpoint
CREATE TABLE hubspot_project_links (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  external_project_id VARCHAR(255) NULL,
  origin VARCHAR(32) NOT NULL,
  client_id VARCHAR(255) NULL,
  request_id VARCHAR(255) NULL,
  project_id VARCHAR(255) NULL,
  sync_state VARCHAR(32) NOT NULL,
  raw_snapshot_json LONGTEXT NOT NULL,
  conflict_snapshot_json LONGTEXT NULL,
  intake_flags_json LONGTEXT NOT NULL,
  inbound_sync_hash BINARY(32) NULL,
  last_outbound_hash BINARY(32) NULL,
  remote_modified_ms BIGINT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  __uq_external BINARY(32) GENERATED ALWAYS AS
    (IF(external_project_id IS NULL,NULL,UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,external_project_id) AS CHAR CHARACTER SET utf8mb4),256)))) STORED,
  UNIQUE KEY uq_hs_project_external (__uq_external),
  UNIQUE KEY uq_hs_project_request (request_id),
  UNIQUE KEY uq_hs_project_local (project_id),
  KEY ix_hs_project_links (connection_id,sync_state,id),
  CHECK (origin IN ('hubspot','aigc_origin') AND revision>0),
  CHECK (external_project_id IS NOT NULL OR (origin='aigc_origin' AND project_id IS NOT NULL)),
  CHECK (sync_state IN ('synced','pending_review','paused_scope_mismatch','outbox_pending','error','history_only','paused_recycled','staging')),
  CHECK (sync_state<>'staging' OR (request_id IS NULL AND project_id IS NULL)),
  CHECK (JSON_VALID(raw_snapshot_json) AND JSON_VALID(intake_flags_json)),
  CHECK (conflict_snapshot_json IS NULL OR JSON_VALID(conflict_snapshot_json))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
```

S3 放宽 hubspot_object_links 的 aigc_origin 约束（§9.5）；S4、S5 让作业表可指向 Project 链接（新增 `project_link_id` 列与 `project_create`、`project_complete` 两种 operation）。这三段 DDL 在对应切片开工前补订到本节，再改代码。删除、回收与墓碑规则对 Project 链接同样适用（墓碑类型增加 `project`）。

### 9.9　开关与配置汇总

| 配置 | 默认 | 作用 |
|---|---|---|
| `HUBSPOT_INTAKE_UNIT` | ticket | project 时启用 §9.3，Ticket 不再新建需求 |
| `HUBSPOT_PROJECT_PIPELINE_ID` | 139663aa-09ee-418e-b67d-c8cfcd3e5ce3 | Project 管线，与连接身份一同校验 |
| `HUBSPOT_CREATE_ENABLED` + `HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED` | 0 | §9.5 自动建 Ticket |
| `HUBSPOT_PROJECT_COMPLETE_ENABLED` | 0 | §9.6 Project 完成 |
| `HUBSPOT_DESERET_PROJECT_ENABLED`、`HUBSPOT_DESERET_COMPANY_ID`、`HUBSPOT_DESERET_DEAL_ID` | 0、空、空 | §9.7 |
| `HUBSPOT_OWNER_EMAILS` | — | 增加 PM 的 HubSpot owner 映射（建单负责人） |

所有写入仍需连接为 controlled_bidirectional（C03 双审）。生产 `HUBSPOT_ENABLED=0` 期间以上开关不生效。

### 9.10　切片与验收

| 切片 | 内容 | 验收（隔离环境，假 HubSpot 服务） | 依赖 |
|---|---|---|---|
| S1 | Project 轮询、准入、建需求、staging；project 模式下 Ticket 不建需求 | 四项准入各缺一项及联合缺失；排除规则（AIGC 自建、Completed、Cancelled、On Hold、非 AIGC 业务线）；同一 Project 重复轮询只建一条需求；游标中断后重读无副作用；ticket 模式行为与 0014 完全一致 | 无，只读 |
| S2 | 受理写关联；存量 Ticket 补绑须属于该 Project；手工关联已有项目 | 关联唯一；Ticket 不属于该 Project 时 409；票据过期、重放、范围冲突 | S1 |
| S3 | 按语言任务建单、结单 | 查重命中直接认领；结果不确定不重发；PM 无 owner 映射 blocked；新增语言任务追加建单；已绑定任务不重复建单 | S2；真实联调需三项权限与唯一属性 |
| S4 | Project 完成 | 最后一个 Ticket applied 后才入队；远端 On Hold / Cancelled 转人工；已完成幂等零 PATCH；完成后新增任务进 pending_review | S3 |
| S5 | Deseret 建 Project | `aigc_project_id` 查重；交易单与公司关联；开关关闭时零作业 | S3；业务确认第 5 题 |

每个切片：先补订本节 → 写测试 → 改代码 → 全量测试 → 本地隔离演示。提交、推送、部署、开启写入均须用户逐次授权。真实联调用名称含「UAT TEST」的专用 Project 与 Ticket，验证后由管理员按存档恢复。

### 9.11　S2–S5 实施细化（2026-12-07 补订，先于代码）

本节细化 §9.4–§9.8，冲突时以本节为准。

**S2 存量关联。**
- ~~受理时若该 HubSpot Project 已有关联 Ticket（快照 `ticketIds` 非空），Project 链接挂 `existing_tickets_pending`。~~ **已由 §9.12 #3 取代（代码不再使用该标记）：** 改为动态门槛——Project 关联的 Ticket 中，既未补绑到本项目、也未被 PM 放行（`released_ticket_ids`）的，就是待处理存量单；只要有一张，该项目就不自动建单（§9.5，阻断码 `EXISTING_TICKETS_PENDING`），派发前再查一次，若出现新的待处理单则撤回未发出的建单作业和链接。
- PM 在项目页「HubSpot 工单关联」里做两件事：逐张补绑存量 Ticket；补绑完成后点「其余存量工单无需关联，开始自动建单」，把当时仍未补绑的 Ticket 记入 `released_ticket_ids`（放行）。没有存量 Ticket 的项目受理后直接开始自动建单。
- 清除动作要求 projects.manage、项目负责人身份、`integrations.hubspot.bind` 和 Project 链接的 revision，写一条审计，重复提交幂等。
- 补绑校验（bindState）新增一条：AIGC 项目已关联 HubSpot Project 时，Ticket 必须在该 Project 最近一次同步的关联快照 `ticketIds` 里，否则 409，错误码 `TICKET_NOT_IN_PROJECT`。快照每轮轮询刷新（关联变化会改变 Project 哈希），因此不在事务内联网。
- project 模式下，Ticket 入站时若它出现在某个已受理 Project 链接的 `ticketIds` 中，挂 `bind_candidate`，否则挂 `awaiting_project`。补绑弹窗按这份快照列出候选 Ticket，点选即填入。

**S3 自动建 Ticket。**
- **补齐方式。** 不在受理事务内入队，改为 worker 每轮补齐，这样也能覆盖受理后新增的语言任务。同时满足以下条件的语言任务，新建一条 `aigc_origin` 链接并入队 create：
  - 连接为 controlled_bidirectional，且 `HUBSPOT_CREATE_ENABLED`、`HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED` 均为 1；
  - Project 链接已受理（有 `project_id` 和 `external_project_id`），`sync_state` 为 synced，且没有待处理存量单（§9.12 #3 动态门槛）；
  - 项目未暂停、未终止、未删除；语言任务状态不是已终止、已暂停；
  - 该任务范围内没有任何链接（含整项目占位）。
  每轮最多补 20 条。
- **0016 迁移。** `hubspot_object_links` 允许 `aigc_origin` 链接的 `request_id` 为空，但必须有 `language_project_id`；`__uq_origin` 改为对 `(connection_id, request_id, IF(request_id IS NULL, language_project_id, NULL))` 求哈希，按任务排重，与按需求排重的旧键互不冲突。
- **入站识别。** 带 `aigc_origin_key` 的 Ticket 先按需求 ID 找 aigc_origin 链接，找不到再按语言任务 ID 找；命中后按 §3.3 原规则只由发送作业或 J11 认领，不会另建 auto_intake 链接。
- **写入内容。** 属性同 §9.5，另补两点：
  - 时长映射：5、10、15、30、45、60、90、120、180 秒映射为同名枚举，其他时长写 `Custom`，时长为空不写。
  - 关联两项：Project（1241）；Primary 公司取 Project 链接快照中的 Primary 公司，Deseret 取 `HUBSPOT_DESERET_COMPANY_ID`。
- **身份核对。** 写后核对改为：
  - 公司等于上述 Primary 公司；
  - 负责人等于项目负责人（PM）在 `HUBSPOT_OWNER_EMAILS` 中的映射；
  - `aigc_origin_key` 等于语言任务 ID。
  PM 无 owner 映射时作业 blocked，结果码 `CREATE_OWNER_UNMAPPED`。

**S4、S5 的 Project 写入：Project 链接自带单槽发件箱。**
- 同一个 Project 链接上，project_create 与 project_complete 先后发生、不会并发。因此不复用 Ticket 作业队列，而在 `hubspot_project_links` 上加一组单槽列（0016）：`op`、`op_state`、`op_payload_json`、`op_attempts`、`op_next_ms`、`op_lease_owner`、`op_lease_until_ms`、`op_dispatched_ms`、`op_result_code`。
- 语义与 §5 相同：先在独立事务里写入 `op_dispatched_ms`，再发 HTTP；明确拒收（429 / 401 / 403 / 400 / 422）按 J13 分流为 retry 或 blocked（唯一值冲突除外，见 §9.16）；超时、5xx、断连一律 uncertain，只读对账，不自动重发。
- 对账方式：project_create 按唯一属性 `aigc_project_id` 查询；project_complete 重新 GET 并核对阶段、日期与属性历史来源。

**S4 Project 完成。**
- **入队条件（worker 每轮检查）。**
  - 开关 `HUBSPOT_PROJECT_COMPLETE_ENABLED=1`，连接为 controlled_bidirectional；
  - Project 链接已受理、synced、单槽为空；
  - AIGC 项目全部未终止的语言任务都已交付或归档；
  - 项目范围内至少有一条 Ticket 链接，且每条都满足：synced、没有队首作业、快照阶段为 Completed、`last_outbound_hash` 与入站哈希一致（证明是本系统结单）。
- **写入内容。** `actual_completion_date` 取各 Ticket 快照实际完成日期中最晚的一天。
- **写前 GET。**
  - 远端为 Planning、Execution 或 Review 才 PATCH `hs_pipeline_stage` 与 `actual_completion_date`；
  - 已 Completed 且日期一致记 applied，零 PATCH；
  - On Hold、Cancelled 或未知阶段记 blocked，链接进 pending_review，标记 `external_stage_changed`。
- **完成后再新增任务。** Project 链接进 pending_review，标记 `task_added_after_completion`，不自动重开。

**S5 Deseret 建 Project。** worker 每轮检查，对同时满足以下条件的 AIGC 项目，新建 `origin='aigc_origin'` 的 Project 链接（无外部 ID，sync_state 为 outbox_pending），并在单槽入队 project_create：
- 配置齐全：`HUBSPOT_DESERET_PROJECT_ENABLED=1`、`HUBSPOT_UNIQUE_PROJECT_ID_VERIFIED=1`，并已配置公司 ID 与交易单 ID；
- 连接为 controlled_bidirectional；
- 项目在 `deseret_project_links` 中、`state_json.intake='accepted'`，且还没有 Project 链接；
- 项目未暂停、未终止。

发送时：
- **查重。** 先按 `aigc_project_id` 查重，唯一命中就直接认领；否则 POST，属性同 §9.7，关联两项：Primary 公司 1299、交易单 1238。
- **写后核对。** 写入 `external_project_id`，链接置 synced。
- **之后。** 由 S3 为各语言任务建 Ticket，由 S4 结项。

**新增配置。** `HUBSPOT_PROJECT_COMPLETE_ENABLED`、`HUBSPOT_DESERET_PROJECT_ENABLED`、`HUBSPOT_UNIQUE_PROJECT_ID_VERIFIED`、`HUBSPOT_DESERET_COMPANY_ID`、`HUBSPOT_DESERET_DEAL_ID`，默认全部关闭或为空。

### 9.12　交叉审查后的修订（2026-12-07，GPT 独立审查 15 项）

GPT（gpt-6.2-astra，high）只读审查了 §9 和实现，提出 15 项问题。本节记录处理结果，与 §9.11 冲突时以本节为准。

| # | 问题 | 处理 |
|---|---|---|
| 1 | Project 摘要按客户返回，同客户其他销售或 PM 的项目会被看到 | 已修。逐条按业务范围过滤：销售只看本人的需求和项目；PM 看指派给本人或未指派的需求，以及本人负责的项目；未受理的 staging 只对有补绑权限的 PM 显示 |
| 2 | 已受理 Project 换了 Primary 公司，可能往新客户建 Ticket | 已修。公司变化进入 pending_review（`ownership_changed`），停止出站；建单和结项前都要求公司经 `HUBSPOT_COMPANY_CLIENTS` 映射到本地客户，或为 Deseret 配置公司配 Deseret 客户。仅凭 Project 快照不认任何公司 |
| 3 | 存量单门槛会被轮询清掉；放行后新出现的手工单挡不住 | 已修。改为动态门槛：Project 关联的 Ticket 中，既未关联到本项目、也未被 PM 放行的，就是“待处理存量单”。只要有一张，就不入队建单；派发前再查一次，若出现新的待处理单，撤回未发出的建单作业和链接。PM 放行只记录当时那几张 Ticket ID（`released_ticket_ids`），之后新增的手工单会重新挡住 |
| 4 | 结项判断没有逐任务核对；终止任务的旧单会永久卡住；哈希相等不能证明是本系统关单 | 已修。逐个有效任务核对；已终止任务的 Ticket 不计入；覆盖 Ticket 必须 synced 或 history_only、没有队首作业、快照阶段为 Completed，日期取最晚一张。在 Ticket 出现之前就已交付的任务不阻挡结项（业务上工作已完成），这一条与 GPT 建议不同，是有意保留的规则 |
| 5 | 补绑可能认错 Ticket（快照过期、语种不符） | 已修。lookup / confirm 在事务外实时读取 Project 的 Ticket 关联来核对；Ticket 语种与所选语言任务不一致时 409（`TICKET_LANGUAGE_MISMATCH`） |
| 6 | Project 移出管线、归档或删除后无法发现 | 已修。Project 游标增加 bound 阶段，每轮按 ID 重读已知 Project；确定 404 时挂 `remote_project_missing`，有本地业务的进 pending_review |
| 7 | 远端修订会覆盖 PM 已保存的规划 | 已修。Project 链接保存上次应用的 request revision 和 plan version（0016 新增两列）；不一致时进 pending_review，不自动修订 |
| 8 | 从 Ticket 模式切换时会重复生成需求 | 已修。Project 首次提升前，检查它的 Ticket 是否已在旧模式生成需求或项目；有的话不建需求，挂 `legacy_ticket_intake` 并进 pending_review，由 PM 处理 |
| 9 | Project 写后核对可能把别人的修改认作本系统成功；Deseret 认领只看唯一键 | 已修。结项要求阶段和实际完成日期两个字段的最新来源都是本集成，且时间晚于派发；派发前核对公司未变；Deseret 认领要求唯一键、配置公司和管线同时一致 |
| 10 | 删除可能越过在途写入，并保留完整快照 | 已修。存在已派发、未确认结果的 Project 写入时，删除前置和删除都返回 409；删除只保留外部 ID 作为防重导入墓碑，清空快照和发件箱 |
| 11 | 先交付、后建单的任务永远不会结单 | 已修。补齐建单跳过已交付和已归档的任务；结项规则同第 4 项 |
| 12 | 单槽覆盖、降级后不再对账 | 部分修复。结果不确定的写入在任何连接模式下都会只读对账；收到回执时核对租约仍然有效；过期租约按有无派发标记分流为重试或不确定。create 成功后单槽会被 complete 覆盖，审计日志保留每次写入记录 |
| 13 | 本地条件修复或回收恢复后不生效 | 已修。staging 每轮重新评估本地准入；回收恢复后需求重新可用时，链接自动恢复 |
| 14 | 固定前 200 条会漏项目 | 已修。补齐只选“有待建任务”的项目；结项按 ID 分页扫描全部已受理项目 |
| 15 | 任务 ID 与需求 ID 共用 `aigc_origin_key` | 已修。任务 Ticket 的唯一键使用 `task:<语言任务 ID>`；入站按前缀分别查找；关系校验补上需求项目与链接项目一致 |

### 9.13　第二轮交叉审查后的修订（2026-12-07）

GPT 第二轮复核了 §9.12。确认已修好的有：已知 Project 复核、规划版本保护、在途删除拦截、任务键隔离。另外提出 13 处仍有缺口，处理如下，与前文冲突时以本节为准。

| 领域 | 问题 | 处理 |
|---|---|---|
| 换公司 | Project 换了客户后，旧客户的人仍能看到新客户的内容；project 模式下 Ticket 换公司不被识别 | 摘要对 `ownership_changed` 的链接隐藏远端内容；project 模式的 Ticket 按公司映射判断归属变化 |
| Ticket 归属 | Ticket 从 Project A 移到同公司的 B 后，A 的交付仍可能关闭它；已填但未映射的语种可以绑到英语任务 | Ticket 读取带回所属 Project（关联 1241）。已绑定 HubSpot Project 的项目，认领、关单、对账都要求 Ticket 仍属于该 Project。已填但未映射的语种一律视为不匹配 |
| 派发窗口 | 派发前的第二次检查读的是旧快照，新增的手工单或换公司都挡不住 | 建单派发前实时读取 HubSpot Project，用实时的 Ticket 列表和公司再检查一次门槛。项目已暂停或任务已交付时，撤回未发出的作业 |
| 结项 | 有未关联的开放手工单时仍可能结项；完成日期可能早于实际交付 | 存在未关联且未放行的 Ticket 时不结项；没有 Ticket 的已交付任务，用它自己的交付回执日期参与取最晚日期 |
| 交付后补绑 | 补绑到已交付任务的 Ticket 不会自动结单 | 保留为人工步骤：补绑时打 `delivered_before_link`，项目页实时提示“该语言任务已交付，请在 HubSpot 把这张工单改为已完成”；人工结单后由回执核对认领 |
| 迟到回执 | 回执会把派发后改成的暂停或复核状态覆盖回 synced；Deseret 认领不看交易单 | 写回快照时保留暂停和复核状态；结项写后核对公司和管线；Deseret 认领还要求 Project 关联了配置的交易单（关联 1238） |
| 降级 | 降为只读后，Project 单槽里未发出的写入在恢复写入后会直接发出 | 降级时把未发出的 Project 写入置 blocked（`POLICY_REVIEW_REQUIRED`）。被阻断且从未发出的结项会在下次满足条件时重新入队；建 Project 按 15 分钟退避重新激活 |
| 饥饿 | 前 50 个项目或前 10 个不确定写入可能永远挡住后面的 | 建单候选分页扫描全部项目；不确定写入每次只读核对失败后退避，不再占住名额；只读模式只取不确定写入和过期租约 |
| 本地预检 | 唯一属性检查失败时已经写了派发标记，变成永久的不确定写入 | 唯一属性检查移到派发标记之前，失败按读错误重试 |
| 无法处置 | 旧模式重复和规划冲突进入复核后，PM 没有入口处理 | 新增「已核对」动作（`POST /api/integrations/hubspot/project-links/:id/acknowledge`），需要项目负责人权限和链接 revision，写审计。可确认的原因有：远端修改、阶段变化、结项后新增任务、远端不存在、旧方式已受理。旧方式已受理的转为 history_only；换公司和本地需求缺失不能这样确认。建单只对 Planning、Execution、Review 阶段的 Project 进行 |
| 回收恢复 | 恢复后的需求可能永远不再同步，或带着旧冲突直接通过 | bound 阶段包含仍有需求的 paused_recycled 链接；恢复时如有冲突快照，回到 pending_review |
| 删除与校验 | 摘要未检查删除锁；墓碑残留哈希和单槽；关系校验漏掉一种不一致 | 摘要逐行检查删除锁；墓碑只保留外部 ID 和删除时间；关系校验补上“链接有项目但需求的 project_id 为空” |

已知限制，与 Ticket 规则一致：
- 已派发且结果不确定的 Project 写入，删除前须先人工对账。
- 单槽在 create 成功后会被 complete 复用，历次写入由审计日志 `hubspot.project_written`、`hubspot.project_write_rejected`、`hubspot.project_reconciled` 留存。

### 9.14　第三轮交叉审查后的修订（2026-12-07）

| 领域 | 处理 |
|---|---|
| 换公司 | 公司变化一律先记 `ownership_changed`，即使阶段同时变化。被标记的 Project 和 Ticket 在摘要中都隐藏远端内容，包括 Ticket ID 列表和待处理清单；差异接口直接拒绝（409）。公司改回原客户后自动解除这一标记 |
| 结项 | 写前用实时读到的 Ticket 列表再查一次待处理单；结项作业记录入队时的公司，写前核对、写后核对和不确定对账都以它为准，不用之后被改写的快照 |
| 建单 | 派发前实时读取的 Project 必须仍在 AIGC 管线、处于 Planning/Execution/Review、公司未变；按唯一键找到的正确 Ticket 先认领，再查门槛 |
| 冻结 | 只自动重试可自行恢复的阻断：结项为 `COMPLETION_CHANGED`、`PREFLIGHT_READ_FAILED`，建 Project 为 `CREATE_OWNER_UNMAPPED`、`PREFLIGHT_READ_FAILED`。降级冻结（`POLICY_REVIEW_REQUIRED`）和 HTTP 明确拒收必须由 PM 用「已核对」清除后重新检查 |
| 「已核对」 | 远端不存在（`remote_project_missing`）不能这样确认，也不再是持久标记：之后读得到就自动解除。没有剩余原因的复核自动回到 synced。复核中的链接每轮都重新评估，结果不变时不写库，避免版本号空转 |
| 保留本地 | 修订只写入远端实际变化的字段（名称、描述、交期、语言各自判断），PM 保留的内容不会被之后无关的修改带回 |
| 交付钩子 | 尚未取得外部 ID 的 AIGC 建单占位不参与交付写回，由派发时撤回 |
| 回收恢复 | 恢复要求需求或项目重新有效，且客户处于启用状态；Deseret 这类没有需求的链接按项目判断 |
| 受理页 | 受理弹窗中的 HubSpot 项目复核提供「已核对」按钮 |
| 审计 | 认领已有 Project（`ALREADY_CREATED`）和已完成（`ALREADY_COMPLETED`）也写 `hubspot.project_written` 审计 |
| 墓碑 | 清空远端修改时间 |
| 关联读取 | 只有对象本身返回 404 才算“不存在”；关联列表 404 视为暂时无法读取，不会误判 |

### 9.15　第四轮收尾复核后的修订（2026-12-07）

GPT 第四轮逐项复核第三轮：9 项已修复，5 项部分修复，另提出 4 个阻断问题。全部处理如下：

| 领域 | 处理 |
|---|---|
| 差异接口与摘要 | Ticket 快照记录所属 Project（关联 1241）。差异接口要求远端快照的公司仍映射到本链接客户，并且 Ticket 仍属于已绑定的 HubSpot Project，否则 409。常规摘要和交付视图对 `ownership_changed` 的 Ticket 都隐藏交期、返工备注等远端内容 |
| 同客户跨项目 | project 模式下，Ticket 移到另一个 HubSpot Project 同样记为 `ownership_changed` |
| 结项 | 只有当前仍属于该 Project 的 Ticket 才算覆盖。history_only 链接不算覆盖，对应任务改用它自己的交付回执日期。结项作业缺少入队公司时，按核对失败处理 |
| 停用客户 | Deseret 建 Project 的候选查询和派发都要求客户处于启用状态 |
| 降级冻结 | 已领取但尚未发出的写入也会被冻结，并释放租约 |
| 回收恢复 | bound 阶段包含没有需求、但有项目的暂停链接（Deseret） |

已知限制：
- 无客户复核队列（摘要 P11）每次最多显示 200 条。
- 已派发且结果不确定的 Project 写入，删除前须人工对账。

### 9.16　唯一属性命名、临时身份模式的否决与保留的通用修正（2026-12-08）

**命名：**
- Ticket 唯一属性定名为 **`aigc_origin_key`**（原计划叫 `aigc_request_id`）。它的值是 `task:<语言任务 ID>`（Project 受理）或 `<需求 ID>`（Ticket 受理），存的是“来源键”，而不只是需求 ID。
- Project 唯一属性仍为 **`aigc_project_id`**，值为 AIGC 项目 ID。

两者的内部名一旦在 HubSpot 建好就不可更改。核验开关沿用原环境变量名：`HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED` 核验的是 `aigc_origin_key`，`HUBSPOT_UNIQUE_PROJECT_ID_VERIFIED` 核验的是 `aigc_project_id`。

**临时身份模式已否决：**
- **试过什么：** 唯一属性尚未建好时，曾试做“临时身份模式”：建单不写唯一键，靠返回 ID、字段匹配和人工确认来认定是不是我方创建的对象。
- **为什么否决：** GPT 独立复核五轮，每轮都能在“猜测哪个对象是我方创建的”这一环节找到新的错绑路径，例如：
  - 两个作业争用同一张 Ticket；
  - 人工确认与迟到的返回 ID 竞争；
  - 合并别名绕过占用检查。

  用户 2026-12-08 决定：等管理员建好唯一属性再做 S3 和 S5，临时模式的代码全部移除。

**同期保留的通用修正**（复核中发现，正式方案同样受影响）：
- **写入白名单 `HUBSPOT_WRITE_PROJECT_ALLOWLIST`**（本地 AIGC 项目 ID，逗号分隔；纯空白或仅含分隔符时报错，重复 ID 自动去重）。设置后：
  - 所有出站写入都只放行名单内的项目：Ticket 建单、结单、备注，以及 Project 建立、完成。
  - 名单外的作业在领取前就推后（P45、P47），不进入复核，状态可恢复。
  - 名单外项目的交付流程和界面不要求选择验收状态（平台摘要提供 `writeProjects`）。
  - 需求级建单不会插入占位链接；Deseret 候选按名单逐个查询（P46）。

  生产 UAT 期间必须设置。
- **任务 Ticket 的确切目标：** 派发标记同时记录 Primary 公司和 HubSpot Project（P42）。立即回读和恢复对账都要求 Ticket 正好位于这个目标；同一客户的其他公司不算。
- **占用检查（P43）：** 任何认领入口（立即回读、预查、恢复对账、普通补绑）都会遍历 Ticket 的全部别名（含本地已知的历史别名），拒绝已被 PM 放行的 ID，以及被其他未决建单持有返回 ID 的 ID。批量放行也不会放行被持有的 ID。
- **返回 ID 不可替换：** 已记录返回 ID 的建单，恢复对账查到的必须是同一个 ID。这类建单也不能走双签“未生效证明”，界面只对其余写入提供这个入口。
- **提交时重验本地归属：** 认领前重读本地项目、任务和客户（`liveScope`）。HubSpot 读取期间本地项目换了客户的，不认领。
- **已完成的 Ticket：** 认领时 Ticket 已是 Completed，就转入回执复核（`verify_completion_receipt`），清空出站哈希，保留独立争议和暂停状态。S4 遇到该标记一律不结项。
- **S4 结项：**
  - 任一任务链接还有未结束的建单作业（P44：pending、retry、running 或 uncertain）时不结项；已裁决为未生效的不算。
  - 覆盖任务的 Ticket 必须是 `Accepted` 才算证据。
- **S5 目标固化：**
  - 入队时记录客户、公司、Deal 和管线，前提是按权威映射该公司属于该客户；
  - 派发前四项都须与当前配置一致，否则返回 `CREATE_TARGET_CHANGED`；
  - POST、立即回读和恢复对账都按记录的目标核验，并重验当前客户和本地项目。
- **唯一值冲突（2026-12-08 生产 UAT S3-W5 实测，`5b52d1d`）：** HubSpot 对重复的唯一值返回 **400** VALIDATION_ERROR（消息含 `propertyName=aigc_origin_key` 或 `aigc_project_id` 及 “already has that value”），而不是 409。传输层（`isUniqueValueConflict`）把这类写响应按 409 身份冲突处理，不走 J13 的 blocked：作业转 uncertain（`REMOTE_OUTCOME_UNKNOWN`），下一轮对账按唯一键查回，命中且位于记录的目标时认领为 `APPLIED_RECONCILED`。发送前查重已找到同键对象时，结果码为 `ALREADY_CREATED`。其他 400 仍按 J13 处理。
- **读取：** Ticket 和 Project 的 GET 始终请求唯一键（属性不存在时 HubSpot 会忽略，已实测）。对已派发作业做只读核验时，不受当前开关限制。轮询中自动对账遇到 404 不中断整轮，也不会误标缺失。

**已知限制：**
- 存量需求的 Project 语种不会被自动重算。
- 批量放行只能核对成员的主 ID。
- 白名单下，名单外的 blocked Deseret 作业不会被重新激活，但仍占用 P37 的扫描窗口。

### 9.17　受理范围：UAT 白名单与上线截止时间（2026-12-08）

**问题：** Project 游标从 0 开始，首次只读轮询会收进 AIGC 管线中全部在范围内的 Project。2026-12-08 只读统计：管线共 23 个 Project，会进入受理的有 15 个，其中 12 个是真实项目，大多已在 AIGC 中立项。

由此带来两层后果：
- **混乱：** 这些 Project 会以“未分配客户”的状态出现在 PM 的列表里。
- **重复：** 之后一旦映射了这些客户的公司，处于 Planning/Execution 的 Project 会自动生成需求，与已有项目重复。

用户同日决定按以下规则处理。

**配置：**
- **`HUBSPOT_INTAKE_PROJECT_ALLOWLIST`（UAT 期间用）：** 逗号分隔的 HubSpot Project ID，只收名单内的 Project 及其 Ticket。
- **`HUBSPOT_PROJECT_INTAKE_SINCE`（上线时用）：** 带时区的时刻，例如 `2026-12-15T00:00:00+08:00`。只收在此时刻及之后创建的 Project（看 `hs_createdate`，不会被修改）。白名单已设置时，以白名单为准。
- 两项均为可选：空串或不设置表示不限。只含空白或分隔符、ID 非数字、时刻缺时区，都会报错。

**规则：**
- **只管首次发现：** 范围外的新 Project 不写任何行，也不进入需求受理。已存在的链接不受范围影响，继续同步；UAT 转上线后，UAT Project 照常同步。
- **Ticket 跟随所属 Project：** 新 Ticket 只要关联到任一已收进的 Project 就收进。没有 Project 关联的 Ticket，白名单下一律跳过；截止时间下，按 Ticket 自身的创建时间判断。关联读取未知的，一律跳过。
- **已知限制：** HubSpot 改关联未必更新修改时间，所以新挂到已收进 Project 上的 Ticket，要等它下次被修改才会被轮询到。Project 本身每轮都会重读，存量工单闸门和补绑列表照样能看到它。
- **把截止时间提前**会立即收进更早的 Project，属于受控变更，须单独授权。

**两个白名单的区别：**
- 受理白名单写 **HubSpot Project ID**，决定哪些 Project 进来。
- 写入白名单 `HUBSPOT_WRITE_PROJECT_ALLOWLIST` 写 **本地 AIGC 项目 ID**，决定哪些项目会被写回 HubSpot。

UAT 期间两份名单都只放 UAT 项目。

**存量项目（上线前处理）：**
- 截止时间之前的真实 Project 逐个对照，决定“关联已有 AIGC 项目”或“忽略”。
- “关联已有项目”功能与对照表一起做，不在 UAT 关键路径上。关联时由 PM 选择：
  - **关联并补建：** 为缺 Ticket 的任务补建；
  - **仅关联：** 不补建，存量工单手工补绑。
- 上线后若销售为 AIGC 已有的工作新建了 HubSpot Project，PM 在受理时同样可以改为“关联已有项目”，避免重复。
- HubSpot 中已有手工建的 Deseret Project “AIGC-Deseret Book - 3 New Book Trailers”（ID 826958662391），与 S5 方案一起决定，避免重复。

**同期运维：** 2026-12-07 Ticket 受理试运行留下的 17 条纯暂存 Ticket 链接已于 2026-12-08 经用户批准删除，备份在服务器的 `~/hubspot-staging-before-delete-20261208T012734Z.sql.gz`。删除时未建删除墓碑。

**§9.17 补充（GPT 复核后）：**
- **父 Project 须处于有效状态：** 新 Ticket 只能经“已收进且有效”的父 Project 收进。删除后留下的墓碑行（`paused_recycled`）和仅历史链接（`history_only`）都不算。
- **人工补绑同样受范围约束：** 设置了受理范围时，只能补绑到已关联其 HubSpot Project 的本地项目，否则返回 409 `TICKET_OUT_OF_SCOPE`。带 `aigc_origin_key` 的 Ticket 属于对应的建单，不能人工补绑。
- **白名单内的 Project 按 ID 读取：** 白名单内尚未收进的 Project 每轮按 ID 直接读取，加入白名单后不必等它在 HubSpot 里被修改。白名单外、也没有已存链接的 Project 一律不读，它的读取故障不会卡住整页。
- **配置校验：** 受理范围只在 `HUBSPOT_INTAKE_UNIT=project` 下有效，与 Ticket 模式同时设置时拒绝启动。截止时间须是真实的日历时刻：不存在的日期（如 2 月 30 日）、24 时都会报错。
- **截止时间提前的操作：** 先改配置，再把 Project 游标的水位回拨到新的截止时间（运维脚本，须单独授权）。回拨前已越过水位的旧 Ticket，由 Project 成员清单和补绑入口覆盖，不另行回扫。
- **已知限制：** Ticket 的 Project 关联读取一时失败（未知）时，这次 Ticket 不收进；之后它被修改，或父 Project 的成员清单被补绑入口读取时，可以补回。
- **同期修正：**
  - 待核回执标记 `verify_completion_receipt` 只在回执核验通过时清除，后续读取不会抹掉它；
  - S3 预查只按实时读到的 Project 认领；派发时没有记录目标的旧作业不自动认领；需求级预查也做占用检查；
  - S5 拿到返回 ID 后立即落库（P48）。
