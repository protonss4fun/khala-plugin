---
title: Captura do Devin
date: 2026-12-22
status: ativo
tags: [khala-plugin, devin, captura]
---

# Captura do Devin: como o Khala lê a conversa

> **TL;DR:** desde a 0.26.0 (correções da revisão na 0.26.1), as sessões do Devin (Desktop e CLI) viram observações no Khala. Como o
> Devin não entrega a conversa aos hooks, o plugin lê o banco SQLite do próprio Devin, só para leitura,
> e envia só o que você digitou e o que o agente respondeu.

**Para quem:** quem mantém o plugin. Ao terminar, você sabe:

- por que a captura lê o banco;
- como ela evita mandar a mesma mensagem duas vezes;
- o que fazer quando o Devin mudar o esquema.

```mermaid
sequenceDiagram
    participant D as Devin (Stop / PreCompact / SessionEnd)
    participant H as agent-hook.js capture
    participant W as worker (agent-capture.js)
    participant S as sessions.db (só leitura)
    participant C as cópia local 0600
    participant K as Khala /observations/infer
    D->>H: payload com session_id
    H->>W: evento (processo destacado)
    W->>S: esquema + cadeia principal
    W->>C: anexa as mensagens novas
    W->>K: trecho novo, quando chega a hora
```

## Por que ler o banco

- Os hooks do Devin não recebem transcript. Nenhum payload documentado traz caminho de conversa; o
  `SessionEnd` traz só `reason` ([lifecycle hooks](https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks)).
- O único caminho oficial é `devin --export <arquivo>` (ATIF a cada turno). Ele é uma flag de cada
  execução do CLI e não cobre o Devin Desktop.
- O Desktop e o CLI gravam no mesmo banco SQLite: `~/.local/share/devin/cli/sessions.db` (WAL).
  `DEVIN_SESSIONS_DIR` e `XDG_DATA_HOME` mudam o lugar.

Por isso, a captura lê esse banco só para leitura. Essa escolha foi aprovada pelo dono em 2026-12-22.

## O esquema (interno, não documentado)

O esquema foi visto num banco real: Devin Desktop 3.18.2, migração 21.

| Tabela | Colunas usadas | Papel |
| --- | --- | --- |
| `refinery_schema_history` | `version` | A maior versão é o esquema do banco |
| `sessions` | `id`, `main_chain_id`, `hidden` | `id` é o `session_id` que os hooks recebem |
| `message_nodes` | `row_id`, `session_id`, `node_id`, `parent_node_id`, `chat_message` | Floresta de mensagens por sessão; `chat_message` é JSON com `role`, `content` e `metadata.is_user_input` |

A conversa visível é a cadeia que começa em `sessions.main_chain_id` e sobe por `parent_node_id`.
Retry e edição criam ramos. Os subagentes são outras cadeias da mesma floresta (`subagent_heads`), e
por isso ficam de fora.

A captura segue o que a busca do próprio Devin indexa como conversa: mensagens `assistant`, e
mensagens `user` com `is_user_input = 1`, desde que o `content` seja texto. Ficam de fora o prompt de
sistema, os lembretes que o Devin injeta como `user`, as chamadas e as saídas de ferramenta.

## Fluxo

1. Os hooks `Stop`, `PreCompact` e `SessionEnd` (`capture --agent devin`) entregam o evento a um
   worker destacado (`hooks/agent-capture.js`).
2. O worker trava a sessão e chama `syncTranscript` (`hooks/agents/devin-store.js`):
   - abre o banco só para leitura, com o `node:sqlite` ou, sem ele, com o `sqlite3 -readonly` do
     sistema, e o id da sessão vai como parâmetro;
   - abre como `immutable` só um banco em WAL (bytes 18 e 19 do cabeçalho iguais a 2) sem `-wal` ao
     lado, isto é, com o Devin fechado. Sem isso, as duas formas de ler criam um `-wal` vazio e um
     `-shm` na pasta do Devin (visto com o SQLite 3.40, 3.45 e 3.54) e os deixam lá. Com `-wal`, ou num
     banco em journal de rollback (`DELETE`), a leitura pega as travas: nesse modo o Devin escreve no
     próprio arquivo, e `immutable` leria uma escrita pela metade;
   - o `node:sqlite` só entende URI a partir do Node 22.15 e do 23.10. Do 22.13 ao 22.14 e do 23.4 ao
     23.9, ele toma `file:…?immutable=1` como nome de arquivo e falha; aí a leitura cai para o
     `sqlite3` do sistema e, sem ele, o audit diz `sqlite without uri` (num Node mais novo, a falha
     é do banco e, sem `sqlite3`, o audit diz `store unreadable`);
   - confere o esquema: versão de 14 a 21 e as colunas acima. Só 14 a 17 (em outras ferramentas) e 21
     (no banco real) foram vistos; 18 a 20 passam porque a checagem das colunas os protege;
   - lê só a cadeia principal, numa CTE recursiva que sobe do `main_chain_id` à raiz (os outros
     ramos e as saídas de ferramenta não saem do banco);
   - reescreve a cópia local `~/.khala/tmp/khala-devin-chat-<sessão>.jsonl` (0600, tmp + rename): a
     parte já enviada fica como está, e o resto vem da cadeia atual, depois da última mensagem enviada.
