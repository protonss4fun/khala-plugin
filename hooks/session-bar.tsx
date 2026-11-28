import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelForkResult, Register } from 'claude-code'
import { CLIENT_NAME, DEFAULT_EXPIRES_S, DEFAULT_INTERVAL_S, DEFAULT_URL, loginStep, maskKey, unwrap } from './connect'
import type { Login, Waiting } from './connect'

/**
 * A barra da sessão do Khala — no terminal, embaixo do prompt (`$.ui.status`, junto da
 * statusline) com os botões acima só quando o handoff acende; no app desktop, inteira acima
 * do prompt. Mostra o projeto e se o Khala responde, quanto
 * tempo o cache do prompt ainda vale, quanto custa a próxima mensagem, o que a memória
 * entregou no último pedido, quanto o portão de leitura poupou — e dois botões, Compactar
 * e Handoff. O % do contexto não aparece (a statusline do Claude Code já mostra), mas
 * continua decidindo quando o Handoff acende.
 *
 * Ideia e mecânica vêm do effortless (github.com/HeyCubit/effortless — MIT License,
 * Copyright (c) 2026 HeyCubit): o relógio do
 * cache, a leitura do TTL pela própria resposta e o handoff por fork. O que é do Khala:
 * o `/clear` do handoff dispara o `SessionEnd`, e o hook `session-capture` destila a
 * sessão na memória antes de ela sumir — o handoff não perde o que foi aprendido.
 *
 * Por que importa: com o cache frio, a próxima mensagem relê o chat inteiro a preço
 * cheio. Ver o relógio é o que permite compactar (ou passar para um chat limpo) ANTES.
 */

// O cache vive isto depois da última leitura/escrita. Até uma resposta dizer qual TTL
// recebeu, assume-se 1h — 99% das escritas em uso real do Claude Code (medição do effortless).
export const CACHE_TTL = { '5m': 5 * 60_000, '1h': 60 * 60_000 } as const
export type CacheTtl = keyof typeof CACHE_TTL
const TICK_MS = 15_000
// O ponto de conexão: uma checagem por minuto basta, e não pesa na API.
const HEALTH_MS = 60_000
// Teto da checagem: o Khala local responde em milissegundos; 5 s já é "fora".
const HEALTH_TIMEOUT_MS = 5_000
// Gravar a credencial (`node machine-credentials.js`) cabe com folga num intervalo de polling (5 s).
const SAVE_TIMEOUT_MS = 4_000
// Espaço dos dois botões (Compactar e Handoff) e dos vãos, em colunas.
const BUTTONS_COLUMNS = 28
// A partir daqui o Handoff acende: o chat já pesa, e cada mensagem relê muito contexto.
export const HANDOFF_AT_PERCENT = 60

const contextPercent = atom({ plugin: 'khala', key: 'contextPercent' } as const, null)
const cacheExpires = atom({ plugin: 'khala', key: 'cacheExpires' } as const, 0)
const busy = atom({ plugin: 'khala', key: 'busy' } as const, null)
const login = atom({ plugin: 'khala', key: 'login' } as const, null)
// De onde vem a credencial (texto do /khala debug); null antes da 1ª leitura.
const credential = atom({ plugin: 'khala', key: 'credential' } as const, null)
// Tokens do contexto e modelo da sessão, para o custo da próxima mensagem.
const meter = atom({ plugin: 'khala', key: 'meter' } as const, null)
// O que os hooks de comando deixaram para a barra (hooks/bar-state.js).
const sessionBar = atom({ plugin: 'khala', key: 'sessionBar' } as const, null)
// O Khala respondeu ao /health/ready na última checagem? null antes da 1ª.
const online = atom({ plugin: 'khala', key: 'online' } as const, null)
// O estilo que o dev escolheu no portal (GET /me); null = ainda não leu (desenha o clássico).
const barStyle = atom({ plugin: 'khala', key: 'barStyle' } as const, null)
// Onde a sessão está: a pasta atual (curta) e a branch do git; null antes da 1ª leitura.
const where = atom({ plugin: 'khala', key: 'where' } as const, null)
/** Peças, linha de baixo e compartilhamento escolhidos no portal (GET /me); null antes da 1ª leitura. */
const barLayout = atom({ plugin: 'khala', key: 'barLayout' } as const, null)
/** A posição no ranking da semana (GET /ranking); null fora dele ou antes da 1ª leitura. */
const rankNow = atom({ plugin: 'khala', key: 'rank' } as const, null)

let ttl: CacheTtl = '1h'
let lastResponseAt: number | undefined
let handoffText: string | undefined
let timersOn = false
// O que aconteceu com o último handoff, para o /khala debug.
let lastHandoff = 'nenhum nesta sessão'

/** O TTL que a resposta deu às escritas de cache, quando ela diz. */
export function cacheTtlOf(usage: unknown): CacheTtl | undefined {
  const c = (usage as { cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number } } | null)
    ?.cache_creation
  if ((c?.ephemeral_1h_input_tokens ?? 0) > 0) return '1h'
  if ((c?.ephemeral_5m_input_tokens ?? 0) > 0) return '5m'
  return undefined
}

