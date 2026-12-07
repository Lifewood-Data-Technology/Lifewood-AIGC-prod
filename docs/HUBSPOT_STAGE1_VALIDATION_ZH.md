# 第一阶段 A/B/C 验收交接（2026-12-06，最终收口冻结复验）

状态：**本地隔离验收全部通过，等待 GPT（只读）与 Antigravity 联合复验**。本轮由 Claude 作为唯一写入方完成修复；未执行 commit / 分支 / push / 部署，未请求真实 Portal，未触碰其他工作树、共享 Test 库或无关容器。全部样本为人工合成。

## 本轮修复范围

| 类别 | 修复 |
| --- | --- |
| 产品缺陷：普通工单客户确认不结单 | `sales.customer_feedback(confirmed)` 与 `project.deliver` 共用 `hubspotDeliveryHook`；交付回执 ID 即 `deliveries.id`，Completed 出站作业与本地交付同一事务提交 |
| 验收口径 | 确认客户通过仅允许 `Accepted`（否则 422 `HUBSPOT_ACCEPTANCE_INVALID`）；退回修改不挂钩子，携带 `acceptance_*` 时 422 `HUBSPOT_ACCEPTANCE_NOT_APPLICABLE`；写回就绪却缺验收状态时 422 `HUBSPOT_ACCEPTANCE_REQUIRED` 并整笔回滚（不再静默跳过） |
| 不阻断本地的情形 | 写回关闭 / `HUBSPOT_ENABLED=0` / 无绑定 / 范围内仍有未交付语言（仅最后一个交付时入队一次）/ 远端已 Completed（不再入队）/ 远端 On Hold、Rework、Draft、Internal Review（转 pending_review） |
| 前端 | 待客户预览与待交付都显示结单卡片；验收状态默认未选择，未选择时拦截并显示字段错误；客户通过卡片只提供 Accepted，标题为“确认客户通过时同步结单至 HubSpot（Completed）”；就绪时确认框注明将写回 Completed；退回修改不校验、不发送结单字段；状态列加宽，双语选项不截断 |
| UI | 剪辑上传抽屉的结果提示条改为按抽屉边距内缩，边框与圆角完整位于抽屉内 |
| 零跳过 | `deseret-video-migration` 账本断言改为按迁移清单动态计数并核对最新版本为当前 schema |
| A：模板/文档 | `LIFEWOOD_PUBLIC_ORIGIN` 默认注释（任何定义值都会开启公网入口）；补明 `HUBSPOT_SOURCE_ID` 留空会使 controlled_bidirectional 下的写入归因证明恒失败；记录本轮结单规则 |
| B/C：测试基础设施 | `--import` 改用 file URL；公网入口绑定写入派生私有 env 文件；会话准备为 204；替身存储分片完成态返回真实 COMPOSITE 校验和；在途对账改用真实路由 `POST /links/:id/uncertain`；Playwright CJS/ESM 入口兼容；优先本机 Google Chrome 并记录品牌/版本；导航用 replaceState+reload 保持标签页会话；选择器对齐真实 UI；填写必填提交说明并显式选择 Accepted |
| 交付专员（收口） | 仅有 `delivery.manage` 的销售（无 `requests.create`）也会收到 HubSpot 摘要，但只含自己作为项目 Sales 的签收链接：只读、无 actions、无立项单号/工单正文、`createEnabled: false`、`requestsAccess: false`；同时具备立项权限的销售在原有链接外按 id 去重补入“客户归他人、项目 Sales 是本人”的签收链接（同样无 actions）。立项导航、新建项目需求入口和 `source: hubspot` 只在 `requestsAccess` 不为 false 时出现；同步/补绑/差异接口对交付专员仍为 403 |
| 报错与确认提示（收口） | 4 条结单相关 422 优先于通用“required”映射为中文；确认框只有在选择 Accepted 且写回就绪时才提示写回 Completed，选择 Partially Accepted 时提示“不写回 Completed，仅记录本地交付并转 PM 核对” |
| 验收健壮性 | 失败报告记录 `failedStep` 与脱敏摘要、失败页截图、脱敏应用日志尾部；清理前测量出站证据（成功与失败均有）；`skipped` 实测并要求为 0、检查数必须等于计划数；视口截图并等待过渡动画结束，固定导航不再覆盖正文；直接改策略行仅为隔离夹具，报告写明未覆盖双签策略 |

