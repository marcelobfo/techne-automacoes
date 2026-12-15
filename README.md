# Techne Automações

Plataforma **multi-cliente (multi-tenant)** de automação de Instagram da Techne Digital.
Aplicação original, em Node.js usando apenas a biblioteca padrão (sem dependências externas),
pensada para rodar no Easypanel atrás de `automacoes.technedigital.com.br`.

Cada cliente da Techne tem o próprio **workspace**: login e senha próprios, campanhas e fluxos,
leads, caixa de entrada, métricas e a conta de Instagram dele conectada. O administrador da
Techne enxerga e gerencia todos os clientes; cada cliente só vê os dados do próprio espaço.

## O que funciona hoje

- **Login seguro** por e-mail e senha (hash scrypt com salt, sessão assinada HttpOnly,
  bloqueio temporário após tentativas erradas, troca de senha pelo próprio usuário).
- **Cadastro de clientes pelo admin**: cria o workspace + usuário inicial com senha temporária
  (o cliente troca no primeiro acesso), com campanhas de exemplo já prontas; ativar/desativar
  cliente (desativado bloqueia login, sessões e automações).
- **Isolamento rigoroso**: campanhas, leads, conversas, métricas e conexão Instagram são
  sempre filtrados pelo workspace da sessão; IDs de outro cliente retornam 404.
- **Campanhas e fluxos**: gatilho por palavra-chave no direct ou em comentário, mensagens com
  botões de resposta rápida, coleta de nome/WhatsApp/e-mail com validação, tags e mensagem
  final com link. Campanhas de exemplo: `AGENTE` no direct e `EU QUERO` em comentário.
- **Simulador de conversa** dentro de cada workspace, para testar fluxos sem o Instagram.
- **Conexão Instagram por cliente**: botão "Conectar Instagram" (OAuth oficial da Meta) ou
  conexão manual de contingência (ID da conta + token). O token fica guardado só no workspace
  e nunca é exibido na interface.
- **Webhook roteado**: eventos da Meta são entregues ao workspace dono do ID da conta do
  Instagram do evento; a resposta usa o token daquele cliente. Comentário respondido com
  DM (private reply) na primeira mensagem.
- **Dashboard** com métricas e gráfico dos últimos 7 dias, caixa de entrada, leads e
  **trilha de auditoria** (logins, cadastros, conexões, ativações) visível só para o admin.
- **Interface** em português, identidade Techne (azul-marinho profundo, ciano e violeta),
  responsiva, sem frameworks externos.

## Arquitetura

Arquivo único `server.js`, organizado em camadas:

1. Configuração e utilidades
2. Store: persistência JSON atômica em `DATA_DIR/db.json` (permissão 600), seed e migração
   automática do formato single-tenant do MVP para o workspace da Techne
3. Auth: scrypt, sessão HMAC com expiração, limite de tentativas por e-mail+IP
4. Tenants: workspaces, usuários, isolamento e auditoria
5. Motor de fluxos
6. Instagram/Meta: OAuth, envio e webhook roteado
7. Rotas da API
8. Interface web (SPA)

Modelo de dados: `workspaces`, `users`, `campaigns`, `leads`, `conversations` e `audit`,
todos os registros de cliente carregando `workspaceId`.

## Como rodar

```bash
ADMIN_EMAIL=voce@technedigital.com.br \
ADMIN_PASSWORD='uma-senha-forte' \
SESSION_SECRET='um-segredo-longo-e-aleatorio' \
META_VERIFY_TOKEN='um-token-que-voce-inventa' \
node server.js
# http://localhost:3000  ·  saúde: GET /health
```

Na primeira execução, o administrador é criado a partir de `ADMIN_EMAIL`/`ADMIN_PASSWORD`
e o workspace "Techne Digital" nasce com as campanhas de exemplo. Sem essas variáveis,
nenhum administrador é criado e o login fica indisponível (de propósito: nada de painel aberto).

### Variáveis de ambiente

| Variável | Obrigatória | Descrição |
|---|---|---|
| `PORT` | não | Porta HTTP (padrão 3000; no Easypanel defina `PORT=3000`) |
| `DATA_DIR` | recomendada | Diretório do `db.json`. Em produção monte um volume e aponte para ele (ex.: `/app/data`), senão os dados resetam a cada redeploy |
| `ADMIN_EMAIL` | sim | E-mail do administrador da Techne (seed na primeira execução) |
| `ADMIN_PASSWORD` | sim | Senha inicial do administrador (guardada só como hash scrypt) |
| `ADMIN_NAME` | não | Nome exibido do administrador |
| `SESSION_SECRET` | sim em produção | Segredo longo e aleatório para assinar sessões e o state do OAuth |
| `META_VERIFY_TOKEN` | para webhook | Token que você inventa e cola no app da Meta para validar o webhook |
| `META_APP_ID` | para OAuth | ID do app da Meta (habilita o botão "Conectar Instagram") |
| `META_APP_SECRET` | para OAuth | Segredo do app da Meta (troca do code por token no callback) |
| `META_REDIRECT_URI` | para OAuth | `https://automacoes.technedigital.com.br/auth/instagram/callback` |
| `GRAPH_API_VERSION` | não | Versão da Graph API (padrão `v21.0`) |
| `LOGIN_MAX_ATTEMPTS` | não | Tentativas de login antes do bloqueio (padrão 5) |
| `LOGIN_LOCK_MS` | não | Duração do bloqueio de login em ms (padrão 15 min) |

