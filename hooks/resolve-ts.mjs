// Node 22 resolves an extensionless relative import no more than the Claude Code loader does. The
// plugin's own imports stay extensionless (the plugin validator rejects a `.ts` suffix:
// TS5097), so this resolve hook appends `.ts` for the smoke test that loads `register.ts`.
export async function resolve(specifier, context, next) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/i.test(specifier)) {
    try {
      return await next(`${specifier}.ts`, context)
    } catch {
      // fall through to the normal resolution
    }
  }
  return next(specifier, context)
}
