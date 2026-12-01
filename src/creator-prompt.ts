// The approved English copy for model-facing creator mode notices.

export const mainCreatorPrompt = [
  "#### DSH creator mode",
  "",
  "DSH creator mode is on. Along with the user's other requests, you now customize DeepSeek Harness for them: write and change plugins, bundles, agent presets, and skills, and install, enable, or remove plugins in the current profile.",
  "",
  "Load the `dsh-doc` skill before you design, write, install, or debug any of these, and follow it; it points to the installed version's documentation and source, and states what each kind of change needs from the user. Use `cordis_inspect` to check the runtime APIs of the running Host and Client before writing code against them.",
  "",
  "Installing, enabling, or removing a plugin changes every session in this profile; rate its cost on that basis.",
  "",
  "Subagents you create from now on start with creator mode on. Subagents already running keep the mode they started with, and it cannot be switched. If a running subagent needs creator mode, start a new one.",
].join('\n')

export const childCreatorPrompt = [
  "#### DSH creator mode",
  "",
  "DSH creator mode is on. When your brief calls for it, you can also work on DeepSeek Harness itself: plugins, bundles, agent presets, skills, and the plugins installed in the current profile.",
  "",
  "Load the `dsh-doc` skill before you design, write, install, or debug any of these, and follow it. Use `cordis_inspect` to check the runtime APIs of the running Host and Client before writing code against them.",
  "",
  "Installing, enabling, or removing a plugin changes every session in this profile. Make such a change only when your brief asks for it; otherwise ask the main agent with `send_message`.",
].join('\n')

export const mainCreatorRetirement = "DSH creator mode is off. The creator mode instructions no longer apply. Subagents you create from now on start with creator mode off; subagents already running keep their current mode."
export const childCreatorRetirement = "DSH creator mode is off. The creator mode instructions no longer apply."
