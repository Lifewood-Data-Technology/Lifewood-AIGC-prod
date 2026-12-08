# HubSpot 部署、迁移与独立停用

本手册是发布前操作清单，不是执行生产变更的授权。第一阶段只运行隔离 Docker 与本地传输替身；禁止访问真实业务库或向 Portal 写入。提交、创建发布分支、推送、部署及双向实测均须分别获得用户授权。不得借用 `D:\Lifewood-AIGC-prod` 的工作树。

## 1. 配置与模式

使用 [16 项变量模板](config/hubspot.env.example)，实际解析器为 `runtime/hubspot-transport.ts`、`lib/hubspot-webhook.ts`、`lib/hubspot-bind-ticket.ts`、`db/hubspot-policy.ts`。模板故意保留空密钥及空映射；不能作为已配置环境启动集成。`LIFEWOOD_PUBLIC_ORIGIN` 在模板中默认注释：只要定义该变量（即便为空或占位值）就会启用公网入口，并要求 HTTPS 域名 origin、`LIFEWOOD_PUBLIC_PROXY_TOKEN` 与 `FILE_TRANSFER_MODE=direct` 同时写在所选环境文件中（启动器不接受只来自进程环境的公网绑定）；未配置 HTTPS 公开域名前保持注释。不得在日志、截图、命令行参数、版本库中放入 token、签名密钥、审批私钥或真实客户/销售明文。

| DB mode | 入站轮询 | 外建 Not Started | Completed PATCH | Note |
| --- | --- | --- | --- | --- |
| off | 拒绝 | 拒绝 | 拒绝 | 拒绝 |
| readonly_poll | 开启运行时后可读 | 拒绝 | 拒绝 | 拒绝 |
| controlled_bidirectional | 可读 | Create=1 且 Unique=1，满足所有权等校核 | bit 0=1，显式 Accepted、作用域完整签批及写前/写后校核 | Note=1 且受控深链/回执校核 |

所有运行时行为还要求 `HUBSPOT_ENABLED=1`。**它不是 Webhook 停用开关**。`outbound_milestones` 默认 1；bit 0=Completed、bit 1=Rework、bit 2=On Hold，范围 0–7。后两位仅保留扩展，不能因配置位存在便假定当前实现支持其生产写回；启用前须完成 Workflow 与未知 INTEGRATION 写入方专项验收。内部工序无写回位。首版保持 1，销售返修及本地暂停不得入队中间阶段作业。

**Create=0、Unique=0、Note=0 不禁止 PATCH。** 完整停写须关 DB mode 或关 Completed bit，并调和已派发请求。策略只能由现有双审批后端动作变更（独立审批人、公钥、revision、有效期与审计）；不能用未经审计的 SQL 修改配置绕过 `completion_revoked_revision`。首次外建须在目标 Portal 核实 `aigc_origin_key` 为唯一属性；未到位一直保持 Create=0/Unique=0。Note 默认关闭；开启也仅含 AIGC 受控深链和回执 ID，文件字节零中转、零回读，不含人名/文件名。

**结单入口与验收状态（2026-12-06 起）**：普通工单（非 Deseret）在“客户预览 → 确认客户通过”（`sales.customer_feedback`，`decision=confirmed`）即完成最终交付，与 `待交付 → 确认交付`（`project.deliver`）共用同一个结单钩子：本地交付记录、交付回执 ID 与 Completed 出站作业在同一事务提交。验收状态默认未选择，必须由操作者显式选择：

| 入口 | 可选验收状态 | 写回就绪时未选择 | 退回修改 |
| --- | --- | --- | --- |
| 确认客户通过 | 仅 Accepted（其他值 422 `HUBSPOT_ACCEPTANCE_INVALID`） | 422 `HUBSPOT_ACCEPTANCE_REQUIRED`，整笔回滚，任务留在待客户预览 | 不挂结单钩子；携带 `acceptance_*` 时 422 `HUBSPOT_ACCEPTANCE_NOT_APPLICABLE` |
| 确认交付（待交付） | Accepted / Partially Accepted（后者转 PM 核对，不结单） | 同上，整笔回滚 | — |

