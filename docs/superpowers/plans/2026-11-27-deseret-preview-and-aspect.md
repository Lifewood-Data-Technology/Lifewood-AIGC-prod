# Deseret 人物预览附件与视频画幅 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 阶段 B 开始后，每个行为先用 superpowers:test-driven-development 验证 RED，再做最小修改，最终用 superpowers:verification-before-completion 验收。

**Goal:** 制作人员能按人物查看本次选中的正式附件，交接创建的视频从首次接收起保留 Deseret 画幅，并随获准补件更新。

**Architecture:** 复用现有冻结表单、manifest 校验、传输及按任务授权的原生文件。服务端在输出边界裁掉旧预览文本，入库和重放继续使用原文。新视频在建项事务内登记来源，旧视频通过首次映射与有效快照校准，原生编辑和补件都按视频 ID 判断来源。

**Tech Stack:** TypeScript、Node v24.22.1 的 node:test、SQLite 内存测试适配器、MySQL 8/InnoDB、React 19、jsdom、Chrome。

**Spec:** `D:\Deseret-Book\docs\aigc-handoff-form-update-plan.md` 的 D2、D4、WP3 AIGC 1–4、WP4.2、WP5.1–6，以及本次五项两端约定。

---

## 工作目录与运行方法

- 根目录 `D:\AIGC-deseret-compat-step1`，分支 `fix/deseret-compat-step1`，定位基线 `0f60029b025c9d9b37c5a9de5b675bdd8e4c0d0c`。下列位置按此工作区核对，函数名用于复定位。
- 阶段 A 唯一新增物是本文件。以下复选框是后续阶段的工作。本地保留 `lib/deseret-producer-brief.ts` 和未跟踪的 `tests/deseret-producer-brief.test.ts`，在其现有内容上追加。WP3.2 已按 binding 或 upload.purpose 豁免退役参考图，WP4.1 已支持 180 秒。已有 7 个测试全部保留。
- 所有任务末尾只记录变更文件。整个计划禁止 Git 提交、推送、stash、reset、checkout、rebase 和 clean。维持现有 `node_modules` 目录链接和锁文件。
- 以下命令在同一 PowerShell 中运行。单文件测试忠实使用 package.json 的转换、warning、注册器和 test 参数。本规划环境的默认测试子进程报 `spawn EPERM`，指定单文件时可使用同进程选项。全套按文件隔离，避免多个 jsdom 全局状态串扰。

```powershell
Set-Location -LiteralPath 'D:\AIGC-deseret-compat-step1'
$node24 = 'E:\Tools\GeminiCLI\node.exe'
$testArgs = @('--experimental-transform-types','--disable-warning=ExperimentalWarning','--import','./tests/support/register.mjs','--test')
function Test-One([string]$File) {
  & $node24 @testArgs --test-isolation=none $File
  if ($LASTEXITCODE -ne 0) { throw "Test failed: $File" }
}
& $node24 --version
Test-One 'tests/deseret-producer-brief.test.ts'
git status --short
```

阶段 A 实测当前全仓 `tsc --noEmit --incremental false` 报 8 条既有诊断，均在 `services/backup-service/src/backup/server.ts`。第 2 行缺 `fastify`（TS2307），8、18、29 行共 7 个参数隐式 any（TS7006）。阶段 B 比对新增诊断，保留原报告，不调整共享依赖。隔离内存数据库已走通首次交接和补件，留下两行历史。现有建项会把 3:1 存成 16:9，视频更新会拒绝只改名，可作为 RED 的基线。

预期版本 v24.22.1，第一步基线 `tests 7 / pass 7 / fail 0`。各任务 RED 命令抛出 Test failed 时，以具体断言差异判定原因。先写用例，每次只实施当前能变绿的一条，再跑后面的矩阵。新增加的权限回归若现实现已通过，记为已有保护，禁止临时破坏实现来制造失败。

## 文件结构图

| 任务 | 阶段 B 文件 | 职责 |
|---|---|---|
| 1 | 改 `lib/deseret-producer-brief.ts`、`tests/deseret-producer-brief.test.ts`、`tests/deseret-worker-protocol.test.ts`，新增 `tests/deseret-preview-render.test.ts` | 冻结人物行、分类标签、媒体按钮与 relay 前缀 |
| 2 | 新增 `db/deseret-brief-projection.ts`、`tests/deseret-brief-projection.test.ts`；改 `db/deseret-integration.ts`、`db/backend.ts` | 当前 brief、历史需求、项目请求及其修订的服务端读取投影 |
| 3 | 新增 `db/mysql/migrations/0012-deseret-video-provenance.sql`、`tests/deseret-video-migration.test.ts`；改 `db/mysql/schema-contract.json`、`scripts/mysql/migrations.mjs`、`scripts/mysql/verify-schema.mjs`、`tests/deseret-publisher-status-migration.test.ts`、`tests/support/deseret-harness.ts`、`tests/deseret-relay-port.test.ts` | 新来源列、历史版本形状、测试 schema |
| 4 | 新增 `scripts/mysql/deseret-video-backfill.mjs`；改 `scripts/mysql-migrate.mjs`、`tests/deseret-video-migration.test.ts`、`lib/deseret-producer-brief.ts` | 在 0012 完成前校准历史，复用 bound value 取值 |
| 5–6 | 改 `db/deseret-integration.ts`、`db/backend.ts`；新增 `tests/deseret-handoff-video.test.ts` | 首次建项、补件、幂等及附件换版 |
| 7 | 新增 `db/deseret-video-aspect.ts`、`tests/deseret-video-edit.test.ts`；改 `db/backend.ts` | 按视频投影可信来源，后端更新守卫 |
| 8 | 新增 `app/VideoAspect.tsx`、`tests/deseret-video-aspect-render.test.ts`；改 `app/ProjectManagementWorkspace.tsx`、`app/WorkbenchClient.tsx`、`app/pm-workspace.css`、`app/deseret-production.css`、`lib/deseret-producer-brief.ts` | 双语只读画幅、原生表单、空值及长文本布局 |

现成入口包括 `app/api/integrations/deseret-book/_service.ts`、`app/api/deseret-book/route.ts`、`app/api/platform/route.ts`、`app/api/workflow/route.ts`、`db/deseret-integration-runtime.ts`。生产附件界面是 `app/DeseretProducerBrief.tsx` 和 `app/DeseretBriefMedia.tsx`。MySQL 的 `db/mysql/schema.ts` 读取 schema-contract 生成定义；SQLite 仅为测试适配器。画幅业务列本身已经是 `LONGTEXT NOT NULL DEFAULT '16:9'`，0012 只扩展交接关联表。

## 任务 1　接收正式预览附件并沿用文件权限

**Files:** 文件图第 1 行。定位 `filePurposes`、`filesByPurpose`、`producerBriefSections.rows`、`approvedFileIds`、`validateHandoffManifest`、`DeseretBriefFiles` 和 worker 的 `createExecutor`。

- [x] **1.1 写失败测试。** 在现有 brief 测试中，以 `creative.characters` 绑定的 `cast` repeat 添加下面两个无 binding 子字段。用 `flatten` 按人物检查附件归属、空行和说明。再以无冻结定义的 `{}` 作 fallback，断言未分组附件的用途标签也是双语。合成文件用下面的完整结构，B 版只改 `id/objectKey/name/sha256` 为 B 的身份。

```ts
const previewField = {
  id: "character_preview", kind: "files", limit: 1,
  label: { zhCN: "人物预览图", enUS: "Character preview" },
  upload: { purpose: "character-preview", accept: ["image/png","image/jpeg","image/webp"], maxBytes: 20971520 },
};
const notesField = { id: "character_preview_notes", kind: "text", label: { zhCN:"调整说明", enUS:"Adjustment notes" } };
const preview = {
  id: "copy-pick-b", version: 1, size: 2048, sha256: "b".repeat(64),
  purpose: "character-preview", storageProfileId: "publisher-storage",
  objectKey: "project-files/owner/book-copy/copy-pick-b/" + "b".repeat(64),
  name: "ada.webp", mimeType: "image/webp",
};
const input = brief("60s", [
  { _rowId:"a", name:"Ada", character_preview:[preview.id], character_preview_notes:"Keep the blue coat" },
  { _rowId:"b", name:"Ben", character_preview:[] },
]);
const cast = input.requirements.definition.groups[1].fields[0];
assert.ok("fields" in cast && Array.isArray(cast.fields));
Object.assign(cast, { fields:[...cast.fields, previewField, notesField] });
assert.deepEqual([...approvedFileIds(input)!], [preview.id]);
assert.deepEqual(validateHandoffManifest([preview]), [preview]);
for (const [locale, title] of [["zh","人物预览图"],["en","Character preview"]] as const) {
  const rows = flatten(producerBriefSections(input,[preview],locale).flatMap(s => s.rows));
  assert.deepEqual(rows.find(r => r.label === title)?.files.map(f => f.id), [preview.id]);
  assert.ok(rows.some(r => r.value === "Keep the blue coat"));
  const ben = rows.find(r => r.label === "Ben")!;
  assert.ok(ben);
  assert.ok(flatten(ben.children).every(r => !r.files.length && !r.missingRequired));
  assert.ok(flatten(producerBriefSections({},[preview],locale).flatMap(s => s.rows)).some(r => r.label === title));
}
```

- [x] **1.2 运行 RED。** `Test-One 'tests/deseret-producer-brief.test.ts'`。现状识别人物行内的 file ID，但 fallback 找不到“人物预览图 / Character preview”用途。
- [x] **1.3 加入用途。** 在 `filePurposes` 的 `character-reference` 相邻项追加下行。版本化字段以冻结标签为准；无标签的此类 files 使用 `filePurposes.get(string(object(field.upload).purpose))?.[locale === "zh" ? 0 : 1]` 作标签后备，放在现有 spec 标签之后、通用“制作要求”之前，并以无 label 的新版字段在两种语言各测一次。保留现有 `retiredReference` 和 required 的分支。

```ts
["character-preview", ["人物预览图", "Character preview"]],
```

- [x] **1.4 验证已有媒体和授权边界。** 在 `tests/deseret-preview-render.test.ts` 使用 `tests/deseret-revision-frame-render.test.ts` 的 tsx loader、jsdom、直传 meta 配置渲染真实 `DeseretBriefFiles`。对 PNG、JPEG、WebP 分别渲染；pending、有 ready 没有 nativeVersionId、有 ID 但 running 均为 0 个下载按钮、0 个缩略图。ready 且有可读 ID 时，两项各 1 个，下载名称含原文件名。按钮 DOM 断言如下。

```ts
assert.equal(root.querySelectorAll("button.icon-button").length, canDownload ? 1 : 0);
assert.equal(root.querySelectorAll(".deseret-image-thumb").length, canDownload ? 1 : 0);
```

  在 `tests/deseret-worker-protocol.test.ts` 沿用其真实 `createExecutor`、`createSourceAuthorizer`、`op:"head"` 和 HEAD 响应 stub。用 `sourcePrefixes:["project-files/"]` 与上例 key，项目、sourceRevision、file.id、version、size、sha256、storageProfileId 和 objectKey 均与新冻结授权匹配时允许 HEAD。把 sourceRevision 换回旧版并让 Deseret 授权 stub 返回 404，断言 `SOURCE_NOT_AUTHORIZED` 且计数器保持不变。用同名但前缀外的 key 证实 worker 拒绝存储访问。类别 `form-character-preview` 无须出现在路径中。入站 purpose 沿用 100 字符检查，manifest 沿用 256 件、完整性、路径及 ID 集合校验。直接传输的前缀核对位置是 `runtime/deseret-material-transfer.ts:212`，relay 的配置是 `docs/config/deseret-transfer-worker.env.example` 和 `services/deseret-transfer-worker/worker.mjs`。