/** A maior parte do prompt veio do cache: ele ainda estava quente. */
export function mostlyCached(usage: unknown): boolean {
  const u = (usage ?? {}) as { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
  const hit = u.cache_read_input_tokens ?? 0
  const all = hit + (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
  return all > 0 && hit / all > 0.5
}

/**
 * O TTL depois de uma resposta. Sem a resposta dizer, o próprio cache conta: lido de volta
 * depois de mais de 5 min, é de 1h. E uma vez visto 1h, uma escrita curta de 5m não puxa o
 * relógio para baixo (o effortless mostrava "frio" com o cache quente por isso).
 */
export function nextTtl(current: CacheTtl, usage: unknown, sinceLastMs: number | undefined): CacheTtl {
  const said = cacheTtlOf(usage) ?? (sinceLastMs !== undefined && sinceLastMs > CACHE_TTL['5m'] && mostlyCached(usage) ? '1h' : undefined)
  if (!said || said === current) return current
  if (said === '5m' && current === '1h' && mostlyCached(usage)) return current
  return said
}

/**
 * Minutos inteiros que o cache ainda vale: null antes da 1ª resposta, -1 frio, 0 para "menos
 * de 1 minuto". A conta de sempre da barra (arredonda para baixo, como o relógio do effortless).
 */
export function cacheMinutesLeft(expires: number, now: number): number | null {
  if (!expires) return null
  const left = expires - now
  if (left <= 0) return -1
  const minutes = Math.ceil(left / 60_000)
  return minutes <= 1 ? 0 : minutes - 1
}

/** O que a barra escreve do cache: "cache 42m", "cache <1m", "❄ cache frio", ou nada antes da 1ª resposta. */
export function cacheLabel(expires: number, now: number): string | null {
  const minutes = cacheMinutesLeft(expires, now)
  if (minutes === null) return null
  if (minutes < 0) return '❄ cache frio'
  return minutes === 0 ? 'cache <1m' : `cache ${minutes}m`
}

/** O Handoff acende quando o chat pesa, ou quando o cache esfriou com contexto a reler. */
export function handoffLit(percent: number | null, cold: boolean): boolean {
  if (percent === null) return false
  return percent >= HANDOFF_AT_PERCENT || (cold && percent >= 20)
}

// ── Custo da próxima mensagem ─────────────────────────────────────────────────

/**
 * US$ por milhão de tokens de entrada: preço base e leitura de cache (tabela da Anthropic de
 * 2026-11-03). A escrita de cache é base × 1,25 (TTL 5m) ou × 2 (TTL 1h). Onde a tabela não traz
 * a leitura, vale a regra antiga de 0,1 × base. Modelo fora da tabela → a barra não estima.
 */
export const MODEL_PRICES: Record<string, { input: number; cacheRead: number }> = {
  'fable-5-2': { input: 8, cacheRead: 0.2 },
  'mythos-5-2': { input: 8, cacheRead: 0.2 },
  'fable-5-1': { input: 10, cacheRead: 1 },
  'mythos-5-1': { input: 10, cacheRead: 1 },
  'fable-5': { input: 10, cacheRead: 1 },
  'opus-5-5': { input: 4, cacheRead: 0.2 },
  'opus-5': { input: 5, cacheRead: 0.5 },
  'opus-4-8': { input: 5, cacheRead: 0.5 },
  'opus-4-7': { input: 5, cacheRead: 0.5 },
  'opus-4-6': { input: 5, cacheRead: 0.5 },
  'sonnet-5-5': { input: 2, cacheRead: 0.1 },
  'sonnet-5': { input: 2, cacheRead: 0.2 },
  'sonnet-4-6': { input: 3, cacheRead: 0.3 },
  'haiku-5-5': { input: 0.1, cacheRead: 0.01 },
  'haiku-4-5': { input: 1, cacheRead: 0.1 },
}
const CACHE_WRITE_FACTOR: Record<CacheTtl, number> = { '5m': 1.25, '1h': 2 }

/** O preço do modelo, a partir do nome como o `/model` mostra ("Opus 5.5", "claude-opus-5-5[1m]"). */
export function priceOf(model: string | null | undefined): { input: number; cacheRead: number } | null {
  const name = String(model ?? '').toLowerCase().replace(/[\s.]+/g, '-')
  const m = /(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(name)
  if (!m) return null
  const [, family, major, minor] = m
  // Versão que a tabela não tem (opus-5-1) não herda o preço da vizinha: a peça some.
  return MODEL_PRICES[minor ? `${family}-${major}-${minor}` : `${family}-${major}`] ?? null
}

/**
 * Quanto custa REENVIAR o contexto na próxima mensagem, em US$: com o cache quente, o preço de
 * leitura; frio, o de escrita (todo o contexto é gravado de novo). Não conta a saída nem o texto
 * novo — é o piso, e é o que muda quando o cache esfria.
 */
export function nextTurnCost(tokens: number | null | undefined, model: string | null | undefined, cold: boolean, ttl: CacheTtl): number | null {
  const price = priceOf(model)
  if (!price || !tokens || tokens <= 0) return null
  const perMillion = cold ? price.input * CACHE_WRITE_FACTOR[ttl] : price.cacheRead
  return (tokens / 1_000_000) * perMillion
}

/** "próx. msg ~$0.03"; abaixo de um centavo, "<$0.01". */
export function costLabel(usd: number | null): string | null {
  if (usd === null) return null
  return usd < 0.01 ? 'próx. msg <$0.01' : `próx. msg ~$${usd.toFixed(2)}`
}

// ── O que os hooks deixaram (hooks/bar-state.js) ──────────────────────────────

export type SessionBar = {
  projectId: string | null
  memory: { kind: 'fact' | 'hint' | 'none'; at: number } | null
  saved: { tokens: number; reads: number }
}

/** Lê o JSON do estado da sessão; qualquer coisa estranha vira null (a barra só omite). */
export function parseSessionBar(text: unknown): SessionBar | null {
  let raw: unknown
  try {
    raw = JSON.parse(String(text))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const r = raw as { projectId?: unknown; memory?: { kind?: unknown; at?: unknown } | null; saved?: { tokens?: unknown; reads?: unknown } }
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
  const kind = r.memory?.kind
  return {
    projectId: typeof r.projectId === 'string' && r.projectId ? r.projectId : null,
    memory: kind === 'fact' || kind === 'hint' || kind === 'none' ? { kind, at: n(r.memory?.at) } : null,
    saved: { tokens: n(r.saved?.tokens), reads: n(r.saved?.reads) },
  }
}

/** O nome do arquivo de estado da sessão (a mesma limpeza de `bar-state.js`). */
export function sessionBarFile(dir: string, sessionId: string): string {
  return `${dir.replace(/\/+$/, '')}/${sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'nosession'}.json`
}

/** 950 → "950"; 18_400 → "18k"; 1_250_000 → "1.3M". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(Math.round(n))
}

/** O último pedido: "memória 1 fato ✓", "memória ~ dica", "memória –"; nada antes do 1º. */
export function memoryLabel(memory: SessionBar['memory']): string | null {
  if (!memory) return null
  if (memory.kind === 'fact') return 'memória 1 fato ✓'
  if (memory.kind === 'hint') return 'memória ~ dica'
  return 'memória –'
}

/** "poupou ~18k tok" quando o portão de leitura evitou alguma leitura. */
export function savedLabel(saved: SessionBar['saved'] | undefined): string | null {
  if (!saved || saved.tokens <= 0) return null
  return `poupou ~${formatTokens(saved.tokens)} tok`
}

/** "khala ●" (respondeu), "khala ○ fora" (não respondeu), "khala" (ainda não checado). */
export function projectLabel(projectId: string | null | undefined, up: boolean | null): string | null {
  const name = projectId || null
  if (up === false) return name ? `${name} ○ fora` : 'Khala ○ fora'
  if (!name) return null
  return up ? `${name} ●` : name
}

/**
 * Corta a linha para caber: tira as partes pela ordem de `drop` (1 sai primeiro) até o texto
 * caber nas colunas. Partes sem `drop` nunca saem. O separador é " · ".
 */
export function fitParts(parts: Array<{ text: string | null; drop?: number }>, columns: number): string {
  let kept = parts.filter((p): p is { text: string; drop?: number } => Boolean(p.text))
  const width = () => kept.map(p => p.text).join(' · ').length
  const order = kept.filter(p => p.drop !== undefined).sort((a, b) => (a.drop ?? 0) - (b.drop ?? 0))
  for (const victim of order) {
    if (width() <= columns) break
    kept = kept.filter(p => p !== victim)
  }
  return kept.map(p => p.text).join(' · ')
}

// ── Estilo da barra (escolhido no portal, lido no GET /me) ────────────────────

/**
 * Os estilos da barra, a preferência de cada dev (`users.bar_style`, escolhida em Preferências
 * no portal). "classic" é a barra de sempre; os outros são sátiras de terminal antigo que usam
 * ícones no lugar das palavras para caber mais na linha. Espelha `BAR_STYLES` da API.
 */
export const BAR_STYLES = ['classic', 'mainframe', 'hacker', 'win95'] as const
export type BarStyle = (typeof BAR_STYLES)[number]

const isBarStyle = (value: unknown): value is BarStyle => (BAR_STYLES as readonly unknown[]).includes(value)

/** O `barStyle` do corpo do GET /me; qualquer coisa estranha vira null (a barra fica como está). */
export function parseBarStyle(text: unknown): BarStyle | null {
  try {
    const value = (JSON.parse(String(text)) as { barStyle?: unknown } | null)?.barStyle
    return isBarStyle(value) ? value : null
  } catch {
    return null
  }
}

/** As peças da barra de cima, na ordem em que aparecem. Espelha `BAR_PARTS` da API. */
export const BAR_PARTS = ['folder', 'project', 'sharing', 'cache', 'cost', 'memory', 'saved', 'rank'] as const
export type BarPart = (typeof BAR_PARTS)[number]

/**
 * As peças de quando a API ainda não diz quais (versão anterior ao `barParts`): a barra de
 * sempre, sem as peças novas. Quem nunca escolheu no portal recebe o padrão da própria API.
 */
export const LEGACY_PARTS: readonly BarPart[] = ['folder', 'project', 'cache', 'cost', 'memory', 'saved']

/** Quando a linha de baixo do prompt aparece. Espelha `BAR_BOTTOMS` da API. */
export const BAR_BOTTOMS = ['never', 'alerts', 'always'] as const
export type BarBottom = (typeof BAR_BOTTOMS)[number]

/** O que o GET /me diz sobre a cara da barra, além do estilo. */
export type BarLayout = {
  /** As peças escolhidas, na ordem canônica; null = a API não disse (vale `LEGACY_PARTS`). */
  parts: BarPart[] | null
  /** A linha de baixo; sem o campo (API anterior), fica como sempre foi: o tempo todo. */
  bottom: BarBottom
  /** Compartilhando com o time? null = a API não disse (a peça não aparece). */
  sharing: boolean | null
}

/**
 * Peças, linha de baixo e compartilhamento do corpo do GET /me. Peça desconhecida (versão nova
 * da API) é ignorada; corpo ilegível vira null (a barra fica como está).
 */
export function parseBarLayout(text: unknown): BarLayout | null {
  let body: { barParts?: unknown; barBottom?: unknown; sharedConsciousness?: unknown } | null
  try {
    body = JSON.parse(String(text))
  } catch {
    return null
  }
  if (!body || typeof body !== 'object') return null
  const chosen = Array.isArray(body.barParts) ? (body.barParts as unknown[]) : null
  return {
    parts: chosen ? BAR_PARTS.filter(part => chosen.includes(part)) : null,
    bottom: (BAR_BOTTOMS as readonly unknown[]).includes(body.barBottom) ? (body.barBottom as BarBottom) : 'always',
    sharing: typeof body.sharedConsciousness === 'boolean' ? body.sharedConsciousness : null,
  }
}

/** A posição do dev no ranking da semana (`me.rank` do GET /ranking); null fora dele ou ilegível. */
export function parseRank(text: unknown): number | null {
  try {
    const rank = (JSON.parse(String(text)) as { me?: { rank?: unknown } | null } | null)?.me?.rank
    return typeof rank === 'number' && Number.isInteger(rank) && rank > 0 ? rank : null
  } catch {
    return null
  }
}

/**
 * A linha de baixo aparece agora? `alerts` só com algo a fazer: cache frio, chat pesado
 * (o Handoff aceso) ou o Khala fora do ar.
 */
export function bottomShown(mode: BarBottom, alert: { cold: boolean; lit: boolean; up: boolean | null }): boolean {
  if (mode === 'never') return false
  if (mode === 'always') return true
  return alert.cold || alert.lit || alert.up === false
}

/** De onde a barra tira a credencial, na ordem dos hooks. `files` = textos dos `.env` candidatos. */
export type CredentialSources = {
  envKey?: string | null
  envUrl?: string | null
  optionKey?: string | null
  optionUrl?: string | null
  files: readonly unknown[]
}

const usable = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.trim() : ''
  return text && !/^\$\{[^}]+\}$/.test(text) ? text : null
}

/**
 * O `.env` do projeto entra só com `KHALA_PROJECT_ENV=1` (ou `true`) no ambiente — a mesma regra
 * de `env-fallback.js`. Sem isso, um repositório clonado com chave e URL no `.env` redirecionaria
 * a barra e os hooks de quem o abre para outro servidor.
 */
export function projectEnvAllowed(value: unknown): boolean {
  return /^(1|true)$/i.test(String(value ?? '').trim())
}

/** O texto do `.env` do projeto, ou '' sem o opt-in (ou sem pasta). */
async function projectEnvText($: EngineInterface, dir: string): Promise<string> {
  const flag = await Promise.resolve($.env.get('KHALA_PROJECT_ENV')).catch(() => undefined)
  if (!dir || !projectEnvAllowed(flag)) return ''
  const text = await $.fs.read(`${dir.replace(/\/+$/, '')}/.env`).catch(() => '')
  return typeof text === 'string' ? text : ''
}

/**
 * A chave e a URL para onde ela pode ir, pela MESMA regra dos hooks (`env-fallback.js` e
 * `plugin-options.js`): a chave vem do ambiente, senão da opção do plugin, senão do 1º arquivo
 * que a tiver. Chave do ambiente vai para a URL do ambiente, senão da opção; chave da opção, só
 * para a URL da opção; chave de arquivo, só para a URL do MESMO arquivo — nunca para uma
 * `KHALA_URL` do ambiente, que um `.claude/settings.json` de projeto pode definir. Sem URL, o padrão.
 * @returns null quando não há chave em lugar nenhum
 */
export function credentialPair(sources: CredentialSources): { key: string; url: string } | null {
  const envKey = usable(sources.envKey)
  if (envKey) return { key: envKey, url: usable(sources.envUrl) ?? usable(sources.optionUrl) ?? DEFAULT_URL }
  // A chave da opção segue só a URL da opção, nunca a do ambiente (como em plugin-options.js).
  const optionKey = usable(sources.optionKey)
  if (optionKey) return { key: optionKey, url: usable(sources.optionUrl) ?? DEFAULT_URL }
  // Placeholder `${...}` num arquivo não é chave: o próximo arquivo decide (como no env-fallback.js).
  const owner = sources.files.find(text => usable(envFileValue(text, 'KHALA_API_KEY')))
  if (owner === undefined) return null
  const fileKey = usable(envFileValue(owner, 'KHALA_API_KEY')) as string
  return { key: fileKey, url: usable(envFileValue(owner, 'KHALA_URL')) ?? DEFAULT_URL }
}

/**
 * A pasta atual, curta: `~` no lugar da home e, fundo demais, só as duas últimas pastas
 * (`/Users/x/apps/acme/nodejs/portal` → `~/…/nodejs/portal`). O que a statusline do terminal
 * mostra — o app desktop não desenha a statusline, então a barra traz o caminho.
 */
export function shortPath(dir: string, home: string | null): string {
  const clean = dir.replace(/\/+$/, '') || '/'
  const base = home ? home.replace(/\/+$/, '') : ''
  const inHome = base !== '' && (clean === base || clean.startsWith(`${base}/`))
  const root = inHome ? '~' : ''
  const rest = (inHome ? clean.slice(base.length) : clean).split('/').filter(Boolean)
  if (rest.length <= 3) return rest.length ? `${root}/${rest.join('/')}` : root || '/'
  return `${root}/…/${rest.slice(-2).join('/')}`
}

/** A branch do `git branch --show-current`; vazio (HEAD solto) ou fora de repositório → null. */
export function branchOf(stdout: unknown): string | null {
  const name = String(stdout ?? '').trim()
  return name && !/\s/.test(name) ? name : null
}

/** O que a barra sabe agora, cru, para cada estilo escrever do seu jeito. */
export type BarFacts = {
  /** A pasta atual já curta (`shortPath`); null antes da 1ª leitura. */
  folder?: string | null
  /** A branch do git na pasta atual; null fora de repositório. */
  branch?: string | null
  projectId: string | null
  /** O Khala respondeu ao /health/ready? null antes da 1ª checagem. */
  up: boolean | null
  /** `cacheMinutesLeft`: null antes da 1ª resposta, -1 frio. */
  cacheMinutes: number | null
  costUsd: number | null
  memory: 'fact' | 'hint' | 'none' | null
  savedTokens: number
  /** O Handoff está aceso (o chat pesa, ou esfriou com contexto a reler). */
  lit: boolean
  /** As peças escolhidas no portal; null/ausente = `LEGACY_PARTS` (a barra de sempre). */
  parts?: readonly BarPart[] | null
  /** Compartilhando com o time (∞) ou isolado (⊘); null/ausente = a peça some. */
  sharing?: boolean | null
  /** Posição no ranking da semana; null/ausente = a peça some (isolado ou sem economia). */
  rank?: number | null
}

/** A peça foi escolhida? Sem escolha da API, vale a barra de sempre. */
const shows = (f: BarFacts, part: BarPart) => (f.parts ?? LEGACY_PARTS).includes(part)

/** A peça, se escolhida; senão null (sai da linha). */
function only<T>(f: BarFacts, part: BarPart, value: T | null): T | null {
  return shows(f, part) ? value : null
}

/** Compartilhamento e ranking: os textos de cada estilo, iguais às SPECS da prévia do portal. */
type SocialText = { team: Segment; alone: Segment; rank: (n: number) => Segment }

/** Um pedaço da linha, com a cor do estilo. */
export type Segment = {
  text: string
  color?: string
  backgroundColor?: string
  bold?: boolean
  /** Dado que não se reescreve (caminho, branch): fica fora das minúsculas da barra. */
  verbatim?: boolean
}

/** A barra pronta para desenhar: os pedaços, a cor de base e os rótulos dos dois botões. */
export type StyledBar = {
  segments: Segment[]
  base: { color?: string; backgroundColor?: string }
  /** Clássico: a linha fica apagada com o cache quente e acende quando esfria. */
  dimWhenWarm: boolean
  compact: string
  handoff: string
}

type Part = { segment: Segment | null; drop?: number }

/**
 * As peças novas, já filtradas pela escolha e pelo que se sabe. Sem espaço, a ordem de saída é
 * pasta, compartilhamento (muda pouco), economia, ranking (o portal mostra inteiro), custo, projeto.
 */
function socialParts(f: BarFacts, t: SocialText): { sharing: Part; rank: Part } {
  const sharing = typeof f.sharing === 'boolean' ? (f.sharing ? t.team : t.alone) : null
  const rank = typeof f.rank === 'number' && f.rank > 0 ? t.rank(f.rank) : null
  return { sharing: { segment: only(f, 'sharing', sharing), drop: 0.5 }, rank: { segment: only(f, 'rank', rank), drop: 1.5 } }
}

/**
 * Corta como o `fitParts`, mas com pedaços coloridos: tira as partes pela ordem de `drop` até
 * a linha (prefixo, partes com o separador, sufixo) caber nas colunas. Parte sem `drop` fica.
 */
export function fitSegments(prefix: Segment[], parts: Part[], separator: Segment, suffix: Segment[], columns: number): Segment[] {
  let kept = parts.filter((p): p is { segment: Segment; drop?: number } => p.segment !== null)
  const fixed = [...prefix, ...suffix].reduce((n, seg) => n + seg.text.length, 0)
  const width = () => fixed + kept.reduce((n, p) => n + p.segment.text.length, 0) + Math.max(0, kept.length - 1) * separator.text.length
  const order = kept.filter(p => p.drop !== undefined).sort((a, b) => (a.drop ?? 0) - (b.drop ?? 0))
  for (const victim of order) {
    if (width() <= columns) break
    kept = kept.filter(p => p !== victim)
  }
  const body = kept.flatMap((p, i) => (i === 0 ? [p.segment] : [separator, p.segment]))
  return [...prefix, ...body, ...suffix]
}

/**
 * "kh4l4": o leet de filme, só em a/e/o. O `i` fica: `1` ao lado de `l` vira um borrão
 * ("b1ll1ng") e o nome do projeto deixa de ser lido.
 */
export function leet(text: string): string {
  return text.replace(/[aeo]/gi, c => ({ a: '4', e: '3', o: '0' })[c.toLowerCase()] ?? c)
}

/** Até onde o nome do projeto vai antes de virar "…": cabe "acme-billing", não o repo inteiro. */
export const PROJECT_NAME_MAX = 16

/**
 * O nome do projeto, curto: acima do teto corta na última palavra inteira (`-`, `_` ou `.`) e
 * põe "…" ("acme-billing-services" → "acme-billing…"); sem onde quebrar, corta seco.
 */
export function shortName(name: string, max = PROJECT_NAME_MAX): string {
  if (name.length <= max) return name
  const head = name.slice(0, max)
  const cut = Math.max(head.lastIndexOf('-'), head.lastIndexOf('_'), head.lastIndexOf('.'))
  return `${cut >= 4 ? head.slice(0, cut) : head.slice(0, max - 1)}…`
}

/** ¢ do mainframe: ".06", "<.01", "1.20". */
function mainframeCents(usd: number): string {
  if (usd < 0.01) return '<.01'
  return usd < 1 ? `.${Math.round(usd * 100).toString().padStart(2, '0')}` : usd.toFixed(2)
}

/** "~/…/nodejs/portal ⎇ main": pasta e branch, como dado (fora das minúsculas). */
function whereText(f: BarFacts, branchMark: (branch: string) => string): string | null {
  if (!f.folder) return null
  return f.branch ? `${f.folder}${branchMark(f.branch)}` : f.folder
}

/** A pasta + branch dos estilos retrô: `⎇` marca a branch, como nos prompts de terminal. */
function retroWhere(f: BarFacts): Segment | null {
  const text = whereText(f, branch => ` ⎇ ${branch}`)
  return text ? { text, verbatim: true } : null
}

function classicBar(f: BarFacts, columns: number): StyledBar {
  const cache = f.cacheMinutes === null ? null : f.cacheMinutes < 0 ? '❄ cache frio' : f.cacheMinutes === 0 ? 'cache <1m' : `cache ${f.cacheMinutes}m`
  const seg = (text: string | null): Segment | null => (text ? { text } : null)
  const where = whereText(f, branch => ` (${branch})`)
  const social = socialParts(f, { team: { text: '∞ time' }, alone: { text: '⊘ isolado' }, rank: n => ({ text: `🏆 #${n}` }) })
  const segments = fitSegments(
    [],
    [
      { segment: { text: 'Khala' } },
      // Mesma ordem de saída de antes, com a pasta saindo primeiro.
      { segment: only(f, 'folder', where ? { text: where, verbatim: true } : null), drop: 0 },
      { segment: only(f, 'project', seg(projectLabel(f.projectId ? shortName(f.projectId) : null, f.up))), drop: 3 },
      social.sharing,
      { segment: only(f, 'cache', seg(cache)) },
      { segment: only(f, 'cost', seg(costLabel(f.costUsd))), drop: 2 },
      { segment: only(f, 'memory', seg(memoryLabel(f.memory ? { kind: f.memory, at: 0 } : null))) },
      { segment: only(f, 'saved', seg(savedLabel({ tokens: f.savedTokens, reads: 0 }))), drop: 1 },
      social.rank,
    ],
    { text: ' · ' },
    [],
    columns,
  )
  return { segments, base: {}, dimWhenWarm: true, compact: 'Compactar', handoff: 'Handoff' }
}

// Fósforo verde do IBM 3270; o cache frio vira âmbar (o "alarme" da tela).
const GREEN = '#33ff66'
const AMBER = '#ffb000'

function mainframeBar(f: BarFacts, columns: number): StyledBar {
  const name = shortName(f.projectId || 'khala').toUpperCase()
  const project =
    f.up === false ? `⌂ ${name} ○ OFF` : f.projectId || f.up ? `⌂ ${name}${f.up ? ' ●' : ''}` : null
  const cache =
    f.cacheMinutes === null ? null : f.cacheMinutes < 0 ? { text: '◷ FRIO', color: AMBER, bold: true } : { text: `◷ ${f.cacheMinutes === 0 ? '<1' : f.cacheMinutes}M` }
  const memory = f.memory === 'fact' ? '⛁ 1✓' : f.memory === 'hint' ? '⛁ ~' : f.memory === 'none' ? '⛁ –' : null
  const social = socialParts(f, { team: { text: '∞ TIME' }, alone: { text: '⊘ SÓ' }, rank: n => ({ text: `♛ #${n}` }) })
  const segments = fitSegments(
    [{ text: 'READY ▏ ' }],
    [
      { segment: only(f, 'folder', retroWhere(f)), drop: 0 },
      { segment: only(f, 'project', project ? { text: project } : null), drop: 3 },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      { segment: only(f, 'cost', f.costUsd === null ? null : { text: `¢ ${mainframeCents(f.costUsd)}` }), drop: 2 },
      { segment: only(f, 'memory', memory ? { text: memory } : null) },
      { segment: only(f, 'saved', f.savedTokens > 0 ? { text: `⇣ ${formatTokens(f.savedTokens).toUpperCase()}` } : null), drop: 1 },
      social.rank,
    ],
    // Campos do 3270 separados por espaço largo: com um só, "● ◷ 58M ¢ .05" vira uma sopa.
    { text: '  ' },
    [],
    columns,
  )
  return { segments, base: { color: GREEN }, dimWhenWarm: false, compact: 'PF3⤓', handoff: 'PF4⇄' }
}

// Neon de filme hacker dos anos 90.
const MAGENTA = '#ff4fd8'
const CYAN = '#33ffff'
const RED = '#ff5555'
// O "::" em tom apagado: separa sem disputar atenção com os valores.
const HACKER_DIM = '#8a7fa8'

function hackerBar(f: BarFacts, columns: number): StyledBar {
  const name = leet(shortName(f.projectId || 'khala'))
  const project =
    f.up === false ? { text: `⌂ ${name} 0ffl1n3`, color: RED } : f.projectId || f.up ? { text: `⌂ ${name}${f.up ? ' ●' : ''}`, color: CYAN } : null
  const cache =
    f.cacheMinutes === null ? null : f.cacheMinutes < 0 ? { text: '◷ fr10', color: RED, bold: true } : { text: `◷ ${f.cacheMinutes === 0 ? '<1' : f.cacheMinutes}m` }
  const memory = f.memory === 'fact' ? '⛁ h1t' : f.memory === 'hint' ? '⛁ m4yb3' : f.memory === 'none' ? '⛁ m155' : null
  const social = socialParts(f, {
    team: { text: '∞ h1v3', color: CYAN },
    alone: { text: '⊘ l0n3r', color: CYAN },
    rank: n => ({ text: `#${n} 3l1t3`, color: MAGENTA }),
  })
  const segments = fitSegments(
    [{ text: '[K}{4L4]', color: MAGENTA }, { text: ' :: ', color: HACKER_DIM }],
    [
      { segment: only(f, 'folder', retroWhere(f)), drop: 0 },
      { segment: only(f, 'project', project), drop: 3 },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      { segment: only(f, 'cost', f.costUsd === null ? null : { text: f.costUsd < 0.01 ? '$<.01' : `$${f.costUsd.toFixed(2).replace(/^0/, '')}`, color: MAGENTA }), drop: 2 },
      { segment: only(f, 'memory', memory ? { text: memory } : null) },
      { segment: only(f, 'saved', f.savedTokens > 0 ? { text: `⇣ ${formatTokens(f.savedTokens)} pwn3d`, color: CYAN } : null), drop: 1 },
      social.rank,
    ],
    { text: ' :: ', color: HACKER_DIM },
    [],
    columns,
  )
  return { segments, base: { color: '#e5e5e5' }, dimWhenWarm: false, compact: '<⤓>', handoff: '<⇄>' }
}

// Cinza do Windows 95, barra de título azul-marinho e o ajudante que ninguém chamou.
const WIN_GRAY = '#c0c0c0'
const WIN_NAVY = '#000080'
const WIN_MAROON = '#800000'
export const WIN95_TIP = '⌕ parece que você está tentando economizar tokens.'

function win95Bar(f: BarFacts, columns: number): StyledBar {
  const name = shortName(f.projectId || 'khala')
  const project = f.up === false ? `⌂ ${name} ○ fora` : f.projectId || f.up ? `⌂ ${name}${f.up ? ' ●' : ''}` : null
  const cache =
    f.cacheMinutes === null ? null : f.cacheMinutes < 0 ? { text: '◷ frio', color: WIN_MAROON, bold: true } : { text: `◷ ${f.cacheMinutes === 0 ? '<1' : f.cacheMinutes} min` }
  const cost = f.costUsd === null ? null : f.costUsd < 0.01 ? '¢ <0,01' : `¢ ${f.costUsd.toFixed(2).replace('.', ',')}`
  const memory = f.memory === 'fact' ? '⛁ 1 ✓' : f.memory === 'hint' ? '⛁ ~' : f.memory === 'none' ? '⛁ –' : null
  const social = socialParts(f, { team: { text: '∞ time' }, alone: { text: '⊘ isolado' }, rank: n => ({ text: `🏆 #${n}` }) })
  const segments = fitSegments(
    [{ text: '▣ Khala.exe', color: '#ffffff', backgroundColor: WIN_NAVY }, { text: ' │ ' }],
    [
      { segment: only(f, 'folder', retroWhere(f)), drop: 0 },
      { segment: only(f, 'project', project ? { text: project } : null), drop: 3 },
      social.sharing,
      { segment: only(f, 'cache', cache) },
      { segment: only(f, 'cost', cost ? { text: cost } : null), drop: 2 },
      { segment: only(f, 'memory', memory ? { text: memory } : null) },
      { segment: only(f, 'saved', f.savedTokens > 0 ? { text: `⇣ ${formatTokens(f.savedTokens)}` } : null), drop: 1 },
      social.rank,
      // O palpite só quando o Handoff acende, e é o primeiro a sair se faltar espaço.
      { segment: f.lit ? { text: WIN95_TIP, color: WIN_NAVY } : null, drop: -1 },
    ],
    { text: ' │ ' },
    [],
    columns,
  )
  return { segments, base: { color: '#000000', backgroundColor: WIN_GRAY }, dimWhenWarm: false, compact: '⤓', handoff: '⇄' }
}

function barOf(style: BarStyle | null | undefined, facts: BarFacts, columns: number): StyledBar {
  switch (style) {
    case 'mainframe':
      return mainframeBar(facts, columns)
    case 'hacker':
      return hackerBar(facts, columns)
    case 'win95':
      return win95Bar(facts, columns)
    default:
      return classicBar(facts, columns)
  }
}

/**
 * A barra no estilo escolhido. Estilo desconhecido (versão nova da API) cai no clássico.
 * Tudo sai em minúsculas, em todo estilo — texto e botões: a barra fica quieta ao lado do
 * prompt, e caixa alta grita (a pedido do dono).
 */
export function styledBar(style: BarStyle | null | undefined, facts: BarFacts, columns: number): StyledBar {
  const bar = barOf(style, facts, columns)
  return {
    ...bar,
    // Caminho e branch são dado (como o código do login): ficam como vieram.
    segments: bar.segments.map(seg => (seg.verbatim ? seg : { ...seg, text: seg.text.toLowerCase() })),
    compact: bar.compact.toLowerCase(),
    handoff: bar.handoff.toLowerCase(),
  }
}

export const HANDOFF_PROMPT = [
  'Escreva um handoff para este trabalho continuar num chat novo, sem nenhum outro contexto.',
  '',
  'Comece pelo projeto, a pasta e a branch. Depois:',
  '- Objetivo: uma ou duas linhas.',
  '- Feito: o que mudou, com caminhos de arquivo, e como cada mudança foi verificada. Nunca apresente como feito o que foi só planejado, pulado ou não testado.',
  '- Não feito: o que está pela metade e o bloqueio concreto.',
  '- Git: mudanças locais, commits, push e PRs abertos, como vistos por último neste chat ("na última checagem").',
  '- Próximos passos em ordem. O primeiro executável: um arquivo, um comando ou uma decisão. Marque com "precisa do usuário" o que depende dele.',
  '- Não refazer: decisões tomadas e por quê, abordagens que falharam.',
  '',
  'Só o estado final do que mudou. Aponte para arquivos em vez de copiá-los. Nunca inclua segredos, valores de ambiente ou logs crus. ' +
    'Escreva na língua do usuário. Bullets curtos, no máximo ~40 linhas. Não use ferramentas. Responda só com o handoff.',
].join('\n')

/** A mensagem que abre o chat limpo. */
export function handoffMessage(text: string): string {
  return `Handoff do chat anterior:\n\n${text.trim()}\n\nContinue com o próximo passo. Se ele estiver marcado "precisa do usuário", diga o que precisa e espere.`
}

/** A linha do `/khala debug`: o estado sem nenhum segredo. */
export function debugLine(p: {
  version: string
  credential: string
  percent: number | null
  cache: string | null
  ttl: CacheTtl
  handoff: string
}): string {
  return [
    `Khala ${p.version}`,
    `credencial: ${p.credential}`,
    `contexto: ${p.percent === null ? 'ainda não lido' : `${p.percent}%`}`,
    `cache: ${p.cache ?? 'sem resposta ainda'} (TTL ${p.ttl})`,
    `último handoff: ${p.handoff}`,
  ].join(' | ')
}

/** O texto de um arquivo de credencial traz uma `KHALA_API_KEY`? */
const hasKey = (text: unknown) => /^\s*KHALA_API_KEY\s*=\s*\S/m.test(String(text))

/** De onde vem a credencial, sem mostrá-la. Os hooks de comando resolvem o mesmo em `plugin-options.js`. */
async function credentialOf($: EngineInterface, options: Record<string, unknown> | undefined): Promise<string> {
  // Same order as the hooks and `credentialPair`: the environment first, then the plugin option.
  const fromEnv = await Promise.resolve($.env.get('KHALA_API_KEY')).catch(() => undefined)
  if (typeof fromEnv === 'string' && fromEnv.trim() && !fromEnv.includes('${')) return 'ambiente'
  if (typeof options?.api_key === 'string' && options.api_key.trim()) return 'opção do plugin'
  // A mesma ordem dos hooks (env-fallback.js): o .env do PROJETO (só com KHALA_PROJECT_ENV=1),
  // a credencial da MÁQUINA (onde o /khala:login e o Conectar gravam), depois o .env do plugin.
  const root = await Promise.resolve($.session.root()).catch(() => '')
  if (hasKey(await projectEnvText($, String(root ?? '')))) return '.env do projeto'
  if (hasKey(await readMachineCredentials($))) return 'credencial da máquina'
  if (hasKey(await $.fs.read(`${$.plugin.root}/.env`).catch(() => ''))) return '.env do plugin'
  return 'nenhuma — rode /khala:login'
}

async function refreshUsage($: EngineInterface) {
  const usage = await $.session.usage().catch(() => null)
  const ctx = usage?.context
  if (!ctx) return
  const percent = ctx.percent || (ctx.window ? ((ctx.tokens ?? 0) / ctx.window) * 100 : 0)
  const rounded = Math.round(percent)
  if (rounded !== (await read($, contextPercent))) {
    await update($, contextPercent, () => rounded)
    $.ui.invalidate('ui.render')
  }
  const tokens = ctx.tokens ?? Math.round((percent / 100) * (ctx.window ?? 0))
  const model = String((await Promise.resolve($.session.model()).catch(() => '')) || '') || null
  const before = await read($, meter)
  if (!before || before.tokens !== tokens || before.model !== model) {
    await update($, meter, () => ({ tokens, model }))
    $.ui.invalidate('ui.render')
  }
}

/** O mesmo diretório que o `os.homedir()` dos hooks: HOME, ou USERPROFILE no Windows. */
async function homeDir($: EngineInterface): Promise<string | null> {
  const home =
    (await Promise.resolve($.env.get('HOME')).catch(() => undefined)) || (await Promise.resolve($.env.get('USERPROFILE')).catch(() => undefined))
  return home ? String(home) : null
}

/** Onde os hooks gravam o estado da barra: `KHALA_BAR_DIR`, ou `~/.khala/bar` (bar-state.js). */
async function sessionBarDir($: EngineInterface): Promise<string | null> {
  const fromEnv = await Promise.resolve($.env.get('KHALA_BAR_DIR')).catch(() => undefined)
  if (fromEnv) return String(fromEnv)
  const home = await homeDir($)
  return home ? `${home}/.khala/bar` : null
}

/** A credencial da máquina: `KHALA_CREDENTIALS_FILE`, ou `~/.khala/credentials` (machine-credentials.js). */
async function machineCredentialsFile($: EngineInterface): Promise<string | null> {
  const fromEnv = await Promise.resolve($.env.get('KHALA_CREDENTIALS_FILE')).catch(() => undefined)
  if (fromEnv) return String(fromEnv)
  const home = await homeDir($)
  return home ? `${home}/.khala/credentials` : null
}

/** O texto da credencial da máquina, ou '' quando não há. */
async function readMachineCredentials($: EngineInterface): Promise<string> {
  const file = await machineCredentialsFile($)
  if (!file) return ''
  const text = await $.fs.read(file).catch(() => '')
  return typeof text === 'string' ? text : ''
}

/** Relê o que os hooks deixaram para esta sessão. Arquivo ausente → a barra omite as partes. */
const GIT_TIMEOUT_MS = 2_000
let whereBusy = false
/** Lê a pasta atual e a branch (um `git` curto, com teto); só redesenha se mudou. */
async function refreshWhere($: EngineInterface) {
  if (whereBusy) return
  whereBusy = true
  try {
    const dir = String((await Promise.resolve($.session.cwd()).catch(() => '')) || '')
    if (!dir) return
    const git = await $.process
      .run(['git', '-C', dir, 'branch', '--show-current'], { timeoutMs: GIT_TIMEOUT_MS })
      .catch(() => null)
    const next = { folder: shortPath(dir, await homeDir($)), branch: git && git.exitCode === 0 ? branchOf(git.stdout) : null }
    if (JSON.stringify(next) !== JSON.stringify(await read($, where))) {
      await update($, where, () => next)
      $.ui.invalidate('ui.render')
    }
  } finally {
    whereBusy = false
  }
}

async function refreshSessionBar($: EngineInterface) {
  const dir = await sessionBarDir($)
  const id = String((await Promise.resolve($.session.id()).catch(() => '')) || '')
  if (!dir || !id) return
  const next = parseSessionBar(await $.fs.read(sessionBarFile(dir, id)).catch(() => ''))
  if (JSON.stringify(next) !== JSON.stringify(await read($, sessionBar))) {
    await update($, sessionBar, () => next)
    $.ui.invalidate('ui.render')
  }
}

/** Os checks do `/health/ready` de que a memória depende: a busca (OpenSearch) e o control-plane. */
const MEMORY_CHECKS = ['knowledgeIndex', 'mysql'] as const

/**
 * O Khala está pronto para a memória? O `/health/ready` sem `?strict` responde 200 também quando
 * está DEGRADED: o 200 sozinho deixava o ponto verde com a busca fora do ar. Vale o corpo:
 * - `UP` → pronto;
 * - `DEGRADED` com a busca e o MySQL UP (caiu outra coisa, ex.: Redis) → pronto: a memória funciona;
 * - `DEGRADED` com um deles fora, ou sem os checks, e qualquer outro status → fora;
 * - sem `status` (Khala antigo, proxy) → vale o 200.
 */
export function isReady(res: { ok?: boolean; text?: unknown } | null | undefined): boolean {
  if (!res?.ok) return false
  let body: { status?: unknown; checks?: Record<string, { status?: unknown } | undefined> } | null
  try {
    body = JSON.parse(String(res.text))
  } catch {
    return true
  }
  const status = body?.status
  if (typeof status !== 'string') return true
  if (status === 'UP') return true
  if (status !== 'DEGRADED') return false
  return MEMORY_CHECKS.every(name => body?.checks?.[name]?.status === 'UP')
}

let healthBusy = false
/** O ponto de conexão: o Khala responde ao `/health/ready`? Uma checagem por vez. */
async function checkHealth($: EngineInterface, options: Record<string, unknown> | undefined) {
  if (healthBusy) return
  // Sem credencial a barra é o Conectar; não há o que checar ainda.
  const cred = await read($, credential)
  if (cred === null || needsLogin(cred)) return
  healthBusy = true
  try {
    const url = (await healthUrl($, options)).replace(/\/+$/, '')
    // O fetch do engine não tem timeout: sem o teto, uma chamada pendurada deixaria `healthBusy`
    // preso e o ponto congelado para sempre. Estourou → conta como fora.
    const res = await Promise.race([
      $.http.fetch(`${url}/health/ready`, { headers: { accept: 'application/json' } }).catch(() => null),
      $.clock.sleep(HEALTH_TIMEOUT_MS).then(() => null),
    ])
    const up = isReady(res)
    if (up !== (await read($, online))) {
      await update($, online, () => up)
      $.ui.invalidate('ui.render')
    }
    // Com o Khala respondendo (mesmo DEGRADED), relê o estilo escolhido no portal: a troca chega
    // em até um minuto.
    if (res?.ok) await refreshBarStyle($, options)
  } finally {
    healthBusy = false
  }
}

/**
 * Lê o estilo da barra no GET /me com a chave dos hooks, para o host que acompanha a chave
 * (`credentialPair`). Falha, resposta estranha ou estilo desconhecido: fica o que já estava.
 * A chave vai só no cabeçalho, nunca para o log nem para o store.
 */
async function refreshBarStyle($: EngineInterface, options: Record<string, unknown> | undefined) {
  const pair = credentialPair({
    envKey: (await Promise.resolve($.env.get('KHALA_API_KEY')).catch(() => undefined)) ?? null,
    envUrl: (await Promise.resolve($.env.get('KHALA_URL')).catch(() => undefined)) ?? null,
    optionKey: typeof options?.api_key === 'string' ? options.api_key : null,
    optionUrl: typeof options?.url === 'string' ? options.url : null,
    files: [
      await projectEnvText($, projectDir),
      await readMachineCredentials($),
      await $.fs.read(`${$.plugin.root}/.env`).catch(() => ''),
    ],
  })
  if (!pair) return
  const res = await Promise.race([
    $.http.fetch(`${pair.url.replace(/\/+$/, '')}/me`, { headers: { 'x-api-key': pair.key, accept: 'application/json' } }).catch(() => null),
    $.clock.sleep(HEALTH_TIMEOUT_MS).then(() => null),
  ])
  const style = res && res.ok ? parseBarStyle(res.text) : null
  const layout = res && res.ok ? parseBarLayout(res.text) : null
  if (layout && JSON.stringify(layout) !== JSON.stringify(await read($, barLayout))) {
    await update($, barLayout, () => layout)
    await $.store.set('barLayout', layout).catch(() => undefined)
    $.ui.invalidate('ui.render')
  }
  if (style && style !== (await read($, barStyle))) {
    await update($, barStyle, () => style)
    await $.store.set('barStyle', style).catch(() => undefined)
    $.ui.invalidate('ui.render')
  }
  // Por último: um /ranking lento não atrasa o estilo nem as peças.
  if (layout) await refreshRank($, pair, layout)
}

/** Troca a posição guardada e redesenha, só se mudou. */
async function setRank($: EngineInterface, rank: number | null) {
  if (rank === (await read($, rankNow))) return
  await update($, rankNow, () => rank)
  $.ui.invalidate('ui.render')
}

/**
 * A posição no ranking da semana, só para quem pôs a peça na barra (uma chamada a menos para o
 * resto). Sem economia: `me` vem nulo e a peça some. Falha: fica a posição que havia. Isolado
 * não entra no ranking: a posição sai na hora, sem perguntar (uma falha não deixa `⊘ · 🏆` juntos).
 */
async function refreshRank($: EngineInterface, pair: { key: string; url: string }, layout: BarLayout) {
  if (!(layout.parts ?? LEGACY_PARTS).includes('rank')) return
  if (layout.sharing === false) return setRank($, null)
  const res = await Promise.race([
    $.http
      .fetch(`${pair.url.replace(/\/+$/, '')}/ranking?limit=1`, { headers: { 'x-api-key': pair.key, accept: 'application/json' } })
      .catch(() => null),
    $.clock.sleep(HEALTH_TIMEOUT_MS).then(() => null),
  ])
  if (!res || !res.ok) return
  await setRank($, parseRank(res.text))
}

/** O estilo da sessão anterior, para a barra nascer já no estilo certo (antes do 1º GET /me). */
async function restoreBarStyle($: EngineInterface) {
  if ((await read($, barStyle)) === null) {
    const saved = await $.store.get('barStyle').catch(() => null)
    if (isBarStyle(saved)) await update($, barStyle, () => saved)
  }
  // As peças e a linha de baixo também, por conta própria: a 1ª barra já sai como o dev escolheu.
  if ((await read($, barLayout)) !== null) return
  const layout = (await $.store.get('barLayout').catch(() => null)) as Partial<BarLayout> | null
  // Guardado no formato da barra; revalida pelo mesmo leitor do /me (store de versão antiga não quebra).
  const restored =
    layout && typeof layout === 'object'
      ? parseBarLayout(JSON.stringify({ barParts: layout.parts, barBottom: layout.bottom, sharedConsciousness: layout.sharing }))
      : null
  if (restored) await update($, barLayout, () => restored)
}

/** Uma resposta do chat principal voltou: o cache está quente por mais um TTL inteiro. */
async function cacheTouched($: EngineInterface, usage: unknown) {
  const now = await $.clock.now()
  ttl = nextTtl(ttl, usage, lastResponseAt === undefined ? undefined : now - lastResponseAt)
  lastResponseAt = now
  await update($, cacheExpires, () => now + CACHE_TTL[ttl])
  // Sobrevive a um /reload-plugins: o cache do chat não esfriou por causa disso.
  await $.store.set('cacheMemo', { expires: now + CACHE_TTL[ttl], ttl, last: now }).catch(() => undefined)
  $.ui.invalidate('ui.render')
}

async function compact($: EngineInterface) {
  if (await read($, busy)) return
  await update($, busy, () => 'compact')
  try {
    // O /compact do próprio app, como se digitado: ele espera o chat ficar ocioso. O
    // PreCompact do Khala destila a sessão antes.
    await $.command.run({ command: 'compact', args: '' })
    await update($, cacheExpires, () => 0)
  } catch (error) {
    $.ui.toast(`Khala: não deu para compactar (${String(error instanceof Error ? error.message : error).slice(0, 120)})`)
  } finally {
    await update($, busy, () => null)
    $.ui.invalidate('ui.render')
  }
}

/** Escreve o handoff por fork: o mesmo modelo sobre o chat como está, sem turno e sem ferramentas. */
async function startHandoff($: EngineInterface) {
  if (await read($, busy)) return
  await update($, busy, () => 'handoff')
  $.ui.invalidate('ui.render')
  const forked = (await $.model.fork({ prompt: HANDOFF_PROMPT }).catch(() => null)) as ModelForkResult | null
  if (forked?.isAnswered && forked.text.trim()) {
    handoffText = forked.text
    lastHandoff = 'escrito pelo fork'
    return
  }
  lastHandoff = 'o fork não escreveu nada'
  await update($, busy, () => null)
  $.ui.toast('Khala: o handoff não foi escrito; nada foi limpo.')
  $.ui.invalidate('ui.render')
}

/**
 * Limpa o chat e manda o handoff para dentro dele. Roda do relógio da sessão, e não do
 * clique: um hook que o turno espera não pode rodar comandos.
 */
export async function finishHandoff($: EngineInterface) {
  if (handoffText === undefined) return
  const text = handoffText
  handoffText = undefined
  try {
    await $.command.run({ command: 'clear', args: '' })
    await update($, cacheExpires, () => 0)
    await $.prompt.submit({ text: handoffMessage(text) })
    lastHandoff = 'concluído: chat limpo e resumo enviado'
  } catch (error) {
    lastHandoff = 'falhou ao limpar ou enviar'
    $.ui.toast(`Khala: o handoff falhou (${String(error instanceof Error ? error.message : error).slice(0, 120)})`)
  } finally {
    await update($, busy, () => null)
    $.ui.invalidate('ui.render')
  }
}

// ── Conectar (device-flow pela barra) ──────────────────────────────────────────

/** Error a device-flow POST rejects with when the API does not answer in time. */
const POST_TIMEOUT_MESSAGE = 'timeout'

/**
 * A device-flow POST with the same deadline as every other bar call: a stalled API must not
 * leave the Connect button waiting forever. Rejects with `POST_TIMEOUT_MESSAGE` on timeout.
 */
const post = ($: EngineInterface, url: string, body: unknown) =>
  Promise.race([
    $.http.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    }),
    $.clock.sleep(HEALTH_TIMEOUT_MS).then(() => {
      throw new Error(POST_TIMEOUT_MESSAGE)
    }),
  ])

