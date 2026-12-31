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
      /** Context tokens and the session model (for the next-message cost, shown next to a cold cache); null before the first read. */
      meter: { tokens: number; model: string | null } | null
      /** What the command hooks left for the bar (hooks/bar-state.js); null without a file. */
      sessionBar: {
        projectId: string | null
        /** What the read gate (Prism) saved this session: `/khala debug` says it. */
        saved: { tokens: number; reads: number }
        access?: 'none'
        /** The smart quota watches this session (quota-mod.ts). */
        quota?: true
        /** The session's tokens per model so far (the bar turns them into the session's cost). */
        usage?: Record<string, { input: number; write5m: number; write1h: number; read: number; output: number }>
        /** What waits for this admin on the console when the session started: how many, and the page to open. */
        alerts?: { pending: number; url: string }
        skillSuggestions?: { pending: number; url: string }
      } | null
      /**
       * The review buttons pressed in the session `sessionId`, with how many waited then: each stays off the bar until more
       * wait or another session starts (`/clear` changes the session, not this state). null before the first press.
       */
      openedReviews: { sessionId: string; alerts?: number; skillSuggestions?: number } | null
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
        /** summarize, restart and fork turned on (GET /me `barButtons`), in bar order; without the field, summarize and restart. */
        buttons: Array<'summarize' | 'restart' | 'fork'>
      } | null
      /** The person in the weekly ranking (GET /ranking `me`): position (null outside it) and what memory saved them this week; null before the first read or when isolated. */
      ranking: { rank: number | null; savedTokens: number } | null
    }
  }
}
