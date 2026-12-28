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
- **Conexão Instagram por cliente**: botão "Conectar Instagram" pelo **login unificado**
  da Meta (configuração personalizada com token de usuário do sistema, que nunca expira)
  ou conexão manual de contingência (ID da conta + token). O token fica guardado só no
  workspace e nunca é exibido na interface. Se a autorização trouxer mais de uma conta,
  a primeira conecta e as demais ficam disponíveis para seleção na tela de conexão.
- **Webhook roteado e assinado**: eventos da Meta são entregues ao workspace dono do ID da
  conta do Instagram do evento; a resposta usa o token daquele cliente. Comentário
  respondido com DM (private reply) na primeira mensagem. Ao conectar, a plataforma
  assina a conta nos webhooks (`subscribed_apps`: `messages`, `messaging_postbacks`,
  `comments`), mostra o status na tela e permite reassinar manualmente. Com
  `META_APP_SECRET` definido, todo evento é validado pela assinatura
  `X-Hub-Signature-256` (HMAC-SHA256 do corpo bruto); assinatura inválida retorna 403.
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
| `META_APP_ID` | para OAuth | ID do app da Meta: `2629240114226435` (app "Techne Automações") |
| `META_APP_SECRET` | para OAuth | Segredo do app da Meta (troca do code por token e validação da assinatura do webhook). Nunca vai para o código nem para o chat: só nas variáveis do Easypanel |
| `META_CONFIG_ID` | para OAuth | ID da configuração de login personalizada: `1837432410896887` ("Techne Automações Instagram") |
| `META_REDIRECT_URI` | para OAuth | `https://automacoes.technedigital.com.br/auth/instagram/callback` |
| `GRAPH_API_VERSION` | não | Versão da Graph API (padrão `v27.0`) |
| `META_GRAPH_BASE` | só testes | Override da base da Graph API para mock local; não definir em produção |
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

O app da Meta já existe e está configurado (IDs não são segredo):

- App **Techne Automações**, App ID `2629240114226435`, tipo Business, portfólio
  Techne Negócios Digitais conectado, modo de desenvolvimento.
- Configuração de login personalizada **Techne Automações Instagram**,
  `config_id` `1837432410896887`, token de usuário do sistema (SUAT) que nunca expira,
  ativo somente Contas do Instagram, permissões `instagram_basic`,
  `instagram_manage_messages` e `instagram_manage_comments`.
- Redirect URI cadastrada:
  `https://automacoes.technedigital.com.br/auth/instagram/callback`.
- Webhook cadastrado e verificado:
  `https://automacoes.technedigital.com.br/webhook/instagram`, campos `messages`,
  `messaging_postbacks` e `comments`.
- `@techne.digital` é testador aceito no app.

**Caminho oficial (login unificado):** com `META_APP_ID`, `META_APP_SECRET`,
`META_CONFIG_ID` e `META_REDIRECT_URI` no servidor, o cliente (ou o admin dentro do
espaço dele) clica em **Instagram → Conectar Instagram**. A plataforma monta o
`dialog/oauth` da Meta com `client_id`, `config_id`, `redirect_uri`,
`response_type=code`, `prompt=login` e um `state` assinado de uso único ligado ao
workspace e à sessão (sem parâmetro `scope`: as permissões vêm da configuração).
No callback, o `code` é trocado em `graph.facebook.com/v27.0/oauth/access_token`
pelo SUAT, as contas são descobertas em `/me/assigned_instagram_accounts` (com rotas
equivalentes de contingência) e a conta conectada é assinada nos webhooks via
`/<IG_ID>/subscribed_apps`. O envio de mensagens usa
`graph.facebook.com/v27.0/<IG_ID>/messages` com o token do workspace.

**Contingência manual:** em **Instagram → Conexão manual**, cole o ID da conta profissional
e um token de acesso gerado no painel da Meta. O token é guardado sem exibição, usado só
naquele workspace, e a assinatura de webhook é tentada do mesmo jeito. Uma mesma conta
não pode ser conectada a dois clientes (409).