## 外部实测结果（Node 24.22.2、锁定 pnpm、Google Chrome 158.0.8127.108）

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `pnpm run typecheck` | exit 0 |
| 2 | `pnpm run lint` | exit 0（仅已有 WorkbenchClient 超 500KB 的 Babel 提示） |
| 3 | `pnpm run build` | exit 0 |
| 4 | `pnpm run test:unit` + 一次性 MySQL 8.4.13（自有标签容器，已删除） | 737 tests / 737 pass / 0 fail / 0 skipped / 0 cancelled |
| 5 | `hubspot-stage1 + hubspot-workflow + hubspot-ui + delivery-signoff + hubspot-api-scope` | 89 / 89 pass / 0 fail / 0 skipped |
| 6 | `hubspot-mysql-isolated --owned-docker` | PASS：90 表 / 88 业务表 / 76 触发器，1461=0，备份恢复一致；压力测试覆盖全部 SQL 模板（含新增签收口径 `L12`：项目 Sales 只得到本项目 1 条链接、非项目 Sales 0 条） |
| 7 | `test:isolated-share-review-restore` / `test:review-deletion:mysql` | PASS / 16 pass 0 fail 0 skipped |
| 8 | `hubspot-e2e-isolated --owned-docker` | PASS 37/37，skipped 0，`realHubSpotOutbound: 0`，拒绝外联 0 |
| 9 | `hubspot-uat-isolated --owned-docker`（Google Chrome） | PASS 11/11，skipped 0，26 张截图（含 390px 上传抽屉 `03b`），`realHubSpotOutbound: 0`，cleanup complete |

E2E 覆盖（另含交付专员场景：摘要 `requestsAccess: false`、只见本人签收链接、同步/补绑/差异 403，客户归他人时仍可 Accepted 确认并只写回 1 次 PATCH）：Webhook 签名/过期/portal/app 拒绝、锁 503 无迟写、重复投递单回执；只读受理与角色隔离；整项目受理；历史绑定确认与幂等回执；分配、COMPOSITE 校验和直传、提交与质检；客户确认的三类 422 均整笔回滚；确认+Accepted 同事务入队 1 条并 PATCH 1 次、重放不重复；响应丢失→uncertain→只读对账、无盲重试；写回关闭时无状态确认照常完成且零 PATCH。

Chrome UAT 覆盖：PM 同步受理、范围、分配；剪辑上传抽屉提示条位于抽屉内（1440px 实测 676–1414 / 650–1440，390px 实测 26–364 / 0–390）；质检分段视口截图无固定导航遮挡；销售客户预览可见结单卡片、未选状态被拦截且不弹确认框、选择 Accepted 后确认框注明 HubSpot、交付并写回 1 次 PATCH；五角色 × 中/英 × 明/暗 × 1440/1366/390 无横向溢出、无内部码泄漏、无 JS 异常、无意外外联。

## 已知边界

- 测试夹具直接修改隔离库中的 `hubspot_connections.mode`，未覆盖生产双签策略流程；报告的 `fixturePolicy` 字段写明这一点。交付专员场景用夹具把项目 `sales_email` 交给另一名销售（产品没有转交项目 Sales 的动作），报告 `fixtureSales` 字段写明。
- 本轮未运行 `--live-readonly`。

## 复测命令

```powershell
$env:PATH = "D:\DeveloperCaches\portable-node\node-v24.22.2-win-x64;" + $env:PATH
$stage1Pnpm = "E:\Deseret-AIGC-UAT\verify-relay-20261123-144959\pinned-pnpm\node_modules\pnpm\bin\pnpm.cjs"
$env:LIFEWOOD_SMOKE_BROWSER = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$env:LIFEWOOD_SMOKE_PLAYWRIGHT = "D:\Deseret-Book\node_modules\playwright-core\index.js"
node $stage1Pnpm run typecheck
node $stage1Pnpm run lint
node $stage1Pnpm run build
# 零跳过需另行提供一次性 MySQL 8.4.13：LIFEWOOD_MIGRATION_TEST_MYSQL_URL=mysql://root:<随机>@127.0.0.1:<端口>/
node $stage1Pnpm run test:unit
node --experimental-transform-types --import ./tests/support/register.mjs --test tests/hubspot-stage1.test.ts tests/hubspot-workflow.test.ts tests/hubspot-ui.test.ts tests/delivery-signoff.test.ts tests/hubspot-api-scope.test.ts
node --experimental-transform-types --import ./tests/support/register.mjs tests/hubspot-mysql-isolated.mjs --owned-docker
node $stage1Pnpm run test:isolated-share-review-restore
node $stage1Pnpm run test:review-deletion:mysql
node --experimental-transform-types --import ./tests/support/register.mjs tests/hubspot-e2e-isolated.mjs --owned-docker
node --experimental-transform-types --import ./tests/support/register.mjs tests/hubspot-uat-isolated.mjs --owned-docker
```

产物位于 `tmp/hubspot-stage1/<uuid>/`（report.json 与截图），冻结终验原始日志位于 `tmp/hubspot-stage1/verification-20261206-final/`。任何提交、分支、推送或部署仍须分别取得明确授权。
