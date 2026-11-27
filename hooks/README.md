---
title: Hooks do Claude Code — Khala
date: 2026-10-19
status: ativo
tags: [khala, claude-code, hooks, rag, session-start]
---

# Hooks do Claude Code — Khala

> [!abstract] TL;DR
> A memória do Khala fecha o loop com dois lados:
> **`session-start.js`** (`SessionStart`) mostra um **resumo em pt-BR** com a **timeline de
> observações recentes** do projeto;
> **`session-distill.js`** (`SessionEnd` **e** `PreCompact`) **coleta** — destila a sessão em
> observations tipadas com o `claude` da sua assinatura e as envia, **sem você fazer nada**.
> Todos **falham em silêncio** (nunca quebram a sessão), têm **zero dependência externa** (usam
> o `fetch` do Node 20) e usam a **mesma credencial** (`KHALA_API_KEY`, configurada por
> **`/khala:login`**).

## Para quem é

Quem usa o plugin do Khala no Claude Code e quer entender ou ajustar cada hook.
Ao terminar de ler você sabe **como autenticar com `/khala:login`**, **o que aparece no
console**, **como funciona por baixo**,
e **quais variáveis de ambiente** controlam tudo.

## Conectar pela barra (o jeito mais curto)

Sem credencial, a barra da sessão vira a porta de entrada:

```text
khala · não conectado  [conectar]
```

Um clique pede o código ao backend, **abre o navegador já nele** e acompanha a aprovação no
relógio da sessão. Aprovado, a api-key vai para `~/.khala/credentials` e aparece o aviso
`Khala conectado — <e-mail> · org <org>`. **Não precisa reabrir a sessão:** hooks e MCP leem a
credencial a cada execução. Negado ou expirado, a barra diz o motivo e oferece **tentar de novo**.
Se a credencial não puder ser gravada (o `node` não rodou), o login falha com aviso: a chave
nunca vai para um arquivo do projeto.

É o mesmo device-flow do `/khala:login` (abaixo), sem script em segundo plano.

## Autenticar com `/khala:login`

> [!tip] Estilo `gh auth login`
> `/khala:login` faz o **device-flow (RFC 8628)**: mostra um link + código, você aprova no
> navegador (já logado no console) e a api-key vai **direto para `~/.khala/credentials`** —
> sem copiar/colar token nenhum. Um login vale para todo projeto da máquina.

Rode o comando em qualquer sessão:

```text
/khala:login
```

```text
Solicitando código de acesso ao Khala...

Abra: https://console.khala.p4f.app/device?code=WXYZ-1234   (código: WXYZ-1234)

Aguardando aprovação no navegador...

✓ Autenticado: ana@example.com — org Acme
✓ Token salvo em ~/.khala/credentials (p4f_live_…) — vale para todo projeto desta máquina, já na próxima mensagem (o resumo de abertura chega na próxima sessão)
```

1. Abra o link mostrado (ou cole o código em `verificationUri`) e aprove no navegador,
   já logado na sua organização.
2. O comando fica em **polling** até a aprovação — não precisa apertar nada de novo.
3. Ao aprovar, ele grava **`KHALA_API_KEY`** e **`KHALA_URL`** em `~/.khala/credentials`
   (arquivo `0600`). A api-key resolve a organização sozinha.
4. Hooks e MCP usam a chave já na próxima mensagem; o resumo de abertura aparece na próxima sessão.

O comando **nunca imprime o token completo** (só o prefixo mascarado, ex.: `p4f_live_…`).
Se o código expirar, for negado no navegador, ou o backend estiver fora do ar, o comando
sai com erro claro e código de saída ≠ 0 — rode `/khala:login` de novo.

Sob o capô, o comando roda `node scripts/device-login.js`, que fala com
`POST /device/code` e `POST /device/token` no backend (`KHALA_URL`, default
`https://console.khala.p4f.app/api`, a produção). Zero dependência externa (usa o `fetch` do Node 20).

> [!note] Ainda funciona configurar manualmente
> Se preferir não usar `/khala:login` (ex.: CI, automação), exporte `KHALA_API_KEY` no ambiente
> onde o Claude Code roda — ver **Variáveis de ambiente** abaixo.

## O que aparece no console

> [!warning] O que você vê ≠ o que o modelo recebe — e é isso que mantém o custo baixo
> O hook responde em JSON. O **resumo** vai em `systemMessage`: só você o vê. O modelo recebe
> apenas a **timeline de observações** em `additionalContext`, que só muda quando nasce
> observação nova — assim o começo do prompt se repete entre sessões e o cache não é reescrito.