- [x] **1.5 运行 GREEN。** 分别运行 `Test-One 'tests/deseret-producer-brief.test.ts'`、`Test-One 'tests/deseret-preview-render.test.ts'`、`Test-One 'tests/deseret-worker-protocol.test.ts'`、`Test-One 'tests/deseret-qc-material-read.test.ts'`。各自 `fail 0`。实际换图、重放和跨端撤权在任务 6、8 验证。
- [x] **不提交，记录变更文件。** 运行 `git status --short`，按文件图第 1 行记录。

## 任务 2　过滤当前与历史读取投影中的旧预览文本

**Files:** 文件图第 2 行。写入路径在 `db/deseret-integration.ts:305–306,332–334`，当前工作区返回在 `workspace` 的 `brief`；历史精确匹配在 `readableDeseretRequirements` 和 `db/backend.ts` 的 `projectReadableDeseretRequirements`。

- [x] **2.1 写失败测试。** 在 `tests/deseret-brief-projection.test.ts` 用 `createHarness()`、`PROJECT`、`LEAD`、`MAKER`、`QC` 构造旧快照。一个 version 使用下面的 `old`，另一个把标记 `OLD` 换成 `CURRENT`。特意让字段的 required 为 true、人物行有两人且含不可见行，说明及其他同名普通文本均保留。

```ts
const old = {
  requirements: {
    definition: { groups: [{ fields: [{ id:"cast", kind:"repeat", binding:"creative.characters",
      fields:[{id:"character_preview",kind:"text",required:true},{id:"character_preview_notes",kind:"text"}] }] }] },
    answers: { cast:[{ _rowId:"a", character_preview: JSON.stringify({
      imageId:"pick-OLD", url:"https://private.invalid/previews/OLD", signature:"SECRET-OLD"
    }), character_preview_notes:"Keep the hat" }, { _rowId:"b", character_preview:"malformed-OLD" }] }
  }
};
const original = JSON.stringify(old);
const clean = projectDeseretBrief(old);
assert.doesNotMatch(JSON.stringify(clean), /private\.invalid|SECRET-OLD|pick-OLD|malformed-OLD|"signature"/);
assert.match(JSON.stringify(clean), /Keep the hat/);
assert.equal(JSON.stringify(old), original);
```

  将当前版本 payload 写入 harness 的 link，读取 `h.service.workspace(email, PROJECT)` 并对三种角色序列化整个结果做相同断言。额外断言新 `kind:"files"` 的 `[id]`、`[]`、`_rowId` 和兄弟字段不变。普通文本正文允许含文字 “signature”，用专属 canary 查泄漏，避免全局删除业务正文。
- [x] **2.2 运行 RED。** `Test-One 'tests/deseret-brief-projection.test.ts'`。先见新 helper 缺失；通过 helper 后再次跑，可独立看到当前 workspace 仍返回 canary。
- [x] **2.3 在服务端建立窄投影。** 在 `db/deseret-brief-projection.ts` 实现下列函数。它遍历定义和所有行，只处理人物 repeat 里的旧 text 字段；不解析 JSON 字符串，损坏或超长的旧串也能过滤。同名的 files 和 notes 均保留。当前 workspace 在返回对象处改为 `brief: projectDeseretBrief(snapshot.brief)`。

```ts
type Row = Record<string, unknown>;
const record = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x);
const objects = (x: unknown): Row[] => Array.isArray(x) ? x.filter(record) : [];

export function projectDeseretBrief(input: unknown): Row {
  if (!record(input)) return {};
  const brief = structuredClone(input);
  const form = brief.requirements;
  if (!record(form) || !record(form.definition) || !record(form.answers)) return brief;
  function visit(fields: Row[], answers: Row[]) {
    for (const field of fields) {
      if (field.kind !== "repeat" || typeof field.id !== "string") continue;
      const id = field.id;
      const rows = answers.flatMap(answer => objects(answer[id]));
      const children = objects(field.fields);
      if (field.binding === "creative.characters" &&
          children.some(f => f.id === "character_preview" && f.kind === "text")) {
        for (const row of rows) delete row.character_preview;
        field.fields = children.filter(f => !(f.id === "character_preview" && f.kind === "text"));
      }
      visit(objects(field.fields), rows);
    }
  }
  for (const group of objects(form.definition.groups)) visit(objects(group.fields), [form.answers]);
  return brief;
}
```

- [x] **2.4 锁定历史读口。** 同一测试中为同一项目放 v1/v2 两份不同快照，另设只有当前 link 无 history 的项目；准备 `projects.specification`、`language_projects.requirements`、`project_videos.brief`、`project_requests` 和 `project_request_revisions` 的 `requirements`、`videos_json[*].brief`，值取 `JSON.stringify(原始 brief)`。用 `tests/support/contract-database.ts` 的 `contractDatabase()` 和 `db.insert` 建真实列集，调用生产投影测试整行；任意一处保留 canary 即 RED。不同项目的同形 JSON、手填 JSON、带相同单词的 notes 及未命中 videos_json 的原字节均应保留。用 `SELECT snapshot_json` 比对 link 与 history 的原始字符串及顺序；历史 v1/v2 数据须分别命中自己的快照。
- [x] **2.5 修复历史匹配和序列化。** 保留 `JSON.stringify(snapshot.brief) === value` 的原文比对，命中后才调用 `productionRequirements(projectDeseretBrief(known.brief), title)`。将 `productionRequirements`、`readableDeseretRequirements` 与实际批量读投影 `projectReadableDeseretRequirements` 放在 `db/deseret-brief-projection.ts`；它直接引用 producer brief 的 bound helpers。由 integration 导入使用并重新导出前两个原有函数，避免循环依赖。backend 从新模块导入批量函数。接口定为 `projectReadableDeseretRequirements(db: Database, rows: Row[], projectColumn: string, field: string, includeVideos = false): Promise<void>`。对于 `includeVideos` 同时考虑 `videos_json` 含嵌套 brief 的记录；候选不能只由顶层 field 是否以 `{` 开头决定。按已授权的行一次收集项目 ID、按项目建立原文→可读摘要的映射，查询如下，两个 SQL 参数都绑定同一个 ID 数组 JSON。

```sql
SELECT project_id,snapshot_json FROM deseret_handoff_history
WHERE project_id IN (SELECT value FROM json_each(?))
UNION ALL
SELECT id AS project_id,snapshot_json FROM deseret_project_links
WHERE id IN (SELECT value FROM json_each(?))
```

  对每行先查本项目的原文映射。requests/revisions 同时解析自己的 `videos_json`，仅替换数组中和该项目快照原文严格匹配的 `brief`；只有实际替换时重新序列化；不可解析和没有匹配的字符串原样返回。两条 revisions SELECT 同取 `request.project_id AS project_id`。保留现有 projects、languages、生产任务详情的调用；在 `getPlatformData` 的角色过滤后投影 `projectVideos` 的 `brief`，并对两组 request 行调用 `includeVideos=true`。读取服务只修改返回行，写入/审计/去重仍基于原始 `rawBody`、payload 和历史。不要在 `readDeseretState` 或写入历史前套投影。
- [x] **2.6 运行 GREEN。** `Test-One 'tests/deseret-brief-projection.test.ts'`，预期三角色、不同版本、无历史的当前 link 及各原生载体均通过。用 `rg -n 'projectReadableDeseretRequirements|projectDeseretBrief' db` 核对 workspace、平台及 production workspace 正常入口都使用被测路径。
- [x] **不提交，记录变更文件。** `git status --short`，按文件图第 2 行记录。

## 任务 3　以 0012 扩展交接来源，保留历史 schema 验证

**Files:** 文件图第 3 行。任务 3 和 4 是同一个待交付迁移，二者均完成才可运行部署迁移。

- [x] **3.1 写 schema RED。** 在 `tests/deseret-video-migration.test.ts` 从 `scripts/mysql/migrations.mjs` 读取版本和 digest，从 `scripts/mysql/verify-schema.mjs` 读取历史形状。0011 的 shape 仍等于 0010；0012 只在 link 中增加两个 nullable LONGTEXT。业务画幅列的形状与旧版深度相等。

```ts
const migrations = await readMigrations();
const m = migrations.find(x => x.version === "0012");
assert.equal(currentSchemaVersion, "0012");
assert.equal(migrationNames.at(-1), "0012-deseret-video-provenance.sql");
assert.match(m!.digest, /^[0-9a-f]{64}$/);
for (const key of ["imported_video_ids","pending_aspect_video_ids"]) {
  assert.equal(Object.hasOwn(schemaForVersion("0011").tables.deseret_project_links.columns, key), false);
  assert.equal(schemaForVersion("0012").tables.deseret_project_links.columns[key].notNull, false);
}
assert.deepEqual(schemaForVersion("0012").tables.project_videos, schemaForVersion("0011").tables.project_videos);
```

- [x] **3.2 运行 RED。** `Test-One 'tests/deseret-video-migration.test.ts'`。现状版本为 0011，0012 不被识别。
- [x] **3.3 新建 DDL 并注册。** `db/mysql/migrations/0012-deseret-video-provenance.sql` 只有一条原子 ALTER。两列序列化服务器写入的 ID 数组。新导入为 `[首次视频 ID]`、`[]`；两个 NULL 是尚未校准，校准过但无确证映射使用 `[]`。第二列冻结已有的待确认候选，从而后来手加的视频不会继承旧项目的疑点。

```sql
ALTER TABLE deseret_project_links
  ADD COLUMN imported_video_ids LONGTEXT NULL,
  ADD COLUMN pending_aspect_video_ids LONGTEXT NULL;
```

  在 `schema-contract.json` 的 link.columns 为两个键分别加 `{name:对应列名,type:"text",primaryKey:false,notNull:false,autoincrement:false}`。在 migrations 清单末追加文件名并设 `currentSchemaVersion='0012'`。将 verify-schema 中两处默认版本和允许列表升到 0012；从旧版本快照去除两列，0009 之前整表仍被去除。

```js
if (version < '0012') {
  delete schema.tables.deseret_project_links.columns.imported_video_ids;
  delete schema.tables.deseret_project_links.columns.pending_aspect_video_ids;
}
```

- [x] **3.4 修正夹具及固定旧版测试。** 在共享 SQLite harness 的 link schema 追加两个 TEXT；将它的 12 参数 seed、`tests/deseret-relay-port.test.ts:227` 的 seed 改为显式旧 12 列名。用 `rg -n 'INSERT INTO deseret_project_links VALUES|CREATE TABLE deseret_project_links' tests` 清点，使用自有旧版 schema 的历史测试继续模拟原版。0011 测试按固定版本选前序和自身，保留 digest、事务、数据断言，去掉“必须是最新版”的假设。

```js
assert.equal(migrationNames[9], "0010-deseret-production-archives.sql");
assert.equal(migrationNames[10], NAME);
assert.ok(currentSchemaVersion >= "0011");
const m11 = (await readMigrations()).find(m => m.version === "0011");
const before11 = (await readMigrations()).filter(m => m.version < "0011");
```

  替换该测试所有用于寻找 0011 的 `migrations.at(-1)` 和 `migrations.slice(0,-1)`，包括 MySQL 的两处建库路径；`statements.at(-1)` 验证 COMMIT 是该老迁移的事务断言，应保留。
