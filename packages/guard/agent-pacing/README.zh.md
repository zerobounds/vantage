---
description: "长时间运行的智能体节奏守卫——阶段性总结检查点、阅读预算、读取工具引导、每个委派领域只归一个子智能体，以及子智能体发现的回传——供选择、配置或排查该插件的用户和维护者参考。"
kind: "package-reference"
---

# @deepseek-ai/dsh-agent-pacing

[English](README.md) | 中文

## 概述

本包让长时间运行的智能体停下来交代自己的进展，并避免整支队伍的发现被丢掉。八个守卫都作用在计数边界上，而不是依靠常驻指令：每 15 次工具调用插入一条阶段性总结提示；阅读预算先要求总结、随后拒绝继续阅读；拒绝只用于读取单个文件的 bash 命令；归属表让每个委派领域只归一个子智能体；检查主控的回答是否带上了子智能体报告的内容；要求作为候选打开的文件在给出结论前被完整读过；要求在打开同一目录下的第二个文件之前先检索该区域；并在一次运行耗用的阅读额度很少就给出结论时，要求它说明自己的覆盖范围。计数按智能体分别统计，并在新的用户消息到来时清零。**`dsh` 基础 bundle 只依赖本包，并不启用它**——没有任何 bundle 配置了 `agent-pacing` 条目，因此在添加该条目之前，这里的每个守卫都不会生效。条目见下文。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发笔记](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当智能体无人看管地连续执行数百次工具调用时——无论单独运行还是成队运行——都适合挂载本插件。无需额外接线：`dsh` 基础 bundle 已经在运行它，默认值适用于长时间的审计或评审会话。当某个部署希望检查点来得更早、阅读预算更紧，或希望守卫只提示而不拒绝时，再调整下面的计数。

### 何时选择它

当一次运行的失败模式是只顾阅读而不下结论，或一支队伍的失败模式是领域重叠、主控不做综合时，选择它。以下情况请避免：对话轮次短且需要交互时——检查点在未达计数前不会触发，但阅读预算的拒绝和 bash 拒绝可能让逐步驱动智能体的用户感到意外；以及部署要求每次工具调用都无条件成功时，因为五个守卫中有三个默认采取拒绝。

### 设置计数与力度

把下面这段加入某个 bundle 的 `cordis.patch.yml` 即可启用这些守卫；没有它，本包只会被打包和安装，而永远不会被加载：

```yaml
- name: '@deepseek-ai/dsh-agent-pacing'
  config:
    checkpointEveryCalls: 15      # 0 turns the checkpoint off
    readBudgetTokens: 120000      # 0 turns the intake axis off
    contextFractionBudget: 0.7    # 0 turns the context-window axis off
    bashFileReads: deny           # deny | warn | off
    duplicateScopes: deny         # deny | warn | off
    relayFindings: true
    churnRouting: true
    wholeFileBeforeConcluding: true
    unguidedReadsPerArea: 1       # 0 turns the area guard off
    areaSweeps: deny              # deny | warn | off
    earlyStopFraction: 0.33       # 0 turns the coverage ask off
    earlyStopMinFiles: 1
```

任何计数设为 0 即关闭对应守卫，`deny`/`warn`/`off` 决定两个拒绝型守卫的力度。`readTools`、`bashTools` 和 `subagentTools` 是调用时对工具名生效的 `*` 通配模式，因此匹配不到任何已注册工具的模式依然合法。配置错误会在插件加载时直接报错，而不会静默回退。

### 按近期变更路由队伍

在主控首次委派时，守卫会给出下面的方法，这是把一支队伍指向真正发生过改动的代码的最轻量做法：

```sh
git log --since=1.month --name-only --pretty=format: | sort -u
```

加上 `-- <path>` 可限定范围，`--since=2.weeks` 可收窄时间。设置 `churnRouting: false` 即不再提示。

<a id="understand-the-implementation"></a>
## 理解实现

一个 Cordis 插件，没有服务，也没有 `ctx` 键。它在五个已有接缝上观察与决策：

| 接缝 | 守卫 |
|---|---|
| `tools/post-execute` | 统计模型直接发起的调用次数与输出字节数；以 `additionalContexts` 附上检查点、阅读预算、变更路由与归属表提示 |
| `tools/pre-execute` | 拒绝 bash 文件读取、重复的委派领域，以及超出预算后的读取 |
| `session/event`（`assistant/message`、`turn/start`） | 从已记录的 `usage` 读取计费 prompt 规模，并接受已写出的总结 |
| `subagent/end` | 从子智能体的收尾消息构建可追踪的报告 |
| `agent/turn-stopping` | 当主控准备结束一轮却丢掉了某份报告时，推动它继续 |

`src/meter.ts` 保存按智能体的计数。它的额度设计取自 `@deepseek-ai/dsh-zerobounds` 中的按会话花费计量器（`src/budget.ts`）：每个主体一份额度、`over()` 作为唯一判定、`continue` 只按一个配置区块增长额度。那个计量器按顶层 session 统计计费 token 并在达到上限时询问用户，因此无法回答“这个智能体读得够不够”——它没有按智能体或按工具输出的维度，而子智能体与父级共用一行。本计量器补上该维度，并改为询问模型。这里没有引入第二个 token 计数器：上下文窗口维度读取的是智能体循环已在每条 assistant 消息上记录的 `usage`，也正是花费计量器所消费的同一份输入。

`src/bash-reads.ts` 识别整条管线都只是对恰好一个文件做朴素读取的命令。`src/scopes.ts` 按有效词而非字符串比较委派领域，因为主控会用“netdev subsystem”和“audit netdev drivers”描述同一个领域。`src/findings.ts` 提取一份报告点名的路径、符号与常量，并在主控的回答提到其中之一时视为已带上；没有点名任何东西的子智能体不会产生报告，因此否定结论永远不会迫使主控继续干活。

每一次拒绝都给出出路，阅读预算的拒绝在 `maxConsecutiveDenials` 之后让行。不设上限的强制继续是死锁而非守卫——这正是 `packages/experimental/hooks-claude-code/src/index.ts` 中 `TODO(stop-loop-guard)` 为阻断式 Stop 钩子记录的同一个隐患。

<a id="further-exploration"></a>
## 延伸阅读

- [`packages/guard/repeat-tool-reminder`](../repeat-tool-reminder/README.zh.md) —— 本包形态所参照的同组提示型守卫。
- [`packages/core/tools`](../../core/tools/README.zh.md) —— `tools/pre-execute` 与 `tools/post-execute` 瀑布流，以及 `PreToolDecision`/`PostToolDecision` 联合类型。
- [`packages/core/agent-loop`](../../core/agent-loop/README.zh.md) —— 轮次与步骤边界、`agent/turn-stopping`，以及 `additionalContexts` 如何进入下一次请求。
- [`packages/subagent/subagent`](../../subagent/subagent/README.zh.md) —— `subagent/end` 生命周期边，以及子智能体的收尾消息如何到达父级。

<a id="model-experience"></a>
## 模型体验

### 阶段性总结上下文消息

#### 模型看到什么

每满 `checkpointEveryCalls` 次模型直接发起的工具调用后，一条 `notice` 形态的上下文会随该次调用的结果到达，并给出当前累计次数。不会向任何工具 schema 添加内容，也不注册系统提示段落。

##### 检查点提示

```markdown
<count> tool calls so far. Before the next one, write a short interim note covering:
- what you have established
- what is still open
- whether the lead you are on is still worth following, or you should switch or stop
A few lines is enough. Then carry on.
```

#### Token 影响

未达计数前为零 token。每条提示都是该智能体保留的历史记录，并在每个倍数处重复出现。

#### KV Cache 影响

仅追加；提示位于可复用请求前缀之后，不会使现有条目失效。

### 阅读预算上下文消息与拒绝

#### 模型看到什么

在越过任一预算维度的那次调用上，一条 `notice` 上下文会要求做总结。随后对 `readTools` 工具的调用会被以下文文本拒绝，最多 `maxConsecutiveDenials` 次，之后读取照常进行且不再提示。Token 数字按 `k`/`M` 取整。

##### 阅读预算提示

```markdown
You have taken in about <tokens> tokens of tool output, past the <budget> read budget. Write down what you have established from it before reading more, so the conclusion survives when this output falls out of context.
```

##### 阅读预算拒绝

```markdown
Read budget reached: about <tokens> tokens of tool output. Reply with what you have established so far — findings, not a list of files you opened — and the budget extends by another block for the step after that.
```

#### Token 影响

未超预算时为零。每次越过产生一条提示，每次被拒调用产生一条拒绝结果，均为保留的历史记录。被拒调用返回拒绝文本而非其输出，因此相比放行该次读取，一次越过反而减少了保留的 token。

#### KV Cache 影响

仅追加；两种形态都位于可复用请求前缀之后。

### bash 文件读取拒绝

#### 模型看到什么

当 `bashTools` 调用的整条命令都只是对一个文件做朴素读取时，会在派发前被拒绝，并给出替代调用。进行过滤、聚合、重定向、串联、替换或通配的命令永不会被拒绝。设为 `bashFileReads: warn` 时，调用照常执行，随后附上一条 `notice` 上下文。

##### bash 文件读取拒绝

```markdown
Use the `read` tool for file contents: read({ file_path: "<path>" }).
It paginates, and it tells you the file's total length and the offset to continue from. By contrast, bash output is truncated to its last 64 KB without reporting how much was dropped, so a long `cat`/`head`/`sed -n` silently returns the end of what you asked for.
Keep bash for commands whose output is not a file.
```

#### Token 影响

对所有不落入该形态的命令为零。被拒调用以该文本代替命令输出返回。

#### KV Cache 影响

仅追加；派发前拒绝只增加一条工具结果，不改动任何更早的请求 token。

### 委派上下文消息与拒绝

#### 模型看到什么

主控首次委派时给出变更路由方法。后续委派时给出归属表，列出每个已认领领域及其子智能体。若某次委派的 `description` 与已认领领域在较短标签的有效词上重叠达到 `scopeOverlap`，则连同归属表一并拒绝；在 `duplicateScopes: warn` 下则放行并附上重叠提示。

##### 领域重复拒绝

```markdown
"<scope>" is already owned by <agent>. Two sub-agents on one area re-cover the same ground.
Areas already claimed:
- <scope> — <agent>
Give this one an area nobody holds, or wait for <agent> and read its report.
```

#### Token 影响

对不做委派的轮次为零。每个主控每轮一条方法提示，后续每次委派一张表，均为保留的历史记录，且规模受已认领领域数量限制。

#### KV Cache 影响

仅追加；表格按每次委派重新渲染，而不是替换更早的副本。

### 丢失发现的推动

#### 模型看到什么

当主控准备结束一轮，而其回答没有点名任何上报子智能体所点名的内容时，该轮会多运行一步，并向主控发出下面两种文本之一。它每轮最多触发 `maxForcedContinuations` 次，且对收尾消息未点名任何路径、符号或常量的子智能体永不触发。

##### 未上报发现提示

```markdown
Your answer did not carry <n> sub-agent reports it should have. Unmentioned:
- <area>: <opening of that report>
Fold what they found into your answer, or say explicitly why it does not belong there.
```

##### 空回答提示

```markdown
You ended the turn without an answer, after <n> sub-agents reported to you. Write the verdict: what was found, where, and what it means.
```

#### Token 影响

除非某个子智能体上报了发现而主控的回答遗漏了它，否则为零。每次强制继续产生一条提示和一次额外的模型调用；引用的开头各自限制在 160 个字符。

#### KV Cache 影响

仅追加；被推动的输入位于可复用请求前缀之后，额外那一步会复用它。

### 抽样文件的推动

当智能体检索过某个文件，或只读取了其中一段行范围时，该文件算作「抽样」；只有取走整个文件才算「读过」。在回合即将结束时，若仍有抽样文件未读完，智能体会被推动一次，并列出这些文件，次数受 `maxForcedContinuations` 限制。已被完整读过的文件不会再次列出，两种顺序都如此：看过就是看过，之后再对它执行一次 grep 并不会让它变回没看过。

这个守卫源自一项实测：某个模型在 13 次真实规模的审计会话中，341 次涉及文件的命令里只有 1 次是完整读取。它选对了文件——13 次会话全部以结构探查开场，有缺陷的文件在 8 个文件中排在第 3 到第 5 位——然后对它做 grep，抽查三四个窄窗口（覆盖该区域的 2-23%），就此离开。而当把同一个文件整篇交给它时，3 次人工判定中有 3 次给出了经核实的缺陷。一种在 341 次命令中只出现 1 次的行为，不足以让训练去强化，因此这里采用的是策略，而不是倾向。

### 区域扫描拒绝

在一个目录中打开的第一个文件是自由的：读一个文件正是了解这个区域的方式。若此后没有做过任何检索，打开同一目录下的第二个文件会被拒绝；而在任意位置做一次检索即可解除所有区域的限制，因为一次覆盖整棵树的 grep 对每个目录都有帮助。

它在阅读预算之后才拒绝，因为预算耗尽并不能靠检索来解决；并且当预算刚刚让路时它会退让——拦下另一个守卫特意放行的调用，等于用第二只手把智能体按在原地。它自身也有一道让路机制，阈值为 `maxConsecutiveDenials`，并由一次真正的检索重置。

支撑它的实测数据，来自同一个模型在陌生代码树中的盲查：

```
hw/i2c    (11k lines)   48 turns   47 reads    1 grep   0 findings
hw/scsi   (200 cap)    200 turns  199 reads    1 grep   0 findings, no verdict
whole tree (300 cap)   300 turns  271 reads   47 greps  0 findings
```

能在盲查中真正找出缺陷的模型，比例恰好相反——91 次检索对 30 次读取，并找到一个经核实的真实缺陷。差别在顺序，而不在耐力：先读后搜意味着永远形不成那个能告诉你该找什么的假设，于是每个文件都只凭文件名被打开，读到的内容也不会改变接下来打开哪个文件。线索既不会形成，也不会被排除。

### 过早结束时的覆盖范围追问

如果一次运行打开过文件，却在耗用的阅读预算不足 `earlyStopFraction` 时就给出结论，它会被追问一次——次数受 `maxForcedContinuations` 限制，并与上面几种推动共用这一额度——要求它说明自己覆盖了什么、又遗漏了什么。该守卫需要设置 `readBudgetTokens`，因为它是以此为基准来衡量的。

它追问的是范围，而不是禁止否定结论。「我看过的那部分里没有问题」是一个诚实的回答；而在 83 个文件根本没被打开的情况下说「这里没有问题」则是另一回事，可一个两者都不说明的回答会让这种差别完全看不出来。

实测数据：给定 100 个按真实路径组织的真实文件、其中一处真实缺陷，以及 200 轮的预算，某个模型在 15 次会话中全部报告未发现缺陷，期间只打开了 100 个文件中的 0 到 17 个，并在耗用预算的 3%、5%、8%、9.5%、9.5%、10%、10.5%、11.5%、12.5%、14%、14.5%、19%、20.5%、22% 和 26.5% 时就停了下来。它并不是不擅长排序——唯一一次打开目标文件的会话把它排在了 100 个文件中的第 3 位，而随机期望是第 50 位——而且它会检索整棵代码树，并非凭文件名猜测。它只是先停下了，而结论里从不提这一点。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

这些限制说明了守卫不适用的场合。它们是本包当前的约束，而非任务清单。

- **“带上了发现”是按 token 重叠判定，而非按理解判定** —— 主控若点名了正确文件却得出了错误结论，仍会通过检查。守卫能判断某个发现被说出后再也没被提起，但无法评判一份综合的质量。
- **已写出的总结按长度而非内容被接受** —— 任何不少于 `synthesisMinChars` 且未调用读取工具的 assistant 文本都会解除阅读封锁，因此一段冗长的开场白也能换来下一个区块。
- **领域标签按派生顺序与子智能体绑定** —— `subagent/end` 不携带子智能体名字，因此一批并发委派可能把错误的领域标签贴到某份报告上。受影响的只是提示中的标签，绝不影响发现是否被追踪。
- **归属表仅存在于进程内且按轮计算** —— 它不持久化，因此恢复后的 session 需重新认领；而在第一次扫完之后有意对同一领域做第二轮，在下一条用户消息到来前仍会被拒绝。
- **纯大写词不作为证据** —— 常量模式要求含下划线或数字，因此只点名 `ENOMEM` 的报告不会产生可追踪的发现。若不作此要求，该模式会匹配到大写书写的英文，把“NOTHING FOUND”当成一个发现。
- **命令中含 `$` 的单文件读取交还 bash** —— `$` 会直接判定命令不适用，以免把 `cat $HOME/x` 当成字面路径，代价是也放过了 `sed -n '40,$p'`。
- **摄入量估算是字节数除以 `bytesPerToken`**，并非分词器结果；权威数字由上下文窗口维度提供，且仅在提供方上报了 `usage` 和上下文窗口时才有。
- **压缩不会重置计量器** —— 发生过压缩的运行仍保留其调用次数与摄入量，因此被压缩过的智能体可能被要求总结已不在其上下文中的工作。
- **没有按树的汇总** —— 计数按智能体统计，因此十个各自都未超阅读预算的子智能体仍可能耗尽共享的上下文窗口；`@deepseek-ai/dsh-zerobounds` 中的按会话花费计量器仍是唯一覆盖整棵树的上限。
- **`packages/experimental/forge-session` 中的 `simpleCommands` 与 `src/bash-reads.ts` 有重叠** —— 它已能解析 shell 命令，并把 `head`/`tail`/`cat` 识别为过滤器。把它提升到非 experimental 包并共用的工作暂缓：本守卫还需要识别 `sed` 行范围，且 `guard/*` 包不应依赖 `experimental/*`。

<a id="dev-note"></a>
### 开发笔记

<details>
<summary>面向维护者的工作上下文 —— 点击展开</summary>

本开发笔记是面向维护者的工作上下文：尚未定论的开放问题与方向。它明确不具权威性——已发布的行为、限制与既定理由见上面各节以及包代码。

为什么这些守卫作用在计数边界上而不是添加指令：文字路线已被测量过两次，都没有带来变化。`read` 而非 `cat` 的系统提示句自[读取指引笔记](../../../.agents/notes/implemented/bug-fix/2026-10-26-read-guidance-line-ranges.zh.md)起就已发布，该笔记记录其 Pass@1 实测为 −0.03pp；另有一轮训练两次尝试探索类规则，同样没有变化。那一轮中真正改变了数字的，是在第 15 次工具调用处注入的一条提示，而检查点守卫在此正是重建了那个设计。

开放问题：一旦有了实地证据说明词重叠判定误判的频率，`duplicateScopes` 是否应把默认值从 `deny` 改为 `warn`；阅读预算的拒绝是否应当升级为直接结束该轮而不是让行；以及丢失发现的检查应按轮还是按顶层 session——当前把某个发现推迟到后续轮次的主控会通过检查。

</details>
