# 客户多版本审片反馈（YouTube 排版）与 HubSpot 需求同步 — 需求规格文档

编制日期：2026-12-04（Asia/Singapore）
文档状态：**已确认需求规格基线（待 Phase 1 Spec Coding；Phase 2 待外部 HubSpot 账号就绪后补齐字段映射）**
适用入口：固定工作目录 `D:\lifewood-aigc-production-workbench`，固定分支 `codex/lifewood-main`

> [!IMPORTANT]
> 本文件仅沉淀已与用户确认的业务需求、系统边界、Phase 1/2 规格与后续原型/文档审核标准，不代表任何代码已修改、测试已运行或版本已发布。实施任何代码前须同时遵循 [AGENTS.md](../AGENTS.md)、[开发规范](DEVELOPMENT_STANDARDS_ZH.md)、[当前状态与决策记录](CURRENT_STATE_ZH.md) 及 [智谱 AI 需求解析说明](ZHIPU_REQUIREMENTS_INTEGRATION.md)。

---

## 1. 原始需求与已确认业务决策

### 1.1 四项核心业务诉求
1. **客户外链审片与历史版本（需求 1）**：现有成品交付通过公开链接发给客户，需支持客户在链接内直接提交 Feedback，并能按类似 **YouTube** 的排版切换查看历史版本。
2. **HubSpot 实时/准实时同步与销售端同构体验（需求 2）**：公司销售当前使用 **HubSpot CRM** 填写制作需求，需在 AIGC 平台同步获取该需求，并在销售端提供贴合 HubSpot 页面布局/排版的表单体验，保持销售原有填写习惯。
3. **销售与团队端 YouTube 排版反馈视图（需求 3）**：销售角色（及项目负责人）需在 AIGC 内以类似 **YouTube** 的排版查看历史版本、团队做的修改说明，以及客户评论与工作人员回复。
4. **同步需求自动进入项目管理队列（需求 4）**：HubSpot 同步过来的销售需求数据，自动填入 AIGC **项目负责人（`project` 角色）** 的项目管理/待受理需求队列，供核对与拆分制作任务。

### 1.2 用户已拍板的关键决策（2026-12-04 确认）

| 编号 | 决策主题 | 用户确认结论 |
| --- | --- | --- |
| D1 | 外部系统确认 | “HotSpot” 明确指 **HubSpot CRM**。 |
| D2 | HubSpot 具体对象/字段 | 目前暂未取得公司 HubSpot 账号，具体对象（Deals / Tickets / Forms / Custom Object）与字段清单待账号就绪后补充。 |
| D3 | 销售端表单模式（选项 B） | 采用**双端模式**：既支持从 HubSpot 同步进入 AIGC，也支持销售在 AIGC 侧使用复刻 HubSpot 布局/排版的表单直接新建需求；是否反向写回 HubSpot 取决于后续获得的 Private App API 写权限与公司策略。 |
| D4 | 需求 4 的“管理员”角色 | 明确指**项目负责人（`project` 角色）**，维持**系统管理员（`system` 角色）不接触业务项目数据**的现有安全隔离原则。 |
| D5 | 同步需求入库阶段 | 自动写入**待受理需求队列（`project_requests`，`submitted` 状态）**，保留项目负责人确认、智谱 AI 解析并手动拆分视频与语言任务的现有立项链路。 |
| D6 | 客户外链评论与状态流转（选项 A） | 外链评论为自由意见/讨论流，**不直接自动触发返修或交付状态流转**；仍由销售核对评论后通过既有正式动作推进交付或返修确认，避免零碎评论打断制作。 |
| D7 | 客户外链历史版本范围 | **仅展示发给客户预览或交付的对客版本**（`qc_approved` / `customer_revision_requested` / `final` / `delivered`），**严禁暴露内部质检未通过或制作中间稿**。 |
| D8 | 客户外链评论署名与防刷 | 评论署名**默认沿用联系人姓名/邮箱并允许客户在界面直接修改**；**不设置验证码或影响客户连续评论的严格频率限制**（服务端仅保留基础长度限制与防脚本死循环的高阈值保护，并须兼顾无密码链接的联系人邮箱隐私边界）。 |
| D9 | 内部可评论/回复角色 | **项目负责人（`project`）与销售（`client`）** 均可在评论区发表评论和回复客户；同时需区分“对客可见回复”与“内部协作备注”。 |