“写回就绪”指：DB mode 为 controlled_bidirectional 且 Completed bit 开启、链接为 synced/outbox_pending、范围内全部有效语言任务已交付且当前版本已签收、远端阶段可自动结单。以下情况均不要求验收状态、也不阻断本地确认/交付：写回关闭或 `HUBSPOT_ENABLED=0`、无绑定工单、范围内仍有未交付语言任务（多语言仅最后一个交付时入队一次）、远端已是 Completed（不再入队，由入站轮询核对回执）、远端 On Hold/Rework/Draft/Internal Review（写入 pending_review 转 PM 核对）。

## 2. 启用前检查与主机配置

1. 使用 Node 24.22.2 和锁定 pnpm，完成 typecheck、lint、unit、build、隔离 MySQL 与 Chromium 验收。依 [生产运维](PRODUCTION_OPERATIONS_20261118.md) 分离资源，测试服不可连接生产库/生产存储前缀。
2. 私有环境文件由服务账号可读（目录 0700、文件 0600，Windows 使用等价 ACL）。[systemd 模板](config/aigc-public.service.example) 实际通过 `LIFEWOOD_ENV_FILE=/etc/lifewood/aigc.env` 由应用加载；若使用 systemd `EnvironmentFile=`，另设仅含该路径的私有文件，不直接套用 dotenv 的 JSON/PEM 引号语法。不要把环境值打印到日志；保留 `UMask=0077`、最小权限与 Node 绝对路径。
3. 通过授权的只读核验确认 token 所属 Portal、显式 pipeline、app ID 和 scopes；Portal/app/pipeline ID 为纯数字。Source ID 必须来自已核验的集成身份。**`HUBSPOT_SOURCE_ID` 留空不会阻止启动，但在 controlled_bidirectional 下会使每次 Completed 写入都无法通过属性历史的写入方归因证明（`provesCompletion` 恒为否）：远端可能已写入而本地只能进入不确定/人工核对。切换到 controlled_bidirectional 之前必须配置并核验。**时区使用有效 IANA 名称，默认 Asia/Singapore。绑定 HMAC 独立随机且至少 32 字符。
4. companyClients/ownerEmails 为 JSON 对象、键为数字 ID、值为非空本地标识。核对本地客户归属及销售账号有效性；公司以 v4 `Primary` 关联为准，不取列表第一项，不从正文猜测。缺映射只进入 staging，不造交期、不造用户。
5. 配置至少两个独立审批人邮箱与有效 PEM 公钥（`-----BEGIN PUBLIC KEY-----`）。审批私钥离线保存。注意：`HUBSPOT_ENABLED=1` 且库中尚无连接记录时，同步程序会自动以 readonly_poll 建立连接（`db/hubspot-sql.ts` C02），不经双审；双审策略入口只用于连接已存在后的模式切换（含切到 off 或控制双向写回）。先验证快照和游标，再申请控制双向写回。
6. [Nginx 模板](config/aigc-public.nginx.conf.example) 的 HTTPS origin 必须与 `LIFEWOOD_PUBLIC_ORIGIN` 一致。应用只监听 loopback，禁止 LAN/test-proxy 复用公网 Webhook；设 `FILE_TRANSFER_MODE=direct` 和私有代理 token。Host、单值 x-forwarded-proto=https、单值客户端 IP 与 token 由可信代理覆盖，清除其他转发头。禁止 URL 重写或重复解码、重复签名头、压缩请求体及代理重试 POST；保留原 URI 路径/查询顺序。1 MiB 上限，单次 rawBody 读取，v3 默认且 300 秒防重放；v2 不默认打开。

## 3. 0012/0013 → 0014 发布顺序

本分支含一期 `2da7a5e/cdb41b0` 与 0013，不能视为仅 HubSpot 增量。[2026-12-04 发布记录](INTEGRATION_RELEASE_CHECKLIST_20261204_ZH.md) 记载新加坡一期发布；仍须逐环境读取实际迁移账本和代码提交，不能据文档推断测试服已经安装。

