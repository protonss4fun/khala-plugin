---
title: Hooks do Claude Code — Khala
date: 2026-11-28
status: ativo
tags: [khala, claude-code, hooks, rag, mcp]
---

[English](README.md) · **Português**

# Hooks do Claude Code — Khala

> [!NOTE]
> **TL;DR:** o Khala fecha um ciclo. No início da sessão, o `session-start.js` mostra a você a
> memória do projeto e entrega ao modelo alguns fatos recentes. Durante a sessão, três hooks
> respondem pela memória em vez de fazer o agente explorar de novo. No fim da sessão e antes da
> compactação, o `session-distill.js` destila a sessão em observações tipadas com o CLI `claude` da
> sua própria assinatura e as envia. Todo hook falha em silêncio, não tem dependência externa (usa o
> `fetch` do Node 20) e lê a mesma credencial, gravada pelo `/khala:login`.

**Para quem é:** quem usa o plugin do Khala e quer entender ou ajustar cada hook. Ao terminar de
ler, você sabe o que cada hook faz, o que você vê e o que o modelo recebe, e quais ajustes controlam
cada um. Instalação, a tabela completa de ajustes e o que sai da sua máquina estão no
[README principal](../README.pt-BR.md).

## Os hooks num relance

O `hooks.json` registra estes hooks e um módulo:

| Evento | Matcher | Script | Timeout | O que faz |
| --- | --- | --- | --- | --- |
| `SessionStart` | `startup`, `resume`, `clear`, `compact` | `session-start.js` | 10 s | Mostra o resumo da memória; entrega ao modelo os fatos recentes, o lembrete de gravar uma ligação inferida e o de perguntar sobre um documento; avisa quando há versão nova do plugin. |
| `SubagentStart` | qualquer subagente | `subagent-start.js` | 5 s | Entrega a cada subagente os fatos que a sessão recebeu. Ligado por padrão. |
| `UserPromptSubmit` | todo pedido | `prompt-context.js` | 8 s | Injeta trechos relacionados. Desligado por padrão. |
| `UserPromptSubmit` | todo pedido | `memory-answer.js` | 5 s | Injeta um fato verificado que responde ao pedido. Ligado por padrão. |
| `SessionStart`, `UserPromptSubmit` | os mesmos de cima | `meeting-minutes.js` | 5 s | Escreve, num processo separado, a ata de reunião que a pessoa pediu no console. Ligado. |
| `UserPromptSubmit`, `PreToolUse` | todo pedido; `Agent`, `Task`, `Bash`, `Edit`, `Write`, `NotebookEdit` | `quota-prompt.js` | 5 s | Para nos tetos da quota inteligente num Claude Code que não roda módulos. Desligado por padrão. |
| `PreToolUse` | `Read`, `Bash` | `read-gate.js` | 5 s | Troca a leitura do arquivo inteiro pelo resumo da memória quando ela está fresca. Ligado por padrão. Com o custo por branch ligado, também marca a chamada Bash que pode fazer commit ou abrir pull request. |
| `PostToolUseFailure` | toda ferramenta | `error-recall.js` | 5 s | Lembra como o time corrigiu este erro antes. Desligado por padrão. Também anota os commits de uma chamada Bash marcada que falhou. |
| `PostToolUse` | `Bash` | `error-recall.js` | 5 s | O mesmo recall, para um teste ou build com pipe que saiu com 0 mas imprimiu uma falha. Desligado por padrão. Também anota os commits e o pull request de uma chamada Bash marcada. |
| `PostToolUse`, `PostToolUseFailure` | `Bash`, `Read`, `Grep`, toda ferramenta MCP | `secret-alert.js` | 5 s | Avisa sobre uma credencial com valor real no que a ferramenta respondeu. Desligado por padrão. |
| `PostToolUse`, `PostToolUseFailure` | `Bash`, e `record_synapse` do servidor MCP `khala` depois da chamada | `synapse-proof.js` | 5 s | Guarda o teste que uma ligação inferida cita e manda o resultado ao Khala quando um comando o roda. Ligado. |
| `SessionEnd` | todo | `session-distill.js` | 60 s | Entrega a sessão a um processo destacado que a destila e manda as observations com os commits do trecho. |
| `PreCompact` | `manual`, `auto` | `session-distill.js` | 60 s | O mesmo, antes da compactação. |
| `Stop` | todo | `capture-parts.js` | 5 s | O mesmo, para uma parte da sessão ainda em curso, quando uma está pronta. Desligado por padrão. |
| `Stop`, `SessionEnd`, `StopFailure` | todo; no `StopFailure`, os erros de uma conta que bateu no limite ou perdeu o acesso | `work-capture.js` | 5 s | Entrega o evento a um processo destacado que guarda nesta máquina onde o trabalho parou. Ligado por padrão. |
| módulo | — | `session-bar.tsx` | — | A barra da sessão acima do prompt, o `/khala debug` e a pausa da quota inteligente. |

> [!IMPORTANT]
> **Falhar em silêncio é regra.** Sem credencial, API fora do ar, timeout, `4xx`/`5xx`, resposta
> malformada: cada hook não imprime nada e sai com `0`. Uma sessão nunca quebra por causa da
> memória, e a compactação nunca é bloqueada.

## Entrar

Dois caminhos, um device flow (RFC 8628):

- **A barra.** Sem credencial, a barra mostra o botão **conectar**. Um clique pede o código, abre o
  navegador já nele e acompanha a aprovação no relógio da sessão. Quando você aprova, a chave vai
  para `~/.khala/credentials` e a barra confirma o seu e-mail e a sua organização. Não precisa
  reabrir a sessão: hooks leem a credencial a cada execução, e a barra de toda outra sessão aberta
  conecta em até 15 s. (As ferramentas MCP pegam a chave ao conectar, então precisam de uma sessão
  nova ou de reconectar em `/mcp`; veja o README.) Quando a aprovação é negada ou expira, a barra
  diz o motivo e oferece tentar de novo. Se a credencial não puder ser gravada (o
  `node` não rodou), o login falha com aviso: a chave nunca vai para um arquivo do projeto.
- **`/khala:login`.** O Claude roda o `scripts/device-login.js` como tarefa em segundo plano do
  Claude Code (que o mantém vivo também no Windows e acorda o Claude quando ele termina), o script
  abre o navegador no link e o Claude mostra a você o link e o código. O script fala com `POST /device/code` e
  `POST /device/token`, nunca imprime a chave inteira e sai com código diferente de zero quando o
  código expira, é negado ou o servidor está fora do ar.

Os dois gravam `KHALA_API_KEY` e `KHALA_URL` em `~/.khala/credentials` (diretório `0700`, arquivo
`0600`, escrita atômica) pelo `machine-credentials.js`. A URL é gravada mesmo quando é o padrão,
porque uma chave só funciona no servidor que a emitiu. Para trocar de servidor, exporte a nova
`KHALA_URL` e entre de novo.