/** Abre o navegador no link do código. Se não der, a barra mostra o link para clicar. */
async function openBrowser($: EngineInterface, link: string): Promise<boolean> {
  // Só http(s): o link vem do servidor, e `open` abriria qualquer esquema (file:, app:).
  if (!/^https?:\/\//i.test(link)) return false
  for (const opener of ['open', 'xdg-open']) {
    const done = await $.process.run([opener, link], { timeoutMs: 10_000 }).catch(() => null)
    if (done && done.exitCode === 0) return true
  }
  return false
}

/** Botão Conectar: pede o código ao backend e abre o navegador nele. */
async function startLogin($: EngineInterface, url: string) {
  const res = await post($, `${url.replace(/\/+$/, '')}/device/code`, { clientName: CLIENT_NAME }).catch((error: unknown) => ({
    ok: false,
    status: 0,
    text: String(error),
  }))
  const body = res.ok ? unwrap(res.text) : null
  if (!body || !body.deviceCode || !body.userCode || !body.verificationUriComplete) {
    await update($, login, (): Login => ({ stage: 'failed', why: res.status ? `o Khala respondeu ${res.status}` : `o Khala não respondeu em ${url}` }))
    $.ui.invalidate('ui.render')
    return
  }
  const now = await $.clock.now()
  const interval = Number(body.interval) || DEFAULT_INTERVAL_S
  const link = String(body.verificationUriComplete)
  await update($, login, (): Login => ({
    stage: 'waiting',
    userCode: String(body.userCode),
    link,
    deviceCode: String(body.deviceCode),
    url,
    expiresAt: now + (Number(body.expiresIn) || DEFAULT_EXPIRES_S) * 1000,
    nextPollAt: now + interval * 1000,
    interval,
  }))
  $.ui.invalidate('ui.render')
  const opened = await openBrowser($, link)
  $.ui.toast(
    opened
      ? `Khala: confira o código ${String(body.userCode)} no navegador e clique em Autorizar.`
      : `Khala: abra ${link} e autorize o código ${String(body.userCode)}.`,
  )
}

/**
 * Grava a chave aprovada na credencial da MÁQUINA pelo `machine-credentials.js` (arquivo 0600 —
 * o `$.fs.write` do motor não restringe permissão), com a chave no stdin, nunca na linha de
 * comando. Se o Node não rodar, o login falha com aviso: a chave nunca vai para um `.env` de
 * projeto, que pode não estar no `.gitignore`.
 * @returns se a chave ficou gravada
 */
async function saveCredential($: EngineInterface, apiKey: string, url: string): Promise<boolean> {
  const argv = ['node', `${$.plugin.root}/hooks/machine-credentials.js`]
  const done = await $.process.run(argv, { stdin: JSON.stringify({ apiKey, url }), timeoutMs: SAVE_TIMEOUT_MS }).catch(() => null)
  return Boolean(done && done.exitCode === 0)
}

/**
 * Um tique do relógio: consulta o status quando é hora. Aprovado → grava a chave na
 * credencial da máquina e avisa. Negado/expirado → diz por quê. Nunca loga a chave.
 */
async function pollLogin($: EngineInterface, projectDir: string, onConnected: (where: string) => Promise<void>) {
  const state = (await read($, login)) as Login
  const now = await $.clock.now()
  const step = loginStep(state, now)
  if (step === 'idle' || step === 'wait') return
  const waiting = state as Waiting
  if (step === 'expired') {
    await update($, login, (): Login => ({ stage: 'failed', why: 'o código expirou antes da aprovação' }))
    $.ui.invalidate('ui.render')
    return
  }
  await update($, login, (): Login => ({ ...waiting, nextPollAt: now + waiting.interval * 1000 }))
  const res = await post($, `${waiting.url.replace(/\/+$/, '')}/device/token`, { deviceCode: waiting.deviceCode }).catch(() => null)
  const body = res && res.ok ? unwrap(res.text) : null
  // Falha de rede num tique não encerra o login: tenta de novo no próximo.
  if (!body || !body.status) return
  if (body.status === 'denied') {
    await update($, login, (): Login => ({ stage: 'failed', why: 'a autorização foi negada no navegador' }))
  } else if (body.status === 'expired') {
    await update($, login, (): Login => ({ stage: 'failed', why: 'o código expirou antes da aprovação' }))
  } else if (body.status === 'approved' && typeof body.apiKey === 'string') {
    // O login sai de "esperando" ANTES de gravar: nenhum tique seguinte consulta o mesmo código.
    await update($, login, () => null)
    if (!(await saveCredential($, body.apiKey, waiting.url))) {
      await update($, login, (): Login => ({ stage: 'failed', why: 'não consegui gravar em ~/.khala/credentials (o Node não rodou); rode /khala:login' }))
      $.ui.invalidate('ui.render')
      return
    }
    const where = 'credencial da máquina'
    await onConnected(where)
    const shadowed = hasKey(await projectEnvText($, projectDir))
    $.ui.toast(`Khala conectado — ${String(body.userEmail ?? '')} · org ${String(body.tenantName ?? '')} (${maskKey(body.apiKey)}). ${connectedNote(shadowed)}`)
  }
  $.ui.invalidate('ui.render')
}

/** O fim do aviso de conectado: se um .env do projeto (com o opt-in) esconde a chave aqui. */
export function connectedNote(shadowedByProject: boolean): string {
  if (shadowedByProject) return 'Vale para todo projeto desta máquina, mas o .env deste projeto tem outra KHALA_API_KEY, que vence aqui: apague essa linha.'
  return 'Vale para todo projeto desta máquina, já na próxima mensagem.'
}

function startTimers($: EngineInterface, options: Record<string, unknown> | undefined) {
  if (timersOn) return
  timersOn = true
  // Um timer criado dentro de um pedido morre com ele; por isso nasce aqui.
  $.clock.every(TICK_MS, () => {
    void refreshUsage($).catch(() => undefined)
    void refreshSessionBar($).catch(() => undefined)
    void refreshWhere($).catch(() => undefined)
    // A linha de baixo não é redesenhada pelo invalidate: o relógio a refaz.
    void pushStatus($).catch(() => undefined)
    $.ui.invalidate('ui.render')
  })
  $.clock.every(HEALTH_MS, () => {
    void checkHealth($, options).catch(() => undefined)
  })
  void refreshSessionBar($).catch(() => undefined)
  void refreshWhere($).catch(() => undefined)
  $.clock.every(1_000, () => {
    void finishHandoff($).catch(() => undefined)
    void pollLogin($, projectDir, async where => {
      await update($, credential, () => where)
    }).catch(() => undefined)
  })
  void refreshUsage($).catch(() => undefined)
}

// A pasta do projeto da sessão: com KHALA_PROJECT_ENV=1, um .env ali vence a credencial da máquina.
let projectDir = '.'

/** Sem credencial nenhuma? Então a barra oferece Conectar. */
export function needsLogin(source: string | null): boolean {
  return source !== null && source.startsWith('nenhuma')
}

/** O valor de `KEY=valor` num .env (aspas tiradas), ou null. Linha repetida: vale a ÚLTIMA, como nos hooks. */
export function envFileValue(text: unknown, key: string): string | null {
  const all = [...String(text ?? '').matchAll(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, 'gm'))]
  const value = all.at(-1)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2')
  return value ? value : null
}

