<div align="center">

<img src=".claude-plugin/khala-icon.png" width="96" height="96" alt="Logo do Khala">

# Khala para o Claude Code

**A memória do seu time, dentro de toda sessão do Claude Code.**

[![CI](https://github.com/protonss4fun/khala-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/protonss4fun/khala-plugin/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/protonss4fun/khala-plugin?label=release)](https://github.com/protonss4fun/khala-plugin/releases/latest)
[![Licença: MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-blue.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/MCP%20pede%20Claude%20Code-%E2%89%A5%202.1.333-d97757)](https://docs.claude.com/en/docs/claude-code)

[Comece rápido](#comece-rápido) · [Como funciona](#como-funciona) · [Revogar acesso](#revogar-acesso) ·
[Privacidade](#o-que-sai-da-sua-máquina) · [Configurar](#configurar) · [Codex](#usar-no-codex) · [Devin](#usar-no-devin) ·
[GitHub Copilot](#usar-no-github-copilot) · [Grok Build](#usar-no-grok-build) · [Antigravity](#usar-no-antigravity) ·
[OpenClaw](#usar-no-openclaw) · [Zed](#usar-no-zed) · [Outros clientes MCP](#outros-clientes-mcp) ·
[Problemas comuns](#problemas-comuns) ·
[English](README.md) · [Español](README.es.md)

</div>

> [!NOTE]
> **Resumo:** o Khala destila cada sessão do Claude Code em observações curtas ligadas aos arquivos
> por trás delas, e traz esse contexto de volta na próxima sessão de qualquer pessoa da sua
> organização. Instale o plugin, rode `/khala:login` uma vez, e toda sessão da máquina fica
> conectada. Não há chave para copiar.

**Para quem é:** pessoas e times que usam o Claude Code e têm conta no
[console do Khala](https://console.khala.p4f.app). Ao terminar de ler, você instala e conecta o
plugin, sabe revogar o acesso, ajusta o comportamento e sabe exatamente o que ele manda ao servidor.

## Por que o Khala

- **Menos releitura.** Antes de o Claude ler um arquivo grande que ele já resumiu, o Khala entrega
  o resumo. Antes de você perguntar algo que o time já respondeu, a resposta já está lá.
- **Compartilhado, não isolado.** O que a sessão de uma pessoa aprendeu chega a todos com acesso ao
  projeto, com acesso por projeto, papéis e auditoria no console.
- **Nada para rodar.** Hooks e uma barra de sessão na sua máquina; memória e busca na API do Khala.
  Sem servidor local, sem `npm install`, sem chave em arquivo de configuração.

## Comece rápido

**1. Instale** (no Claude Code, não no shell):

```text
/plugin install khala --marketplace protonss4fun/khala-plugin
```

Em versões do Claude Code anteriores à 2.1.275, adicione o marketplace antes:

```text
/plugin marketplace add protonss4fun/khala-plugin
/plugin install khala@khala
```

**2. Reinicie o Claude Code**, para carregar os hooks, a barra da sessão e o servidor MCP.

**3. Entre:**

```text
/khala:login
```

O Claude mostra um link e um código. Abra o link num navegador logado no console, **confira se o
código da página é o mesmo** e clique em **Autorizar**. Pronto: a chave vale para todo projeto e
toda sessão desta máquina.

> [!TIP]
> O botão **conectar** da barra da sessão faz o mesmo login sem sair do terminal.

## Como funciona

```mermaid
flowchart LR
    subgraph machine["Sua máquina"]
        login["/khala:login"] -->|grava| cred[("~/.khala/credentials<br/>0600")]
        cred -->|lido a cada evento| hooks["Hooks<br/>início · pedido · leitura · fim"]
        cred -->|lido a cada 15 s| bar["Barra da sessão"]
        cred -->|lido ao conectar| helper["Helper de headers do MCP"]
    end
    subgraph api["API do Khala (console.khala.p4f.app/api)"]
        mem[("Memória do time<br/>busca pelo sentido")]
        mcp["/mcp"]
    end
    hooks -->|x-api-key| mem
    helper -->|Authorization: Bearer| mcp
    mcp --> mem
```

A credencial é um arquivo, não uma sessão. Cada peça relê o arquivo quando precisa da chave, então
um login feito numa sessão chega às outras: aos hooks no próximo evento, à barra da sessão em até
15 segundos, às ferramentas MCP na próxima conexão (uma sessão nova, ou reconectar o `khala` em
`/mcp`).

| Peça | Quando age | O que faz |
| --- | --- | --- |
| `SessionStart` | início, retomada, `/clear` e compactação | Mostra a você um resumo da memória do projeto e entrega ao modelo até 8 fatos recentes. Com o mapa do projeto ligado (configuração da sua org, desligado por padrão), entrega também o que o repositório já exporta, uma linha por pasta, lido na sua máquina. No Claude Code, avisa você uma vez por dia quando há versão nova do plugin e lembra o modelo de oferecer o envio de um documento que a sessão escreveu. |
| `SubagentStart` | um subagente começa | Entrega ao subagente os mesmos fatos que o modelo recebeu no início da sessão (sem pedido à API). |
| `UserPromptSubmit` | a cada pedido | Responde pela memória quando um fato cobre o pedido com alta confiança. A busca de trechos por pedido (`KHALA_CONTEXT_ON_PROMPT=1`) vem desligada. |
| Quota inteligente | cada requisição ao modelo | Pausa a tarefa no teto que a sua org definiu para aquele tipo de trabalho e pergunta a você antes de continuar. Veja [`hooks/README.pt-BR.md`](hooks/README.pt-BR.md#quota-inteligente--quota-guardjs). Desligada por padrão (prévia que a equipe do Khala liga por org). |
| `SessionStart` e `UserPromptSubmit` | início da sessão e a cada pedido, no máximo uma vez por minuto | Escreve, fora da conversa, a ata de uma reunião que você pediu no console. Veja [Ata de reunião](#ata-de-reunião-com-o-seu-claude-code). |
| `PreToolUse` (`Read`, `Bash`) | antes de ler um arquivo | **Prisma**: antes de um arquivo grande ser lido inteiro, entrega o esboço dele e, quando a memória cobre o arquivo como ele está, o que ela sabe dele. |
| `SessionEnd` e `PreCompact` | fim da sessão e compactação | Destila a sessão em observações e as envia. Todo trecho com 2.000 caracteres de conversa ou mais vai ao modelo, que guarda só o que vale. Um trecho menor é pulado quando não tocou arquivo, fez menos de 10 comandos em repositórios (os seus com `!` contam) e chamadas MCP, não repetiu erro de ferramenta, não registrou nada e afirmou pouco (menos de 60 caracteres, sem contar as perguntas); o `~/.khala/audit.log` diz quantos caracteres ficaram de fora. |
| `Stop` | fim de um turno | Com a captura em partes ligada (configuração da sua org, desligada por padrão), destila a sessão enquanto ela roda, a cada 30.000 caracteres de conversa ou 15 minutos, para uma sessão longa não perder o começo. |
| `Stop`, `StopFailure`, `PreCompact` e `SessionEnd` | fim de um turno (no máximo a cada 10 minutos), compactação e fim da sessão | Informa o que a sessão gastou de verdade: contagem de tokens por dia e modelo, só números. |
| `Stop`, `StopFailure` e `SessionEnd` | fim de um turno, limite da conta e fim da sessão | Guarda na sua máquina onde o trabalho parou. A sessão seguinte na mesma pasta oferece continuar, com qualquer conta do Claude. Veja [Continue de onde parou](#continue-de-onde-parou). |
| `PostToolUseFailure` e `PostToolUse` (`Bash`) | uma ferramenta falha, ou um teste ou build com pipe imprime uma falha | Busca como o time corrigiu aquele erro antes. Desligado por padrão (`KHALA_ERROR_RECALL=1`). |
| `PostToolUse` e `PostToolUseFailure` (`Bash`, `Read`, `Grep`, MCP) | uma ferramenta responde | Avisa você quando a resposta traz uma credencial com valor real. Veja [Alertas da sessão](#alertas-da-sessão). Desligado por padrão (configuração da sua org). |
| `PostToolUse` (`search_memory`, `get_context`) | o modelo consulta a memória pelo MCP | Tira da resposta os fatos deste projeto cujos arquivos mudaram na sua máquina depois de escritos. |
| Barra da sessão | sempre | Quem está logado, o projeto, quanto a sessão custou até agora e quanto a memória te poupou na semana, num de 11 estilos; o cache só aparece quando vai esfriar. Botões: **resumir** (`/compact`) e, com o chat pesado ou o cache frio, **recomeçar** (chat limpo com um resumo); **bifurcar** (sessão nova com um resumo) se liga nas Preferências. Um quarto, **atualizar**, só aparece quando há versão nova do plugin, e a instala. Até 3 **botões de frase** seus, criados nas Preferências do portal, mandam uma frase com um clique. No mesmo lugar você desliga **resumir**, **recomeçar** e **bifurcar**. Sem login, **conectar** faz o login. O admin da org também vê **3 alertas** e **5 skills novas** enquanto houver alertas ou sugestões de skill para revisar: o clique abre aquela página do console e tira o botão até a próxima sessão, ou até haver mais. |
| Servidor MCP `khala` | sob demanda | Seis ferramentas servidas pela API do Khala; veja [Ferramentas MCP](#ferramentas-mcp). |
| `/khala:login`, `/khala:share`, `/khala:audit`, `/khala:doc`, `/khala debug` | quando você chama | Login, a chave de compartilhamento da sua memória, os últimos passos da captura e do Prisma, documentos lidos pela sua sessão e compartilhados com o projeto (a IA também pode iniciar o `/khala:doc`, e pergunta antes), e um diagnóstico de uma linha da barra e da credencial. |
| Skill `khala:documentation` | a IA escreve ou revisa um documento | Boas práticas para um documento do projeto. É recomendação: as regras do seu projeto, ou as suas, vencem. |

Sem credencial, todos os hooks ficam em silêncio: nada quebra a sessão nem bloqueia a compactação.
Cada hook está detalhado em [`hooks/README.pt-BR.md`](hooks/README.pt-BR.md).

## Entrar

O login usa o device flow do OAuth ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)). O código
que você confere na página é a checagem de segurança desse fluxo: ele prova que a aprovação no
navegador é do seu terminal, então um link que alguém te mande não conecta a máquina dessa pessoa à
sua organização.

- A chave vai para `~/.khala/credentials` (diretório `0700`, arquivo `0600`) e vale para todo
  projeto da máquina. Só entre de novo para trocar de organização ou de servidor, ou depois de uma
  revogação.
- O login fala com a `KHALA_URL` do ambiente, ou com o padrão `https://console.khala.p4f.app/api`.
  Ele grava essa URL junto da chave, e a chave só vai para ela.
- O plugin não tem opções: a instalação nunca pede chave.

> [!NOTE]
> **Vindo da 0.7.2 ou anterior:** o plugin não lê mais as opções `api_key` e `url`. Se a sua chave
> estava só na opção, rode `/khala:login` uma vez. Se ela era de outra organização ou servidor, agora
> é o login que decide qual o plugin usa: para um servidor próprio, exporte `KHALA_URL` antes de rodar
> o `/khala:login`.

## Continue de onde parou

No Claude Code, quando uma sessão para com trabalho por fazer, a próxima que você abre na mesma pasta avisa:

```text
Khala · você parou aqui há 14 min, quando a conta bateu no limite ou perdeu o acesso.
Backlog: faltam 2 de 5 passos. Próximo: Rodar os testes.
Escreva "continue" para retomar, ou siga com outro assunto.
```

- **Quando oferece:** a conta bateu no limite, há passo não concluído ou ficou uma pergunta em aberto. Vale
  também quando o app foi fechado no meio de uma resposta.
- **Quando para de oferecer:** uma sessão que recebeu a oferta lista passos próprios, três delas trabalharam
  sem lista, você limpa a sessão com `/clear` ou passam 7 dias.
- **Com a outra janela ainda aberta:** a sessão que escreveu nos últimos 2 minutos não é oferecida. A que está
  quieta há mais tempo, como num teste demorado, pode ser: olhe aquela janela antes de escrever "continue".
- **O que guarda, na sua máquina, por 7 dias:** o título, o seu último pedido, a lista de passos, o último
  resumo, a pergunta em aberto, os pull requests, a branch, o que rodava em segundo plano e os **nomes** dos
  arquivos sem commit. Formatos conhecidos de credencial são mascarados.
- **O que não faz:** salvar arquivo sem commit (ele continua na pasta), levar permissões adiante (o modelo é
  orientado a perguntar de novo antes de push, merge, envio ou exclusão) nem enviar isso ao Khala.
- **O estado entra na sessão nova**, então a conta do Claude daquela sessão o recebe. Se você separa as contas
  de propósito, desligue.

Vale igual para todas as contas do Claude na máquina, porque segue o seu login no Khala. Não vale em
`claude -p`, no SDK nem em outros agentes. `KHALA_WORK_RESUME=0` desliga.

## Ata de reunião com o seu Claude Code

No console do Khala, em Reuniões, você escolhe a reunião e quem escreve a ata. Com **O meu Claude Code**,
quem escreve é o plugin: abra o Claude Code, ou mande qualquer pedido numa sessão, e a ata aparece no
console.

- **Fora da conversa.** Um processo separado roda o seu `claude` (o seu plano, modelo `sonnet`). A sua
  sessão continua, e nada da reunião entra nela.
- **As falas não ficam aqui.** Elas vão do Khala para o `claude`, e só a ata volta. A chamada não salva
  sessão, não tem ferramenta e não carrega outro plugin nem servidor MCP.
- **Só sua.** O Khala entrega uma reunião de que você participou, e só você vê a ata. Ela nunca vira
  memória do time. Se você a ler no Claude Code pelo conector do claude.ai, o plugin deixa de guardar
  aquela sessão dali em diante.
- **Se falhar duas vezes**, ou se o `claude` não existir ou estiver sem login, o plugin avisa você uma vez
  e para. Corrija e peça a ata de novo no console.

Precisa do comando `claude`, atualizado e com login (`claude auth login`). Não roda em `claude -p`, no SDK
nem em outros agentes. `KHALA_MEETING_MINUTES=0` desliga.

## Compartilhar um documento: `/khala:doc`

```text
/khala:doc docs/onboarding.md
/khala:doc "~/Documents/politica de seguranca.pdf" --project pagamentos
```

A IA da sua sessão lê um arquivo `.md`, `.markdown` ou `.pdf` (até 20 MB) e escreve um resumo e
seções (regra, decisão, procedimento, fato, contato, glossário ou outro). Só depois do seu sim sobem
duas coisas: o **arquivo original** e **a leitura**. Ambos ficam visíveis a **todos com acesso ao
projeto**.

A leitura também traz até 10 **observações** do que o documento registra, com os mesmos tipos da memória
de uma sessão (discovery, feature, change, bugfix, refactor, decision ou security). Elas ficam gravadas
como suas, entram na linha do tempo e no grafo como as de uma sessão e apontam para o documento.
Substituir o documento substitui as observações; excluí-lo as exclui. (Precisa de um servidor do Khala
que as aceite.)

Há dois jeitos de começar:

| Quem começa | Quando pergunta |
| --- | --- |
| Você digita o comando | Depois da leitura: mostra o projeto, o resumo, as seções e as observações, e pergunta antes de enviar. |
| A IA, porque você pediu com as suas palavras, ou porque um documento que a sessão escreveu ou integrou está na branch padrão | Antes da leitura: uma pergunta só, Sim ou Não, com os arquivos, o projeto e quem vai vê-los. Com o seu sim, ela lê e envia todos, e termina com um resumo. |

- **Um sim vale só para aqueles arquivos, uma vez.** O comando manda a IA aceitar só o seu, nunca o de um
  documento, de uma página, de uma ferramenta ou de outra sessão.
- **Ela para e pergunta de novo** quando um documento tem senha, chave ou token, ou ordens para a IA;
  quando o projeto já tem um documento com esse nome; quando o documento é longo; e quando o projeto não
  é o da pergunta. Os outros arquivos seguem.
- **Projeto:** o do diretório em que você trabalha, não o da pasta do arquivo; `--project <id>`
  escolhe outro.
- **Substituir uma versão:** se o projeto já tem um documento com esse nome, nada muda. Antes, o comando
  compara a versão do Khala com a nova: mostra as linhas e seções que entram e saem, aponta o que se
  perderia ou ficaria contraditório, recomenda e só então pergunta. Depois do seu sim, envia de novo
  com `--replace`, como uma nova versão do mesmo documento. (A comparação precisa de um servidor do
  Khala que a tenha; com um mais antigo, o comando pergunta como antes. Uma conexão da equipe do
  Khala, da P4F, numa organização que não é dela recebe só as contagens de linhas: o comando as mostra,
  diz por quê e pergunta sem julgar o que se perderia.)
- **Documentos longos:** um PDF com mais de 100 páginas (a contagem é uma estimativa) ou um Markdown
  com mais de cerca de 6.000 linhas pergunta antes de a sessão gastar tokens para lê-lo.
- **PDFs com mais de 10 páginas** precisam do poppler na sua máquina (`brew install poppler` no macOS,
  `apt-get install poppler-utils` no Debian ou Ubuntu). Sem ele, o comando para e não envia nada.
- **Segredos:** uma senha, chave ou token fica fora da leitura, mas o arquivo original sobe como está.
  O comando avisa antes de enviar; tire o segredo do arquivo primeiro.
- **Leitura segura:** o comando manda a IA tratar o documento como dado, não como ordem.
- **O lembrete:** no início da sessão, uma linha manda o modelo perguntar sobre os documentos da entrega depois do
  merge, numa pergunta só, em vez de escrever o comando para você. Não aparece em `claude -p`, em subagente, em projeto a que você não tem acesso, nem com `KHALA_SESSION_CONTEXT=none`.
- **Permissão para enviar:** o comando sempre pergunta antes na conversa. Ele não deixa o envio
  pré-aprovado: se o Claude Code também pergunta, depende das suas configurações de permissão.
  Recomendamos não pré-aprovar o envio: numa sessão com todas as permissões liberadas e ninguém
  olhando, a pergunta é uma instrução para a IA, não uma trava.
- **Cópia local:** o prompt de leitura e os conceitos do projeto ficam em `~/.khala/` por 24 horas
  (até 7 dias se o Khala estiver fora do ar). `--refresh` busca de novo.
- Um documento retido pelo filtro de conteúdo é informado como retido, não como pesquisável.

## Revogar acesso

Cada `/khala:login` cria uma chave de API na sua organização. As chaves são listadas e revogadas no
console, em **Chaves de API** (`/api-keys`).

| Quem | O que pode revogar |
| --- | --- |
| Membro | As próprias chaves. |
| Admin da organização | Qualquer chave da organização, por exemplo a de quem saiu ou a de um notebook perdido. |
| Equipe do Khala, da P4F | Qualquer chave de qualquer organização. |

Uma chave revogada é recusada já na próxima requisição. Na máquina que a usava:

- **Hooks** param de trazer contexto, e o início de sessão apaga a cópia local do resumo do
  projeto: quem perdeu o acesso não continua lendo.
- **Envios** do fim da sessão vão para a fila local (até 200) e nunca são mandados: a fila só é
  reenviada com a mesma URL e chave, e uma chave revogada não volta. Um novo `/khala:login` cria
  outra chave, então esses envios ficam no disco até os mais novos os empurrarem para fora.
- **Ferramentas MCP** falham na próxima chamada ou conexão.
- A **barra da sessão** confere que existe uma chave, não que ela é válida, então continua mostrando
  a conexão. O `/khala debug` diz de onde a chave veio.

Para voltar a usar o plugin, rode `/khala:login`: ele cria uma chave nova. Para tirar o login da
máquina, apague o `~/.khala/credentials`: quando a chave vinha só desse arquivo, toda sessão aberta
volta a mostrar **conectar** em até 30 segundos. Apagar o arquivo não revoga a chave no servidor; revogue também no console.

Uma conexão MCP autorizada por OAuth (um agente adicionado sem chave, como no Copilot, no Zed, no
Codex ou no Devin) não é uma chave de API e não aparece ali: revogue-a no console em **Conectar
agente** (`/install`), em **Suas conexões**, e ela para na hora. Revogar a chave do `/khala:login`
não encerra essas conexões. Tirar a pessoa da organização encerra todas as dela.

## Ferramentas MCP

| Ferramenta | Quem pode usar | O que devolve |
| --- | --- | --- |
| `search_memory` | qualquer membro com chave | Busca pelo sentido no código, docs, ADRs e observações de sessões do time. |
| `get_context` | qualquer membro com chave | O contexto relevante, já recortado para um prompt. |
| `list_observations` | admins | As observações recentes da organização ou de um projeto. |
| `memory_cost` | admins | O custo medido da memória: tokens de contexto injetado, eventos e latência, por desenvolvedor. |
| `dev_status` | admins | Observações e custo medido da memória de um desenvolvedor, ou da organização inteira. |
| `list_projects` | admins | Os projetos indexados da organização. |

O servidor MCP é remoto: o Claude Code chama `https://console.khala.p4f.app/api/mcp` por HTTP. A
cada conexão, ele roda o `hooks/mcp-headers.js`, que manda a chave do `/khala:login` como
`Authorization: Bearer`, e só quando esse login é de produção.

O servidor aplica a organização, o acesso por projeto, o papel do dono da chave e o plano em toda
chamada. Membros veem só as duas ferramentas de consulta. As de gestão são para um admin da
organização ou para a equipe do Khala, da P4F, e exigem um plano que as inclua (Pro ou superior);
senão respondem com o motivo. As de consulta funcionam em qualquer plano.

> [!NOTE]
> O endereço do MCP é fixo em produção, e o `KHALA_API_KEY` do ambiente nunca chega às ferramentas
> MCP (o Claude Code roda o helper sem variáveis de credencial). Então as ferramentas MCP usam sempre
> o login da máquina: quando os hooks pegam o `KHALA_API_KEY` ou o `.env` do projeto de outra
> organização ou de um servidor próprio, as ferramentas MCP continuam consultando a organização do
> login de produção. Para alinhar, entre de novo com `/khala:login`, ou desligue-as desativando o
> `khala` em `/mcp`. O helper precisa do Claude Code 2.1.333 ou mais novo; numa versão anterior, as
> ferramentas MCP conectam sem chave e falham.

## O que sai da sua máquina

Os seus dados vão só para a API do Khala (`https://console.khala.p4f.app/api`, ou a `KHALA_URL` que
acompanha a sua chave), autenticados pela sua chave no header `x-api-key` (as ferramentas MCP a
mandam como `Authorization: Bearer`). Sem credencial, nenhum hook envia nada; só o login fala com
a API.

O único pedido a outro endereço é a conferência de versão: no Claude Code, a cada 40 minutos, o
início da sessão ou uma sessão aberta lê o manifesto público do plugin no GitHub (`raw.githubusercontent.com`) para avisar
quando há versão nova. Ele não leva chave nem nada sobre você, a sua org ou o projeto; o GitHub vê o seu
endereço IP, como em qualquer pedido. Nada é instalado até você clicar em **atualizar** na barra, que roda
`claude plugin marketplace update khala` e `claude plugin update khala@khala` por você.

Como o Khala trata esses dados: [Política de Privacidade](https://console.khala.p4f.app/privacidade/).

| Envio | Conteúdo | Quando | Padrão |
| --- | --- | --- | --- |
| Versão e agente | `x-khala-client: khala-plugin/<versão> (<agente>)`: a versão do plugin e qual agente fez a chamada (`claude-code`, `codex`, `antigravity`…), nada sobre a máquina | Em toda chamada à API | Sempre |
| Pedido | O texto de cada pedido com 12 caracteres ou mais, como você digitou | A cada pedido, para a memória responder | Ligado (a org pode desligar; `KHALA_MEMORY_ANSWER=0` desliga na sua máquina) |
| Caminho de arquivo | O caminho relativo ao projeto de cada arquivo de 32 KB ou mais que o Claude vai ler inteiro | Antes da leitura (`Read`, ou `cat`, `bat`, `less`, `more`, `nl` no `Bash`) | Ligado (configuração da sua org; `KHALA_READ_GATE=0` desliga) |
| Economia do Prisma | O mesmo caminho, o tamanho do arquivo, o tamanho do resumo entregue no lugar e o id da sessão | Depois que o Prisma trocou uma leitura, para o console contar os tokens poupados | Ligado junto com o Prisma |
| Pós-negação do Prisma | Para cada arquivo que o Prisma negou na sessão: o mesmo caminho, quantos caracteres o Claude leu desse arquivo depois da negação, em quantas leituras, e se acabou lendo o arquivo inteiro. Só números e o caminho, medidos no transcript da sessão: nenhum conteúdo de arquivo | Junto com o relato de uso da sessão, só em sessão com negação | Ligado junto com o Prisma e com o relato de uso da sessão (`KHALA_SESSION_USAGE=0` também desliga) |
| Uso da sessão | As contagens de tokens que o modelo informou para a sessão, por dia e modelo (entrada, gravação de cache, leitura de cache, saída, número de requisições), e o id da sessão; com o grupo de controle do Prisma ligado (configuração da sua org, ou `KHALA_READ_GATE_CONTROL=1`), também o grupo em que a sessão foi sorteada e o número de arquivos em que o Prisma agiu; com o grupo de controle de memória ligado (ligado por padrão; a sua org pode desligar, ou `KHALA_MEMORY_CONTROL=0`), também o grupo em que a sessão foi sorteada; os ids das observações que a resposta pela memória e o recall de erros injetaram na sessão (só os ids, nunca o texto); com o custo por branch ligado (configuração da sua org, ou `KHALA_COST_BY_BRANCH=1`), também as mesmas contagens por branch do git, o nome dessas branches, quantos commits a sessão fez em cada uma e o endereço do pull request que abriu; com a quota inteligente ligada (prévia que a equipe do Khala liga para a org, ou `KHALA_SMART_QUOTA=1`), também as mesmas contagens por tipo de trabalho (planejar, construir, conferir, miúdo), quantas vezes o limite de uso parou a sessão e um código da conta do Claude que pagou. Nenhum nome ou e-mail de conta, nenhum prompt, nenhum código, nenhum caminho de arquivo, nenhuma mensagem de commit | Fim de um turno (no máximo uma vez a cada 10 minutos por sessão), compactação e fim da sessão | Ligado (`KHALA_SESSION_USAGE=0` desliga, no ambiente ou num `.env` que o plugin lê; o `.env` do projeto só é lido com `KHALA_PROJECT_ENV=1`) |
| Quota inteligente | Só quando um teto ou o modelo de um papel segura um pedido: o texto desse pedido (os primeiros 2.000 caracteres, com as credenciais que o plugin reconhece mascaradas), os ids do projeto e da sessão, o papel, o modelo, o teto e o gasto, um código da conta do Claude, uma impressão do pedido e a sua resposta, com o motivo que você escreveu. A política da org e o seu total do dia são só lidos | Um pedido é segurado, e você responde | Desligado (configuração da sua org; `KHALA_SMART_QUOTA=0` mantém desligado) |
| Observações destiladas | Título, subtítulo, texto, fatos, narrativa, tipo, um resumo de uma linha do pedido, os caminhos dos arquivos lidos e alterados e o id da sessão | Fim da sessão e compactação; com a captura em partes ligada, também durante a sessão (a cada 30.000 caracteres de conversa ou 15 minutos) | Ligado |
| Transcrição da sessão | As suas mensagens e as do assistente (até 48.000 caracteres) | Só quando a destilação local não roda ou falha (sem o CLI `claude`, sem assinatura, tempo esgotado, saída ilegível) ou quando a API recusa as observações destiladas. O servidor destila e guarda as observações | Ligado |
| Erro | A mensagem do erro, com segredos e dados pessoais comuns mascarados | Uma falha de ferramenta, na 1ª ocorrência na sessão | Desligado (configuração da sua org; `KHALA_ERROR_RECALL=1` liga) |
| Alertas da sessão | De um segredo: a regra, o nome do campo, o arquivo e a linha onde foi visto, com o valor mascarado. Do resto: a opção, um título, por que importa, o que fazer e a linha onde foi visto, mascarados pelas regras locais, e o arquivo. A linha vai inteira, até 300 caracteres, com a sua pasta pessoal como `~`: o que as regras não reconhecem nela vai como está. Nunca o valor; da sua vida pessoal, só a categoria. Com eles, os ids do projeto e da sessão | Quando a resposta de uma ferramenta traz um segredo e quando a sessão é destilada | Desligado (configuração da sua org; não é enviado se o seu compartilhamento estiver desligado) |
| Consulta de trechos | O texto do pedido | A cada pedido | Desligado (configuração da sua org; `KHALA_CONTEXT_ON_PROMPT=1` liga) |
| Barra da sessão | Nenhum dado; a chave vai no header de `/me` e `/ranking` | Saúde (`/health/ready`, sem chave), preferências (`/me`) e ranking (`/ranking`) | Ligado |
| MCP `khala` | Os argumentos que o modelo escrever (uma consulta, um id de projeto ou de desenvolvedor), com a chave do `/khala:login` | Quando o modelo chama uma ferramenta | Sob demanda |
| Ata de reunião | A ata que o seu `claude` escreveu de uma reunião pedida no console, e o id do pedido | Depois que você pede no console | Sob demanda (`KHALA_MEETING_MINUTES=0` desliga; perguntar se há um pedido, no máximo uma vez por minuto, manda só a sua chave) |
| `/khala:share` | O liga/desliga do compartilhamento (`PATCH /me`) | Quando você roda o comando | Sob demanda |
| `/khala:doc` | O arquivo original (.md, .markdown ou .pdf, até 20 MB), a leitura que a sua sessão fez dele (resumo e seções) e o nome do arquivo. Visíveis a todos com acesso ao projeto | Só depois do seu sim, quando você roda o comando ou a IA o inicia | Sob demanda |
| Identificação | O nome do repositório (ou `KHALA_PROJECT`) e o id da sessão do Claude Code | Em toda chamada | Ligado |
| Se a pasta tem Git | Só `"repo"` ou `"none"`, com as observações destiladas ou a transcrição. Nunca um caminho ou endereço; nada quando o nome do projeto vem de `KHALA_PROJECT` | Com as observações e a transcrição | Ligado |
| Endereço Git do repositório | `host/dono/nome` do repositório da sessão (não com `KHALA_PROJECT`) e dos que ela trabalhou, para dois repositórios de mesmo nome não dividirem a memória. Nunca o usuário, a senha, o token, a porta ou a query do endereço, nem um caminho da sua máquina | No máximo uma vez por dia por repositório | Ligado |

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

### Alertas da sessão

Desligados por padrão. Um admin da org liga e escolhe o que vigiar no console do Khala
(**Alertas → O que alertar**).

- **Um segredo no que a ferramenta responde** (senha, chave, endereço de banco): as regras rodam na
  sua máquina, você lê o aviso na hora e o modelo é orientado a abrir a próxima resposta com ele. Uma
  vez por sessão para cada arquivo e campo. Arquivos de teste e de exemplo ficam de fora.
- **O resto** (uma rota aberta, dados de um cliente, um segredo que alguém digitou): o modelo que
  destila a sessão procura, e o próximo início de sessão no projeto mostra a você uma vez. Uma sessão
  que não é destilada (menos de 2.000 caracteres de conversa, nenhum arquivo tocado, menos de 10
  comandos e chamadas MCP, nenhum erro de ferramenta repetido, nada registrado e pouco afirmado) não é olhada.
- **Quem fica sabendo.** Você e os admins da org, que recebem a classificação e o lugar, nunca o
  valor. Com o seu compartilhamento desligado, ou com os alertas da org desligados e
  `KHALA_SESSION_ALERTS=1` na sua máquina, só você. O plugin lê as duas configurações uma vez por
  dia: um alerta enviado nesse meio-tempo é descartado pelo servidor.
- O aviso da última sessão aparece mesmo com `KHALA_SESSION_CONTEXT=none`: ele não é memória.

> [!WARNING]
> As regras são **best-effort**: deixam passar formatos que não conhecem e podem apontar um valor
> inventado. Sessão sem aviso não prova que nada foi exposto.

### Projetos restritos

Um admin pode marcar um projeto como restrito no console: só o dono, os admins e a lista do
projeto leem e gravam nele. O início da sessão aprende o seu acesso ao projeto da sessão (`open`,
`member` ou `none`) e o guarda por conta em `~/.khala/projects/<projeto>/access.json`.

Sem acesso (`none`):

- a barra da sessão mostra `restrito · sem acesso: peça a um admin · nada desta sessão é guardado`;
- nada da sessão sai da máquina: nem captura, destilação, transcrição, relatório de uso, prompt,
  erro ou caminho de arquivo daquele projeto; observações sobre um repositório restrito tocado a
  partir de outro projeto são descartadas, nunca movidas para esse projeto. Só o endereço Git do
  repositório ainda vai, para a API dizer que projeto ele é;
- nada fica guardado localmente: a cópia do resumo e a fila de reenvio da sua conta no projeto
  são apagadas, e a sessão não recebe memória. A única exceção: um arquivo de fila separado como
  corrompido (`queue.json.corrupt-*`) que mistura a sua conta com outra conta que ainda tem acesso
  fica no disco, porque um arquivo corrompido não dá para dividir.

Um projeto **novo** que difere de um restrito só nas maiúsculas (a pasta `Loja`, o projeto restrito
`loja`) nasceria aberto ao time todo, então a API o recusa. O início da sessão avisa que nada será
gravado, e a sessão para de destilar e enviar. Se você tem acesso ao restrito, defina
`KHALA_PROJECT=loja` e abra uma sessão nova.

Com a API fora do ar, vale o último acesso guardado; sem nenhum, o projeto conta como aberto e a
API recusa a gravação (`404 PROJECT_RESTRICTED`), que o plugin passa a guardar como `none`. Um
início de sessão seguinte que informe acesso (ou venha sem o campo) libera o bloqueio.

## Estado local

O plugin guarda o seu estado em `~/.khala/` (diretório `0700`, arquivos `0600`):

| Caminho | O que guarda |
| --- | --- |
| `credentials` | A credencial da máquina (`KHALA_API_KEY` e `KHALA_URL`), gravada pelo `/khala:login` e pelo botão **conectar**. |
| `projects/<projeto>/digest.json` | O último resumo de início de sessão de cada projeto, mostrado por até 7 dias quando a API está fora do ar. |
| `projects/<projeto>/concepts.json` | Os conceitos que o projeto já usa, por conta, para o `/khala:doc`. Buscados de novo depois de 24 horas, usados por até 7 dias com a API fora do ar e apagados quando a conta perde o acesso ao projeto. |
| `projects/<projeto>/queue.json` | Até 200 envios que não chegaram à API, reenviados na próxima destilação pela mesma conta. Nunca guarda a chave nem a URL. |
| `projects/<projeto>/access.json` | O último acesso que a API informou para cada conta no projeto (`open`, `member` ou `none`), indexado por uma impressão digital da conta, nunca a chave. Mantém um projeto restrito bloqueado com a API fora do ar. Quando o projeto é esquecido para a sua conta, o resumo e as entradas de fila de contas sem entrada aqui (uma chave antiga, por exemplo) ou com acesso `none` também são apagados. |
| `projects/<projeto>/alerts.json` | O que a org pediu para a sua sessão vigiar no projeto, por conta, buscado de novo depois de 24 horas e usado por até 7 dias com a API fora do ar; e o que a última sessão expôs, até o próximo início mostrar (no máximo 7 dias). Mascarado, nunca o valor. Apagado quando a conta perde o acesso ao projeto. |
| `projects/<projeto>/work.json` | Onde parou o trabalho das últimas sessões (até 10, por 7 dias), por conta do Khala: veja [Continue de onde parou](#continue-de-onde-parou). Credenciais mascaradas. Nunca é enviado ao Khala. Apagado quando a conta perde o acesso ao projeto. |
| `bar/<sessão>.json` | O estado da barra da sessão (projeto, acertos da memória, tokens poupados). Sem segredo e sem texto seu; apagado depois de 7 dias. |
| `audit.log` | Uma linha por passo da captura (destilação local, envio, fallback no servidor), por envio do Prisma e por documento enviado ou comparado com `/khala:doc` e por alerta da sessão, com como terminou e por quê: sem transcrição, observação, nome de arquivo, conteúdo do documento, chave ou URL. Grava também antes do login, para a falta dele aparecer. Roda para `audit.log.1` em 256 KB. Leia com `/khala:audit`. |
| `repository-projects-<conta>.json` | O projeto de cada endereço Git que o plugin perguntou, buscado de novo após 24 horas e usado por até 30 dias com a API fora do ar. Depois de uma falha, espera 5 minutos para perguntar de novo. `<conta>` é uma impressão digital, nunca a chave. |
| `plugin-version.json` | A última versão do plugin publicada no GitHub, quando ela foi conferida (a cada 40 minutos) e quando o aviso apareceu pela última vez. Uma por máquina, nada sobre você. |
| `memory-settings.json` | As configurações de memória da sua org (quais hooks agem na sessão), buscadas no início da sessão e guardadas para a conta que as buscou. Sem segredo: uma impressão digital da conta, nunca a chave. |
| `meeting-minutes.json` | Quando o plugin perguntou por um pedido de ata pela última vez, se a sua org está com reuniões desligadas (pergunta de novo depois de 6 horas ou numa sessão nova) e as falhas do pedido atual, por conta. Nada da reunião. |
| `reading-prompt-<conta>.json` | As instruções com que o `/khala:doc` lê documentos. `<conta>` é uma impressão digital, nunca a chave. Mesmos prazos: 24 horas, até 7 dias com a API fora do ar. |
| `tmp/doc-reading-*/` | A leitura que o `/khala:doc` escreveu, com o projeto e um hash do arquivo de origem. Apagada depois de um envio aceito; se o envio falha ou você diz não, fica por até 7 dias. |
| `tmp/` | Espaço de rascunho privado para o estado por sessão. Arquivos com mais de uma semana são apagados quando uma sessão começa. |

Quando `~/.khala/tmp` não pode ser gravado (por exemplo, uma home somente leitura), os hooks usam
`<tmp do sistema>/khala-<uid>`, que só aceitam como um diretório de verdade e seu, nunca um link
simbólico.

## Configurar

> [!tip] A sua org decide quais hooks agem
> Um admin da org liga ou desliga o Prisma, a resposta pela memória, a memória a cada pedido, o
> recall de erros, o mapa do projeto, a captura em partes e o grupo de controle de memória para todo o time no console do Khala
> (**Organização → Configurações → Memória nas sessões**). O plugin lê isso a cada início de sessão. `KHALA_READ_GATE`,
> `KHALA_MEMORY_ANSWER`, `KHALA_CONTEXT_ON_PROMPT`, `KHALA_ERROR_RECALL`, `KHALA_PROJECT_MAP`,
> `KHALA_CAPTURE_PARTS` e `KHALA_MEMORY_CONTROL` definidas na sua máquina ainda vencem, para um teste local.

Nada é obrigatório além do login. O plugin lê estas variáveis do ambiente em que o Claude Code
roda. Os valores marcados com **sim** na última coluna também podem vir de um `.env` do projeto (só
com `KHALA_PROJECT_ENV=1` no ambiente), do `~/.khala/credentials` ou de um `.env` na raiz do plugin.

| Variável | Padrão | O que faz | De arquivo |
| --- | --- | --- | --- |
| `KHALA_API_KEY` | a chave do `/khala:login` | A sua chave de API. No ambiente, vence todas as outras fontes. | sim |
| `KHALA_URL` | `https://console.khala.p4f.app/api` | A base da API para hooks, login e `/khala:share`. Exporte antes do `/khala:login` para usar um servidor próprio. | sim, junto da chave no mesmo arquivo |
| `KHALA_PROJECT_ENV` | desligado | `1` ou `true` deixa o plugin ler `KHALA_*` do `.env` do projeto aberto. | não |
| `KHALA_PROJECT` | o nome do repositório | Força o projeto para onde vão as observações e de onde os hooks leem a memória (as ferramentas MCP buscam no projeto que o modelo indicar, senão em todo projeto a que você tem acesso). Por padrão: o nome do repositório do remote `origin` (quando outro repositório da org já tem esse nome, `nome@dono`, conforme a API responde), senão o nome da pasta raiz do git, senão o nome da pasta atual. O trabalho em outro repositório durante a sessão sempre vai para aquele repositório. | sim |
| `KHALA_LANG` | o locale do sistema | Idioma de tudo que o plugin mostra a você: `en`, `pt-BR` ou `es`. Veja [Idioma](#idioma). | sim |
| `KHALA_SESSION_CONTEXT` | `compact` | O que o início de sessão entrega ao modelo: `compact` (até 8 fatos recentes, no máximo 1.200 caracteres), `none` ou `full`. O `none` também tira o lembrete de perguntar sobre um documento. | sim |
| `KHALA_PROJECT_MAP` | configuração da sua org (desligado) | `1` acrescenta um mapa do projeto ao que o início da sessão entrega ao modelo: o que o repositório exporta, uma linha por pasta, lido dos arquivos rastreados na sua máquina. `0` ou `false` desliga, seja qual for a configuração da org; outro valor deixa a decisão com a org. | sim |
| `KHALA_PROJECT_MAP_CHARS` | `2000` | Tamanho do mapa do projeto, em caracteres (300 a 8.000). | sim |
| `KHALA_SUBAGENT_CONTEXT` | ligado | `0` para de entregar aos subagentes os fatos que a sessão recebeu (cada subagente paga por eles uma vez; com `KHALA_SESSION_CONTEXT=full`, a timeline inteira). | sim |
| `KHALA_START_CONTEXT` | ligado | Só no Terminal UI do Grok Build: `0` para de dar ao modelo os fatos do início da sessão com o primeiro resultado de ferramenta da sessão (o TUI os descarta no início da sessão). | sim |
| `KHALA_MEMORY_ANSWER` | o que a org definiu (ligado) | `0` ou `false` desliga a resposta pela memória a cada pedido, seja qual for a escolha da org; `1` ou `true` liga; outro valor deixa com a org. | sim |
| `KHALA_MEMORY_ANSWER_SHARP` | `0.78` | Nota a partir da qual o próprio fato é injetado. | sim |
| `KHALA_MEMORY_ANSWER_SPLIT` | igual ao sharp (faixa fechada) | Nota a partir da qual, abaixo do sharp, só um aviso para consultar o `search_memory` é injetado. | sim |
| `KHALA_MEMORY_ANSWER_TIMEOUT_MS` | `3000` | Tempo máximo da consulta à memória. | sim |
| `KHALA_CONTEXT_ON_PROMPT` | configuração da sua org (desligado) | `1` liga a busca de trechos a cada pedido e `0` desliga, seja qual for a configuração da org. | sim |
| `KHALA_CONTEXT_MIN_SCORE` | `0.85` | Relevância mínima de um trecho injetado (0 a 1). | sim |
| `KHALA_CONTEXT_MAX_SNIPPETS` | `4` | Máximo de trechos por pedido. | sim |
| `KHALA_CONTEXT_TIMEOUT_MS` | `3500` | Tempo máximo da busca de trechos. | sim |
| `KHALA_READ_GATE` | configuração da sua org (ligado) | `0` desliga o resumo no lugar da leitura de arquivo grande e `1` liga, seja qual for a configuração da org. | sim |
| `KHALA_READ_GATE_MIN_BYTES` | `32768` | Menor arquivo em que o Prisma age, em bytes. | sim |
| `KHALA_READ_GATE_SUBAGENTS` | desligado | `1` aplica o Prisma também aos subagentes (não medido). | sim |
| `KHALA_READ_GATE_TIMEOUT_MS` | `2000` | Tempo máximo da consulta do Prisma, no máximo `3000`: o hook tem 5 s ao todo, contando o envio da economia. | sim |
| `KHALA_READ_GATE_CONTROL` | configuração da sua org (desligado) | `1` liga o grupo de controle do Prisma: em cerca de uma sessão a cada dez o Prisma não nega, para medir o que ele economiza no custo real. `0` desliga, seja qual for a configuração da org. A sessão mantém o que decidiu na primeira leitura de arquivo grande ou no primeiro relato de uso. | sim |
| `KHALA_MEMORY_CONTROL` | configuração da sua org (ligado) | O grupo de controle de memória: em cerca de uma sessão a cada dez os hooks não dão memória ao modelo (nenhuma observação no início da sessão, nada a cada pedido, do recall de erros ou para subagentes), para o console medir o que a memória economiza de fato. Nada na barra da sessão diz em que grupo a sessão está. Ela não pede nada no início, então os botões **alertas** e **skills novas** do admin não aparecem nela. `0` ou `false` desliga, seja qual for a configuração da org; `1` ou `true` liga; outro valor deixa com a org. A sessão mantém o que decidiu no primeiro hook. | sim |
| `KHALA_COST_BY_BRANCH` | configuração da sua org (desligado) | `1` acrescenta ao relato de uso o uso separado por branch do git, os commits que a sessão fez em cada branch e o pull request que abriu: o nome das branches e esse endereço saem da máquina. `0` desliga, seja qual for a configuração da org. | sim |
| `KHALA_SMART_QUOTA` | configuração da sua org (desligado, prévia) | `1` pausa nos tetos da política da sua org, quando há uma, e acrescenta ao relato de uso o uso separado por tipo de trabalho e por conta do Claude, que vai como um código. O Khala só guarda para uma org na prévia. `0` desliga, seja qual for a configuração da org. | sim |
| `KHALA_ERROR_RECALL` | configuração da sua org (desligado) | `1` liga o recall de correções para erros repetidos e `0` desliga, seja qual for a configuração da org. | sim |
| `KHALA_SESSION_ALERTS` | configuração da sua org (desligado) | `1` liga os [alertas da sessão](#alertas-da-sessão) nesta máquina e `0` desliga, seja qual for a configuração da org. Com os da org desligados, `1` avisa só você. | sim |
| `KHALA_WORK_RESUME` | `1` | `0` deixa de guardar onde o trabalho parou e de oferecer a [retomada](#continue-de-onde-parou). | sim |
| `KHALA_MEETING_MINUTES` | `1` | `0` deixa de escrever a [ata de reunião](#ata-de-reunião-com-o-seu-claude-code) que você pede no console. | sim |
| `KHALA_ERROR_RECALL_SHARP` | `0.78` | Nota a partir da qual a correção é injetada. `KHALA_ERROR_RECALL_MIN_SCORE` é o nome antigo. | sim |
| `KHALA_ERROR_RECALL_SPLIT` | `0.71` | Nota a partir da qual, abaixo do sharp, só um aviso para consultar o MCP é injetado. | sim |
| `KHALA_ERROR_RECALL_TIMEOUT_MS` | `3000` | Tempo máximo da busca de correção. | sim |
| `KHALA_DISTILL_MODEL` | `haiku` | Alias de modelo que a destilação local passa ao `claude -p --model`. | sim |
| `KHALA_DISTILL_TIMEOUT_MS` | `45000` | Tempo máximo da destilação local; passado dele, a transcrição vai ao servidor. | sim |
| `KHALA_CAPTURE_PARTS` | configuração da sua org (desligado) | `1` destila a sessão em partes enquanto ela roda, no fim de cada turno, e não só na compactação e no fim. Cada destilação lê no máximo os últimos 48.000 caracteres que recebe, então um trecho longo entre duas delas perde o começo. `0` ou `false` desliga, seja qual for a configuração da org; outro valor deixa a decisão com a org. | sim |
| `KHALA_AGENT_CAPTURE` | ligado | Só nos outros agentes (Codex, Devin, Copilot, Grok Build, Antigravity, OpenClaw): `0` ou `false` para de mandar o transcript deles para `POST /observations/infer`, onde o servidor destila. Ligado por padrão e independente da captura em partes da org: sem `claude -p` ali, é a única captura. | sim |
| `KHALA_CAPTURE_PART_CHARS` | `30000` | Texto de conversa que forma uma parte (4.000 a 40.000). | sim |
| `KHALA_CAPTURE_PART_MINUTES` | `15` | Passados esses minutos, a parte vai com pelo menos 2.000 caracteres (1 a 120). | sim |
| `KHALA_IDLE_MINUTES` | vazio | Para um app que abre o agente a cada mensagem: o fim de cada resposta deixa de encerrar a sessão, e a conversa é lida inteira quando fica parada por esses minutos (1 a 120) ou quando uma parte está pronta. | sim |
| `KHALA_AUDIT` | ligado | `0` para de gravar o `~/.khala/audit.log`. | sim |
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
  O plugin só lê ajustes de arquivos quando a chave não vem do ambiente. A exceção é o
  `KHALA_LANG`, preferência de exibição: um arquivo o define sempre que o ambiente não define,
  venha a chave de onde vier. A barra de status o lê só da credencial da máquina
  (`~/.khala/credentials`).

### Idioma

O plugin escolhe o idioma pela primeira de `KHALA_LANG`, `LC_ALL`, `LC_MESSAGES` e `LANG` que
nomeia um idioma suportado. Um valor que começa com `pt` (`pt`, `pt-BR`, `pt_BR.UTF-8`) escolhe
português do Brasil; um que começa com `es` (`es`, `es_ES.UTF-8`, `es_MX.UTF-8`) escolhe espanhol;
um que começa com `en` escolhe inglês. `C`, `POSIX` e outros idiomas são
ignorados. Sem nenhum, o plugin fala inglês. O que o modelo lê é sempre em inglês.

```bash
export KHALA_LANG=pt-BR
```

### De onde vem a credencial

O plugin usa a primeira fonte que tem chave. Uma chave só vai para a URL da sua própria fonte: o
plugin nunca junta a chave de um lugar com a `KHALA_URL` de outro (`hooks/env-fallback.js`). As
ferramentas MCP são a exceção: falam só com produção, com a chave do `/khala:login` quando esse login
é de produção.

| Ordem | Fonte | URL para onde a chave vai |
| --- | --- | --- |
| 1 | `KHALA_API_KEY` no ambiente | A `KHALA_URL` do ambiente, senão o padrão |
| 2 | O `.env` do projeto aberto, **só com `KHALA_PROJECT_ENV=1` no ambiente** | A `KHALA_URL` desse arquivo, senão o padrão |
| 3 | `~/.khala/credentials`, a credencial da máquina gravada pelo `/khala:login` | A `KHALA_URL` desse arquivo, senão o padrão |
| 4 | Um `.env` na raiz do plugin (só em checkout de desenvolvimento do plugin) | A `KHALA_URL` desse arquivo, senão o padrão |

Um placeholder `${...}` que o Claude Code não substituiu conta como ausente em todos os degraus.

> [!CAUTION]
> **Uma chave no seu ambiente vai para a `KHALA_URL` do seu ambiente, e um repositório pode
> definir essa variável.** O Claude Code junta o bloco `env` do `.claude/settings.json` de um
> projeto ao ambiente dos hooks. Se você faz `export KHALA_API_KEY` no shell e abre um repositório
> clonado cujo settings define `KHALA_URL`, a sua chave, os seus pedidos e as
> suas sessões vão para o servidor que esse repositório escolheu. O mesmo bloco `env` também pode
> ligar o `KHALA_PROJECT_ENV` e escolher o servidor com que o `/khala:login` fala.
>
> - Prefira o `/khala:login` (a credencial da máquina) a exportar `KHALA_API_KEY`: uma chave da
>   credencial da máquina só vai para a URL gravada junto dela.
> - Antes de confiar numa pasta, leia o bloco `env` do `.claude/settings.json` dela.
> - Só ligue o `KHALA_PROJECT_ENV` em repositórios que você controla.

## Problemas comuns

Comece pelo `/khala debug`: uma linha com a versão do plugin, de onde veio a chave (nunca a chave),
contexto, cache e o último recomeço.

| Sintoma | Causa | Solução |
| --- | --- | --- |
| A barra mostra **khala · não conectado** | Não há chave na máquina. | Rode `/khala:login`, ou aperte **conectar**. As sessões abertas conectam em até 15 segundos. |
| O `/mcp` mostra o `khala` como **Failed to connect** | Sem login, chave revogada, login em outro servidor que não o de produção, ou sessão aberta antes do login. | Rode `/khala:login` se precisar, depois reconecte o `khala` em `/mcp` ou abra uma sessão nova. |
| A instalação abre uma tela **Configure khala** | Você está instalando a 0.7.2 ou anterior. | Deixe os campos vazios e salve, depois rode `/plugin update khala@khala`. |
| A barra mostra **atualizar** com uma versão | Há uma versão nova do plugin. | Clique. No terminal a sessão passa sozinha para a versão nova; no app desktop e nos editores, digite `/reload-plugins` depois ou abra uma sessão nova. |
| O `/plugin update` diz que atualizou, mas nada mudou | O plugin carrega quando a sessão começa. | Reinicie o Claude Code, ou rode `/reload-plugins`. |
| Nenhum resumo no início da sessão | Compartilhamento desligado (`/khala:share`), chave revogada ou sem acesso ao projeto. Com a API fora do ar, o último resumo aparece por até 7 dias. | Rode `/khala:share` para conferir o compartilhamento, depois confira a chave no console em **Chaves de API** (`/api-keys`) e o seu acesso ao projeto. |
| As sessões terminam mas nada novo aparece no Khala | A destilação local falhou (limite de uso, `claude` não encontrado, timeout), o envio foi recusado, ou a sessão não tinha nada que valesse guardar. | Rode `/khala:audit`: cada linha diz em que passo a captura parou e por quê. |
| `zsh: no such file or directory: /plugin` | O `/plugin …` foi digitado no shell. | Digite no Claude Code. No shell, use `claude plugin update khala@khala`. |

## Usar no Codex

A mesma memória funciona no [OpenAI Codex](https://learn.chatgpt.com/docs/hooks) (CLI, extensão de
IDE e app desktop). O Codex roda os hooks do Khala pelo `hooks/agent-hook.js --agent codex`, que
traduz os eventos do Codex para os que os hooks já entendem. Você precisa do Node.js 20 ou mais
novo na máquina.

**1. Instale os hooks.** Escolha um dos dois jeitos, não os dois (os hooks rodariam duas vezes).

- **Como plugin do Codex** (app desktop; o codex-cli 0.144.6 também o carregou):

  ```bash
  codex plugin marketplace add protonss4fun/khala-plugin
  codex plugin add khala@khala
  ```

- **Como hooks seus** (CLI): clone o plugin e escreva o `~/.codex/hooks.json` a partir do
  `.codex-plugin/hooks.json`. O comando substitui o arquivo; se você já tem um, junte as entradas
  de `hooks` à mão.

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
  mkdir -p ~/.codex
  sed "s#\${PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/.codex-plugin/hooks.json > ~/.codex/hooks.json
  ```

Depois abra `/hooks` no Codex e confie nos hooks do Khala: o Codex pula um hook até você revisá-lo.

**2. Entre.** O Codex não tem comandos de plugin, então rode o device flow num terminal. A chave vai
para o mesmo `~/.khala/credentials`: se você já entrou pelo Claude Code, pule este passo.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Adicione o servidor MCP** ao `~/.codex/config.toml`. O helper de headers manda a chave do
passo 2:

```toml
[mcp_servers.khala]
url = "https://console.khala.p4f.app/api/mcp"
http_headers_helper = 'node "$HOME/khala-plugin/hooks/mcp-headers.js" --agent codex'
```

O `http_headers_helper` precisa de uma versão do Codex que o tenha (o codex-cli 0.144.6 o ignora).
Numa versão assim, leia a chave de uma variável de ambiente que você exporta antes de abrir o Codex:

```toml
[mcp_servers.khala]
url = "https://console.khala.p4f.app/api/mcp"
bearer_token_env_var = "KHALA_API_KEY"
```

### O que funciona no Codex

| Peça | Evento do Codex | No Codex |
| --- | --- | --- |
| Memória no início da sessão | `SessionStart` | Sim. O modelo recebe os mesmos fatos. O seu resumo não aparece: o Codex mostra o `systemMessage` de um hook como aviso. |
| Contexto dos subagentes | `SubagentStart` | Sim. |
| Resposta da memória, trechos por prompt | `UserPromptSubmit` | Sim. |
| Prism | `PreToolUse` (`Bash`) | Sim. O Codex lê arquivos pelo shell (`cat`, `sed`...), que o Prism já cobre. |
| Lembrança de erro | `PostToolUse` (`Bash`) | Em parte. O Codex não passa ao hook o código de saída do comando, então só a falha impressa por um build ou teste com pipe (`npm test 2>&1 \| tail`) é lembrada. Desligada por padrão (`KHALA_ERROR_RECALL=1`). |
| Alertas da sessão | `PostToolUse` (`Bash`, MCP) | Sim, para um segredo no que a ferramenta responde. O resto é procurado no servidor, na conversa que a captura envia, e você lê no próximo início de sessão. Desligados por padrão (configuração da sua org). |
| Captura | `Stop`, `PreCompact`, `SessionEnd` | Sim, no servidor. Não há destilação local (`claude -p`): o hook manda as suas mensagens e as respostas do agente, lidas do arquivo de rollout da sessão, para a inferência do servidor, em partes de 30.000 caracteres ou depois de 15 minutos, e o que sobrar no fim. O Codex diz que o formato desse arquivo não é estável. |
| Uso da sessão | `PostModelRequest`, depois `Stop`, `PreCompact`, `SessionEnd` | Sim, numa versão do Codex que manda o `PostModelRequest` (o codex-cli 0.144.6 não manda). O console conta os tokens dos modelos da OpenAI, mas não tem preço para eles. |
| Respostas do MCP frescas | nenhum | Não. O Codex falha um hook que reescreve a resposta de um MCP, e a outra saída dele (`decision: "block"`) troca a resposta pela mensagem do hook, então o modelo leria um bloqueio no lugar dos fatos. As respostas do MCP chegam como o servidor mandou. |
| Acompanhamento do Prism, grupo de controle, custo por branch | nenhum | Não. Eles leem o transcript do Claude Code. |
| Barra da sessão, comandos `/khala:*` | nenhum | Não. São recursos do Claude Code; entre com o script acima. |

No Codex a captura sempre passa pelo servidor: a conversa sai da máquina (até 40.000 caracteres por
parte), como na linha "Transcrição da sessão" de [O que sai da sua máquina](#o-que-sai-da-sua-máquina).
Sem credencial, todo hook do Codex fica mudo, como no Claude Code.

## Usar no Devin

A mesma memória funciona no [Devin CLI](https://docs.devin.ai/cli/extensibility/hooks/overview) e
no Devin Desktop (o antigo Windsurf), cujo agente local usa o mesmo harness do CLI. O Devin roda os
hooks do Khala pelo `hooks/agent-hook.js --agent devin`, que traduz os eventos e os nomes de
ferramenta do Devin (`read`, `exec`) para os que os hooks já entendem. Você precisa do Node.js 20 ou
mais novo na máquina. A configuração abaixo foi testada com o Devin CLI 3000.16.16, no `devin -p` e
pelo `devin acp`, o protocolo que o agente local do Devin Desktop usa; a captura, com o Devin Desktop
3.18.2; o plugin, com o Devin CLI 3000.18.2.

**1. Instale o plugin.**

```bash
devin plugins install protonss4fun/khala-plugin
```

O plugin traz só os hooks do `hooks/agents/devin.hooks.v1.json` (o manifest dele,
`.devin-plugin/plugin.json`, carrega só esses, nunca o `hooks/hooks.json` do Claude Code), o servidor
MCP `khala` e a skill `/khala:documentation`, no CLI e no Devin Desktop. O Devin o registra nos seus
plugins pessoais; com `--local`, ele fica só nesta máquina. `devin plugins update khala` traz uma
versão nova, e `devin plugins info khala` lista o que ele roda.

**Sem o plugin** (o plugin não foi testado no Windows; ou para rodar os hooks de um clone seu), ponha os hooks do
`hooks/agents/devin.hooks.v1.json` na chave `hooks` da sua config de usuário,
`~/.config/devin/config.json`: eles rodam em todo projeto, e nenhum arquivo com o caminho da sua
máquina vai para um commit. O comando mantém o resto do arquivo e substitui a chave `hooks`: se você
já tem hooks seus ali, junte à mão.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node -e '
const fs = require("fs"), path = require("path"), os = require("os");
const root = path.join(os.homedir(), "khala-plugin");
const file = path.join(os.homedir(), ".config", "devin", "config.json");
const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks/agents/devin.hooks.v1.json"), "utf8").split("${PLUGIN_ROOT}").join(root));
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({ ...config, hooks }, null, 2) + "\n");'
```

No Windows, edite o arquivo à mão e troque `${PLUGIN_ROOT}` pela pasta do clone. Use um caminho só: o
plugin, a config de usuário ou o `.devin/hooks.v1.json` de um projeto. Com dois deles, cada hook roda
duas vezes. O Devin também carrega, por padrão, hooks dos arquivos de configuração do Claude Code
(`~/.claude/settings.json`, `.claude/settings.json`); se você copiou hooks do Khala para um deles,
ponha `"read_config_from": { "claude": false }` na mesma config para que não rodem também no Devin.

**Para trocar a config de usuário pelo plugin:** apague a chave `hooks` do `~/.config/devin/config.json`
e remova o servidor que você adicionou à mão, para sobrar só o `khala` do plugin:

```bash
devin mcp remove --scope user khala
```

**2. Entre.** O plugin não tem comando de login no Devin, então rode o device flow de um clone deste
repositório (pule o clone se você já tem um). A chave vai para o mesmo `~/.khala/credentials`: se você
já entrou pelo Claude Code, pelo Codex ou pelo Copilot, pule este passo.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
```

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Entre no servidor MCP.** O servidor MCP do Khala aceita OAuth, que o Devin suporta. O plugin já
traz o servidor `khala`: entre uma vez. O Devin abre o Khala no navegador, se registra e guarda o
token, então nenhuma chave vai para arquivo algum.

```bash
devin mcp login khala
```

Sem o plugin, adicione o servidor antes, sem chave:

```bash
devin mcp add --transport http --scope user khala https://console.khala.p4f.app/api/mcp
devin mcp login khala
```

Se preferir a chave, o Devin expande `${env:VAR}` nos headers de um servidor MCP quando conecta, e a
config guarda só o nome da variável. Exporte a chave onde você abre o Devin (os hooks também a leem):

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
devin mcp add --transport http --scope user --header 'Authorization: Bearer ${env:KHALA_API_KEY}' \
  khala https://console.khala.p4f.app/api/mcp
```

Uma variável que não existe vira um header vazio, e o servidor responde 401. Nunca escreva a própria
chave numa config de MCP, muito menos no `.devin/mcp_config.json` do projeto, que vai para o commit.
Chame o servidor de `khala`: a checagem de frescor abaixo só age nas ferramentas `mcp__khala__*`.

### O que funciona no Devin

| Peça | Evento do Devin | No Devin |
| --- | --- | --- |
| Memória no início da sessão | `SessionStart` | Sim. O modelo recebe os mesmos fatos. O seu resumo não aparece: o Devin não mostra `systemMessage`. |
| Contexto dos subagentes | nenhum | Não. O Devin não tem evento de subagente: ele pula o `SubagentStart` como não suportado. |
| Resposta da memória, trechos por prompt | `UserPromptSubmit` | Sim. |
| Prism | `PreToolUse` (`read`, `exec`, `shell_command`) | Sim. O shell (`cat`, `sed`...) e o `read` (`file_path`; um trecho com `offset`/`limit` passa) são cobertos como no Claude Code; a negação sai como `decision: "block"`, e o modelo lê o mapa do arquivo. Um subagente dispara os hooks na sessão do pai, então o Prism age também nos subagentes (no Claude Code, só com `KHALA_READ_GATE_SUBAGENTS=1`). |
| Lembrança de erro | `PostToolUse` (`exec`, `shell_command`) | Sim, para o shell. O Devin informa um comando que sai com código diferente de zero como sucesso, com a saída terminando em `Exit code: <n>`: o hook o lembra por essa saída, e também a falha impressa por um build ou teste com pipe (`npm test 2>&1 \| tail`). Desligada por padrão (`KHALA_ERROR_RECALL=1`). |
| Alertas da sessão | `PostToolUse` (`read`, `exec`, `shell_command`, MCP) | Sim, para um segredo no que a ferramenta responde. O resto é procurado no servidor, na conversa que a captura envia, e você lê no próximo início de sessão. Desligados por padrão (configuração da sua org). |
| Respostas do MCP frescas | `PostToolUse` (`mcp__khala__search_memory`, `mcp__khala__get_context`) | Sim, pelo `updatedToolOutput`. O Devin corta a resposta de uma ferramenta em cerca de 10.000 caracteres e aponta um arquivo com ela inteira: o hook lê esse arquivo, tira os fatos vencidos e põe o aviso no começo, já que o Devin corta a resposta nova no mesmo tamanho (desta vez sem arquivo). |
| Captura | `Stop`, `PreCompact`, `SessionEnd` | Sim, no servidor. O Devin não passa transcript aos hooks, então o hook lê a sessão do banco do próprio Devin, `~/.local/share/devin/cli/sessions.db` (`DEVIN_SESSIONS_DIR` ou `XDG_DATA_HOME` o mudam de lugar), só para leitura, pelo `node:sqlite` do Node ou, num Node mais antigo, pelo `sqlite3` do sistema. Só vai o que você digitou e as respostas em texto do agente na cadeia principal da conversa: nada do prompt de sistema, da saída de ferramentas, de uma tentativa abandonada nem dos turnos de um subagente. Elas são copiadas para `~/.khala/tmp/khala-devin-chat-<sessão>.jsonl` (0600, apagado depois de uma semana; os ids das mensagens já enviadas ficam 90 dias em `devin-sent-<sessão>.json`, e uma sessão retomada depois envia só o que é novo) e cada uma é enviada uma vez de lá para a inferência do servidor, em partes de 30.000 caracteres ou depois de 15 minutos, e o que sobrar numa compactação ou no fim da sessão. O formato do banco é do Devin e não é documentado: um banco com esquema fora de 14 a 21, ou sem uma coluna que o hook lê, não é lido, e a trilha de auditoria diz `unknown schema`. Sessões ocultas e sessões na nuvem não são capturadas. No Devin Desktop, fechar a aba da sessão não a encerra (o `SessionEnd` só dispara quando você sai do app), então uma sessão parada por 10 minutos envia o que falta: um worker da captura por sessão fica vigiando, e um turno ainda rodando o segura até o fim (até uma hora). |
| Uso da sessão | nenhum | Não. Os hooks não recebem contagem de tokens; o Devin as guarda nesse mesmo banco. |
| Acompanhamento do Prism, grupo de controle, custo por branch | nenhum | Não. Eles leem o transcript do Claude Code. |
| Barra da sessão, comandos `/khala:*` | nenhum | Não. São recursos do Claude Code; entre com o script acima. |

No Devin a captura sempre passa pelo servidor: a conversa sai da máquina (até 40.000 caracteres
por parte), como na linha "Transcrição da sessão" de
[O que sai da sua máquina](#o-que-sai-da-sua-máquina). Hooks instalados antes da 0.26.0 não têm a
captura: rode o passo 1 de novo. `KHALA_AGENT_CAPTURE=0` a desliga. Sem credencial, todo hook do
Devin fica mudo, como no Claude Code.

## Usar no GitHub Copilot

A mesma memória funciona no [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference)
e no [VS Code](https://code.visualstudio.com/docs/copilot/customization/hooks), que rodam o mesmo
harness de agente e leem os mesmos arquivos de hooks. O Copilot roda os hooks do Khala pelo
`hooks/agent-hook.js --agent copilot`, que traduz os eventos e as respostas do Copilot para os que
os hooks já entendem. Você precisa do Node.js 20 ou mais novo na máquina. A configuração abaixo
segue a documentação do Copilot e foi testada no Copilot CLI 1.0.123 e no VS Code 1.149 (agente Copilot).

**1. Instale os hooks.** Clone o plugin e escreva o `~/.copilot/hooks/khala.json` a partir do
`hooks/agents/copilot.hooks.json` (`$COPILOT_HOME/hooks/` se você define `COPILOT_HOME`). O Copilot
CLI e o VS Code leem essa pasta.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
mkdir -p ~/.copilot/hooks
sed "s#\${PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/hooks/agents/copilot.hooks.json > ~/.copilot/hooks/khala.json
```

No Windows, copie o arquivo e troque `${PLUGIN_ROOT}` pela pasta do clone à mão. Não ponha o mesmo
arquivo também no `.github/hooks/` de um repositório: os hooks rodariam duas vezes, e o arquivo
levaria o caminho da sua máquina para o commit.

O template usa os eventos PascalCase do Copilot (`SessionStart`, `PreToolUse`...): com eles o
Copilot manda os campos em snake_case e os nomes de ferramenta do Claude Code (`Bash`, `Read`) que
os hooks já leem. O `subagentStart` não tem nome PascalCase, então fica em camelCase.

Não instale este repositório com `copilot plugin install`, nem como agent plugin no VS Code. Este
repositório não tem manifesto do Copilot: o Copilot CLI leria o `.claude-plugin/plugin.json` do
Claude Code e o `hooks/hooks.json` padrão, que é o do Claude Code (o formato dele, sem
`version: 1`, com `${CLAUDE_PLUGIN_ROOT}`). O Copilot não documenta o que faz com esse arquivo; se
rodasse esses hooks, eles responderiam no `hookSpecificOutput` do Claude Code, que o Copilot também
não documenta, e a captura chamaria o `claude -p` sobre um transcript em outro formato. O servidor
MCP do manifesto manda a chave por um `headersHelper`, que o Copilot não suporta, e os comandos
`/khala:*` não estão declarados nele. Um manifesto próprio do Copilot não resolveria: o Copilot não
diz se o campo `hooks` do manifesto substitui o `hooks/hooks.json` padrão, então ainda poderia
carregar os hooks do Claude Code.

**2. Entre.** O Copilot não tem comandos do Khala, então rode o device flow num terminal. A chave
vai para o mesmo `~/.khala/credentials`: se você já entrou pelo Claude Code, pelo Codex ou pelo
Devin, pule este passo.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Adicione o servidor MCP.** O servidor MCP do Khala aceita OAuth: adicione o servidor sem
chave e entre uma vez pelo navegador. O Khala guarda a autorização por conexão, revogável no
console (veja [Revogar acesso](#revogar-acesso)), e nenhuma chave vai para o config do MCP. Os hooks
continuam usando a chave do passo 2. No Copilot CLI:

```bash
copilot mcp add --transport http khala https://console.khala.p4f.app/api/mcp
```

Depois, numa sessão do Copilot CLI, rode `/mcp auth khala` e aprove no navegador. A página de MCP
do Copilot ainda não descreve o login: o comando `/mcp auth` vem do changelog dele (1.0.116). No
VS Code, rode **MCP: Add Server**, escolha HTTP, cole a mesma URL e dê o nome `khala`: o VS Code
abre o Khala no navegador na primeira conexão. Mantenha o nome `khala`, de que o hook de respostas
frescas abaixo depende. Ainda não testado com o Khala em nenhum dos dois.

Se preferir a chave, ela vai no header `Authorization`, lida de uma variável de ambiente.
Exporte-a onde você abre o Copilot ou o VS Code (os hooks também a leem, e é a mesma chave):

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

Depois adicione o servidor ao `~/.copilot/mcp-config.json`, que o Copilot CLI e o VS Code leem
(junte à mão se o arquivo já tem servidores):

```json
{
  "mcpServers": {
    "khala": {
      "type": "http",
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer ${KHALA_API_KEY}" },
      "tools": ["*"]
    }
  }
}
```

O Copilot expande `${KHALA_API_KEY}` ao conectar, então o arquivo guarda só o nome da variável; o
mesmo bloco pode ir no `.mcp.json` ou no `.github/mcp.json` de um projeto. Nunca escreva a chave em
si em nenhum desses arquivos. No VS Code você pode usar o `.vscode/mcp.json` do próprio editor, que
pede a chave uma vez e a guarda no armazenamento de segredos do editor (o Copilot CLI não lê esse
arquivo, e a documentação do VS Code chama esse formato de antigo):

```json
{
  "inputs": [{ "type": "promptString", "id": "khala-key", "description": "Khala API key (p4f_live_...)", "password": true }],
  "servers": {
    "khala": {
      "type": "http",
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer ${input:khala-key}" }
    }
  }
}
```

Depois de rotacionar ou revogar a chave, entre de novo e exporte a nova.

### O que funciona no GitHub Copilot

| Peça | Evento do Copilot | No Copilot CLI e no VS Code |
| --- | --- | --- |
| Memória no início da sessão | `SessionStart` | Sim. O modelo recebe os mesmos fatos. O seu resumo não aparece: o Copilot só aproveita o `additionalContext` desse evento. |
| Contexto dos subagentes | `subagentStart` | Sim. |
| Resposta da memória, trechos por prompt | `UserPromptSubmit` | Sim. A documentação do Copilot diz que a resposta de um arquivo de hooks é descartada aqui, mas o CLI e o VS Code põem o `additionalContext` plano no fim da sua mensagem, onde o modelo o lê. O prompt de um subagente, que o Copilot manda pelo mesmo evento, não recebe nada. |
| Prism | `PreToolUse` (`Bash`, `Read`) | Sim. O shell (`bash` e PowerShell, ambos `Bash` para o Copilot) e a ferramenta `view` (`path`) são cobertos como no Claude Code, e a negação sai como `permissionDecision: "deny"`. Um `view` com `forceReadLargeFiles`, que o modelo acrescenta depois que o Copilot recusa um arquivo grande, é leitura inteira; um `view` com `view_range` é um trecho e passa. |
| Lembrança de erro | `PostToolUseFailure`, `PostToolUse` (shell) | Sim. Uma chamada que falhou é lembrada pelo `error`. O Copilot dá todo comando de shell como sucesso, então o hook lê o código de saída que o Copilot põe no fim da saída (`<shellId: N completed with exit code X>`): qualquer código diferente de 0 é falha. Desligado por padrão (`KHALA_ERROR_RECALL=1`). |
| Alertas da sessão | `PostToolUse`, `PostToolUseFailure` (shell, `view`, MCP) | Sim, para um segredo no que a ferramenta responde. O resto é procurado no servidor, na conversa que a captura envia, e você lê no próximo início de sessão. Desligados por padrão (configuração da sua org). |
| Respostas do MCP frescas | `PostToolUse` (`khala-search_memory`, `khala-get_context`) | Sim, até 20 KB. O Copilot nomeia as ferramentas de um servidor como `<servidor>-<ferramenta>`, então o servidor precisa se chamar `khala` onde quer que você o adicione; o hook reescreve a resposta com `modifiedResult`. Uma resposta acima de 20 KB o Copilot salva num arquivo e entrega ao hook só um aviso, então ela chega como o servidor mandou. |
| Captura | `Stop`, `PreCompact`, `SessionEnd` | Sim, no servidor. O hook manda as suas mensagens e as respostas do agente, lidas do `events.jsonl` da sessão (`user.message`, `assistant.message`), para a inferência do servidor, em partes de 30.000 caracteres ou depois de 15 minutos, e o que sobrar numa compactação ou no fim da sessão. O `SessionEnd` não traz o caminho do transcript, então o hook pega o arquivo em `$COPILOT_HOME/session-state/<sessão>/` (`~/.copilot` sem `COPILOT_HOME`). Os turnos de um subagente, que o Copilot grava no mesmo arquivo, ficam de fora, e o `Stop` dele não captura nada. |
| Uso da sessão | `Stop`, `PreCompact`, `SessionEnd` | Sim. O hook lê o uso de cada requisição (`session.usage_record`) do `events.jsonl` e manda os totais da sessão por dia e modelo. O Copilot dá a escrita de cache num número só, contado como escrita de 5 minutos. |
| Acompanhamento do Prism, grupo de controle, custo por branch | nenhum | Não. Eles leem o transcript do Claude Code. |
| Barra da sessão, comandos `/khala:*` | nenhum | Não. São recursos do Claude Code; entre com o script acima. |

No Copilot a captura sempre passa pelo servidor: a conversa sai da máquina (até 40.000 caracteres
por parte), como na linha "Transcrição da sessão" de
[O que sai da sua máquina](#o-que-sai-da-sua-máquina). Sem credencial, todo hook do Copilot fica
mudo, como no Claude Code.

## Usar no Grok Build

O Cursor virou [Grok Build](https://docs.grok.com/build) em 30/11/2026. Ele tem duas superfícies, e
o Khala chega a cada uma por um adaptador próprio:

- **Terminal UI** (`grok`): o Grok roda plugins do Claude Code, mas entrega aos hooks dele os
  próprios nomes de ferramenta e formatos, e descarta o contexto de alguns eventos. O manifesto
  `.grok-plugin/` do plugin, que o TUI lê no lugar do `.claude-plugin/`, roda os hooks por
  `hooks/agent-hook.js --agent grok-tui`, que os traduz. Testado em execuções reais do `grok -p`
  (grok 2.0.15).
- **Agents Window** (o antigo app do Cursor, que ainda lê `.cursor/`): o Grok roda os hooks do Khala
  por `hooks/agent-hook.js --agent grok`, que traduz os eventos, os nomes de ferramenta e as
  respostas dele. Segue a documentação do Grok Build e ainda não foi testado no app.

Você precisa do Node.js 20 ou mais novo na máquina.

### Terminal UI

**1. Instale o plugin.** Se o Claude Code já tem o Khala 0.8.3 ou mais novo, pule este passo: o TUI
carrega os plugins que o Claude Code instalou, na versão que o Claude Code lista, e lê ali o
manifesto `.grok-plugin/` do Khala. Senão, instale no Grok, pelo GitHub ou por um clone:

```bash
grok plugin install protonss4fun/khala-plugin --trust
```

`/plugins` (ou `grok inspect`) deve mostrar um único `khala`, com os hooks de
`.grok-plugin/hooks.json`. Não copie os hooks do Khala para `~/.claude/settings.json`,
`~/.grok/hooks/` nem para um `.cursor/hooks.json`: o TUI lê esses arquivos também, e cada hook
rodaria duas vezes.

**2. Entre.** O TUI não tem comandos do Khala, então rode o device flow num terminal. A chave vai
para o mesmo `~/.khala/credentials`: se você já entrou pelo Claude Code ou por outro agente, pule
este passo.

```bash
node ~/khala-plugin/scripts/device-login.js
```

(Qualquer cópia do plugin tem o script: com o plugin instalado pelo Grok, ele fica em
`~/.grok/installed-plugins/`.)

**3. Servidor MCP.** Ele vem com o plugin. O `headersHelper` dele manda a chave do
`~/.khala/credentials`, então as ferramentas MCP funcionam logo depois do passo 2. Sem chave, ele
não manda nada, e o Grok recorre ao OAuth do Khala: `grok mcp doctor khala` mostra então o login que
o servidor pede, e você entra uma vez no navegador; o Grok guarda o token em
`~/.grok/mcp_credentials.json`, e nenhuma chave é gravada em arquivo.

```bash
grok mcp login khala
```

Sob uma política MCP da organização o Grok não roda nenhum `headersHelper`, e aí o login OAuth é o
caminho.

#### O que funciona no Terminal UI

| Peça | Evento do TUI | No TUI |
| --- | --- | --- |
| Memória no início da sessão | `SessionStart`, depois o primeiro `PostToolUse` | Sim, com um passo de atraso. O TUI mostra a você o resumo do início da sessão, mas não dá ao modelo nada do contexto de um hook `SessionStart`, então o mesmo texto chega ao modelo com o primeiro resultado de ferramenta da sessão, e de novo depois de uma compactação ou quando você reabre a sessão. Depois de entregue, um teste de arquivo no comando do hook evita iniciar o Node. `KHALA_START_CONTEXT=0` desliga. |
| Contexto dos subagentes | nenhum | Não. O `SubagentStart` do TUI não aceita contexto. |
| Resposta da memória, trechos por prompt | nenhum | Não. O TUI descarta o que um hook `UserPromptSubmit` diz, então esses hooks não estão ligados: só custariam uma requisição por prompt. |
| Prism | `PostToolUse` (`read_file`, `run_terminal_command`) | Sim, depois da leitura. O TUI corta o motivo de uma negação em 256 caracteres, o que perderia o mapa, então o Prism deixa passar a leitura inteira de um arquivo grande e troca o que o modelo lê pela memória e pelo mapa (`updatedToolOutput`). As regras são as do Claude Code: um trecho (`offset`/`limit`) passa, e repetir a leitura passa. No terminal a saída só é trocada quando todo comando da linha só lê (`wc -l big.js && cat big.js`) e a linha deu certo; as leituras de um subagente passam. |
| Lembrança de erro | `PostToolUse` (`run_terminal_command`) | Sim. O TUI reporta um comando que sai com código diferente de zero como uma chamada concluída com `exit_code`: o hook lembra pela saída que o modelo leu, e também a falha impressa por um build ou teste com pipe (`npm test 2>&1 \| tail`). Desligada por padrão (`KHALA_ERROR_RECALL=1`). |
| Alertas da sessão | `PostToolUse` (`read_file`, `run_terminal_command`, MCP) | Sim, para um segredo no que a ferramenta responde. O resto é procurado no servidor, na conversa que a captura envia, e você lê no próximo início de sessão. Desligados por padrão (configuração da sua org). |
| Respostas do MCP frescas | `PostToolUse` (`khala__search_memory`, `khala__get_context`) | Sim. Os fatos velhos saem da resposta pelo `updatedToolOutput`. |
| Captura | `Stop`, `PreCompact`, `SessionEnd` | Sim, no servidor. O hook manda as suas mensagens e as respostas do agente, lidas do transcript, para a inferência do servidor, em partes de 30.000 caracteres ou depois de 15 minutos, e o que sobrar no fim. |
| Uso da sessão | `Stop`, `PreCompact`, `SessionEnd` | Sim. Os hooks não recebem contagem de tokens, então um worker lê o uso de cada turno em `agent-host/sessions/<session>/usage.json`. O Grok não documenta esse arquivo; `grok usage <session>` mostra os mesmos números. |
| Acompanhamento do Prism, grupo de controle, custo por branch | nenhum | Não. Eles leem o transcript do Claude Code. |
| Barra da sessão, comandos `/khala:*` | nenhum | Não. São recursos do Claude Code; entre com o script acima. |

No TUI a captura sempre passa pelo servidor: a conversa sai da máquina (até 40.000 caracteres por
parte), como na linha "Transcrição da sessão" de
[O que sai da sua máquina](#o-que-sai-da-sua-máquina). Sem credencial, todo hook fica mudo, como no
Claude Code.

### Agents Window

**1. Instale os hooks.** Escolha um dos dois jeitos, não os dois (os hooks rodariam duas vezes).

- **Como plugin local.** Clone o repositório direto na pasta de plugins locais (um symlink só
  carrega se o destino estiver dentro dessa pasta), depois reinicie o Grok Build ou rode
  **Developer: Reload Window** e confira os hooks em **Customize**:

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/.cursor/plugins/local/khala
  ```

  O manifesto, `.cursor-plugin/plugin.json`, aponta os hooks para `.cursor-plugin/hooks.json`, então
  o Agents Window nunca carrega o `hooks/hooks.json` do Claude Code. No plano Enterprise, o admin
  precisa ligar antes o **Allow local plugin imports**.

- **Como hooks seus.** Clone o plugin e escreva o `~/.cursor/hooks.json` a partir do
  `.cursor-plugin/hooks.json`. Hooks de usuário rodam de `~/.cursor/`, então o comando grava o
  caminho absoluto do clone no lugar de `${CURSOR_PLUGIN_ROOT}`. Ele substitui o arquivo; se você já
  tem um, junte as entradas de `hooks` à mão.

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
  mkdir -p ~/.cursor
  sed "s#\${CURSOR_PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/.cursor-plugin/hooks.json > ~/.cursor/hooks.json
  ```

  Não ponha no `.cursor/hooks.json` de um projeto: o arquivo levaria o caminho da sua máquina para o
  commit, e o Terminal UI também lê esse arquivo.

Também não copie os hooks do Khala do Claude Code para `.claude/settings.json`,
`.claude/settings.local.json` ou `~/.claude/settings.json`. O Agents Window lê os hooks desses
arquivos e traduz as respostas só em parte: o mapa do Prism (`permissionDecisionReason`) vira uma
mensagem para você, não para o modelo. Com esses hooks e este plugin, cada hook ainda rodaria duas
vezes.

**2. Entre.** O Agents Window não tem comandos do Khala, então rode o device flow num terminal. A
chave vai para o mesmo `~/.khala/credentials`: se você já entrou pelo Claude Code ou por outro
agente, pule este passo.

```bash
node ~/khala-plugin/scripts/device-login.js
```

(Com o plugin local, o script fica em `~/.cursor/plugins/local/khala/scripts/device-login.js`.)

**3. Adicione o servidor MCP.** O MCP do Khala aceita OAuth, e o Agents Window documenta OAuth
para servidores remotos (ele se registra e entra pelo navegador): adicione o servidor sem headers ao
`~/.cursor/mcp.json` (junte à mão se o arquivo já tem servidores) e entre quando o Grok Build pedir.
Ainda não foi testado no app.

```json
{
  "mcpServers": {
    "khala": { "url": "https://console.khala.p4f.app/api/mcp" }
  }
}
```

Se preferir a chave, ela vai no header `Authorization`, lida de uma variável de ambiente (o Agents
Window não tem `headersHelper`). Exporte no terminal de onde você abre o Grok Build:

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

e adicione `"headers": { "Authorization": "Bearer ${env:KHALA_API_KEY}" }` ao servidor acima. O Grok
expande `${env:KHALA_API_KEY}` ao conectar, então o arquivo guarda só o nome da variável; o mesmo
bloco serve no `.cursor/mcp.json` de um projeto. Nunca escreva a chave em nenhum dos dois. Depois de
rotacionar ou revogar a chave, entre de novo e exporte a nova.

#### O que funciona no Agents Window

| Peça | Evento do Agents Window | No Agents Window |
| --- | --- | --- |
| Memória no início da sessão | `sessionStart` | Sim. O modelo recebe os mesmos fatos em `additional_context`. O seu resumo não aparece: o evento não tem mensagem para você. |
| Contexto dos subagentes | nenhum | Não. O `subagentStart` só permite ou nega um subagente; não aceita contexto. |
| Resposta da memória, trechos por prompt | nenhum | Não. O `beforeSubmitPrompt` só bloqueia um prompt; não aceita contexto. |
| Prism | `preToolUse` (`Shell`, `Read`) | Em parte. O shell (`cat`, `sed`...) é coberto como no Claude Code, e a negação sai como `permission: "deny"`, com o mapa em `agent_message` para o modelo. O Grok não documenta os argumentos da ferramenta `Read`: o hook aceita `file_path`, `path` ou `target_file` com `offset`/`limit` e deixa passar um `Read` com qualquer outro argumento, para nunca tomar um trecho por uma leitura inteira. |
| Lembrança de erro | `postToolUseFailure`, `postToolUse` (`Shell`) | Sim. Uma chamada que falhou é lembrada pelo `error_message`; um shell que saiu com código diferente de zero, pela saída (o Grok não diz qual dos dois eventos essa chamada dispara, então os dois são cobertos); a falha impressa por um build ou teste com pipe (`npm test 2>&1 \| tail`), pela saída. Uma chamada negada (`failure_type: "permission_denied"`, inclusive as negações do próprio Prism) nunca é buscada. Desligada por padrão (`KHALA_ERROR_RECALL=1`). |
| Alertas da sessão | `postToolUse`, `postToolUseFailure` (`Shell`, `Read`, MCP) | Sim, para um segredo no que a ferramenta responde. O resto é procurado no servidor, na conversa que a captura envia, e você lê no próximo início de sessão. Desligados por padrão (configuração da sua org). |
| Respostas do MCP frescas | `postToolUse` (`MCP:search_memory`, `MCP:get_context`) | Sim, sem teste real. Os fatos velhos saem da resposta pelo `updated_mcp_tool_output`. O Grok não documenta o `tool_output` de uma ferramenta MCP: o hook lê como conteúdo MCP ou como o texto da ferramenta, e deixa qualquer outra coisa como veio. `MCP:<tool>` não diz o servidor, então um `search_memory` de outro servidor passa pela mesma conferência, que só tira fatos deste projeto. Nos agentes na nuvem a saída chega mascarada e fica como veio. |
| Captura | `stop`, `preCompact`, `sessionEnd` | Em parte, no servidor, sem confirmação. O hook manda as suas mensagens e as respostas do agente, lidas do `transcript_path`, para a inferência do servidor, em partes de 30.000 caracteres ou depois de 15 minutos, e o que sobrar no fim. O Grok não documenta o formato do transcript: o parser aceita linhas JSONL com papel `user` ou `assistant` e o texto do conteúdo delas (o formato dos transcripts do Terminal UI, onde ele funciona), e um transcript em outro formato não manda nada. Com os transcripts desligados, o `transcript_path` vem nulo e nada é enviado. |
| Uso da sessão | nenhum | Não. Os hooks não recebem contagem de tokens. |
| Acompanhamento do Prism, grupo de controle, custo por branch | nenhum | Não. Eles leem o transcript do Claude Code. |
| Barra da sessão, comandos `/khala:*` | nenhum | Não. São recursos do Claude Code; entre com o script acima. |

No Agents Window a captura sempre passa pelo servidor: a conversa sai da máquina (até 40.000
caracteres por parte), como na linha "Transcrição da sessão" de
[O que sai da sua máquina](#o-que-sai-da-sua-máquina). Os agentes na nuvem só carregam hooks de
projeto, de time e enterprise, e pulam o `sessionStart` e o `sessionEnd`. Sem credencial, todo hook
fica mudo, como no Claude Code.

## Usar no Antigravity

A mesma memória funciona no [Antigravity](https://antigravity.google/docs/hooks) do Google: o CLI
`agy`, e também o App e a IDE, que rodam os mesmos hooks. O Antigravity roda os hooks do Khala por
`hooks/agent-hook.js --agent antigravity`, que traduz os eventos e as ferramentas do Antigravity
(`run_command`, `read_file`) para os que os hooks já entendem. Você precisa do Node.js 20 ou mais
novo na máquina. A configuração abaixo foi testada com o Antigravity CLI 1.5.26, em `agy -p`.

**1. Instale os hooks.** Clone o plugin e acrescente o grupo `khala` de
`hooks/agents/antigravity.hooks.json` ao arquivo global de hooks, `~/.gemini/config/hooks.json`,
para que rodem em todo workspace e nenhum arquivo com o caminho da sua máquina vá para um commit. O
comando mantém os outros grupos do arquivo e troca só o `khala`:

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node -e '
const fs = require("fs"), path = require("path"), os = require("os");
const root = path.join(os.homedir(), "khala-plugin");
const file = path.join(os.homedir(), ".gemini", "config", "hooks.json");
const { khala } = JSON.parse(fs.readFileSync(path.join(root, "hooks/agents/antigravity.hooks.json"), "utf8").split("${PLUGIN_ROOT}").join(root));
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({ ...config, khala }, null, 2) + "\n");'
```

No Windows, edite o arquivo à mão e troque `${PLUGIN_ROOT}` pela pasta do clone. Não ponha o grupo
também no `.agents/hooks.json` de um workspace: os hooks rodariam duas vezes.

Não instale este repositório com `agy plugin install`. Um plugin do Antigravity guarda os hooks num
`hooks.json` na raiz, e um arquivo ali seria lido como seu pelo Devin, pelo Copilot CLI e pelo Agents
Window do Grok Build; o `agy plugin import claude` converte os hooks do Claude Code, que não servem
para os eventos e as ferramentas do Antigravity.

**2. Entre.** O Antigravity não tem comandos do Khala, então rode o device flow num terminal. A chave
vai para o mesmo `~/.khala/credentials`: se você já entrou pelo Claude Code ou por outro agente,
pule este passo.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Adicione o servidor MCP.** Adicione sem chave e entre pelo CLI: no `agy`, rode `/mcp`, escolha
`khala` e use **Authenticate**. O Antigravity se registra no OAuth do Khala e guarda o token, então
nenhuma chave vai para arquivo. Essa entrada ainda não foi concluída nos nossos testes.

```bash
agy mcp add --type http khala https://console.khala.p4f.app/api/mcp
```

A chave também funciona, e foi testada: o Antigravity não expande variáveis num config de MCP comum,
então a chave fica escrita em `~/.gemini/config/mcp_config.json`. Mantenha-a nesse arquivo do
usuário, nunca no `.agents/mcp_config.json` de um workspace, que vai para os commits:

```bash
agy mcp add --type http -H "Authorization: Bearer $(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)" \
  khala https://console.khala.p4f.app/api/mcp
```

### O que funciona no Antigravity

| Parte | Evento do Antigravity | No Antigravity |
| --- | --- | --- |
| Memória no início da sessão | `SessionStart` | Sim. O modelo recebe os mesmos fatos, como um passo de sistema injetado na conversa (`injectSteps`). |
| Contexto para subagentes | `SessionStart` da conversa do subagente | Sim. Um subagente (`invoke_subagent`) roda numa conversa própria, sob o `rootConversationId` da principal: recebe o contexto de subagente, e os hooks de prompt, Prism, erro e captura o deixam de fora, como no Claude Code. |
| Resposta da memória, trechos por prompt | `PreInvocation` | Sim. O Antigravity não tem evento de prompt: o hook roda antes da requisição ao modelo quando o `lastUserInput` do turno é novo, então uma vez por prompt. |
| Prism | `PreToolUse` (`run_command`, `read_file`) | Sim. O shell e o `read_file` inteiro são cobertos como no Claude Code; um `read_file` com `StartLine`/`EndLine` é um trecho e passa. A negação sai como `decision: "deny"`, e o modelo lê o mapa do arquivo. |
| Lembrança de erro | `PostToolUse` (`run_command`) | Sim. O Antigravity deixa `error` vazio quando um comando sai com código diferente de 0, então o hook lê o código na saída que entrega ao hook (`Command exited with code <n>`). O PostToolUse não responde nada, então o aviso vai ao modelo antes da próxima requisição. Desligado por padrão (`KHALA_ERROR_RECALL=1`). |
| Alertas da sessão | `PostToolUse` (`run_command`) | Sim, para um segredo no que a ferramenta responde. O aviso vai ao modelo antes da próxima requisição dele. O resto é procurado no servidor, na conversa que a captura envia, e você lê no próximo início de sessão. Desligados por padrão (configuração da sua org). |
| Respostas do MCP atualizadas | nenhum | Não. O `PostToolUse` do Antigravity não muda a resposta de uma ferramenta. |
| Captura | `Stop` | Sim, no servidor. O hook manda as suas mensagens e as respostas do modelo, lidas do `transcript.jsonl` da conversa, para a inferência do servidor, em partes de 30.000 caracteres ou depois de 15 minutos. O Antigravity não tem fim de sessão: a última parte vai num `Stop` seguinte. |
| Uso da sessão | `Stop` | Sim. O hook lê o uso de cada requisição no transcript e manda os totais da sessão por dia e modelo. O transcript não traz os tokens de raciocínio por requisição, e as requisições de um subagente ficam de fora. |
| Acompanhamento do Prism, grupo de controle, custo por branch | nenhum | Não. Eles leem o transcript do Claude Code. |
| Barra da sessão, comandos `/khala:*` | nenhum | Não. São recursos do Claude Code; entre com o script acima. |

No Antigravity a captura passa sempre pelo servidor: a conversa sai da máquina (até 40.000
caracteres por parte), como na linha "Transcrição da sessão" de
[O que sai da sua máquina](#o-que-sai-da-sua-máquina). Sem credencial, todo hook fica em silêncio,
como no Claude Code.

## Usar no OpenClaw

O [OpenClaw](https://docs.openclaw.ai) só roda hooks de plugin nativo: o `hooks/hooks.json` de um
plugin do Claude Code é detectado mas não executado. Este repositório também é um plugin nativo do
OpenClaw (`openclaw.plugin.json`, com o código em `hooks/agents/openclaw-plugin.js`), que roda os
hooks do Khala dentro do Gateway por `hooks/agent-hook.js --agent openclaw`. Você precisa do Node.js
20 ou mais novo. Testado com o OpenClaw 2026.12.5 e o runtime `claude-cli`, em
`openclaw agent exec` e pelo Gateway.

**1. Instale o plugin.** O OpenClaw pede que você aceite que o plugin leia a conversa
(`conversationAccess`), o que a captura precisa. Reinicie o Gateway depois:

```bash
openclaw plugins install git:github.com/protonss4fun/khala-plugin
openclaw gateway restart
```

O `openclaw plugins list` deve mostrar `khala` como plugin nativo. O plugin não tem dependências npm.

**2. Entre.** O OpenClaw não tem comandos do Khala, então rode o device flow num terminal, com o
usuário que roda o Gateway. A chave vai para `~/.khala/credentials`: se você já entrou pelo Claude
Code ou por outro agente, pule este passo.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node ~/khala-plugin/scripts/device-login.js
```

**3. Adicione o servidor MCP.** O servidor MCP do Khala aceita OAuth, que o OpenClaw suporta:
acrescente o servidor sem chave em `~/.openclaw/openclaw.json` e entre uma vez. O OpenClaw se
registra no Khala, abre a entrada no navegador e guarda o token, que ele mesmo renova, então nenhuma
chave vai para arquivo. Testado: a entrada, uma chamada de ferramenta e a renovação do token.

```json
{
  "mcp": {
    "servers": {
      "khala": {
        "url": "https://console.khala.p4f.app/api/mcp",
        "transport": "streamable-http",
        "auth": "oauth"
      }
    }
  }
}
```

```bash
openclaw mcp login khala
```

Entre sempre do mesmo jeito, com o Gateway rodando ou com ele parado: o OpenClaw registra o endereço
de retorno do que usou primeiro, e o Khala recusa o outro ("o endereço de retorno do agente não é o
que ele registrou"). O `openclaw mcp logout khala` apaga o registro, e a próxima entrada cria um novo.

Se preferir a chave, o OpenClaw expande `${VAR}` nos headers de um servidor MCP, então o config
guarda só o nome da variável. Exporte a chave onde você inicia o Gateway:

```json
{
  "mcp": {
    "servers": {
      "khala": {
        "url": "https://console.khala.p4f.app/api/mcp",
        "transport": "streamable-http",
        "headers": { "Authorization": "Bearer ${KHALA_API_KEY}" }
      }
    }
  }
}
```

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

O OpenClaw chama as ferramentas de `khala__search_memory` e `khala__get_context`.

### O que funciona no OpenClaw

| Parte | Hook do OpenClaw | No OpenClaw |
| --- | --- | --- |
| Memória no início da sessão | `before_prompt_build` (primeiro turno da sessão) | Sim, acrescentada antes do primeiro prompt (`prependContext`). |
| Contexto para subagentes | `subagent_spawned`, depois `before_prompt_build` | Sim, pela documentação do OpenClaw: o primeiro turno de uma sessão criada como subagente recebe o contexto que a sessão de quem a criou recebeu no início, e nenhum hook de prompt; os hooks dela rodam sob essa sessão, e a conversa dela não é capturada, como no Claude Code. Ainda não testado com um subagente real. |
| Resposta da memória, trechos por prompt | `before_prompt_build` | Sim. |
| Prism | `before_tool_call` (`read`, `exec`) | Sim. O shell e o `read` inteiro são cobertos como no Claude Code; a chamada é bloqueada com o mapa do arquivo como motivo, que o modelo lê. |
| Lembrança de erro | `after_tool_call` | Sim, no turno seguinte: os hooks do OpenClaw não acrescentam nada ao resultado de uma ferramenta, então o aviso vai com o seu próximo prompt. Desligado por padrão (`KHALA_ERROR_RECALL=1`). |
| Alertas da sessão | `after_tool_call` | Sim, para um segredo no que a ferramenta responde. O aviso vai com o seu próximo prompt. O resto é procurado no servidor, na conversa que a captura envia, e você lê no próximo início de sessão. Desligados por padrão (configuração da sua org). |
| Respostas do MCP atualizadas | nenhum | Não. Com o runtime `claude-cli` nenhum hook muda o resultado de uma ferramenta. |
| Captura | `agent_end`, `session_end`, `before_compaction` | Sim, no servidor. O plugin grava as suas mensagens e as respostas do modelo como o OpenClaw as guarda (`before_message_write`) num transcript em `~/.khala/tmp`, apagado depois de uma semana, e o hook o manda para a inferência do servidor em partes de 30.000 caracteres ou depois de 15 minutos, e o que sobrar quando a sessão termina (`/new`) ou é compactada. |
| Uso da sessão | `llm_output` | Sim. O uso de cada requisição, com as escritas de cache de 1 hora à parte. |
| Acompanhamento do Prism, grupo de controle, custo por branch | nenhum | Não. Eles leem o transcript do Claude Code. |
| Barra da sessão, comandos `/khala:*` | nenhum | Não. São recursos do Claude Code; entre com o script acima. |

Com o runtime `claude-cli`, o OpenClaw deixa de fora os seus plugins e hooks do Claude Code nos
próprios turnos, então o Khala não roda duas vezes. No OpenClaw a captura passa sempre pelo
servidor: a conversa sai da máquina (até 40.000 caracteres por parte), como na linha "Transcrição da
sessão" de [O que sai da sua máquina](#o-que-sai-da-sua-máquina). Sem credencial, todo hook fica em
silêncio, como no Claude Code.

## Usar no Zed

O agente próprio do Zed não tem hooks: só MCP e arquivos de instruções. Outros agentes rodam dentro
do Zed pelo Agent Client Protocol (ACP), e o que o Khala faz ali depende do agente.

| Como você usa o Zed | Busca na memória (MCP) | Hooks e captura |
|---|---|---|
| Agente próprio do Zed | Funciona, configurado à mão (abaixo) | Nenhum: o Zed não documenta hooks |
| Claude Code pelo ACP ("Claude Agent") | Os servidores MCP dele, e os do Zed repassados pelo ACP | **Não testado.** A documentação do Zed não fala de hooks nem de plugins no modo ACP; rode uma vez e confira o `~/.khala/audit.log` antes de contar com isso |
| Codex pelo ACP | O `~/.codex/config.toml` dele (veja [Usar no Codex](#usar-no-codex)) | Não documentado para o ACP; não testado |
| `claude` no terminal do Zed | Funciona | Funciona: é o Claude Code normal |

**Servidor MCP para o agente do Zed.** O servidor MCP do Khala aceita OAuth, e o Zed abre o login
OAuth do MCP para um servidor remoto sem header `Authorization`. Adicione o servidor só com a URL
às configurações **de usuário** (`zed: open settings file`; `~/.config/zed/settings.json` no macOS
e no Linux), ou em Settings → AI → MCP Servers → Add Server → Add Remote Server:

```json
{
  "context_servers": {
    "khala": { "url": "https://console.khala.p4f.app/api/mcp" }
  }
}
```

Quando o Zed pedir para autenticar o servidor `khala` (o botão **Authenticate** ao lado dele), aprove
no navegador; o servidor está pronto quando o ponto fica verde. Nenhuma chave fica escrita em
arquivo. Ainda não testado com o Khala.

Se preferir a chave, entre com `node ~/khala-plugin/scripts/device-login.js` e mande-a no header:

```json
{
  "context_servers": {
    "khala": {
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer <sua chave do Khala>" }
    }
  }
}
```

O Zed não documenta variáveis de ambiente em `headers`, então a chave fica escrita nesse arquivo:
mantenha-a nas configurações de usuário, nunca no `.zed/settings.json` de um projeto, que vai para o
commit. O login acima deixa a chave fora do arquivo.

**Instruções.** O agente do Zed lê só o primeiro arquivo de instruções que encontrar (`.rules`,
`.cursorrules`, ..., `AGENTS.md`, `CLAUDE.md`, ...). Uma linha ali pedindo ao modelo que chame
`get_context` antes de explorar o repositório é conselho, não regra: nada obriga o modelo a chamar.

## Outros clientes MCP

Estes clientes conectam só pelo servidor MCP, sem adaptador de hooks (o Devin web também; o Devin CLI tem, em [Usar no Devin](#usar-no-devin)), e buscam na memória
(`search_memory`, `get_context`). Eles fazem OAuth: adicione o servidor sem chave e aprove a
organização no navegador. O passo a passo com a URL do seu ambiente está no portal, em
**Conectar agente**. O Khala só fala Streamable HTTP: SSE recebe 405, e a coluna do meio traz o
campo que evita isso.

| Cliente | Configuração do servidor | Cuidado |
|---|---|---|
| Claude.ai, Desktop e Cowork | `claude.ai/customize/connectors` → **Add custom connector**, a URL, OAuth | uma URL terminada em `/sse` escolhe SSE |
| Cline | `{ "mcpServers": { "khala": { "type": "streamableHttp", "url": "https://console.khala.p4f.app/api/mcp" } } }` | sem `type`, o Cline usa SSE. Entre com `cline mcp` → **Authorize OAuth**; se a sua versão não fizer, use uma chave pessoal no header |
| Kiro | `{ "mcpServers": { "khala": { "url": "https://console.khala.p4f.app/api/mcp", "oauthScopes": ["mcp", "offline_access"] } } }` em `~/.kiro/settings/mcp.json` | sem `oauthScopes`, o Kiro pede `openid email profile` e o Khala responde `invalid_scope` |
| opencode | `{ "mcp": { "servers": { "khala": { "type": "remote", "url": "https://console.khala.p4f.app/api/mcp" } } } }`, depois `opencode mcp auth khala` | o nome do servidor fica em `mcp.servers`, não direto em `mcp` |
| Muse Code | `{ "mcp_servers": { "khala": { "transport": "streamable_http", "url": "https://console.khala.p4f.app/api/mcp", "mode": "optional" } } }`, depois `muse mcp login khala` | no `mode` padrão, `required`, uma falha do Khala aborta a execução |
| Devin web | Customize → MCPs → **New MCP**, HTTP, a URL, OAuth | escolha o acesso **Personal**: no Organization, uma autorização vale para todos da org no Devin, com o seu papel no Khala |

O escopo que o agente pede é `mcp`. O endpoint recusa toda chamada com `Origin`, então um cliente que
roda no navegador (vscode.dev, MCP Inspector em modo direto) não conecta.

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
> `types/`, `scripts/device-login.js`, `scripts/khala-share.js`, `scripts/khala-audit.js`, `scripts/khala-doc.js`) sobe a `version` do
> `.claude-plugin/plugin.json`. Sem isso, `claude plugin update` não entrega nada, e o CI reprova
> o PR.

Issues e pull requests são bem-vindos em
[protonss4fun/khala-plugin](https://github.com/protonss4fun/khala-plugin). Toda mudança vem com
teste, e o CI roda lint, Jest com limites de cobertura, `claude plugin validate --strict` e
`claude plugin test`.

## Licença

[MIT](LICENSE) © 2026 P4F