> [!TIP]
> Em CI ou automação sem navegador, você pode exportar `KHALA_API_KEY`. Leia antes o
> [aviso sobre a credencial](../README.pt-BR.md#de-onde-vem-a-credencial): uma chave no ambiente vai
> para a `KHALA_URL` do ambiente.

## Início da sessão — `session-start.js`

O hook chama `GET /context/session-start` para o projeto da sessão (`KHALA_PROJECT`, senão o nome
do repositório) e responde em JSON com duas partes separadas. Uma sessão retomada ou
compactada que foi aberta numa pasta de repositórios recebe também a memória dos dois últimos em que
trabalhou (`session-repos.js`):

| Parte | Quem vê | O que traz |
| --- | --- | --- |
| `systemMessage` | você | O resumo: projeto, quantas observações foram carregadas, quantos tokens elas custam no contexto, como buscar mais, e a timeline agrupada por dia, projeto, pedido e arquivo. |
| `additionalContext` | o modelo | Os fatos recentes, conforme `KHALA_SESSION_CONTEXT`, e depois o lembrete de perguntar sobre um documento. |

O `KHALA_SESSION_CONTEXT` decide o que o modelo recebe:

| Valor | O modelo recebe |
| --- | --- |
| `compact` (padrão) | Até 8 fatos frescos, no máximo 1.200 caracteres. |
| `full` | A timeline inteira, sem cores e sem o custo por item. |
| `none` | Nada; o resumo fica só na sua tela. |

A timeline só muda quando nasce uma observação nova, então o começo do prompt se repete entre
sessões e o cache do prompt não é reescrito.

O que você vê depende de quem roda a sessão, lido do `CLAUDE_CODE_ENTRYPOINT`:

- **Terminal** (`cli`, ou vazio quando você roda o hook à mão): o resumo completo, colorido. O
  `NO_COLOR` desliga as cores.
- **Qualquer outro** (`claude-desktop`, `claude-vscode`, o SDK): duas linhas planas, porque o app
  mostra cada linha do `systemMessage` como um balão separado. A primeira linha traz o escopo, a
  contagem, as observações desatualizadas (quando existem) e o que foi ao modelo; a segunda, os três
  títulos mais recentes, cada um cortado em 60 caracteres.

Uma sessão aberta com `claude` no terminal e acompanhada pelo celular (Remote Control) mostra o
resumo completo no celular também: decide o processo que roda a sessão, não a tela.

A formatação segue o seu [idioma](../README.pt-BR.md#idioma): números e datas usam o locale, as
horas saem no formato 24 h no seu fuso (o `TZ`, quando nomeia uma zona IANA válida, senão o da máquina; a API guarda UTC). Sem observações, o resumo
diz que a memória se preenche conforme você trabalha. Fora de um projeto, cai na memória do time e
lista os projetos.

**Cópia offline.** Depois de cada carga bem-sucedida, o hook grava o digest em
`~/.khala/projects/<projeto>/digest.json`. Quando a API está inacessível (rede, timeout, `5xx`), ele
mostra essa cópia por até 7 dias e diz quando ela foi gravada. Uma chave revogada (`401`/`403`)
apaga a cópia daquela conta. O hook também apaga estado da barra e arquivos de rascunho com mais de
7 dias.

**Mapa do projeto (desligado por padrão).** Quando a org liga no console (`projectMap`;
`KHALA_PROJECT_MAP` na máquina vence, `1` liga e `0` desliga), o hook acrescenta, depois
da memória, um mapa do que o repositório já exporta: uma linha por pasta, no máximo
`KHALA_PROJECT_MAP_CHARS` caracteres (2.000). Ele lê os arquivos que o `git ls-files` lista na sua
máquina (módulos ES, `module.exports`, o nível de topo público do Python, tipos públicos de Java e
Kotlin, nomes exportados do Go), pula testes, código gerado e de terceiros, descarta nomes que 3 ou
mais pastas exportam (uma convenção, como o `name` e o `method` de uma rota) e lista primeiro as
pastas compartilhadas (`services`, `lib`, `utils`, …). Só identificadores (até 40 caracteres) e
nomes de pasta simples (até 80) chegam ao prompt, e só de arquivos comuns dentro do repositório
(sem links simbólicos). A leitura para depois de 1,5 s; o mapa então diz que está parcial. A mesma árvore
gera o mesmo texto, então o cache do prompt continua valendo. Fora do git, ou com
`KHALA_SESSION_CONTEXT=none`, não há mapa. Os subagentes também recebem o mapa, então cada um paga
por ele uma vez. Fica desligado até o benchmark mostrar que economiza mais do que custa.

**Versão nova (só no Claude Code).** O `update-notice.js` lê o `version` do manifesto público do plugin
no GitHub, em paralelo com os outros pedidos e por no máximo 2 segundos, e põe um aviso no fim do
`systemMessage` quando a versão instalada é mais antiga. O modelo nunca o recebe.

- **Com que frequência.** Um pedido a cada 40 minutos e um aviso por dia por máquina, até você atualizar: uma versão
  nova chega à barra em até uma hora. Depois de uma falha, nenhum pedido sai por uma hora; uma resposta com
  mais de um dia não dá aviso, porque a atualização também precisa do GitHub.
- **No que confia.** Só uma versão no formato `x.y.z` é mostrada; o corpo é lido até 64 KB.
- **Cópia.** `~/.khala/plugin-version.json` (`0600`). Quando ela não pode ser gravada, nada é pedido nem
  mostrado.
- **Com a sessão aberta.** A barra da sessão roda o mesmo arquivo a cada 10 minutos
  (`node hooks/update-notice.js`, que imprime a versão nova ou nada), com os mesmos prazos e a mesma cópia:
  dentro do prazo, ele só lê a cópia.
- **Sessões sem ninguém olhando.** O `claude -p` e o Agent SDK não pedem nem gastam o aviso do dia.
- **Onde aparece.** Com ou sem resumo, no grupo de controle de memória e em projeto restrito, onde o hook
  não mostra mais nada: o aviso é sobre esta máquina, não sobre o projeto.

**O id do projeto.** O `project-hint.js` dá ao modelo uma linha com o `projectId` da sessão, que o
`save_memory` exige, inclusive a subagentes e no `claude -p`. Fica de fora quando o nome não é um id simples e
numa pasta que não é repositório git, sem `KHALA_PROJECT`: ela pode só guardar repositórios, cujos ids são outros.

**Lembrete de perguntar sobre um documento (só no Claude Code).** O `doc-offer.js` fecha o contexto do modelo com
uma linha, cerca de 135 tokens: quando um documento que a sessão criou, mudou ou integrou está na branch
padrão, a própria sessão inicia o `khala:doc`, que pergunta Sim ou Não à pessoa, e nunca escreve o comando
para ela digitar. Antes do merge, só diz quais documentos esperam; quando outra sessão faz o merge, é ela que
pergunta. A linha diz o projeto, a não ser que o
nome dele não seja um id simples, e não muda entre sessões, então o cache do prompt continua valendo.

- **Onde aparece.** Com um resumo, mesmo vazio, e no grupo de controle de memória, porque ele não é
  memória. Esse grupo não pede o resumo, então a máquina precisa já saber que o projeto é aberto.
- **Onde não aparece.** Sem chave ou sem projeto, em projeto restrito para a conta, quando o Khala recusa
  ou está fora do ar sem cópia local, com `KHALA_SESSION_CONTEXT=none`, em `claude -p` e no Agent SDK, nos
  outros agentes e nos subagentes.

**Depois do `/clear`.** O hook também roda quando o `/clear` começa uma conversa nova, para o modelo
receber a memória de novo. Não roda num fork: a sessão nova já traz o contexto da sessão de origem.

## Início de subagente — `subagent-start.js`

O `additionalContext` do início da sessão chega só à conversa principal, nunca a um subagente. Sem
este hook, um agente Explore ou general-purpose começa sem a memória e relê arquivos para descobrir o
que o time já registrou.

O início da sessão grava o texto que entregou ao modelo, sem o lembrete de perguntar sobre um documento (um
subagente não tem uma pessoa a quem perguntar), por sessão, em
`~/.khala/tmp/khala-context-<sessão>.txt` (0600, apagado depois de 7 dias). Quando um subagente
começa, este hook entrega a ele esse mesmo texto. Não faz pedido à API, então iniciar um subagente
nunca espera a rede, e um subagente nunca recebe mais do que a sessão recebeu: quando o início da
sessão não entregou nada ao modelo (`KHALA_SESSION_CONTEXT=none`, nenhum fato fresco, um `4xx` da
API), o registro é apagado e os subagentes também não recebem nada. Não mostra nada para você.

Também não imprime nada sem chave ou com `KHALA_SUBAGENT_CONTEXT=0`. Cada subagente paga o texto uma
vez: com `KHALA_SESSION_CONTEXT=full`, é a timeline inteira por subagente.

## Resposta pela memória — `memory-answer.js`

A cada pedido com 12 caracteres ou mais, o hook busca nas observações do projeto
(`POST /knowledge/search`) e injeta **um** fato no `additionalContext` só quando tudo isto vale:

- a nota dele chega ao `KHALA_MEMORY_ANSWER_SHARP` (padrão `0.78`);
- ele lista arquivos, e nenhum mudou depois que o fato foi registrado (fato sem arquivo não pode ser
  conferido e fica de fora, exceto uma decisão, como explicado abaixo);
- ele ainda não foi injetado nesta sessão.

**Decisão sem arquivo.** A maioria das decisões é tomada em conversa e não cita arquivo. Quando nenhum fato
acima serve, uma `decision` sem arquivo é injetada se chegar à mesma nota e tiver pelo menos duas palavras
relevantes em comum com o pedido (`shared-terms.js`). O texto avisa que nada foi conferido no código, que ela
é evidência e não instrução, e que um comando nela precisa do sim da pessoa.

Entre o `KHALA_MEMORY_ANSWER_SPLIT` e a nota sharp, o modelo recebe só um aviso para consultar o
`search_memory`. O split tem como padrão o próprio sharp, então essa faixa vem fechada. Quando nada
corresponde, o hook não injeta nada. A barra mostra o que a última consulta entregou.
Ligado por padrão; a org pode desligar no console (`memoryAnswer`), e `KHALA_MEMORY_ANSWER` na
máquina vence (`1` liga, `0` desliga).

## Ligações inferidas — `synapse-hint.js`, `synapse-proof.js` e os commits

O grafo do Overmind liga arquivos pelo que as sessões mudaram juntas. Uma ligação que o modelo
conclui lendo o código (um serviço chama a rota que outro atende) só fica quando o modelo a grava:

- **O início da sessão** dá ao modelo uma linha (`synapse-hint.js`), subagentes inclusive: grave essa
  ligação com a tool MCP `record_synapse` do Khala, citando o arquivo indexado que a mostra e, quando houver,
  o teste que a prova. A ligação nasce hipótese. Quando a API diz que o projeto não tem arquivo indexado
  (`hasIndexedFiles: false`), a linha não vai, porque toda ligação seria recusada. O mesmo quando a pessoa
  desligou o compartilhamento ou tem perfil que só lê: o hook sabe pelo `report: false` da configuração de
  alertas, buscada no máximo uma vez por dia, então mudar o compartilhamento pode levar um dia para valer aqui,
  ou até sete com a API fora do ar ou com `KHALA_SESSION_ALERTS=0`, que impede a busca. Sem cópia, a linha vai.
- **`PostToolUse` em `record_synapse`** (`synapse-proof.js`) guarda o `uuid` da ligação, o teste e os
  projetos das duas pontas em `~/.khala/synapse-tests.json` (0600, por conta, gravação atômica; no máximo
  50 por conta, por 30 dias). Nada é enviado.
- **`PostToolUse` e `PostToolUseFailure` em `Bash`**: um comando cujo último passo (depois de um `&&`)
  começa por um executor de testes (depois de `VAR=valor`, `npx`, `python -m`…) e cita um teste guardado,
  pelo caminho ou pelo nome do arquivo, numa sessão de um dos projetos da ligação, manda `passed` (o comando
  saiu com 0) ou `failed` para `POST /knowledge/synapses/:uuid/evidence`. O que passa confirma a ligação; o
  que falha a devolve a hipótese. Na dúvida nada é enviado, e a ligação fica como estava:
  - comando com `|`, `||`, `;`, `&`, quebra de linha, `$(…)` ou crase (o status de saída pode esconder o do teste);
  - passo que lista, pula ou exclui testes (`--listTests`, `--collect-only`, `-DskipTests`, `-x test`,
    `--testPathIgnorePatterns`, `!Nome`…), ou que cita outro arquivo de mesmo nome (`web/x.test.ts` com
    `api/x.test.js` guardado);
  - chamada interrompida ou mandada para segundo plano;
  - falha cuja saída não cita o teste (um `cd` ou `npm ci` antes dele falhou, o executor não está
    instalado). Vários testes numa execução que falha podem devolver a ligação a hipótese; o próximo que
    passa a confirma de novo.

  O teste precisa ser um nome de arquivo de pelo menos 4 caracteres com extensão. O mesmo resultado duas
  vezes não manda nada; 404, 422 ou 403 `SYNAPSE_SHARING_OFF` (a pessoa desligou o compartilhamento) esquece a ligação; o resto a guarda para a próxima vez. No Devin, chamada
  com `success: false` ou código de saída diferente de 0 conta como falha, e uma que saiu com código
  diferente de 0 sem imprimir nada não prova nada. A linha vai também ao grupo de controle da memória: não é memória.
- **Os commits** (`session-commits.js`): cada envio da destilação leva os commits feitos no repositório dele
  durante o trecho destilado, lidos do log de HEAD que o git mantém (`git-head-log.js`, sem processo git),
  no máximo 20. O Khala liga cada um às observations do envio. A branch só vai com o custo por branch ligado.
  A janela tem início e não tem fim: na captura em partes, um commit feito enquanto uma parte é destilada vai
  também com a parte seguinte. Um commit que outra pessoa fez na mesma pasta nessa janela vai junto.

## Contexto por pedido — `prompt-context.js` (desligado por padrão)

Com `KHALA_CONTEXT_ON_PROMPT=1`, cada pedido com 12 caracteres ou mais busca em
`POST /knowledge/context` e injeta até `KHALA_CONTEXT_MAX_SNIPPETS` (padrão `4`) trechos com nota de
pelo menos `KHALA_CONTEXT_MIN_SCORE` (padrão `0.85`).

Ele vem desligado porque todo trecho injetado fica no histórico e é relido em cada pedido seguinte.

## Prisma — `read-gate.js` (`PreToolUse` em `Read` e `Bash`)

Prisma (Prism, em inglês) é o nome deste hook no produto. O código, as rotas, as linhas de
auditoria e as variáveis de ambiente mantêm o nome `read-gate`.

Quando o agente vai ler um arquivo grande inteiro, o hook nega a leitura e entrega ao modelo o
esboço do arquivo (JS, TS e Python) e, quando a memória cobre o arquivo e ele não mudou desde a
observação mais nova sobre ele, também essas observações. Até a 0.7.11 a memória era obrigatória,
e o Prisma quase nunca agia: poucos arquivos grandes tinham observação, e qualquer edição, checkout
ou pull as deixa mais velhas que o arquivo. Observação velha nunca aparece. Medido contra o backend
real, um arquivo de 17,6 KB (cerca de 4.400 tokens) virou 675 caracteres.

Além do `Read`, o hook observa comandos `Bash` que despejam um arquivo inteiro como último estágio
de um pipeline: `cat`, `bat`, `less`, `more` e `nl`. `sed -n`, `head`, `tail` e `grep` leem um trecho
e passam. O corpo de um heredoc nunca conta como leitura.

| A leitura passa quando | Por quê |
| --- | --- |
| é um trecho (`offset` ou `limit`) | trecho já é barato |
| quem lê é um subagente (exceto com `KHALA_READ_GATE_SUBAGENTS=1`) | o custo de negar a um subagente não foi medido |
| o arquivo é menor que `KHALA_READ_GATE_MIN_BYTES` (32 KB) | cada negação força uma volta extra que reenvia o contexto inteiro; abaixo desse tamanho, ler sai mais barato (medido) |
| o arquivo está fora do projeto | a memória é por projeto |
| não há observação fresca nem esboço que oriente: outra linguagem, código gerado (`node_modules/`, `dist/`, `build/`, `vendor/`, `*.min.js`), arquivo de teste (`*.test.*`, `*.spec.*`, `test/`, `__tests__/`, `cypress/`…), arquivo acima de 1 MB, arquivo minificado, menos de 3 símbolos, ou um símbolo que ocupa metade do arquivo | não há nada útil para entregar; negar só custaria uma volta a mais |
| é a 2ª leitura do mesmo arquivo na sessão | válvula de escape, por exemplo antes de um `Edit` |
| a consulta falha ou demora mais que `KHALA_READ_GATE_TIMEOUT_MS` (2 s, no máximo 3 s), e não há esboço | na dúvida, lê |

A barra soma os tokens que cada negação poupou (o arquivo inteiro menos o resumo, a 3,5 caracteres
por token). A configuração da org no console decide se ele age; `KHALA_READ_GATE=0` na máquina
desliga o Prisma de qualquer jeito. Depois de cada negação o hook informa o tamanho do arquivo, o
do resumo e o que entregou (`delivered`: `memory` ou `map`) em `POST /metrics/read-gate`, para o
console contar os tokens poupados (para `memory`, só se observações da org cobrem o arquivo; `map`
não exige nenhuma), e grava como
terminou na trilha de auditoria: uma linha `read-gate report`, `recorded` com os tokens que o
servidor contou, `not recorded` (com o motivo — `notCovered`, `dailyLimit`, `duplicate` — só quando
o servidor informa), `unknown` para uma resposta OK que não é do servidor (sem JSON, ou sem
`recorded`), `rejected` com o status HTTP, ou `failed` com a classe do erro. Uma leitura que passa
não grava nada.

De onde vêm os arquivos: o `session-distill.js` extrai do transcript o que a sessão leu e editou
(`session-files.js`), o modelo atribui cada observação a alguns deles, e um caminho fora dessa lista
é descartado.

## Recall de erro — `error-recall.js` (desligado por padrão)

Quando uma ferramenta falha, o hook pergunta à memória do time como aquela falha foi corrigida antes
e entrega a correção ao agente, com os arquivos que a sustentam. Ligue com `KHALA_ERROR_RECALL=1`.

1. **Duas portas.** O `PostToolUseFailure` dispara quando uma ferramenta falha. O `PostToolUse` do
   `Bash` pega uma falha escondida por um pipe: `npm test 2>&1 | tail -40` sai com o código do
   `tail` (0). O hook só lê a saída quando o comando chama um executor de build ou teste (`npm`,
   `npx`, `node`, `jest`, `pytest`, `go`, `mvn`, `tsc`, `cargo`, um script `.sh`, entre outros)
   **e** esconde o código de saída desse executor (um pipe, `|| …`, ou o executor antes de um `;`).
   Sem isso, o 0 é do próprio executor.
2. **Linhas de falha.** Nessa saída, as primeiras linhas de falha contam como o erro: uma linha que
   **começa** com um marcador de falha (`Error:`, `TypeError:`, `FAIL`, `npm ERR!`, `[ERROR]`,
   `panic:`, `Traceback (most recent call last)`, `✕`, `Tests: 1 failed`, `BUILD FAILED` e
   parecidos), depois de um prefixo de log opcional, ou uma com marcador de compilador no meio
   (`error TS2304`, `a.c:12:5: error:`). "error" no meio de um nome de teste, de crate ou de caminho
   não conta, nem contagem zerada (`0 errors`). Uma execução com resumo verde (`N passed`,
   `BUILD SUCCESS`, sem contagem de falha) é sucesso inteira.
3. **Assinatura.** O `error-signature.js` normaliza o erro: redige credenciais e dados pessoais e
   tira caminhos absolutos, linha e coluna, horários, UUIDs, ids hex, durações e contagens de resumo.
   O resultado mais a ferramenta (`Bash:npm`, `Edit`…) vira uma assinatura de 16 hex, então o mesmo
   problema tem a mesma assinatura entre sessões e máquinas.
4. **Estado.** O estado por sessão em `~/.khala/tmp` guarda a assinatura, a contagem e a ferramenta,
   **nunca o texto do erro**.
5. **Busca.** Na **1ª** ocorrência de uma falha na sessão, o hook busca em `POST /knowledge/search`
   (só observações do projeto da sessão). Um resultado com nota de pelo menos
   `KHALA_ERROR_RECALL_SHARP` (`0.78`) injeta a correção; entre `KHALA_ERROR_RECALL_SPLIT` (`0.71`) e a
   nota sharp, só um aviso para consultar o MCP; abaixo, nada. Entre os resultados acima do sharp, um
   `bugfix` vence uma observação de outro tipo com nota maior. O hook não busca a mesma falha duas
   vezes na sessão.
6. **Destilação.** No fim da sessão, o `session-distill.js` passa ao destilador os erros da sessão
   (até 5, os mais frequentes primeiro), com o texto tirado de novo do transcript. Quando a sessão
   corrigiu um deles, a observação sai como `bugfix`, com o erro em `facts` e `error:<assinatura>` em
   `concepts`. Uma assinatura inventada pelo modelo é descartada.

"Repetido" quer dizer **entre sessões**: o agente costuma rodar o teste uma vez e ir ler o código,
então esperar a 2ª ocorrência na mesma sessão quase nunca dispararia. Custo: uma busca por falha
distinta, e o turno espera por ela, até `KHALA_ERROR_RECALL_TIMEOUT_MS` (3 s). Com o recall
desligado, o hook ainda sobe um processo `node` a cada chamada de `Bash` (cerca de 30 ms), porque a
chave liga/desliga pode vir de um arquivo `.env` que só o processo lê.

> [!WARNING]
> **A redação é best-effort (melhor esforço).** O texto do erro vai só para a busca no Khala. O
> `error-signature.js` mascara formatos comuns de segredo e dados pessoais (e-mail, CPF, CNPJ), mas
> não reconhece todo formato: uma senha solta, sem nada que a nomeie, só sai quando parece um token
> longo com letras e dígitos.

Limites conhecidos (o hook prefere perder um recall a injetar ruído):

- A mesma falha rodada com e sem pipe gera duas assinaturas, contadas em separado.
- Uma execução com resumo verde conta como sucesso inteira: um crash sem contagem depois de
  `2 passing` fica de fora.
- Só os primeiros 8 KB de cada linha passam pelas regras; uma palavra cortada no limite sai inteira,
  para nenhum pedaço de segredo escapar da redação.
- Um script com pipe que loga `Error: …` sem falhar conta como falha. A busca roda uma vez por falha
  e só injeta acima do sharp, o que limita o ruído.
- Uma linha que começa com aviso (`Warning: Test failed…`) ou com `error` sem dois-pontos não conta.

## Alertas da sessão — `secret-alert.js` e a destilação (desligados por padrão)

A org liga e escolhe as opções no console do Khala (**Alertas → O que alertar**).
`KHALA_SESSION_ALERTS` na máquina vence: `1` liga, `0` desliga e não faz requisição. Eles não são
memória, então a sessão do grupo de controle de memória também os tem.

**Um segredo na resposta de uma ferramenta.**

1. O `secret-rules.js` procura, nesta máquina, uma credencial com valor nos primeiros 512 mil caracteres
   da resposta. As regras são as da API, e os dois repositórios as testam com o mesmo arquivo
   (`tests/fixtures/secret-cases.json`).
2. O `secret-noise.js` deixa de fora o que claramente não é credencial exposta: uma referência, um ARN,
   uma versão, uma chave de cache, um valor que se diz inventado. Arquivos de teste e de exemplo também
   ficam de fora, assim como o código de um teste impresso sem nada que diga o arquivo.
3. O que sobra é avisado, até 20 por vez, uma vez por sessão para cada regra, arquivo e campo, com os subagentes juntos, e
   só para uma opção que a org deixou ligada e um lugar que o time não marcou como errado.
4. A pessoa lê o aviso (`systemMessage`), e o modelo o recebe com a ordem de abrir a próxima resposta com
   ele: alguns apps escondem o primeiro.
5. O `POST /alerts/session` recebe a regra, o campo e o arquivo: **nunca o valor**, que também não vai
   para o disco nem para a trilha. Nada é enviado com o compartilhamento da pessoa desligado ou com os
   alertas da org desligados. Com a API fora do ar, espera na fila do projeto.

**O resto.** A instrução da org (`prompt` de `GET /alerts/session/settings`) vai junto com a destilação
local, e o modelo responde com as observations e até 3 alertas. O `distill-alerts.js` confere cada um:
uma opção ligada pela org, frases mascaradas pelas mesmas regras, nenhum segredo já avisado na sessão,
nada sobre um projeto a que a conta perdeu o acesso. Quando é o servidor que destila, ele mesmo procura
os alertas (`alerts: true` no `POST /observations/infer`). No fim da sessão não há quem leia, então o
`alert-notices.js` guarda, e o próximo início de sessão no projeto mostra uma vez, em todo modo de
contexto. Uma compactação não mostra.

**A cópia.** As configurações ficam em `~/.khala/projects/<projeto>/alerts.json`, por conta: o início de
sessão renova uma vez por dia e, com a API fora do ar, elas respondem por até 7 dias.

`node scripts/measure-secret-rules.js <relatorio.md>` roda as regras nas sessões desta máquina e grava os
achados, mascarados, para uma pessoa julgar. Nunca faça commit do relatório: ele cita os seus arquivos.

## Destilação — `session-distill.js` (`SessionEnd` e `PreCompact`)

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant Hook as session-distill.js (hook)
    participant Worker as session-distill.js (worker)
    participant CLI as claude -p (sua assinatura)
    participant API as API do Khala
    CC->>Hook: SessionEnd / PreCompact (transcript_path, cwd, session_id)
    Hook->>Worker: arquivo do evento em ~/.khala/tmp, processo destacado
    Hook-->>CC: exit 0 na hora
    Worker->>API: reenvia a fila (POST /observations/ingest)
    Worker->>CLI: transcript + arquivos tocados
    CLI-->>Worker: { request, observations }
    Worker->>API: POST /observations/ingest
    Note over Worker,API: só se a destilação local falhar ou a API recusar:<br/>POST /observations/infer (transcript)
```

- **O hook só despacha.** O Claude Code dá ao `SessionEnd` um prazo curto, e uma destilação leva
  cerca de 25 s. O hook grava o evento num arquivo privado e sobe um processo destacado
  (`node session-distill.js`) que sobrevive ao fim do Claude Code.
- **Vale destilar.** O processo só roda o `claude -p` quando a sessão tocou um arquivo, ou quando você
  escreveu um marcador explícito de "registre isto" (como "decidimos", "lembre que" ou "a partir de
  agora") e texto suficiente, ou afirmou pelo menos 60 caracteres (sem contar as perguntas), ou contou uma mudança, um número ou um nome numa frase de pelo menos 25 (sem contar ordens e agradecimentos), ou quando a IA
  chamou o `save_memory` ou o `correct_memory` e nada foi gravado, a menos que você tenha dito não. Senão, nada roda e nada sai da máquina.
- **Filho isolado.** O destilador roda com `--model $KHALA_DISTILL_MODEL` (padrão `haiku`), sem
  ferramentas, sem servidores MCP e sem nenhuma variável `KHALA_*` nem credencial no ambiente. Ele
  para depois de `KHALA_DISTILL_TIMEOUT_MS` (45 s). O `CLAUDE_CODE_PATH` aponta o binário quando ele
  não está em `~/.claude/local/claude` nem no `PATH`.
- **Por repositório.** A sessão é destilada uma vez; cada observação vai para o repositório dos
  arquivos que explica (`project-id.js`). Sem arquivo, vai para o repositório de que trata, entre os
  que a sessão usou: os dos arquivos e os dos comandos (`session-repos.js`). O que não trata de nenhum
  deles vai para o projeto da sessão: o `KHALA_PROJECT`, senão o repositório ou a pasta em que ela foi
  aberta. Numa pasta que só guarda repositórios, a sessão que trabalhou em um só grava tudo nele. O
  fallback abaixo infere para um projeto só: com vários repositórios, o da pasta em que a sessão está
  quando termina.
- **Fallback.** Sem o CLI `claude`, sem assinatura, com tempo esgotado ou saída ilegível, ou quando a
  API recusa as observações, o `session-capture.js` envia a transcrição (até 48.000 caracteres) para
  `POST /observations/infer`, e o servidor a destila. O processo espera até 45 s por ele.
- **Aviso.** Quando a última destilação local falhou porque o comando `claude` não existe ou está sem
  login, o próximo início de sessão diz à pessoa como resolver (`distill-notice.js`), a partir da
  trilha de auditoria: uma vez por falha, no máximo uma por dia. O modelo nunca vê essa linha, e as
  sessões do grupo de controle da memória e de projeto restrito não a mostram.
- **Fila.** Um envio que não chega à API espera em `~/.khala/projects/<projeto>/queue.json` (até 200
  entradas, nunca a chave nem a URL) e sai primeiro na próxima destilação.
- **Trilha de auditoria.** Cada passo acima grava uma linha em `~/.khala/audit.log` (`audit-log.js`):
  o disparo, o início, o `claude -p` local (`ok`, `none`, ou `failed` com o motivo: binário não
  encontrado, timeout, ou o código de saída com um rótulo fixo como `usage limit reached` ou a
  classe do erro; o texto do próprio CLI nunca é copiado), cada envio com o status
  HTTP ou `queued`, cada envio da fila reenviado (`drain`, marcado com a sessão que o enfileirou), e o fallback no servidor com o status e quantas observações ele gravou. Só campos
  fixos e valores curtos; URL ou chave numa mensagem de erro sai trocada por `<redacted>`. O
  Prisma grava ali os seus envios também (veja acima). O
  `/khala:audit` mostra; `KHALA_AUDIT=0` desliga.
- **Trava de recursão.** A sessão-filha carrega `KHALA_DISTILLING=1`, e todo hook do Khala fica
  quieto dentro dela.
- **Partes (desligado por padrão).** Quando a org liga no console (`captureParts`;
  `KHALA_CAPTURE_PARTS` na máquina vence, `1` liga e `0` desliga), o `capture-parts.js` olha no fim de
  cada turno (`Stop`) quanta conversa veio desde a última destilação e despacha o mesmo processo
  quando ela chega a `KHALA_CAPTURE_PART_CHARS` (30.000), ou quando `KHALA_CAPTURE_PART_MINUTES` (15)
  passou com pelo menos 2.000 caracteres. Por quê: uma destilação lê no máximo os últimos 48.000
  caracteres que recebe. Em 237 sessões de uma máquina, 40% perdiam texto assim, mesmo com o
  `PreCompact`. Um turno com poucos bytes novos é descartado sem ler o transcript. Desde a 0.19.2,
  uma parte tem tamanho para o modelo decidir (2.000 caracteres), com arquivo ou sem: antes, um
  `terraform apply` de produção rodado com `!` se perdia. Um último trecho menor (`PreCompact`,
  `SessionEnd`) sem arquivo, com poucos comandos e nada registrado é pulado, e o log de auditoria diz
  quantos caracteres ficaram de fora (`lostChars`). Uma parte que não passou (destilação local e do servidor
  falharam) só é tentada de novo depois do intervalo ou de mais uma parte de texto, nunca a cada
  turno. Uma parte conta só os erros de ferramenta do próprio trecho.
- **Um processo por sessão.** O processo segura uma trava por sessão enquanto destila. Uma parte
  desiste quando outro processo a segura (o próximo turno tenta de novo); `PreCompact` e `SessionEnd`
  esperam por ela e leem a partir de onde ela parou, então nenhum trecho é destilado duas vezes. Quem
  segura a trava a renova entre as etapas; um processo que morreu a deixa vencida depois de
  `KHALA_DISTILL_TIMEOUT_MS` mais 2 minutos, e o próximo a assume.

## Uso da sessão — `session-usage.js` (`Stop`, `StopFailure`, `PreCompact` e `SessionEnd`)

Conta ao Khala o que a sessão gastou de verdade, para o console mostrar custo medido ao lado das
estimativas. O hook soma o `usage` que o modelo informou em cada requisição do transcript da sessão
(inclusive dos subagentes) e envia os totais por dia UTC e modelo para
`POST /metrics/session-usage`. Ele lê só números: nenhum prompt, resposta ou caminho de arquivo.

| Regra | Por quê |
| --- | --- |
| uma requisição = um id de mensagem, com o maior valor visto em cada contador | a mensagem é gravada em várias linhas, e a linha escrita durante o streaming traz uma contagem de saída menor |
| o relato leva os totais da sessão até agora | o servidor sobe os totais e nunca os desce, então um relato repetido ou atrasado não muda nada |
| `Stop` relata no máximo uma vez a cada `KHALA_SESSION_USAGE_INTERVAL_MS` (10 minutos) por sessão; `PreCompact` e `SessionEnd` relatam sempre | uma sessão pode ficar aberta por dias, e o console não deve esperar o fim dela |
| o hook só despacha; um processo destacado lê o transcript e envia | um transcript longo não cabe no 1,5 s do `SessionEnd` |
| só contam linhas cujo id de sessão é o desta sessão | uma sessão retomada ou bifurcada começa com cópia das linhas da anterior; contá-las de novo inflava os totais em cerca de 20% (medido) |
| acima de 200 linhas (dia, modelo), as linhas vão em vários relatos | o servidor aceita 200 por relato |

`KHALA_SESSION_USAGE=0` desliga. Cada relato grava uma linha na trilha de auditoria (`usage report`,
com `recorded`, `rejected` e o status HTTP, ou `failed` e a classe do erro). Qualquer falha é
silenciosa.

### O grupo de controle do Prisma — `read-gate-arm.js`

Token que o Prisma deixa fora do contexto não é dinheiro poupado: uma negação custa turnos a mais,
e cada turno relê o contexto. Para saber o que o Prisma faz com o custo real de uma sessão, o
console compara sessões com e sem ele. Quando a org liga o grupo de controle
(**Organização → Configurações → Memória nas sessões → Medição**; `KHALA_READ_GATE_CONTROL` na máquina vence), cerca de uma
sessão a cada dez é sorteada para o grupo de controle, em que o Prisma olha cada arquivo como
sempre e não nega.

| Regra | Por quê |
| --- | --- |
| desligado por padrão | as sessões do grupo de controle abrem mão da economia do Prisma de propósito: quem decide é a org |
| o grupo é sorteado só a partir do id da sessão, e o servidor refaz o mesmo sorteio | cada hook de uma sessão é um processo próprio e todos precisam chegar ao mesmo grupo; e o grupo nunca é a palavra desta máquina |
| se a sessão participa é decidido uma vez, na primeira leitura inteira de um arquivo grande ou no primeiro relato de uso, e vale até o fim dela (renovado enquanto a sessão roda) | a org ligar ou desligar o experimento nunca põe nem tira uma sessão em andamento de um grupo |
| sessão em que o Prisma já negou um arquivo não participa, seja qual for o sorteio; nem aquela cuja decisão não pôde ser guardada | uma sessão que começou antes do experimento, ou antes desta versão, nunca pode contar como controle |
| sessão com o Prisma já desligado (configuração da org, ou `KHALA_READ_GATE=0`) não participa; nem a de uma máquina que não relata uso (`KHALA_SESSION_USAGE=0`) | não há o que comparar |
| sessão parada por mais de uma semana perde o que guardou, e decide de novo se for retomada | limite conhecido: os arquivos de estado de uma sessão são limpos depois de uma semana sem escrita; uma sessão em andamento os renova a cada relato de uso |
| na sessão de controle o Prisma faz tudo menos negar: consulta o arquivo, monta o mapa e anota o arquivo | o console compara as sessões em que o Prisma age num arquivo; sem a anotação, as sessões que nunca leem arquivo grande esconderiam o efeito |
| o relato de uso da sessão leva o grupo e o número de arquivos em que o Prisma agiu (negados, ou anotados) | o console compara o custo real dos dois grupos; com o grupo de controle desligado o relato não leva nenhum dos dois. O número só é comparável entre os grupos como "nenhum ou algum": depois da primeira negação o agente se comporta de outro jeito |
| sessão de tratamento em que o Prisma é desligado depois continua contando como tratamento | limite conhecido: só pode deixar o efeito medido menor |
| se o servidor recusa a forma do relato (400), o uso vai de novo sem o grupo de memória e os ids, só eles; se ainda for recusado, eles voltam e os outros extras saem um de cada vez (a separação por branch, depois esses dois), para um 400 causado por outra parte nunca custar o grupo de memória; só se tudo isso for recusado o uso vai sozinho. A linha de auditoria diz qual ficou de fora | um servidor que não conhece o experimento não pode perder o uso |

### O grupo de controle de memória — `memory-arm.js`

O console estima o que a memória economiza a partir do que cada observação custou para ser
descoberta. Para saber quanto dessa estimativa é real, ele compara sessões com memória e sem ela.
Com o grupo de controle ligado (`memoryControl`, **ligado por padrão**; **Organização → Configurações → Memória
nas sessões → Medição**; `KHALA_MEMORY_CONTROL` na máquina vence), cerca de uma sessão a cada dez é sorteada para o
grupo de controle, em que os hooks não dão memória ao modelo.

| Regra | Por quê |
| --- | --- |
| ligado por padrão, e o console avisa | um número calibrado precisa de amostra em toda org; a org pode desligar |
| o sorteio é `sha256("memory\n" + sessionId)`, primeiros 32 bits, módulo 100, abaixo de 10; o servidor faz o mesmo sorteio | o sal torna o sorteio independente do Prisma (as duas experiências se cruzam sem se confundir); o grupo nunca é palavra desta máquina |
| decidido uma vez, no primeiro hook da sessão que pergunta (em regra o início de sessão), e mantido na sessão (renovado a cada relato de uso) | a org ligar ou desligar o controle nunca muda uma sessão em andamento de grupo; uma sessão que o sorteio põe no controle espera, no início, os ajustes novos da org antes de decidir |
| uma sessão cujo início já deu memória ao modelo não participa, seja qual for o sorteio; nem uma cuja decisão não pode ser guardada, nem uma numa máquina que não relata uso | uma sessão retomada de antes desta versão nunca pode contar como controle |
| numa sessão de controle, o início de sessão não pede o digest à API e não imprime nada; o contexto por pedido, a resposta pela memória e o recall de erros não buscam nada; os subagentes recebem o que o início de sessão deu (nada); o Prisma entrega só o mapa do arquivo, nunca memória (sem mapa que guie, a leitura passa) | pedir o digest contaria uma entrega que o modelo nunca recebeu. O mapa do projeto não é memória e continua. A sessão continua sendo capturada: gera memória para as outras |
| nada na barra da sessão diz que a sessão é de controle | quem está sendo medido não pode mudar o jeito de trabalhar por causa disso |
| a resposta pela memória e o recall de erros guardam os ids das observações que injetaram (o fato ou a correção, nunca uma candidata descartada nem o aviso da faixa split) | o relato de uso os leva, para o servidor contar o que cada uma economizou, uma vez por sessão |
| o relato de uso leva o grupo (`memoryArm`, em todo relato) e os 200 ids mais recentes (`injectedObservationIds`, no primeiro relato do lote) | só os ids, nunca o texto; com o controle desligado, o grupo fica de fora e os ids continuam. O relato de uso dos outros agentes (`agent-usage.js`) também os leva |
| limite conhecido: as ferramentas MCP continuam respondendo numa sessão de controle | só podem diminuir o efeito medido |

### Custo por branch — `usage-deliveries.js`

O total da sessão diz quanto a IA custou, não o que foi entregue por esse custo. Quando a org liga
o custo por branch (`costByBranch`, desligado por padrão; `KHALA_COST_BY_BRANCH` na máquina vence),
o relato de uso leva também `branches`: as mesmas requisições somadas por branch do git, os commits
que a sessão fez em cada branch e o pull request que abriu ali. O console passa a mostrar quanto
cada branch, e cada pull request, custou.

Commits e pull requests são anotados em volta de cada chamada Bash, pelos dois hooks que já rodam
ali (`read-gate.js` antes, `error-recall.js` depois): nenhum processo novo, e nada executa `git`.

| O quê | Como é lido |
| --- | --- |
| a branch de uma requisição | a que a linha do transcript registra (`gitBranch`): como o Claude Code a gravou: em geral a branch da pasta em que a sessão foi aberta (inclusive um worktree); ela não acompanha de forma confiável o terminal quando ele vai para outra pasta. Sem branch ali (`HEAD` solto, ou não é um repositório), vai para o escopo `none` |
| um commit | uma linha que o próprio git acrescentou ao registro do HEAD da pasta do comando (`.git/logs/HEAD`) enquanto uma chamada Bash da sessão rodava: `… commit: mensagem`. Antes de um comando que diz `commit`, o tamanho do registro é marcado; depois, lê-se o que foi acrescentado (`git-head-log.js`). A branch é aquela em que o HEAD estava quando o commit foi feito, lida de volta pelos checkouts que o registro guarda. Um commit silencioso (`-q`), feito por um script ou no meio de um comando longo conta |
| o pull request | o endereço que `gh pr create` ou `glab mr create` imprimiu, numa chamada que não falhou, sozinho na linha, quando é um pull request do `github.com` ou um merge request do `gitlab.com` de um dos remotes do repositório; o último da branch. A branch é a que o comando nomeia (`--head`, `--source-branch`) ou, quando ele não nomeia nenhuma, a branch em que a pasta está depois do comando |

Na dúvida, não conta:

| Não conta | Por quê |
| --- | --- |
| um amend, um cherry-pick, um revert, um commit de merge, um commit reaplicado por um rebase | o git os registra com outro nome: eles mudam ou copiam trabalho, não são um commit a mais. Um que para num conflito e é concluído com `git commit` é registrado como commit, e conta |
| um commit feito com o HEAD fora de qualquer branch, antes de um rebase (inclusive um pull que faz rebase) no mesmo comando, ou antes do primeiro commit de uma branch criada sem histórico (`git checkout --orphan`) | não dá para saber a branch dele |
| um commit feito em outra pasta que não a do início do comando (`cd ../worktree && git commit`) | o registro daquela pasta não foi marcado. Quando o terminal já está lá, o commit conta se a pasta é um worktree do repositório da sessão |
| um commit de um comando que não diz `commit` (um script que faz commit) | o comando não é marcado: toda chamada Bash pagaria por isso |
| um pull request de outro repositório (o endereço não é de nenhum dos remotes), aberto com `--repo`/`-R`, no navegador (`--web`) ou como simulação (`--dry-run`); no `glab`, com `--head`, `--related-issue` ou `--create-source-branch` | não é deste projeto, ou o comando não abriu nenhum |
| um comando com dois comandos de abertura, ou com outra chamada de `gh`/`glab` antes da abertura (menos `gh auth status` e `glab auth status`, que não imprimem endereço; desde a 0.7.20); uma saída com mais de um endereço de pull request, com o endereço dentro de uma frase, ou com "already exists" | ela não diz qual pull request esta chamada abriu, se abriu algum |
| um pull request que não nomeia branch num comando que vai para outra árvore de trabalho ou aponta o git ou a forja para uma (`cd`, `pushd`, `git -C`, `--git-dir`, `--work-tree`, `GIT_DIR=`, `GIT_WORK_TREE=`, `GH_REPO=`); um cuja flag de branch vem duas vezes ou não dá para ler (uma variável, um valor com espaço); um que nomeia a branch de um fork (`dono:branch`) diferente da branch em que a pasta está. Um único `cd` simples para uma pasta existente da árvore de trabalho em que o comando começou conta (`cd /caminho/do/repo && gh pr create`, `cd ./api`, `cd ..`), desde a 0.7.20; um nome solto (`cd api`, que o shell pode procurar no `CDPATH`), `~/…`, uma variável, `cd -`, `pushd`, um segundo `cd` e um `cd` que não é o passo inteiro (`builtin cd`, `time cd`, um com variável definida para ele) não contam. Um movimento que o texto do comando não escreve (um script, um alias, `eval "…"`) não é visto | ele pode não estar na branch em que contaria |
| para um pull request: o que está entre aspas, ou num `"$(cat <<'EOF' … EOF)"` inteiro entre aspas (um título ou um corpo que cita o comando de abertura), um comando com mais de 16 KB, o que vem depois dos primeiros 64 KB da saída, e um comando de abertura seguido de qualquer passo que não seja um filtro que recebe a saída dele por pipe (`| tail -3`, `| head -n 5`, `| grep -v x`, `| cat`; não `head -c`) | é texto, não um comando; e um passo posterior pode trocar de branch ou imprimir um endereço próprio |
| um commit ou pull request numa branch em que a sessão não gastou nenhuma requisição, ou em outro repositório que não o da pasta em que a sessão foi aberta | a divisão é pelas branches das requisições da sessão, no projeto da sessão |
| um commit ou pull request feito fora das chamadas Bash da sessão | nada o marca |
| um pull request numa forja própria (self-hosted) | o endereço não é enviado; o uso da branch é |

Limites conhecidos: um passo antes da abertura que imprime um endereço de pull request (`cat notes.md; gh pr create … | tail -1`) é tomado como o da abertura quando ela falha atrás de um filtro; uma chamada de `gh` escondida entre aspas (`sh -c 'gh pr view …'`) antes da abertura também não é vista. Uma troca que o git faz sem linha no registro (`git symbolic-ref HEAD` em algumas versões do git) não é vista, então um commit feito antes dela no mesmo comando conta na branch para a qual ela foi. Um filtro pode cortar a linha que diz que o pull request já existia (`| tail -1`), e esse pull request então conta como aberto pela sessão, na própria branch. Um commit que alguém faz à mão na mesma pasta enquanto um comando marcado da
sessão está rodando é tomado como da sessão. Duas sessões que rodam comandos assim na mesma pasta
no mesmo instante contam as duas o commit. A branch que uma linha registra é em geral a da pasta da
sessão, então o uso de uma sessão que trabalha em outra pasta (um worktree irmão) aparece na branch
em que a pasta da sessão estava, e um commit feito lá aparece na própria branch só se a sessão
também gastou uma requisição nela. Um commit que junta commits anteriores (`git reset --soft` e depois `git commit`) conta como mais um. Um repositório que guarda as refs no formato `reftable` não tem esse registro, e não conta nada. Um comando que acrescenta mais de 1 MB ao registro, ou um
registro reescrito durante o comando, não conta nada. As anotações de uma sessão ficam em
`~/.khala/tmp` (0600: a pasta do repositório, a branch, o id do commit, o endereço) e são apagadas
depois de uma semana sem mudança, então uma sessão aberta por mais tempo que isso pode perder os
primeiros commits. Uma sessão envia no máximo 100 branches e 400 linhas, as mais pesadas primeiro;
os totais da sessão nunca dependem da divisão.

Só nomes de branch, contagens e esse único endereço saem da máquina: nenhuma mensagem de commit,
nenhum id de commit, nenhum diff, nenhum caminho de arquivo.

### Uso por papel — `usage-roles.js` e `usage-account.js`

Com a quota inteligente ligada (`smartQuota`, desligada por padrão e ligada por org pela equipe do Khala;
`KHALA_SMART_QUOTA` na máquina vence), o relato de uso também leva `roles`: as mesmas requisições somadas
por papel, atividade e conta do Claude, para o console mostrar quanto custou cada tipo de trabalho.

| Onde a requisição foi feita | Papel e atividade |
| --- | --- |
| um subagente do tipo `Explore` ou `claude-code-guide` | miúdo, busca |
| um subagente do tipo `web-fetch` | miúdo, leitura |
| um subagente do tipo `Plan` | planejar, plano |
| um subagente cujo tipo termina em `reviewer` | conferir, revisão |
| um turno da conversa principal que mudou um arquivo que não é documento (`.md`, `.txt`…) | construir, código |
| a parte do turno até o plano que ele entregou (`ExitPlanMode`); o que vem depois segue as próprias ferramentas | planejar, plano |
| um turno que só leu ou buscou (`Read`, `Grep`, `Glob`, `WebFetch`, `WebSearch`) | miúdo, leitura ou busca |
| o resto: um turno que rodou um comando, chamou outra ferramenta ou não usou nenhuma; um subagente de outro tipo | vai sem papel, nunca adivinhado |

- **Sempre inteiro:** a divisão tem as mesmas requisições dos totais. Acima de 100 entradas ou 400 linhas,
  as menores são somadas na entrada sem papel. Uma sessão com mais de 200 linhas (dia, modelo) não manda
  divisão.
- **Limite de uso:** cada vez que o Claude Code responde que o limite acabou conta um `quotaStops`, no
  modelo em uso. Uma recusa passageira (`Server is temporarily limiting requests`, `Request rejected (429)`)
  não conta.
- **Um servidor mais antigo** recusa o relato (400), e o uso vai de novo sem os papéis.

**A conta vai como um código.** O transcript não diz qual conta respondeu, então a conta em uso é anotada a
cada prompt e no fim de cada turno, inclusive o que o limite parou. Só entre duas anotações iguais a conta é conhecida. O hook lê o id opaco
da conta (`oauthAccount.accountUuid` no `.claude.json` do Claude Code, ou `CLAUDE_CODE_ACCOUNT_UUID`), nunca
o nome, o e-mail ou um token; guarda uma impressão dele em `~/.khala/tmp` (0600, por 35 dias depois do último turno da sessão) e manda um hash dela com o
id da organização. A mesma conta tem um código só em todas as máquinas, e outro em outra organização. Com
chave de API, token de gateway ou provedor de nuvem (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`CLAUDE_CODE_USE_BEDROCK`…), nenhum código vai.

O id da organização vem do `GET /me` e fica em `~/.khala/organization-<conta>.json` por 30 dias, por
credencial; com a API fora, vale a cópia antiga. Apague o arquivo para perguntar de novo.

Limites conhecidos: uma chave dada por `apiKeyHelper` não é vista, e a conta conectada é tomada como quem
pagou; só o Claude Code manda a divisão, não os outros agentes.

### O que o agente leu depois de uma negação — `read-gate-followup.js`

O mesmo processo destacado mede o que as negações do Prisma pouparam de verdade. Uma
negação poupa o arquivo menos o que o Prisma entregou no lugar (a economia bruta); o que o agente
lê do mesmo arquivo em seguida só se sabe depois. Para cada arquivo que o Prisma negou na sessão, o
processo lê o transcript e envia para `POST /metrics/read-gate/followups` os caracteres lidos depois
da negação, o número de leituras e se houve leitura do arquivo inteiro. O console desconta isso e
mostra a economia líquida, separada pelo que a negação entregou (mapa ou memória).

| Regra | Por quê |
| --- | --- |
| só arquivos da lista do próprio Prisma para esta sessão, e só quando a negação está no transcript | arquivo sem linha de negação não foi medido, o que é diferente de "não leu nada" |
| a negação é o resultado com erro de uma chamada que mirava o arquivo e traz o texto do Prisma | o erro de outro comando pode citar esse texto |
| a leitura conta quando o resultado veio depois da negação | o que foi lido antes da negação não foi causado por ela |
| `Read` e `Grep` contam quando miram o arquivo e não falharam | leitura que falhou não entregou nada |
| `Bash` conta quando um comando que imprime conteúdo de arquivo (`cat`, `sed`, `head`, `tail`, `grep`, `rg`, `awk`…) tem o arquivo como argumento, resolvido contra o diretório do comando (um `cd` anterior é seguido), e a saída não vai para um arquivo | `git add arquivo`, `eslint arquivo` ou `sed -i` citam o arquivo sem colocá-lo no contexto |
| um comando Bash que falhou conta, mas nunca como leitura inteira, e não quando ele nem rodou (bloqueado por hook, recusado no pedido de permissão, interrompido) | um comando que falhou ainda entregou a saída; um que não rodou não entregou nada |
| as flags não são interpretadas: todo argumento de um comando que imprime, que não seja flag nem alvo de redirecionamento, é tomado por arquivo | qual palavra é o padrão de um `grep` ou o valor de uma flag depende das regras de cada ferramenta, e adivinhar isso perdia leituras reais; na dúvida, o arquivo conta como lido |
| leituras de subagente só contam com `KHALA_READ_GATE_SUBAGENTS=1` | um subagente em que o Prisma não atua lê o arquivo com ou sem negação |
| a leitura só é inteira quando pediu o arquivo inteiro (`Read` sem faixa, ou comando Bash que é uma única chamada simples que imprime um arquivo como ele é: `cat f`, `less f` ou `more f`, sem aspas, sem sintaxe de shell, sem glob, sem flag e sem `..` no caminho) e o resultado é mais ou menos do tamanho que o arquivo tinha na negação ou tem agora, o que for maior (o Prisma grava o tamanho na negação, e sem esse registro nada é inteira; o resultado de um `Read` é comparado sem os números de linha e sem os avisos do cliente). Qualquer outra forma (`wc -l f && cat f`, `sudo cat f`, `cat "f"`, `cat -n f`, `nl f`, `bat f`, saída cortada pelo cliente) conta os caracteres, mas não como inteira | o servidor nunca desfaz essa marca, então a regra diz o que é permitido; a taxa de releitura pode sair um pouco baixa |
| comando Bash enviado para segundo plano não conta | o resultado dele é um aviso, não o que ele imprimiu |
| não visto: arquivo alcançado por variável, glob, `xargs`, script, substituição de comando (`echo $(cat f)`, crases) ou comando fora da lista (`git diff`, `tac`, `jq`, `diff`); saída enviada a um dispositivo (`cat f > /dev/stdout`); comando depois de um `&` simples (`sleep 1 & cat f`); palavra entre aspas `$'…'` com aspa escapada dentro; comando atrás de palavra-chave do shell ou entre chaves (`if … then cat f`, `! grep x f`, `{ cat f; }`) ou de prefixo com flags (`sudo -u x cat f`); busca sobre um diretório (`Grep`, `grep -r x dir/`); comando com mais de 64 KB, ou o que vem depois do 200º `cd` dele ou de um `cd` para um caminho com mais de 4096 caracteres; um `cd` dentro dos ramos de um `case`, ou um `case` que o plugin não reconhece | a economia líquida pode sair um pouco alta |
| contado sem ser leitura do arquivo, ou sem ter sido causado pela negação: uma busca pelo nome do arquivo (`grep -rn a.js docs/`), o arquivo como valor de flag ou como arquivo de padrões (`grep -f a.js outro`), uma leitura parcial enviada no mesmo turno da leitura negada, e toda a saída de uma linha de comando que lê o arquivo e também faz outra coisa (`sed -n 1,5p a.js && npm test`) | a economia líquida pode sair um pouco baixa, que é o lado para o qual a medição erra |
| o que conta é o tamanho do resultado da ferramenta | é o que entrou no contexto do modelo (o resultado do `Read` traz números de linha) |
| um resultado de Bash que cita vários arquivos negados é dividido igualmente entre eles | o resultado não diz de qual arquivo veio cada linha |
| o relato leva os totais até agora, e o servidor só os sobe | a sessão relata a cada 10 minutos e de novo no fim |

Sessão sem negação não envia nada. Cada relato grava uma linha na trilha de auditoria
(`read-gate followup`, com `n=` os arquivos enviados em relatos que o servidor aceitou). Ele roda junto com o relato de
uso da sessão, então `KHALA_SESSION_USAGE=0` também o desliga: o console passa a mostrar essas
negações como não medidas.

## Quota inteligente — `quota-guard.js`

> [!NOTE]
> **TL;DR** — antes de cada requisição ao modelo, o plugin compara o que a tarefa gastou com o teto que a sua
> org definiu para aquele tipo de trabalho. No teto, não manda nada e pergunta a você. Desligada por padrão
> (`smartQuota`, ligada por org pela equipe do Khala; `KHALA_SMART_QUOTA` na máquina vence).

| Peça | O que faz |
| --- | --- |
| `quota-start.js` | No início da sessão, traz a política da org e marca a sessão como vigiada. |
| `quota-mod.ts` | Dentro do Claude Code (`turn.step`, `session.compact`, `agent.spawn`): segura a requisição, pergunta a você, informa o gasto. Registrado no `session-bar.tsx`. |
| `quota-guard.js` | Decide: `node quota-guard.js <hello\|check\|decide\|record\|route>`, JSON na entrada e na saída. |
| `quota-rules.js`, `quota-ledger.js`, `quota-policy.js` | A conta, o gasto guardado na máquina e a cópia da política. |
| `quota-prompt.js` | A pausa parcial, onde os módulos não rodam. |

**O que segura uma requisição**

| Motivo | Quando |
| --- | --- |
| teto da tarefa | o que a sessão gastou naquele papel chegou ao `taskCap` da política |
| teto do dia | o que você gastou hoje naquele papel neste projeto, em todas as sessões, chegou ao `dayCap` |
| trabalho pesado em modelo econômico | plano, código ou revisão num modelo da faixa econômica, a não ser que a própria política dê um a esse papel |
| revisão no modelo do autor | quem revisa roda no modelo que escreveu o código nesta sessão |

- **A pergunta** oferece mais metade do teto, para a tarefa ou para o dia. Quando a sua org pede um motivo,
  nenhum botão aprova: aprova o texto que você escreve.
- **O que se aprova é uma impressão** da sessão, pasta, papel, modelo, conta, pedido exato e valor extra. Mudou
  um deles, é outro pedido. A aprovação dura 10 minutos e vale uma vez.
- **Mensagem não aprova nada.** Só a pergunta do próprio plugin, ou a aprovação no Khala.
- **O papel** segue [a tabela acima](#uso-por-papel--usage-rolesjs-e-usage-accountjs). O trabalho que ela não
  classifica conta aqui no teto de Construir, e o relato de uso continua a mandá-lo sem papel.
- **Checagem quebrada pausa.** Um erro no guarda, ou um gasto que ele não conseguiu anotar, nunca deixa passar
  a requisição seguinte.
- **Khala fora do ar:** a cópia da política vale por 7 dias; depois a sessão segue sem a quota, com um aviso.
  Você ainda responde pela sua tarefa; o teto do dia espera.
- **Teto maior** na política vale para sessões novas; teto menor vale na hora.

**Arquivos:** `~/.khala/quota/` (o gasto, 35 dias) e `~/.khala/quota-policy-<conta>-<projeto>.json`, todos 0600.
O arquivo de gasto guarda o começo do texto do pedido em aberto e do de cada subagente (2.000 caracteres, com as credenciais que o plugin
reconhece mascaradas), que é o que você aprova.

**Limites conhecidos**

- É um freio para trabalho honesto, não uma parede: um programa que roda como você pode mudar esses arquivos.
- O dia é o de São Paulo e vira à meia-noite de lá. Uma requisição que você interrompe não informa uso, então não é contada.
- Sem módulos (`quota-prompt.js`), só os tetos param você, no próximo pedido ou ferramenta: sem pergunta, sem
  escolha de modelo, e a requisição já a caminho passa. A conta começa quando o hook vê a sessão pela primeira vez.
- Só o Claude Code pausa, não os outros agentes.

[`docs/quota-guard-proof`](../docs/quota-guard-proof/README.md) roda tudo isso no Claude Code de verdade, contra
um modelo na sua máquina, sem conta e sem custo.

## Trabalho a retomar — `work-capture.js` e `work-resume.js`

Quando uma sessão para com trabalho por fazer, a próxima na mesma pasta oferece continuar, com qualquer conta
do Claude. O que a pessoa vê e o que é guardado estão no
[README principal](../README.pt-BR.md#continue-de-onde-parou).

| Arquivo | O que faz |
| --- | --- |
| `work-capture.js` | O hook. Inicia um processo destacado e retorna (cerca de 50 ms). O processo lê só o que a conversa ganhou desde o último turno, junta os fatos do git e grava. |
| `work-state.js` | Dobra as linhas da conversa no estado: título, último pedido, passos (`update_plan`, `TodoWrite`, `TaskCreate` e `TaskUpdate`), resumo, pergunta em aberto e pull requests. Mascara e limita todo texto. |
| `work-store.js` | O `work.json`: o que manter e qual trabalho oferecer. |
| `work-resume.js` | O texto para a pessoa e o do modelo, no início da sessão. |

| Decisão | Por quê |
| --- | --- |
| Nenhum modelo é chamado para resumir | a conta que bateu no limite não conseguiria responder |
| Só oferece com `source: startup` | depois do `/clear` a pessoa escolheu recomeçar (o trabalho limpo nunca é oferecido), e a sessão retomada ou compactada já sabe |
| Não oferece a sessão cuja conversa mudou nos últimos 2 minutos, a menos que tenha terminado ou batido no limite | ela está trabalhando em outra janela. Uma ferramenta demorada não escreve nada, então a sessão quieta pode seguir aberta: o modelo é avisado disso |
| A oferta sai quando uma sessão que a recebeu tem passos próprios, ou quando três delas trabalharam sem lista | a segunda conta também pode estar no limite, uma pergunta sobre outro assunto não pode custar o trabalho, e no terminal a lista é opcional |
| Uma sessão por vez: enquanto uma que recebeu a oferta trabalha, nenhuma outra a recebe | duas sessões fariam o mesmo passo |
| O trabalho assumido fica no arquivo, marcado, e só reabre se a própria sessão seguir com ele | apagado, fechar a janela antiga o traria de volta |
| A sessão que terminou ou bateu no limite só volta a contar como ativa quando responde | o Claude Code continua escrevendo na conversa depois do erro |
| A abertura apaga o que tem mais de 7 dias, de toda conta e projeto | uma chave trocada ou um projeto nunca reaberto o guardaria para sempre |
| A sessão nova é conhecida desde o início, e a abertura lê o que as conhecidas escreveram depois da última gravação | um app fechado à força, ou um turno interrompido, não dispara evento |
| Vale também no grupo de controle de memória e com o Khala fora do ar | é estado do trabalho, não memória |
| O modelo recebe como dado, com a ordem de conferir o git e pedir de novo toda permissão | uma permissão só vale na sessão em que foi dada |

Nada aparece com `KHALA_SESSION_CONTEXT=none`. `KHALA_WORK_RESUME=0` desliga tudo.

## Ata de reunião — `meeting-minutes.js` (`SessionStart` e `UserPromptSubmit`)

A pessoa pede a ata no console e escolhe o próprio Claude Code. O que ela vê está no
[README principal](../README.pt-BR.md#ata-de-reunião-com-o-seu-claude-code). O hook só inicia um processo
separado, que pergunta em `GET /meetings/minutes-request/task`, roda o `claude` e manda o texto para
`POST /meetings/minutes-request/minutes`.

| Decisão | Por quê |
| --- | --- |
| O hook não faz requisição | o pedido da pessoa nunca espera pelo Khala |
| No máximo uma pergunta por minuto e por conta; reuniões desligadas vale por 6 horas, exceto numa sessão nova | quase nunca há pedido esperando, e mandar um pedido não pode custar uma requisição |
| `--safe-mode` e `--no-session-persistence`, sem tentativa sem eles | o hook de outro plugin, ou o arquivo da sessão, guardaria as falas |
| Um processo por vez e por conta, que lê o pedido já com a trava | duas sessões escreveriam, e pagariam, a mesma ata |
| Duas falhas e para, com um aviso | um pedido que não dá para escrever gastaria tokens a cada minuto |
| O pedido abandonado vai junto (`?skip=`) | a API não manda as falas de novo a cada minuto |
| A sessão que chamou uma ferramenta de ata do conector do claude.ai deixa de ser destilada (`private-minutes.js`) | o servidor não distingue esse conector do próprio claude.ai, e a ata não pode virar memória do time |
| API fora do ar no envio: três tentativas, nada gravado em disco | a ata é pessoal, então nunca vai para a fila de reenvio |

## Barra da sessão — `session-bar.tsx`

Um **módulo** do Claude Code (`"modules"` no `hooks.json`), não um hook de comando: ele desenha
acima do prompt e reage a cliques. A ideia e a mecânica vêm do
[effortless](https://github.com/HeyCubit/effortless) (MIT); as peças de memória são do Khala.

| Peça | O que mostra |
| --- | --- |
| eu | Quem está logado e a organização (`ana@acme`), pelo `GET /me` (`name`, senão o e-mail, e `tenantName`). |
| pasta e branch | A pasta atual e a branch do git (o app desktop não desenha a statusline do terminal). |
| projeto | O projeto da sessão, e se o Khala responde ao `/health/ready` (checado a cada 60 s, só com credencial). |
| cache | O tempo que resta no cache do prompt, contado da última resposta do chat principal; o TTL (5 min ou 1 h) vem da própria resposta. |
| custo da próxima mensagem | O piso do que a próxima mensagem paga para reenviar o contexto, pelo preço do modelo; some para modelo desconhecido. |
| poupado | O que a memória poupou para você na semana (`poupou ~38k tok/sem (est.)`; é estimativa, e `mainframe`, `hacker` e `win95` mostram só `⇣ 38k`), o mesmo número do ranking do portal: `me.savedTokens` do `GET /ranking?limit=1`, guardado por conta por 5 minutos no store do plugin. Some para quem está isolado ou antes da primeira leitura. O que o Prisma poupou nesta sessão está no `/khala debug`. |
| compartilhamento | Se você compartilha com o time ou está isolado (`sharedConsciousness` do `GET /me`). |
| ranking | A sua posição no ranking de economia da semana (`GET /ranking?limit=1`); some quando você não está nele. |
| **resumir** | Roda o `/compact` no lugar; o `PreCompact` do Khala destila a sessão antes. |
| **recomeçar** | Escreve um resumo por *fork* do modelo sobre o chat, roda `/clear` e manda o resumo para o chat limpo. O `/clear` dispara o `SessionEnd`, então a sessão chega à memória mesmo assim. Acende a partir de 60% de contexto, ou de 20% com o cache frio. |
| **bifurcar** | Escreve o mesmo resumo, mas deixa este chat como está: o resumo vai para um arquivo privado (`fork-summary.js`, `~/.khala/tmp`, 0600) e a barra copia `claude "$(cat …)"`, que abre uma sessão nova com ele (ou mostra o comando num aviso quando não há clipboard). A sessão nova começa leve, sem o contexto deste chat. No Windows nenhum comando é montado: o aviso diz o arquivo (`~/.khala/tmp/fork-*.md`, o mais novo é a última bifurcação) a ler numa sessão nova. Num terminal estreito demais para três botões, o bifurcar sai; abaixo de 72 colunas alguns estilos podem quebrar em duas linhas. |
| **atualizar** | Aparece com a versão (`atualizar 0.17.0`) só quando há plugin mais novo, e nunca antes do login. Roda `claude plugin marketplace update khala` e depois `claude plugin update khala@khala --json`, um processo depois do outro. No terminal, roda em seguida o `/reload-plugins`, e esta sessão passa para a versão nova quando a resposta atual termina. O app desktop, os editores e o Agent SDK recusam esse comando vindo de um plugin, então lá um aviso pede para você digitá-lo ou abrir uma sessão nova. Quando um passo falha, um aviso diz o motivo e os comandos, e o botão continua. O `claude` é procurado no PATH, depois em `~/.local/bin` e, no Windows, como `claude.cmd`. Numa barra de 80 colunas ou menos, alguns estilos podem quebrar em duas linhas enquanto ele aparece. |
| **botões de frase** | Até 3 da própria pessoa (`barPhrases` do `GET /me`), no fim da barra. Um clique manda a frase como mensagem da pessoa (`$.prompt.submit` com `asUser`); com uma resposta em andamento, ela espera na fila. A mesma frase não sai de novo até deixar a fila e passarem 2 s; outra diferente pode entrar na fila. Cada um ocupa o nome mais 8 colunas no terminal, ou 2 fora dele. Sem espaço, primeiro encurtam as peças da linha; depois saem as frases, da última para a primeira, antes do bifurcar. Frase recusada mostra um aviso com o motivo. `@arquivo` numa frase não é expandido. Item longo demais, que começa com `/` ou que tem caractere de controle, espaço de largura zero ou marca de direção do texto é ignorado. |

No portal, **menu da conta → Preferências** (`/preferences`), cada pessoa escolhe um estilo
(os originais `classic`, `mainframe`, `hacker` e `win95`; da era dos scripts de IRC `mirc`, `bbs`,
`avalanche` e `ninja`; e `matrix`, `messenger` e `pager`), quais peças mostrar e quando uma cópia da
barra aparece embaixo do prompt, ao lado da statusline (`never`, `alerts` ou `always`), escreve os
botões de frase e liga ou desliga **resumir**, **recomeçar** e **bifurcar** (`barButtons` do `GET /me`: os
ligados; sem o campo, os três; **atualizar** e as frases não desligam). Botão desligado não ocupa lugar
na barra. Com **recomeçar** desligado, a barra deixa de acendê-lo quando o chat fica pesado. Tudo na barra
sai em minúsculas, em todo estilo. A escolha fica no usuário e vale em todas as máquinas; a barra a
lê no `GET /me` com a chave dos hooks, enviada só ao host que acompanha essa chave. Num terminal
estreito, as peças saem numa ordem fixa (pasta, compartilhamento, ranking, custo, projeto, eu,
economia); o cache fica.

A barra sabe projeto, memória e economia pelos hooks de comando, via `~/.khala/bar/<sessão>.json`
(`bar-state.js`: arquivo `0600`, escrita atômica, sem segredo e sem texto seu), lido a cada 15 s e ao
fim de cada resposta.

A barra também relê de onde vem a credencial a cada tick de 15 s, como os hooks a cada evento. Um
`/khala:login` feito em outra sessão a conecta no tick seguinte e encerra um Connect pendente ou que
falhou aqui (o polling para, e um código que responde atrasado é descartado). Um
`~/.khala/credentials` apagado traz o **conectar** de volta depois de dois ticks seguidos, então uma
leitura que falha uma vez não o faz piscar. A barra confere que existe uma chave, não que ela é
válida: uma chave revogada aparece só como contexto ausente e ferramentas MCP falhando.

**`/khala debug`** imprime uma linha com a versão do plugin, de onde vem a credencial, a porcentagem
de contexto, o estado e o TTL do cache, e o último recomeço. Nunca imprime segredo. Se o módulo não
carregou, o comando diz para reiniciar o Claude Code ou rodar `/reload-plugins`.

Teste o módulo com o CLI do Claude Code (o Jest do repositório não roda `hooks/`):

```bash
CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test .
```

## Rodar um hook à mão

Todo hook lê o seu evento como JSON no stdin e resolve a credencial como numa sessão de verdade.
Para ver a saída do início de sessão para o repositório atual com a credencial da máquina:

```bash
echo '{"session_id":"manual","cwd":"'"$PWD"'"}' | node hooks/session-start.js
```

## Variáveis internas

O próprio plugin define estas; você não precisa delas:

| Variável | Quem define | Para quê |
| --- | --- | --- |
| `KHALA_DISTILLING` | `session-distill.js` | Marca a sessão-filha do destilador para que todo hook do Khala fique quieto dentro dela. |
| `KHALA_DISTILL_WORKER`, `KHALA_DISTILL_EVENT_FILE` | `session-distill.js` | Sobem o processo destacado e apontam o arquivo do evento, que precisa estar no diretório de rascunho privado. |
| `KHALA_WORK_EVENT` | `work-capture.js` | Inicia o processo destacado e entrega a ele o evento, em poucos campos curtos. |
| `KHALA_BAR_DIR`, `KHALA_CREDENTIALS_FILE` | a suíte de testes | Levam o estado da barra e a credencial da máquina para um diretório temporário. |

Nenhuma delas é lida de um arquivo `.env`.
