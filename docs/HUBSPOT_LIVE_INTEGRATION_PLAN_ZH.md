# HubSpot 真实联调方案与管理员开通清单

2026-12-07 · 草案，待用户确认。本文只是计划，不授权任何部署、推送或对 Portal 的写入；每一步仍须用户另行授权。

来源：仓库规格与手册（[TECH_SPEC](../prototypes/phase2-hubspot-20261205/TECH_SPEC_ZH.md) §1、§6–§8，[部署手册](HUBSPOT_DEPLOYMENT_ZH.md)，[第一阶段验收](HUBSPOT_STAGE1_VALIDATION_ZH.md)）、12-04 至 12-06 与 Antigravity 的讨论记录、GPT（gpt-6.2-astra，high）独立方案，以及 2026-12-07 逐条核对的 HubSpot 官方文档（见文末）。Gemini CLI 因账号层级不再受支持，本轮未能参与。

## 1. 结论

1. **鉴权：只读阶段（P1–P2）直接用现有的、已生效的只读 key，不新建应用。** 它是旧版私有应用 **App ID 65259733**（由 hbcore-two LW 账号创建）的 access token，以 `pat-na2` 开头，2026-12-06 00:05（UTC+8；UTC 为 12-05 16:05）已用它完成过只读冷同步，从不写入。到写回和 Webhook 阶段（P3–P4）再二选一：
   - **方案 a：** 在这个现有应用上加写权限，并配置 Webhook 订阅。前提是 HubSpot 仍允许修改现有应用的设置（官方未写明，待核实）。
   - **方案 b：** 新建一个项目制私有应用（private / static），只用于写回。
   - **对比：** a 改动最少；b 的权限可以细分到读和写，写入方身份也是独立的，便于在属性历史里核对 sourceId。另外，自 2026-10-26 起不能再新建旧版私有应用；现有的照常可用，但 2027 年 9 月前要迁移到项目制。所以选 a 的话，迁移仍要另外排期。
   - **P1 复查（12-07）：** 第一次调用旧版 token 信息接口返回 404，原因是请求缺少 `Authorization: Bearer` 头；补上后返回 App ID 65259733，确认是**旧版私有应用**。权限共 8 项，全部只读：`oauth`、`crm.objects.deals.read`、`crm.schemas.deals.read`、`crm.objects.owners.read`、`crm.objects.tickets.read`、`crm.schemas.tickets.read`、`crm.objects.projects.read`、`crm.schemas.projects.read`。第一步写入采用方案 a：在这个应用上加开 `crm.objects.tickets.write`、`crm.objects.projects.write`、`crm.objects.companies.read`。
2. **变更通知：轮询是唯一事实来源；Webhook 改用应用订阅（v3 签名），Workflow「发送 Webhook」只作备选。** 这一条推翻了 12-05 的方案（当时定的是 Workflow Webhook），理由见 §3。
3. **测试环境：只读阶段直接连正式 Portal；写回只在正式 Portal 用一张专用测试单验证。** 沙盒复制后阶段 ID 会变，而代码写死了正式 Portal 的阶段 ID，所以沙盒验证不了写回。
4. **顺序：** 管理员准备 → 本地只读核验 → 只读轮询（12-07 实际在新加坡生产机执行，见 P2 进展） → （可选）Webhook → 测试单写回 Completed → 小范围生产放行。Rework 和 On Hold 写回位、外建 Ticket、Note 都不在本轮范围。

## P1 只读核验结果（2026-12-07，经用户授权）

使用现有 key，共 20 个请求，**写入 0 次**。只保留 ID、计数和标签，原始报告在 `tmp/hubspot-live-p1/report-20261207.json`（不入库）。

