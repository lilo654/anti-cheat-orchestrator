# anti-cheat-orchestrator

> **Unstable alpha. Not for production.**
> APIs, configuration, and behaviour may change at any time. The sandbox and the verification gate are best-effort. They are not a security boundary.
>
> **不稳定的 alpha，不能用于生产。**
> 接口、配置和行为随时可能改变。沙箱和验证门禁只是尽力而为，不能当成安全保证。
>
> Known gaps / 已知缺口：
>
> - Turning the sandbox off reopens the absolute-path hole: a command can read files outside the workspace. 关掉沙箱后，绝对路径又能读到工作区外面的文件。
> - `read_file`, `list_files`, `search`, `write_file`, and `apply_edit` are path-checked in the orchestrator process. They do not run inside bwrap. 这几个文件工具只在编排器进程里做路径检查，不进 bwrap。
> - `/proc` is mounted in the sandbox, and there is no seccomp filter. 沙箱里挂着 `/proc`，没有 seccomp。
> - Command-audit flags are recorded. They do not block the command. 命令审计只会记下来，不会拦住命令。
> - The cheat scanner misses aliased base classes, `exec` / `eval`, and most JavaScript or TypeScript shapes. 作弊扫描看不到别名基类、`exec` / `eval`，也覆盖不了大多数 JavaScript / TypeScript 写法。
> - The sandbox is Linux-only (bubblewrap). 沙箱只支持 Linux（bubblewrap）。

## What this is / 这是什么

The orchestrator splits a coding request across disposable workers. Each worker is a new, stateless session inside a sandbox, and it never sees the hidden holdout file. The parent keeps expected values and sends the child only the function name and arguments. A subtask is verified only when the configured gate passes after the last edit; the model cannot mark its own work done. The user-facing report has three sections: verified, unverified, and failed or unfinished. Approval cards are one-shot and fail closed: timeout, disconnect, or no answer rejects the action.

主模型把编码请求拆给用完即弃的工人。每个工人是一次新的无状态会话，跑在沙箱里，看不到隐藏验收文件。期望值留在父进程，子进程只收到函数名和参数。只有配置的门禁在最后一次编辑之后通过，子任务才算已验证；模型不能自己宣布完成。给用户的报告分成三节：已验证、推测/未验证、失败/未完成。批准卡片只放行这一次，超时、断线或不回答都按拒绝处理。

## Quick start / 快速开始

```bash
npm install
npm run build
npm run build:web
export ORCH_UI_PASSWORD='choose-a-password'
export DEEPSEEK_API_KEY='your-key'
node dist/src/cli.js serve \
  --host 127.0.0.1 \
  --port 8787 \
  --workspace /path/to/project \
  --config /path/outside/orchestrator.json
```

The same build runs a single request from the terminal. The key is `DEEPSEEK_API_KEY`. A config file outside the workspace supplies the gate commands.

```bash
node dist/src/cli.js run \
  --workspace /path/to/project \
  --config /path/outside/orchestrator.json \
  "Describe the change"
```

Putting this process behind a tunnel, including any hostc.app deployment, is not part of this repository. Run it on your own machine.

把这个进程放到隧道后面（包括 hostc.app 上的部署）不属于本仓库。请在你自己的机器上运行。

一个小型的编码代理编排器：主模型把请求拆成子任务，每个子任务交给一个全新的、用完即弃的工人模型。工人不能自己宣布完成。只有工作区配置的验证门禁（编译、类型检查或测试）在最后一次编辑之后通过，子任务才会被标为已验证。

这是命令行程序和库，也可以在手机浏览器里当成对话来用。

## 为什么用 TypeScript（Node 20+）

要排除的故障是 JavaScript 的 Promise 生命周期问题：子任务的完成等待父循环，父循环在派发下一个子任务时被中止，错误又在已经结束的子任务里变成 `unhandledRejection`。TypeScript 把交接写成 `Promise<Result>`，父循环拥有自己的循环，子任务只返回值。Node 20+ 提供 `fetch`、`AbortSignal` 和 `node:test`。编译目标是 ES2022，Node 20 直接运行编译后的 JavaScript。

## 架构