- [x] **3.5 运行 GREEN。** 分别 `Test-One 'tests/deseret-video-migration.test.ts'`、`Test-One 'tests/deseret-archive-schema.test.ts'`、`Test-One 'tests/deseret-publisher-status-migration.test.ts'`、`Test-One 'tests/deseret-relay-port.test.ts'`。预期 schema、夹具、旧迁移静态断言 `fail 0`，真实 MySQL 是否执行另见任务 4。
- [x] **不提交，记录变更文件。** `git status --short`，按文件图第 3 行记录。

## 任务 4　用首次映射和当前冻结版本校准历史画幅

**Files:** 文件图第 4 行。本任务与任务 3 共用迁移编号。执行迁移的环境先暂停旧版交接、后台写入和人工编辑；待 0012 完成并切换新版再恢复。阶段 A 不连接数据库。

- [x] **4.1 写数据 RED。** 在 `tests/deseret-video-migration.test.ts` 按仓内 0011 MySQL 测试的建库方式，仅在 `LIFEWOOD_MIGRATION_TEST_MYSQL_URL` 指定的一次性 MySQL 8 实例创建独立 `lifewood_m0012_` 随机库，加载至 0011 后放样例，finally 清理该测试创建的库。校准条件另以纯值测试跑全矩阵。首版 submissionVersion 用 **7**，补件用 **9**；首版 ID A，补件 native_video_ids 为 [手加 B, A]。两套对应的 pending project.accepted 和 history 同事务时间戳为 t0、t1，link.created_at=t0，另插一条负责人 intake.accept 的同类事件。

| 原始记录 | 预期校准后的 ID、值、revision |
|---|---|
| A 原为 16:9，v7 为 9:16，v9 为带空白的 1080×1350 | imported=[A]，A=1080×1350，A 的 revision 加 1。B 的值和 revision 不动 |
| 源为逗号与换行多值、显式空、可见表单未填 | 只 trim；空值写成空串，不拆视频 |
| A 与可信源原已相等 | 登记 A，数值和视频 revision 均不变 |
| A 已是 4:5 且与最新快照冲突，或最新快照无法解析 | 保留原值，imported=[A]、pending=[A]，等可信补件重新给值 |
| 首 history/outbox 缺失、同时间候选冲突、指向其他项目/已删除的视频、只剩人工接受或补件回执 | imported=[]；现有无归属证据的候选才进 pending；有 project.video_added 审计的 B 排除。其他项目零写入 |
| 同一迁移在 DDL 后、某一项目事务前/后或账本完成前中断再跑 | 最终值、两个 ID 数组、revision 与一次成功完全相同，历史及 outbox 字节一致 |

  关键断言读取真实表，不用出站回执的顺序作视频顺序：

```js
const [[a]] = await c.execute("SELECT aspect_ratio,revision FROM project_videos WHERE id=?", ["A"]);
const [[link]] = await c.execute("SELECT imported_video_ids,pending_aspect_video_ids FROM deseret_project_links WHERE id=?", ["P"]);
assert.equal(a.aspect_ratio, "1080×1350");
assert.equal(Number(a.revision), 6); // seed revision 5
assert.deepEqual(JSON.parse(link.imported_video_ids), ["A"]);
assert.deepEqual(JSON.parse(link.pending_aspect_video_ids), []);
```

- [x] **4.2 运行 RED。** `Test-One 'tests/deseret-video-migration.test.ts'`。新的行为测试应因校准函数缺失或 A 仍为 16:9 而失败。MySQL 未配置时，离线测试照跑，MySQL 用例显示 skip；交付阶段需单独记录真实库结果。
- [x] **4.3 统一读画幅。** 在 `lib/deseret-producer-brief.ts`、`producerBoundValue` 下定义下列函数；版本化 binding 优先，遵循可见性。禁止用分发格式的 label、平台名、解析比例的正则或截断替代答案。对于不合约定的旧非文本，校准程序保留原值、标待确认，不把对象字符串化。

```ts
export function producerAspectRatio(brief: unknown): string {
  const value = producerBoundValue(brief, "project.distributionFormats");
  return typeof value === "string" ? value.trim() : "";
}
```

- [x] **4.4 实现证据判定。** 在 `scripts/mysql/deseret-video-backfill.mjs` 直接 import 上述 `.ts`，与应用共享取值。导出纯函数 `decideLegacyVideoAspect(link, histories, acceptedEvents, videos, manualIds)`，返回 `{imported: string[], pending: string[], correction: {id, ratio, revision} | null}`。给它的是同项目的原始行，解析失败当作证据不足。以下顺序为判定规则：

  1. 以内部 project_id 查该项目 history、按 outbox.`sequence` 查 `event_type='project.accepted'`。首次 history 的 `received_at` 必须等于 link.created_at，且其版本为该项目历史最低版本。创建时刻有多份互相矛盾的 pending 回执或多个不同版本的历史时，列入待确认，不把同一时刻的后续映射当首映射。唯一配对事件必须同内部项目、同源修订、同创建时刻；解析后外层 type、外部 projectId、sourceRevision、occurredAt 与记录一致，payload.aigcProjectId 为 link.id、submissionVersion 等于 history、intakeState 为 pending。事件的 videoIds 恰有一个字符串 ID，并且该视频确属 link.id。核对首次 payload 的语言任务映射（尚存的任务需指向该视频），矛盾、歧义或缺失首次映射不作确证。已送达、已被后续版本取代的首回执仍是证据。
  2. 当前 history 在最高版本上有且仅有一条，其 submission_version、source_revision、snapshot_json 与 link 当前值匹配。解析后的 payload.submissionVersion 也须匹配、brief 是冻结对象；有可读取的 form 定义与 answers，或旧版确有项目资料结构。合法冻结表单缺答案、null、空白三者都是可证明的空值。损坏 JSON、未知结构、非文本复合答案和缺失整份快照均是证据不足。
  3. 无确证身份时，pending 为迁移时该项目仍在的候选 ID 减去 `audit_logs.action='project.video_added'` 且 subject 为该 ID 的记录；按 ID 排序、去重。若初始映射可靠且能证明原视频已删除，则候选为空，不选替代视频。有明确人工正证据与首次映射相冲突时保留原值，按待确认处理。新视频永远不自动加入这份候选名单。
  4. 有确证身份时，当前值等于源值则只写 imported。原值是错误默认 `16:9` 时才随源值修正。遇到别的原值冲突、当前版本证据不足，写 imported 与 pending 两个集合以同时记录“身份已证实、画幅待确认”。未确定身份的 pending 视频继续按人工规则编辑，有可信后续补件时只允许确证身份的那条转为已校准。

```js
// 已通过前两步证据检查后的决定；video 是本项目首映射的实际行。
const confirmed = { imported: [video.id], pending: [], correction: null };
if (!usableSnapshot) return { ...confirmed, pending: [video.id] };
const ratio = producerAspectRatio(snapshot.brief);
if (video.aspect_ratio === ratio) return confirmed;
if (video.aspect_ratio !== "16:9") return { ...confirmed, pending: [video.id] };
return { ...confirmed, correction: { id:video.id, ratio, revision:Number(video.revision) } };
```

- [x] **4.5 实现事务和中断续跑。** 导出 `backfillDeseretVideoAspects(c)`，按主键有序分批（每次 100 个）处理两个来源列仍为 NULL 的 link。每项目同一 mysql2 connection 开 transaction，按主键重读 link `FOR UPDATE`，再读并锁定项目视频。查询 history、accepted outbox、人工新增审计，调用上一步函数；若有 correction，执行下面第一条并断言 affectedRows=1，再执行第二条并检查 affectedRows，成功 commit，异常 rollback 后重新抛出。已处理的行重跑跳过。不能改 `snapshot_json`、`state_json`、回执、任务状态或 native_video_ids；link 的工作流 revision 与 state.revision 成对管理，本次来源元数据迁移不单改其中一项。

```sql
UPDATE project_videos SET aspect_ratio=?,revision=revision+1,updated_at=?
WHERE id=? AND project_id=? AND revision=?;
UPDATE deseret_project_links SET imported_video_ids=?,pending_aspect_video_ids=?
WHERE id=? AND imported_video_ids IS NULL AND pending_aspect_video_ids IS NULL;
```

  在 `scripts/mysql-migrate.mjs` 取原有 schema-migration 锁后，特殊处理 0012。先登记既有格式的未完成账本；查询 `information_schema.columns` 确认两个列都不存在才执行原子 ALTER，都存在则核验类型、可空性及完整 `verifySchema(c,"0012")`，只存在一列则停止并报实际列名。随后**首次和续跑均调用 backfill**，在标 completed 前检查下列未完成数为 0、复用现有 verifySchema/verifyTriggers。旧分支的 `--verify-complete` 也必须经过校准。0012 数据逻辑随该编号冻结；已执行的 0001–0011 SQL、登记摘要和校验语义保持原样。

```sql
SELECT COUNT(*) AS remaining FROM deseret_project_links
WHERE imported_video_ids IS NULL OR pending_aspect_video_ids IS NULL;
```

- [x] **4.6 验证真实升级。** 在同一个测试实例建立各自独立的随机库，分别跑空库升级与 0011 历史样例，模拟 SQL DDL 已提交且 ledger.completed=0，再于校准项目提交后、账本确认前重复进入同一个 0012 runner 分支。验证两个 ID 列的形状、2 次运行计数与 revision、pending 名单、历史快照字节，且没有替非默认冲突值纠偏。运行：

```powershell
if (-not $env:LIFEWOOD_MIGRATION_TEST_MYSQL_URL) { throw 'This verification needs the disposable MySQL 8 test URL.' }
Test-One 'tests/deseret-video-migration.test.ts'
Test-One 'tests/deseret-publisher-status-migration.test.ts'
```

  后续受控升级的实际入口是 `& $node24 --experimental-strip-types '.\scripts\mysql-migrate.mjs'`。使用已单独配置的测试实例环境，按迁移器实际连接的 `SELECT DATABASE()` 核对库名。`LIFEWOOD_MIGRATION_TEST_MYSQL_URL` 仅供测试套件建独立库，迁移器使用 `MYSQL_*` 和 `LIFEWOOD_ENV_FILE`。首次与故障恢复使用同一入口，预期最后输出 `Verified schema migration 0012`，对已完成的 0012 再运行时仅核验既有账本与结构。

  预期两套 MySQL 用例均真实运行，`fail 0`。运行时由测试创建独立库，不指向业务库。升级顺序为备份并停旧写入 → 验证 0011 → 执行及续跑 0012 → 查未处理数为 0、记录待确认 ID 数量 → 再启用新版只读显示。出现数据异常可向前续跑；需要恢复业务数据时采用该次迁移前的备份，不能用全表默认画幅反写。
- [x] **不提交，记录变更文件。** `git status --short`，按文件图第 4 行记录。

## 任务 5　首次交接一律带视频并在建项事务内登记来源

**Files:** `db/deseret-integration.ts:284,328–340`、`db/backend.ts:2099–2193,8722,8900`、新 `tests/deseret-handoff-video.test.ts`。现有 `runtimeDeseretIntegrationService` 独自提供 `runWorkflowAction` 第五个函数参数 `projectCreated`；HTTP workflow 路由最多传四个参数。

