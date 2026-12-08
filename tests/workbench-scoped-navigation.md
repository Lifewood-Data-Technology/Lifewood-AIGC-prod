# 文件工作台的离线浏览器验收

基线取上一轮通过验收的 `output/pm-navigation/candidate-02`。基线和候选各自保有独立 MySQL 容器。每个构建各使用 1 份校准样本和 1 份增长样本，磁盘上保留构建快照，运行中不替换构建或迁移数据库。

按 [本地性能环境](workbench-perf.md) 建立新的 offline 环境。校准组运行 `tests/workbench-perf-seed.mjs <env> calibrated`，增长组将最后一个参数改为 `growth`。两者分别含 2,000 / 6,000 个项目文件及 3,000 / 9,000 个项目版本。再准备一个成片和一个关联的来源文件，给所测目录的当前版本写入实际测试视频的大小、摘要和海报元数据。增长库将密集对照目录后来追加的文件排在原有首屏之后，以验证相同一页。两组都从正常详情抽屉预览同一文件的 v3。

```powershell
$benchDir = 'output/scoped-bench'
New-Item -ItemType Directory -Force $benchDir | Out-Null
ffmpeg -f lavfi -i testsrc2=size=320x180:rate=12 -t 2.5 -c:v libx264 -pix_fmt yuv420p -crf 26 -movflags +faststart "$benchDir/fixture.mp4"
ffmpeg -i "$benchDir/fixture.mp4" -frames:v 1 "$benchDir/fixture.jpg"
node --experimental-transform-types tests/workbench-scoped-fixture.mjs $fixtureEnv "$benchDir/fixture.mp4" "$benchDir/fixture.jpg"
node --experimental-transform-types tests/workbench-perf-server.mjs $frozenBuild $fixtureEnv $port --scoped-loopback
```

浏览器进程启动专属回环 HTTPS 服务。应用照常登录、鉴权、查库、发出 SDK HEAD 和生成 60 秒 SigV4 URL。测试启动器仅把合成 offline 桶的 SDK 目的地址改成回环并信任测试证书。Chrome 将同一桶域名映射到同一回环端口，其他外部域名解析失败。HTTPS 夹具对已知对象键、签名和有效期作检查，支持 Range、CORS 与预检，返回本机测试 MP4 或 JPEG。HEAD 根据已登记对象和离线 SDK 身份返回元数据。应用的网络出口保护保持开启。这些测量覆盖本地鉴权、签名与限速传输，真实对象存储的跨地域延迟需另行测量。

文件与素材两条路线分别在全新的 Chrome 上下文登录同一测试账号。常规网络为 50 ms、10/5 Mbps，慢网为 150 ms、1/0.5 Mbps。登录页面静态资源已加载后才开始限速。文件路线每个控件出现后的下一动画帧就点击它，不等待网络空闲，不移动指针或悬停。抽屉验证下载控件的版本 ID，打开在线预览，再对原生视频触发播放。首帧以该视频的 compositor frame callback 和 320×180 尺寸为准。素材路线先等待指定成片卡片，再点开并等待该成片的指定来源文件按钮。每次回到项目管理，随即在同一上下文再走一遍。

```powershell
$env:CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:PLAYWRIGHT_MODULE = 'C:/Users/12699/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core'
node --experimental-transform-types tests/workbench-scoped-browser.mjs --origin="http://localhost:$port" --version=baseline --fixture="$fixtureEnv" --mp4="$benchDir/fixture.mp4" --out="$benchDir/baseline-regular.jsonl" --network=regular --runs=30 --warmups=1
```

每个构建、网络和样本规模选独立输出。增长验证可使用 5 个正式样本，保留最大观测与实际样本数。各路线的冷开是该上下文首次进入该页面，不清 MySQL 缓冲池或操作系统缓存。热开是站内返回后的第二次进入。每个作用域的计时包含浏览器实际绘制所需的帧。完整路径以第一次点击至最后目标首次可用计算，不能通过相加各步 P95 得到。

独立页大小探针经正常会话端点鉴权，在相同首屏的稠密目录、普通目录、匹配一项的搜索、成片摘要和成员明细记录实际编码、解码实体、正文与 ID 列表指纹、数据条数和 SQL 次数。旧构建测相同入口所需的完整明细。每个数据库的浏览器与直接 API 探针均应依次使用测试账号，以维持真实的单账号会话语义。

```powershell
node --experimental-transform-types tests/workbench-scoped-page-probe.mjs $fixtureEnv "http://localhost:$port" candidate "$benchDir/pages-calibrated-candidate.json"
node tests/workbench-scoped-report.mjs "$benchDir/summary.json" "$benchDir/baseline-regular.jsonl" "$benchDir/baseline-slow.jsonl" "$benchDir/candidate-regular.jsonl" "$benchDir/candidate-slow.jsonl"
```

原始 JSONL 保留成功和失败的动作、账户业务读请求、HTTP 状态、服务端计时头、浏览器资源计时、HTTP 传输量、回环传输以及实际最新版本 ID。汇总排除预热，列出失败次数，成功计时使用最近秩 P50 与 P95。动作增幅另与上一轮采用的容差比较，即 100 ms 和旧 P95 的 10% 中取较大值。完成后退出各测试服务，用隔离运行管理器的 `cleanupRun` 验证并删除对应容器与测试目录。