| 核对项 | 结果 |
|---|---|
| Portal | 246959968 ✔；账号类型 STANDARD（不是沙盒）；数据托管 na2 |
| 时区 | **Asia/Shanghai（+08:00）**。配置默认 Asia/Singapore，部署时改为 Asia/Shanghai |
| 管线 2539430644 | 「AIGC / AEO-GEO Service」，共 9 个阶段，ID 与 `lib/hubspot-contract.ts` **全部一致** ✔；Completed 是唯一的 CLOSED 状态 |
| 主公司关联标签 | Primary（HUBSPOT_DEFINED，typeId 26）✔；样本工单有 1 个 Primary 公司 |
| 集成用到的工单属性 | 11 个全部存在 ✔。`acceptance_status` 含 Accepted / Partially Accepted；`aigc_language` 有 25 个选项，与 Spec 一致 |
| `aigc_origin_key` | 404，尚未创建。外建保持关闭，符合预期 |
| 工单数 | 本管线 **94 条**：Completed 62、Draft 11、In Progress / Client Review / Rework 各 6、Not Started 2、Ready for Delivery 1；视频类 86。**与 Spec §1 完全一致**。12-06 00:06（UTC+8）记录的 57 条，原因是当时的脚本对全门户 751 条工单不加过滤、只翻了前 500 条，再在本地计数（Antigravity 记录第 2010 行原始输出：totalTickets 500、管线内 57、视频类 52），不是数据变化；12-07 两次实测均为 94 / 751。整个门户共 751 条工单（其他管线的工单事件也会推到应用 Webhook，需在本地过滤） |
| 属性变更历史 | 能读取。样本工单的阶段变更来源是 CRM_UI |
| **key 的类型和权限** | **旧版私有应用 App ID 65259733**，由 hbcore-two LW 账号创建。`POST /oauth/v2/private-apps/get/access-token-info` 需同时带 `Authorization: Bearer` 头和请求体 `tokenKey`；首次调用缺少该头而返回 404，曾被误判为“不是旧版私有应用”，同日复查已更正。权限 8 项全部只读（见 §1 第 1 条）；没有公司读取，这解释了直接读公司对象返回 403 |

**补充核验（同日，只读 1 个请求）：** `GET /account-info/v3/api-usage/daily/private-apps` 返回私有应用每日上限 **625,000**，这是 Professional 的标准额度（Enterprise 为 1,000,000）。门户界面也显示「Upgrade to Enterprise」，因此账户**大概率是 Professional，没有 standard sandbox**。这个 key 的调用计入私有应用用量，说明它是私有应用而不是 Service Key；随后的 token 信息接口复查确认它是旧版私有应用 App ID 65259733。另外，当日全账户私有应用已调用 1,575 次（本次核验约 20 次），说明门户里还有其他私有应用在持续调用，与 §6 第 6 项“未知写入方”有关，需要管理员一并查清。

**对方案的影响：**

- 只读阶段的前提已全部满足，可以进入 P2（测试服只读轮询）。
- 这个 key 属于旧版私有应用，方案 a 在同一应用上加写权限和 Webhook 订阅，不需要新建应用。旧版私有应用须在 2027 年 9 月前迁移到项目制，这项迁移另行排期（见 §8）。

## 2. 鉴权方式对比

| 方式 | 现状 | 本项目取舍 |
|---|---|---|
| 现有旧版私有应用 token（App ID 65259733，`pat-na2`，已生效、只读） | 12-06 00:05（UTC+8）已用于只读冷同步。能读工单、deals、owners、notes 和工单与公司的关联（12-05 上午曾返回 403，权限调整后 12-06 起为 200）；直接读公司对象和 automation 仍返回 403（12-07 复现） | **P1–P2 直接使用。** 写回或 Webhook 阶段如果走方案 a，需要管理员在这个应用上加权限 |
| 项目制私有应用（static token） | 新应用的唯一途径。用 HubSpot CLI 创建和上传（`hs project create` / `hs project upload`），在 Portal 里安装后，从应用设置取 token；可声明 Webhook 订阅 | 写回阶段的方案 b；也是 2027 年 9 月前迁移的目标形态 |
| 旧版私有应用的新建 | 2026-10-26 起不能新建；现有的继续可用；2027 年 9 月前须迁移 | 只影响“新建”，不影响现有 key |
| Service Keys（公开测试版） | 设置 → 集成 → Service Keys；不支持 Webhook；需要 Developer Tools 权限 | 不采用：之后要接 Webhook |
| OAuth 公共应用 | 用于分发给多个客户 | 不采用：只有单一 Portal，代码只读取固定 token |