- [x] **5.1 建立可运行的首次交接用例。** 使用仓库已有的 `tests/support/contract-database.ts`，它根据生产 schema contract 创建完整内存表。参考 `tests/deseret-handover-file-access.test.ts` 使用 `t.mock.getter` 注入 DB。每个 case 建独立 DB，在测试结束时恢复 mock。下面的建项回调调用真实服务入口，测试捕获显式的 videos，同时检验正规化、native insert 和来源登记的原子性。

```ts
const db = contractDatabase();
t.mock.getter(env,"DB",() => db as unknown as typeof env.DB);
t.after(() => db.sqlite.close());
const LEAD = "lead@example.test", SALES = "sales@example.test";
for (const [email,access] of [[LEAD,"project"],[SALES,"client"]]) {
  db.insert("accounts",{id:email,email,name:access,status:"active",access_group:access,must_change_password:0});
}
db.insert("clients",{id:"client",name:"Test Client",owner_email:SALES,status:"Active"});
const received: Record<string,string>[] = [];
const service = createDeseretIntegrationService({
  db, config:{enabled:true,peerBaseUrl:"https://publisher.invalid/",allowLoopbackHttp:false,
    incomingKeyId:"in",incomingSecret:"unused",outgoingKeyId:"out",outgoingSecret:"unused",
    clientId:"client",intakeOwnerEmail:LEAD,intakeDueDays:14},
  createNativeProject:(payload,commit) => {
    received.push(payload);
    return runWorkflowAction(LEAD,"project.create",payload,undefined,commit);
  },
  projectContext:(email,id,write) => deseretProjectContext(email,id,write ? "projects.manage" : undefined),
  serviceProjectContext:deseretServiceProjectContext,nativeFiles:nativeIntegrationFiles,
  verifyNativeFiles:async () => {}
});
```

  从 `tests/support/deseret-harness.ts` 导入 `EXTERNAL`（合成外部项目 ID）。建立测试函数 `handoffCase(version: number, format: string | null | undefined, length: string, files: HandoffMaterial[] = [])`。以 `validateIntegrationEnvelope` 构造下列 payload，经 `service.handoff(envelope, JSON.stringify(envelope))`；作换图的 tests 同时在 `cast[0].character_preview` 填所选 file ID。原始报文重放直接复用保留的 raw 字符串。合成 dueDate 用未来日期 `2099-12-31`，其余字段如下。

```ts
const fields = [
  {id:"fmt", kind:"text", binding:"project.distributionFormats"},
  {id:"len", kind:"select", binding:"book.videoDurationId"},
  {id:"cast", kind:"repeat", binding:"creative.characters",
    fields:[{id:"character_preview",kind:"files",limit:1,upload:{
      purpose:"character-preview",accept:["image/png","image/jpeg","image/webp"],maxBytes:20971520
    }}]}
];
const body = {
  schemaVersion:1, type:"project.handoff", eventId:`handoff-${version}`,
  projectId:EXTERNAL, sourceRevision:`freeze-${version}`, occurredAt:"2026-11-27T00:00:00Z",
  payload:{ submissionVersion:version, project:{title:"Book trailer",languageCodes:["en-GB"],dueDate:"2099-12-31"},
    approval:{id:"approved-7",actorId:"qa-1",version,decidedAt:"2026-11-27T00:00:00Z"},
    brief:{publisherProductionLanguage:"en-GB",requirements:{definition:{groups:[{id:"book",fields}]},answers:{
      fmt:format, len:length, cast:[{_rowId:"a",character_preview:files.slice(0,1).map(f=>f.id)},{_rowId:"b",character_preview:[]}]
    }}}, files }
};
return validateIntegrationEnvelope(body); // handoffCase 的返回值
```

- [x] **5.2 运行 RED。** 对每组输入用新 harness，测试未知 `240s` 和 `custom` 的 `videos` 显式存在，长度恰为 1，名称是 `Book trailer`（不含项目引用后缀），语言 `["en-GB"]`、交期、需求摘要均保留，`durationSeconds:null`。以下 cases 也复用到补件。全套测试的 `EXTERNAL`、`LEAD` 是合成外部项目及内部测试账号，不需要线上凭据。另测无 versioned form 时读取 `brief.project.distributionFormats`，有冻结 binding 时显式空优先于旧投影的 `16:9`。

```ts
const formats = [
  ["9:16","9:16"], ["16:9","16:9"], ["1:1","1:1"], [" 3:1 ","3:1"],
  [" 1080×1350 ","1080×1350"], ["9:16, 16:9","9:16, 16:9"],
  [" 9:16, 16:9\n1080×1350 ","9:16, 16:9\n1080×1350"],
  [" \t\n",""], ["",""], [null,""], [undefined,""],
  ["W".repeat(1500),"W".repeat(1500)]
] as const;
```

  `Test-One 'tests/deseret-handoff-video.test.ts'`。基线会在未知时长缺 `videos`、自定义画幅变为 16:9 或来源列为 NULL 的断言失败。
- [x] **5.3 只对交接建项放开画幅。** 将现有 parser 的第三个参数定为 `fromDeseretHandoff = false`，其余签名不动。仅在 `action === "project.create"` 的 `parseProjectVideoInputs(payload.videos, fallback, typeof projectCreated === "function")` 传 true；所有人工创建、申请受理、同项目 `project.video.add` 用默认分支。运行时入口不从顶层或嵌套 JSON 中接收该参数。

```ts
const rawRatio = typeof video.aspectRatio === "string" ? video.aspectRatio : "";
const aspectRatio = fromDeseretHandoff
  ? rawRatio.trim()
  : ["16:9","9:16","1:1","4:5","21:9"].includes(rawRatio) ? rawRatio : "16:9";
```

- [x] **5.4 写入单条视频和不可变映射。** 在 `handoff` 提取 `const aspectRatio = producerAspectRatio(payload.brief)`。原 `createNativeProject` 的顶层 clientId、name（含 DB 引用）、dueDate、languages、priority、requirements 继续传；把按时长存在性展开的条件替换为下列必传键。使用 parser 生成的原生字段建视频，空时长持久化 SQL NULL。在 commit 回调断言 `input.videoIds.length === 1`，不满足则抛错使整批回滚。给首次 INSERT 的列列表与绑定同时加 `imported_video_ids,pending_aspect_video_ids` 的 `JSON.stringify(input.videoIds),"[]"`。沿用同事务的 history、inbox、outbox、material tasks 和 audit。

```ts
videos: JSON.stringify([{ name:nativeTitle, brief:requirements, languages:project.languageCodes,
  dueDate:due, aspectRatio, durationSeconds:durationSeconds ?? null }])
```

- [x] **5.5 运行 GREEN 与伪造回归。** `Test-One 'tests/deseret-handoff-video.test.ts'`。断言入库后的 `[name,aspect_ratio,duration_seconds,due_date]`、task.language_code、link.imported_video_ids；分别用 `60s/180s/120s/custom/240s` 得 60/180/120/NULL/NULL。给人工 payload 和 videos[0] 均注入 `fromDeseretHandoff:true`、`source_system:"deseret_book"`、`imported_video_ids:["A"]`；用 `runWorkflowAction(LEAD,"project.create",payload)` 和已导入项目上的 `runWorkflowAction(LEAD,"project.video.add",payload)` 各走一次，确认实际默认 parser 仍把 3:1、空值归为 16:9，4:5 与 21:9 保留。回调或写 history 中途报错，预期项目、视频、映射、回执同时回滚。
- [x] **不提交，记录变更文件。** `git status --short`，记录建项和测试变更。

## 任务 6　补件只同步导入视频，并验证附件换版与重放

**Files:** `db/deseret-integration.ts:289–316`，`tests/deseret-handoff-video.test.ts`。继续使用版本校验、语言一致性检查和 link.revision guard。

- [x] **6.1 写失败测试。** 在每个 `formats` 用例中先发送有意不同的首值，请求 `service.command(LEAD, projectId, {action:"intake.requestSupplement",requestId:"ask-2",expectedRevision:(await service.workspace(LEAD,projectId)).revision,payload:{note:"Update the format"}})`（projectId 取首次回执的 aigcProjectId） 后交接第二版，捕获视频 revision 前后值。加入同项目手加 B 且同语言的第二项任务：B 必须同时出现在 native_video_ids 中，但 imported_video_ids 仍只有 A。覆盖如下实际 DB 结果。

| 场景 | A（首映射） | B（手加） |
|---|---|---|
| 单视频 60s→180s，画幅也变 | 两字段更新，revision 恰 +1 | 无 |
| 单视频 180s→custom，随后无时长 binding 的补件 | 首次清为 SQL NULL，之后保留原时长；画幅按各次表单 | 无 |
| 多视频，补件改画幅且传新时长 | 只同步 A 画幅，保留时长；同值再补件 revision 不变 | 值和 revision 均不变 |
| A 已删除，只剩 B，或 imported=[]、pending 只有疑似 B | 不推断替身 | 保留原值 |
| 身份确证且 A 曾在 pending；收到本次有效格式 | 更新画幅，在同批中清掉 A 的 pending，纯状态转换使旧编辑失效 | 不动 |
| 人工编辑与补件交错 | 已变化的预期版本返回冲突，重读后才处理；不会覆盖另一方已保存的名称/时长 | 不动 |

- [x] **6.2 运行 RED。** `Test-One 'tests/deseret-handoff-video.test.ts'`。现状仅在唯一任务视频上写时长，从不更新画幅及其 revision。
- [x] **6.3 用 ID 定向更新。** 从现有 link 的服务端 `imported_video_ids` 解析数组；只有恰好一个有效 ID 时以 `project_id=? AND id=?` 查项目视频。任务列表仍按原逻辑刷新 `native_video_ids/native_task_ids` 用于工作流。读取实际项目视频数，保留 WP4 的多视频时长保护。计算新值并在现有 guardedMutation 内写入；语句绑定次序如下。

```ts
const syncDuration = projectVideoCount === 1 && videoIds.length === 1 &&
  videoIds[0] === imported.id && producerBoundValue(payload.brief,"book.videoDurationId") !== undefined;
const duration = syncDuration ? durationSeconds ?? null : imported.duration_seconds;
const changed = imported.aspect_ratio !== aspectRatio || imported.duration_seconds !== duration;
const resolving = pendingIds.includes(String(imported.id));
if (changed || resolving) {
  videoStatements.push(db.prepare(`UPDATE project_videos SET aspect_ratio=?,duration_seconds=?,
    revision=revision+1,updated_at=? WHERE project_id=? AND id=? AND revision=?`)
    .bind(aspectRatio, duration, at, existing.id, imported.id, imported.revision));
}
```

  上例在有实际 imported 行且冻结画幅符合约定时执行。用 `const boundAspect = producerBoundValue(payload.brief,"project.distributionFormats")` 判断本次权威值：字符串或缺省/null 合约可同步；不支持的复合类型保留原画幅和 pending，已给出的合法时长仍按上面的规则同步。若仅有无效画幅，不产生画幅变化。将已校准的 ID 从 pending 列在同一个 link UPDATE 中移除。不要在补件改写 imported_video_ids；没有目标行则跳过对视频的写入。guard 中除 link.revision、context.access 外，对读取到的目标视频加 `EXISTS(SELECT 1 FROM project_videos WHERE id=? AND project_id=? AND revision=?)`，对用于时长判定的项目视频数加 `(SELECT COUNT(*) FROM project_videos WHERE project_id=?)=?`。让过时读返回 409 且整批回滚。用 JS 原字符串严格比较，保留中间空白、大写、乘号和换行。保留同一事务内的 projects、language_projects、历史、回执和任务迁移。
