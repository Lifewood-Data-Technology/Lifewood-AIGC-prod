# HubSpot 制作需求 · Gate 2.5 审阅入口（Policy B）

直接用 Chrome 打开 [工单队列](index.html)。顶部切换条可选 PM、销售、交付与历史补绑场景，右上角切换中英文和明暗主题。`?clean=1` 隐藏切换条。页面、字体与标识均使用本地资源，浏览器禁止任何网络连接；全部工单、公司、人员代号均为人工合成脱敏数据。

**Policy B 首版界面契约。** 已删除旧的跨系统「更新交付阶段（返修 / 完成 / 挂起）」弹窗。销售返修走本地客户反馈，本地暂停沿用项目状态，二者都不写回 HubSpot；界面不提供里程碑开关。HubSpot 结单只出现在已关联工单的「确认交付」弹窗内，仅写 Completed。

## URL 参数

| 参数 | 取值 | 作用 |
|---|---|---|
| `scene` | `queue` / `create` / `brief` / `deliver` / `diff` / `bind` | 入口场景；旧 `stage` 自动回落到 PM 队列 |
| `lang` · `theme` | `en` · `dark` | 英文、深色 |
| `step` | `about` / `delivery` / `files` | 需求弹窗分段 |
| `filter` · `row` · `resolved` | `all/intake/review/staging` · 行号 · `1` | 队列筛选、选中行、预置「待核对已清零」 |
| `sync` · `mode` | `loading` / `error` · `readonly` | 同步中、限流告警；只读连接（写回停用） |
| `remote` | `ns` / `progress` / `ready` / `review` / `internal` / `rework` / `hold` / `done` | 交付弹窗中的远端当前阶段 |
| `signed` | `0`–`3` | 本工单范围内已签批的必需成片数（共 3） |
| `ticket` | `970000106` | 差异弹窗切到外部返修核对 |
| `bindScope` | `task` / `project` | 补绑预选范围 |

## 走查路径

| 入口 | 操作与预期结果 |
|---|---|
| [PM 队列](index.html?scene=queue) | 状态带只读显示「当前写回策略：仅最终交付写回 Completed（内部工序与返修零写入）」。表格「HubSpot 阶段（只读）」列为描边徽章（空心方块＝远端只读），与本地实心状态胶囊区分：未开始、进行中、外部返修 · 待核对、HubSpot 外部挂起。四个计数卡即筛选。选中行下方并排「工单原始说明」与「[系统按结构化字段拼装]」。#970000103 显示「此前已关联 · 已变更范围」与范围外只读留痕，无操作按钮。 |
| [同步中](index.html?scene=queue&sync=loading) | 按钮 `aria-busy` + 转圈、禁用重复点击；进度条显示第 2 / 3 页。直接点击「增量同步」会依次走 1→3 页后提示无新增。 |
| [限流 + 筛选空态](index.html?scene=queue&sync=error&filter=review&resolved=1) | 顶部红色告警说明自动重试时间、保留上次成功数据并可立即重试；「待核对」为 0 时表格给出说明与「查看全部记录」，不留空白。 |
| [销售新建](index.html?scene=create) | 工单信息 / AIGC 交付规格分段。语种默认空、必选；Indonesian → id-ID、Vietnamese → vi-VN；Filipino / Tagalog 提示不可自动映射。选非视频服务即禁用提交。日期为 ISO 文本框（YYYY-MM-DD），交期不得早于 2026-12-05。 |
| [销售修订](index.html?scene=brief&step=delivery) | 已关联服务类型与外部原始语种只读，Filipino / Tagalog 显示「未映射语种 · 只读」。草稿按账号、客户、单号、版本隔离于本标签页，提交不改变 HubSpot 阶段。 |
| [参考资料](index.html?scene=brief&step=files) | 浏览器直传 Wasabi、文件正文零中转；默认仅留本地时间线；开启外部 Note 后只附受控深链与回执 ID。 |
| [确认交付 · 直结](index.html?scene=deliver) | 沿用现有「确认交付」弹窗：成片信息、交付备注，下方原生区块「同步结单至 HubSpot（Completed）」。写入路径图 `未开始 Not Started ──▶ 已完成 Completed`，注明不补写中间阶段。只读实际完成日期「2026-12-05 · 来自交付回执」；验收状态必须选 Accepted；可选验收日期须为有效 YYYY-MM-DD 且不早于回执日，错误就地标红并 `aria-invalid`。关闭「同时结单」则只确认本地交付。`remote=progress/ready/review` 同样允许。 |
| [外部挂起](index.html?scene=deliver&remote=hold) · [外部返修](index.html?scene=deliver&remote=rework) · [内部审核](index.html?scene=deliver&remote=internal) | 顶部告警「外部状态暂停自动关单，请转人工核对」，路径虚线标「已暂停 · 转人工核对」，结单开关与字段禁用，按钮回到「确认已交付客户」。 |
| [签批差额](index.html?scene=deliver&signed=2) · [已完成](index.html?scene=deliver&remote=done) · [只读连接](index.html?scene=deliver&mode=readonly) | 分别提示「本工单范围还差 1 部成片未签批（已签批 2 / 共 3）」并标出未签集数；远端已一致不再写入；写回停用。 |
| [差异核对](index.html?scene=diff) · [外部返修核对](index.html?scene=diff&ticket=970000106) | 字段 × 基线 / AIGC 本地 / HubSpot 远端三栏，变化单元格高亮；移动端每字段堆叠为卡片。外部返修显示阶段、原因与说明，并解释「只进入核对、不改本地、不写回」；「采纳远端规格」因无规格变化禁用并说明原因。须显式选择后才能确认。 |
| [历史补绑](index.html?scene=bind) | ① 选择范围：具体语言任务（project_id + language_project_id）或整项目占位（与语种级互斥）→ ② 输入工单号并只读查询（加载态 / 未找到告警）→ ③ 核对公司、管线、阶段及将绑定的范围，勾选后才可确认。改范围或改 ID 立即作废先前核对。底栏标明「需 projects.manage 与专项补绑授权」。 |