3. A captura lê a cópia por offset de bytes, como o transcript dos outros agentes, e envia a
   `POST /observations/infer` quando chega a hora. Isso acontece a cada 30.000 caracteres ou 15
   minutos, e no fim.

**Quando sai.** No Devin Desktop, fechar a aba não encerra a sessão: o `SessionEnd` só dispara ao
sair do app (Cmd+Q). Para quem deixa o app aberto, o fim da conversa sai por ociosidade
(`hooks/agent-idle.js`):

1. Cada `Stop` grava a hora do turno em `~/.khala/tmp/khala-agent-idle-<sessão>.json` (0600). O
   `UserPromptSubmit` grava um turno em andamento (`busy`), e uma hora mais velha nunca substitui
   uma mais nova.
2. O worker desse `Stop` vira o vigia da sessão, se não houver um vivo (`khala-agent-idle-<sessão>.pid`).
   Um turno novo só move a hora, e o vigia que já espera espera mais. Um turno em andamento o segura
   até o `Stop` desse turno, ou até uma hora depois do prompt, se o `Stop` nunca vier.
3. Passados 10 minutos sem turno novo, o vigia roda a captura com o evento `Idle`: envia o que falta a
   partir de 2.000 caracteres, como o fim da sessão, sem esperar os 15 minutos nem a parte de 30.000. O
   audit marca essa captura com `"step":"idle"`. Se o servidor recusar, se der erro ou se a trava estiver
   ocupada, ele tenta de novo depois de mais 10 minutos parados, até 3 vezes.
4. O `SessionEnd` apaga a hora; o vigia que acorda sem ela sai sem enviar.

O pid file nasce inteiro (link de um arquivo temporário) e o vigia o toca a cada volta, no máximo a
cada 10 minutos. Um pid file sem toque há mais de 20 minutos é de um vigia morto, mesmo que o pid
tenha sido reaproveitado depois de um reboot, e outro worker o toma por rename. O vigia confere a cada
volta que o arquivo ainda é dele: o que perdeu o arquivo (a máquina dormiu mais de 20 minutos) sai sem
enviar. A nova tentativa só remarca a hora se nenhum turno chegou durante a captura recusada.

O vigia é um processo Node parado num `setTimeout` (sem trava: a captura pega a trava da sessão como
qualquer outra). Por que 10 minutos: menos que isso parte em duas uma conversa com pausa para ler o
código; mais, e a conversa demora a chegar ao time.

## Prova ao vivo (2026-12-22, Devin Desktop 3.18.2, esquema 21)

| Conferido | Resultado |
| --- | --- |
| `session_id` do hook = `sessions.id` | Sim; o id é um nome (`various-binder`), não um UUID |
| Ruído fora da cópia | 63 nós na sessão; a cópia ficou com 1 mensagem da pessoa e 2 respostas da cadeia principal. O resto eram sistema, ferramenta e 3 tentativas do mesmo prompt em outros ramos |
| Turnos curtos | `not due` no `Stop` enquanto a conversa tinha menos de 2.000 caracteres ou menos de 15 minutos |
| Cmd+Q | `accepted`, status 200, 3 observações no projeto da pasta aberta, com o `sessionId` da sessão |
| Offset depois do envio | Igual ao tamanho da cópia (6.743 bytes): nada pendente, nada repetido |
| Ids sem linha no banco | Agentes auxiliares do Desktop: `unknown session`, nada lido |
| Ociosidade, app aberto | Turno às 14:26:20 (`not due`); o vigia, vivo desde um turno anterior, adiou a espera para esse turno e, às 14:36:29, enviou com `"step":"idle"`: `accepted`, status 200, 2 observações. Offset igual ao tamanho da cópia (21.548 bytes) e pid file removido |

**Idempotência.** O offset da captura aponta para a parte já enviada da cópia, que nunca muda; cada
mensagem é marcada pelo `node_id`. Depois de um retry, a resposta nova entra depois do último nó
enviado; uma resposta que o retry descartou antes de ser enviada sai da cópia e nunca vai.