## Próximos passos na Meta (App Review)

1. Testar de verdade com o @techne.digital (testador aceito): conectar pelo botão,
   mandar `AGENTE` no direct e comentar `EU QUERO`, conferindo resposta, lead e o
   status "Assinatura de webhook: Ativa" na tela de conexão.
2. Gravar o vídeo de demonstração do uso (conexão da conta, campanha por palavra-chave,
   coleta com consentimento, caixa de entrada e leads).
3. Submeter à **revisão do app** pedindo acesso avançado a `instagram_basic`,
   `instagram_manage_messages` e `instagram_manage_comments`, com política de
   privacidade e URL de exclusão de dados publicadas.
4. Após a aprovação e o app em modo Live, qualquer cliente conecta a própria conta
   pelo botão. Até lá, só contas com função/testadoras no app conectam.
5. O SUAT não expira, mas pode ser revogado se o cliente remover o app ou trocar
   permissões: a tela de conexão mostra o status e o botão de reconectar cobre esse caso.

Respeite as políticas da Meta: responder dentro da janela de atendimento, nada de spam,
opt-out respeitado e mensagens só para quem interagiu com a conta.

## Limitações atuais e evolução

- Persistência em arquivo JSON: ótima para começar, mas o próximo passo natural é **Postgres**
  (um serviço no Easypanel) quando houver muitos clientes/conversas simultâneas. O modelo já
  está pronto para migrar: tabelas espelham `workspaces`, `users`, `campaigns`, `leads`,
  `conversations` e `audit`, sempre com `workspace_id` e índices por ele.
- Fluxo linear: botões registram o interesse, mas ainda não ramificam para caminhos
  diferentes (próxima evolução do editor: ramificações e condições).
- A descoberta de contas do login unificado tenta `/me/assigned_instagram_accounts` e
  rotas equivalentes; qual delas responde para o SUAT deste app só o teste real confirma
  (o log registra a rota tentada e quantas contas vieram, sem token).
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

## YouTube — comentário com palavra-chave (planos IA e Pro)

Integração em Integrações → YouTube, via YouTube Data API v3 oficial e OAuth do
dono do canal (`youtube.force-ssl`). Sem webhook de comentários: a plataforma
verifica a cada 5 minutos e responde publicamente no próprio comentário com o
link configurado (não existe DM do YouTube pela API). Travas: consentimento
explícito, uma resposta por pessoa/vídeo, limite diário (máx. 100) e no máximo
5 respostas por rodada. Cota padrão do Google: 10.000 unidades/dia por projeto;
ler comentários custa 1 e responder custa 50. Recurso travado no plano
Essencial (backend e tela); liberado nos planos IA e Pro. Para usar: ativar a
YouTube Data API v3 no Google Cloud, criar cliente OAuth Web com o
redirecionamento `/auth/youtube/callback` mostrado no card, colar Client
ID/Secret na plataforma (nunca no chat) e conectar com a conta dona do canal.
App OAuth em modo de teste pode expirar o acesso em 7 dias.

O material pode ficar hospedado na própria plataforma: no card do YouTube,
o dono envia um PDF (até 25 MB, máx. 20 materiais/200 MB por workspace),
validado pelos bytes do arquivo e guardado no volume em `DATA_DIR/materials`.
O link público tem token aleatório (`/materiais/<token>.pdf`), entra direto
no campo do link da automação e pode ser excluído no card — excluir derruba
o link. A mesma trava IA/Pro vale para enviar, listar e baixar; o Essencial
não usa. O e-book inicial “Por dentro da colmeia” entra uma única vez no
workspace da Techne a partir de `assets/`, já fica como link da automação
ABELHA se o campo estiver vazio e também abre pelo endereço estável
`/materiais/por-dentro-da-colmeia.pdf`.
