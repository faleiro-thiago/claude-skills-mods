import { atom, memberOf, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderSurface, Timer } from 'claude-code'

import type { CustomSkin, Prefs, SkinSlot, TurnStats, UsageSnap } from '../types'
import { DEFAULT_PREFS, parsePrefs, runSkinCommand, TOGGLES } from './command'
import { buildCustom, resolveSkin, skinNames, withSlot } from './custom'
import { forTheme, isLightTheme } from './light'
import { DESIGN_TOOL, runDesign } from './designer'
import type { DesignState } from './designer'
import { clipLines, diffstat, pick } from './format'
import { splitReply } from './markdown'
import { askBand, desktopSpinnerRow, diffCard, footerRow, terminalCard, usageBand, groupRow, promptRow, replyRows, spinnerRow, tableMarkdown, toolRow } from './rows'
import type { Look, SvgElement, Ui } from './rows'
import { galleryPane } from './gallery'
import { settingsPane } from './settings'
import { ICONS } from './skin'
import type { Skin } from './skin'
import { hunksOf } from './svg-diff'
import { shellOutputOf } from './svg-terminal'
import { limitLabel, metersOf } from './svg-usage'
import { shortenPath } from './format'
import { kindOf, summarize } from './tools'

const SETTINGS = 'skins-settings'
const GALLERY = 'skins-gallery'
const DESIGN = `mcp__skins__${DESIGN_TOOL.name}`
const DESIGN_MATCH = /^mcp__skins__design$/

// Markdown takes at most 10000 characters a block; a longer prompt keeps Claude Code's
// own drawing, which folds a big paste.
const MAX_MARKDOWN = 9000
const MAX_PROMPT = 4000

const CLIP_HEAD = 8
const CLIP_TAIL = 4
const FRAME_MS = 90
const KEPT_TURNS = 40

const prefsAtom = atom({ plugin: 'skins', key: 'prefs' } as const, DEFAULT_PREFS)
const customAtom = atom({ plugin: 'skins', key: 'custom' } as const, {})
// Whether the store has been read into the atoms above since $.state last reset.
const loadedAtom = atom({ plugin: 'skins', key: 'loaded' } as const, false)
const startedAtom = atom({ plugin: 'skins', key: 'startedAt' } as const, 0)
const frameAtom = atom({ plugin: 'skins', key: 'frame' } as const, 0)
const turnsAtom = atom({ plugin: 'skins', key: 'turns' } as const, {})
const durationAtom = atom({ plugin: 'skins', key: 'duration' } as const, -1)
const editingAtom = atom({ plugin: 'skins', key: 'editing' } as const, 'user' as SkinSlot)
const lightAtom = atom({ plugin: 'skins', key: 'isLight' } as const, false)
const imagesAtom = atom({ plugin: 'skins', key: 'images' } as const, false)
const usageAtom = atom({ plugin: 'skins', key: 'usage' } as const, { context: null, limits: [] } as UsageSnap)
const compactingAtom = atom({ plugin: 'skins', key: 'compacting' } as const, false)

const EDITS = new Set(['Edit', 'MultiEdit', 'Write'])

// Only a person's own typing becomes a prompt row: a task notification or a peer's
// message is not theirs to dress as theirs.
const TYPED = new Set(['composer', 'bridge', 'sdk'])

type Active = { prefs: Prefs; skin: Skin; custom: Record<string, CustomSkin> }

const NO_STATS: TurnStats = { tools: 0, added: 0, removed: 0 }

async function activeSkin($: EngineInterface): Promise<Active | null> {
  const { prefs, custom } = await stored($)
  const skin = resolveSkin(prefs.skin, custom)

  return skin === undefined ? null : { prefs, skin: forTheme(skin, await read($, lightAtom)), custom }
}

// Claude Code's own theme decides whether skins draw for a light or a dark background.
async function refreshTheme($: EngineInterface): Promise<void> {
  const rows = await $.config.list()
  const isLight = isLightTheme(rows.find(row => row.key === 'theme')?.value)

  await update($, lightAtom, () => isLight)
}