- [x] **6.4 验证附件版本和重放。** 用任务 5 的测试工厂，将第一版 ID A 指向已登记的 `native-old`，第二版 ID B 指向新任务。把首版 read access 准备在 task-1，检查 `(await service.workspace(QC,projectId)).materialManifest` 只列 B，新回执未就绪时无 nativeVersionId；登记后只发 B 的可读版本。在本测试的 contractDatabase 中用实际 projectId、source_revision、file_id 查素材任务 id；参照 `tests/support/deseret-harness.ts` 的 `transferReady` 准备 `project_files`、逻辑文件、版本、storage object 和 `sender='native-material'` 的已完成回执。使用真实的 `02` 目录和交接建出的语言任务，将该任务 reviewer_email 指派给有效 quality 账号。回执 ID 算法见 `workspace` 内的 `materialReceipt`，输入为实际素材任务 ID 与语言任务 ID。旧原生文件通过 `nativeIntegrationFiles(context, ["native-old"], {incomingMaterials:true})` 对获指派 QC 可读，对其他任务或项目账号不可读。relay 对旧版另用任务 1 的授权测试和任务 8 跨端验证。
- [x] **6.5 锁定入站信封。** 先保存同事件同报文的回执对象、link、history 条数、视频 revision、物料任务与 outbox 条数；重放后逐项相等。新 eventId 投旧版 → `DESERET_SOURCE_CONFLICT/409`；同 eventId 换合法报文 → `DESERET_REPLAY_CONFLICT/409`；多传同人的未选文件、引用与 manifest 不同、同 ID 两个版本 → `DESERET_BRIEF_FILES_MISMATCH/422`。用父项目及副本的不同 ID 做 fixture，只有自己的选中资产可入该包。AIGC 能验证 ID 集一致，资产是否真正属于副本需 Deseret 或联测证明。对于两个并发的相同补件，采用首次建项已有的“失败后重查同 ID 原回执”语义包住补件分支（含版本判断）；仅命中相同 hash 才返回旧回执，否则保留原冲突。在本测试复用 `tests/support/deseret-harness.ts` 的 `holdFirst(prefix)` 实现，把目标设为这个 contractDatabase 的 `db.prepare`，在第一次 link 读后让另一次先提交，检查只写一次。

```ts
const raw = JSON.stringify(envelope);
const accepted = await service.handoff(envelope, raw);
assert.deepEqual(await service.handoff(envelope, raw), accepted);
await assert.rejects(service.handoff(envelope, raw + " "), {code:"DESERET_REPLAY_CONFLICT",status:409});
```

- [x] **6.6 运行 GREEN。** `Test-One 'tests/deseret-handoff-video.test.ts'`、`Test-One 'tests/deseret-qc-material-read.test.ts'`、`Test-One 'tests/deseret-material-reuse.test.ts'`。预期全部 `fail 0`；同值重放零副作用，未授权账号拿不到原生版本。
- [x] **不提交，记录变更文件。** `git status --short`，按文件图第 5–6 行记录。

## 任务 7　服务器按视频识别来源，人工编辑只拒绝实际改画幅

**Files:** `db/deseret-video-aspect.ts`、`db/backend.ts:2601–2625,8933–8957`、`tests/deseret-video-edit.test.ts`。来自平台注册数据的项目级 `source_system` 只承担原有项目工作流用途。

- [x] **7.1 写来源与写入边界的 RED。** 新测试用任务 5 的 `contractDatabase()` 与 PM/sales 账号注入，准备同一项目的 A、B、C，link 的 imported=[A]、pending=[C]、native=[A,B,C]；另一个项目放无关联 D。通过生产使用的来源判定与改值函数断言：

```ts
const link = {imported_video_ids:'["A"]',pending_aspect_video_ids:'["C"]'};
assert.equal(videoAspectSource("A",link), "deseret");
assert.equal(videoAspectSource("B",link), "manual");
assert.equal(videoAspectSource("C",link), "pending");
const awaiting = {imported_video_ids:'["A"]',pending_aspect_video_ids:'["A"]'};
assert.equal(videoAspectSource("A",awaiting), "deseret_pending");
assert.throws(() => editedVideoAspect({aspectRatio:"9:16"},"16:9","deseret_pending"),
  {code:"DESERET_ASPECT_READ_ONLY",status:409});
assert.equal(videoAspectSource("D",null), "manual");
for (const stored of ["", "1080×1350", "9:16, 16:9\n3:1"]) {
  assert.equal(editedVideoAspect({}, stored, "deseret"), stored);
  assert.equal(editedVideoAspect({aspectRatio:stored}, stored, "deseret"), stored);
  assert.throws(() => editedVideoAspect({aspectRatio:"1:1"}, stored, "deseret"),
    {code:"DESERET_ASPECT_READ_ONLY",status:409});
}
```

  用 `db.insert("projects",{id:"P",client_id:"client",name:"Project",project_owner_email:LEAD,status:"待分配"})` 建项目，视频 A 初始化为空时长、空画幅、revision 5。按生产 schema 写入带 source 列的 link，使用真实 `runWorkflowAction(LEAD,"project.video.update",{videoId:"A",expectedRevision:"5",name:"Renamed"})`。期望成功后查到 `{name:"Renamed",aspect_ratio:"",duration_seconds:null,revision:6}`。再以 6 调用同一入口改画幅时断言拒绝，审计行数和视频行相等。这条用例与 helper 断言一起运行。

  同时覆盖已保存 16:9 时显式传空串、实际修改中间空白、伪造 `aspect_source`、多余 payload.videos、不存在或无权限的视频、陈旧 revision。以可访问同项目的负责人保存仅含 `videoId,expectedRevision,name` 的请求：时长 NULL 的交接视频保存成功、时长仍为 NULL，已有时长和画幅也保留；另传合法时长可改，改成 0、7201 或清空已填时长被拒。原生视频手工更新仍只接受 16:9、9:16、1:1，手工新建仍保留五项及原默认。改值被拒时整个业务更新及审计都不发生。
- [x] **7.2 运行 RED。** `Test-One 'tests/deseret-video-edit.test.ts'`。基线仅有项目级来源，并会在原值为自定义、只改名或时长为空时抛出通用校验错误。
- [x] **7.3 统一判定并只公开枚举。** 在新模块中导出下列函数。构建平台数据时对授权及角色过滤后的 projectVideos 收集去重后的 project_id，一次查询这些 link 的 id 和两个来源列，按项目建立 Map。返回的每条原生视频新增 `aspect_source:videoAspectSource(String(video.id), link)`。手动编辑在服务端用 `target.project_id` 单独查同样两列，并使用同一函数；不采信前端的枚举或集合。NULL 仅允许在尚未启用新读写的迁移窗口内；已经登记的列若损坏，返回待确认并保留当前值。

```ts
import { PublicError } from "../lib/security-controls";
type Link = {imported_video_ids:unknown; pending_aspect_video_ids:unknown};
export type AspectSource = "deseret" | "deseret_pending" | "manual" | "pending";
export function videoAspectSource(id:string, link:Link | null | undefined): AspectSource {
  if (!link) return "manual";
  try {
    const imported: unknown = JSON.parse(String(link.imported_video_ids));
    const pending: unknown = JSON.parse(String(link.pending_aspect_video_ids));
    if (!Array.isArray(imported) || !Array.isArray(pending) ||
        ![...imported,...pending].every(value => typeof value === "string")) return "pending";
    if (pending.includes(id)) return imported.includes(id) ? "deseret_pending" : "pending";
    return imported.includes(id) ? "deseret" : "manual";
  } catch { return "pending"; }
}
export function editedVideoAspect(payload:Record<string,string>, stored:string, source:AspectSource):string {
  const supplied = Object.hasOwn(payload,"aspectRatio");
  if (source === "deseret" || source === "deseret_pending") {
    if (supplied && payload.aspectRatio !== stored)
      throw new PublicError("The aspect ratio is managed by Deseret.",409,"DESERET_ASPECT_READ_ONLY");
    return stored;
  }
  if (source === "pending" && (!supplied || payload.aspectRatio === stored)) return stored;
  if (!["16:9","9:16","1:1"].includes(payload.aspectRatio))
    throw new PublicError("Choose a valid duration and aspect ratio.");
  return payload.aspectRatio;
}
```

- [x] **7.4 改正常写入口。** 在 `project.video.update` 的 isVideo 分支调用 `editedVideoAspect(payload,String(target.aspect_ratio),source)`。已确认或待确认的记录，如果没有传时长则用 `target.duration_seconds`；显式传空只在原来为 NULL 时视为回传原值。原值回传例外仅作用于这些来源的保存操作。身份已确证而旧画幅待确认（deseret_pending）的记录仍由 Deseret 补件改值，不给人工改值权限，当前值不显示为已校准。只有来源也未确认的 pending 才保留原生白名单。手工视频执行原校验，导入视频的显式变更仍须 1..7200 的整数。保持名称校验、重名检查、授权、项目关闭状态、expectedRevision 和审计。guard 里的 video.revision 防止丢更新，同时用 link 的 ID 集合快照作条件，防止来源刚转为只读而旧请求仍按人工规则写入；有 link 用两个非 NULL 序列化数组的原值匹配，无 link 用 NOT EXISTS。部署期互斥旧写入，正常运行由 `guardedMutation` 原子提交。仅单改名时原始画幅不经过 trim 或手动白名单。

```ts
const retained = source !== "manual" && (
  !Object.hasOwn(payload,"durationSeconds") ||
  (payload.durationSeconds === "" && target.duration_seconds == null) ||
  (target.duration_seconds != null && payload.durationSeconds === String(target.duration_seconds))
);
const duration = retained
  ? target.duration_seconds == null ? null : Number(target.duration_seconds)
  : Number(payload.durationSeconds);
if (!retained && (!Number.isInteger(duration) || duration === null || duration < 1 || duration > 7200))
  throw new PublicError("Choose a valid duration and aspect ratio.");
```

- [x] **7.5 运行 GREEN 并经真实 API 验证。** `Test-One 'tests/deseret-video-edit.test.ts'`。在联测测试账户已登录的同源页面，DevTools Network 复制一次真实改名请求的 URL、方法和认证上下文；每次成功后刷新 `/api/platform` 取该视频的新 revision，再分别发省略、回传原值、实际改动、随后同项目原生视频的有效/无效改值。对 `/api/workflow` 的请求 body 均为 `{action:"project.video.update",payload:{videoId,expectedRevision,name}}`，按场景追加 `aspectRatio`、手工时长等。预期前两次成功，实际改动 HTTP 409（错误码 DESERET_ASPECT_READ_ONLY），手工非法画幅被拒；只改名的有效请求刷新后仍是原画幅。确认 API 的 `videos` 中只有逐行枚举，没有两个内部 ID 列。交付记录区分内存测试和真实 API 结果。
- [x] **不提交，记录变更文件。** `git status --short`，按文件图第 7 行记录。

## 任务 8　双语显示、窄屏、全套回归及跨端验收

**Files:** 文件图第 8 行。定位 `ProjectConfig` 及 PM 视频卡片，Workbench 的 `VideoPlanEditor`、AI deliverable 元信息、原生项目的视频分组头和 `localizedError`，以及冻结表单的 `producerBriefSections`。两个 CSS 文件已被 `app/layout.tsx` 引入。