1. 记录目标资源标识、应用 SHA、Node 版本、MySQL 版本、迁移账本、0001–0013 文件校验和、表/触发器清单与恢复负责人。用专用只读核验账号确认目标，不使用共用库做演练。
2. 关闭公网 Webhook、停止 worker 和业务写入口，等事务结束；备份数据库（包含数据、schema、迁移账本、触发器、routine/event），使用受限私有凭据文件，禁止密码写在命令参数。`mysqldump --single-transaction --routines --events --triggers --hex-blob`，**严禁 `--skip-triggers`**。一致性快照不保护并发 DDL，因此备份期间禁止其他迁移。另存应用包与私有配置备份，限制访问并核验摘要。
3. 先恢复至独立 MySQL 8.4.13 副本，验证数据、触发器、账本一致，再用仓库 `scripts/mysql/migrations.mjs` 的顺序及校验和规则升级：0012 先补 0013，再 0014；0013 仅补 0014。不得重命名/改写历史迁移，也不得手动标记成功。0014 DDL 非事务原子，部分失败时停止，保存证据后恢复演练副本；不能盲目重跑。
4. 运行 `verify-schema`/`verify-triggers`、HubSpot 不变量与 EXPLAIN/压力验收。当前 0014 完整库应为 88 业务表、加两张迁移账本共 90 表、76 个触发器；包括 action receipts 唯一索引、别名点查、整项目/语种作用域互斥、队首状态不变量。活跃模板每连接 <=112、Prepared_stmt_count <= instances×pool×128、零 1461。以工具实际账本校验为准，不仅数表。
5. 授权迁移实际目标后重复同一流程。启动应用但关闭公网路由和写回；确认 healthy 后启 readonly_poll、检查 staging/冲突和游标，再授权放行 Webhook。双向写回另行验收，不因迁移成功自动开启。

### 3.1 0014 → 0015 → 0016（D-SYNC-1，按 Project 受理）

规格见 TECH_SPEC §9。两个迁移都只新增，不改写 0014 数据：
- 0015 新增 `hubspot_project_links` 表和连接表的 Project 游标；
- 0016 放宽 aigc_origin 约束、重建 `__uq_origin`，并给 Project 链接加单槽发件箱、存量工单放行清单和基线版本。

迁移后的完整库共 91 张表（89 张业务表加 2 张迁移账本），触发器仍是 76 个。2026-12-07 已在独立 MySQL 8.4.13 上从 0013 演练到 0016，校验、压力和备份恢复比对均通过。

上线开关按以下顺序逐项打开。每一步都要用户单独授权，并在测试单上验证后再开下一步：
1. 迁移到 0016，保持 `HUBSPOT_INTAKE_UNIT=ticket`，确认现有行为不变。
2. 改为 `HUBSPOT_INTAKE_UNIT=project`，只读运行：核对 Project 入站、staging、已受理关联和存量工单清单。
3. 管理员建好 Ticket 唯一属性 `aigc_origin_key`、加开 `crm.objects.tickets.write`，连接切到 controlled_bidirectional（C03 双审），设 `HUBSPOT_CREATE_ENABLED=1`、`HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED=1`，并在 `HUBSPOT_OWNER_EMAILS` 中加入 PM 的 owner 映射。此时开始自动建 Ticket 和结单。
4. 加开 `crm.objects.projects.write`，设 `HUBSPOT_PROJECT_COMPLETE_ENABLED=1`，开始写 Project 完成。
5. 业务确认 Deseret 方案后，建 Project 唯一属性 `aigc_project_id`，配置 `HUBSPOT_DESERET_COMPANY_ID`、`HUBSPOT_DESERET_DEAL_ID`，再设 `HUBSPOT_UNIQUE_PROJECT_ID_VERIFIED=1`、`HUBSPOT_DESERET_PROJECT_ENABLED=1`。

唯一属性（TECH_SPEC §9.16）：由管理员在 HubSpot 建好。Ticket 用 `aigc_origin_key`，Project 用 `aigc_project_id`，都是单行文本，并勾选“值必须唯一”。建好后先用只读探针确认 `hasUniqueValue=true`，再设对应的 `*_UNIQUE_*_VERIFIED=1`。临时身份模式已于 2026-12-08 否决并移除。