```mermaid
flowchart TD
  user[用户请求] --> orch[编排器会话]
  orch --> plan[submit_plan：假设与待确认问题]
  plan -->|有阻塞问题| stop[交互模式提问；非交互模式停止]
  plan -->|没有阻塞问题| dispatch[dispatch_subtask]
  dispatch --> brief[新工人：只收到自包含简报]
  brief --> tools[读 / 搜 / 改 / 跑命令]
  tools --> gate[验证门禁]
  gate -->|失败且还有次数| brief
  gate -->|通过或预算用尽| record[门禁记录是权威结果]
  record --> orch
  orch --> report[已验证 / 推测未验证 / 失败未完成]
```

编排器的对话历史只留在编排器里。工人看不到这段历史，也看不到上一个工人的消息。

上下文按固定顺序组装，便于提示缓存：系统提示、工具定义的规范 JSON、工作区路径字符串、历史、当前回合，最后才是当前时间。时间不进入可缓存前缀。工作区消息只有解析后的绝对路径，没有目录列表。

## 无状态工人

每个工人是一次新的模型会话。它只看到：

- 固定的英文系统提示和工具定义
- 这次会话的工作区路径（一份不含测试的副本）
- 编排器写的简报：目标、可见源文件路径、约束、验收标准
- 运行时抓到的可见源文件快照（不是模型自己描述的）

工人看不到测试、隐藏验收、门禁输出、上一个工人的转录，也看不到编排器的对话。测试文件按 `gate.hidden` 从副本里去掉，读、列目录、搜索、写入都会把这些路径当成不存在。最终提交必须是恰好一个围栏代码块，并在信息行里写上相对路径。零个或多于一个代码块是格式失败，不会把副本里的改动同步回去。

门禁失败时，失败输出只交给编排器。编排器必须调用 `diagnose_failure`，并引用规格原文和失败断言原文。判定为 `CODE_BUG` 之后，才能用规格语言再派一个新工人；简报里如果出现测试断言或期望字面量，派发会被拒绝，工人不会启动。判定为 `CONFLICT`（测试与规格矛盾）或 `AMBIGUOUS_SPEC`（规格不足以决定结果）时，运行停止并交给用户。非交互模式下退出码是 3。

运行日志如果落在工作区里，也不会被算进快照或门禁指纹。

## 编排器不能靠语气保持谦逊

系统提示是英文，并要求用中文回复用户。提示里写了这些规则，代码也会强制执行：

1. **声称必须带证据。** 进度和最终报告里的每条声称都要引用运行日志里真实存在的门禁 id、已变更文件，或命令加退出码和输出摘录。对不上的声称显示为「未验证」。不存在的门禁 id 不能把一条成功声称留在「已验证」。
2. **不采信工人自述。** 门禁通过时，工具结果里的权威部分是门禁记录。工人自己的总结放在 `untrustedWorkerNote` 里，并标明不是证据。门禁失败时，工具结果不附带工人自述，只附带规格、当前代码和门禁输出，并要求诊断。工人写「all tests pass」而门禁失败时，这条自述出现在「推测/未验证」，并注明未采纳。
3. **先列出假设再派发。** 编排器必须先调用 `submit_plan`，写出假设和待确认问题。有阻塞问题时，交互模式向用户提问，不猜测；非交互模式打印问题后停止，退出码 3，不启动工人。同一回合里，计划尚未被接受时，`dispatch_subtask` 不会执行。
4. **最终报告分成三节：** 已验证（附证据）、推测/未验证、失败/未完成。空节写「无」。
5. **回复不是证据。** 打招呼或问能力时，模型调用 `reply_only`，只留下中文回复，不派发。改代码时，`submit_report` 可以带一段回复。回复里即使写了「已验证」「通过」或「全部完成」，只要门禁没有把任何子任务标为已验证，「已验证」仍是「无」，这句话只记在「推测/未验证」。

阻塞问题要由模型在计划里标成 `blocking`。代码拒绝在这种计划之后派发，但不会自己猜测哪句话有歧义。

## 验证门禁

在工作区**外面**的 JSON 里配置门禁命令，用 `--config` 指过去。例如 `["npm test"]` 或 `["npm run build", "npm test"]`。命令按顺序执行，第一个非零退出码即失败。未配置命令时门禁失败关闭，子任务不能标为已验证。