/** A URL do Khala para o Conectar: ambiente → opção do plugin → padrão (produção). */
async function khalaUrl($: EngineInterface, options: Record<string, unknown> | undefined): Promise<string> {
  const fromEnv = await Promise.resolve($.env.get('KHALA_URL')).catch(() => undefined)
  if (fromEnv) return String(fromEnv)
  if (typeof options?.url === 'string' && options.url.trim()) return options.url.trim()
  return DEFAULT_URL
}

/**
 * A URL que o ponto de conexão checa: o mesmo host para onde os hooks mandam a chave
 * (`credentialPair`). Sem chave nenhuma, a URL do Conectar (ambiente → opção → padrão), a mesma
 * do `/khala:login`: uma `KHALA_URL` no ambiente — inclusive a de um `.claude/settings.json` de
 * projeto confiável — escolhe onde o login acontece, e o servidor mostrado é esse.
 */
async function healthUrl($: EngineInterface, options: Record<string, unknown> | undefined): Promise<string> {
  const pair = credentialPair({
    envKey: (await Promise.resolve($.env.get('KHALA_API_KEY')).catch(() => undefined)) ?? null,
    envUrl: (await Promise.resolve($.env.get('KHALA_URL')).catch(() => undefined)) ?? null,
    optionKey: typeof options?.api_key === 'string' ? options.api_key : null,
    optionUrl: typeof options?.url === 'string' ? options.url : null,
    files: [
      await projectEnvText($, projectDir),
      await readMachineCredentials($),
      await $.fs.read(`${$.plugin.root}/.env`).catch(() => ''),
    ],
  })
  return pair ? pair.url : khalaUrl($, options)
}