## Chrome 截图清单

`python prototypes/phase2-hubspot-20261205/capture_screens.py` 会先清空 `screens/*.png`，再用本机 Chrome（headless，独立临时配置）实拍。文件名为 `序号-场景-宽度-语言-主题.png`。旧 05-rework / 07-hold 等废弃截图已删除。

| 序号 | 场景 | 视口 | 语言 / 主题 |
|---|---|---|---|
| 01 | PM 队列正常态（整页，含原文 vs 拼装与暂存说明） | 1440 宽 · 整页 | ZH / Light |
| 02 | 同步中 loading | 1366×768 | EN / Light |
| 03 | 限流告警 + 待核对筛选空态 | 1366×768 | ZH / Dark |
| 04 | 销售新建（工单信息） | 1440×900 | ZH / Light |
| 05 | 销售修订 · 交付规格与只读未映射语种 | 1366×768 | EN / Dark |
| 06 | 参考资料 · Wasabi 直传 | 390×844 | ZH / Light |
| 07 | 确认交付 · Not Started → Completed 直结 | 1440×900 | ZH / Light |
| 08 | 确认交付 · HubSpot 外部挂起阻断 | 1366×768 | EN / Dark |
| 09 | 确认交付 · 工单范围签批差额 | 390×844 | ZH / Light |
| 10 | 字段差异三栏裁决 | 1440×900 | EN / Light |
| 11 | 外部返修核对（移动端堆叠） | 390×844 | EN / Dark |
| 12 | 历史补绑 · 范围选择与只读详情 | 1366×768 | ZH / Dark |
| 13 | 移动端 PM 队列 | 390×844 | EN / Dark |

## 自动校验（每张截图）

- 视口宽度一致、页面与弹窗/表格/状态带零横向溢出；弹窗底栏在视口内；按钮与徽章文本未被截断；所有控件具备可访问名称。
- 文案卫生：可见文本不得出现 snake_case 机器码、10 位管线/阶段 ID、内部动作代码或占位词汇。
- 对比度：对可见且启用的文本逐个计算前景/有效背景，正文 ≥ 4.5、大字 ≥ 3（WCAG AA）；禁用控件按规范豁免。

交互用例 24 组：策略文案、四类入站徽章、范围外留痕、筛选与空态、同步 loading 与完成提示、限流告警、旧 `stage` 回落；交付直结的验收与日期校验（含 2026-02-30、早于回执日）、四个允许来源、外部挂起 / 返修 / 内部审核 / 已完成 / 只读 / 签批差额阻断、关闭结单仅本地交付；修订只读、新建语种映射与未映射保护、草稿作用域隔离；两种差异裁决；补绑先查后绑、改 ID 作废、未找到、整项目占位；Esc 关闭后焦点回到触发按钮。

## 工程契约

[技术规格书](TECH_SPEC_ZH.md) 为 Policy B 定案契约（本轮未修改）。页面入口 [index.html](index.html)，样式与行为在 [intake.css](intake.css) 与 [intake.js](intake.js)；[截图脚本](capture_screens.py) 仅需 Python 3.10+、websocket-client 与本机 Chrome。

**核验记录（2026-12-05）。** Gate 2.5 UI 重构完成后运行 `capture_screens.py`：13 张截图全部通过视口、零溢出、底栏可达、截断、可访问名称、文案卫生与 WCAG AA 对比度检查，24 组交互用例全部通过。13 张 PNG 已逐张人工目检；自审中发现并修复的问题：空态时表格列宽跳动、空态说明孤字换行、390 px 弹窗底栏悬空、原生文件选择器重复文案、交付区写入路径在 390 px 断行、移动端工单号折行、验收日期标签与提示断字、移动端差异徽章被拉伸至整行。
