# PM 下游页面的浏览器测量

在两个固定的本地生产构建上分别运行两个流程。文件流程从已能搜索的项目列表打开指定项目，查看视频下的语言任务，再打开文件中心，在完整浏览器中依次点击视频、语言、制作目录和一条 MP4 的详情。每个页面都再打开一次。另一个流程重新登录，直接从项目列表进入素材库，查看指定成片的来源文件，然后返回并重复。两个流程都可独立观察首次读取完整文件明细。

每次操作从浏览器内点击事件开始，到实际数据及对应控件出现在布局中的首个动画帧结束。项目使用带视频和任务的已知项目，素材使用含来源文件的成片，文件使用有可见文件和元数据的目录。测量不触发预览、下载或业务写入。Chrome 自己发起的缩略图、应用的会话、在线状态和后台同步保留在原始请求日志中。按每次点击的时间段分别统计核心、目录与完整明细 GET，同时核对整个会话的请求总数。

## 命令

按 [本地环境步骤](workbench-perf.md) 建立本次独占的 offline 环境，将 env 路径赋给 `$fixtureEnv`。基线和候选目录均须包含相应生产构建的 `dist-mysql`。本次冻结的基线为 `output/pm-read-before-2`，候选为 `output/pm-navigation/candidate-02`。

```powershell
node --experimental-transform-types tests/workbench-perf-seed.mjs $fixtureEnv calibrated
node --experimental-transform-types tests/workbench-navigation-fixture.mjs $fixtureEnv
```

在各自终端启动服务。

```powershell
node --experimental-transform-types tests/workbench-perf-server.mjs output/pm-read-before-2 $fixtureEnv 57241
node --experimental-transform-types tests/workbench-perf-server.mjs output/pm-navigation/candidate-02 $fixtureEnv 57242
```

在第三个终端运行正式测量。先设置 Chrome 可执行文件和本地 playwright-core 模块所在目录。

```powershell
$env:CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:PLAYWRIGHT_MODULE = 'C:/Users/12699/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core'
$common = @('--experimental-transform-types', 'tests/workbench-navigation-browser.mjs', "--fixture=$fixtureEnv", '--before=http://localhost:57241', '--candidate=http://localhost:57242')
node @common --runs=30 --warmups=3 --out=output/pm-navigation/v2-regular.jsonl
node @common --network=slow --runs=5 --warmups=1 --out=output/pm-navigation/v2-slow.jsonl
node tests/workbench-navigation-report.mjs output/pm-navigation/final-summary.json output/pm-navigation/v2-regular.jsonl output/pm-navigation/v2-slow.jsonl
```

每个流程内的新旧构建逐轮交替顺序，共享同一份数据。每轮创建新 Chrome 上下文并通过正常入口登录。每个会话只在该独占数据库中重置指定合成账号的过往会话。常规组使用 50 ms、10/5 Mbps，慢网探索组使用 150 ms、1/0.5 Mbps。慢网的五个样本中，最近秩 P95 等于观测最大值。

普通网络比较使用每个点击的 P95。候选比基线多出的时间以 100 ms 和基线 P95 的 10% 两者较大者为容差。在该组独占静态数据中，两次进入同一页面共请求核心一次。文件流程在首次进入目录和完整浏览器时分别新增一个目录 GET 和一个明细 GET。素材流程在首次打开素材库时新增一个明细 GET。热开各页面的上述三类 GET 期望均为零。报告另保留首字节、传输和响应收完到可操作的分段，以及实际编解码体积。

热开完整浏览器的额外 CPU 采样独立运行，使用 `--flow=files --cpuProfile=output/pm-navigation/hot-explorer --runs=1 --warmups=0` 和单一目标。正式组关闭采样。每次更换构建、试验配置或数据均使用新的输出路径。关闭两个启动器后，用上述环境步骤中的 `cleanupRun` 清理本次数据库。