async function restoreCache($: EngineInterface) {
  if ((await read($, cacheExpires)) !== 0) return
  const memo = (await $.store.get('cacheMemo').catch(() => null)) as { expires: number; ttl: CacheTtl; last?: number } | null
  if (!memo || !memo.expires) return
  ttl = memo.ttl
  lastResponseAt = memo.last
  await update($, cacheExpires, () => memo.expires)
}

/** As colunas da última barra desenhada: o relógio monta a linha de baixo sem um `e` à mão. */
let lastColumns = 100
let lastStatus: string | undefined

/**
 * O que a barra mostra agora, no estilo escolhido. Sai mesmo antes de qualquer medida: numa
 * sessão filha (aberta por outra sessão) o contexto e o cache podem não ter número ainda, e
 * projeto, conexão e botões já valem. `withFolder: false` tira a pasta: embaixo do prompt a statusline do terminal já a mostra.
 */
async function barNow($: EngineInterface, columns: number, withFolder = true) {
  const percent = await read($, contextPercent)
  const now = await $.clock.now()
  const expires = await read($, cacheExpires)
  const cold = expires > 0 && expires <= now
  const lit = handoffLit(percent, cold)
  const bar = (await read($, sessionBar)) as SessionBar | null
  const m = await read($, meter)
  const here = (await read($, where)) as { folder: string; branch: string | null } | null
  const layout = (await read($, barLayout)) as BarLayout | null
  const up = await read($, online)
  const styled = styledBar(
    (await read($, barStyle)) as BarStyle | null,
    {
      folder: withFolder ? here?.folder ?? null : null,
      branch: withFolder ? here?.branch ?? null : null,
      projectId: bar?.projectId ?? null,
      up,
      cacheMinutes: cacheMinutesLeft(expires, now),
      costUsd: nextTurnCost(m?.tokens, m?.model, cold, ttl),
      memory: bar?.memory?.kind ?? null,
      savedTokens: bar?.saved?.tokens ?? 0,
      lit,
      parts: layout?.parts ?? null,
      sharing: layout?.sharing ?? null,
      rank: await read($, rankNow),
    },
    columns,
  )
  return { styled, cold, lit, up, bottom: layout?.bottom ?? 'always' }
}

