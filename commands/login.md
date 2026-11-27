---
description: Login no Khala por device-flow — o assistente conduz o fluxo, mostra o link/código e você só aprova no navegador.
argument-hint: (sem argumentos)
allowed-tools: Bash
---

Conduza o **login no Khala por device-flow (RFC 8628)** para o usuário. VOCÊ (o assistente) orquestra o fluxo de ponta a ponta — o usuário só clica **Autorizar** no navegador. NÃO faça o usuário lidar com o polling: rode o script em background e monitore.

## Passos que você executa

1. **Dispare o script em BACKGROUND** (nunca bloqueie o terminal), redirecionando a saída para um arquivo temporário:

   ```bash
   OUT="${TMPDIR:-/tmp}/khala-login.$$.out"
   nohup node "${CLAUDE_PLUGIN_ROOT}/scripts/device-login.js" > "$OUT" 2>&1 & disown
   echo "OUT=$OUT"
   ```

   Depois, numa chamada separada, leia o arquivo (`cat "$OUT"`, com o caminho que saiu acima). Se ainda não tiver o link, leia de novo.

2. **Mostre ao usuário, de forma destacada e copiável**, o link (`Abra: http://…/device?code=XXXX-XXXX`) e o **código** (`userCode`). Peça para ele:
   - abrir o link no navegador (logado no portal do Khala);
   - **conferir que o código exibido na tela é o mesmo** (`XXXX-XXXX`) — é a checagem de segurança do device-flow;
   - clicar **Autorizar**.

3. **Monitore** o arquivo `$OUT` até concluir (releia a cada poucos segundos, sem loop infinito — o código expira em ~10 min):
   - Contém `✓ Token salvo` → **sucesso**: a `KHALA_API_KEY` foi gravada em `~/.khala/credentials` (credencial da **máquina**: vale para todo projeto e toda sessão, já na próxima mensagem). Diga ao usuário que não precisa logar de novo em outro projeto. Se a saída avisar que o `.env` do projeto tem outra `KHALA_API_KEY` (só acontece com `KHALA_PROJECT_ENV=1`), repasse o aviso.
   - Contém erro (negado / expirado / timeout / backend fora do ar) → informe a mensagem e ofereça rodar `/khala:login` de novo.
   - Se o usuário disser que aprovou mas o arquivo ainda não mudou, releia mais uma vez antes de concluir.

4. **Nunca** exiba o valor completo da api-key — o script já mascara o token na saída. Não peça nem digite credenciais: o fluxo é 100% no navegador.

A lógica do device-flow vive em `scripts/device-login.js`; você só a orquestra em background e relata o progresso ao usuário.