## 3. 变更通知方式

| | 只轮询 | 应用 Webhook 订阅（推荐） | Workflow「发送 Webhook」（备选） |
|---|---|---|---|
| 前提 | 只需出站 HTTPS | 公网 HTTPS 入口；在应用配置里声明订阅 | 公网 HTTPS；**Data Hub Professional 或 Enterprise** |
| 签名 | — | v3：`X-HubSpot-Signature-v3` 加时间戳，HMAC-SHA256，用 client secret，5 分钟窗口（与 Spec 默认一致） | v2：`X-HubSpot-Signature`，对 secret + 方法 + URI + 正文做 SHA-256，**没有时间戳**，所以无法防重放 |
| 过滤 | 按管线和修改时间搜索 | 可指定属性（如 `hs_pipeline_stage`），但不能按管线过滤；收到后 GET 复核，再在本地按管线过滤 | 可按管线、属性过滤，可自定义正文 |
| 对 Portal 的改动 | 无 | 无（配置在应用里，版本可追溯） | 要在 Portal 新增和维护 Workflow，现有 65 条 Workflow 之外再加一条 |
| 失败时 | — | 2xx 以外会重投（旧版文档：24 小时内最多 10 次，5 秒超时；新平台待核实） | 依 Workflow 配置 |

**为什么改选应用订阅：** v3 签名带时间戳，能防重放，Spec 默认就是 v3；不依赖 Data Hub；也不改动 Portal 里的 Workflow，符合“AIGC 内部流程不影响 HubSpot 事件”的约定。代码两种签名都支持，单一入口一次只启用一种。无论选哪种，Webhook 都只是“有变更”的提示，最终仍以轮询和 GET 为准；Webhook 出问题就撤订阅、关闭入口，系统退回纯轮询。

## 4. 分阶段权限（细分 scope）

| 阶段 | 申请 | 说明 |
|---|---|---|
| 只读（P1–P3） | `crm.objects.tickets.read`、`crm.schemas.tickets.read`、`crm.objects.companies.read` | 读工单、属性历史和搜索；读 `aigc_origin_key` 的属性定义；读工单与主公司的关联及关联标签。同步只调用关联接口，不读公司对象，所以缺 `crm.objects.companies.read` 不影响入库，只是读不到公司名称，需要人工配置 `HUBSPOT_COMPANY_CLIENTS`。`/account-info/v3/details` 在 P1 已实测可调通 |
| 写回 Completed（P4 起） | 加 `crm.objects.tickets.write` | 这个权限同样能新建工单，所以“只写 Completed”由本地模式、写回位和双人审批来保证 |
| 不申请 | contacts、deals、files、automation、owners、companies.write、notes | owner 和公司映射用配置表，不调 API。Note 默认关闭，所需权限（`crm.objects.notes.*`）待核实 |

现有 key 只读、已生效，P1–P2 不需要另外申请权限。它还能读 deals、owners、notes，这些本系统用不到；但因为都是只读，不阻碍联调。以后建新应用或调整权限时，按上表收窄即可。

## 5. 分阶段联调计划

每个阶段都要先满足进入条件，退出条件全部满足才进入下一阶段。任何一项异常就停在当前阶段。

### P0 准备

- **管理员：** 完成 §6 的清单。
- **我们：**
  - 只读阶段沿用现有 key，不需要新建应用。只有写回阶段选方案 b 时，才在本仓库新增应用项目配置（`app-hsmeta.json`，Webhook 订阅放到 P3 再加）。
  - 准备 2 名审批人的公钥（`HUBSPOT_POLICY_APPROVERS`）。只读阶段不需要：仅在连接记录已存在后切换模式（例如切到写回）时才用到。
  - 准备测试服私有配置文件。
  - 把 `HUBSPOT_TIME_ZONE` 改为 Portal 实际时区 Asia/Shanghai。
- **用户授权：** 开发布分支、推送、部署测试服、迁移测试库，每一步都要单独授权。

### P1 本地只读核验（零写入）