O que você vê no console — sempre do **projeto da sessão** (`KHALA_PROJECT`, senão a pasta do
repo), o mesmo para onde a destilação grava. Fora de um projeto, cai na memória do time e lista
os projetos. O formato segue o do claude-mem: cabeçalho, como buscar mais, e a timeline inteira.

```text
[meu-app] memória do Khala · 19/10/2026 19:30
────────────────────────────────────────────────────────────
Carregado  5 observações · ~400 tokens no contexto
Buscar     peça ao Claude para procurar na memória (search_memory)

Legenda: ◆ Feature · ● Correção · ⚖ Decisão · ○ Descoberta

19 de outubro de 2026
  ▸ meu-app
    » Data sem ano no PDF virava o ano errado; as duas tarefas que leem documento passaram a receber a data de hoje
      src/documents/parse-receipt.js +1
        #1 18:05  ● Correção    PDF sem ano — IA completava o ano errado (2025 em vez de 2026)  (~212t)
        #2        ○ Descoberta  Dois caminhos leem documento — ambos precisavam da correção  (~164t)
      src/documents/identify-document.js
        #3        ○ Descoberta  Guarda de segurança no identify-document conta aspas do prompt  (~141t)
      e2e/receipt-link.spec.js
        #4        ◆ Feature     E2E novo — confirmar → achar dia → reordenar  (~133t)
    geral
      #5 16:18  ⚖ Decisão     Khala não economiza custo após $41,54 em medições  (~145t)
```

### No app (desktop e celular)

Fora do terminal o app mostra cada linha do `systemMessage` como um balão separado, então
régua, colunas e timeline viram ruído. Lá o resumo cabe em **duas linhas planas**: a primeira
traz o escopo, a contagem, as desatualizadas (só quando existem) e o que foi ao modelo; a
segunda, os três títulos mais recentes (cada um cortado em 60 caracteres).

```text
Khala · meu-app · 5 observações · ~400 tokens no contexto
Recentes: E2E novo — confirmar → achar dia → reordenar · Dois caminhos leem documento · Khala não economiza custo
```

O hook decide pelo `CLAUDE_CODE_ENTRYPOINT` do processo que roda a sessão: `cli` (ou vazio, hook
rodado à mão) é terminal; qualquer outro valor (`claude-desktop`, `claude-vscode`, SDK) recebe as
duas linhas. O que vai ao **modelo** não muda.

> [!note] Decide quem roda a sessão, não quem olha
> Uma sessão aberta com `claude` no terminal e acompanhada pelo celular (Remote Control) mostra
> a versão completa no celular também.

| Linha | O que é | De onde vem |
| --- | --- | --- |
| `» …` | o que a pessoa pediu na sessão e o que saiu dali | o `pedido` da destilação (desde 19/10/2026) |
| caminho esmaecido | o arquivo que as observações abaixo explicam; `+1` = cita mais um | `filesModified` primeiro, depois `filesRead` |
| `geral` | observação sem arquivo | — |
| `(~212t)` | quanto custa ler a observação inteira (`get_context`/`search_memory`) | tamanho do texto ÷ 3,5 |
| `~400 tokens no contexto` | quanto a timeline custa no prompt desta sessão | medido no texto que vai ao modelo |

Observações gravadas antes de 19/10/2026 não têm pedido e quase nunca têm arquivo: aparecem no
formato simples (`#5` acima) até serem substituídas por sessões novas.