// Every surface's element table names Svg, but the terminal draws it as nothing, so
// vector icons are for the other surfaces only.
const lookOf = (
  ui: Ui & { Svg?: SvgElement },
  active: Active,
  surface: RenderSurface,
  copy?: (text: string) => void,
): Look => ({
  ui,
  skin: active.skin,
  icons: ICONS[active.prefs.icons],
  prefs: active.prefs,
  surface,
  ...(surface !== 'terminal' && ui.Svg !== undefined ? { svg: ui.Svg } : {}),
  ...(copy === undefined ? {} : { copy }),
})

// Made skins from the store, each checked again: the store may hold an older shape.
function parseCustom(raw: unknown): Record<string, CustomSkin> {
  const saved = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}

  return Object.fromEntries(
    Object.values(saved)
      .map(draft => buildCustom(draft as Record<string, unknown>, undefined))
      .filter((skin): skin is CustomSkin => typeof skin !== 'string')
      .map(skin => [skin.name, skin]),
  )
}

// The store's copy, checked again: it may be old, hand-edited or from another version.
async function fromStore($: EngineInterface): Promise<DesignState> {
  const custom = parseCustom(await $.store.get('custom'))

  return { prefs: parsePrefs(await $.store.get('prefs'), skinNames(custom)), custom }
}

async function load($: EngineInterface): Promise<void> {
  const { prefs, custom } = await fromStore($)

  await update($, customAtom, () => custom)
  await update($, prefsAtom, () => prefs)
  await update($, loadedAtom, () => true)
}

// What the person saved. /clear, /resume and /branch reset $.state without session.start.
// A classic.SessionStart hook could reload after them, but a mod that runs first (the
// managed cc-plugin-sec-default) skips it and the engine posts a notice every session,
// so the reload is lazy instead. Until a handler that may write reloads the atoms
// (ensureLoaded), this reads the store itself: a render may not write state.
async function stored($: EngineInterface): Promise<DesignState> {
  return (await read($, loadedAtom))
    ? { prefs: await read($, prefsAtom), custom: await read($, customAtom) }
    : fromStore($)
}

async function ensureLoaded($: EngineInterface): Promise<void> {
  if (!(await read($, loadedAtom))) {
    await load($)
  }
}

async function refreshUsage($: EngineInterface): Promise<void> {
  const usage = await $.session.usage()
  const snap: UsageSnap = {
    context: usage.context.percent ?? null,
    limits: usage.rateLimits.map(limit => ({ label: limitLabel(limit.kind), percent: limit.percentUsed })),
  }

  await update($, usageAtom, () => snap)
}

async function commit($: EngineInterface, state: DesignState): Promise<void> {
  await update($, customAtom, () => state.custom)
  await update($, prefsAtom, () => state.prefs)
  await update($, loadedAtom, () => true)
  await $.store.set('custom', state.custom)
  await $.store.set('prefs', state.prefs)
}

