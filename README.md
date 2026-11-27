# Khala para Claude Code

> [!NOTE]
> **TL;DR:** o Khala é a memória do time no Claude Code. Ele destila cada sessão em observações
> curtas, ligadas aos arquivos que as sustentam, e devolve esse contexto na próxima sessão de
> qualquer pessoa da sua organização. Você instala o plugin e entra com `/khala:login`.

**Para quem é:** pessoas e times que usam o Claude Code e têm uma conta no
[console do Khala](https://console.khala.p4f.app). Ao terminar de ler, você instala o plugin,
conecta a sua organização e sabe o que ele envia ao servidor.

## Instalar

```bash
/plugin install khala --marketplace protonss4fun/khala-plugin
```

Em versões do Claude Code anteriores à 2.1.275, adicione o marketplace antes:

```bash
/plugin marketplace add protonss4fun/khala-plugin
/plugin install khala@khala
```

Abra uma sessão nova depois: hooks, barra e MCP carregam no início da sessão.

## Entrar

```bash
/khala:login
```

O login usa o device flow: o Claude mostra um link e um código, você confere o código e aprova
no navegador. A chave fica em `~/.khala/credentials` (arquivo `0600`) e vale para todo projeto
da máquina. Para trocar de organização ou de servidor, rode o login de novo.

## O que o plugin faz

| Peça | Quando age | O que faz |
| --- | --- | --- |
| `SessionStart` | início, retomada e compactação | Mostra o resumo da memória do projeto e injeta até 8 fatos recentes. |
| `UserPromptSubmit` | a cada pedido | Responde pela memória quando um fato cobre o pedido com alta confiança. A busca por trecho (`KHALA_CONTEXT_ON_PROMPT=1`) vem desligada. |
| `PreToolUse` (`Read`, `Bash`) | antes de ler um arquivo | Quando a memória já cobre o arquivo e ele não mudou, entrega o resumo no lugar do arquivo inteiro. |
| `SessionEnd` e `PreCompact` | fim da sessão e compactação | Destila a sessão em observações e as envia. |
| `PostToolUseFailure` | erro repetido | Busca como o erro foi resolvido antes. Desligado por padrão (`KHALA_ERROR_RECALL=1`). |
| Barra da sessão | sempre | Mostra estado da conexão, cache e custo; o botão **conectar** faz o login sem sair do terminal. |
| MCP `khala` | sob demanda | `search_memory`, `get_context`, `list_observations`, `list_projects`, `memory_cost`, `dev_status`. |
| `/khala:login`, `/khala:share`, `/khala` | quando você chama | Login, memória compartilhada do seu usuário e diagnóstico da barra. |

Sem credencial, todos os hooks ficam em silêncio: nada quebra a sessão nem bloqueia a compactação.

## Dados enviados

O plugin fala só com a API do Khala (`https://console.khala.p4f.app/api`, ou a `KHALA_URL` que
você configurar), autenticado pela sua chave no header `x-api-key`. Sem credencial, nenhum hook
envia nada; só o login fala com a API.

| Envio | Conteúdo | Quando | Padrão |
| --- | --- | --- | --- |
| Pedido | O texto de cada pedido com 12 caracteres ou mais, como você digitou | A cada pedido, para a memória responder | Ligado (`KHALA_MEMORY_ANSWER=0` desliga) |
| Caminho de arquivo | O caminho relativo de cada arquivo de 32 KB ou mais que o Claude vai ler | Antes da leitura (`Read` e `cat`) | Ligado (`KHALA_READ_GATE=0` desliga) |
| Observações destiladas | Título, subtítulo, texto, fatos, narrativa, tipo, resumo do pedido, caminhos dos arquivos lidos e alterados e o id da sessão | Fim da sessão e compactação | Ligado |
| Transcrição da sessão | Mensagens de você e do assistente (até 48 mil caracteres) | Só quando a destilação local não roda ou falha (sem o CLI `claude`, sem assinatura, tempo esgotado, saída ilegível) ou quando a API recusa as observações destiladas. O servidor destila e guarda as observações | Ligado |
| Erro | A mensagem do erro, com tokens, senhas e chaves mascarados | Erro repetido | Desligado (`KHALA_ERROR_RECALL=1` liga) |
| Trecho de contexto | O texto do pedido | A cada pedido | Desligado (`KHALA_CONTEXT_ON_PROMPT=1` liga) |
| Barra da sessão | Nenhum dado; a chave vai no header de `/me` e `/ranking` | Saúde (`/health/ready`, sem chave), preferências (`/me`) e ranking (`/ranking`) | Ligado |
| MCP `khala` | A consulta que o modelo escrever (`search_memory`, `get_context`) e o projeto | Quando o modelo chama uma ferramenta | Sob demanda |
| `/khala:share` | O liga/desliga do compartilhamento (`PATCH /me`) | Quando você roda o comando | Sob demanda |
| Identificação | Nome do repositório (ou `KHALA_PROJECT`) e o id da sessão do Claude Code | Em toda chamada | Ligado |

A destilação local roda o `claude` da sua própria assinatura, na sua máquina. O pedido, a
transcrição e as observações vão como estão; o servidor aplica o filtro de conteúdo da
organização antes de guardar.

O plugin guarda em `~/.khala/`:

- a credencial (`credentials`, arquivo `0600`);
- o estado da barra;
- uma cópia local do último resumo de cada projeto (até 7 dias), usada quando a API está fora do ar;
- uma fila por projeto (`~/.khala/<projeto>/queue.json`, até 200 envios) com as observações que a
  API não aceitou, reenviadas na sessão seguinte.

> [!WARNING]
> Uma observação entra na memória da sua organização: quem tem acesso ao projeto no console
> passa a vê-la. Use `/khala:share` para consultar ou desligar o compartilhamento do seu usuário.
> Desligado, o servidor descarta o que a captura envia; o envio em si continua saindo da máquina.

## Configurar

Nada é obrigatório além do login. As variáveis valem no ambiente onde o Claude Code roda.

| Variável | Padrão | O que faz |
| --- | --- | --- |
| `KHALA_URL` | `https://console.khala.p4f.app/api` | Servidor do Khala. Para um servidor próprio, exporte antes de rodar o login: o login grava a URL junto da chave, e a chave só vai para ela. Para trocar de servidor, rode o login de novo. |
| `KHALA_API_KEY` | a do login | Chave no ambiente; vence a credencial da máquina. |
| `KHALA_PROJECT` | nome do repositório | Força o projeto em que as observações entram. |
| `KHALA_SESSION_CONTEXT` | `compact` | O que vai ao modelo no início: `compact`, `none` ou `full`. |
| `KHALA_MEMORY_ANSWER` | ligado | `0` desliga a resposta pela memória a cada pedido. |
| `KHALA_CONTEXT_ON_PROMPT` | desligado | `1` liga a busca de trechos a cada pedido. |
| `KHALA_ERROR_RECALL` | desligado | `1` liga o recall de erro repetido. |
| `KHALA_READ_GATE` | ligado | `0` desliga o resumo no lugar da leitura de arquivo grande. |
| `KHALA_PROJECT_ENV` | desligado | `1` faz o plugin ler `KHALA_*` do `.env` do projeto aberto, que então vence a credencial da máquina. |

> [!CAUTION]
> Só ligue `KHALA_PROJECT_ENV` em repositórios que você controla. Com ele, um `.env` com
> `KHALA_API_KEY` e `KHALA_URL` manda seus pedidos e sessões para o servidor que ele apontar. O
> opt-in só vale vindo do ambiente, nunca de um `.env`. O `env` de um `.claude/settings.json` de
> projeto conta como ambiente: ao marcar uma pasta como confiável, revise esse `env`, porque ele
> pode ligar o opt-in, escolher a chave e a URL, e escolher o servidor do `/khala:login`.

Você também pode guardar a chave no armazenamento seguro do Claude Code:
`/plugin configure khala@khala`. Os detalhes de cada hook estão em [`hooks/README.md`](hooks/README.md).

## Desenvolver

O plugin instalado não tem dependência npm; o `package.json` traz só as ferramentas de
desenvolvimento.

```bash
npm ci
npm test
npm run lint
```

Para testar a barra e validar o manifesto, use o CLI do Claude Code:

```bash
CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude plugin test .
claude plugin validate .
```

> [!IMPORTANT]
> Todo PR que muda o que o plugin instalado executa (`.claude-plugin/`, `hooks/`, `commands/`,
> `types/`, `mcp/`, `scripts/device-login.js`, `scripts/khala-share.js`) sobe a `version` do
> `.claude-plugin/plugin.json`. Sem isso, `claude plugin update` não entrega nada, e o CI
> reprova o PR.

## Licença

[MIT](LICENSE) © 2026 P4F
