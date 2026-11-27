---
description: Consulta ou alterna a "consciência compartilhada" (memória coletiva do time) do seu usuário no Khala.
argument-hint: [on|off]
allowed-tools: Bash
---

Consulte ou altere o toggle de **consciência compartilhada** do usuário atual no Khala.

- **Ativado (default):** sua sessão CONTRIBUI (`SessionEnd`/`PreCompact` grava observations por inferência) e CONSOME (`SessionStart` injeta o digest) a memória coletiva do tenant.
- **Desativado ("Dark Templar"):** sua sessão fica ISOLADA — o `SessionStart` não injeta nada do coletivo e o servidor não grava as observations que a captura envia (o descarte é no servidor: o envio continua saindo da máquina).

## Passos que você executa

1. Rode o script, repassando o argumento recebido (`$ARGUMENTS` — vazio, `on` ou `off`):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/khala-share.js" $ARGUMENTS
   ```

2. **Sem argumento** → o script mostra o estado ATUAL (`GET /me`). Com `on`/`off` → altera (`PATCH /me`) e confirma o novo estado.
3. Se faltar `KHALA_API_KEY` (usuário ainda não logado pelo CLI), o script avisa e sugere rodar `/khala:login` primeiro — repasse essa orientação ao usuário.
4. Mostre a saída do script tal como veio (já está em pt-BR e pronta para exibição).

A lógica de consulta/atualização vive em `scripts/khala-share.js` (`GET`/`PATCH /me`); você só a executa e relata o resultado.