## Como cadastrar um cliente

1. Entre como administrador e abra **Clientes**.
2. Preencha empresa, nome do usuário, e-mail de acesso e uma senha temporária (mínimo 8 caracteres).
3. Passe e-mail e senha temporária ao cliente por um canal seguro. No primeiro acesso a
   plataforma pede a troca da senha em **Minha conta**.
4. O cliente já nasce com as campanhas de exemplo para adaptar. Para acompanhar ou ajustar
   algo por ele, use **Abrir espaço** ou o seletor de workspace no topo (só o admin vê).
5. Para pausar um cliente (inadimplência, fim de contrato), use **Desativar cliente**:
   login, sessões abertas e automações dele param na hora, sem apagar dados.

## Como conectar o Instagram de um cliente

Pré-requisitos da conta do cliente: Instagram **profissional** (comercial ou criador).

**Caminho oficial (OAuth):** com `META_APP_ID`, `META_APP_SECRET` e `META_REDIRECT_URI`
configurados no servidor, o cliente (ou o admin dentro do espaço dele) clica em
**Instagram → Conectar Instagram**, autoriza na tela da Meta e volta conectado.
Escopos pedidos: `instagram_business_basic` e `instagram_business_manage_messages`.

**Contingência manual:** em **Instagram → Conexão manual**, cole o ID da conta profissional
e um token de acesso gerado no painel da Meta. O token é guardado sem exibição e usado só
naquele workspace. Uma mesma conta não pode ser conectada a dois clientes.

## Próximos passos na Meta (App Review)

1. Criar o app em developers.facebook.com e adicionar o produto **Instagram**
   (API do Instagram com login do Instagram).
2. Configurar a URI de redirecionamento OAuth:
   `https://automacoes.technedigital.com.br/auth/instagram/callback`.
3. Cadastrar o webhook `https://automacoes.technedigital.com.br/webhook/instagram` com o
   `META_VERIFY_TOKEN` e assinar os campos **messages** e **comments**.
4. Testar com contas de teste/funções do app e gravar o vídeo de demonstração.
5. Submeter à **revisão do app** pedindo `instagram_business_basic` e
   `instagram_business_manage_messages`, explicando o caso de uso (automação de atendimento
   e captura de leads para empresas clientes, com consentimento de cada conta conectada).
6. Após a aprovação, qualquer cliente conecta a própria conta pelo botão, sem depender de
   token manual. Tokens de longa duração expiram em ~60 dias: planejar renovação automática
   (`ig_refresh_token`) e alerta de reconexão no painel.

Respeite as políticas da Meta: responder dentro da janela de atendimento, nada de spam,
opt-out respeitado e mensagens só para quem interagiu com a conta.

## Limitações atuais e evolução

- Persistência em arquivo JSON: ótima para começar, mas o próximo passo natural é **Postgres**
  (um serviço no Easypanel) quando houver muitos clientes/conversas simultâneas. O modelo já
  está pronto para migrar: tabelas espelham `workspaces`, `users`, `campaigns`, `leads`,
  `conversations` e `audit`, sempre com `workspace_id` e índices por ele.
- Fluxo linear: botões registram o interesse, mas ainda não ramificam para caminhos
  diferentes (próxima evolução do editor: ramificações e condições).
- Assinatura HMAC do webhook (`X-Hub-Signature-256`) ainda não é verificada; adicionar
  quando o app Meta existir, usando `META_APP_SECRET`.
- Sem sequência de follow-up fora da janela de 24h (exige tags de mensagem aprovadas).
- Backup: copie o `db.json` do volume periodicamente; ele contém hashes de senha e tokens
  de Instagram dos clientes, então trate como arquivo sensível.

## Deploy (resumo)

Repositório `marcelobfo/techne-automacoes` com GitHub Actions buildando a imagem no GHCR e
chamando o webhook do Easypanel (fluxo já validado em `teste.technedigital.com.br`).
No Easypanel: serviço com a imagem, `PORT=3000`, variáveis acima, volume em `/app/data`
com `DATA_DIR=/app/data`, domínio `automacoes.technedigital.com.br` e o host criado no
proxy apontando para a máquina do Easypanel na 443.

<!-- deploy automático ativo -->

<!-- redeploy automático confirmado -->