---

## 2. 现行系统基线核对（源码事实）

在进入 Spec Coding 前，以下现状已在当前仓库核实，设计必须在此基础上增量演进，不得破坏既有已验收能力：

1. **公开分享链路**
   - 路由与页面：[page.tsx](../app/share/%5Btoken%5D/page.tsx)、[ShareClient.tsx](../app/share/%5Btoken%5D/ShareClient.tsx)。
   - 接口与后端：[shares/route.ts](../app/api/shares/route.ts)、[shares/unlock/route.ts](../app/api/shares/unlock/route.ts)、[public-file/route.ts](../app/api/public-file/route.ts)、[db/backend.ts](../db/backend.ts)（`createShareLink`、`resolvePublicShare`、`streamPublicShare`）、表 `share_links` / `share_access_sessions`（[0001-business-schema.sql](../db/mysql/migrations/0001-business-schema.sql#L829-L851)）。
   - **现状缺口**：
     - `share_links` 目前强制绑定单一 `file_id`，且在 `sales.customer_feedback` 提交 `decision = 'revision'` 时会把对应 `file_id` 的 `preview` 链接置 `enabled = 0`（[db/backend.ts](../db/backend.ts#L10938)）。
     - `ShareClient` 仅支持单一视频播放或单文件下载卡片，无历史版本切换、无修改说明、无评论/回复区。
2. **文件直连硬性约束**
   - 依据 [AGENTS.md](../AGENTS.md)“文件传输约束（2026-10-23）”，**上传、预览与下载的视频正文严禁经过应用服务器**，必须由浏览器与 Wasabi 直接传输。
   - 当前 [public-file/route.ts](../app/api/public-file/route.ts) 与 [file-transfer.ts](../runtime/file-transfer.ts) 通过 `?access=1` 返回短期签名 URL，配合 [DirectFileMedia.tsx](../app/DirectFileMedia.tsx) 的 `<FileVideo>` 播放。多版本切换必须沿用此模式，按当前选中版本签发短期直连读取权限。
3. **反馈与历史版本数据链路**
   - 现有 `feedback` 表（[0001-business-schema.sql](../db/mysql/migrations/0001-business-schema.sql#L326-L337)）为单层扁平结构，无回复楼层、无时间点锚点、无“对外/对内”可见性字段。
   - `platformData`（[db/backend.ts](../db/backend.ts#L2754-L3061)）目前向 `client`（销售）返回的 `fileRecords` / `fileVersions` 仅包含 `qc_approved`、`final`、`delivered`，未包含历史 `customer_revision_requested` 版本；`projectFinalSubmissions` 当前仅向 `project` 角色返回。
   - 销售端 `SalesProjectWorkflow`（[WorkbenchClient.tsx](../app/WorkbenchClient.tsx#L9047-L9596)）当前仅展示 `salesFinalFile` 单个版本，无 YouTube 风格的多版本播放列表与楼层评论区。
4. **销售需求录入与 PM 项目管理**
   - 销售通过 `ClientModal` / `SalesProjectBriefModal`（[WorkbenchClient.tsx](../app/WorkbenchClient.tsx#L3281-L3705)）提交需求至 `project_requests` + `project_request_revisions` + `project_request_documents`。
   - PM（`project`）在 `ProjectRequestsPage` 查看 `project_requests`，调用智谱 AI 提炼并核对后受理生成 `projects` / `project_videos` / `language_projects`，随后在 [ProjectManagementWorkspace.tsx](../app/ProjectManagementWorkspace.tsx) 管理项目。
     - **更正（2026-12-07）**：上句与当时代码不符。基线中 PM 没有可进入 `ProjectRequestsPage` 的菜单，`view=requests` 会重定向到项目管理。页面归属以 [技术规格 §7.1](../prototypes/phase2-hubspot-20261205/TECH_SPEC_ZH.md) 为准：受理队列是项目管理内的「需求受理」分区。
   - 系统管理员（`system`）菜单与数据范围严格限定于账号、权限、日志、菜单、运维配置（`allowedNav.system` 见 [WorkbenchClient.tsx](../app/WorkbenchClient.tsx#L1781-L1793)）。
5. **MySQL 结构与迁移约束**
   - 已发布迁移固定为 `0001`–`0008`（[scripts/mysql/migrations.mjs](../scripts/mysql/migrations.mjs)），严禁改写已发布迁移文件或校验和。
   - 新增结构须严格遵循 [scripts/mysql/verify-schema.mjs](../scripts/mysql/verify-schema.mjs) 与 [db/mysql/schema-contract.json](../db/mysql/schema-contract.json) 的引擎、字符集（`InnoDB`、`utf8mb4_0900_bin`）、列名类型约定（`email` 字段 `VARCHAR(254)`、`id`/`_id`/`_hash`/`_salt`/`_email`/`_at` 等 `VARCHAR(255)`、普通长文本 `LONGTEXT`、整数 `BIGINT`）与版本回退兼容检查。

---

## 3. 分期规划与范围边界

| 阶段 | 涵盖需求 | 当前状态 | 说明 |
| --- | --- | --- | --- |
| **Phase 1** | 需求 1 + 需求 3 | **可直接进入 Spec Coding** | YouTube 排版风格多版本外链审片、版本可见隔离、团队修改说明、客户/销售/PM 评论回复闭环 |
| **Phase 2** | 需求 2 + 需求 4 | **受 HubSpot 账号阻塞，先定架构契约** | HubSpot 增量拉取 + 手动立即同步、销售端复刻表单、自动入库 `project_requests`（待取得账号后确认字段映射与写回授权） |

---

## 4. Phase 1 功能规格：YouTube 风格多版本审片与评论闭环

### 4.1 角色能力与访问边界矩阵

| 角色 / 访问方 | 查看版本范围 | 播放 / 下载权限 | 评论与回复能力 | 流程状态操作 |
| --- | --- | --- | --- | --- |
| **客户（公开链接 `/share/[token]`）** | 仅该分享关联任务下**对客可见版本**（`qc_approved`、`customer_revision_requested`、`final`、`delivered`）；严禁展示 `pending_qc`、质检 `rejected` 及内部工程/素材 | `preview` 链接仅流媒体播放（禁止下载）；`delivery` 链接仅允许下载 `delivered` 状态版本 | 可浏览 `visibility = 'public'` 评论与团队修改说明；可发主评论（含可选时间戳 `mm:ss`）与回复，默认署名且可改名/邮箱 | **不可直接改变任务状态**（不自动触发返修/交付） |
| **销售（`client`）** | 本人名下项目对应的全部对客可见版本（含被客户要求修改的历史版 `customer_revision_requested`） | 在线播放（Wasabi 直连）；可生成/复制/撤销任务级分享链接 | 查看全部对客版本与评论；可发**对客回复（`public`）**或**内部备注（`internal`）**；可一键引用客户评论填入返修意见 | 保留既有 `sales.customer_feedback` 与 `project.deliver` 动作 |
| **项目负责人（`project` / PM）** | 本人可见项目下语言任务的全部版本（在原版本/提交记录基础上接入同一 YouTube 视图查看对客版本与评论） | 在线查看与下载已有授权文件 | 查看全部评论（`public` + `internal`）；可发**对客回复（`public`）**或**内部备注（`internal`）**；可编辑/确认对外“版本修改说明” | 保留既有 `project.customer_feedback.resolve` 与派单动作 |
| **剪辑师（`production`） / 质检（`quality`）** | 维持现有工作区范围 | 维持现有权限 | 维持现有规则：仅查看经 PM 确认下发的 `customerFeedback` 与质检记录，不直接开放外部未筛选评论或对客回复能力 | 维持现有制作提交与质检流转 |
| **系统管理员（`system`）** | **不可见任何业务项目、版本或评论** | 无 | 无 | 维持只管账号、权限、日志与运维的隔离边界 |

### 4.2 数据模型与状态设计要求（建议 `0009` 迁移）

> 以下表/字段名称为推荐契约，最终 DDL 须同步更新 `db/mysql/migrations/0009-*.sql`、`db/mysql/schema-contract.json`、`scripts/mysql/migrations.mjs`、`scripts/mysql/verify-schema.mjs`、`scripts/mysql/cleanup-inventory.mjs` 及 `db/business-deletion.ts`（确保项目永久删除时无孤立数据残留）。

1. **分享链接升级（扩展 `share_links`）**
   - 新增可空或带默认值的范围字段：
     - `scope_type`：`LONGTEXT NOT NULL DEFAULT ('file')`（允许值：`'file'` | `'language_task'`），兼容历史单文件外链；
     - `language_project_id`：`VARCHAR(255) NULL`，当 `scope_type = 'language_task'` 时绑定到具体语言任务；
     - `prefill_contact`：`BIGINT NOT NULL DEFAULT (0)`（显式控制该链接是否允许带入项目关联客户的默认联系人信息，见第 4.4 节隐私约束）。
   - **既有逻辑调整**：当销售提交 `decision = 'revision'` 时，**不再自动把 `scope_type = 'language_task'` 的有效预览链接置 `enabled = 0`**，以便客户在后续新版本出来后仍可通过原链接（或有效期内同一入口）回看历史对客版本与最新预览版本；仅当手动撤销、链接到期、客户停用或项目/文件被删除时失效。

2. **对客版本变更说明（团队做的修改）**
   - 在 `production_final_submissions`（或版本关联发布记录）增加对外版本摘要字段，例如：
     - `client_release_notes`（`LONGTEXT`）：记录“这一版团队做了哪些修改”，在 YouTube 排版主视频下方作为“版本更新说明”展示；
     - 区分剪辑师内部提交备注（`notes`）与对客展示说明（`client_release_notes`），避免把内部报错或工作过程口径直接暴露给客户。未填写时展示安全占位文案（如“已按约定更新成片版本”），不编造历史改动。

3. **评论与回复线程表（建议新增 `share_review_comments`）**
   - 建议核心列：
     - `id`（`VARCHAR(255)` PK）
     - `project_id`（`VARCHAR(255)` NOT NULL）
     - `language_project_id`（`VARCHAR(255)` NOT NULL）
     - `file_version_id`（`VARCHAR(255)` NOT NULL，绑定具体对客版本 ID，即 `project_files.id` / `aigc_file_versions.id`，防止跨版本漂移）
     - `parent_comment_id`（`VARCHAR(255)` NULL，支持一层楼中楼回复；回复强制继承主评论的 `language_project_id`、`file_version_id` 与 `visibility` 约束，禁止“内部主评论下发对客公开回复”或跨版本挂接）
     - `share_link_id`（`VARCHAR(255)` NULL，记录外链来源以便审计与追溯）
     - `author_type`（`LONGTEXT` NOT NULL：`customer` | `sales` | `pm`）
     - `author_account_email`（`VARCHAR(254)` NULL，仅内部 `sales`/`pm` 账号记录）
     - `author_display_name`（`LONGTEXT` NOT NULL，展示名）
     - `author_contact_email`（`VARCHAR(254)` NULL，客户提交的联系邮箱；**注意：不通过公开只读接口向其他访客明文泄露邮箱**）
     - `visibility`（`LONGTEXT` NOT NULL DEFAULT `'public'`：`public` | `internal`）
     - `timecode_seconds`（`BIGINT` NULL，单位秒，可选视频时间点锚点）
     - `body`（`LONGTEXT` NOT NULL）
     - `created_at`（`VARCHAR(255)` NOT NULL）
     - `updated_at`（`VARCHAR(255)` NOT NULL）
     - `deleted_at`（`VARCHAR(255)` NULL）
   - 索引：按 `(language_project_id, visibility, created_at)` 与 `(file_version_id, created_at)` 建索引，支持按任务及按版本稳定排序查询。

### 4.3 YouTube 排版交互与 UI 规范（原型设计必达项）

外链端（`/share/[token]`）与内部工作台端（销售 `SalesProjectWorkflow` / `SharesPage` / `DeliveriesPage` 及 PM 任务详情的客户反馈面板）应抽取**同一套共享 UI 展示组件**（通过权限与回调参数区分公开只读、公开评论、销售/PM 回复与内部备注切换）：

1. **桌面端双栏布局（参考 YouTube Watch 页）**
   - **左列（主内容区，约 68%–72% 宽）**：
     - **主视频播放器**：16:9 容器，使用 `<FileVideo>` 直连播放；支持播放、暂停、拖拽进度条，提供“抓取当前播放秒数（如 `01:15`）”作为评论时间戳按钮。
     - **版本标题与团队修改说明卡片**：展示项目名称、语言版本、当前选中版本号（如 `v2 · 当前待确认` / `v1 · 已提交修改意见`）、发布日期，以及可展开的“团队修改说明”。若当前为允许下载的交付链接且选中版本为 `delivered`，在此区提供直连下载按钮。
     - **评论区**：
       - 顶部提供**版本范围筛选**（`仅看当前版本 vN` / `全部对客版本`）及评论总数统计；
       - 评论输入框：
         - **外链端**：展开姓名、邮箱（可修改）+ 评论正文 + 可选时间戳勾选（`关联当前时间点 01:15`）+ 提交按钮；
         - **销售/PM 端**：输入回复/评论正文 + 可选时间戳 + **可见性明确开关（`客户可见回复` 默认高亮警示 vs `仅内部备注`）**；
       - 评论列表：主评论展示身份徽章（`客户` / `销售` / `项目负责人`）、展示名、相对/绝对时间、所属版本徽章（如 `v1`）、可点击时间戳胶囊（点击后切换至该评论对应的历史版本（如跨版本视图下）并 seek 到对应秒数播放）、正文，下方展示嵌套回复及“回复”入口；
       - **销售快捷联动**：在 `待客户预览` 状态下，每条客户主评论支持销售点击“引用为修改意见”，将内容自动带入现有的“客户修改意见提交框”，仍需销售手动确认后才触发 `sales.customer_feedback`。
   - **右列（历史版本播放列表，约 28%–32% 宽）**：
     - 标题“历史版本（N）”，按版本号倒序（最新版在最上并标明 `最新`）；
     - 每个版本卡片包含：版本序号（`v3`、`v2`、`v1`）、视频封面缩略图（若 `aigc_file_previews` 有则直连加载，无则稳定占位图，严禁重复补图 PUT）、提交时间、版本状态（`待客户预览` / `客户要求修改` / `已交付`）、该版本评论条数、一行团队修改摘要；
     - 点击任意版本卡片切换主播放器与版本简介；切换时须有请求序号/作用域保护，快速连续切换版本不能出现旧视频覆盖或旧评论回流。
2. **移动端（`390×844`）与中屏（`820px`）响应式布局**
   - 自上而下排列：**主播放器 → 版本标题与修改说明 → 可横向/折叠切换的“历史版本（N）”列表 → 评论与回复区**；禁止横向溢出、播放器高度挤压或弹窗遮挡操作按钮。
3. **双语与明暗主题**
   - 所有新增界面文案提供完整中英文；颜色、边框、身份徽章、内部备注警示色须适配系统亮色与暗色主题变量。

### 4.4 安全、隐私与传流约束（红线）

1. **视频与缩略图直连**：公开接口 `/api/public-file` 扩展支持可选 `fileId` / `versionId` 参数时，**必须重新校验**：(a) `token` 与 `share_access_sessions` 有效；(b) 请求的 `versionId` 确实属于该链接绑定的 `language_project_id`（或精确匹配单文件链接的 `file_id`）；(c) 该版本处于对客允许状态且所属项目、客户、逻辑文件均未被删除/停用；(d) `preview` 链接强制 `disposition = inline`，禁止传递下载参数绕过 `nodownload` 业务限制。
2. **内部备注绝对隔离**：`/api/shares` 及任何公开接口查询评论时，SQL 层硬编码 `visibility = 'public' AND deleted_at IS NULL`；任何情况下不得把 `internal` 备注、内部操作员邮箱、质检内部问题或未过质检视频信息返回给公开链接。
3. **客户联系人隐私平衡（针对 D8）**：
   - 公开页面返回的 `author_contact_email` 在评论列表中对其他访客**脱敏或隐藏**（仅内部销售/PM 可看客户邮箱）；
   - 创建链接时默认不向未设密码的公开链接直接下发数据库 `client_profiles.contact_email`（避免链接被转发时发生邮箱泄露）；仅当链接受访问密码保护且生成链接时勾选“允许自动带入默认联系人”，才预填 `contact_name` 与 `contact_email`；否则默认带入客户公司/联系人称呼或读取访客本机浏览器上一次保存的输入，并始终允许客户在评论区自行编辑姓名和邮箱。
4. **防滥用与输入安全**：公开评论提交使用 `readBoundedJson` 限制请求体大小、校验正文非空且 ≤ 2,000 字符、姓名 ≤ 80 字符、邮箱格式合法（选填或必填按规则明确）、严格遵循 Origin/Referer 校验、SQL 参数化、纯文本渲染防 XSS；并保留高阈值保护（如 60 次/分钟/IP）防止异常脚本刷爆数据库，不设置干扰正常客户的验证码。
5. **并发与生命周期**：客户/项目删除、任务终止、链接撤销后，所有历史外链（包括历史版本播放与评论写入/读取）立即返回 `410` / 拒绝访问。

---

## 5. Phase 2 功能规格框架：HubSpot 同步与同构需求录入

> [!WARNING]
> **当前阻塞**：暂未获取公司 HubSpot CRM 测试/生产账号权限，无法确认需求存储在 HubSpot 的哪类对象（Deal / Ticket / Form / Custom Object）及具体字段。以下定义架构边界与待确认映射契约，待账号与字段清单到手后补充第 5.4 节字段 Mapping 再进入编码。

### 5.1 同步引擎与时效性设计（针对无 Webhook 阻塞）

1. **凭证与连接管理**
   - 采用 HubSpot **Private App Access Token**（或 OAuth Token），由运维配置在服务端受保护环境文件中；**严禁**写入客户端 bundle、日志、数据库明文备份或前端本地草稿。
   - 若服务端未配置 HubSpot 凭证，同步模块处于“未配置（可降级使用本地销售表单）”状态，不阻塞平台启动与既有业务。
2. **定时增量轮询 + 手动立即同步**
   - **定时轮询**：独立后台同步器（通过服务端受控任务锁保证多进程/重入时不重复执行），周期性（默认可配如每 3–5 分钟）调用 HubSpot CRM Search API，按 `hs_lastmodifieddate >= last_cursor` 增量拉取变更记录，内置 HubSpot 429 速率限制退避与请求超时保护。
   - **手动即时同步**：在销售端与 PM 待受理需求页提供“从 HubSpot 立即同步”按钮（具备防连击与结果摘要：新增 X 条、更新 Y 条、冲突/待核对 Z 条），满足销售刚在 HubSpot 填完即可在 AIGC 立即看到的时效诉求。
3. **幂等与冲突处理**
   - 建议在 `project_requests`（或关联扩展表 `external_intake_links`）记录：`external_source`（`'hubspot'`）、`external_object_type`、`external_record_id`（唯一键）、`external_updated_at`、`sync_hash`、`sync_direction`（`'inbound'` | `'outbound'`）、`last_synced_at`、`sync_status`、`sync_error`。
   - **防静默覆盖规则**：
     - 若对应 `project_requests` 仍处于 `submitted` 且未人工编辑/受理，外部更新可按新版本自动追加 `project_request_revisions` 并通知 PM；
     - 若已被 PM 受理立项或本地存在未同步的修改，外部新变更**不得静默覆盖**已立项的 `projects` / `language_projects`，而是生成“外部需求变更待核对记录”并通知销售与 PM 处理。

### 5.2 销售端同构表单与双向策略（需求 2）

1. **页面排版与习惯对齐**
   - 拿到贵司 HubSpot 实际界面截图与字段属性分组后，在销售端构建一套与 HubSpot 字段分组、字段名、枚举选项、帮助提示高度一致的需求表单组件，既用于**展示从 HubSpot 同步进来的需求**，也用于**销售在 AIGC 侧直接新建需求**。
   - 附件上传复用现有 `UploadDropzone` / `UploadQueue` 与直传策略（需求文档单文件 ≤ 25 MB，走 Wasabi 直传）。
2. **反向写回策略（取决于后续 API 授权）**
   - **只读授权降级模式**：销售在 AIGC 用同构表单新建的需求直接进入本地 `project_requests`（标注“AIGC 本地新建”），不尝试写入 HubSpot。
   - **读写授权模式**（若贵司 HubSpot Private App 授予对应写权限）：提交本地 `project_requests` 成功后，入队异步幂等写回 HubSpot（先查外部关联避免重复创建，写回后回填 `external_record_id`；失败可由销售在界面重试，不影响 AIGC 本地立项数据）。

### 5.3 PM 自动入库与受理衔接（需求 4）

- HubSpot 同步的新需求在单个事务内完成：
  1. 匹配或创建本地 `clients` + `client_profiles`（按外部客户唯一标识或规范化公司全称匹配，避免重复建客户；无对应销售邮箱时按配置的兜底规则处理并提示认领）；
  2. 插入 `project_requests`（`status = 'submitted'`）与 `project_request_revisions`（`revision_number = 1`），保留完整 HubSpot 结构化快照与原始需求文本；
  3. 写入操作审计日志（`audit_logs`）并向有权限的 PM（`project`）推送“来自 HubSpot 的新制作需求待受理”通知；
- PM 在项目管理 / 待受理需求中可直接查看自动填好的结构化需求详情，并继续使用 **智谱 AI 提炼需求 → 核对冲突/不确定项 → 拆分 `project_videos` 与 `language_projects` → 正式立项**，不绕过任何人工受理规则。

### 5.4 Phase 2 启动前待补充清单（账号获取后填写）

- [ ] HubSpot 对象类型（Deals / Tickets / Custom Object / Form）及筛选条件（如哪一阶段/管线才同步到 AIGC）。
- [ ] 完整字段 Mapping 表（HubSpot 属性内部名 → AIGC `project_requests` / `clients` / 扩展字段，含必填、数据类型与枚举映射）。
- [ ] 附件与参考链接同步方式（HubSpot Files 私有下载转存 Wasabi 的合法性、大小限制与格式白名单）。
- [ ] HubSpot 销售负责人与 AIGC 销售账号的映射关系（邮箱精确匹配 vs 映射表）。
- [ ] 贵司是否确认授予 Private App **Write** 权限以启用“AIGC 新建反向写回 HubSpot”。

---

## 6. Spec Coding 交付物与原型/文档审核标准

后续 Codex 执行 Spec Coding 时，**Phase 1** 应先产出以下内容并提交审核，再推进正式合并与验收：

1. **交互原型与视觉证据（交审必查）**
   - 输出可独立预览的静态 HTML 原型（或组件原型页面）及截图，覆盖：
     - 外链端（`/share/[token]`）：密码解锁态 + YouTube 排版桌面端（`1440×900`、`1366×768`）+ 平板/窄屏（`820px`）+ 手机端（`390×844`）；
     - 销售端 & PM 端：项目内嵌入的同一套 YouTube 视图（含对客回复 vs 内部备注区分、引用评论生成修改单按钮）；
     - 中英文双语切换、明暗主题切换、多版本长标题、长评论/多楼层回复、无评论空状态。
2. **技术 Spec 与沉淀文档（交审必查）**
   - 精确的 MySQL 迁移草案（`0009` + `schema-contract.json` + `verify-schema.mjs` + 永久删除联动 `business-deletion`）；
   - 完整 API 契约与服务端授权校验逻辑（含错误码 `BusinessError` 格式与幂等保护）；
   - 隐私与安全核对说明（确认内部备注隔离、未过质检稿隔离、Wasabi 零代理正文直连、联系人邮箱外泄风险控制）；
   - 测试与验收计划（单元/组件回归、API 越权/旧链接/删除恢复回归、真实浏览器操作步骤，放入 `tests/` 并注册相应测试入口）。
3. **本阶段纯文档核对边界**
   - 本需求规格文件创建与审核阶段不修改应用代码、不运行有副作用的共享 Test 数据库回归或清理脚本、不触发线上部署。后续任何真实测试或部署仍须严格遵守 [开发规范第 9、10 节](DEVELOPMENT_STANDARDS_ZH.md#9-测试与验收规范)。
