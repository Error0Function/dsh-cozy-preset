# Cozy Preset

English | [简体中文](README.zh.md)

Cozy Preset is a plugin for DeepSeek Harness (DSH). It adds two modes based on the built-in PTC mode: Cozy Solo and Cozy Lead. They differ only in their prompts.

I want the agent to talk through complex work with me before it starts, keep me informed as it goes, and be able to look up the details we discussed even on long tasks. I designed Cozy around those needs.

Cozy relies mainly on system prompts, so the results depend on how closely the model follows them. I haven’t optimized Cozy for any particular model or for lower token usage. You can view the built-in presets in the plugin settings and make copies to edit.

- **Cozy Solo**: The main agent does most of the work itself. It delegates only substantial tasks that a subagent can complete independently. This mode suits most tasks.
- **Cozy Lead**: The main agent discusses the work with you, breaks it into tasks, coordinates the subagents, and checks their results. Subagents do most of the work. This mode suits a setup with a more capable model for the main agent and a less expensive one for subagents. See [Subagent model](#change-settings).

## Differences from the built-in PTC mode

I think PTC is better than standard mode for every task, so I built Cozy on PTC.

In PTC mode, the agent can call several tools in a single block of code and pass the output of one directly to the next. The tradeoff is a slightly longer system prompt that explains this way of calling tools in detail.

Here’s what Cozy changes:

- Cozy’s prompts change how the agent works with you. Whether it discusses the approach with you first depends on the cost of the task and how clear the requirements are. The agent gives progress updates as it works. When it needs a decision, it explains the situation and offers a few options. This basic approach is compatible with dedicated skills like `grillme`. I recommend using one for a more in-depth discussion of requirements.
- Session notes let the agent record and update details it will need later. It can retrieve the original text even after context compaction.
- You can save custom prompt presets and edit the prompts for the main agent and subagents separately.
- You can set the subagent model and reasoning effort in Cozy. The agent no longer chooses them each time it delegates. **Model selection** in DSH’s built-in **Subagent** plugin has no effect on Cozy.
- `/creator` turns DSH creator mode on or off in an existing session.
- **Speak up** reminds the main agent to give a brief progress update after several steps without a reply.
- You can turn DSH’s built-in web search and web fetch tools on or off independently if you prefer a third-party service.
- Cozy supports one level of delegation. Subagents can’t start their own subagents. That’s my personal preference, and it reflects how I think agents should work together. If you see it differently, feel free to share your view in [Discussions](https://github.com/Error0Function/dsh-cozy-preset/discussions) or fork Cozy and make the change yourself.
- I removed DSH’s goals, plan mode, and workflow tools because I don’t think they’re good enough yet.

## Installation

The examples use the `web` profile. For Desktop or headless, replace `web` with `desktop` / `headless`.

Install from npm:

```sh
dsh plugin --profile web add dsh-cozy-preset
```

Install from the latest GitHub release:

```sh
dsh plugin --profile web add https://github.com/Error0Function/dsh-cozy-preset/releases/latest/download/dsh-cozy-preset.tgz
```

You can also download `dsh-cozy-preset.tgz` first and install it from a local path:

```sh
dsh plugin --profile web add ./dsh-cozy-preset.tgz
```

In Web or Desktop, open **Plugins**, then **Add plugin**. Enter the absolute path to the archive on the computer running DSH, prefixed with `file:`, for example `file:C:/dsh-cozy-preset.tgz`.

You can also install from Git. This takes longer because it downloads development dependencies and builds Cozy locally:

```sh
dsh plugin --profile web add "git+https://github.com/Error0Function/dsh-cozy-preset.git"
```

pnpm blocks build scripts for Git dependencies by default. The first install will fail and print a key containing the commit hash. In the `pnpm-workspace.yaml` file DSH points to, add that key under `allowBuilds` and set it to `true`. Then run the same command again. You'll need to approve the build again when updating to a new commit.

To uninstall Cozy, use **Plugins** or run `dsh plugin --profile web remove dsh-cozy-preset`.

## Usage

### Choose a mode

Start a new session and choose **Cozy Solo** or **Cozy Lead** from the mode list.

### Session notes

Session notes are plain text stored in DSH home. The agent reads and writes them with `cozy_notes`. The prompt preset tells the agent what to record and how.

Each session has its own notes. With `subagent_fork`, the new session starts with a copy of the parent’s notes at the time of the fork. Subsequent changes to either copy don’t affect the other. With `subagent`, the new session starts with empty notes.

Deleting a session deletes its notes. Archiving it leaves them in place. On startup, Cozy removes any notes left behind by deleted sessions.

### DSH creator mode

Run `/creator` in Web or Desktop to turn DSH creator mode on or off for the current session. The change takes effect on the next turn. Each session has its own setting.

In the current version, the only difference between Cozy’s creator mode and DSH’s built-in creator mode is the system prompt. Enabling it gives the agent access to the `cordis_inspect`, `plugin_manager`, and `plugin_market` tools and the `dsh-doc` skill. Cozy sends the agent a message each time you turn creator mode on or off.

Switching creator mode changes the tool definitions sent to the model and can reduce prefix cache hits. I recommend avoiding frequent switches.

### Speak up

Cozy’s prompts ask the agent to report progress as it works, but some models don’t do this consistently.

With **Speak up** enabled, Cozy counts how many steps in a row the main agent takes without replying during a turn. Once the count reaches **Steps before reminder** (16 by default), Cozy asks the main agent for a brief progress update on the next step and starts counting again.

This applies only to the main agent. You can edit the reminder in the **Speak up** section of a preset.

Newer DSH versions offer an optional **Timeline** plugin. Some of its features overlap with Speak up. If you use Timeline, you may prefer to turn Speak up off.

### Change settings

In Web or Desktop, open **Plugins** and select **Cozy modes**. The settings are below the plugin description. **Mode settings** and **Preset library** save separately. Switching between them preserves unsaved edits.

In **Mode settings**:

- **Display names**: Rename the two modes without changing their IDs. The names must be distinct.
- **Prompt preset**: Choose a preset for each mode.
- **Subagent model**: Subagents use the main agent’s model by default. You can specify a provider and model, and set the reasoning effort if the model supports it.
- **Notes word-count threshold**: The default is 6,000. Above that threshold, Cozy asks the agent to shorten its notes. An edit must reduce the word count. A full rewrite can keep the same word count but can’t increase it.
- **Web tools**: **Web search (web_search)** and **Web fetch (web_fetch)** have separate switches. Both are on by default. Set providers and API keys in DSH’s **Web search and fetch** plugin.
- **Speak up**: On by default, with a reminder after 16 steps.

A new word-count threshold takes effect the next time the agent reads or writes its notes. Changes to prompt presets, the subagent model, web tools, and Speak up take effect on the next turn. A model change doesn’t affect subagents that are already running.

In **Preset library**, you can copy a preset and edit the prompts for the main agent and subagents separately. Built-in presets are read-only.

To use a new copy, select it in **Mode settings** and save your selection. After that, edit and save the copy directly. If you delete a copy that’s in use, each affected mode reverts to its own built-in preset.

The **Working style** section can use `{{name}}` variables that DSH has registered. In the **Speak up** section, `{{steps}}` is replaced with the step count.

## Configuration

You can also configure Cozy directly in the profile's `cordis.patch.yml` or the one in DSH home:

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

- `default`: DSH's default mode. Set it to `cozy-solo` or `cozy-lead` to make Cozy the default.
- `soloDisplayName`, `leadDisplayName`: The display names for the two modes, `Cozy Solo` and `Cozy Lead` by default. Leave a name blank to use its default. If both names in the configuration file are the same, Cozy issues a warning and restores both defaults.
- `soloPromptPreset`, `leadPromptPreset`: The prompt preset for each mode. If Cozy can't find the selected preset, it uses that mode's built-in preset.
- `subagentModel`: The subagent's `provider` and `model`, with `reasoningEffort` if needed. If omitted, the subagent uses the current model of the agent that starts it.
- `notesWordLimit`: The word-count threshold for session notes. Defaults to `6000`.
- `webSearch`, `webFetch`: Control web search and web fetch independently. Both default to `true`.
- `speakUp`, `speakUpSteps`: Turn Speak up on or off and set its step count. They default to `true` and `16`.

A patch entry replaces the entire `config`, so include every setting you want to keep.

## How I handle DSH updates

I develop Cozy on DSH `0.3.0-rc.2`.

**Currently supported versions: `0.3.0-rc.1` through `0.3.0-rc.2`** (official DSH builds, with the same platform support as DSH).

I use the DSH version bundled with the latest release of DSH Go as a reference when setting the minimum supported version. I follow official DSH releases for development, including prereleases. I’ll keep Cozy compatible with every official release from the minimum through the version I develop on.

I haven’t set an upper limit on the DSH versions Cozy supports. If a new DSH release is compatible, you can use it right away without waiting for me to publish a Cozy update just to change the version declaration.

I’ll keep checking Cozy against the latest DSH releases and update it when needed.

## Development

Use Node.js `^24.22.3` or `>=26.13.1` and pnpm `12.23.0`. Run `pnpm install --frozen-lockfile`, then `pnpm pack`. The installable archive appears in the repository root.

Before running `pnpm test` for the first time, install Chromium with `pnpm run test:web -- --install-browser`.

## License

MIT