- [x] **8.1 写 DOM RED。** 新增 `tests/deseret-video-aspect-render.test.ts`，采用 `tests/deseret-scene-without-script-render.test.ts` 的 tsx-load/jsdom/React act 和 dialog stub，经真实 PM 组件点“编辑视频 / Edit video”。向 `platform.videos` 分别填确认导入、待确认和同项目手工视频；以中英文分别渲染下面的组合，检查可访问控件、可见文本以及调用 mutate 的实际载荷。

| 输入/操作 | 可见结果与请求断言 |
|---|---|
| 已确认，画幅为空且时长 NULL，改名保存 | “未指定 / Not specified”“来源：Deseret / Source: Deseret”，无画幅下拉框，时长输入可空，保存参数中没有 aspectRatio 或嵌套 videos |
| 已确认，画幅为多行长文本 | textContent 保留内部换行和连续字符，不省略；卡片、详情、编辑窗口相同 |
| A 已证实由 Deseret 创建但画幅待确认 | 显示来源及“画幅待确认 / Aspect ratio pending confirmation”，无人工修改框；有效补件可纠偏。 |
| C 来源待确认 | 显示存量原值与“待确认 / Pending confirmation”；可保存原值且不会因打开表单选中默认值 |
| B 或新视频 | 人工下拉可用，手工新建界面按入口保留原有选项、默认和校验 |
| 项目请求 AI 交付摘要只有空画幅 | 显示“未指定 / Not specified”，没有伪造的 Deseret 来源 |
| 客户表单可见画幅字段为空、有换行或含 HTML 文本 | 空值显式显示；原文作为 React 文本（没有新增元素），条件隐藏字段不凭空绘制 |

```ts
const longValue = "9:16, 16:9\n1080×1350 " + "W".repeat(240);
assert.equal(container.querySelector(".video-aspect-value")?.textContent, longValue);
assert.equal(dialog.querySelector("[data-video-aspect] select"), null);
assert.equal(Object.hasOwn(savedPayload,"aspectRatio"), false);
assert.equal(Object.hasOwn(savedPayload,"videos"), false);
```

- [x] **8.2 运行 RED。** `Test-One 'tests/deseret-video-aspect-render.test.ts'`。当前 ProjectConfig 既显示白名单也把空值转回 16:9，空时长 required 会阻止提交；Workbench 列表会丢弃空画幅。
- [x] **8.3 实现共享显示。** 在 `app/VideoAspect.tsx` 导出 `VideoAspect`。用现有 locale 的 `"zh"|"en"`；source 可选，AI 摘要只传 value。所有读取处使用同一部件，来源标签和画幅值分开，以便屏幕阅读和测试。任意文本交给 React 转义。

```tsx
export function VideoAspect({value,source,locale}:{
  value:unknown; source?:unknown; locale:"zh"|"en"
}) {
  const zh = locale === "zh";
  const text = typeof value === "string" && value.trim() ? value : (zh ? "未指定" : "Not specified");
  return <span className="video-aspect">
    <span className="video-aspect-value">{text}</span>
    {(source === "deseret" || source === "deseret_pending") && <small>{zh ? "来源：Deseret" : "Source: Deseret"}</small>}
    {source === "deseret_pending" && <small>{zh ? "画幅待确认" : "Aspect ratio pending confirmation"}</small>}
    {source === "pending" && <small>{zh ? "待确认" : "Pending confirmation"}</small>}
  </span>;
}
```

  在 `ProjectManagementWorkspace.tsx:371,389,399,405`，编辑初值改 `video ? str(video.aspect_ratio) : "16:9"`。deseret 与 deseret_pending 均以文本显示，后者额外显示画幅待确认，纠偏入口为有效的新补件。原生新建给原选择框；pending 显示带标记的原值和手工白名单，若原值非这三项，保留对应原值 option（含空值的双语标签），不将其作为可任选的新比例。更新/新增分开构建 payload：更新只带已编辑字段及接口必需数据，manual 更新传既有的 ratio、duration；deseret 与 deseret_pending 更新均省略 ratio，原为 NULL 且未填时也省略 duration。pending 不主动改画幅就省略；pending 输入时长规则同任务 7。添加视频继续带单条 JSON 规划。在 `[data-video-aspect]` 容器中使用可读输出或与标签关联的 select；时长 `required` 依当前值和来源决定。
- [x] **8.4 接入其余显示点。** `WorkbenchClient.tsx:6243` 的 AI 摘要用无来源的部件，`:10896` 将画幅从 `.filter(Boolean).join(" · ")` 中取出，另渲染 `VideoAspect`，继续显示时长和交期。`:4794` 属于人工制定规划/新增的编辑器，保持五个选项；对于编辑已存项目请求规划的回显，核查 `requestVideoPlans`、`analysisVideoPlans` 内两个 `s(item.aspectRatio) || "16:9"` 只在手工新草稿默认，不用它们格式化已导入视频的展示值。已有 API 错误英文在 `localizedError` mappings 增加 `["the aspect ratio is managed by deseret", "画幅由 Deseret 管理。"]`。可见冻结表单字段 `binding === "project.distributionFormats"` 的空值在现有 blank 分支显示“未指定 / Not specified”，独立保留 required 缺项标志；对已公布的非空字符串展示原答。无该字段的版本化表单沿用其定义，summary 与详情使用同一投影。
- [x] **8.5 加入换行样式，运行 GREEN。** 画幅所在行及父 flex/grid 子项允许收缩；`deseret-production.css` 使 brief 的值、说明和预览长文件名可断行。核对如下规则在最终 CSS 中的优先级，尤其是 PM 卡头和详情首个 div。

```css
.video-aspect, .video-aspect-value { min-inline-size: 0; max-inline-size: 100%; }
.video-aspect-value { white-space: pre-wrap; overflow-wrap: anywhere; }
.video-aspect > small { display: block; overflow-wrap: anywhere; }
.pm-workspace .pm-video > header > div:first-child,
.project-video-task-heading > div:first-child { min-inline-size: 0; max-inline-size: 100%; }
.deseret-production-script, .brief-file-name { overflow-wrap: anywhere; }
```

  `Test-One 'tests/deseret-video-aspect-render.test.ts'`、`Test-One 'tests/deseret-preview-render.test.ts'`、`Test-One 'tests/deseret-producer-brief.test.ts'`，预期两种语言、保留换行、人工新增和已有 7 项回归全部通过。
- [ ] **8.6 在真实浏览器检查布局。** 使用已迁完的一次性测试环境、已指派的 PM 和制作人员账号，在项目“视频与语言版本 / Videos & languages”页、编辑弹窗、项目详情、交接资料及 AI 摘要各看一次。PM 入口用项目详情的 `projectTab=tasks`，取得项目 ID 用成功交接回执中的 aigcProjectId。Chrome 设成 320×640、375×812、1280×800，中文与英文各做一遍。用 8.1 的连续 240 字符、多值换行、长人物说明、长附件名和空值。下列控制台检查在各可见页面/弹窗分别执行；人工确认原文完整、显式换行、尾字可见、按钮无覆盖、键盘可到保存或下载。jsdom 的尺寸不能作为浏览器验收。

```js
const visible = [...document.querySelectorAll(".video-aspect-value")].filter(e => e.getClientRects().length);
console.table(visible.map(e => ({
  value:e.textContent, whiteSpace:getComputedStyle(e).whiteSpace,
  inside:[...e.getClientRects()].every(r => r.left >= -1 && r.right <= innerWidth + 1)
})));
console.assert(document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
```

  有画幅的页面至少一条记录，whiteSpace=pre-wrap、inside=true，页面不额外横向滚动；现成表格自身的滚动容器仍可操作。分别以 PM、制作和已指派 QC 核对当前人员附件与权限提示；用 Network 查看 API 响应，检查旧 URL/signature 的专属测试标记均已消失。
- [x] **8.7 全套验收。** 先运行 package.json 对应的完整命令和非增量类型检查，避免改写现有 tsconfig.tsbuildinfo。全套针对本地已有依赖执行。测试预期 `fail 0`。类型检查在依赖齐备的环境预期退出 0；若使用本工作区固定依赖，预期只有前文列出的 8 条既有诊断，报告为“全仓类型检查受既有备份服务依赖阻塞，新增诊断 0”。单独列出跳过的 MySQL/浏览器/跨端项及原因。

```powershell
& $node24 @testArgs 'tests/**/*.test.ts'
& $node24 '.\node_modules\typescript\bin\tsc' --noEmit --incremental false
git diff --check
git status --short
```

  若测试运行器本身因 Windows `spawn EPERM` 无法派生，而非断言失败，逐个文件使用独立 Node 24 进程重跑相同集合，每次在该进程内禁用 test runner 的二次派生。类型检查另行验证，每个文件须真正产生测试结果：

```powershell
$testFiles = @(Get-ChildItem -LiteralPath tests -Filter '*.test.ts' -File -Recurse | Sort-Object FullName)
$failedFiles = @(foreach ($testFile in $testFiles) {
  & $node24 @testArgs --test-isolation=none $testFile.FullName | Out-Host
  if ($LASTEXITCODE -ne 0) { $testFile.FullName }
})
if ($failedFiles.Count) { throw ("Failed test files: " + ($failedFiles -join ', ')) }
Write-Output ("Passed test files: " + $testFiles.Count)
```

- [ ] **8.8 双端联测。** Claude 提供 Deseret 侧已实现的受控作者项目及其副本和对应冻结版本。用两个人物（一有图、一无图）、同一人物生成两次只选后一张、2000 字人物描述、历史明文签名各走一次。在节点一选图、节点二交接，确认 UAT 共用预览存储；上线前由运维核对生产共享卷。Deseret 出版社 QA 按冻结 manifest 能见对应图片；已选但素材无效由 Deseret 提示具体人物、停止发送。核对副本文件 ID 和 key 归属、未选资产不进 manifest，Notes 两端可读。完成 v1 原生登记 → 申请补件 → v2 换图，现场验证 relay 向 Deseret 请求旧授权被拒、新授权成功；AIGC 已登记旧文件仍由原生任务权限控制。对照 `project.handoff` 与回执哈希，分别验证原报文重放、新事件旧版本、同事件改报文。记录测试项目别名、版本、结果及失败步骤，勿附真实签名、访问 URL 或生产正文。
- [x] **不提交，记录变更文件。** `git status --short` 及 `git diff --stat`，同时列出未跟踪测试文件；将测试命令、结果和外部尚未验证项交还主办方。

## Plan Review · 阶段 A 自审

**Status:** Approved（Codex 按 `plan-document-reviewer-prompt.md` 自审）。

| 审阅项 | 核对结果 |
|---|---|
| 完整性 | D2、WP3.1/4 在任务 1、6、8；WP3.2 保留既有 7 测中的退役字段和必填回归；WP3.3 在任务 2，同时覆盖 API 当前值、历史重复存储及原文字节。 |
| 需求一致性 | WP4.1 保留现有解析，WP4.2 与 WP5.1/2 在任务 5；WP5.3 在任务 6，WP5.4 在任务 7–8，WP5.5 在任务 3–4，WP5.6 在任务 8。跨端专属验收已明确在 8.8。 |
| 任务拆分 | 先确保读投影、schema 与数据校准可单独验证，再启用首次来源、补件和编辑限制。任务 3、4 须作为一次完整升级发布。 |
| 可执行性 | 已将首次交接、补件的测试修正为真实原生入口支持的语言及冻结语言字段，补齐项目请求修订中的内嵌 brief、故障恢复、NULL 时长单改名以及逐文件运行方式。已核对两处第一步文件的 SHA-256 与阶段开始时一致。 |