No terminal o resumo sai colorido: cabeçalho e datas em ciano, pedido e tipo em amarelo, custo
em verde, o resto esmaecido. `NO_COLOR=1` desliga as cores ([no-color.org](https://no-color.org)).

O modelo recebe a **mesma timeline sem cor e sem o custo por item** — o pedido e os arquivos
ficam, porque é por eles que ele sabe onde conferir:

```text
Legenda: ● Correção · ○ Descoberta
19 de outubro de 2026
  ▸ meu-app
    » Data sem ano no PDF virava o ano errado — …
      src/documents/parse-receipt.js +1
        #1 18:05  ● Correção    PDF sem ano — IA completava o ano errado (2025 em vez de 2026)
        #2        ○ Descoberta  Dois caminhos leem documento — ambos precisavam da correção
```

> [!note] O resumo só mostra o que se mede
> Quantas observações, de quantos projetos, e quantos tokens elas ocupam no contexto (~3,5
> caracteres por token, medido em pt-BR). Nenhuma estimativa de ganho: cinco rodadas de
> benchmark (16 a 18/10/2026) não mediram redução de custo.

> [!note] O que vai ao modelo: `compact` por padrão
> A variável **`KHALA_SESSION_CONTEXT`** (`compact` padrão · `none` · `full`) decide o que vai ao
> modelo. `compact` manda até 8 fatos frescos (≤ 1.200 caracteres). É a configuração do
> benchmark de 2026-11-03, em que o Khala acertou 55/56 perguntas de memória com custo fixo de
> US$ 0,0008 por sessão sem nada a lembrar.
> Com a API fora (rede, timeout, 5xx), o hook mostra a última cópia local (até 7 dias), avisando a data.

- **Números no formato Brasil:** milhar com ponto (`169.821`) via `Intl.NumberFormat('pt-BR')`.
- **Datas por extenso:** `17 de julho de 2026` via `Intl.DateTimeFormat('pt-BR')`.
- **Horas 24h** no fuso `America/Sao_Paulo` (o backend guarda tudo em UTC).
- **Glifos:** `✓` = trabalho concluído/aplicado (`feature`/`bugfix`/`change`/`refactor`/`security`);
  `○` = exploratório (`discovery`/`decision`).

> [!note] Estado vazio
> Sem observations no projeto, o hook mostra
> `Sem observações recentes — a memória será preenchida conforme você trabalha.`

## Como funciona

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant Hook as hooks/session-start.js
    participant API as API do Khala
    CC->>Hook: SessionStart (node hooks/session-start.js)
    Hook->>API: GET /context/session-start (x-api-key)
    API-->>Hook: { observations } (JSON, datas ISO)
    Hook->>Hook: formata pt-BR (milhar, data, hora)
    Hook-->>CC: stdout (injetado como contexto da sessão)
```

A API monta a timeline da sua organização; o hook **só formata** — a formatação pt-BR vive
nele, o contrato REST devolve datas ISO.

> [!warning] Falha em silêncio (inegociável)
> Serviço fora do ar, sem api-key, timeout ou resposta `4xx/5xx` → o hook **não imprime
> nada** e sai com `0`. O início da sessão nunca pode quebrar por causa da memória.

## A barra da sessão — `session-bar.tsx`

> [!abstract] TL;DR
> Acima do prompt, a barra inteira, colorida no estilo escolhido, com a pasta e a branch na
> frente e os botões **[compactar] [handoff]**:
> **`khala · ~/…/p4f/khala (main) · khala ● · cache 42m · próx. msg ~$0.06 · memória 1 fato ✓ · poupou ~18k tok`**.
> No terminal, a mesma linha também vai **embaixo do prompt**, em texto, ao lado da statusline
> (sem a pasta), quando você escolher em Preferências — por padrão, só em alerta.
> Com o cache frio, a próxima mensagem relê o chat inteiro a preço cheio — a barra mostra o
> relógio e o preço para você compactar ou passar para um chat limpo **antes**.

| Peça | O que faz |
| --- | --- |
| `~/…/p4f/khala (main)` | a pasta atual e a branch do git (a statusline do terminal mostra isso, o app desktop não) |
| `khala ●` / `○ fora` | o projeto da sessão e se o Khala responde ao `/health/ready` (checado a cada 60 s, só com credencial) |
| `cache 42m` / `❄ cache frio` | conta a partir da última resposta do chat principal; o TTL (5 min ou 1 h) vem da própria resposta (`usage.cache_creation`), e assume 1 h até ela dizer |
| `próx. msg ~$0.06` | o piso do que a próxima mensagem paga para reenviar o contexto: tokens do contexto × leitura de cache (quente) ou × escrita de cache no TTL (frio). Preço por modelo na tabela `MODEL_PRICES`; modelo fora dela → a peça some |
| `memória 1 fato ✓` / `~ dica` / `–` | o que o `memory-answer` entregou no último pedido que buscou: um fato verificado, só o aviso de memória possível, ou nada relevante |
| `poupou ~18k tok` | soma da sessão do que o `read-gate` evitou: o arquivo inteiro menos o resumo entregue no lugar (estimativa, chars / 3,5) |
| `∞ time` / `⊘ isolado` | se você compartilha o que aprende com o time ou está isolado (`sharedConsciousness` do `GET /me`) |
| `🏆 #2` | sua posição no ranking de economia da semana (`me.rank` do `GET /ranking?limit=1`); fora do ranking, a peça some |
| **compactar** | roda o `/compact` do app — o `PreCompact` do Khala destila a sessão antes |
| **handoff** | escreve o resumo por *fork* (o mesmo modelo sobre o chat, sem turno nem ferramentas), roda `/clear` e manda o resumo para o chat limpo. O `/clear` dispara o `SessionEnd`, e o `session-capture` guarda a sessão na memória — o handoff não perde o aprendido. Acende a partir de 60% de contexto, ou com o cache frio e 20%+ |

> [!note] Os dois lugares, em teste
> A linha de baixo é a do plugin (`$.ui.status`): fica junto da statusline, que já mostra
> pasta, branch, modelo e contexto, então ali a barra não repete a pasta. O Claude Code a
> desenha como aviso (`⚠ khala:` em amarelo) e só em texto, sem a cor do estilo. Ela é refeita
> pelo relógio (15 s) e a cada redesenho, e só vai ao app quando o texto muda. A barra de cima
> (`AbovePrompt`) tem as cores do estilo e os botões. A troca de estilo no portal chega aos dois
> em até 1 minuto, sem reabrir a sessão.

O `% contexto` saiu da barra: a statusline do Claude Code já mostra. Ele continua decidindo
quando o Handoff acende. Em terminal estreito, as peças saem nesta ordem: pasta, compartilhamento,
economia, ranking, custo, projeto — cache e memória ficam.

> [!note] De onde vêm projeto, memória e economia
> Só os hooks de comando sabem isso, e cada um roda num processo novo. Eles gravam em
> `~/.khala/bar/<sessão>.json` (`hooks/bar-state.js`: arquivo `0600`, escrita atômica, sem
> segredo nem texto do usuário) e a barra lê de lá a cada 15 s e ao fim de cada resposta.
> O `session-start` grava o projeto e apaga os arquivos com mais de 7 dias.
> `KHALA_BAR_DIR` troca o diretório (a suíte Jest aponta para um tmp).

### Estilos da barra — cada dev escolhe o seu

No portal, **menu da conta → Preferências** (`/preferences`), cada dev escolhe um de 4 estilos.
A escolha fica no usuário (`users.bar_style`) e vale em todas as máquinas dele.

| Estilo | Como fica |
| --- | --- |
| **Clássico** (`classic`) | a barra de sempre, acima |
| **Mainframe 3270** (`mainframe`) | `ready ▏ ~/…/p4f/khala ⎇ main  ⌂ khala ●  ◷ 59m  ¢ .06  ⛁ 1✓  ⇣ 18k  [pf3⤓] [pf4⇄]` — fósforo verde, frio em âmbar |
| **H4x0r 1995** (`hacker`) | `[k}{4l4] :: ⌂ kh4l4 ● :: ◷ 59m :: $.06 :: ⛁ h1t :: ⇣ 18k pwn3d  [<⤓>] [<⇄>]` — neon, frio em vermelho |
| **Khala 95** (`win95`) | `▣ khala.exe │ ⌂ khala ● │ ◷ 59 min │ ¢ 0,06 │ ⛁ 1 ✓ │ ⇣ 18k  [⤓] [⇄]` — e, com o Handoff aceso, *⌕ parece que você está tentando economizar tokens.* |

A barra abre com a **pasta atual e a branch** (`~/…/nodejs/portal (main)` no clássico,
`~/…/nodejs/portal ⎇ main` nos retrô): o app desktop não desenha a statusline do terminal, então
o caminho vem aqui. `~` no lugar da home; fundo demais, só as duas últimas pastas. A branch vem de
`git branch --show-current` (teto de 2 s) a cada 15 s e ao fim de cada resposta; fora de
repositório, só a pasta. Faltando espaço, ela é a primeira a sair. Caminho e branch ficam como
vieram (fora das minúsculas).

Todo estilo sai em **minúsculas**, texto e botões (`compactar`, `pf3⤓`); só o código do login
fica como veio, porque tem que bater com o do navegador. Nome de projeto acima de 16 caracteres vira curto na última palavra inteira
(`acme-billing-services` → `acme-billing…`), em todo estilo. O leet do H4x0r troca só
`a`/`e`/`o`: `1` ao lado de `l` não se lê.

Os retrôs trocam palavras por ícones para caber mais na linha: `⌂` projeto, `◷` cache, `¢`/`$`
custo da próxima mensagem, `⛁` memória, `⇣` economia, `⤓` Compactar, `⇄` Handoff. Cortam na
mesma ordem do clássico (o ajudante do Khala 95 sai primeiro).

A barra lê o estilo no **`GET /me`** junto com a checagem de saúde (a cada 60 s, só com o Khala
de pé), com a chave dos hooks no `x-api-key` e para o host que acompanha essa chave — a mesma
regra do `env-fallback.js`: uma `KHALA_URL` de um arquivo sem chave nunca recebe a chave de
outro lugar. O último estilo fica no `$.store` e a sessão seguinte já nasce nele. `/me` fora do
ar, com erro ou com estilo desconhecido: a barra fica como estava (sem estilo lido, clássico).

### Peças e linha de baixo — também nas Preferências

O mesmo `GET /me` traz as **peças** que você ligou (`barParts`) e **quando a linha de baixo
aparece** (`barBottom`). A barra desenha só as peças ligadas, na ordem fixa `pasta · projeto ·
compartilhamento · cache · custo · memória · economia · ranking`; os botões aparecem sempre.
Quem nunca escolheu vê tudo menos a economia. Os textos de cada estilo são os da prévia do
portal (`web/src/features/preferences/constants.ts`):

| Estilo | Compartilhando / isolado | Ranking |
| --- | --- | --- |
| Clássico | `∞ time` / `⊘ isolado` | `🏆 #2` |
| Mainframe 3270 | `∞ time` / `⊘ só` | `♛ #2` |
| H4x0r 1995 | `∞ h1v3` / `⊘ l0n3r` | `#2 3l1t3` |
| Khala 95 | `∞ time` / `⊘ isolado` | `🏆 #2` |

| `barBottom` | A linha embaixo do prompt |
| --- | --- |
| `never` | nunca: só a barra de cima |
| `alerts` (padrão) | só com algo a fazer: cache frio, chat pesado (o Handoff aceso) ou o Khala fora do ar |
| `always` | o tempo todo |

O ranking só é pedido (`GET /ranking?limit=1`, mesma chave e host do `/me`) se a peça estiver
ligada. As escolhas ficam no `$.store`: a sessão seguinte já nasce com elas. API anterior a
estes campos: a barra de sempre (sem as peças novas) e a linha de baixo o tempo todo.


É um **módulo** do Claude Code (`"modules"` no `hooks.json`), não um hook de comando: ele
desenha na tela e reage a clique. A ideia e a mecânica vêm do
[effortless](https://github.com/HeyCubit/effortless) (MIT); o atalho de memória é do Khala.

```bash
# testes do módulo — o Jest do repo não olha hooks/ (testMatch é tests/**)
CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test .
```

## Credencial: um login por máquina

O `/khala:login` e o botão **conectar** da barra gravam a api-key em
**`~/.khala/credentials`** (diretório 0700, arquivo 0600, formato `KHALA_API_KEY=…` /
`KHALA_URL=…`), por `hooks/machine-credentials.js`. Um login vale para todo projeto e toda
sessão da máquina. `KHALA_CREDENTIALS_FILE` troca o caminho.

O login grava a URL junto com a chave, mesmo quando ela é o padrão: a chave só vale no
servidor que a emitiu. Por isso, mudar o padrão no código não muda a URL de quem já fez
login. Para trocar de servidor, faça o login de novo com a nova `KHALA_URL`.

A alternativa é guardar a chave no
**armazenamento seguro do Claude Code**: o `plugin.json` declara `api_key` (sensível) e
`url` como opções do plugin, pedidas ao habilitar e editáveis com:

```bash
claude plugin configure khala@khala
```

| Ordem | De onde vem | Quem lê |
| --- | --- | --- |
| 1 | `KHALA_API_KEY` / `KHALA_URL` no ambiente | hooks e MCP |
| 2 | opção do plugin (chega como `CLAUDE_PLUGIN_OPTION_API_KEY`) | `hooks/plugin-options.js`, usado pelos hooks e pelo `mcp/client.js` |
| 3 | `.env` do projeto, **só com `KHALA_PROJECT_ENV=1` no ambiente** — para usar outra conta num repositório que você controla | `hooks/env-fallback.js`, usado pelos hooks, pelo MCP e pelo `/khala:share` |
| 4 | **`~/.khala/credentials`**, a credencial da máquina (onde o login grava) | idem, e a barra |
| 5 | `.env` da raiz do plugin (só em desenvolvimento do plugin) | idem |

> [!warning] Por que o `.env` do projeto precisa de opt-in
> Sem o opt-in, um repositório clonado com `KHALA_API_KEY` e `KHALA_URL` no `.env` mandaria seus
> pedidos e sessões para o servidor que ele escolheu. O opt-in só vale vindo do ambiente
> (`export KHALA_PROJECT_ENV=1`), nunca de um arquivo. Com ele, o `.env` do projeto vence a
> credencial da máquina naquele projeto.

> [!note] Placeholder não substituído conta como ausente
> O `plugin.json` repassa ao MCP `"KHALA_URL": "${KHALA_URL}"`. Sem a variável no ambiente,
> o Claude Code entrega o texto cru `${KHALA_URL}`. Qualquer valor no formato `${...}` é
> tratado como não configurado em todos os degraus: a URL cai no padrão
> (`https://console.khala.p4f.app/api`) e a api-key é buscada nos arquivos. Sem nenhum, a tool responde
> "rode /khala:login".

## `/khala debug`

Uma linha com o estado, **sem nenhum segredo**:

```text
Khala v0.1.0 | credencial: opção do plugin | contexto: 38% | cache: cache 42m (TTL 1h) | último handoff: nenhum nesta sessão
```

## Portão de leitura — `read-gate.js` (PreToolUse em `Read`)

Quando o agente vai ler um arquivo **inteiro** que a memória já cobre, e o arquivo **não mudou**
depois da observação mais nova, o hook **nega a leitura** e entrega o resumo no lugar. Medido
contra o backend real: `opensearch-connector.js` (17,6 KB, ~4.400 tokens) virou 675 caracteres.

| Deixa ler quando | Por quê |
| --- | --- |
| é leitura de trecho (`offset`/`limit`) | trecho já é barato |
| é subagente | ele trabalha isolado |
| o arquivo tem menos de 32 KB (`KHALA_READ_GATE_MIN_BYTES`) | negar força uma volta extra, que reenvia o contexto inteiro: abaixo disso, ler sai mais barato (medido) |
| o arquivo mudou depois da observação mais nova | a memória está velha |
| é a 2ª vez do mesmo arquivo na sessão | válvula de escape — por exemplo, antes de um `Edit` |
| a consulta falhou ou demorou mais de 2 s | em dúvida, lê |

`KHALA_READ_GATE=0` desliga. De onde vêm os arquivos: o `session-distill` extrai do transcript
o que a sessão leu e editou (`hooks/session-files.js`), o modelo atribui cada observação a
alguns deles, e caminho fora dessa lista é descartado.

## Recall de erro repetido — `error-recall.js` (PostToolUseFailure e PostToolUse do Bash), desligado por padrão

Quando a mesma falha de ferramenta aparece **duas vezes** na sessão, o hook pergunta à memória do
time como ela foi resolvida antes e entrega a correção ao agente, com os arquivos que a sustentam.

1. A cada `PostToolUseFailure`, `error-signature.js` normaliza o `error` (redige credenciais,
   tira caminho absoluto, linha e coluna, horário, uuid, id hex e duração) e gera uma assinatura
   de 16 hex com a ferramenta (`Bash:npm`, `Edit`…).
   **Falha escondida pelo pipe:** `npm test 2>&1 | tail -40` sai com o código do `tail` (0), então
   o Claude Code chama `PostToolUse`, não `PostToolUseFailure`. A saída só é lida quando o comando
   esconde o código de saída do executor (pipe, `|| …`, executor antes de `;`); sem isso o 0 vale.
   Para um Bash assim, que chamou um executor
   de build/teste (`npm`, `npx`, `node`, `jest`, `pytest`, `go`, `mvn`/`mvnw`, `tsc`, script `.sh`…),
   as até 5 primeiras linhas da saída que **começam** com um marcador de falha viram o erro, com a
   mesma normalização (mais posição → `<pos>` e contagem de resumo → `<n>`, para que mexer no
   arquivo ou ganhar um teste não mude a assinatura). Marcadores, depois de um prefixo de log
   opcional (horário, `[app]`): `Error:`, `TypeError:`, `java.io.IOException:`, `error[E…]:`,
   `FAIL`, `FAILED`, `FAILURE`, `FALHOU`, `FALHA`, `ERRO` (não `FAIL-SAFE`), `npm ERR!`, `[ERROR]`,
   `[FATAL]`, `panic:`, `fatal:`, `--- FAIL`, `Exception in thread`, `Caused by:`,
   `Traceback (most recent call last)`, `E   AssertionError`, `3:5 error` (eslint), `✕`/`✗`/`✖`/`×`,
   `Tests: 1 failed`, `1 failing`, `BUILD FAILED`, `make: ***`, `ERROR in`, `failures:`; e, no meio da linha, `error TS2304` (tsc), `a.c:12:5: error:` (gcc) e
   `test_x.py:12: AssertionError` (pytest).
   "error" no meio da linha não conta — nome de teste (`TestValidationError`), de crate
   (`error-chain`) ou de caminho. Contagem zerada (`0 errors`) não conta, e execução com resumo
   verde (`N passed`, `Tests run: N, Failures: 0, Errors: 0` ou `BUILD SUCCESS`, sem nenhum `N failed`,
   `Failures: N`/`Errors: N` ou `BUILD FAILURE`) é sucesso inteira. `grep`/`cat` de log sem executor no
   comando ficam de fora.
2. A contagem fica no estado da sessão (`khala-error-recall-<sessão>.json` no tmp, 0600): só
   assinatura, contagem e ferramenta, **nunca o texto do erro**.
3. Na **1ª ocorrência** da falha nesta sessão, busca no `POST /knowledge/search` (tenant pela
   api-key, projeto da sessão, só observations) e passa pelo gate sharp/split
   (`confidence-gate.js`): score ≥ 0,78 injeta a correção em `additionalContext`; entre 0,71 e
   0,78, só o aviso para consultar o MCP do Khala; abaixo, nada. Depois da 1ª, não repete.
   Entre os hits ≥ 0,78, injeta o 1º de tipo `bugfix`, mesmo com nota menor, e só sem nenhum fica
   com o de maior nota: no smoke de 09/11 uma `discovery` que citava o mesmo script do erro venceu
   o `bugfix` por 0,009 e o agente recebeu a dica errada. A busca devolve o `type` de cada observation.
   "Repetido" é **entre sessões**: o agente costuma rodar o teste uma vez e ir ler o código, então
   esperar a 2ª vez na mesma sessão não disparava nunca (smoke de 06/11). Custo: uma busca por
   falha distinta da sessão, e o turno espera por ela — 53 ms numa API local (06/11), teto
   de 3 s (`KHALA_ERROR_RECALL_TIMEOUT_MS`). Por isso o recall segue desligado por padrão até o
   run A medir o custo (H4d).
4. No fim da sessão, `session-distill.js` passa ao destilador os erros da sessão (até 5, os mais
   frequentes primeiro), com o texto recalculado do próprio transcript (que já vai ao destilador
   inteiro). Erro de uma ocorrência entra quando a sessão já vai ser destilada; sozinho, só um erro
   que se repetiu paga um `claude -p` (um `grep` sem resultado sai com 1). Se a
   sessão os resolveu, a observação sai como `bugfix` com o erro em `facts` e a assinatura em
   `concepts` (`error:<assinatura>`; até 18/11/2026, `erro:`), que viram `tags` no índice. Assinatura inventada pelo modelo
   é descartada.

> [!note] Para onde o texto do erro vai
> Só para a busca no Khala, redigido (best-effort) — a API não registra a query em log. O estado
> da sessão não guarda o texto, e o destilador o tira do transcript que já recebe. Nenhuma cópia
> nova do erro vai para disco ou para um modelo.

Interrupção, subagente, evento sem erro, rede fora ou resposta abaixo do corte → silêncio. Sem
LLM no hook; timeout de 5 s no `hooks.json` e 3 s na busca. Desligado, o hook ainda sobe um
`node` a cada Bash (~30 ms), porque a chave pode vir do `.env` e só o processo a lê.

> [!warning] Limites conhecidos (escolha de precisão: perder um recall custa menos que injetar ruído)
> - A mesma falha rodada com e sem pipe gera duas assinaturas (o `error` do `PostToolUseFailure`
>   traz `Exit code N` e a saída inteira; a porta do `PostToolUse`, só as linhas de falha). As
>   duas contam em separado.
> - Execução com resumo verde (`N passed`, `BUILD SUCCESS`… sem resumo vermelho) conta como sucesso
>   inteira: um crash sem contagem depois do `2 passing` fica de fora.
> - Só os primeiros 8 KB de cada linha passam pelas regras (teto de tempo do hook); a palavra
>   cortada no limite sai inteira, para nenhum pedaço de segredo escapar da redação.
> - A redação é best-effort: depois de `password`/`secret`/`api_key` some a palavra seguinte (ou o
>   resto da linha, com `:`/`=`); senha solta sem nome ao lado só sai se for token longo com
>   letras e dígitos.
> - Um script cuja saída é lida (comando com pipe) e que loga `Error: …` sem falhar conta como
>   falha. A busca dispara uma vez por falha e só injeta com score ≥ 0,78, o que limita o ruído.
> - Linha que começa com aviso (`Warning: Test failed…`, `warn: … failed`) ou com `error` sem `:`
>   (`error failed to connect`) não conta.
> - Posição (`3:5`, `(3,1)`) e contagem de resumo saem da assinatura; mexer no arquivo não a muda. **Não medido.**

## Contexto por mensagem — desligado por padrão

O `prompt-context.js` (`UserPromptSubmit`) **não injeta nada** a menos que você ligue:

| Variável | Padrão | O que faz |
| --- | --- | --- |
| `KHALA_CONTEXT_ON_PROMPT` | desligado | `1` liga a busca por mensagem |
| `KHALA_CONTEXT_MIN_SCORE` | `0.85` | só injeta trecho com relevância a partir daqui |

Por quê: todo trecho injetado fica no histórico e é relido em cada pedido seguinte, e o
claude-mem não injeta nada por mensagem.

## Ferramenta MCP de custo — `memory_cost`


## Variáveis de ambiente

| Variável | Obrigatória | Default | Descrição |
|---|---|---|---|
| `KHALA_API_KEY` | **sim** (senão o hook fica desabilitado) | — | **Única credencial da via headless.** API key por tenant (`p4f_live_…`), emitida pelo **device flow** (`/khala:login`) e **atrelada ao usuário real**. Enviada no header `x-api-key`; a chave **resolve o tenant e o usuário sozinha** e funciona em **qualquer ambiente**. **Nunca commitar o valor real.** |
| `KHALA_URL` | não | `https://console.khala.p4f.app/api` | Base da API do Khala (hooks, MCP e login). Para um servidor próprio, a URL dele. |
| `KHALA_PROJECT_ENV` | não | desligado | `1` faz os hooks lerem `KHALA_*` do `.env` do projeto aberto. Só vale vindo do ambiente. |
| `KHALA_READ_GATE` | não | ligado | `0` desliga o portão de leitura (`read-gate.js`). |
| `KHALA_SESSION_CONTEXT` | não | `compact` | O que o `SessionStart` manda ao modelo: `compact` (até 8 fatos frescos), `none` (nada; o resumo fica só no console) ou `full`. |
| `KHALA_MEMORY_ANSWER` | não | ligado | `0` desliga a resposta da memória por pedido (`memory-answer.js`). Gate sharp/split em `KHALA_MEMORY_ANSWER_SHARP` (padrão `0.78`) e `KHALA_MEMORY_ANSWER_SPLIT` (padrão = sharp: faixa fechada). |
| `KHALA_READ_GATE_SUBAGENTS` | não | desligado | `1` põe os subagentes no portão de leitura (não medido). |
| `KHALA_ERROR_RECALL` | não | desligado | `1` liga o recall de erro repetido (`error-recall.js`, `PostToolUseFailure`). Gate em `KHALA_ERROR_RECALL_SHARP` (padrão `0.78`) e `KHALA_ERROR_RECALL_SPLIT` (padrão `0.71`); timeout em `KHALA_ERROR_RECALL_TIMEOUT_MS` (padrão `3000`). |

O hook só age se houver **`KHALA_API_KEY`**. Sem ela, ele não faz nada (fica desabilitado —
não polui o console de quem não usa a memória).

> [!note] A chave é do seu usuário
> A api-key (`x-api-key`) vem do device flow (`/khala:login`) e fica atrelada ao seu usuário:
> as observations ficam atribuídas a você. Revogue chaves no console do Khala.

## Testar manualmente

```bash
# Auth headless — api-key por tenant (funciona em qualquer ambiente):
KHALA_API_KEY=p4f_live_<sua-chave> \
node hooks/session-start.js
```

## Coleta automática (SessionEnd / PreCompact) — `session-distill.js`

> [!abstract] O outro lado do loop
> Enquanto o `session-start.js` **injeta** memória no começo, o `session-distill.js`
> **escreve** memória no fim: ao **encerrar** a sessão (`SessionEnd`) ou **antes de compactar**
> (`PreCompact`), ele lê o transcript e roda o `claude -p` da **sua assinatura**, na sua
> máquina, para destilar observations tipadas (decisões, features, bugfixes, descobertas). Só as
> observations vão à API.

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant Dis as hooks/session-distill.js
    participant CLI as claude -p (sua assinatura)
    participant API as API do Khala
    CC->>Dis: SessionEnd / PreCompact (stdin: transcript_path, cwd, session_id)
    Dis->>CLI: transcript + arquivos tocados
    CLI-->>Dis: { request, observations }
    Dis->>API: POST /observations/ingest (x-api-key · projectId · observations)
    Note over Dis,API: só se a destilação local falhar:<br/>session-capture.js → POST /observations/infer (transcript)
```

- **`projectId`** = `KHALA_PROJECT` (se setado) ou o nome do repositório.
- **Nada durável, nada enviado:** se a destilação roda e não acha nada, a transcrição não sai da
  máquina.
- **Fallback:** sem o CLI `claude`, sem assinatura, com tempo esgotado ou saída ilegível — ou
  quando a API recusa as observations — o `session-capture.js` envia a transcrição (recortada) e o
  servidor destila.
- **Fila:** o que a API não aceitou fica em `~/.khala/<projeto>/queue.json` (até 200 envios) e
  sai antes na sessão seguinte.

> [!warning] Falha em silêncio + nunca bloqueia a compactação
> Sem credencial, transcript ilegível, timeout ou `4xx/5xx` → o hook **não faz nada** e sai com
> `0`. **Sempre exit 0** — o `PreCompact` nunca é bloqueado, o fim da sessão nunca quebra.