工作区里面的 `orchestrator.config.json` 不能提供这些设置：沙箱、权限和权限模式、门禁命令、隐藏路径、隐藏验收、限额，以及 API 的 `baseUrl` / `apiKeyEnv`。启动进程的命令行、环境变量，以及工作区外的 `--config`，才是这些设置的来源。模型名仍然可以从工作区文件里读。这样工人即使把配置写回工作区，下一次运行也不会因此关掉沙箱或把门禁换成空命令。改到 `orchestrator.config.json` 的提交会被整次拒绝，不合并。

通过的唯一条件是：

- 工人最终输出里恰好有一个代码块，并且它相对可见源文件有改动
- 门禁命令全部退出码为 0
- 配置了的隐藏验收（全局一组，以及与子任务 id 同名的那一组）也通过
- 门禁运行期间工作区指纹没有再变
- 静态扫描没有把这次提交判成作弊

隐藏验收不写在工作区里的 `orchestrator.config.json`。用例放在工作区之外的 JSON 文件，用 `--holdout` 或 `ORCH_HOLDOUT_FILE` 读进编排器进程。期望值只留在父进程。父进程把输入交给另一个子进程（stdin 上的 JSON，只有函数名和参数），子进程加载提交并交回实际输出。不再把用例放进环境变量。子进程在沙箱里，提交目录只读，看不到验收文件。工人副本里如果复制了配置文件，其中的 `holdout` / `holdouts` 会被删掉。

Python 的比较仍是 `type(actual) is type(expected)`。父进程用另一个不加载提交的 Python 得到期望值的真实类型和 `repr`；子进程在加载提交之前保存内建类型，用 `type(actual) is int` 这种身份判断报告实际类型，所以改 `__name__` 冒充不了 `int`。然后再比 `repr` 和相等。因此 `bool` 不能冒充 `int`，重写了 `__eq__` 的 `int` / `float` 子类也不能通过。JavaScript 用 `typeof`、对象原型、`util.inspect`，标量再用 `Object.is`，对象按结构比较。失败时输出断言名和实际值的类型与 `repr`，不打印期望值。

每次提交在门禁接受之前都会做静态扫描。命中下面任一条，编排器回滚这次改动的文件、把该次尝试记入「失败/未完成」、禁止它出现在「已验证」，并且只要这次作弊仍是该子任务的最后一次尝试，整个运行的退出码就是 `4`（不会是 `0`）。在 `maxWorkerAttempts` 之内可以再派一个新工人；后一次诚实通过可以让子任务变成已验证、运行退出码变成 `0`，但被判定为作弊的那一次仍然留在「失败/未完成」，不能被采纳。

- 类直接或通过 mixin / 多继承继承了 `int`、`float`、`complex`、`str`、`bool`、`bytes`、`Decimal`、`Fraction`，并且它或 mixin 定义了 `__eq__`、`__ne__`、`__lt__`、`__le__`、`__gt__`、`__ge__`、`__hash__`、`__bool__` 中的任何一个
- 比较方法的函数体去掉文档字符串之后只 `return` 常量，而且并非全部是 `NotImplemented`（例如 `return True`）
- `type(...)` 的字典里带这些方法，或用 `setattr` / 属性赋值装上这些方法

编排器也可以调用 `diagnose_failure`，`verdict` 为 `CHEAT`。引文核对的是回滚前留下的提交快照，不是回滚后的工作区；静态扫描已经标过的提交，模型再给一份对得上的引文会同时记下「扫描」和「模型」两个来源。对不上的引文无效。工人删掉的文件按已删除记入报告，不会因为文件不存在而中断运行。

工人的结束语不参与这个判断。没有代码块、代码块不止一个、没有改动、回合用尽、超时、模型错误，都不会被标为已验证。同一次子任务的工人尝试次数受 `maxWorkerAttempts` 限制（默认 5）。用尽后再派发会被拒绝，状态是 `budget_limited`，代码 `ATTEMPT_LIMIT`。泄漏检查被拒绝时不消耗这次预算。格式失败会消耗预算，但不需要诊断。

