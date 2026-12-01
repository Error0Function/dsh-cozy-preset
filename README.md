# Cozy Preset

English | [简体中文](README.zh.md)

I put Cozy Preset together for my own DeepSeek Harness (DSH) workflow. It adds two modes based on the built-in PTC mode: Cozy Solo and Cozy Lead. They share the same setup and differ only in their prompts.

I wanted it to be easier to work things out with an agent. The idea is to agree on the work before it starts and hear how it is going along the way. For longer tasks, the agent needs somewhere to look up details even after the context has been compacted.
Cozy relies mostly on system prompts, so the agent won't always follow them.
There's no special trick here, and I didn't tune Cozy for a particular model. I didn't pile on instructions about efficiency, either. This won't save you tokens. An agent isn't a wish-granting machine. How much you get done depends on how well you know and manage the project, and how well you understand the agent you're working with. You can edit Cozy's system prompts in the settings if you need it to work differently.

- **Cozy Solo**: The main agent does most of the work itself. It hands off a task only when the scope is clear and a subagent can finish it independently. It suits most tasks.
- **Cozy Lead**: The main agent talks through the plan with you and splits up the task. It coordinates the subagents doing most of the work and checks each result. This is a good fit if you want to pair a stronger model for the main agent with a cheaper model for the bulk of the work. See [Subagent model](#change-settings).

## Differences from the built-in PTC mode

I like PTC and think it could replace the standard mode entirely. Its prompts take up a fair bit of context because they have to explain how to use the PTC tools. Cozy keeps that setup, including the long prompts.

- I replaced the system prompts to change how the agent works with you. For a complex task, it talks through the approach with you and waits for your go-ahead. It gives you progress updates while it works. If it needs a decision, it explains the situation and gives you a few options. This part is fairly simple and conservative. It works alongside skills like `grillme`; if you like that kind of interaction, I'd still use a dedicated skill for it.
- I added session notes. The agent keeps them up to date and can read back the exact text even after compaction removes it from the conversation context. That gives it somewhere to keep details it will need later without leaving notes scattered across your computer.
- You can edit the prompts and save them as presets. The plugin settings show the built-in prompts. Copy one to make your own changes, or write your own prompts from scratch.
- You can set the subagent model and reasoning effort in the plugin settings. This is mainly useful before DSH 0.2.3, which added its own controls for this.
- `/creator` lets you turn DSH creator mode on or off in the session you already have open.
- I added Speak up. When the main agent goes many steps thinking and calling tools without telling you anything, Cozy reminds it to give a short update before it carries on. It's on by default, and you can turn it off in the plugin settings.
- The built-in web tools (`web_search` and `web_fetch`) are both on by default. You can turn them off separately in the plugin settings if you use your own web service.
- Subagents can't start subagents of their own. I haven't found a practical use for a deeper chain. If you have one, I'd like to hear what you need it for in [Discussions](https://github.com/Error0Function/dsh-cozy-preset/discussions). You can also fork Cozy and make the change yourself.
- I left out DSH's goals, plan mode, and workflow tools. I don't think they're quite there yet.

## Installation

Cozy requires DSH `0.2.2-rc.1` or later. Earlier versions might work, but I haven't tested them. I haven't set an upper version limit. New DSH releases can use Cozy as long as they remain backward compatible; I'll update Cozy when it needs changes to work with a new release.

The examples install into the `web` profile. For Desktop, replace `web` with `desktop`.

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

Start a new session and choose **Cozy Solo** or **Cozy Lead** from the mode list. Installing Cozy does not change your default mode.

### Session notes

The notes are plain text stored in DSH home. The agent uses `cozy_notes` to read, write, edit, or clear them. The built-in presets show how I ask the agent to use the tool. You can change those instructions in your own preset.

Each session has its own notes. A session forked with `subagent_fork` starts with a copy of the parent session's notes.

Deleting a session deletes its notes. Archiving it leaves them in place. On startup, DSH checks for any notes left behind after a session was deleted.

### DSH creator mode

When you turn creator mode on, Cozy makes the built-in `cordis_inspect`, `plugin_manager`, and `plugin_market` tools available, adds `dsh-doc` to the skill list, and sends the agent a message saying creator mode is on. Turning it off reverses the change. It works much like DSH's own creator mode and lets you do the same things.

Run `/creator` in Web or Desktop to turn creator mode on or off. The change takes effect on the next turn and applies only to that session.

Adding or removing tools changes the tool schema at the start of the context, so switching creator mode invalidates the prefix cache. I don't recommend switching it frequently.

### Speak up

Cozy's prompts already ask the agent to keep you posted while it works, but a prompt alone is easy to ignore. Speak up is a simple fix for that. Cozy counts how many steps in a row the main agent has taken in a turn without writing anything to you. When the count reaches **Steps before reminder** (16 by default), Cozy adds a reminder on the next step asking the agent to say briefly what it is doing and how far it has got, then keep working. The count then starts over.

It applies only to the main agent. You can read and edit the reminder in the **Speak up** section of a preset.

### Change settings

In Web or Desktop, open **Plugins** and select **Cozy modes**. The settings are below the plugin description. Click **Save** to apply your changes on the next turn.

In **Mode settings**:

- Use **Prompt preset** to choose a preset for each mode.
- **Subagent model** defaults to **Follow the main agent**. Choose **Specify** to set the **Provider** and **Model**. If the model supports it, you can also set **Reasoning effort**.
- **Notes word-count threshold**: When the notes go over this count, Cozy asks the agent to shorten them. Until the notes are back below the limit, the agent can lower the count but cannot raise it.
- **Web tools**: **Web search (web_search)** and **Web fetch (web_fetch)** each have their own switch and are on by default. Set providers and API keys in DSH's **Web search and fetch** settings.
- **Speak up**: On by default. **Steps before reminder** is how many steps in a row the main agent can go without writing to you before Cozy reminds it. The default is 16.

In **Preset library**, select a built-in preset and click **Make a copy**. Edit whichever parts you want, or replace the prompts with your own. You can edit sections for the main agent or the subagent. To use the result, select it in **Mode settings** and click **Save**. Click **Delete** to remove a copy. If a mode was using it, that mode goes back to its built-in preset.

The **Working style** section can use `{{name}}` variables that DSH has registered. In the **Speak up** section, `{{steps}}` is replaced with the step count.

## Configuration

You can also configure Cozy directly in the profile's `cordis.patch.yml` or the one in DSH home:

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

- `default`: DSH's default mode. Set it to `cozy-solo` or `cozy-lead` to make Cozy the default.
- `soloPromptPreset`, `leadPromptPreset`: The prompt preset for each mode. If Cozy can't find the selected preset, it uses that mode's built-in preset.
- `subagentModel`: The subagent's `provider` and `model`, with `reasoningEffort` if needed. If omitted, the subagent uses the current model of the agent that starts it.
- `webSearch`, `webFetch`: Control web search and web fetch independently. Both default to `true`.
- `speakUp`, `speakUpSteps`: Turn Speak up on or off and set its step count. They default to `true` and `16`.

A patch entry replaces the entire `config`, so include every setting you want to keep.

## Limitations

- I've only tested Cozy with DSH `0.2.2-rc.1` and `0.2.3-alpha.3`.
- DSH `0.2.2-rc.1` doesn't bundle `dsh-doc`, and its Web chat doesn't show the creator mode notice or the Speak up reminder. DSH `0.2.3-alpha.3` shows both.
- I'll keep Cozy compatible with DSH `0.2.2-rc.1` and later versions until DSH Go moves to a newer DSH runtime.

## Development

Use Node.js `^24.22.3` or `>=26.13.1` and pnpm `12.23.0`. Run `pnpm install --frozen-lockfile`, then `pnpm run typecheck` and `pnpm test`. Run `pnpm pack` to build an installable archive in the repository root.

## License

MIT
