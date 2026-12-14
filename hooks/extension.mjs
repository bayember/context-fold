// Optional deployment configuration for the fold core (ST-217).
//
// The core reads this file when it is present and runs on its generic defaults when it is not.
// A deployment that needs its own names or layout sets any of the values below; anything left out
// keeps the core's default. This copy ships empty on purpose: the plugin runs on the generic
// configuration, and a fork can fill in what it needs without touching the core.
//
// The shape, key by key, is documented in `fold-config.mjs`. Examples:
//
//   export const environment = { on: 'MY_FOLD', at: 'MY_FOLD_AT', subagent: 'MY_SUBAGENT' }
//   export const stateDir = 'my-fold'      // the marker and sidecars under $XDG_STATE_HOME
//   export const recordDir = 'my/fold'     // the checkpoint and floor under ~/.local/state
//   export const promptSections = ['Awaiting operator — questions the operator has not answered yet, or "none".']
//   export const claims = true             // write the claims sidecar `m teach`-style tooling reads
//   export const current = true            // write the current-session pointer

export {}