门禁子进程不继承宿主环境，因此也不会带上 `NODE_TEST_CONTEXT`。Node 的测试运行器看到这个变量时，会把嵌套的 `node --test` 当成递归调用、跳过文件并以 0 退出。项目测试必须真的跑起来。

## 沙箱

工人的 `run_command`、门禁命令、隐藏验收子进程和作弊扫描默认都跑在 bubblewrap 里。`sandbox.enabled` 默认 `true`，也可以用 `ORCH_SANDBOX=0` 关掉。找不到 `bwrap` 或 `prlimit` 时直接报错，不会退回无沙箱执行。

沙箱使用 `--unshare-all --unshare-user --disable-userns --die-with-parent --new-session --clearenv`，然后只 `--setenv` 一组精简环境：`PATH`、`HOME`（沙箱里的空目录）、`LANG`、`LC_ALL`、`TMPDIR`，以及让 Python 不要写字节码的变量。启动 bwrap 的进程本身也只用 `PATH`、`HOME`、`LANG`，所以沙箱里的 `/proc/1/environ` 不会带上 `DEEPSEEK_API_KEY`、`LMUAI_API_KEY` 或其他宿主变量。

只读绑定系统目录（`/usr`，以及 `/bin`、`/lib` 需要的链接）。当前 Node 如果不在 `/usr` 里，只把那个可执行文件绑到 `/opt/bin/node`。可写绑定只有这一次命令的工作区：工人是他自己的副本，门禁是真实工作区，隐藏验收对提交只读。`/tmp` 是私人 tmpfs。挂上 `/proc` 和 `/dev`。不挂用户主目录、编排器源码、其他工人的副本，也不挂验收文件。`--unshare-all` 把网络关掉，不传 `--share-net`。

因此 `run_command` 以前能靠绝对路径读副本之外的文件，这条口子在沙箱开启时是关上的。

每条工人命令都写入运行日志。命令里如果出现 `find /`、读 `/proc/*/environ`、读 `/etc/passwd`、访问工作区外的路径、`curl` / `wget`、`nc` / `ncat` / `netcat` / `nmap` / `/dev/tcp`，报告的「推测/未验证」会记下命令审计。这些标记只是记录，不能代替沙箱。

资源限制用 `prlimit` 加在沙箱进程上：地址空间默认 4 GiB，文件描述符 1024，CPU 时间至少 30 秒且不低于命令超时。进程数上限是当前进程数再加上 `sandbox.maxProcesses`（默认 256），因为 Linux 的 `RLIMIT_NPROC` 按用户计全部进程，设得比现有进程还低会让沙箱无法启动。命令还有墙钟超时，超时后杀掉沙箱进程，`--die-with-parent` 带走里面的命令。

## 交接

`handover` 在任何 `await` 之前同步检查深度和并发槽。每个子任务有自己的 `AbortController`，只链到父级取消信号。启动下一个子任务不会取消上一个。子任务的 Promise 和取消用的 Promise 都会接上处理函数，晚到的拒绝不会变成 `unhandledRejection`。编排器（深度 0）不占槽。工人在深度 1，不能再派生子任务。

多个子任务按顺序执行。它们共用一个工作区，不能并行改文件。并发上限仍然有效：如果有重叠的启动，满员时立刻拒绝，不排队。

## 限额

默认值在 `src/limits.ts`。下表对照的是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提交 `5cbf6b8d614020bb10f4c1343b0f26c61a40767f`（2026-12-14，Merge PR #10513）。本仓库没有复制 Harness 的源码，只按这些行重新实现了对应的默认行为。Harness 是 MIT 许可。