Os `node_id` enviados também ficam fora da cópia, em `~/.khala/tmp/devin-sent-<sessão>.json` (0600,
só números). A captura os grava quando move o offset (`recordSent`, chamado por `advance` em
`hooks/agent-capture.js`, também quando pula um projeto restrito). O prefixo não é `khala-`, então a
limpeza semanal não o apaga: o `session-start.js` o remove depois de 90 dias sem mudança. Se a cópia
ou o offset sumirem, a sincronização junta esses nós aos da cópia e manda só o que vem depois.

**Log.** O audit registra só o motivo de pular: `no store`, `no sqlite`, `sqlite without uri`, `unknown schema`, `hidden`,
`unknown session`, `store unreadable` e `not due`. Nunca registra texto da conversa: o audit só
aceita campos de uma lista fechada (`hooks/audit-log.js`), e o id da sessão fica com 8 caracteres. Ele
não guarda o nome do agente; para achar uma sessão do Devin, use o começo do id dela. As últimas
capturas de outros agentes, da sua máquina:

```bash
grep '"hook":"agent-capture"' ~/.khala/audit.log | tail -5
```

## Plugins do Devin (teste de 2026-12-22, Devin CLI 3000.18.2)

O Devin tem plugins próprios (`devin plugins install <owner/repo>`), com hooks, skills, rules e servidores
MCP, valendo no CLI e no Desktop. Ele procura o manifest em `.devin-plugin/plugin.json` e, sem ele, usa
o `.claude-plugin/plugin.json`. Para ver o que um plugin entrega na prática, dois plugins descartáveis,
um em cada layout, foram instalados com `--local`. Os dois rodaram uma sessão do CLI (um prompt e `/exit`)
e depois foram removidos.

| Conferido | Resultado |
| --- | --- |
| Raiz do plugin no comando do hook | `${PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_ROOT}` e `${DEVIN_PLUGIN_ROOT}` expandem nos dois layouts. Com `--local`, a raiz é um link em `~/.local/share/devin/cli/plugins_cache` para a pasta de origem |
| Eventos | `SessionStart`, `UserPromptSubmit`, `Stop` e `SessionEnd` disparam nos dois layouts; no CLI, o `/exit` dispara o `SessionEnd` |
| Payload no layout do Claude Code | O mesmo do Devin, sem tradução: nada de `transcript_path` nem `cwd`. O `Stop` traz `last_assistant_message`, campo que a doc não cita |
| Ambiente do hook | `PLUGIN_ROOT`, `PLUGIN_DATA`, `DEVIN_PLUGIN_ROOT`, `DEVIN_PROJECT_DIR` e também `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PROJECT_DIR` e `CLAUDE_AGENT_SDK_VERSION` |
| Diretório do hook | A pasta do projeto |

**O que isso quer dizer para o Khala.** Sem `.devin-plugin/`, quem rodasse
`devin plugins install protonss4fun/khala-plugin` receberia os hooks do Claude Code (`hooks/hooks.json`),
que tratam o payload do Devin como se fosse do Claude Code e não passam pelo adaptador
(`--agent devin`). Por isso o repo ganhou `.devin-plugin/plugin.json`, com
`"hooks": { "paths": ["hooks/agents/devin.hooks.v1.json"], "exclusive": true }`.

> [!warning]
> Sem o `exclusive`, o Devin soma o arquivo do campo `hooks` aos padrões (`hooks.json` e
> `hooks/hooks.json` da raiz) e roda os hooks do Claude Code também. Com ele, o `devin plugins info khala`
> lista só os 10 hooks do Devin, mais o servidor MCP `khala` e a skill `/khala:documentation`.

O servidor MCP vem do manifest (`mcpServers`, só a URL, sem chave), e o `devin mcp login khala` faz o
OAuth nele como num servidor adicionado à mão.

**Prova ao vivo do plugin (2026-12-22, Devin CLI 3000.18.2, instalado com `--local` deste repo).**

| Conferido | Resultado |
|---|---|
| Hooks carregados | Só os 10 do `devin.hooks.v1.json`; nenhum com `${CLAUDE_PLUGIN_ROOT}` |
| `devin mcp login khala` | OAuth concluído; o console do Khala lista o app "Devin CLI" |
| `search_memory` pelo MCP do plugin | Respondeu com dados, já com o `freshnessNotice` do hook de respostas frescas |
| `Stop` no meio da sessão | `not due`, como esperado |
| `/exit` | `SessionEnd`, captura `accepted`, 5 observações |

## Quando o Devin mudar o esquema

- Se a versão estiver fora de 14 a 21 ou faltar uma coluna, o banco não é lido e o audit diz
  `unknown schema`. A sessão não é capturada, mas nada quebra.
- Para suportar uma versão nova:
  1. leia a estrutura do banco real (`sqlite3 -readonly <banco> .schema`), sem ler conteúdo;
  2. confira as colunas da tabela acima;
  3. suba `SCHEMA_RANGE.max` em `hooks/agents/devin-store.js`;
  4. atualize o fixture em `tests/agent-devin-store.test.js`.

