# 工作台本地性能对照

本地复现使用 Node.js 24，测试计时探针依赖 Node.js 的同步模块加载钩子。使用同一台机器、Chrome、MySQL 8.4.13 和两份生产构建。以下命令从包含 `workbench-perf-*.mjs` 脚本的检出目录执行。基线固定为 `5b52d1d45c5982577d52514b6d78f2fb93451fa8`。候选目录可为含 `dist-mysql`、且可向上解析项目依赖的独立构建快照。

## 准备环境

先在各自目录运行 `pnpm build`。本地 Docker 中需已有仓库固定的 MySQL 8.4.13 镜像。建立一次专用离线数据库，记录下列命令输出的 `env` 和 `run`。数据库使用随机回环端口和临时文件系统。

```powershell
node --experimental-transform-types --disable-warning=ExperimentalWarning --input-type=module -e "import {createRun} from './tests/isolated/manager.mjs'; import {tmpdir} from 'node:os'; import {join} from 'node:path'; console.log(await createRun({root:join(tmpdir(),'workbench-perf')}))"
$fixtureEnv = '<上一步输出的 env 路径>'
node --experimental-transform-types tests/workbench-perf-seed.mjs $fixtureEnv calibrated
```

固定种子为 `workbench-shape-20261208`。校准样本含 110 个项目、396 项任务、2,000 条逻辑文件及 3,000 个版本。包含空项目、集中上传项目、已删除项目、多个角色和历史版本。可将 `calibrated` 改为 `small` 或 `growth`。增长样本把目录内逻辑文件和版本数量扩大到三倍，保留对核心摘要有影响的旧文件行。每个样本使用独占的离线数据库；同一 PM 每次只允许一个有效会话。

在两个终端分别启动服务。服务进程使用仓库的回环网络保护，且仅接受经容器标识、TLS 和数据库标记比对的离线目标。参数 2 是带 `dist-mysql` 的构建目录。

```powershell
node --experimental-transform-types tests/workbench-perf-server.mjs '<旧版目录>' $fixtureEnv 56842
node --experimental-transform-types tests/workbench-perf-server.mjs '<新版目录>' $fixtureEnv 56845
```

## 运行浏览器和生成结果

```powershell
$env:CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:PLAYWRIGHT_MODULE = '<本机已安装的 playwright-core 目录>'
node --experimental-transform-types tests/workbench-perf-browser.mjs --old=http://localhost:56842 --new=http://localhost:56845 --fixture="$fixtureEnv" --profile=calibrated --runs=30 --warmups=3 --networks=regular,slow --routes=projects,files --out=output/workbench-perf/samples.jsonl
node tests/workbench-perf-report.mjs output/workbench-perf/summary.json output/workbench-perf/samples.jsonl
```

每轮新建浏览器上下文，测试驱动在计时前只清理验证过的合成 PM 会话，使用实际登录表单重新登录。浏览器冷启动资源在登录前加载。提交密码前通过 Chrome DevTools Protocol 设置常规档 10/5 Mbps 和 50 ms 延迟，慢网档 1/0.5 Mbps 和 150 ms 延迟。应用确认登录后默认打开概览，再立即切换到项目或文件导航。轮次交替旧、新执行顺序。每组预热 3 次并正式运行 30 次，结果逐次写入 JSONL。对同一份构建、数据和浏览器版本，增加 `--resume=1` 可以接续原文件中尚未测量的轮次。为其他构建、数据或试验使用新的输出文件。

- 登录计时从成功登录请求的浏览器 `responseEnd` 起算，截止于真实项目名、已启用搜索框和行操作同时可用，或首批真实可用目录按钮出现。
- 项目路线实际输入“美国”，再打开文件中心、返回列表、再次打开文件中心。记录首次、热开、返回时长，重读次数及搜索框值。
- 目录计时分为 Node 收到 HTTP 请求到发送响应头、浏览器首字节到正文收完、正文收完到目录可操作。使用 Resource Timing 分别记录编码后实体、解码后实体、浏览器 HTTP 传输字节。传输量包含浏览器对头部开销的估计。
- 测试专用 preload 在请求上下文中计量 MySQL 驱动的每次查询及事务控制调用，包含回环网络往返与等锁时间。响应头分别给出 `sql`（全部往返）和 `queries`（业务查询子集）的累计毫秒及调用次数。探针同时覆盖 HTTP 启动器的外部 mysql2 和 RSC 构建内嵌副本。预期每个源码 `Statement.all()` 在基线驱动中产生八个数据库往返。候选版本的专用目录路径直接使用连接池执行三次数据库调用，探针同时覆盖连接池方法。目录 SQL 门槛按全部往返判断。
- 汇总使用最近秩百分位。错误单独记录，发生错误的组标记为失败。项目路线与登录直达文件路线独立计时。删除、后台同步和权限完整性在各自验收用例核对。

校准时可对旧服务器单独运行 `--calibrate=1 --runs=1 --warmups=0 --networks=regular --routes=files`，使用独立输出文件。它会记录四类文件字段的实际条数和 JSON 字节。正式计时使用浏览器 Resource Timing，避免校准时额外的 JSON 副本影响计时。运行期间不要并发启动使用相同 PM 和数据库的其他浏览器组。

为了区分数据库内的执行时间和应用等待数据库调用的时间，可在同一份独占样本上运行只读的诊断。它使用预处理语句的实际 PM 参数执行 `EXPLAIN ANALYZE`，并从 MySQL 的 `performance_schema.prepared_statements_instances` 记录各语句的执行次数、加权均值和最大值。此表覆盖仍存活的预处理语句，未提供逐请求 P95。

```powershell
node --experimental-transform-types tests/workbench-perf-database.mjs $fixtureEnv '<新版源码目录>' output/workbench-perf/engine.json '<旧版源码目录>'
```

结束服务后使用 `tests/isolated/manager.mjs` 的 `cleanupRun({root,run})` 清理本次拥有的容器与临时目录，保留输出的样本及汇总。

## 核心请求分段与预编译额度回归

在同一个已验证的 offline 小样本和本地生产构建上启动上述测试服务。下列脚本通过真实会话端点登录；对同一 PM 发出 100 次核心读取，交替运行独立读取和并发核心同步，各 50 次。用文本协议读取 MySQL 计数器，采样操作本身不占预编译名额。

```powershell
node --experimental-transform-types tests/workbench-core-budget.mjs $fixtureEnv http://localhost:56845 output/workbench-perf/core-budget.json
```

Server-Timing 仅由本地性能启动器注入。dbPoolAcquire 记录连接池取连接耗时，dbLock 和 dbUnlock 记录命名锁的获取及释放，dbCharset、dbMode、dbIsolation、dbBegin、dbCommit 为事务设置及控制调用。dbWork 包含剩余的业务调用。全部均为驱动往返累计时间，多个操作重叠时不能从累计值直接推算 HTTP 净耗时。固定样本的回归请求还会核对每次实际发送给 MySQL 的预编译 SQL 模板集合的指纹，原始 SQL 和绑定值不写入结果。脚本检查每连接活跃语句、全局占用和错误 1461，报告预热后累计 prepare/close 的变化。测试范围为单个本地应用实例的两个池。