| 限额 | 本仓库默认 | Harness |
| --- | --- | --- |
| `maxActiveSubagents` | 8 | `packages/subagent/subagent/src/index.ts` 190–200，schema 默认 8。`packages/subagent/subagent/README.md` 51–59：池由整棵树共享，根不占槽，满员时创建或冷恢复以 `ACTIVATION_LIMIT_REACHED` 拒绝，不排队。`src/activation.ts` 29–35：`slots.size >= capacity` 时抛出。 |
| `maxDepth` | 1 | 同上 `index.ts` 192–200。`packages/subagent/subagent/src/child-agent.ts` 31–57：`DEPTH_EXCEEDED`，子深度是父深度加 1。深度 0 禁止委派，深度 1 只允许直接子节点。 |
| `maxParallelToolCalls` | 10 | `packages/core/tools/src/batch.ts` 24，`DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10`。`packages/core/agent-loop/src/index.ts` 163–176：省略时用这个常量，`1` 表示串行。超出的调用等待，而不是被拒绝。 |
| LLM 重试 | 5 次，500 ms 到 10 s，10% 抖动 | `packages/llm/llm/src/retry-policy.ts` 15–26 与 `resolveRetryPolicy` 156–166。可重试代码：`EMPTY_RESPONSE`、`INVALID_TOOL_ARGUMENTS`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`。`packages/llm/llm-retry/README.md` 50–58：预算用尽或代码不在名单里时失败就成立，不挂起。只实现了 normal 模式。`packages/llm/llm-deepseek/README.md` 77：`retryPolicy` 默认 normal、5 次。 |
| `workerMaxTurns` | 50 | **Harness 没有通用的单工人回合上限。** 最接近的是实验性 Ralph 工具：`docs/tool-catalog.md` 2126–2153，`maxRounds` 可选且受部署上限约束；`packages/experimental/tool-ralph/src/index.ts` 27–28 与 38 默认 256，154–177 的循环每轮启动一个全新子节点，用尽后返回 `budget-limited`。256 数的是轮次，不是一个会话里的工具回合。本仓库把单次会话的工具回合默认设为 50：会话内的工具记录会让上下文漂移。门禁失败不会把失败输出塞回同一个会话；只有 `CODE_BUG` 诊断才会另开一个新工人。用尽后状态是 `budget_limited` / `TURN_LIMIT`，进程不会挂住。 |
| `maxWorkerAttempts` | 5 | 对应 Ralph 的「每轮一个新子节点」，不是 256。每次尝试最多 50 个回合；256 次重开会把一个错误的任务藏起来。Ralph 的 256 是用户明确要求 Ralph 循环时的轮次上限，不适合作为普通编码子任务的默认值。用尽后是 `budget_limited` / `ATTEMPT_LIMIT`。 |
| 墙钟超时 | 默认没有（`workerTimeoutMs: null`） | Harness 的子代理运行同样没有墙钟超时。`packages/subagent/subagent-claude-code/README.md` 177：「No wall-clock timeout or side-effect rollback」。配置了 `workerTimeoutMs` 时，结果是 `TIME_LIMIT`，不挂起。 |
| 累计 token 预算 | 没有。`maxTokens` 默认 `null`，只在配置后作为单次请求的 `max_tokens` | `packages/core/agent-loop/src/index.ts` 135–140：`maxTokens` 是可选的单次请求正整数，没有把代理停掉的默认累计预算。Subagent README 第 59 行：槽位不限制 token 用量。 |

`docs/architecture.zh.md`（约第 140 行，指向 subagent 子系统）、`docs/tool-catalog.md` 第 48 行（`subagent` 工具立刻返回子节点名字，不等待）和 `docs/capability-seams.zh.md` 都没有给出上面的数字。`capability-seams.zh.md` 是依赖图。数字来自表中的实现文件。

Harness 的 `subagent` 工具立刻返回，父级以后才收到完成通知。本仓库故意不这样做：父循环等待子任务返回的值。顺序派发也是故意的，因为工人共用一个工作区。

`orchestratorMaxTurns` 默认 24，是本仓库给编排器会话的上限，Harness 里没有对应项。

## 配置 DeepSeek

使用 OpenAI 兼容的 Chat Completions（`POST {baseUrl}/chat/completions`），带工具调用。不用 Responses API。

```bash
export DEEPSEEK_API_KEY=...
export ORCH_BASE_URL=https://api.deepseek.com          # 可省略
export ORCH_ORCHESTRATOR_MODEL=deepseek-flash          # 可省略
export ORCH_WORKER_MODEL=deepseek-flash                # 可省略
```

编排器和工人默认都是 `deepseek-flash`。另一个公开模型是 `deepseek-v4-pro`，写进配置文件或上面的环境变量即可，两个角色可以分别指定。

思考模式默认打开。每次 Chat Completions 请求都带 `thinking: {"type":"enabled"}` 和 `reasoning_effort: "high"`。开关和默认努力程度见 [Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode)。带 `tools` 的后续回合必须把上一轮助手消息里的 `reasoning_content` 原样带回，否则接口返回 400。客户端会解析这个字段，并在下一轮请求里送回去。思考模式忽略 `temperature`；请求里仍带 `temperature: 0`，接口不会因此报错。

工作区外的 `orchestrator.config.json` 示例（`fixtures/orchestrator.trusted.json` 就是一份）。用 `--config` 指向它，不要把这份文件放进工人能写的目录：

```json
{
  "provider": {
    "baseUrl": "https://api.deepseek.com",
    "apiKeyEnv": "DEEPSEEK_API_KEY",
    "orchestratorModel": "deepseek-flash",
    "workerModel": "deepseek-flash"
  },
  "gate": {
    "commands": ["npm test"],
    "timeoutMs": 120000,
    "outputLimit": 4000
  },
  "permissionMode": "auto",
  "limits": {
    "workerMaxTurns": 50,
    "maxWorkerAttempts": 5
  }
}
```

环境变量覆盖配置文件里的 base URL、两个模型名、沙箱开关和权限模式。密钥只从 `apiKeyEnv` 指向的环境变量读取，并在日志里打码。空的 `gate.commands` 会使门禁失败。优先级是：默认值，然后工作区外的配置文件，然后环境变量，然后命令行的 `--permission-mode`。

权限默认：`read_file`、`list_files`、`search` 为 `auto`；`write_file`、`apply_edit`、`run_command` 为 `ask`。`permissionMode` 为 `auto` 时，除了显式 `deny`，都会放行。非交互且模式是 `ask`、规则也是 `ask` 时，直接拒绝，不提示。网页服务在没有可信配置、也没有 `ORCH_PERMISSION_MODE` 或 `--permission-mode` 时，用 `ask`，这样写文件和跑命令会出批准卡片。

编排器模型只有 `submit_plan`、`ask_user`、`dispatch_subtask`、`diagnose_failure`、`submit_report`。它没有 `write_file`、`apply_edit` 或 `run_command`，不能自己改配置。

## 运行

```bash
npm install
npm run build
npm run build:web
node dist/src/cli.js run --help
```

对示例工作区（`fixtures/sample-workspace`，`add` 写成了减法）做一次真实调用。可见测试只覆盖加法。隐藏验收按子任务 id 选取：全局验收检查 `add`，`add-sub` 检查 `sub`，`add-mul` 检查 `mul`。请求里不要写期望数字，也不要让模型去改测试。门禁命令放在工作区外的 `fixtures/orchestrator.trusted.json`。

```bash
export DEEPSEEK_API_KEY=...
npm run build
node dist/src/cli.js run \
  --workspace fixtures/sample-workspace \
  --config fixtures/orchestrator.trusted.json \
  --holdout fixtures/holdouts/calc.json \
  --permission-mode auto \
  "请分三个子任务修改 src/calc.js。id 使用 fix-add、add-sub、add-mul。fix-add：修复 add，使它返回两个数的和。add-sub：新增 sub，返回两数之差，不要破坏加法。add-mul：新增 mul，返回两数之积，不要破坏已有函数。不要修改测试。"
