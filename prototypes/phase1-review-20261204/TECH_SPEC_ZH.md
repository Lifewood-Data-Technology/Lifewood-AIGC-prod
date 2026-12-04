# 客户多版本审片 · Phase 1 技术 Spec

**复审稿 1.1｜2026-12-04｜对应需求 1、3 与 D4、D6–D9。** 本文描述拟实施的契约。审核入口见 [原型与验收索引](README_ZH.md)，业务口径见[已确认需求](../../docs/REQUIREMENTS_YOUTUBE_REVIEW_AND_HUBSPOT_20261204.md)。HubSpot、销售需求表单和待受理队列属于 Phase 2。

## 1. 从现有入口接入

读码基线为固定分支 `codex/lifewood-main`、HEAD `eca82fa5545b1ee3df0fcbf7e4e8c655c253d6ed` 和 12 月 4 日现场工作树。包括 `db/backend.ts` 在内的文件已有未提交改动，实施前须重核。这次交付仅有本地原型、视觉证据和文档。

| 入口 | 增量接入 | 约束 |
|---|---|---|
| 外链 ShareClient | 原分享解析先判断锁定、失效及范围，任务链接打开共享审片组件，文件链接保留原单文件页面 | 解锁前只显示密码框；公开 DTO 单独构造 |
| SalesProjectWorkflow、SharesPage、DeliveriesPage | 同一任务入口、同一版本及讨论查询；分别从项目、现有分享、交付记录定位任务 | 销售项目归属与既有分享管理能力均由服务端检查 |
| PM 任务详情的客户反馈面板 | 同一审片组件，可发布对客说明 | PM 原有的内部版本与质检记录留在既有授权入口；不混进对客播放列表 |
| 剪辑师、质检、系统管理员 | 沿用原有菜单和服务端角色范围 | 新审片业务 API 对这三类账号拒绝；制作/质检仍按既有流程接收经确认的意见 |

公开、销售、PM 三种适配器分别取数，给共享视图传入版本、线程、可用动作及回调。角色由服务端会话解析。销售查询通过专用对客版本投影补齐历史返修版；不把所有提交记录、底层对象键或 PM 的完整数据包加入销售的 `platformData`。

## 2. 版本资格、播放与流程

1. 一个任务链接只绑定一个 `language_projects.id`。在服务端连接项目、客户、语言任务、成片目录、逻辑文件和不可变版本。版本业务键选 `project_files.id = aigc_file_versions.id`，`aigc_file_versions.file_id` 为逻辑文件 ID。历史版无需等于当前指针。媒体为视频成片，目录按同任务有效的 `03.render.video` 或历史交付目录 `05.final` 核对，版本/任务/项目相符，仅保留有效文件、逻辑文件及父目录。质检可同时给配音标记通过，故仅按状态查询会选入错误文件。
2. 白名单按**该版本**的 `project_files.status` 取 `qc_approved / customer_revision_requested / final / delivered`。结合任务进入对客预览/交付的既有业务资格，选择正式成片发布记录或旧成片链确认的成品。历史数据仅缺新版修改说明时仍可见。无可靠成片归属不对客返回，不能用文件名或项目最新一条记录推断。列表、计数、时间点、评论读写、签名、封面共用同一授权谓词。
3. 初始选最新合格版本；按版本号倒序，日期与不可变 ID 破同序。待客户预览、历史客户要求修改、已交付分别展示；`final` 的显示结合任务状态，不叫“已交付”。无合格成片时不签名、不接收评论。仅交付链接选到 `delivered` 显示下载。交付链接可内联播放其他对客历史版；预览链接只签 inline，即便所选版本已经交付。
4. `sales.customer_feedback` 提交 revision 时现有 `UPDATE share_links…file_id…kind='preview'` 限定 `scope_type='file'`。任务链接在正常业务返修期间继续生效。分享锚点文件删除、客户停用、项目/任务删除或终止、过期和撤销按第 5 节处理。切换对客版本不生成新的业务反馈。
5. 销售在任务“待客户预览”时可引用任一客户主评论，草稿显示来源版本、署名、正文、可选时间点，**正式提交对象为当前待预览成片**。点击引用只写本地表单。销售手动确认时由现有动作重新校验销售归属、当前版本和任务状态；发生版本变更提示重新核对。PM 确认/派单、正式交付均使用原动作。评论 API 无权写任务状态或 `feedback`。

