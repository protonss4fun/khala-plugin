/** State contract of the `hooks/session-bar.tsx` module: `claude plugin validate` requires every key here. */
declare module 'claude-code' {
  interface PluginState {
    khala: {
      /** % of the context in use, rounded; null before the first `session.usage` read. */
      contextPercent: number | null
      /** When the prompt cache goes cold (clock ms); 0 before the first response and after a compact/clear. */
      cacheExpires: number
      /** What the bar is doing now: compacting, writing the handoff, writing the fork summary, updating the plugin, or nothing. */
      busy: 'compact' | 'handoff' | 'fork' | 'update' | null
      /** The published plugin version when it is newer than this session's (the update button shows it); null when there is none. */
      newVersion: string | null
      /** The login through the Connect button: waiting for approval, failed (with the reason, already translated), or nothing. */
      login:
        | { stage: 'waiting'; userCode: string; link: string; deviceCode: string; url: string; expiresAt: number; nextPollAt: number; interval: number }
        | { stage: 'failed'; why: string }
        | null
      /** Where the credential comes from (`/khala debug` names it); `none` = the bar offers Connect; null before the first read. */
      credential: 'env' | 'projectEnv' | 'machine' | 'pluginEnv' | 'none' | null
      /** Context tokens and the session model (for the next-message cost); null before the first read. */
      meter: { tokens: number; model: string | null } | null
      /** What the command hooks left for the bar (hooks/bar-state.js); null without a file. */
      sessionBar: {
        projectId: string | null
        saved: { tokens: number; reads: number }
      } | null
      /** Did Khala answer /health/ready on the last check? null before the first. */
      online: boolean | null
      /** The bar style the developer chose on the portal (GET /me); null before the first read = classic. */
      barStyle: 'classic' | 'mainframe' | 'hacker' | 'win95' | 'mirc' | 'bbs' | 'avalanche' | 'ninja' | 'matrix' | 'messenger' | 'pager' | null
      /** The current folder already short (`~/…/nodejs/portal`) and the git branch (null outside a repository); null before the first read. */
      where: { folder: string; branch: string | null } | null
      /** Parts, bottom line and sharing chosen on the portal (GET /me); null before the first read. */
      barLayout: {
        /** Who is signed in (GET /me `name`/`email` and `tenantName`); null when the API did not say. */
        who: { user: string; org: string | null } | null
        parts: Array<'me' | 'folder' | 'project' | 'sharing' | 'cache' | 'cost' | 'saved' | 'rank' | 'version'> | null
        bottom: 'never' | 'alerts' | 'always'
        sharing: boolean | null
        /** The person's phrase buttons (GET /me `barPhrases`), in the order of the bar. */
        phrases: Array<{ label: string; text: string }>
        /** summarize, restart and fork turned on (GET /me `barButtons`), in bar order; without the field, the three. */
        buttons: Array<'summarize' | 'restart' | 'fork'>
      } | null
      /** The position in the weekly ranking (GET /ranking); null outside it or before the first read. */
      rank: number | null
      /** This plugin's version (`x.y.z`, from its manifest), read at session start; null when it could not be read. */
      installedVersion: string | null
    }
  }
}