**已于 2026-12-07 完成，结果见上方「P1 只读核验结果」。** 核对项：Portal 归属、token 类型、`account-info`、9 个阶段 ID、Primary 关联标签、属性历史，全部通过。key 的类型与权限已于同日复查确认：旧版私有应用 App ID 65259733，8 项只读权限。

### P2 只读轮询（不需要公网入口）

- 开关打开（`HUBSPOT_ENABLED=1`）且数据库里还没有连接记录时，同步程序会**自动**以 `readonly_poll` 建立连接（`db/hubspot-sql.ts` C02、`runtime/hubspot-sync.ts:166`），不需要双人审批。
- **观察 24–48 小时，核对：**
  - 增量游标是否推进。
  - 缺字段的工单是否进入暂存。
  - owner 和公司映射是否正确。
  - 与 Portal 同一时点的工单数是否对得上（应为管线 94 条中的 21 条活跃工单，其中视频类 17 条进入受理流程）。
  - 出站写请求为零。
- **退出条件：** 对账一致，没有越权读取，也没有误建本地需求。

**P2 进展（2026-12-07，经用户授权）：** 实际在**新加坡生产机** `54.179.48.76`（`aigc.lifewood.com`，库 `lifewood_aigc`，与官网共用主机）上执行，而不是内网 Test 机 `192.168.100.17`（库 `lifewood_test`）。

- **上线：** 备份数据库后执行 0014 迁移，上线 `3410ed9`，写入只读配置。映射表为空，未配置 Webhook 和审批人。
- **首轮冷同步：** 管线 94 条中有 21 条活跃工单，其中视频类 17 条，**全部进入暂存区**（原因：缺公司映射和 owner 映射）。生成的需求 0 条，出站写入作业 0，Webhook 事件 0。
- **下一步：** 映射表等业务负责人确认，涉及重复项目、旧单是否导入、人员与客户的对应关系。
- **暂停（2026-12-07 05:57 UTC，用户决定）：** 生产配置改为 `HUBSPOT_ENABLED=0` 并重启服务。新版本和 0014 数据都保留，17 条暂存记录原样保存；两分钟内确认没有建立同步租约，增量游标也没有推进。业务负责人确认对照表（`tmp/hubspot-p2/HubSpot工单对照表-20261207.xlsx`，不入库）之后，先做补绑，再配映射，然后改回 `HUBSPOT_ENABLED=1` 继续。

### P3 Webhook（可选，可以和 P4 互换顺序）

- **入口准备：**
  - `https://aigc.lifewood.com/api/integrations/hubspot/webhook` 经 Cloudflare 和 Nginx 原样转发：保留原始 URI 和请求体，Cloudflare WAF 放行 HubSpot 的 POST。
  - 在应用里声明订阅：工单新建，以及 `hs_pipeline_stage`、`hs_pipeline` 等指定属性的变更。
- **用测试单验证：**
  - 实际签名头确实是 v3。
  - 一次变更只生成一条回执；重复投递不重复处理。
  - 收到后会 GET 最新数据。
  - 断开入口后，轮询能补上漏掉的变更。
- **退出条件：** 以上都通过。失败就撤订阅、关闭入口，保留轮询。

### P4 写回 Completed（Gate 5，只用测试单）

- **进入条件：**
  - 管理员已确认测试单不会触发任何对外通知的 Workflow（见 §6 第 5 项）。
  - 测试单原始状态已存档。
  - 没有其他待发的写回作业。
- **步骤：**
  1. 申请 `crm.objects.tickets.write`。
  2. 确定 `HUBSPOT_SOURCE_ID`：先在测试单上找出本应用写入时属性历史里的 sourceId，再写进配置。
  3. 双人审批切到 `controlled_bidirectional`，写回位掩码设为 1（只开 Completed）。
  4. 绑定测试单。在 AIGC 完成全部签收，并显式选择 Accepted。
  5. 验证：阶段从 `4243065534` 直接变成 `4243065539`，只发生一次 PATCH；Actual Completion Date 和 Acceptance Status 这两个条件必填项写入正确；属性历史的来源是本应用；本地回执与远端一致。