**Issues:** 自审发现的问题已在相应任务中修正。上述通过状态指计划本身。MySQL 迁移、浏览器布局、跨端联测属于实施验收。

## 阶段 B 实施验收

指定 Node v24.22.1，基线 `0f60029b025c9d9b37c5a9de5b675bdd8e4c0d0c`。交付为当前工作区的本地变更。下表中的文件名配合本文开头的 `Test-One` 命令使用。原始输出保存在仓内 `.verification-stage-b/`。

| 任务 | 本地验收记录 |
|---|---|
| 1 | 原有 7 项通过。人物附件、媒体、worker 和 QC 四个测试文件分别通过 10、6、10、10 项。真实夹具与交接源文件 SHA-256 一致，入站验证覆盖已选/未选、purpose、256/257 件及清单与答案的精确匹配。 |
| 2 | `deseret-brief-projection.test.ts` 4/4。当前三角色、历史读投影、请求及修订的嵌套 brief、损坏历史记录和冻结原文字节均有断言。 |
| 3 | schema/archives/0011/relay 在引入列时分别 1/1、4/4、8/8、24/24。0012 仅新增两个 nullable LONGTEXT 来源列。 |
| 4 | MySQL 8.4.9 下 `deseret-video-migration.test.ts` 8/8，`deseret-publisher-status-migration.test.ts` 8/8。含 5 个实际建库场景；未完成迁移、项目内回滚与账本前中断均经验证。 |
| 5 | `deseret-handoff-video.test.ts` 首次建项阶段 16/16；之后又用真实夹具创建 en-US 原生任务。覆盖画幅原文、空时长、手工默认及建项原子性。 |
| 6 | 同一交接测试文件最终 45/45，QC 10/10，附件复用 7/7。补件、并发重放、旧图权限通过。另在 MySQL 中实测补件与同视频新增语言交错，返回 409，核对 9 张表，过期补件没有业务写入。 |
| 7 | `deseret-video-edit.test.ts` 5/5。实际 MySQL + 本机 HTTP 登录中间件与路由覆盖 5 种编辑和 6 次平台刷新，状态依次 200、200、409、200、400。测试记录见 `task6-race-mysql-http.log`。 |
| 8 | 中英文真实 PM 组件交互、冻结表单、画幅展示与 CSS 断言 7/7。全套 36 个独立 Node 进程，共 381/381，失败 0，跳过 0。单次 package 测试命令派生子进程时报 `spawn EPERM`，依计划逐文件重跑。 |

**全仓检查。** `eslint . --ignore-pattern dist --ignore-pattern .next` 退出 1，2 个已有未使用变量，0 个警告。文件 `db/production-workspace.ts:241`、`tests/direct-upload-versioned-storage.test.ts:422` 与 HEAD 的 blob 相同。`tsc --noEmit --incremental false` 退出 2，均在备份服务的 `server.ts`，TS2307 一条、TS7006 七条，与阶段 A 对应的位置完全相同。`git diff --check` 退出 0。见 `test-counts.log`、`full-package.log`、`full-isolated.log`、`lint.log`、`typecheck.log`、`provenance.log`。

**补充实现。** 损坏的来源数组只允许保留画幅原值；获准补件提交时重验有效语言任务的数量及 ID、视频、语言映射。两项均有独立 RED/GREEN。为在受控连接上测试原有锁和迁移账本，正式 CLI 和测试共用同一个 `runMigrations(connection)`。手工编辑的 HTTP 验收通过正式登录 cookie 和路由，在一次性本机环境运行。

**待签收 8.6。** 无头 Chrome 在沙箱启动时报告 Windows Mojo 拒绝访问，桌面 Chrome 自动控制未获授权。浏览器夹具已验证 13 个本地资源响应 HTTP 200，提供 3 种视口 × 2 种语言 × 5 个场景。PM/制作 QA 仍需在 Chrome 检查实际布局、末字、控件遮挡、键盘和下载；同时核验登录后的 PM/制作/QC 页面。可从本仓根目录运行下列命令，在本机 Chrome 打开其打印的环回地址；结果文件创建于 `.verification-stage-b/t8-chrome-*.log`。该夹具呈现组件和展示片段，联测账户页面另行签收。

```powershell
& 'E:\Tools\GeminiCLI\node.exe' --experimental-transform-types --disable-warning=ExperimentalWarning --import ./tests/support/register.mjs output/deseret-layout-probe/server.mjs
```

**待签收 8.8。** 本次获得真实冻结 payload 和本机测试库。Claude/Deseret QA 提供受控作者项目与副本，AIGC 制作/QC 联验选图、Notes、出版社 QA 可见性、长描述、失效素材和换图后的新旧 relay 授权；运维核对节点间共享卷并在生产部署前确认挂载。AIGC 已在本地核验回执、重放及历史原生文件任务权限。

**上线及回退。** 备份目标库并验证可恢复，暂停旧服务交接、后台写入与人工编辑，核对目标库名和 0011 的结构及账本。执行本文 4.6 的正式迁移入口，0012 在同一次受锁运行内依次完成 DDL、逐项目校准、未处理计数检查、结构与触发器复核、账本完成标记。确认未处理数为 0、记录待确认 ID 数量，再切换新版及恢复写入。中断后保持停写，用相同入口续跑。业务数据异常且需要回退时，停写、恢复迁移前的备份和匹配应用版本，再开放写入；禁止以全表重置画幅代替恢复。

## 界面跟进（2026-11-28，用户确认，未提交）

**画幅排版。** 编辑窗口中“旧视频，来源待确认”的画幅区域原顺序为“值、状态、标题、下拉框”，值显示两次。用户确认后改为“标题、下拉框、状态”，去掉重复的值。状态说明用 `aria-describedby` 关联到实际聚焦的组合框。保存逻辑不变。多行旧值在关闭的下拉框内保留换行。只含空白的旧值显示“未指定”，`option.value` 保留原值。

**人物排版。** 已批准制作资料中的人物原按字段顺序排成一列，名字相近的人物（例如米拉、米1、米2）难以区分。用户要求重新设计，现改为一个人物一张卡片：
- 左侧是正方形预览图，已接收时可查看大图和下载。用户指出下载按钮单独放在图片下方不美观，已改为放在图片左下角，与右下角的“查看大图”使用同一种深色半透明样式；没有图时同一位置显示“预览图待接收 / 预览图暂不可用 / 无预览图”。
- 右侧以姓名为标题，下方是角色类型、年龄、性别、物种等短标签（单行且不超过 24 个字符）。其余字段按标题在上、内容在下排列。
- 头像只取 `upload.purpose` 为 `character-preview` 的字段中的第一个文件。同一行的其他文件、其他字段中的同一张图都保留在详情里。没有选出头像文件时保留原行，所以必填缺项仍显示“本版未提供”。
- 窄屏断点测量人物列表自身的宽度，资料栏旁有工作栏时同样生效。
- 设计按 frontend-design skill 的流程，沿用 AIGC 现有的颜色和组件样式。

**审核。** Codex 只读审核三轮：第一轮“修复后合并”，提出 4 个重要问题和 1 个次要问题；第二轮确认已全部修复，并新提出 1 个重要问题和 3 个次要问题，均已修复；第三轮确认无遗留问题。每项都先写会失败的测试，确认失败后再改代码。

**证据。** 新增测试 `tests/deseret-character-cast.test.ts`（8 个），扩充 `tests/deseret-video-aspect-render.test.ts`（9 个）。全套 37 个独立 Node 24 进程，402/402 通过，0 跳过，见 `output/cast-layout-4/summary.log`（下载按钮位置调整后）。类型检查仍是备份服务的 8 条诊断；两轮改动涉及的 TypeScript 文件通过 ESLint（全仓 ESLint 仍报两处既有的未使用变量，文件未改动）；`git diff --check` 通过。Codex 第三轮复核结论为“可以合并”。截图见 `output/cast-layout/` 和 `output/cast-layout-2/`；可操作的预览页见 `output/ui-gallery/start.cmd`（http://localhost:5391/）。

## AIGC 端收口（2026-11-28，未提交）

**旧数组画幅。** 最终审核中的小项。旧的自定义表单可能把画幅存成多行记录（platform、dimensions、ratio）。原来首次交接会保存空串、显示“未指定”，也不标待确认。现在新增 `producerAspectFormat`：
- 首次交接按行保留原文，每行一条，并把该视频写入 `pending_aspect_video_ids`，显示为“来源：Deseret · 画幅待确认”，保持只读。
- 补件规则不变：遇到数组仍保留原画幅；之后送来有效的单个文本时，清除待确认标记。
- 测试覆盖多行数组、单个对象和无法识别的行，见 `tests/deseret-handoff-video.test.ts`。

**出版社附件清单的下载图标。** 8.6 检查中发现的既有缺陷：`.brief-receipts .icon-button` 的 SVG 没有尺寸，在 Chrome 中是 0×0，按钮显示成空框。已补上 1.125rem 的尺寸，并有计算样式测试。

**8.6 真实 Chrome（部分签收）。** 用本计划的 `output/deseret-layout-probe/server.mjs` 在 Chrome 158（Playwright 无头模式）中跑完 30 个组合，24/30 通过，结果在 `.verification-stage-b/t8-chrome-2026-11-28T04-14-50-809Z.log`。
- 6 个 brief 组合失败，原因相同：探针找到的长文件名，是人物卡片头像中给屏幕阅读器准备的视觉隐藏标签。同页的长描述、按钮遮挡与键盘可达、横向溢出全部通过。
- 文件名的可见位置是展开后的“出版社附件”清单。在 `output/ui-gallery` 的交互页面中，用同一个 222 字符的文件名补测了 3 种视口 × 2 种语言，6/6 通过：原文完整、尾字可见、无横向溢出，下载按钮的可访问名称包含完整文件名。
- 登录后的 PM、制作、QC 页面，以及多节点联合验收（8.8），仍需在 UAT 中签收。

**证据。** 全套 37 个文件，406/406 通过，0 跳过，见 `output/array-aspect/full/summary.log`。类型检查仍是备份服务的 8 条诊断；改动的 TypeScript 文件通过 ESLint；`git diff --check` 通过。

**第四轮审核后的修复（同日）。** Codex 第四轮结论为“修复后合并”，提出 3 个重要问题，均已修复：
1. 旧数组画幅按冻结表单的子字段及各行的 `visibleWhen` 取值；选项显示英文标签，被隐藏的子字段不再写入视频。没有子字段定义的历史格式，仍按 platform、dimensions、ratio 取值。见 `tests/deseret-producer-brief.test.ts`。
2. 和 3. 下载按钮只在图片实际显示时叠放在图片上。图片解码失败、没有缩略图（例如 TIFF）或代理传输时，按钮留在卡片内正常排版，不会脱离人物卡，也不会挡住“查看大图”。jsdom 不支持 `:has()`，单元测试检查规则作用范围和无图时的三种状态；四种状态的实际位置在 Chrome 158 中测量，结果见 `output/array-aspect/overlay-chrome.log`。

**证据。** 全套 37 个文件，409/409 通过，0 跳过，见 `output/array-aspect/full2/summary.log`。类型检查仍是备份服务的 8 条诊断；改动的 TypeScript 文件通过 ESLint；`git diff --check` 通过。

