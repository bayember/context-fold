// The generic configuration the fold core works with (ST-217): the switch, the threshold, the state
// dirs, the record's extra sections and the sidecars. Nothing here names a deployment: a deployment
// with its own env names and state layout drops an `extension.mjs` beside this file, whose values
// overlay the defaults below, and that file is the only place those names live.
//
// `loadExtension` reads that optional module. Without it (a core-only install) the fold runs on the
// defaults here: folding decided by a marker under `<state home>/context-fold`, the threshold from
// `CONTEXT_FOLD_AT`, and no claims sidecar or current-session pointer.

/** What the core works with when no extension is present. */
export const DEFAULT_CONFIG = Object.freeze({
  environment: {
    on: 'CONTEXT_FOLD',
    at: 'CONTEXT_FOLD_AT',
    subagent: 'CONTEXT_FOLD_SUBAGENT',
    path: 'CONTEXT_FOLD_PATH',
    generateTimeout: 'CONTEXT_FOLD_GENERATE_TIMEOUT_MS',
  },
  /** The gate marker, the current-session pointer and the claims sidecar: `<state home>/<stateDir>`. */
  stateDir: 'context-fold',
  /** The checkpoint and the floor, under `$HOME/.local/state`: `<recordDir>/<session>`. */
  recordDir: 'context-fold',
  /** Extra record sections the deployment's prompt carries (see `fold-prompt.mjs`). */
  promptSections: [],
  claims: false,
  current: false,
  harness: 'context-fold',
})

/**
 * The one config the core works with: the defaults above, overlaid by the lane's own values and then
 * by the deployment's extension. `lane` carries only what a lane knows about itself (its harness
 * name), so an extension can never rename a lane.
 */
export function foldConfig(extension = null, lane = {}) {
  const ext = extension ?? {}
  const value = (key) =>
    ext[key] !== undefined ? ext[key] : lane[key] !== undefined ? lane[key] : DEFAULT_CONFIG[key]
  return {
    environment: {
      ...DEFAULT_CONFIG.environment,
      ...(lane.environment ?? {}),
      ...(ext.environment ?? {}),
    },
    stateDir: value('stateDir'),
    recordDir: value('recordDir'),
    promptSections: [...value('promptSections')],
    claims: value('claims'),
    current: value('current'),
    harness: lane.harness ?? DEFAULT_CONFIG.harness,
  }
}

/**
 * The deployment's optional configuration module, or null when there is none: a core-only install has
 * no `extension.mjs` beside this file. A broken extension module is no extension (the core must never
 * fail a session), so its error is swallowed here.
 */
export async function loadExtension() {
  try {
    return await import('./extension.mjs')
  } catch {
    return null
  }
}

/** `1` forces folding on, `0` forces it off, anything else (unset included) leaves the marker to decide. */
export const switchOf = (raw) => {
  const value = String(raw ?? '')
  return value === '1' ? 'on' : value === '0' ? 'off' : ''
}

/** A subagent marker: only `1` marks one, as the lanes have always read it. */
export const subagentOf = (raw) => String(raw ?? '') === '1'

/** The directory the gate, the pointer and the claims live under. */
export const stateHomeOf = (home, xdgStateHome) =>
  String(xdgStateHome || `${String(home)}/.local/state`)

/** The directory one session's checkpoint and floor live under. */
export const recordDirOf = (config, home, session) =>
  `${String(home)}/.local/state/${config.recordDir}/${session}`
