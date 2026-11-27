/** Contrato de estado do módulo `hooks/session-bar.tsx` — o `claude plugin validate` exige cada chave aqui. */
declare module 'claude-code' {
  interface PluginState {
    khala: {
      /** % do contexto ocupado, arredondado; null antes da 1ª leitura de `session.usage`. */
      contextPercent: number | null
      /** Quando o cache do prompt esfria (ms do relógio); 0 antes da 1ª resposta e depois de compactar/limpar. */
      cacheExpires: number
      /** O que a barra está fazendo agora: compactando, escrevendo o handoff, ou nada. */
      busy: 'compact' | 'handoff' | null
      /** O login pelo botão Conectar: esperando a aprovação, falhou (com o motivo), ou nada. */
      login:
        | { stage: 'waiting'; userCode: string; link: string; deviceCode: string; url: string; expiresAt: number; nextPollAt: number; interval: number }
        | { stage: 'failed'; why: string }
        | null
      /** De onde vem a credencial (o mesmo texto do /khala debug); null antes da 1ª leitura. */
      credential: string | null
      /** Tokens do contexto e modelo da sessão (para o custo da próxima mensagem); null antes da 1ª leitura. */
      meter: { tokens: number; model: string | null } | null
      /** O que os hooks de comando deixaram para a barra (hooks/bar-state.js); null sem arquivo. */
      sessionBar: {
        projectId: string | null
        memory: { kind: 'fact' | 'hint' | 'none'; at: number } | null
        saved: { tokens: number; reads: number }
      } | null
      /** O Khala respondeu ao /health/ready na última checagem? null antes da 1ª. */
      online: boolean | null
      /** O estilo da barra que o dev escolheu no portal (GET /me); null antes da 1ª leitura = clássico. */
      barStyle: 'classic' | 'mainframe' | 'hacker' | 'win95' | null
      /** A pasta atual já curta (`~/…/nodejs/portal`) e a branch do git (null fora de repositório); null antes da 1ª leitura. */
      where: { folder: string; branch: string | null } | null
      /** Peças, linha de baixo e compartilhamento escolhidos no portal (GET /me); null antes da 1ª leitura. */
      barLayout: {
        parts: Array<'folder' | 'project' | 'sharing' | 'cache' | 'cost' | 'memory' | 'saved' | 'rank'> | null
        bottom: 'never' | 'alerts' | 'always'
        sharing: boolean | null
      } | null
      /** A posição no ranking da semana (GET /ranking); null fora dele ou antes da 1ª leitura. */
      rank: number | null
    }
  }
}