**第五轮审核后的修复（同日）。** Codex 第五轮确认第四轮的问题已修复，又提出 3 个重要问题，均已修复：
1. 没有回答的选项不再被匹配成第一个选项。缺答（undefined、null、空串、空数组）直接跳过。
2. 画幅取值复用制作资料的答案转换（`answerDisplay`）：多选按英文标签用逗号连接，是/否显示 Yes 或 No（包括 No）。制作资料页原来那段同样的逻辑也改为调用这个函数。
3. 下载按钮叠放和窄屏隐藏“查看大图”，只在图片有地址（`img[src]`）时生效。签名地址获取失败时，组件会留下一个没有 `src` 的 `<img>`，这时按钮也留在正常排版中。
   - 单元测试用正式组件的 DOM 检查：签名地址被拒绝时不命中叠放规则，签名成功时命中。
   - Chrome 158 测量了五种状态（有图、地址被拒、解码失败、TIFF、代理传输），结果见 `output/array-aspect/overlay-chrome.log`。

**证据。** 全套 37 个文件，412/412 通过，0 跳过，见 `output/array-aspect/full3/summary.log`。类型检查仍是备份服务的 8 条诊断；改动的 TypeScript 文件通过 ESLint；`git diff --check` 通过。

**第六轮审核后的修复（同日）。** Codex 第六轮确认第五轮的问题已修复：中英文 644 次完整输出比较，证明抽出共用函数后制作资料页的显示不变。它另提出 1 个重要问题：旧画幅表单含嵌套重复行时，隐藏答案、已移除的键和附件 ID 会写进视频画幅。
- 修复：画幅按字段类型处理。重复行沿冻结定义逐层判断可见性（最多两层）；附件和媒体字段跳过；其他答案继续用 `answerDisplay`。
- 测试同时检查制作资料显示的值和首次交接保存的值，两者都只有 `YouTube`。
- 次要建议已补：窄卡、签名地址被拒时，“查看大图”仍然可见（组件测试和 Chrome 测量都已覆盖）。

**证据。** 全套 37 个文件，见 `output/array-aspect/full4/summary.log`。Chrome 158 测量七种状态，结果见 `output/array-aspect/overlay-chrome.log`。

**第七轮审核后的修复（同日）。** Codex 第七轮确认第六轮的样例已修复，又提出 1 个重要问题：画幅比制作资料页多读一层重复行。画幅的递归起点改为第 1 层（格式列表本身算第一层），与制作资料页在同一层停止。测试用三层嵌套（fmt → targets → placements）检查两点：制作资料页只显示 YouTube，画幅文本也只有 YouTube。次要建议已补：Chrome 测量改用完整的 PNG，等图片解码完成后再测量。

**证据。** 全套 37 个文件，见 `output/array-aspect/full5/summary.log`。

**第八轮审核后的修复（同日）。** Codex 第八轮确认递归深度和旧格式回退正确，又提出 1 个重要问题：表单有子字段定义时，画幅会接收列表里的裸文本和单个对象，而制作资料页不显示这两种值。修复：有子字段定义时，画幅只读列表中的对象行，与制作资料页一致；没有子字段定义的旧格式仍保留每一个能读出的条目。测试同时检查页面显示和画幅文本，并检查同一份混合列表在没有子字段定义时仍保留 `9:16` 这一行。

**证据。** 全套 37 个文件，415/415 通过，0 跳过，见 `output/array-aspect/full6/summary.log`。类型检查仍是备份服务的 8 条诊断；改动的 TypeScript 文件通过 ESLint；`git diff --check` 通过。

**第九轮审核后改变做法（同日）。** Codex 第九轮完整对照后，又列出多种“画幅比制作资料页多写或漏写”的情况：顶层的多选、附件、媒体和是/否字段；行内被隐藏的字段和选项说明；多个字段绑定同一画幅；`groups` 为空时回退到旧答案；资料页清理过的旧预览文本。根因是画幅另写了一套把结构化答案转成文字的逻辑，只要和资料页有一点不一致就会出错，逐个补边界没有尽头。现改为：
- 画幅只看制作资料页实际显示的行（`producerBriefSections`，en）。资料页恰好显示一个顶层的普通文本答案时（当前 Deseret 表单），按原样保存并视为已确认；没有显示任何画幅时保存空值，也视为已确认。
- 其他所有情况（多行记录、选项、是/否、附件、嵌套行、多个字段同时显示）一律保存空值并标为“画幅待确认”，不把任何文字写进视频，原文由制作资料页完整显示。首次交接和补件使用同一个判断。
- 版本化资料（有 `requirements`）在 `groups` 为空时，资料页也不再显示旧快照里的时长、平台和画幅，与 `producerBoundValues` 的规则一致。
- 之前为旧数组画幅写的转文字逻辑（`answer`、`rowText`）已删除。`answerDisplay` 保留，资料页显示不变。
- 代价：旧格式数组的视频卡片显示“未指定 · 画幅待确认”，不再显示原文。
- 0012 回填脚本仍使用原有规则（字符串按原值，其他标为待确认），未改动。

**证据。** 全套 37 个文件，418/418 通过，0 跳过，见 `output/array-aspect/full7/summary.log`。类型检查仍是备份服务的 8 条诊断；改动的 TypeScript 文件通过 ESLint；`git diff --check` 通过。

**第十轮审核后的修复（同日）。** Codex 第十轮确认默认 9:16 主路径和没有 `requirements` 的旧简报都保持兼容，另提出 3 个重要问题，均已修复：
1. **首次交接和资料页的输入不同。** 资料页先用 `projectDeseretBrief` 清掉退役的预览文本。现在把这个纯函数移到 `lib/deseret-producer-brief.ts`（`db/deseret-brief-projection.ts` 保留再导出），`producerAspectFormat` 内部先做同样的清理。历史记录仍保存原始快照。
2. **补件状态缺一个转换。** 已确认的视频收到无法确认的补件时，保留原画幅，同时写入待确认列表。
3. **0012 回填使用旧规则。** `frozenRatio` 的历史证据校验不变，画幅判定改为调用 `producerAspectFormat`，与交接一致。回填脚本以普通 `node --experimental-strip-types` 加载正常（库文件没有 import）。已经执行过 0012 的数据库不会因重跑自动纠正，需按受影响的快照单独核对。

另外：顶层附件字段即使残留单个字符串，也不当作普通文本；首次交接的注释已更新。

**证据。** 全套 37 个文件，422/422 通过，0 跳过，见 `output/array-aspect/full8/summary.log`。类型检查仍是备份服务的 8 条诊断；改动文件通过 ESLint；`git diff --check` 通过。

**第十一轮审核后的修复（同日）。** Codex 第十一轮确认画幅的各个入口已共用同一判断，另提出 2 个重要问题，均已修复：
1. **单选字段的选项 ID 被当作普通文本。** 只有没有选项定义、且不是附件的字段才算普通文本，按原样保存并视为已确认。资料页的画幅行也改为：单选显示选项标签，不再显示内部 ID。
2. **补件转入待确认时，视频版本号没有变化。** 待确认状态无论往哪个方向变化，都会让该视频的 revision 恰好加一，补件前打开的编辑窗口因此无法保存；状态和值都相同的补件不会改变版本。

次要：首次交接的注释补上“没有可见画幅时保存空值并视为已确认”。

**已知、未改。** 负责人接单页的尺寸提示（`leadIntakeSummary.checkPlatformSizes`）仍读取第一个画幅绑定，与资料页实际显示的行可能不同。这是原有逻辑，只影响要不要提示负责人核对尺寸，不会写入视频；改动会影响已有的数组格式测试，所以这次没有改，留待后续处理。

**证据。** 全套 37 个文件，见 `output/array-aspect/full9/summary.log`。

**第十二轮审核后的修复（同日）。** Codex 第十二轮确认单选显示标签、补件版本号都已正确，另指出上一轮引入了 2 个回归，均已修复：
1. **附件字段残留单个字符串。** 原来资料页整行消失，画幅被判为“空值且已确认”，补件和 0012 会把已有画幅清空。现在附件字段的非数组答案在资料页显示“附件答案无法读取，请核对出版社资料。/ This attachment answer could not be read. Check the publisher brief.”，画幅因此为待确认；0012 保留旧值并标为待确认。这个提示适用于所有附件字段，不只是画幅。
2. **单选字段缺少选项表时，内部 ID 被当作普通文本。** 普通文本改为白名单：只有 text、multiline、textarea，或者没有声明类型、且没有选项定义的字段才算。单选、多选、radio，即使选项表缺失或为空，也一律为待确认。旧版非表单简报的字段类型默认为 text，不受影响。

测试中，旧窗口编辑被拒的断言已限定为 `{status:409}`。

**证据。** 全套 37 个文件，见 `output/array-aspect/full10/summary.log`。

**第十三轮审核后的修复（同日）。** Codex 第十三轮确认上一轮两项已修复，附件核对提示适用于所有附件字段也合适。另提出 1 个重要问题：画幅定义成重复行、答案残留字符串时，整行被丢弃，补件和 0012 会清空已有画幅。这和附件残值同属一类，现改为总规则：
- 顶层画幅字段可见、答案非空，但资料页没有显示它的行时（例如媒体字段残值），画幅为待确认，从不判为“空值且已确认”，已有画幅因此保留。
- 资料页上，重复行字段的非数组答案显示“此答案无法读取，请核对出版社资料。/ This answer could not be read. Check the publisher brief.”。
- 声明了选项数组的字段（即使是 `options: []`）都算选项字段。Deseret 在文本字段上发送的是 `choices: null`，不受影响。
- 次要：人物卡片的头像取第一个含文件的预览字段，前面无法读取的预览字段留在详情中显示核对提示。

**证据。** 全套 37 个文件，见 `output/array-aspect/full11/summary.log`。

**第十四轮审核后的修复（同日）。** Codex 第十四轮确认重复行、头像、默认 Deseret 表单（multiline、`choices:null`）、隐藏字段和互斥绑定都通过，另提出 2 个重要问题，均已修复：
1. 没有 `requirements` 的旧简报，画幅为 `[null]` 或 `[""]` 时，资料页没有显示行，原来会被判为“空值且已确认”。现在原始答案非空但没有显示行时，判为待确认；真正的空数组 `[]` 仍为空值且已确认。补件和 0012 因此保留已有画幅。
2. 读取答案改为只读答案对象自身的属性（`own`）。可见性判断、行显示、绑定取值和总规则都改用它，避免 `constructor` 这类字段 ID 读到原型上的值。

**证据。** 全套 37 个文件，见 `output/array-aspect/full12/summary.log`。0012 回填脚本以普通 node 加载正常。

**第十五轮审核：可以合并（同日）。** Codex 第十五轮确认第十四轮的两项都已修复，结论为“可以合并”，没有严重或重要问题。按它的次要建议，人物姓名读取和预览投影遍历重复行这两处，也改为只读答案自身的属性（`own`），库文件中已没有直接用下标读取答案的地方。全套 37 个文件，428/428 通过，0 跳过，见 `output/array-aspect/full13/summary.log`。类型检查仍是备份服务的 8 条诊断；ESLint 和 `git diff --check` 通过。

**画幅规则（最终版）。** 首次交接、补件和 0012 回填都调用同一个 `producerAspectFormat`，规则按以下顺序判断：
1. 有可见且非空的答案，但资料页没有显示它（无法读取）→ 保存空值，待确认，已有画幅保留。
2. 资料页没有显示任何画幅 → 保存空值，已确认。
3. 资料页恰好显示一个顶层普通文本（当前 Deseret 默认表单）→ 按原文保存，已确认。
4. 其他情况 → 保存空值，待确认。

资料页的显示以清理退役预览文本后的简报为准。