## Limites conhecidos

- **Sessões na nuvem.** Não têm hooks locais nem `SessionEnd`, e precisariam de um job no servidor.
- **Uso de tokens.** Os hooks não recebem contagens, e o banco não foi lido para isso.
- **Sessão retomada depois de 90 dias.** O registro dos nós enviados vai embora depois de 90 dias
  parado, e a conversa mantida é enviada de novo uma vez. Antes da 0.26.1 isso valia para 7 dias.
- **Node sem `node:sqlite` e sem `sqlite3` no sistema.** O audit diz `no sqlite` e a sessão não é
  capturada.
- **Esquema novo.** Uma atualização do Devin para um esquema acima de 21 desliga a captura em
  silêncio: só o audit registra `unknown schema`, a pessoa não recebe aviso.
- **Compactação.** Não foi vista num banco real. Se o Devin recriar a cadeia com `node_id` novos, a
  conversa mantida vai de novo uma vez.
- **Projeto restrito.** A cópia local é escrita antes da checagem de acesso do projeto: a conversa
  fica em `~/.khala/tmp` (0600, a mesma que o Devin já guarda no banco), mas não é enviada.
- **Sessões sem linha no banco.** O Devin dispara hooks com ids que não estão em `sessions` (visto ao
  vivo: uma sessão auxiliar). O audit diz `unknown session` e nada é lido.

## Testes

- `tests/agent-devin-store.test.js` monta um banco fixture com o esquema real e roda os casos com os
  dois leitores disponíveis na máquina (`node:sqlite` e `sqlite3`). Cobre:
  - a cadeia principal e o ruído deixado de fora;
  - a cópia em 0600;
  - a idempotência: sync repetido, retry depois do envio, retry antes do envio, cópia apagada pelo
    prune, cópia e offset apagados (sessão retomada depois de uma semana) e o registro em 0600 sem texto;
  - banco em WAL com o escritor aberto, sem tocar no banco nem no `-wal` (só com `node:sqlite`: um
    processo `sqlite3` não fica aberto; sem ele, o teste é pulado);
  - banco em `DELETE`, lido com travas, e o cabeçalho que diz se o banco está em WAL;
  - `node:sqlite` que não abre URI: cai para o `sqlite3` real ou, sem ele, `sqlite without uri`;
  - `DEVIN_SESSIONS_DIR` ou `XDG_DATA_HOME` relativo é ignorado (o hook não sabe a pasta em que o
    Devin roda);
  - projeto restrito: o texto pulado entra no registro dos nós e nunca vai, nem depois da poda;
  - a trava do CI: num Node com `node:sqlite` (22.13+, 23.4+, 24+), o leitor nativo não pode ser
    pulado, e no CI o `sqlite3` precisa existir. O job `test` roda no Node 22 (com `node:sqlite`) e
    no 20 (sem); o `test-node24` roda no 24;
  - uuid só de dígitos vinculado como texto no `sqlite3` real;
  - laço de links num banco quebrado;
  - sessão oculta, sessão desconhecida e esquema fora da faixa;
  - banco travado ou ilegível;
  - parâmetro vinculado no `sqlite3`;
  - link simbólico recusado;
  - captura de ponta a ponta, sem texto no audit.
- `tests/agent-devin.test.js` confere o template dos hooks.
- `tests/agent-idle.test.js` cobre o envio por ociosidade:
  - uma captura `Idle` depois de 10 minutos parados, e a espera maior depois de um turno novo;
  - o turno em andamento, que segura o vigia até o `Stop` ou até uma hora;
  - a hora que nunca volta para trás;
  - um vigia só por sessão; o pid de um vigia morto e o pid reaproveitado, sem toque;
  - o `SessionEnd` que cancela;
  - o turno que chega entre a última leitura e a saída do vigia;
  - até 3 novas tentativas de uma captura recusada, e nenhuma de uma que só não estava na hora;
  - a hora de um relógio que voltou, que cede ao próximo `Stop`;
  - o vigia que perdeu o pid file para outro (a máquina dormiu) e sai sem enviar;
  - o retry que não apaga um prompt chegado durante a captura recusada;
  - o pid de outro usuário (EPERM), que conta como vigia morto;
  - o erro da captura, que não escapa.
- `tests/agent-hook.test.js` confere que o worker segue a sessão mesmo quando a captura falha e que todo
  evento passa pelo `startTurn`.
- `tests/agent-capture.test.js` (blocos `Idle` e `onOutcome`) confere que a captura informa a recusa e a
  trava ocupada com a mesma entrada do audit, e que o `Idle` envia a partir do mínimo, ignora o
  recuo de uma parte que falhou e marca o audit com `"step":"idle"`.