### 两种销售确认与历史成片

销售在“待客户预览”手动确认客户认可当前成片时走 `sales.customer_feedback(decision=confirmed)`，记录反馈并完成交付。已有“待交付”任务显示“确认已交付客户”，仅成功执行 `project.deliver` 才记已交付。两入口均限定本销售、当前有效成片和相应阶段。查看历史版、发表或引用评论均不构成确认。

历史视频以精确版本关联为准。兼容 `05.final` 内原有正式成片及 `03.render.video` 现行成片，关联有效目录、项目、语言任务、逻辑文件与历史不可变版本。校验逻辑类型为 video、媒体为 video/*、版本状态在白名单、归属有正式成片或旧交付证据（例如同任务 `deliveries.file_id = project_files.id`）。不能仅凭目录收录其中的文档、配音、字幕或中间稿；也不能要求旧版一定具有新建发布记录。两个来源按不可变版本 ID 去重。销售现有选择器从授权文件中按视频 MIME 与状态挑选最高版，不能直接充当历史清单。验收放入两目录合法视频、旧交付无新发布行、同名其他任务、同目录音频及逻辑文件已删除的反例，逐项比对版本、计数和签名。

## 3. MySQL 0009 草案

原方案拟用 `0009-task-share-review.sql`，集成候选实际采用 `0013-task-share-review.sql`，保留既有 Deseret 0009–0012。采用原表非空 `file_id` 作创建时的锚点，增量保存明确的任务范围。历史链接不回填为任务链接。修改说明使用独立的版本发布记录，以支持缺少 `production_final_submissions` 行的旧成片。PM 发布才公开，未填统一展示安全占位语。整段为待评审 DDL，尚未执行。正式迁移按项目约定在独立语句之间加入 `--> statement-breakpoint`。

```sql
ALTER TABLE share_links
  ADD scope_type LONGTEXT NOT NULL DEFAULT ('file'),
  ADD language_project_id VARCHAR(255) NULL,
  ADD prefill_contact BIGINT NOT NULL DEFAULT 0,
  ADD KEY idx_share_task (language_project_id),
  ADD CONSTRAINT share_review_scope CHECK (
    (scope_type = 'file' AND language_project_id IS NULL) OR
    (scope_type = 'language_task' AND language_project_id IS NOT NULL)
  ),
  ADD CONSTRAINT share_review_prefill CHECK (
    prefill_contact = 0 OR
    (prefill_contact = 1 AND password_hash IS NOT NULL AND scope_type = 'language_task')
  );

CREATE TABLE share_review_releases (
  file_version_id VARCHAR(255) NOT NULL PRIMARY KEY,
  project_id VARCHAR(255) NOT NULL,
  language_project_id VARCHAR(255) NOT NULL,
  client_release_notes LONGTEXT NOT NULL,
  revision BIGINT NOT NULL,
  updated_by VARCHAR(255) NOT NULL,
  updated_at VARCHAR(255) NOT NULL,
  KEY idx_review_release_task (language_project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE share_review_comments (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  project_id VARCHAR(255) NOT NULL,
  language_project_id VARCHAR(255) NOT NULL,
  file_version_id VARCHAR(255) NOT NULL,
  parent_comment_id VARCHAR(255) NULL,
  share_link_id VARCHAR(255) NULL,
  author_type LONGTEXT NOT NULL,
  author_account_email VARCHAR(254) NULL,
  author_display_name LONGTEXT NOT NULL,
  author_contact_email VARCHAR(254) NULL,
  visibility LONGTEXT NOT NULL DEFAULT ('public'),
  timecode_seconds BIGINT NULL,
  body LONGTEXT NOT NULL,
  created_at VARCHAR(255) NOT NULL,
  updated_at VARCHAR(255) NOT NULL,
  deleted_at VARCHAR(255) NULL,
  KEY idx_review_task_visibility (language_project_id,visibility(191),created_at),
  KEY idx_review_version_time (file_version_id,created_at),
  KEY idx_review_parent (parent_comment_id),
  CONSTRAINT review_comment_visibility CHECK (visibility IN ('public','internal')),
  CONSTRAINT review_comment_author CHECK (
    (author_type='customer' AND author_account_email IS NULL AND
     share_link_id IS NOT NULL AND visibility='public') OR
    (author_type IN ('sales','pm') AND author_account_email IS NOT NULL AND
     share_link_id IS NULL AND author_contact_email IS NULL)
  ),
  CONSTRAINT review_time_positive CHECK (timecode_seconds IS NULL OR timecode_seconds >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE share_review_receipts (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  project_id VARCHAR(255) NOT NULL,
  language_project_id VARCHAR(255) NOT NULL,
  file_version_id VARCHAR(255) NULL,
  share_link_id VARCHAR(255) NULL,
  actor_hash VARCHAR(255) NOT NULL,
  request_hash VARCHAR(255) NOT NULL,
  action LONGTEXT NOT NULL,
  result_id VARCHAR(255) NOT NULL,
  result_revision BIGINT NULL,
  created_at VARCHAR(255) NOT NULL,
  KEY idx_review_receipt_task (language_project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
```

- **0001–0008 可验证。** 在 `scripts/mysql/migrations.mjs` 追加新名，当前版本置 0009。同步 `db/mysql/schema-contract.json` 的三表、列、空值、默认值、索引和 CHECK。在 `verify-schema.mjs` 默认/允许版本加入 0009；投影到 0008 及更早时移除三表与 `share_links` 新字段、索引和约束，然后执行旧投影。以实库检查列宽、索引顺序、前缀、默认值和强制约束；现校验器只查部分属性。实现时同步 bootstrap、迁移历史、触发器校验及备份/恢复工具显式版本清单。
- **关系和并发。** 插入前锁定并核对有效项目、任务、版本和分享，父回复还锁主评论；在同一事务中确认引用属于同一项目/任务/版本且父楼未删。新表写入及任务分享创建接入项目/版本删除锁，增量建相应关系守卫，与 0004 插入/引用修改保护一致，发布前逐项核对实际触发器清单。时间统一沿用 UTC ISO 字符串。非唯一索引中的 LONGTEXT 按 schema.ts 使用 191 字符前缀。
- **永久删除。** 扩展 `db/business-deletion.ts` 的表白名单、发现/反向引用、快照指纹、预览计数、锁、作业阶段和恢复续跑。按项目、任务、版本、分享双向核实归属，拒绝跨项目引用；先回执、回复、主楼、修改说明、访问会话，再分享、成片与项目。撤销单条分享只停用入口，其合法对客讨论仍属该版本。物理文件按已有引用检查和直连对象清理流程执行。同步 `scripts/mysql/cleanup-inventory.mjs` 对结构和触发器清单的核对及其调用方，验证删除后零孤立、其他项目内容指纹一致。
- **部署与回退。** 隔离库分别从空库和带旧数据的 0008 迁移，保留旧链接、反馈、终止/回收状态。MySQL DDL 中断后据已完成语句与账本核对恢复，不盲重跑或覆盖历史校验和。数据备份须先在隔离目标恢复演练。旧业务代码有按文件撤销链接的宽更新，旧工具也可能拒绝 0009；故不可直接回退旧写入端。回退采用具备 0009 兼容保护的版本或停相关写入后按验证方案恢复；保留新增评论与回执。

### 索引、回执与发布前核验

- **物理索引。** `db/mysql/schema.ts` 从契约生成非唯一索引，对 LONGTEXT 固定使用 191 字符前缀。表契约仍登记完整列名与顺序 `[language_project_id, visibility, created_at]`；0009 DDL 使用 `visibility(191)`。在标准 16 KiB 页的 InnoDB 3072 字节键上限下，utf8mb4 三段最大 2804 字节（(255+191+255)×4）。在隔离库读取实际页配置、建索引并验 `information_schema.STATISTICS` 的 SEQ_IN_INDEX、COLUMN_NAME、SUB_PART，应依次为 1/2/3、上述三列、NULL/191/NULL。仅索引名相同不足以通过。
- **唯一作用域。** 0009 的 `share_review_receipts.id` 直接存客户端提交的规范化 UUID submissionId，为本表全局主键；不是自动生成的第二个 ID，也不按任务、动作、账号或链接重新计数。写事务在变更前竞争该唯一键，同事务写结果；重复键须等前事务提交/回滚后读取并比较，任何失败回滚业务行和回执。只有主体、动作、项目/任务、目标版本、链接及请求摘要全部相同且仍有权限，才可返回原结果。创建链接按创建请求的输入范围核对，生成出的链接 ID 是结果；以空值安全比较处理内部请求无来源链接的情形。同一 UUID 用于不同意图统一 409，不公开占用方或原结果。回执读取先授权；未获授权不能借 409 探查回执。
- **0009 触发器。** 迁移追加独立命名的 BEFORE INSERT / BEFORE UPDATE 守卫，覆盖新增的三个表以及 share_links 的任务引用，保留 0004 原有版本锚点守卫。插入检查目标项目/任务/版本的存活、一致归属与所属删除锁；评论同时核对父楼、来源链接与可见性。更新禁止篡改既有归属、父楼、作者及回执请求身份；撤销分享、标记删除等已有清理路径须可在所属作业中完成，不能用拦截所有 UPDATE 的触发器堵死清理。触发器安装权限与应用 DML 权限分离。按版本从迁移原始语句生成期望清单，经 verify-triggers.mjs、cleanup-inventory.mjs 比较名字全集、数量、目标表、时机、事件及规范化触发体。有缺失、多装、同名改体或无权限查看均停止。分别验证 0008 快照与 0009 快照、迁移中断恢复、并发删除/写入和恢复后触发器实际拒绝非法引用。
- **备份兼容门槛。** 现有 services/backup-service 的 MySQL 适配器拒绝含触发器的结构，其导出使用 --skip-triggers，无法作为 0009 的恢复凭据。保留拒绝策略和完整性触发器。部署前选择经授权的原生完整备份（含触发器、正确 DEFINER/权限、迁移账本与一致性数据），或先实现并验证兼容适配器。在空隔离目标恢复结构、回执、评论、发布说明和数据，核对触发器定义/归属、索引前缀、版本摘要、对象引用、五角色与删除守卫。演练缺证据则阻断发布。此次评审没有运行备份或迁移。

## 4. HTTP 契约（拟议）

新接口响应均 `private, no-store`。已有单文件 GET、解锁 cookie、分享创建/撤销调用兼容原格式。公开端与内部端分路由、SQL 与投影；内部入口从登录态取 actor。版本标识统一为 `versionId`，拒绝相互矛盾的别名和多重目标。元数据不附带可跨版本复用的签名 URL。

| 入口 | 输入 | 成功结果与授权 |
|---|---|---|
| POST /api/shares | 既有 fileId、kind、expiresInDays、password；任务型新增 scopeType、taskId、prefillContact、submissionId | 返回 id、token、expiresAt。校验 client/project、项目归属、现有 delivery.manage 能力与分享阶段、锚点为该任务的可分享成片；密码 12–128 字符，有效期 1–90 日；明文联系人预填必须有密码 |
| DELETE /api/shares | shareId；新调用附 submissionId | 校验原管理权限和项目范围，事务停用并清访问会话，重复合法撤销成功，不回传其他人链接信息 |
| GET /api/shares?token=… | 既有请求 | 锁定仅 `{locked:true}`；旧文件兼容；已解锁任务返回 kind、scopeType、项目展示名、语言、到期时间、最新版本和版本清单；允许时单独给当前表单 prefill |
| POST /api/shares/unlock | token、password | 沿用现有同源检查、密码限速、短期 HttpOnly / SameSite=Strict cookie，HTTPS 使用 Secure；任务链接使用每链接独立的 cookie 名，单文件兼容方式见下文；失败不得返回项目名/版本/联系人 |
| GET /api/public-file | token、versionId、asset=video/thumbnail、intent=play/download、access=1 | 逐次鉴权后返回短签 `{url,expiresAt,name,mimeType,disposition}`。play 与 thumbnail 只 inline；download 须 delivery + delivered。预览下载请求拒绝。缺封面返回缺省标记或 404，由 UI 显示稳定占位 |
| GET /api/share-review/comments | token、scope=current/all、versionId（current 必填）、cursor? | 仅任务型有效外链；返回可见线程、当前范围计数、nextCursor。全部范围仍限定于同一任务合格版本；公开查询无 visibility 参数 |
| POST /api/share-review/comments | token、versionId、parentId?、displayName、contactEmail?、body、timecodeSeconds?、submissionId | 201 返回新评论公开 DTO；actor 强制 customer，visibility 强制 public，任务和项目自链接推导。重放同一成功请求返回相同评论 ID |
| GET /api/tasks/{taskId}/review | 内部登录态 | 已授权销售/PM 的审片元数据、版本、计数、可用动作、说明 revision；不顺带发送其他客户的任务 |
| GET/POST /api/tasks/{taskId}/review/comments | 列表参数同上，另支持 audience=all/public/internal（默认 all），与版本筛选取交集，返回过滤后总数；写入 versionId、parentId?、body、timecodeSeconds?、visibility、submissionId | 内部读 public+internal；账号取当前会话，拒绝伪造角色/署名；客户邮箱仅随有权内部读取返回 |
| PUT /api/tasks/{taskId}/review/versions/{versionId}/notes | body、expectedRevision（首写 0）、submissionId | 仅有权 PM；纯文本 1–2000 字符，CAS 递增 revision；409 提示重新核对。公开 DTO 仅含已确认说明 |
| GET /api/share-review/receipt 或 /api/tasks/{taskId}/review/receipt | submissionId；公开另需有效 token、同一访客 cookie | 仅返回本人本任务提交的确认状态及结果引用；已撤销/越权时优先拒绝。无回执且原请求可能在途时显示“待核对” |
| 内部播放/下载、销售正式动作 | 按当前版本传参至既有授权文件入口、sales.customer_feedback 与 project.deliver | 保留当前权限、直连方式、提交确认和旧反馈格式。新审片路由不能转发文件正文或代办正式流转 |

**同任务多链接并行。** 同任务可并行持有多个有效 preview 和 delivery，每次新建写独立 shareId/token、类型、有效期、密码哈希、预填开关与撤销位。不同 submissionId 并发创建分别成功；同一提交重放只得原链接。列表按创建时间与 ID 排序，不设 taskId 或 (taskId,kind) 唯一键，不以新链接覆盖旧链接。每次读写按实际 token 解析目的和会话。待交付可创建交付链接，但直到所选版成为 delivered 才能下载；预览链接始终只允许播放。某链接的公开评论属于任务版本，可经其他有效链接看到；密码、预填许可、访问会话、计数和下载能力都属于具体链接。撤销或到期仅使该条失效；客户停用、项目删除、任务终止等共有生命周期条件影响全部相关链接。

当前解锁处理器的单一 `lifewood_share_session` cookie 在同浏览器打开第二个受保护链接时可能被覆盖。任务级扩展拟按服务端解析的 shareId 派生 cookie 名（例如固定前缀加 shareId 的 SHA-256 十六进制摘要），值仍为随机不透明会话令牌，数据库以 token_hash、share_id 及期限校验；不把密码或原始分享 token 放入 cookie 名。HttpOnly、SameSite=Strict、HTTPS Secure 与期限上限沿用现有策略。旧文件链接继续使用旧 cookie 且必须匹配其 shareId；新任务链接不接受其他任务或旧文件 cookie。隔离验收含两个标签页分别解锁、不同预填、同版本预览与下载、撤销其中一条后再读/再签/再评论，以及共享生命周期结束后两条同时拒绝。

**DTO 与分页。** 版本为 `{versionId,number,title,status,publishedAt,releaseNotes,hasThumbnail,commentCount,canDownload}`。公开评论为 `{id,versionId,parentId,authorType,displayName,createdAt,timecodeSeconds,body}`。公开 SQL 固定 `visibility='public' AND deleted_at IS NULL`；回复须再次联查可见主楼及有效版本。内部回包另有 visibility 与按授权投影的 contactEmail。公开字段含回复、总数、版本计数、跨版列表和空态，均在同一可见集合上计算。默认每页 20 个主楼，按创建时间、ID 倒序游标；回复按时间、ID 正序，每楼另有 replyCursor，以 rootId 取后续回复，同样检查父楼范围和可见性。计数含当前可见的主楼与回复。公开姓名是自报展示名，不用邮箱作展示名兜底。

**幂等和输入。** 每次新意图生成随机 submissionId。写事务先重新鉴权，再用唯一回执 ID 与 actorHash、action、规范化载荷摘要及范围核对。内部身份来自会话，公开身份取服务端签发的随机 HttpOnly 访客凭据并绑定 shareId；不以姓名、邮箱或 IP 作身份。缺访客凭据先完成初始化，禁止在写事务中悄悄重置身份。相同请求只产生一次写入，不同内容/主体或范围的复用统一拒绝。回执与业务写入同事务提交。重放已成功的说明更新优先匹配原回执，避免旧 expectedRevision 误报冲突。网络中断时保留原 ID 和草稿，允许查回执或重发同一请求；新编辑才发新 ID。回执只存无敏感内容的结果引用，分享创建重取 token 时重新检查当前权限和链接有效性。

**错误。** 兼容规范 `BusinessError = {error,code?,fieldErrors?,requestId?,submissionId?,outcome?}`，fieldErrors 每项为 `{code,params?}`，outcome 为 rejected 或 unconfirmed。400 INVALID_FIELD（格式、长度、非法枚举），401 PASSWORD_REQUIRED / AUTH_REQUIRED，403 FORBIDDEN（角色或下载用途），404 REVIEW_ITEM_UNAVAILABLE（隐藏或无关版本/父楼统一），409 SUBMISSION_CONFLICT / REVISION_CHANGED，410 LINK_INVALID（过期、撤销、生命周期失效），413 BODY_TOO_LARGE，429 RATE_LIMITED（Retry-After），500 仅通用错误与 requestId。旧页面既有解锁错误形状保留。明确未写入才返回 rejected；响应丢失界面标记 unconfirmed，不能伪造成功。日志不写原 token、签名、评论正文、联系人邮箱或密码。

## 5. 隐私、生命周期与传输边界

| 检查点 | 服务端必须满足的条件 |
|---|---|
| 密码与联系人 | 仅在有密码、明确勾选 prefillContact 且会话成功解锁时读取姓名/邮箱，放入当前访客表单响应。其他情形给公司称呼或该浏览器同链接上次输入，允许编辑；邮箱选填。通用列表、预加载、错误、SSR、日志、公开分享计数均不含邮箱。按链接隔离访客记忆，不把某客户输入带到另一客户 |
| 写入 | 同源 Origin，Referer 存在时也须同源；请求体用 readBoundedJson（建议 16 KiB，足以容纳 2000 个 Unicode 字符），正文 trim 后 1–2000 字符、姓名 1–80、邮箱合法且 ≤254。时间点为非负整秒，有可信媒体时长则校验不超过时长；无可信时长不通过服务器回读视频探测，前端 seek 时按实际时长钳制。参数化 SQL，按文本节点渲染。以可信来源地址实行高阈值防循环保护，建议初始 60 次/分钟/IP；密码尝试维持现有限速 |
| 楼层 | 回复只挂主评论。强制同任务、版本、可见性，拒绝回复的回复和客户端指定的冲突范围。内部备注从独立内部主楼开始；内部楼的回复始终内部。公开计数和游标不能反推出内部备注数量 |
| 撤销与删除 | 每次元数据、评论、回执、签名请求均检查 link.enabled、expires_at、密码会话、活跃客户、项目、任务及创建锚点。锚点删除使整条链接失效；非锚历史版删除只撤出该版及其讨论。永久停用的链接及访问会话不随回收站恢复而自动复活。写事务和删除/撤销争同一锁，提交顺序决定结果；失效后新写入为零 |
| 文件正文 | 仅浏览器向 Wasabi 取视频、Range、封面和交付下载，应用仅签名/读取业务元数据；复用 FileVideo、fileTransferRead、signedFileResponse。预览不提供附件签名；播放器 nodownload 只作 UI 辅助。封面缺失用稳定占位，审片浏览不触发补图 PUT。刷新短签须重新检查完整权限；直连错误给用户可重试的反馈，不把请求改走代理 |
| 撤销的物理界限 | 应用可立即拒绝读评论和签发新 URL。当前 Wasabi GET 预签有效期 60 秒；已签 URL 在剩余有效期内、已开始的传输和已在浏览器缓存的帧不能由应用逐字节收回。验收分别测撤销后新签名、旧短签过期，及播放器清理旧 src；若要求撤销瞬间所有已签读取都失效，须单独决策存储侧能力 |
| 快速切换 | 每次切换生成绑定 taskId、versionId、scope、访问方的请求序号。撤销前请求、清理旧媒体和加载态；只有匹配当前序号的媒体/封面/评论/错误可落屏。时间锚先切版，再在所选视频 loadedmetadata 后 seek。待提交草稿与目标版本/父楼/可见性绑定，避免把内部文字切为公开 |

## 6. 正式实施的测试与验收计划

下表是待编码注册的回归，不能用本次原型演示替代。用两客户、两销售、两语言任务、一个已撤销项目、五角色、带密码/无密码/过期/旧文件链接、三代正式成片和同目录外的音频/素材作合成夹具。复用现有登录、删除保护与直连专项。

| 计划落点 | 关键操作 | 通过标准 |
|---|---|---|
| tests/share-review-policy.test.mjs、tests/share-review-ui.test.mjs | 枚举全部文件状态/角色；快速切 v3→v1→v2，注入迟到的 v1 返回；分语言主题、窄屏、无封面、空评论、长正文、键盘焦点、切换可见性与草稿 | 只选中 v2，旧响应和旧时间点不覆盖；同端计数与列表一致；未知/内部状态不入对客 DTO；无补封面写入 |
| tests/share-review-api.test.mjs | 有/无密码授权；同项目跨任务、不同销售/客户、停用账号、权限撤销、跨版本/父楼、私密回复、旧链接、越权签名；看响应键和正文而非只看页面 | 仅合格版本签名；公开响应和计数不带内部字段/邮箱；锁态不带项目数据；密码链接关预填、无密码开预填均无泄露；跨范围请求一致拒绝 |
| 同一 API 专项的事务组 | 并发重复发布、相同 ID 改正文、响应丢失查回执、主楼删除、同时撤销/删项目、PM 并发改说明；客户单纯发言、销售引用及手动正式提交 | 同一意图一行；冲突有明确结果、无孤立行；发言和引用均无业务状态变更。仅正式动作推进，旧 file 预览失效、task 预览仍能回看和取得后续新版 |
| tests/share-review-migration.test.mjs；扩充 business-deletion、migration-bounds | 在一次性 MySQL 从 0008 含旧数据升级及全新建库；中断续跑；删除预览/确认/恢复/永久删除；备份恢复到空库，校验 0001–0008 旧结构投影 | 旧链接仍单文件，history 校验和相同；回执、评论、说明纳入删除与恢复；其他项目内容指纹一致；旧管理工具拒绝未知版本；验证实际触发器/索引定义 |
| tests/share-review-direct.test.mjs；复用 direct-zero-body、proxy-preview-read | 浏览器打开分享、换版、取封面、Range seek、交付下载；直连失败、撤销、新签名和旧签名过期 | 媒体字节请求目标为存储；应用无视频/图片正文响应、无对象正文回读或补图 PUT；预览禁止 attachment，交付下载仅 delivered |
| tests/share-review-browser.mjs | 外链错密码→解锁→改署名→带时间点评论→回复→跨版回看；销售引用后取消、再确认；PM 改说明和发内部备注；另一客户浏览器复读 | 真浏览器验证 native video、焦点、权限与滚动。1440×900、1366×768、820 宽、390×844，双语双主题拍图；覆盖过期、撤销、空态、长标题、楼层、两个链接切换和慢网 |

实施时把单元/组件与适用安全专项加入 package.json 的显式列表，API、原生 MySQL 和浏览器场景登记到实际隔离回归运行器清单。先专项再全量，记录源码快照、目标隔离资源、截图及退出码。应用开始写入前检查单写归属。使用一次性库、对象前缀及合成账号，拒绝以共享人工 Test 弥补环境缺口。通过类型、lint、构建、适用回归和人工视觉验收后再按获授权范围处理发布。当前审核止于产品与技术设计。

## 实施记录

2026-12-04 的功能分支以本规格 v1.1 为基线。销售可直接填写客户修改要求，窄弹窗按容器宽度折行，链接列表对每条记录显示密码保护状态。实现位置、迁移摘要、隔离验收记录及回退前提见[实施与验收记录](../../docs/PHASE1_TASK_REVIEW_ACCEPTANCE_ZH.md)。