生产 UAT 期间必须设置 `HUBSPOT_WRITE_PROJECT_ALLOWLIST`（只填 UAT 项目的本地 AIGC 项目 ID），确保其他项目保持只读。只测 S3 时，Project 完成、Deseret 建单和备注开关保持关闭。注意：第 3 步建单和 Ticket 结单是一起开启的，结单由 DB 中 `outbound_milestones` 的 Completed 位控制，同样只在白名单内生效。

回退：把对应开关改回 0 并重启即可停止新的写入。已派发、结果不确定的写入只做只读对账，不重发。Project 写入停用后不会自动补发。

## 4. 独立停用与回退

仅 `HUBSPOT_ENABLED=0` 会停止同步运行时，公网路由仍会验签、读取 DB 并写入回执；路由 pipeline 省略时还有 `2539430644` 兜底，因此**始终显式配置 pipeline，不能通过删除配置表示停用**。

停用顺序：

1. 在授权运维窗口，Nginx 为精确路径 `location = /api/integrations/hubspot/webhook` 返回 503（可带 Retry-After），测试后 reload。记录切断时间；其他入口不应意外被代理到该路由。
2. 经 Portal 管理授权撤除/暂停对应订阅或 Workflow Webhook，保留订阅配置用于恢复。暂时返回 503 会触发远端重投，关闭路由不等于远端取消订阅。
3. 双审批策略动作关闭 Completed bit 或切 DB `mode='off'`，核验撤销纪元 revision 与审计回执。Create/Note 同时关闭，但不能代替这一独立 PATCH 闸门。未发送作业可按现有状态机停用；已 dispatched 的请求可能已生效，禁止删记录、清 dispatched 或直接重放。
4. 设置 `HUBSPOT_ENABLED=0` 并重启服务，核验 worker 已停止；检查 Nginx 拒绝、新回执数不增长、作业无新 dispatched、租约已释放。通过授权只读远端核对处理 uncertain；网络超时绝不推断为未写入。
5. 应用回退、数据库恢复、HubSpot 已外写工单处置是三项独立操作：应用回退不会撤销 DB DDL；恢复 DB 会丢失备份后业务数据与幂等回执；恢复 DB 不会撤销远端写入。外写后必须封锁出站、比对远端与回执再决定人工处置，不能通过旧库重放。不得用 DROP 0014 表作通用回滚。恢复仅在停写且已确认数据损失范围、经用户授权后执行。

## 5. 本地验收与发布交接

`tests/hubspot-e2e-isolated.mjs --owned-docker` 和 `tests/hubspot-uat-isolated.mjs --owned-docker` 使用独占 MySQL 8.4.13、合成身份、本地 HubSpot/存储传输；不能以共享 Test 库替代。浏览器优先使用 `LIFEWOOD_SMOKE_BROWSER`，其次本机安装的 Google Chrome，最后才回退 Playwright Chromium；`report.json` 记录实际可执行路径、品牌与版本。`LIFEWOOD_SMOKE_PLAYWRIGHT` 可指向 `playwright-core` 的 CJS 或 ESM 入口。产物在 tmp 内，不记录 API 凭据、真实客户或邮箱。`--live-readonly` 仅用于另行授权的只读 Portal 核验，凭据只能来自明确的 `HUBSPOT_UAT_API_KEY_FILE`，不可使用个人路径默认值。

本地验收结果须区分实际 PASS、环境阻断和未验证项；Docker 不可用不能算通过。Antigravity 复跑隔离全套、Claude 只读交叉审计及 Chromium 零跳过视觉验收后，再请求提交授权。随后分别授权发布分支/推送/隔离测试服部署；先 readonly_poll。取得沙盒或专用测试单、唯一属性和公网 HTTPS 后才验双向写回。合入 main 前重新同步并审核 origin/main 的增量、重跑验收；只有祖先关系满足时才能快进，禁止覆盖他人改动。