- **结束：** 双人审批关闭写回位，管理员按存档恢复测试单，我们再读一遍确认恢复完成。
- **退出条件：** 全部吻合，并经业务方签字。直接写 Completed 被拒绝时转人工处理；超时或来源冲突时只读对账，不盲目重发。

### P5 小范围生产放行

- 先只放行 1 个真实项目，确认后再逐步扩大范围。
- 保持关闭：Rework 和 On Hold 写回位、外建 Ticket、Note。
- 停用和回退步骤按 [部署手册](HUBSPOT_DEPLOYMENT_ZH.md) §4 执行。注意 `HUBSPOT_ENABLED=0` 只停 worker，公网入口要另外关闭。

## 6. 需要 HubSpot 管理员做的事（中文版）

1. **确认订阅等级：** 我们根据 API 额度推断账户是 Professional、没有沙盒，请确认；同时告诉我们 Service Hub、Data Hub 各是什么版本（「Account & Billing → Products & Add-ons」）。我方的只读账号没有权限查看这一页、Integrations 设置和 Development，所以第 1、2 项需要管理员查。
2. **现有只读 key（已查清，无需处理）：** 它是旧版私有应用 App ID 65259733，由 hbcore-two LW 账号创建，8 项权限全部只读。12-07 已用 token 信息接口确认。只读阶段不需要新建应用，也不需要加权限。
3. **写回阶段才需要（现在先了解）：** 在现有应用上加写权限、配置 Webhook 订阅，并交付 client secret（方案 a）；或者安装我们提供的项目制私有应用（方案 b，创建和上传需要 Developer Tools 权限）。凭证一律通过密码管理器分享，不走聊天或邮件正文。
4. **截一张新建工单表单的必填项。** 管线的 9 个阶段 ID 已由 P1 通过 API 核对一致，不需要再确认。
5. **盘点会被测试触发的 Workflow：** 在 65 条 Workflow 里，找出由该管线工单阶段变化（尤其是进入 Completed）触发、会对外发邮件或问卷、或会改写阶段的条目。给测试单加排除条件，例如测试公司或测试标记属性。确认无法排除对外发送时，P4 暂停。
6. **查清未知写入方：** 2026-11-21 和 12-01 有 `sourceType=INTEGRATION` 写入了工单阶段，需要查清是哪个应用（设置 → 集成 → Connected apps）。
7. **建专用测试单：** 标题「[TEST-AIGC-SYNC]」，放在管线 `2539430644`，阶段 Not Started；关联一个虚构的主公司，owner 为内部人员；补齐视频服务类型、语言和交期；只用内部邮箱。
8. **提供映射：** AIGC 相关销售的 owner ID 与邮箱对应表，以及客户公司 ID 列表。
9. **（建议）** 把现有 key 存进密码管理器，或保存到服务器的私有配置文件里，不要长期留在个人电脑的下载目录。

暂不需要：唯一属性 `aigc_origin_key`（外建工单时才需要）、Workflow「发送 Webhook」、Rework 和 On Hold 写回。

## 7. Request to the HubSpot administrator (English, ready to forward)

We are preparing a staged, read-first integration between the Lifewood AIGC Workbench and HubSpot Portal 246959968 (Ticket pipeline 2539430644). Nothing will be written to HubSpot until a later, separately approved step on one dedicated test ticket. Could you please:

1. Confirm the subscription tiers. From the API limits we infer Professional with no sandbox; please confirm, and tell us the Service Hub and Data Hub editions (Account & Billing → Products & Add-ons). Our view-only user cannot open that page, the Integrations settings or Development, so items 1 and 2 need an administrator.
2. No action needed on the existing read-only access token (pat-na2…): it belongs to legacy private app App ID 65259733, created by the hbcore-two LW user, with eight read-only scopes, as confirmed through the token-info endpoint on 2026-12-07. No new app or extra scope is needed for the read-only phases.
3. Later, for the write-back phase only: either add `crm.objects.tickets.write` and a webhook subscription to that existing app and share its client secret, or install a project-based private app we will supply. Please share any credential through a password manager, not chat or email.
4. Send a screenshot of the required fields on the Create ticket form. (The nine stage IDs of pipeline 2539430644 were already verified through the API.)
5. List the workflows triggered by stage changes in this pipeline — especially entering Completed — that email customers, send surveys or change the stage again, and exclude our test ticket from them (for example by a test company or a test flag property).
6. Identify the integration that wrote ticket stages with sourceType INTEGRATION on 2026-11-21 and 2026-12-01 (Settings → Integrations → Connected apps).
7. Create a test ticket "[TEST-AIGC-SYNC]" in pipeline 2539430644 at Not Started, associated with a fictitious primary company and an internal owner, with service type, language and due date filled in, using internal email addresses only.
8. Send the owner ID ↔ email list for the sales owners involved, and the relevant customer company IDs.
9. (Suggested) Keep the existing token in a password manager or the server's private configuration rather than on a personal computer.

