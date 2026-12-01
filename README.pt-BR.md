[English](README.md) · **Português**

# Khala para Claude Code

> [!NOTE]
> **TL;DR:** o Khala é a memória do seu time dentro do Claude Code. Ele destila cada sessão em
> observações curtas, ligadas aos arquivos que as sustentam, e devolve esse contexto na próxima
> sessão de qualquer pessoa da sua organização. Instale o plugin e entre com `/khala:login`.

**Para quem é:** pessoas e times que usam o Claude Code e têm conta no
[console do Khala](https://console.khala.p4f.app). Ao terminar de ler, você instala o plugin,
conecta a sua organização, ajusta o que quiser e sabe exatamente o que ele envia ao servidor.

## Instalar

```bash
/plugin install khala --marketplace protonss4fun/khala-plugin
```

Em versões do Claude Code anteriores à 2.1.275, adicione o marketplace antes:

```bash
/plugin marketplace add protonss4fun/khala-plugin
/plugin install khala@khala
```

Depois, abra uma sessão nova: hooks, barra da sessão e servidor MCP carregam no início da sessão.
As ferramentas MCP usam o mesmo login; veja [Ferramentas MCP](#ferramentas-mcp).

## Entrar

```bash
/khala:login
```

O login usa o device flow (RFC 8628). O Claude mostra um link e um código; você confere se o
código da página é o mesmo e aprova no navegador. A chave vai para `~/.khala/credentials` (arquivo
`0600`) e vale para todo projeto da máquina. Para trocar de organização ou de servidor, rode o login
de novo (e atualize também a opção `api_key`, se você a definiu: ela vence o login). O botão
**conectar** da barra da sessão faz o mesmo fluxo sem sair do terminal.

O login também vale para as ferramentas MCP: depois dele, abra uma sessão nova ou reconecte o `khala`
em `/mcp`, para o Claude Code conectar com a chave. Não há nada para copiar.

O login fala com a `KHALA_URL` do ambiente, ou com o padrão `https://console.khala.p4f.app/api`.
Ele grava essa URL junto da chave, e a chave só vai para ela.

## O que o plugin faz

| Peça | Quando age | O que faz |
| --- | --- | --- |
| `SessionStart` | início, retomada e compactação | Mostra a você um resumo da memória do projeto e entrega ao modelo até 8 fatos recentes. |
| `UserPromptSubmit` | a cada pedido | Responde pela memória quando um fato cobre o pedido com alta confiança. A busca de trechos por pedido (`KHALA_CONTEXT_ON_PROMPT=1`) vem desligada. |
| `PreToolUse` (`Read`, `Bash`) | antes de ler um arquivo | Quando a memória cobre um arquivo grande e ele não mudou desde então, entrega o resumo no lugar do arquivo inteiro. |
| `SessionEnd` e `PreCompact` | fim da sessão e compactação | Destila a sessão em observações e as envia. |
| `PostToolUseFailure` e `PostToolUse` (`Bash`) | uma ferramenta falha, ou um teste ou build com pipe imprime uma falha | Busca como o time corrigiu aquele erro antes. Desligado por padrão (`KHALA_ERROR_RECALL=1`). |
| Barra da sessão | sempre | Mostra o estado da conexão, do cache e do custo. O botão **conectar** faz o login. |
| Servidor MCP `khala` | sob demanda | Seis ferramentas servidas pela API do Khala (nada roda na sua máquina); veja [Ferramentas MCP](#ferramentas-mcp). |
| `/khala:login`, `/khala:share`, `/khala debug` | quando você chama | Login, a chave de compartilhamento da sua memória e um diagnóstico de uma linha da barra e da credencial. |

Sem credencial, todos os hooks ficam em silêncio: nada quebra a sessão nem bloqueia a compactação.
Cada hook está detalhado em [`hooks/README.pt-BR.md`](hooks/README.pt-BR.md).

## Ferramentas MCP

| Ferramenta | Quem pode usar | O que devolve |
| --- | --- | --- |
| `search_memory` | qualquer membro com chave | Busca semântica (kNN) no código, docs, ADRs e observações de sessões do time. |
| `get_context` | qualquer membro com chave | O contexto relevante, já recortado para um prompt. |
| `list_observations` | admins | As observações recentes da organização ou de um projeto. |
| `memory_cost` | admins | O custo medido da memória: tokens de contexto injetado, eventos e latência, por desenvolvedor. |
| `dev_status` | admins | Observações e custo medido da memória de um desenvolvedor, ou da organização inteira. |
| `list_projects` | admins | Os projetos indexados da organização. |

O servidor MCP é remoto: o Claude Code chama `https://console.khala.p4f.app/api/mcp` por HTTP. A
cada conexão (início da sessão e reconexão), ele roda o `hooks/mcp-headers.js`, que manda a chave
gravada pelo `/khala:login` (`~/.khala/credentials`) como `Authorization: Bearer`. Uma chave na
opção `api_key` do plugin vai no header `x-api-key` e vence, mesmo revogada: a API não volta para
o login, então limpe a opção para usar o login de novo:

```bash
/plugin configure khala@khala
```

O endereço do MCP é fixo em produção; a opção `url` e o `KHALA_URL` não o mudam. Um login em outro
servidor nunca é mandado para lá, então as ferramentas MCP ficam desligadas com ele. O
`KHALA_API_KEY` do ambiente não chega às ferramentas MCP: o Claude Code roda o helper sem as
variáveis de credencial. Então as ferramentas MCP usam sempre o login da máquina, qualquer que seja a
chave dos hooks: quando os hooks pegam o `KHALA_API_KEY` (ou o `.env` do projeto) de outra
organização ou de um servidor próprio, as ferramentas MCP continuam consultando a organização do
login de produção da máquina. Para alinhar, entre de novo com `/khala:login`, ponha a mesma chave na
opção `api_key`, ou desligue-as apagando o `~/.khala/credentials` ou desativando o `khala` em `/mcp`.

O helper precisa de uma versão do Claude Code que rode `headersHelper` em servidores MCP de plugin
(conferido na 2.1.333). Numa versão mais antiga, cole a chave em `/plugin configure khala@khala`.

O servidor aplica a organização, o acesso por projeto, o papel do dono da chave e o plano em toda
chamada. Membros veem só as duas ferramentas de consulta. As de gestão exigem `TENANT_ADMIN` ou
`PLATFORM_ADMIN` e um plano que as inclua (Pro ou superior); senão respondem com o motivo. As de
consulta funcionam em qualquer plano.

## O que sai da sua máquina

O plugin fala só com a API do Khala (`https://console.khala.p4f.app/api`, ou a `KHALA_URL` que
acompanha a sua chave), autenticado pela sua chave no header `x-api-key`. Sem credencial, nenhum
hook envia nada; só o login fala com a API.

Como o Khala trata esses dados: [Política de Privacidade](https://console.khala.p4f.app/privacidade/).

| Envio | Conteúdo | Quando | Padrão |
| --- | --- | --- | --- |
| Pedido | O texto de cada pedido com 12 caracteres ou mais, como você digitou | A cada pedido, para a memória responder | Ligado (`KHALA_MEMORY_ANSWER=0` desliga) |
| Caminho de arquivo | O caminho relativo ao projeto de cada arquivo de 32 KB ou mais que o Claude vai ler inteiro | Antes da leitura (`Read`, ou `cat`, `bat`, `less`, `more`, `nl` no `Bash`) | Ligado (`KHALA_READ_GATE=0` desliga) |
| Observações destiladas | Título, subtítulo, texto, fatos, narrativa, tipo, um resumo de uma linha do pedido, os caminhos dos arquivos lidos e alterados e o id da sessão | Fim da sessão e compactação | Ligado |
| Transcrição da sessão | As suas mensagens e as do assistente (até 48.000 caracteres) | Só quando a destilação local não roda ou falha (sem o CLI `claude`, sem assinatura, tempo esgotado, saída ilegível) ou quando a API recusa as observações destiladas. O servidor destila e guarda as observações | Ligado |
| Erro | A mensagem do erro, com segredos e dados pessoais comuns mascarados | Uma falha de ferramenta, na 1ª ocorrência na sessão | Desligado (`KHALA_ERROR_RECALL=1` liga) |
| Consulta de trechos | O texto do pedido | A cada pedido | Desligado (`KHALA_CONTEXT_ON_PROMPT=1` liga) |
| Barra da sessão | Nenhum dado; a chave vai no header de `/me` e `/ranking` | Saúde (`/health/ready`, sem chave), preferências (`/me`) e ranking (`/ranking`) | Ligado |
| MCP `khala` | Os argumentos que o modelo escrever (uma consulta, um id de projeto ou de desenvolvedor), com a chave da opção `api_key`, senão a do `/khala:login` | Quando o modelo chama uma ferramenta | Sob demanda |
| `/khala:share` | O liga/desliga do compartilhamento (`PATCH /me`) | Quando você roda o comando | Sob demanda |
| Identificação | O nome do repositório (ou `KHALA_PROJECT`) e o id da sessão do Claude Code | Em toda chamada | Ligado |

A destilação local roda o CLI `claude` da sua própria assinatura, na sua máquina, sem ferramentas e
sem servidores MCP. Pedidos, transcrições e observações vão como estão; o servidor aplica o filtro
de conteúdo da organização antes de guardar.

> [!WARNING]
> A redação de erros é **best-effort** (melhor esforço). Antes de uma mensagem de erro sair da
> máquina, o `hooks/error-signature.js` mascara formatos comuns de segredo (credencial em URL,
> valores no estilo `password=`, headers de autorização, bearer tokens, prefixos de chave
> conhecidos, JWTs, tokens aleatórios longos) e dados pessoais comuns (e-mail, CPF e CNPJ). Ele não
> reconhece todo formato. Deixe `KHALA_ERROR_RECALL` desligado onde a saída das ferramentas pode
> trazer segredos que ele não reconheceria.

> [!WARNING]
> Uma observação entra na memória da sua organização: quem tem acesso ao projeto no console passa a
> vê-la. Rode `/khala:share` para consultar ou desligar o compartilhamento do seu usuário.
> Desligado, o servidor descarta o que a captura envia; o envio em si continua saindo da máquina.

## Estado local

O plugin guarda o seu estado em `~/.khala/` (diretório `0700`, arquivos `0600`):

| Caminho | O que guarda |
| --- | --- |
| `credentials` | A credencial da máquina (`KHALA_API_KEY` e `KHALA_URL`), gravada pelo `/khala:login` e pelo botão **conectar**. |
| `projects/<projeto>/digest.json` | O último resumo de início de sessão de cada projeto, mostrado por até 7 dias quando a API está fora do ar. |
| `projects/<projeto>/queue.json` | Até 200 envios que não chegaram à API, reenviados na próxima destilação. Nunca guarda a chave nem a URL. |
| `bar/<sessão>.json` | O estado da barra da sessão (projeto, acertos da memória, tokens poupados). Sem segredo e sem texto seu; apagado depois de 7 dias. |
| `tmp/` | Espaço de rascunho privado para o estado por sessão e a saída do login em segundo plano. Arquivos com mais de uma semana são apagados quando uma sessão começa. |

Quando `~/.khala/tmp` não pode ser gravado (por exemplo, uma home somente leitura), os hooks usam
`<tmp do sistema>/khala-<uid>`, que só aceitam como um diretório de verdade e seu, nunca um link
simbólico.

## Configurar

Nada é obrigatório além do login. O plugin lê estas variáveis do ambiente em que o Claude Code
roda. Os valores marcados com **sim** na última coluna também podem vir de um `.env` do projeto (só
com `KHALA_PROJECT_ENV=1` no ambiente), do `~/.khala/credentials` ou de um `.env` na raiz do plugin.

| Variável | Padrão | O que faz | De arquivo |
| --- | --- | --- | --- |
| `KHALA_API_KEY` | a chave do `/khala:login` | A sua chave de API. No ambiente, vence todas as outras fontes. | sim |
| `KHALA_URL` | `https://console.khala.p4f.app/api` | A base da API para hooks, login e `/khala:share`. Exporte antes do `/khala:login` para usar um servidor próprio. | sim, junto da chave no mesmo arquivo |
| `KHALA_PROJECT_ENV` | desligado | `1` ou `true` deixa o plugin ler `KHALA_*` do `.env` do projeto aberto. | não |
| `KHALA_PROJECT` | o nome do repositório | Força o projeto para onde vão as observações e de onde os hooks leem a memória (as ferramentas MCP buscam no projeto que o modelo indicar, senão em todo projeto a que você tem acesso). Por padrão: o nome do repositório do remote `origin`, senão o nome da pasta raiz do git, senão o nome da pasta atual. | sim |
| `KHALA_LANG` | o locale do sistema | Idioma de tudo que o plugin mostra a você: `en` ou `pt-BR`. Veja [Idioma](#idioma). | sim |
| `KHALA_SESSION_CONTEXT` | `compact` | O que o início de sessão entrega ao modelo: `compact` (até 8 fatos recentes, no máximo 1.200 caracteres), `none` ou `full`. | sim |
| `KHALA_MEMORY_ANSWER` | ligado | `0` desliga a resposta pela memória a cada pedido. | sim |
| `KHALA_MEMORY_ANSWER_SHARP` | `0.78` | Nota a partir da qual o próprio fato é injetado. | sim |
| `KHALA_MEMORY_ANSWER_SPLIT` | igual ao sharp (faixa fechada) | Nota a partir da qual, abaixo do sharp, só um aviso para consultar o `search_memory` é injetado. | sim |
| `KHALA_MEMORY_ANSWER_TIMEOUT_MS` | `3000` | Tempo máximo da consulta à memória. | sim |
| `KHALA_CONTEXT_ON_PROMPT` | desligado | `1` liga a busca de trechos a cada pedido. | sim |
| `KHALA_CONTEXT_MIN_SCORE` | `0.85` | Relevância mínima de um trecho injetado (0 a 1). | sim |
| `KHALA_CONTEXT_MAX_SNIPPETS` | `4` | Máximo de trechos por pedido. | sim |
| `KHALA_CONTEXT_TIMEOUT_MS` | `3500` | Tempo máximo da busca de trechos. | sim |
| `KHALA_READ_GATE` | ligado | `0` desliga o resumo no lugar da leitura de arquivo grande. | sim |
| `KHALA_READ_GATE_MIN_BYTES` | `32768` | Menor arquivo em que o portão de leitura age, em bytes. | sim |
| `KHALA_READ_GATE_SUBAGENTS` | desligado | `1` aplica o portão de leitura também aos subagentes (não medido). | sim |
| `KHALA_READ_GATE_TIMEOUT_MS` | `2000` | Tempo máximo da consulta do portão de leitura. | sim |
| `KHALA_ERROR_RECALL` | desligado | `1` liga o recall de correções para erros repetidos. | sim |
| `KHALA_ERROR_RECALL_SHARP` | `0.78` | Nota a partir da qual a correção é injetada. `KHALA_ERROR_RECALL_MIN_SCORE` é o nome antigo. | sim |
| `KHALA_ERROR_RECALL_SPLIT` | `0.71` | Nota a partir da qual, abaixo do sharp, só um aviso para consultar o MCP é injetado. | sim |
| `KHALA_ERROR_RECALL_TIMEOUT_MS` | `3000` | Tempo máximo da busca de correção. | sim |
| `KHALA_DISTILL_MODEL` | `haiku` | Alias de modelo que a destilação local passa ao `claude -p --model`. | sim |
| `KHALA_DISTILL_TIMEOUT_MS` | `45000` | Tempo máximo da destilação local; passado dele, a transcrição vai ao servidor. | sim |
| `CLAUDE_CODE_PATH` | `~/.claude/local/claude`, depois o `claude` do `PATH` | Caminho do binário `claude` que a destilação local roda. | não |
| `NO_COLOR` | ausente | Qualquer valor não vazio desliga as cores do resumo no terminal ([no-color.org](https://no-color.org)). | não |

Regras dos valores:

- **Chaves liga/desliga** só ligam com o valor exato mostrado (`1`; `KHALA_PROJECT_ENV` aceita também
  `true`) e só desligam com `0`.
- **Notas** vão de 0 a 1; um sharp ou split precisa ser maior que 0. Um split acima do seu sharp é
  rebaixado ao sharp. Nota inválida cai no padrão.
- **Tempos e contagens** (`*_TIMEOUT_MS`, `KHALA_CONTEXT_MAX_SNIPPETS`, `KHALA_READ_GATE_MIN_BYTES`)
  precisam ser inteiros positivos até 2.147.483.647. Qualquer outra coisa (vazio, `abc`, `0`,
  negativo) cai no padrão.
- **Arquivo só preenche lacuna.** Um arquivo nunca sobrescreve uma variável que o ambiente define.
  O plugin só lê ajustes de arquivos quando a chave não vem do ambiente nem da opção do plugin.
  A exceção é o `KHALA_LANG`, preferência de exibição: um arquivo o define sempre que o ambiente
  não define, venha a chave de onde vier. A barra de status o lê só da credencial da máquina
  (`~/.khala/credentials`).

### Idioma

O plugin escolhe o idioma pela primeira de `KHALA_LANG`, `LC_ALL`, `LC_MESSAGES` e `LANG` que
nomeia um idioma suportado. Um valor que começa com `pt` (`pt`, `pt-BR`, `pt_BR.UTF-8`) escolhe
português do Brasil; um que começa com `en` escolhe inglês. `C`, `POSIX` e outros idiomas são
ignorados. Sem nenhum, o plugin fala inglês. O que o modelo lê é sempre em inglês.

```bash
export KHALA_LANG=pt-BR
```

### De onde vem a credencial

O plugin usa a primeira fonte que tem chave. Uma chave só vai para a URL da sua própria fonte: o
plugin nunca junta a chave de um lugar com a `KHALA_URL` de outro (`hooks/env-fallback.js`). As
ferramentas MCP são a exceção: falam só com produção (`https://console.khala.p4f.app/api/mcp`), com a
opção `api_key`, senão a chave do `/khala:login` quando esse login é de produção. Com servidor
próprio, deixe a chave fora da opção (use `/khala:login` ou `KHALA_API_KEY`); as ferramentas MCP
ficam indisponíveis, a não ser que a máquina ainda guarde um login de produção.

| Ordem | Fonte | URL para onde a chave vai |
| --- | --- | --- |
| 1 | `KHALA_API_KEY` no ambiente | A `KHALA_URL` do ambiente, senão a opção `url` do plugin, senão o padrão |
| 2 | A opção `api_key` do plugin (`/plugin configure khala@khala`, guardada no armazenamento seguro do Claude Code) | A opção `url` do plugin, senão o padrão |
| 3 | O `.env` do projeto aberto, **só com `KHALA_PROJECT_ENV=1` no ambiente** | A `KHALA_URL` desse arquivo, senão o padrão |
| 4 | `~/.khala/credentials`, a credencial da máquina gravada pelo `/khala:login` | A `KHALA_URL` desse arquivo, senão o padrão |
| 5 | Um `.env` na raiz do plugin (só em checkout de desenvolvimento do plugin) | A `KHALA_URL` desse arquivo, senão o padrão |

Um placeholder `${...}` que o Claude Code não substituiu conta como ausente em todos os degraus.

> [!CAUTION]
> **Uma chave no seu ambiente vai para a `KHALA_URL` do seu ambiente, e um repositório pode
> definir essa variável.** O Claude Code junta o bloco `env` do `.claude/settings.json` de um
> projeto ao ambiente dos hooks. Se você faz `export KHALA_API_KEY` no shell e
> abre um repositório clonado cujo settings define `KHALA_URL`, a sua chave, os seus pedidos e as
> suas sessões vão para o servidor que esse repositório escolheu. O mesmo bloco `env` também pode
> ligar o `KHALA_PROJECT_ENV` e escolher o servidor com que o `/khala:login` fala.
>
> - Prefira o `/khala:login` (a credencial da máquina) a exportar `KHALA_API_KEY`: uma chave da
>   credencial da máquina só vai para a URL gravada junto dela.
> - Antes de confiar numa pasta, leia o bloco `env` do `.claude/settings.json` dela.
> - Só ligue o `KHALA_PROJECT_ENV` em repositórios que você controla.

## Desenvolver

O plugin instalado não tem dependência npm; o `package.json` traz só ferramentas de
desenvolvimento.

```bash
npm ci
npm test
npm run lint
```

Para testar a barra da sessão e validar o manifesto, use o CLI do Claude Code:

```bash
CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test .
claude plugin validate --strict .
```

> [!IMPORTANT]
> Todo PR que muda o que o plugin instalado executa (`.claude-plugin/`, `hooks/`, `commands/`,
> `types/`, `scripts/device-login.js`, `scripts/khala-share.js`) sobe a `version` do
> `.claude-plugin/plugin.json`. Sem isso, `claude plugin update` não entrega nada, e o CI reprova
> o PR.

## Licença

[MIT](LICENSE) © 2026 P4F
