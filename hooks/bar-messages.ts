import { translator } from './bar-i18n'
import type { Catalog, Locale, Message, Translate } from './bar-i18n'

/**
 * Every sentence and label of the session bar a person sees, in English and Brazilian
 * Portuguese: the bar line of each style, the Connect flow, toasts and the `/khala debug`
 * answer. Text only the model reads (the handoff fork prompt) is English and lives in
 * `bar-text.ts`. Symbols and numbers that read the same in both (`🏆 #2`, `◷ 59m`, `READY ▏`)
 * stay inline in the style code.
 *
 * Keep the bar labels in step with the portal preview (Preferences,
 * `web/src/features/preferences/constants.ts`, `SPECS`).
 */
const en = {
  // The classic bar line
  cacheCold: '❄ cache cold',
  cacheUnderMinute: 'cache <1m',
  cacheMinutes: 'cache {minutes}m',
  nextMessageUnderCent: 'next msg <$0.01',
  nextMessageCost: 'next msg ~${usd}',
  saved: 'saved ~{tokens} tok',
  projectDown: '{name} ○ offline',
  team: '∞ team',
  alone: '⊘ solo',
  // The three actions: /compact in place, a clean chat with a summary, a new session with one
  compactButton: 'summarize',
  restartButton: 'restart',
  forkButton: 'fork',
  // The short labels of the newer styles
  nextShort: 'next ${usd}',
  nextShortUnderCent: 'next <$0.01',
  savedShort: 'saved {tokens} tok',
  // The retro styles
  mainframeCold: '◷ COLD',
  mainframeTeam: '∞ TEAM',
  mainframeAlone: '⊘ SOLO',
  hackerCold: '◷ c0ld',
  win95Cold: '◷ cold',
  win95Tip: '⌕ it looks like you are trying to save tokens.',
  mircCold: '*cache cold*',
  bbsCold: ' ◷ cold ',
  avalancheCold: '❄ cache froze',
  ninjaCold: '✕ cache cold',
  matrixWake: 'wake up, {who}',
  matrixCold: 'déjà vu: cache cold',
  matrixLit: 'red pill',
  messengerSays: '{who} says:',
  messengerAway: '{who} is away',
  messengerAt: 'at {name}',
  messengerCold: 'the cache cooled off',
  messengerLit: 'nudge',
  pagerCold: 'uh-oh! cache cold',
  decimalSeparator: '.',
  // Connect (device flow) and the busy states
  loginWaiting: 'khala · authorize code {code} in the browser',
  loginFailed: 'khala · not connected: {why}',
  loginOff: 'khala · not connected',
  cancelButton: 'cancel',
  retryButton: 'try again',
  connectButton: 'connect',
  busyHandoff: 'writing the summary…',
  busyCompact: 'compacting…',
  busyFork: 'writing the summary for the new session…',
  whyStatus: 'Khala answered {status}',
  whyNoAnswer: 'Khala did not answer at {url}',
  whyExpired: 'the code expired before it was approved',
  whyDenied: 'the authorization was denied in the browser',
  whyNotSaved: 'could not write ~/.khala/credentials (Node did not run); run /khala:login',
  // Toasts
  compactFailed: 'Khala: could not compact ({error})',
  handoffNotWritten: 'Khala: the summary was not written; nothing was cleared.',
  handoffFailed: 'Khala: could not restart ({error})',
  forkNotWritten: 'Khala: the summary was not written; nothing changed.',
  forkFailed: 'Khala: could not fork ({error})',
  forkCopied: 'Khala: summary saved and the command copied. Paste it in a terminal to open the new session; this one stays as it is.',
  forkRun: 'Khala: summary saved. Run this in a terminal to open the new session; this one stays as it is: {command}',
  forkWindows: 'Khala: summary saved at {file}. Open a new Claude Code session in this folder and send: Read {file}. This chat stays as it is.',
  loginOpened: 'Khala: check code {code} in the browser and click Authorize.',
  loginOpenLink: 'Khala: open {link} and authorize code {code}.',
  connected: 'Khala connected — {email} · org {tenant} ({key}). {note}',
  connectedNote: 'It applies to every project on this machine, from the next message.',
  connectedShadowed:
    "It applies to every project on this machine, but this project's .env has another KHALA_API_KEY, which wins here: delete that line.",
  // The message that opens the clean chat after a handoff. It is submitted as the PERSON's own
  // message (they see it in their chat), so it is localized; the "needs the user" marker stays
  // literal because the fork writes it in English (see HANDOFF_PROMPT).
  handoffMessage:
    'Handoff from the previous chat:\n\n{text}\n\nContinue with the next step. If it is marked "needs the user", say what you need and wait.',
  // The message that opens a forked session. The other chat goes on by itself, so this one waits
  // for the person instead of taking the same next step.
  forkMessage:
    'Forked from another chat, which goes on by itself:\n\n{text}\n\nDo not continue that work on your own: say in one line what you have, then wait for the instruction.',
  // /khala debug
  commandDescription: 'Khala: /khala debug shows the state of the bar and the credential.',
  commandUsage: 'Use /khala debug.',
  debugFailed: 'Khala: the diagnostic failed ({error})',
  debugCredential: 'credential: {source}',
  debugContext: 'context: {percent}%',
  debugContextUnread: 'context: not read yet',
  debugCache: 'cache: {cache} (TTL {ttl})',
  debugCacheNoReply: 'no reply yet',
  debugHandoff: 'last restart: {handoff}',
  handoffNone: 'none this session',
  handoffWritten: 'written by the model',
  handoffEmpty: 'the model wrote nothing',
  handoffDone: 'done: chat cleared and summary sent',
  handoffClearFailed: 'failed to clear or send',
  sourceEnv: 'environment',
  sourceProjectEnv: 'project .env',
  sourceMachine: 'machine credential',
  sourcePluginEnv: 'plugin .env',
  sourceNone: 'none — run /khala:login',
}