export const register: Register = on => {
  // What the turn on the main loop has done so far, for its footer.
  let stats: TurnStats = NO_STATS
  let isWorking = false
  let ticker: Timer | undefined
  // The width the last reply was drawn at, shown by /skin list to tune table sizing.
  let lastColumns: number | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'skin',
      description: 'Open the skin settings, or /skin <name | list | off>',
      argumentHint: '[gallery | copy | name | list | off | rail | tables | shimmer | band | clip | icons]',
      immediate: true,
    })
    await $.tool.register({
      name: DESIGN_TOOL.name,
      description: DESIGN_TOOL.description,
      inputSchema: DESIGN_TOOL.inputSchema,
    })
    await load($)
    await refreshUsage($)
    await refreshTheme($)

    // Only the spinner reads the frame, so a tick redraws the spinner and nothing else.
    ticker?.cancel()
    ticker = $.clock.every(FRAME_MS, () => {
      if (isWorking) {
        void update($, frameAtom, frame => frame + 1)
      }
    })

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    await ensureLoaded($)
    stats = NO_STATS
    isWorking = true
    const now = await $.clock.now()
    await update($, startedAtom, () => now)

    return next(e)
  })

  on('config.set', async ($, e, next) => {
    const result = await next(e)

    if (e.key === 'theme') {
      await refreshTheme($)
    }

    return result
  })

  // Notes which prompts carried images, so their row keeps Claude Code's drawing of them.
  on('session.append', async ($, e, next) => {
    const stored = await next(e)
    const hasImage = e.door === 'prompt' && e.message.content.some(block => block.type === 'image')

    if (hasImage && stored.uuid !== undefined) {
      await update($, memberOf(imagesAtom, { requestId: stored.uuid }), () => true)
    }

    return stored
  })

  // A turn's end and a plan limit's move are when the band's numbers change.
  on('session.measure', async ($, e, next) => {
    await refreshUsage($)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      await refreshUsage($)
      isWorking = false
      const finished = stats
      await update($, turnsAtom, turns =>
        Object.fromEntries([...Object.entries(turns), [String(e.durationMs), finished]].slice(-KEPT_TURNS)),
      )
    }

    return next(e)
  })

  // Times every call and counts the main loop's calls and changed lines.
  on('tool.call', async ($, e, next) => {
    const startedAt = await $.clock.now()
    const ran = await next(e)
    const ms = (await $.clock.now()) - startedAt

    await update($, memberOf(durationAtom, { requestId: e.tool_use_id }), () => ms)

    if (e.agentId === undefined && e.tool !== DESIGN && ran.deny === undefined) {
      const diff = diffstat(ran.result)
      stats = {
        tools: stats.tools + 1,
        added: stats.added + (diff?.added ?? 0),
        removed: stats.removed + (diff?.removed ?? 0),
      }
    }

    return ran
  })

  on('tool.call', { tool: DESIGN_MATCH }, async ($, e) => {
    const outcome = runDesign(e, await stored($))

    if (outcome.isError) {
      return { deny: outcome.text }
    }

    await commit($, outcome.state)

    return { result: outcome.text }
  })

  on('command.run', { command: 'skin' }, async ($, e) => {
    if (e.args.trim() === '') {
      await $.ui.open({ id: SETTINGS, title: 'Skins', focus: true, closeOnEscape: true })

      return {}
    }

    if (e.args.trim().toLowerCase() === 'gallery') {
      await $.ui.open({ id: GALLERY, title: 'Skin gallery', focus: true, closeOnEscape: true })

      return {}
    }

    // The terminal passes a click to a button only in fullscreen, so the tables of the
    // last reply that has any can also be copied by name, ready to paste in a chat.
    if (e.args.trim().toLowerCase() === 'copy') {
      const messages = await $.session.messages()
      const tables = messages
        .filter(message => message.role === 'assistant')
        .map(message => splitReply(message.text).filter(segment => segment.kind === 'table'))
        .findLast(found => found.length > 0)

      if (tables === undefined) {
        $.ui.toast('No table to copy')

        return {}
      }

      const result = await $.ui.copy({ text: tables.map(tableMarkdown).join('\n\n'), surface: e.surface })
      $.ui.toast(result.isCopied ? (tables.length === 1 ? 'Table copied' : `${tables.length} tables copied`) : 'Could not copy here')

      return {}
    }

    const { prefs: current, custom } = await stored($)
    const outcome = runSkinCommand(e.args, current, skinNames(custom))

    if (outcome.prefs !== current) {
      await commit($, { prefs: outcome.prefs, custom })
    }

    if (outcome.channel === 'row') {
      const width = lastColumns === undefined ? '' : `
reply width: ${lastColumns} columns`

      return { text: e.args.trim() === 'list' ? outcome.message + width : outcome.message }
    }

    $.ui.toast(outcome.message)

    return {}
  })

  on('ui.render', { component: 'Pane', requestId: SETTINGS }, async ($, e) => {
    const { prefs, custom } = await stored($)
    const editing = await read($, editingAtom)
    const skin = resolveSkin(prefs.skin, custom) ?? resolveSkin(DEFAULT_PREFS.skin, custom)
    const ui = $.ui.resolve(e)

    if (skin === undefined || e.surface === 'mobile' || !('Input' in ui)) {
      return <ui.Text>Open the skin settings in the terminal or the desktop app.</ui.Text>
    }

    const look = lookOf(ui, { prefs, custom, skin }, e.surface)
    const state = { prefs, custom }

    return settingsPane(look, ui, { names: skinNames(custom), editing, width: e.props.bodyColumns }, {
      pick: name => void commit($, { ...state, prefs: { ...prefs, skin: name } }),
      toggle: word => void commit($, { ...state, prefs: { ...prefs, [TOGGLES[word]]: !prefs[TOGGLES[word]] } }),
      icons: () =>
        void commit($, { ...state, prefs: { ...prefs, icons: prefs.icons === 'unicode' ? 'ascii' : 'unicode' } }),
      edit: slot => void update($, editingAtom, () => slot),
      paint: hex => {
        const made = withSlot(prefs.skin === 'off' ? DEFAULT_PREFS.skin : prefs.skin, custom, editing, hex)

        if (typeof made === 'string') {
          $.ui.toast(made)

          return
        }

        void commit($, { prefs: { ...prefs, skin: made.name }, custom: { ...custom, [made.name]: made.skin } })
      },
    })
  })

  // Every element the skin draws, numbered, to point at when asking for a change.
  on('ui.render', { component: 'Pane', requestId: GALLERY }, async ($, e) => {
    const active = await activeSkin($)
    const ui = $.ui.resolve(e)

    if (active === null) {
      return <ui.Text>The gallery shows a skin. Pick one with /skin first.</ui.Text>
    }

    return galleryPane(lookOf(ui, active, e.surface), e.props.bodyColumns)
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const kind = kindOf(e.props.tool)
    const active = await activeSkin($)

    if (kind === null || active === null) {
      return next(e)
    }

    const ms = await read($, memberOf(durationAtom, e))
    const diff = diffstat(e.props.output)
    const target = summarize(e.props.tool, e.props.input, await $.session.cwd())

    return toolRow(lookOf($.ui.resolve(e), active, e.surface), e.props, kind, target, {
      ...(ms >= 0 && !e.props.isRunning ? { ms } : {}),
      ...(diff === null ? {} : diff),
    })
  })

  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    const active = await activeSkin($)

    if (active === null || e.props.isExpanded) {
      return next(e)
    }

    return groupRow(lookOf($.ui.resolve(e), active, e.surface), e.props.calls)
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    const active = await activeSkin($)
    const output = e.props.output as { stdout?: unknown } | null
    const copy = (text: string) => {
      void $.ui.copy({ text, surface: e.surface }).then(result => $.ui.toast(result.isCopied ? 'Copied' : 'Could not copy here'))
    }
    const look = active === null ? undefined : lookOf($.ui.resolve(e), active, e.surface, copy)
    const columns = e.viewport?.columns ?? 100

    // The desktop gets cards: a diff for an edit, a terminal for a shell command.
    if (look?.svg !== undefined && EDITS.has(e.props.tool) && !e.props.isErrored) {
      const diff = hunksOf(e.props.output)

      if (diff !== null) {
        return diffCard(look, look.svg, diff, shortenPath(diff.path, await $.session.cwd()), columns)
      }
    }

    if (look?.svg !== undefined && e.props.tool === 'Bash') {
      const shell = shellOutputOf(e.props.output)

      if (shell !== null) {
        return terminalCard(look, look.svg, shell, e.props.isErrored, columns)
      }
    }

    if (!active?.prefs.clipOutput || e.props.tool !== 'Bash' || typeof output?.stdout !== 'string') {
      return next(e)
    }

    const stdout = clipLines(output.stdout, CLIP_HEAD, CLIP_TAIL)

    return stdout === output.stdout
      ? next(e)
      : next({ ...e, props: { ...e.props, output: { ...output, stdout } } })
  })

  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const active = await activeSkin($)

    if (active === null || !TYPED.has(e.props.origin.kind) || e.props.text.length > MAX_PROMPT) {
      return next(e)
    }

    const look = lookOf($.ui.resolve(e), active, e.surface)
    const hasImages = await read($, memberOf(imagesAtom, e))

    // Claude Code draws the images; the text is already in the outline above them.
    return promptRow(look, e.props.text, hasImages ? await next({ ...e, props: { ...e.props, text: '' } }) : undefined)
  })

  // A reply keeps Claude Code's own drawing unless it holds a table to draw.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const active = await activeSkin($)

    const text = e.props.text

    if (active === null || !active.prefs.tables || !/\||```|~~~/.test(text)) {
      return next(e)
    }

    const segments = splitReply(text)
    const fits = segments.every(segment => segment.kind === 'table' || (segment.kind === 'text' ? segment.text : segment.raw).length <= MAX_MARKDOWN)

    if (!fits || !segments.some(segment => segment.kind !== 'text')) {
      return next(e)
    }

    // Every surface's table names Svg, but the terminal draws it as nothing.
    const ui = $.ui.resolve(e)
    lastColumns = e.viewport?.columns
    const copy = (copied: string) => {
      void $.ui.copy({ text: copied, surface: e.surface }).then(result => $.ui.toast(result.isCopied ? 'Copied' : 'Could not copy here'))
    }

    return replyRows(lookOf(ui, active, e.surface, copy), segments, e.viewport?.columns ?? 100, e.surface !== 'terminal' && 'Svg' in ui ? ui.Svg : undefined)
  })

  // The terminal's spinner gets the skin's word with a shimmer; the desktop's keeps its
  // word, which says what the step is doing, beside an animated icon.
  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    const active = await activeSkin($)

    if (active === null) {
      return next(e)
    }

    if (e.surface !== 'terminal') {
      const look = lookOf($.ui.resolve(e), active, e.surface)

      return look.svg === undefined
        ? next(e)
        : desktopSpinnerRow(look, look.svg, e.props.mode, e.props.message ?? e.props.word)
    }

    const word = pick(active.skin.spinner, e.props.word) ?? e.props.word

    if (!active.prefs.shimmer || e.props.message !== null) {
      return next({ ...e, props: { ...e.props, word } })
    }

    const frame = await read($, frameAtom)
    const startedAt = await read($, startedAtom)
    const elapsed = startedAt === 0 ? 0 : (await $.clock.now()) - startedAt

    return spinnerRow(lookOf($.ui.resolve(e), active, e.surface), word, frame, elapsed)
  })

  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    const active = await activeSkin($)

    if (active === null) {
      return next(e)
    }

    const turns = await read($, turnsAtom)
    const word = pick(active.skin.done, e.props.word) ?? e.props.word

    return footerRow(lookOf($.ui.resolve(e), active, e.surface), word, e.props.durationMs, turns[String(e.props.durationMs)])
  })

  // The band above the prompt: context and plan limits. Another mod's drawing there,
  // and a survey, keep their place.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const active = await activeSkin($)
    const meters = metersOf(await read($, usageAtom))

    if (active === null || !active.prefs.band || e.props.hasSurvey || meters.length === 0) {
      return next(e)
    }

    const look = lookOf($.ui.resolve(e), active, e.surface)
    const { Box } = look.ui
    const theirs = await next(e)
    // Compacting mid-turn would cut the turn's own context out from under it.
    // Runs Claude Code's own /compact, so the person sees its usual progress and result.
    // Work a press starts is abandoned when the press ends, which cancels a compaction
    // still running, so a timer starts it in a dispatch of its own, which returns the run
    // so that dispatch lasts until the compaction ends. The button hides until then, so
    // repeated presses do not queue one /compact each.
    const isCompacting = await read($, compactingAtom)
    const compact = () => {
      void update($, compactingAtom, () => true)
      $.clock.after(1, () =>
        $.command
          .run({ command: 'compact' })
          .catch((error: unknown) => $.ui.toast(`Compacting failed: ${error instanceof Error ? error.message : String(error)}`))
          .finally(() => update($, compactingAtom, () => false)),
      )
    }

    return (
      <Box flexDirection="column">
        {usageBand(look, meters, !e.props.isWorking && !isCompacting, compact)}
        {theirs}
      </Box>
    )
  })

  // Claude Code's own dialog stays whole: the skin only adds a band above it.
  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    const active = await activeSkin($)
    const theirs = await next(e)

    if (active === null) {
      return theirs
    }

    const headers = e.props.questions
      .map(question => (question as { header?: unknown } | null)?.header)
      .filter((header): header is string => typeof header === 'string' && header !== '')
    const look = lookOf($.ui.resolve(e), active, e.surface)
    const { Box } = look.ui

    return headers.length === 0 ? (
      theirs
    ) : (
      <Box flexDirection="column">
        {askBand(look, headers)}
        {theirs}
      </Box>
    )
  })
}