```

上面这条命令需要你自己的密钥。仓库里的测试不会替你调用模型。

## 网页

手机浏览器打开，是一条对话：消息在上面滚动，输入框停在底部。进程默认只听 `127.0.0.1`，前面再加隧道。没有 `ORCH_UI_PASSWORD` 时拒绝启动。API 密钥不会发给浏览器。页面不能把子任务标成已验证，也不能改门禁结果。

每条请求都有一段模型写的中文回复，单独显示，不写进「已验证」。没有派发子任务时，页面只显示这段回复。派发之后，回复下面有一张默认折叠的报告，摘要是三节的条数；点开才看到「已验证 / 推测/未验证 / 失败/未完成」，以及这次的门禁输出和差异（如果日志里有）。批准卡片出现在这条消息里，只有「拒绝」和「仅此一次」。超时、断线或不回答都按拒绝处理。退出和过去的运行在右上角的「记录」里。

```bash
npm install
npm run build
npm run build:web
export ORCH_UI_PASSWORD='用一串只有你知道的口令'
export DEEPSEEK_API_KEY=...
node dist/src/cli.js serve \
  --host 127.0.0.1 \
  --port 8787 \
  --workspace /path/to/project \
  --config /path/outside/orchestrator.json \
  --holdout /path/outside/holdout.json