export type BarKey = keyof typeof en

const ptBR: Record<BarKey, Message> = {
  cacheCold: '❄ cache frio',
  cacheUnderMinute: 'cache <1m',
  cacheMinutes: 'cache {minutes}m',
  nextMessageUnderCent: 'próx. msg <$0.01',
  nextMessageCost: 'próx. msg ~${usd}',
  saved: 'poupou ~{tokens} tok',
  projectDown: '{name} ○ fora',
  team: '∞ time',
  alone: '⊘ isolado',
  compactButton: 'resumir',
  restartButton: 'recomeçar',
  forkButton: 'bifurcar',
  nextShort: 'próx ${usd}',
  nextShortUnderCent: 'próx <$0,01',
  savedShort: 'poupou {tokens} tok',
  mainframeCold: '◷ FRIO',
  mainframeTeam: '∞ TIME',
  mainframeAlone: '⊘ SÓ',
  hackerCold: '◷ fr10',
  win95Cold: '◷ frio',
  win95Tip: '⌕ parece que você está tentando economizar tokens.',
  mircCold: '*cache frio*',
  bbsCold: ' ◷ frio ',
  avalancheCold: '❄ cache congelou',
  ninjaCold: '✕ cache frio',
  matrixWake: 'wake up, {who}',
  matrixCold: 'déjà vu: cache frio',
  matrixLit: 'pílula vermelha',
  messengerSays: '{who} diz:',
  messengerAway: '{who} está ausente',
  messengerAt: 'em {name}',
  messengerCold: 'o cache esfriou',
  messengerLit: 'chamar atenção',
  pagerCold: 'uh-oh! cache frio',
  decimalSeparator: ',',
  loginWaiting: 'khala · autorize o código {code} no navegador',
  loginFailed: 'khala · não conectou: {why}',
  loginOff: 'khala · não conectado',
  cancelButton: 'cancelar',
  retryButton: 'tentar de novo',
  connectButton: 'conectar',
  busyHandoff: 'escrevendo o resumo…',
  busyCompact: 'compactando…',
  busyFork: 'escrevendo o resumo da sessão nova…',
  whyStatus: 'o Khala respondeu {status}',
  whyNoAnswer: 'o Khala não respondeu em {url}',
  whyExpired: 'o código expirou antes da aprovação',
  whyDenied: 'a autorização foi negada no navegador',
  whyNotSaved: 'não consegui gravar em ~/.khala/credentials (o Node não rodou); rode /khala:login',
  compactFailed: 'Khala: não deu para compactar ({error})',
  handoffNotWritten: 'Khala: o resumo não foi escrito; nada foi limpo.',
  handoffFailed: 'Khala: não deu para recomeçar ({error})',
  forkNotWritten: 'Khala: o resumo não foi escrito; nada mudou.',
  forkFailed: 'Khala: não deu para bifurcar ({error})',
  forkCopied: 'Khala: resumo salvo e comando copiado. Cole num terminal para abrir a sessão nova; esta continua como está.',
  forkRun: 'Khala: resumo salvo. Rode num terminal para abrir a sessão nova; esta continua como está: {command}',
  forkWindows: 'Khala: resumo salvo em {file}. Abra uma sessão nova do Claude Code nesta pasta e mande: Leia {file}. Este chat continua como está.',
  loginOpened: 'Khala: confira o código {code} no navegador e clique em Autorizar.',
  loginOpenLink: 'Khala: abra {link} e autorize o código {code}.',
  connected: 'Khala conectado — {email} · org {tenant} ({key}). {note}',
  connectedNote: 'Vale para todo projeto desta máquina, já na próxima mensagem.',
  connectedShadowed:
    'Vale para todo projeto desta máquina, mas o .env deste projeto tem outra KHALA_API_KEY, que vence aqui: apague essa linha.',
  forkMessage:
    'Bifurcado de outro chat, que continua sozinho:\n\n{text}\n\nNão continue aquele trabalho por conta própria: diga numa linha o que você tem e espere a instrução.',
  handoffMessage:
    'Handoff do chat anterior:\n\n{text}\n\nContinue com o próximo passo. Se ele estiver marcado "needs the user" (precisa do usuário), diga o que precisa e espere.',
  commandDescription: 'Khala: /khala debug mostra o estado da barra e da credencial.',
  commandUsage: 'Use /khala debug.',
  debugFailed: 'Khala: o diagnóstico falhou ({error})',
  debugCredential: 'credencial: {source}',
  debugContext: 'contexto: {percent}%',
  debugContextUnread: 'contexto: ainda não lido',
  debugCache: 'cache: {cache} (TTL {ttl})',
  debugCacheNoReply: 'sem resposta ainda',
  debugHandoff: 'último recomeço: {handoff}',
  handoffNone: 'nenhum nesta sessão',
  handoffWritten: 'escrito pelo modelo',
  handoffEmpty: 'o modelo não escreveu nada',
  handoffDone: 'concluído: chat limpo e resumo enviado',
  handoffClearFailed: 'falhou ao limpar ou enviar',
  sourceEnv: 'ambiente',
  sourceProjectEnv: '.env do projeto',
  sourceMachine: 'credencial da máquina',
  sourcePluginEnv: '.env do plugin',
  sourceNone: 'nenhuma — rode /khala:login',
}

export const barMessages: Catalog<BarKey> = { en, 'pt-BR': ptBR }

/** The bar's `t(key, vars)` for one locale. */
export function barText(locale: Locale): Translate<BarKey> {
  return translator(barMessages, locale)
}
