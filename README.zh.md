# Cozy Preset

[English](README.md) | 简体中文

Cozy Preset 是 DeepSeek Harness（DSH）的运行模式插件。它以 DSH 官方的 PTC 模式为基础，提供两种新模式：Cozy Solo 和 Cozy Lead，两个模式基底一致，仅提示词存在区别

Cozy 希望实现人与 Agent 之间更好的沟通，通过任何事都先讨论清楚再开始做、过程中要求 Agent 持续汇报进度、长程任务中始终存在不会被压缩的信息源三点实现

Cozy 实现思路朴素，作用机制基本仅靠系统提示词实现，因此强制力度较软

没有黑科技，没有针对特定模型设计，也没有写下一大堆要求效率的提示词，因此省不了 token，Agent 不是许愿机，工作效率应该由你对项目的了解和掌控、你和为你工作的Agent的认知对齐程度决定，如果有任何需要，在设置中修改并自定义自己的Cozy系统提示词即可

- **Cozy Solo**：主 Agent 自己完成大部分工作，只在任务条件清楚、能独立完成时交给子 Agent。适合大部分情况
- **Cozy Lead**：主 Agent 负责和你沟通、拆分任务、协调子 Agent，并验收每份结果，具体工作主要交给子 Agent。适合高低搭配：主 Agent 用能力强的模型，子 Agent 用便宜量大的模型，见[子 Agent 模型](#修改设置)

## 和官方 PTC 模式的区别

PTC 是个好模式，我认为它可以完全取代标准模式。它的缺点是常驻提示词较长，因为要向 Agent 完整说明 PTC 工具用法。Cozy 承认并继承它的优缺点，没有尝试解决缺点

在 PTC 的基础上，Cozy 做了以下改动：

- 换了一套系统提示词以改变DSH默认的 Agent 工作风格。遇到复杂任务，Agent 会先和你商量具体做法，你了解并同意后再动手，做的过程中持续向你汇报，不会埋头一直干。需要你做决定时，它先说明情况，再给几个选项让你选（这部分设计较为简易和保守，兼容grillme等这类专用skill，喜欢这种交互方式的还是更推荐使用专门的skill）
- 增加会话笔记。Agent 会主动记录和更新笔记，笔记内容仍然会被上下文压缩覆盖，但 Agent 可以随时取回原文，实现关键信息长程不忘，同时若干需持久化的信息不用散落在电脑各处
- 提示词开放自定义和保存成预设。默认提示词可直接在插件设置页查看，复制成新的预设自己修改或者完全编写自己的预设，随你
- 子 Agent 的模型和推理强度可以在插件页面直接指定。对0.2.3以下版本的DSH用处较大，0.2.3以后官方已经原生支持该功能
- 新的 `/creator` 命令可以在已有会话中开关 DSH 创造模式。不用为此新建会话
- 增加**吱一声**功能。主 Agent 连续多步只思考和调用工具，没有反馈/进度汇报时，提醒它进行简短汇报再继续。默认开启，可在插件设置中关闭
- 官方网页工具（`web_search`、`web_fetch`）可在插件设置中分别开关，方便换用自己的第三方网页服务
- 禁止子Agent再新建子子Agent，我不认为超过一层的 Agent 链有实际价值，如果你确实需要，可以在 [Discussions](https://github.com/Error0Function/dsh-cozy-preset/discussions) 反馈，说明原因，或者自己fork写自己的修改版
- 移除了官方的目标、计划模式和工作流工具。我个人认为这三项目前做得还不够好

## 安装

支持 DSH `0.2.2-rc.1` 及以后的所有版本。更早的版本理论上也能用，但没有测试。我没有限制最高版本，新版 DSH 向后兼容时可以直接使用，确实需要适配时我会更新

以下示例命令以安装到 `web` profile 为准，要装到 Desktop，把命令中的 `web` 换成 `desktop` 即可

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

新建会话，在模式列表中选 **Cozy Solo** 或 **Cozy Lead**。安装 Cozy 不会改变默认模式

### 会话笔记

只是个保存在 DSH home 中，以明文存储的文档，以单独的CRUD工具 `cozy_notes` 提供给 Agent 使用，Agent 默认用法见内置预设，需要调整自己改就行

每个会话的笔记独立，用 `subagent_fork` 派生的会话会复制父会话的笔记作为副本

删除会话会自动删除对应的笔记，归档不会。每次启动DSH会进行一次扫描以解决可能的漏删

### DSH 创造模式

原理是开启 `cordis_inspect`、`plugin_manager`、`plugin_market` 三个官方工具，注册 `dsh-doc` 技能到技能列表中，然后发条消息提示 Agent 创造模式已开启，关闭则相反，基本和官方的创造模式差不多，官方创造模式能干什么，用 Cozy 开启的创造模式就能干什么

在 Web 或 Desktop 输入 `/creator` 指令实现开关。输入后下一轮开始生效，每个会话的开关互相独立

增减工具需要修改工具schema，而schema是系统提示词的一部分，位于上下文最顶层，因此开关会破坏前缀缓存，不建议频繁切换

### 吱一声

虽然Cozy的提示词有要求 Agent 在工作时注意给用户反馈，但这样的约束还是太软了，所以想了个简单有用的办法，也就是吱一声。Cozy 会计算主 Agent 在一轮中连续多少步没有正文消息。达到**触发步数**（默认 16）后，Cozy 在下一步给 Agent 注入一条提醒，要求简短说明当前行为和进展，然后继续工作，之后不断循环

只对主Agent有效，提醒内容可以在预设中的**吱一声**段查看和自行修改

### 修改设置

在 Web 或 Desktop 打开**插件**，选择 **Cozy 运行模式**，设置在插件说明下方。改完后点**保存**，从下一轮开始生效

在**模式设置**中：

- 用**提示词预设**为两个模式分别选择预设
- **子 Agent 模型**默认跟随主 Agent。选**指定**后，可以设置供应商和模型，模型支持时还可以设置推理强度
- **笔记字数阈值**：笔记超过这个字数后，Cozy 会提醒 Agent 精简。之后 Agent 只能减少笔记字数，不能再增加，直到回到阈值以下
- **网页工具**：分别控制是否启用**网页搜索（web_search）**和**网页抓取（web_fetch）**，默认均开启。提供方与密钥仍在 DSH 的**网页搜索与获取**页配置
- **吱一声**：默认开启。**触发步数**指主 Agent 连续多少步没有返回正文，达到后向主Agent注入一段提醒，默认 16

在**预设库**中，可以复制内置预设或新建全新预设，以修改主 Agent 或子 Agent 的各段提示词。改好的预设需要回到**模式设置**中选中并保存才会使用。删除正在使用的副本后，对应模式改回内置预设

**工作风格**段可以使用 DSH 已注册的 `{{name}}` 变量。**吱一声**段中的 `{{steps}}` 会替换为触发步数

## 配置

也可以直接在 profile 或 DSH home 的 `cordis.patch.yml` 中配置：

```yaml
- id: agent-preset-registry
  config:
    default: cozy-solo

- id: dsh-cozy-preset
  config:
    soloPromptPreset: cozy-solo-default
    leadPromptPreset: cozy-lead-default
    webSearch: true
    webFetch: true
    speakUp: true
    speakUpSteps: 16
    subagentModel:
      provider: my-provider
      model: my-small-model
```

- `default`：DSH 的默认模式，可修改成 `cozy-solo` 或 `cozy-lead`
- `soloPromptPreset`、`leadPromptPreset`：两个模式使用的提示词预设。找不到所选预设时，使用该模式的内置预设
- `subagentModel`：子 Agent 的 `provider` 和 `model`，需要时加 `reasoningEffort`。省略时，子 Agent 使用启动它的 Agent 当前的模型
- `webSearch`、`webFetch`：分别控制网页搜索和网页抓取，默认均为 `true`
- `speakUp`、`speakUpSteps`：吱一声开关和触发步数，默认为 `true` 和 `16`

补丁条目会整体替换 `config`，要保留的设置都要写出来

## 限制

- Cozy 只在 DSH `0.2.2-rc.1` 和 `0.2.3-alpha.3` 上测试过
- DSH `0.2.2-rc.1` 没有内置 `dsh-doc` 技能，且该版本网页版聊天中不显示创造模式生效提示和吱一声提醒。DSH `0.2.3-alpha.3` 会显示这两种提示
- Cozy 将长期保证0.2.2-rc.1及以后所有DSH版本的兼容，直到DSH Go项目的DSH运行时升级到更高版本

## 开发

使用 Node.js `^24.22.3` 或 `>=26.13.1` 和 pnpm `12.23.0`。运行 `pnpm install --frozen-lockfile`，再运行 `pnpm run typecheck` 和 `pnpm test`。运行 `pnpm pack` 可以在仓库根目录生成安装包

## 许可

MIT