Not needed yet: the unique property `aigc_origin_key`, any workflow webhook, or write-back of Rework/On Hold.

## 8. 待核实与新增待办

| 项目 | 处理 |
|---|---|
| 项目制应用 Webhook 实际使用的签名版本和密钥 | P3 用测试单实测，代码默认只接受 v3 |
| `account-info` 接口在 static token 下需要什么权限 | P1 实测；不通时改用其他方式核对 Portal |
| 新平台 Webhook 的重投与超时规则 | 官方新页面未写明；P3 实测，入口按 5 秒内返回设计 |
| 现有 key 属于哪个应用、实际权限 | 已查清（12-07 复查）：旧版私有应用 App ID 65259733，8 项只读权限；早先“不是旧版私有应用”的结论是请求缺少鉴权头造成的误判 |
| 现有应用能否加写权限、能否配置 Webhook | 官方未写明；决定写回阶段选方案 a 还是 b |
| **接口迁移（新增待办）** | v4 关联接口 2027-03-30 停止支持；v1–v3 接口与 Legacy 应用 2027 年 9 月不再支持。HubSpot 将在 2027 年 3 月发布按日期版本化接口（DBV）的逐接口替换文档。需要单独排期，把 `runtime/hubspot-transport.ts` 迁到日期版本接口，并在 2027-03-30 前完成关联接口的迁移 |
| 阶段 ID 写死在代码中 | 正式 Portal 可用；如果之后要用沙盒验证写回，需要先把阶段 ID 改成可配置 |
| 时区 | P1 已确认 Portal 时区为 Asia/Shanghai（+08:00）。配置模板默认 Asia/Singapore，部署时设置 `HUBSPOT_TIME_ZONE=Asia/Shanghai` |
| 自定义对象「关联项目」、65 条 Workflow 盘点、未知写入方 | 沿用 Spec §8 Gate 5 要求，查清之前 Rework 和 On Hold 写回位保持关闭 |

## 官方资料（2026-12-07 核对）

- [Legacy private apps overview](https://developers.hubspot.com/docs/apps/legacy-apps/private-apps/overview) · [Legacy private app creation sunset](https://developers.hubspot.com/changelog/legacy-private-app-creation-sunset) · [Legacy APIs and apps timeline](https://developers.hubspot.com/changelog/legacy-apis-and-legacy-apps-whats-going-unsupported-and-when)
- [Developer platform overview](https://developers.hubspot.com/docs/apps/developer-platform/overview) · [App configuration](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/app-configuration) · [Authentication overview](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/overview) · [Configure webhooks](https://developers.hubspot.com/docs/apps/developer-platform/add-features/configure-webhooks)
- [Granular scopes](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/migrate-an-app/update-your-app-to-granular-scopes) · [Request validation (v3 / v2)](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/request-validation) · [Webhooks v3 guide (legacy)](https://developers.hubspot.com/docs/api-reference/legacy/webhooks/guide)
- [Workflow webhooks](https://knowledge.hubspot.com/workflows/how-do-i-use-webhooks-with-hubspot-workflows) · [Service Keys](https://developers.hubspot.com/changelog/service-keys) · [Configurable test accounts](https://developers.hubspot.com/docs/developer-tooling/local-development/configurable-test-accounts) · [Account types](https://developers.hubspot.com/docs/getting-started/account-types)