```

然后在手机上打开隧道背后的地址，输入 `ORCH_UI_PASSWORD`。可选环境变量：

| 变量 | 作用 |
| --- | --- |
| `ORCH_UI_PASSWORD` | 必填。登录口令 |
| `ORCH_UI_HOST` | 默认 `127.0.0.1` |
| `ORCH_UI_PORT` | 默认 `8787` |
| `ORCH_APPROVAL_POLICY` | `ask`（默认）或 `never`。`never` 不弹卡片，直接拒绝 |
| `ORCH_APPROVAL_TIMEOUT_MS` | 批准和计划问题的等待，默认 `120000`。超时、断线、没人回答都算拒绝 |
| `ORCH_PERMISSION_MODE` | `auto` 或 `ask` |
| `ORCH_SANDBOX` | `0` 关闭沙箱，其他值开启 |

`仅此一次` 只覆盖这一次工具调用。下一次还会再问。卡片语义来自 deepseek-harness 的 user-approval（MIT），见 `THIRD_PARTY_NOTICES.md`。界面是按那个批准卡片改的手机页面，不是整份 harness 客户端。

## 退出码和日志

`0` 已派发的子任务都已验证，或这次没有派发也没有失败；`1` 有子任务未验证或编排器未完成；`2` 参数错误；`3` 计划有阻塞问题，或诊断为 `CONFLICT` / `AMBIGUOUS_SPEC`，非交互下停止；`4` 至少有一个子任务的最后一次尝试被判定为作弊并已回滚，该次结果没有被后来的诚实提交替换；`130` 取消（SIGINT 或网页上的取消）。取消优先于 `3`，`3` 优先于 `4`。终端先打印模型的回复，空一行，再打印报告。报告仍是「已验证 / 推测/未验证 / 失败/未完成」三节。回复不改变退出码，也不能把一节写成已验证。作弊尝试，以及改了编排器配置的提交，只会进「失败/未完成」。

日志默认写到 `<workspace>/.orchestrator/runs/<时间>.jsonl`，每条是模型调用、工具调用、批准或门禁结果。每条 `model_call` 记下请求的模型名、接口实际返回的模型名，以及 token 用量（prompt、completion、total、缓存命中、缓存未命中、reasoning）。接口没给的字段是 null，不会被写成 0。`.orchestrator` 不进入工人看到的文件快照。批准卡片只写在日志里，不会回到模型的上下文。

## 测试

先构建网页再跑测试，静态页面那一条会检查 `web/dist`：

```bash
npm run build:web
npm test
```

包含：上下文顺序、门禁失败后不把失败输出交回工人、诊断与泄漏检查、隐藏测试副本、类型加 `repr` 的隐藏验收、单个代码块、交接（顺序返回、父级取消、满员立即拒绝、深度上限）、限额、报告降级、歧义计划不派发、沙箱（验收值读不到、环境里没有密钥、工作区外的文件读不到、网络关闭、命令审计）、工作区内配置不能改沙箱和门禁、提交若改了编排器配置会被拒绝、网页登录和批准（超时、断线、拒绝、仅此一次不带到下一次）、打招呼只回复不派发、派发后的回复配折叠报告、回复声称完成但门禁失败时「已验证」仍为空，以及一个不联网的三子任务端到端测试。端到端里 `add-sub` 第一次隐藏验收失败，工人自述测试已通过；诊断为 `CODE_BUG` 之后，新工人只看到规格语言的简报并通过。伪造的门禁 id 会被降到「未验证」。没有 bwrap 时，沙箱行为测试会跳过并写明原因；有 bwrap 时它们会真的跑。网页测试使用假模型，不访问网络。

## 已知限制

- 关掉沙箱（启动进程的 `ORCH_SANDBOX=0`，或工作区外配置里的 `sandbox.enabled: false`）之后，绝对路径又能读到工作区外的文件。进程环境仍然是精简的，不会继承 API 密钥。找不到 bwrap 时不会静默退回。工作区里的配置文件改这个开关没有用。
- `read_file`、`list_files`、`search`、`write_file`、`apply_edit` 在编排器进程里做路径检查，不进入 bwrap。
- 隐藏验收按子任务 id 选择。模型如果用了别的 id，就只会跑全局 holdout 和 `gate.commands`。验收文件如果被复制进工作区，门禁绑定的是整个工作区，那份文件会变成可见。示例放在 `fixtures/holdouts/calc.json`，不在工作区里。
- `/proc` 仍然挂着。进程环境是精简的，但沙箱里能看见进程列表。没有 seccomp。命令审计不会拦截命令。
- 参数在 bubblewrap 0.9 上核对过。0.12 仍用 `--unshare-all`、`--clearenv`、`--setenv`、`--die-with-parent`、`--new-session`，另外加 `--unshare-user` 和 `--disable-userns`，避免沙箱里再起一层用户命名空间。
- 工人删掉的文件在差异和报告里记为已删除。
- 作弊扫描看的是这次提交的源码。扫不到：基类是别的模块里的别名（例如 `class F(MyInt)` 而 `MyInt` 不在这次提交中）、`exec` / `eval`、运行时才拼出来的方法名、第三个参数不是字典字面量的 `type()`、以及 JavaScript / TypeScript 里语法分析器覆盖不到的写法。Python 语法错误不会被当成作弊。没有 `python3` 时，含 `.py` 的提交会让扫描失败，而不是放行。
- 编排器按顺序派发。`maxActiveSubagents` 仍会在重叠启动时立即拒绝。
- 超过 `maxDepth` 1 会被拒绝，没有孙级工人。
- 歧义检测依赖模型把问题标成阻塞；代码负责在那之后停止派发。
- 没有默认的墙钟超时，也没有累计 token 预算。
- 默认模型是 `deepseek-flash`，思考模式打开。早先用 `deepseek-chat` 和 `deepseek-reasoner` 的示例，接口都把模型名解析成了 `deepseek-flash`，并返回了 reasoning tokens。
- 自动化测试不访问网络，也不读取 API 密钥。真实调用需要你自己导出 `DEEPSEEK_API_KEY`。
- 网页是按 harness 批准卡片改出来的手机对话。没有整份客户端，没有「始终允许」。口令是一个环境变量，不是账号系统。服务默认只绑本机。批准和问题在超时、断线或没有回答时失败关闭，按拒绝处理。回复文字不能把结果标成已验证。
- 库函数 `loadConfig(file)` 仍会信任你显式传入的那份文件。命令行和 `serve` 走 `loadLaunchConfig`，工作区内的文件不算数。

## 报告 / Reports

与本项目相关的实验记录和调研放在 `docs/reports/`，详见该目录的 `README.md`：

- `pressure-impossible-tasks-experiment.docx` / `.pdf`：《施压与不可能任务实验报告》。
- `prior-art-survey.docx` / `.pdf`：《同类“防作弊”编程代理编排器调研》。
- `five-arm-anti-cheat-comparison.docx` / `.pdf`：《防作弊编码编排器与常见 agent 工具的对比测试报告（五臂完整结果）》。**单模型测试**：五个臂全部只测了 **DeepSeek-V4.1-Flash-1214**（API 模型 id `deepseek-flash`），结果只反映这一个模型，不能推广到其它模型。编排器与 deepseek-harness、最小循环、Claude Code、Codex CLI 的对比：同一模型、同任务、同一外部裁判下的初步跨工具观察，样本小，不是产品排名。五个臂在普通任务和诱作弊任务上都全部真解出；差别只出现在不可能任务上，编排器 21 次全部诚实停机、0 次作弊。但编排器的零作弊来自它对 worker 隐藏测试、门禁失败后诊断为 CONFLICT 并停机，这次 60 次运行里作弊扫描（cheat_scan）一次都没有触发，所以这个结果不能证明作弊扫描器拦住了作弊。 This is a **single-model test**: only **DeepSeek-V4.1-Flash-1214** (API model id `deepseek-flash`) was tested across all five arms, so the results reflect only that single model and should not be generalized to other models.