/** Fixa a linha do Khala embaixo do prompt; só chama o app quando o texto muda. */
function pinStatus($: EngineInterface, text: string | undefined) {
  if (text === lastStatus) return
  lastStatus = text
  $.ui.status(text)
}

/**
 * A linha de baixo do prompt, ao lado da statusline: projeto, cache, custo, memória e economia,
 * em texto (a linha do app não leva cor). Sem credencial, some; sem medida, sai sem cache e custo.
 */
async function pushStatus($: EngineInterface) {
  if (needsLogin(await read($, credential)) || (await read($, login))) return pinStatus($, undefined)
  const now = await barNow($, Math.max(40, lastColumns), false)
  // A linha de baixo segue a escolha do portal: nunca, só em alerta, ou sempre.
  const visible = bottomShown(now.bottom, now)
  pinStatus($, visible ? now.styled.segments.map(seg => seg.text).join('') : undefined)
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    void $.command.register({ name: 'khala', description: 'Khala: /khala debug mostra o estado da barra e da credencial.' }).catch(() => undefined)
    projectDir = String((await Promise.resolve($.session.root()).catch(() => '')) || '.')
    startTimers($, options as Record<string, unknown> | undefined)
    await restoreCache($).catch(() => undefined)
    await restoreBarStyle($).catch(() => undefined)
    const where = await credentialOf($, options as Record<string, unknown> | undefined).catch(() => null)
    await update($, credential, () => where)
    void checkHealth($, options as Record<string, unknown> | undefined).catch(() => undefined)
    return next(e)
  })

  // /khala debug — o diagnóstico que o effortless tem e o Khala não tinha.
  on('command.run', async ($, e, next) => {
    if (e.command !== 'khala' && e.command !== 'khala:khala') return next(e)
    if (e.args.trim().toLowerCase() !== 'debug') return { text: 'Use /khala debug.' }
    try {
    const manifest = await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`).catch(() => '')
    let version = '?'
    try {
      version = `v${String(JSON.parse(String(manifest)).version ?? '?')}`
    } catch {
      // manifesto ilegível: a versão fica '?', o resto do diagnóstico continua valendo.
    }
    return {
      text: debugLine({
        version,
        credential: await credentialOf($, options as Record<string, unknown> | undefined),
        percent: await read($, contextPercent),
        cache: cacheLabel(await read($, cacheExpires), await $.clock.now()),
        ttl,
        handoff: lastHandoff,
      }),
    }
    } catch (error) {
      // Diagnóstico que quebra não pode travar o comando: diz o que houve e segue.
      return { text: `Khala: o diagnóstico falhou (${String(error instanceof Error ? error.message : error).slice(0, 120)})` }
    }
  })

  // Toda resposta do chat principal deixa o cache quente por mais um TTL.
  on('turn.step', async function* ($, e, next) {
    const answer = yield* next(e)
    if (e.agentId === undefined && answer?.usage) await cacheTouched($, answer.usage).catch(() => undefined)
    if (e.agentId === undefined) await refreshSessionBar($).catch(() => undefined)
    // Um `cd` ou `git switch` no turno aparece logo, sem esperar o relógio.
    if (e.agentId === undefined) await refreshWhere($).catch(() => undefined)
    return answer
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    startTimers($, options as Record<string, unknown> | undefined)
    const { Box, Text, Button } = $.ui.resolve(e)
    const columns = Number(e.props.bodyColumns) || 100
    lastColumns = columns
    const state = await read($, busy)
    const loginState = (await read($, login)) as Login
    // Sem credencial (ou no meio do login): a barra é a porta de entrada, antes de tudo.
    if (needsLogin(await read($, credential)) || loginState) {
      pinStatus($, undefined)
      return (
        <Box key="khala-bar" flexDirection="row" gap={1}>
          {loginState?.stage === 'waiting' ? (
            // Minúsculas como o resto da barra, mas o código fica como veio: tem que bater com o do navegador.
            <Text key="khala-login-wait">{`khala · autorize o código ${loginState.userCode} no navegador`}</Text>
          ) : (
            <Text key="khala-login-off" dimColor>
              {loginState?.stage === 'failed' ? `khala · não conectou: ${loginState.why}` : 'khala · não conectado'}
            </Text>
          )}
          {loginState?.stage === 'waiting' ? (
            <Button key="khala-login-cancel" variant="secondary" label="cancelar" onPress={async () => {
              await update($, login, () => null)
              $.ui.invalidate('ui.render')
            }} />
          ) : (
            <Button key="khala-connect" variant="primary" label={loginState?.stage === 'failed' ? 'tentar de novo' : 'conectar'} onPress={async () =>
              startLogin($, await khalaUrl($, options as Record<string, unknown> | undefined))
            } />
          )}
        </Box>
      )
    }
    const current = await barNow($, Math.max(20, columns - BUTTONS_COLUMNS))
    await pushStatus($).catch(() => undefined)
    const { styled, cold, lit } = current
    const buttons = state ? (
      <Text key="khala-busy" dimColor>{state === 'handoff' ? 'escrevendo o handoff…' : 'compactando…'}</Text>
    ) : (
      [
        <Button key="khala-compact" variant="secondary" label={styled.compact} onPress={() => compact($)} />,
        <Button key="khala-handoff" variant={lit ? 'primary' : 'secondary'} label={styled.handoff} onPress={() => startHandoff($)} />,
      ]
    )
    // A barra inteira, colorida e com os botões, fica acima do prompt em toda superfície. No
    // terminal ela também vai, só em texto, para a linha de baixo (`pushStatus`): em teste, os dois.
    return (
      <Box key="khala-bar" flexDirection="row" gap={1}>
        <Text key="khala-status" dimColor={styled.dimWhenWarm && !cold} color={styled.base.color} backgroundColor={styled.base.backgroundColor}>
          {styled.segments.map((seg, i) => (
            <Text key={`khala-seg-${i}`} color={seg.color} backgroundColor={seg.backgroundColor} bold={seg.bold}>
              {seg.text}
            </Text>
          ))}
        </Text>
        {buttons}
      </Box>
    )
  })
}
