# Cozy Preset

[English](README.md) | 简体中文

Cozy Preset 是 DeepSeek Harness（DSH）的运行模式插件，基于官方 PTC 模式，提供 Cozy Solo 和 Cozy Lead 两种运行模式。两者只有提示词不同

我希望 Agent 在开始复杂工作前能和我充分沟通，工作过程中主动汇报进度，即使任务持续很久，也能随时查到之前讨论过的细节。Cozy 主要围绕这几点设计

Cozy 主要通过系统提示词改变 Agent 的工作方式，实际效果取决于模型对提示词的遵循程度。Cozy 没有针对特定模型做优化，也不以减少 token 消耗为目的。所有内置预设都可以在插件设置中查看和复制，副本可以自由修改

- **Cozy Solo**：主 Agent 自己完成大部分工作，只把规模较大且能独立完成的部分交给子 Agent。适合大多数任务
- **Cozy Lead**：主 Agent 负责和你沟通、拆分任务、协调子 Agent 和检查结果，具体工作主要交给子 Agent。适合给主 Agent 配置能力更强的模型，给子 Agent 配置成本更低的模型，见[子 Agent 模型](#修改设置)

## 和官方 PTC 模式的区别

我认为在任何任务中，PTC 都比标准模式好，因此 Cozy 基于 PTC 模式实现

具体来说，在 PTC 模式下，Agent 可以在一段代码中调用多个工具，把上一个工具的输出直接交给下一个工具处理。代价是需要向 Agent 详细说明这种特殊的工具调用方式，常驻提示词会长一些

在 PTC 的基础上，Cozy 做了以下改动：

- 修改系统提示词。Agent 根据任务成本和需求的明确程度决定是否先和你讨论具体做法，工作过程中主动汇报进度。需要你做决定时，先说明情况，再给出几个选项。内置的提问方式比较简单，与 `grillme` 等专用技能兼容。需要深入讨论需求时，更推荐使用这类技能
- 增加会话笔记。Agent 可以记录和更新后续工作需要的信息，上下文压缩后仍能取回笔记原文
- 支持自定义提示词预设，主 Agent 和子 Agent 的提示词可以分别修改
- 子 Agent 的模型和推理强度由你在 Cozy 设置中指定，不再由 Agent 在每次委派时自行选择。Cozy 不受 DSH 原生插件**子智能体**中**模型选择**设置的影响
- 增加 `/creator` 命令，可以在已有会话中开关 DSH 创造模式
- 增加**吱一声**功能。主 Agent 连续多步没有回复时，提醒它简短汇报进度
- DSH 原生的网页搜索和网页抓取工具可以分别开关，方便换用第三方网页服务
- Cozy 只支持一层委派，子 Agent 不能再创建子 Agent。这是我的个人偏好，也是我对多 Agent 协作的理解。如果你的看法不一样，欢迎在 [Discussions](https://github.com/Error0Function/dsh-cozy-preset/discussions) 说明，也可以自行 fork 修改
- 移除了官方的目标、计划模式和工作流工具。我认为这三项功能做得还不够好

## 安装

以下命令以安装到 `web` profile 为例。要安装到 Desktop 或 headless，将命令中的 `web` 换成 `desktop` / `headless` 即可

从 npm 安装：

```sh
dsh plugin --profile web add dsh-cozy-preset
```

从 GitHub 最新发行版安装：

```sh
dsh plugin --profile web add https://github.com/Error0Function/dsh-cozy-preset/releases/latest/download/dsh-cozy-preset.tgz
```

也可以先下载 `dsh-cozy-preset.tgz`，再用本地路径安装：

```sh
dsh plugin --profile web add ./dsh-cozy-preset.tgz
```

在 Web 或 Desktop 中，可以打开**插件 → 添加插件**，以 `file:` 为前缀填入这个文件在 DSH 所在电脑上的绝对路径安装，如 `file:C:/dsh-cozy-preset.tgz`

还可以从 Git 源码安装。安装时会下载开发依赖并在本机构建，比上面的方式慢：

```sh
dsh plugin --profile web add "git+https://github.com/Error0Function/dsh-cozy-preset.git"
```

pnpm 默认不运行 Git 依赖的构建脚本，所以第一次会失败，并打印一个包含提交哈希的键。把这个键加到 DSH 提示的 `pnpm-workspace.yaml` 的 `allowBuilds` 下，值设为 `true`，再运行一次同样的命令。以后更新到新的提交时，需要重新允许

卸载时，在**插件**页面操作，或运行 `dsh plugin --profile web remove dsh-cozy-preset`

## 使用

### 选择模式

新建会话，在模式列表中选 **Cozy Solo** 或 **Cozy Lead**

### 会话笔记

会话笔记是一份保存在 DSH home 中的明文文档，Agent 通过 `cozy_notes` 工具读写笔记。具体记录什么、怎么记录，由提示词预设决定

每个会话的笔记互相独立。通过 `subagent_fork` 派生会话时，子会话获得一份父会话当时的笔记副本，之后双方的修改互不影响。通过 `subagent` 新建的会话从空白笔记开始

删除会话会一并删除对应的笔记，归档不会。Cozy 启动时也会清理已删除会话遗留的笔记

### DSH 创造模式

在 Web 或 Desktop 中输入 `/creator`，可以开关当前会话的 DSH 创造模式，下一轮生效。每个会话的开关互相独立

在当前版本中，除系统提示词外，Cozy 创造模式和官方创造模式没有区别。开启后，Agent 可以使用 DSH 提供的 `cordis_inspect`、`plugin_manager`、`plugin_market` 工具和 `dsh-doc` 技能。每次开启或关闭时，Cozy 都会向 Agent 发送一条消息，告知当前状态

开关创造模式会改变模型收到的工具定义，可能降低前缀缓存命中率，不建议频繁切换

### 吱一声

Cozy 的提示词要求 Agent 在工作过程中主动汇报进度，但有些模型并不总能做到

开启**吱一声**后，Cozy 会统计主 Agent 在一轮中连续多少步没有回复。达到**触发步数**（默认 16）后，Cozy 会在下一步提醒主 Agent 简短说明当前进展，然后重新计数

吱一声只对主 Agent 生效。提醒内容可以在预设的**吱一声**段修改

较新版本的 DSH 提供了可选插件**时间线**，部分功能与吱一声重合。如果已经在使用时间线，可以根据需要关闭吱一声

### 修改设置

在 Web 或 Desktop 中打开**插件**，选择 **Cozy 运行模式**，设置在插件说明下方。**模式设置**和**预设库**分别保存，在两者之间切换不会丢失未保存的修改

在**模式设置**中：

- **显示名称**：修改两个模式的显示名称，不影响模式 ID。两个模式不能重名
- **提示词预设**：为两个模式分别选择提示词预设
- **子 Agent 模型**：默认跟随主 Agent。可以指定提供方和模型，模型支持时还可以设置推理强度
- **笔记字数阈值**：默认 6000。超过阈值后，Cozy 会提醒 Agent 精简笔记。局部修改必须减少字数，全文重写不能增加字数
- **网页工具**：分别控制 DSH 原生的**网页搜索（web_search）**和**网页抓取（web_fetch）**，默认均开启。提供方和密钥仍在 DSH 的**网页搜索与获取**插件页配置
- **吱一声**：默认开启，触发步数默认为 16

笔记字数阈值在下次读写笔记时生效。提示词预设、子 Agent 模型、网页工具和吱一声的修改从下一轮生效。修改模型不会影响已经在运行的子 Agent

在**预设库**中，可以复制已有预设，分别修改主 Agent 和子 Agent 的提示词。内置预设只读

新建的副本需要在**模式设置**中选中并保存后才会使用，之后直接修改并保存副本即可。删除正在使用的副本后，对应模式会恢复使用自己的内置预设

**工作风格**段可以使用 DSH 已注册的 `{{name}}` 变量。**吱一声**段中的 `{{steps}}` 会替换为触发步数

## 配置

也可以直接在 profile 或 DSH home 的 `cordis.patch.yml` 中配置：

```yaml
- id: agent-preset-registry
  config:
    default: cozy-solo

- id: dsh-cozy-preset
  config:
    soloDisplayName: Cozy Solo
    leadDisplayName: Cozy Lead
    soloPromptPreset: cozy-solo-default
    leadPromptPreset: cozy-lead-default
    notesWordLimit: 6000
    webSearch: true
    webFetch: true
    speakUp: true
    speakUpSteps: 16
    subagentModel:
      provider: my-provider
      model: my-small-model
```

- `default`：DSH 的默认模式，可修改成 `cozy-solo` 或 `cozy-lead`
- `soloDisplayName`、`leadDisplayName`：两个模式的显示名称，默认为 `Cozy Solo` 和 `Cozy Lead`。留空则使用默认值。手写配置中两个名称相同时，Cozy 会发出警告并恢复两个模式的默认名称
- `soloPromptPreset`、`leadPromptPreset`：两个模式使用的提示词预设。找不到所选预设时，使用该模式的内置预设
- `subagentModel`：子 Agent 的 `provider` 和 `model`，需要时加 `reasoningEffort`。省略时，子 Agent 使用启动它的 Agent 当前的模型
- `notesWordLimit`：会话笔记的字数阈值，默认 `6000`
- `webSearch`、`webFetch`：分别控制网页搜索和网页抓取，默认均为 `true`
- `speakUp`、`speakUpSteps`：吱一声开关和触发步数，默认为 `true` 和 `16`

补丁条目会整体替换 `config`，要保留的设置都要写出来

## 关于 DSH 更新

Cozy 当前基于 DSH `0.3.0-rc.2` 开发

**当前兼容范围：`0.3.0-rc.1` 至 `0.3.0-rc.2`**（以官方原版 DSH 为准，平台支持与 DSH 一致）

Cozy 的最低支持版本参考最新 DSH Go 项目内置的 DSH 版本，开发版本跟随 DSH 官方更新，包括预发行版。两者之间的所有官方发行版本都会保持兼容

我没有写死支持的最高版本。DSH 发布新版本后，如果没有兼容性问题，就可以直接使用，不需要我专门发布一个只修改版本声明的 Cozy 更新，你才能继续使用 Cozy

我会持续检查 Cozy 和最新版本 DSH 的兼容性，有需要就做适配

## 开发

使用 Node.js `^24.22.3` 或 `>=26.13.1` 和 pnpm `12.23.0`。运行 `pnpm install --frozen-lockfile` 安装依赖，再运行 `pnpm pack`，安装包就在仓库根目录

如果要跑 `pnpm test`，第一次先用 `pnpm run test:web -- --install-browser` 安装 Chromium

## 许可

MIT
