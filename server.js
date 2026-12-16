'use strict';
/*
 * Techne Automações — plataforma multi-cliente (multi-tenant) de automação
 * de Instagram da Techne Digital. Aplicação original, sem dependências
 * externas: apenas a biblioteca padrão do Node.js (>= 18).
 *
 * Camadas deste arquivo:
 *   1. Configuração e utilidades
 *   2. Store: persistência JSON atômica em DATA_DIR, seed e migração
 *   3. Auth: hash scrypt, sessão assinada, limite de tentativas
 *   4. Tenants: workspaces, usuários e isolamento de dados
 *   5. Motor de fluxos (campanhas, coleta, tags, leads)
 *   6. Instagram/Meta: OAuth, envio de mensagens e webhook roteado
 *   7. Rotas da API
 *   8. Interface web (SPA em português, identidade Techne)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

/* ================================================================== */
/* 1. Configuração e utilidades                                        */
/* ================================================================== */

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_NAME = process.env.ADMIN_NAME || 'Techne Digital';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const META_VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || '';
const META_APP_ID = process.env.META_APP_ID || '';
const META_APP_SECRET = process.env.META_APP_SECRET || '';
const META_REDIRECT_URI = process.env.META_REDIRECT_URI || '';
const META_CONFIG_ID = process.env.META_CONFIG_ID || '';
const GRAPH_API_VERSION = process.env.GRAPH_API_VERSION || 'v27.0';
// Base da Graph API; o override existe só para testes locais com mock.
const META_GRAPH_BASE = (process.env.META_GRAPH_BASE || 'https://graph.facebook.com').replace(/\/$/, '');
// Campos da assinatura DA CONTA (subscribed_apps). messaging_handover/standby
// são só do app (painel da Meta); a conta recusa esses campos (erro 100).
const WEBHOOK_FIELDS = 'messages,messaging_postbacks,comments';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const LOGIN_MAX_ATTEMPTS = Number(process.env.LOGIN_MAX_ATTEMPTS || 5);
const LOGIN_LOCK_MS = Number(process.env.LOGIN_LOCK_MS || 15 * 60 * 1000);
const TECHNE_WORKSPACE_ID = 'ws-techne';

const uid = (prefix) => prefix + '-' + crypto.randomBytes(9).toString('hex');
const now = () => new Date().toISOString();
const normalize = (s) =>
  String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toUpperCase();
const cleanEmail = (s) => String(s || '').trim().toLowerCase();
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
const slugify = (s) =>
  normalize(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'cliente';

/* ================================================================== */
/* 2. Store: persistência JSON atômica, seed e migração                */
/* ================================================================== */

function starterCampaigns(workspaceId, brand) {
  return [
    {
      id: uid('camp'), workspaceId, name: 'AGENTE no direct', active: true,
      trigger: { type: 'direct', keyword: 'AGENTE' }, createdAt: now(), updatedAt: now(),
      steps: [
        { type: 'message', text: `Olá! 👋 Você chamou a ${brand}. O que você quer automatizar na sua empresa?`, buttons: ['Agente de IA', 'Site que vende', 'Aplicação sob medida'] },
        { type: 'message', text: 'Perfeito! Para te passar os próximos passos, me conta rapidinho:', buttons: [] },
        { type: 'collect', field: 'nome', prompt: 'Qual é o seu nome?' },
        { type: 'collect', field: 'whatsapp', prompt: 'E o seu WhatsApp com DDD? É por lá que a gente continua a conversa.' },
        { type: 'tag', tag: 'lead-agente' },
        { type: 'link', text: 'Pronto, {nome}! Recebemos seus dados e já te chamamos no WhatsApp. Enquanto isso, conheça a Techne:', url: 'https://technedigital.com.br' },
      ],
    },
    {
      id: uid('camp'), workspaceId, name: 'Comentário "EU QUERO" vira direct', active: true,
      trigger: { type: 'comment', keyword: 'EU QUERO' }, createdAt: now(), updatedAt: now(),
      steps: [
        { type: 'message', text: `Oi! Vi seu comentário no post da ${brand} 😊 Quer receber os detalhes por aqui mesmo?`, buttons: ['Quero saber mais', 'Agora não'] },
        { type: 'collect', field: 'email', prompt: 'Show! Me passa seu melhor e-mail que enviamos o material completo.' },
        { type: 'tag', tag: 'lead-comentario' },
        { type: 'link', text: 'Feito! O material vai para {email}. E se quiser automatizar o atendimento da sua empresa, fala com a gente:', url: 'https://technedigital.com.br' },
      ],
    },
  ];
}

function emptyInstagram() {
  return {
    status: 'disconnected', accountId: '', username: '', accessToken: '', method: '',
    connectedAt: null, availableAccounts: [],
    webhookSubscription: { status: 'unknown', fields: '', checkedAt: null, detail: '' },
  };
}
function normalizeInstagram(ig) {
  const base = emptyInstagram();
  if (!ig || typeof ig !== 'object') return base;
  return {
    ...base, ...ig,
    availableAccounts: Array.isArray(ig.availableAccounts) ? ig.availableAccounts : [],
    webhookSubscription: { ...base.webhookSubscription, ...(ig.webhookSubscription || {}) },
  };
}

function seedDb() {
  const workspace = {
    id: TECHNE_WORKSPACE_ID, name: 'Techne Digital', slug: 'techne-digital',
    active: true, isAdminWorkspace: true, createdAt: now(), instagram: emptyInstagram(),
  };
  return {
    version: 2,
    workspaces: [workspace],
    users: [],
    campaigns: starterCampaigns(TECHNE_WORKSPACE_ID, 'Techne Digital'),
    leads: [],
    conversations: [],
    audit: [],
  };
}

let db;
function loadDb() {
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { /* primeira execução */ }
  if (parsed && parsed.version === 2 && Array.isArray(parsed.workspaces)) {
    db = parsed;
  } else if (parsed && Array.isArray(parsed.campaigns)) {
    // Migração do MVP single-tenant: tudo vira o workspace da Techne.
    db = seedDb();
    db.campaigns = parsed.campaigns.map((c) => ({ ...c, workspaceId: TECHNE_WORKSPACE_ID }));
    db.leads = (parsed.leads || []).map((l) => ({ ...l, workspaceId: TECHNE_WORKSPACE_ID }));
    db.conversations = (parsed.conversations || []).map((c) => ({ ...c, workspaceId: TECHNE_WORKSPACE_ID }));
    audit(null, 'system.migration', 'Dados do MVP migrados para o workspace Techne Digital.');
    saveDb();
  } else {
    db = seedDb();
    saveDb();
  }
  ensureAdminUser();
}
function saveDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}

/* ================================================================== */
/* 3. Auth: scrypt, sessão assinada, limite de tentativas              */
/* ================================================================== */

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, passwordHash: hash };
}
function verifyPassword(password, user) {
  if (!user || !user.salt || !user.passwordHash) return false;
  const candidate = crypto.scryptSync(String(password || ''), user.salt, 64);
  const expected = Buffer.from(user.passwordHash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}
function sessionSecret() {
  // Sem SESSION_SECRET definido, deriva do hash do admin (nunca da senha pura).
  if (SESSION_SECRET) return SESSION_SECRET;
  const admin = db.users.find((u) => u.role === 'admin');
  return admin ? 'derived:' + admin.passwordHash : 'dev-only-secret';
}
function signPayload(obj) {
  const payload = Buffer.from(JSON.stringify(obj)).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifySigned(token) {
  if (!token || typeof token !== 'string') return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  if (sig.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return obj.exp && obj.exp > Date.now() ? obj : null;
  } catch { return null; }
}
function sessionCookie(user) {
  const token = signPayload({ uid: user.id, iat: Date.now(), exp: Date.now() + SESSION_TTL_MS });
  return `techne_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`;
}
function currentUser(req) {
  const match = /(?:^|;\s*)techne_session=([^;]+)/.exec(req.headers.cookie || '');
  const payload = match ? verifySigned(match[1]) : null;
  if (!payload) return null;
  const user = db.users.find((u) => u.id === payload.uid);
  if (!user || user.active === false) return null;
  if (user.role !== 'admin') {
    const ws = db.workspaces.find((w) => w.id === user.workspaceId);
    if (!ws || !ws.active) return null;
  }
  return user;
}

// Limite de tentativas de login por e-mail+IP, com bloqueio temporário.
const loginAttempts = new Map();
function loginBlocked(key) {
  const rec = loginAttempts.get(key);
  return Boolean(rec && rec.lockedUntil > Date.now());
}
function registerLoginFailure(key) {
  const rec = loginAttempts.get(key) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= LOGIN_MAX_ATTEMPTS) {
    rec.lockedUntil = Date.now() + LOGIN_LOCK_MS;
    rec.count = 0;
  }
  loginAttempts.set(key, rec);
}
function clearLoginFailures(key) { loginAttempts.delete(key); }

function ensureAdminUser() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return;
  const existing = db.users.find((u) => u.email === ADMIN_EMAIL);
  if (existing) {
    if (existing.role !== 'admin') { existing.role = 'admin'; existing.workspaceId = TECHNE_WORKSPACE_ID; saveDb(); }
    return;
  }
  const { salt, passwordHash } = hashPassword(ADMIN_PASSWORD);
  db.users.push({
    id: uid('user'), workspaceId: TECHNE_WORKSPACE_ID, role: 'admin',
    name: ADMIN_NAME, email: ADMIN_EMAIL, salt, passwordHash,
    active: true, mustChangePassword: false, createdAt: now(), lastLoginAt: null,
  });
  audit(null, 'system.admin_seed', `Administrador ${ADMIN_EMAIL} criado a partir das variáveis de ambiente.`);
  saveDb();
}

/* ================================================================== */
/* 4. Tenants: workspaces, usuários, isolamento e auditoria            */
/* ================================================================== */

function audit(user, action, detail, workspaceId) {
  db.audit.unshift({
    id: uid('audit'), at: now(),
    userId: user ? user.id : null,
    userEmail: user ? user.email : 'sistema',
    workspaceId: workspaceId || (user ? user.workspaceId : null),
    action, detail: String(detail || '').slice(0, 300),
  });
  db.audit = db.audit.slice(0, 500);
}

function publicWorkspace(ws) {
  const ig = ws.instagram || emptyInstagram();
  return {
    id: ws.id, name: ws.name, slug: ws.slug, active: ws.active,
    isAdminWorkspace: Boolean(ws.isAdminWorkspace), createdAt: ws.createdAt,
    instagram: {
      status: ig.status, accountId: ig.accountId, username: ig.username,
      method: ig.method, connectedAt: ig.connectedAt,
      hasToken: Boolean(ig.accessToken),
      availableAccounts: (ig.availableAccounts || []).map((a) => ({ id: String(a.id), username: a.username || '' })),
      webhookSubscription: ig.webhookSubscription || { status: 'unknown', fields: '', checkedAt: null, detail: '' },
    },
    counters: {
      campaigns: db.campaigns.filter((c) => c.workspaceId === ws.id).length,
      campaignsActive: db.campaigns.filter((c) => c.workspaceId === ws.id && c.active).length,
      leads: db.leads.filter((l) => l.workspaceId === ws.id).length,
      conversations: db.conversations.filter((c) => c.workspaceId === ws.id).length,
      users: db.users.filter((u) => u.workspaceId === ws.id).length,
    },
  };
}
function publicUser(user) {
  return {
    id: user.id, name: user.name, email: user.email, role: user.role,
    workspaceId: user.workspaceId, active: user.active !== false,
    mustChangePassword: Boolean(user.mustChangePassword),
    createdAt: user.createdAt, lastLoginAt: user.lastLoginAt,
  };
}

/*
 * Resolve o workspace de trabalho da requisição.
 * Cliente: sempre o próprio workspace (ignora qualquer parâmetro).
 * Admin: o workspace pedido em ?workspaceId= ou header x-workspace-id,
 * ou o workspace da Techne por padrão.
 */
function resolveWorkspace(req, url, user) {
  if (user.role !== 'admin') {
    return db.workspaces.find((w) => w.id === user.workspaceId) || null;
  }
  const requested = url.searchParams.get('workspaceId') || req.headers['x-workspace-id'];
  if (requested) return db.workspaces.find((w) => w.id === requested) || null;
  return db.workspaces.find((w) => w.id === TECHNE_WORKSPACE_ID) || db.workspaces[0] || null;
}
/* Um registro só é visível se pertence ao workspace resolvido.
 * Admin pode acessar qualquer workspace, mas sempre dentro do escopo
 * selecionado, para nunca misturar dados de clientes. */
function inScope(record, workspace) {
  return Boolean(record && workspace && record.workspaceId === workspace.id);
}

/* ================================================================== */
/* 5. Motor de fluxos                                                  */
/* ================================================================== */

function findCampaign(workspaceId, triggerType, text) {
  const t = normalize(text);
  return db.campaigns.find(
    (c) => c.workspaceId === workspaceId && c.active && c.trigger.type === triggerType &&
      c.trigger.keyword && t.includes(normalize(c.trigger.keyword))
  );
}
function renderText(text, data) {
  return String(text || '').replace(/\{(\w+)\}/g, (_, k) => data[k] || '');
}
function validateField(field, value) {
  const v = String(value || '').trim();
  if (field === 'email') {
    return isEmail(v)
      ? { ok: true, value: v.toLowerCase() }
      : { ok: false, error: 'Hmm, esse e-mail não parece válido. Pode conferir e mandar de novo?' };
  }
  if (field === 'whatsapp') {
    const digits = v.replace(/\D/g, '');
    const clean = digits.startsWith('55') && digits.length > 11 ? digits.slice(2) : digits;
    return clean.length === 10 || clean.length === 11
      ? { ok: true, value: clean }
      : { ok: false, error: 'Preciso do WhatsApp com DDD, só números. Exemplo: 11987654321' };
  }
  if (field === 'nome') {
    return v.length >= 2 ? { ok: true, value: v } : { ok: false, error: 'Pode me dizer seu nome?' };
  }
  return { ok: true, value: v };
}

function upsertLead(conv) {
  const d = conv.state.data || {};
  if (!d.nome && !d.whatsapp && !d.email) return null;
  let lead = db.leads.find((l) => l.conversationId === conv.id && l.workspaceId === conv.workspaceId);
  const campaign = db.campaigns.find((c) => c.id === conv.state.campaignId && c.workspaceId === conv.workspaceId);
  if (!lead) {
    lead = {
      id: uid('lead'), workspaceId: conv.workspaceId, conversationId: conv.id,
      username: conv.username || '', channel: conv.channel, createdAt: now(), tags: [],
    };
    db.leads.unshift(lead);
  }
  lead.nome = d.nome || lead.nome || '';
  lead.whatsapp = d.whatsapp || lead.whatsapp || '';
  lead.email = d.email || lead.email || '';
  lead.interesse = d.interesse || lead.interesse || '';
  lead.campaignId = conv.state.campaignId || lead.campaignId || '';
  lead.campaignName = campaign ? campaign.name : lead.campaignName || '';
  for (const tag of conv.state.tags || []) if (!lead.tags.includes(tag)) lead.tags.push(tag);
  lead.updatedAt = now();
  return lead;
}

function runFlow(conv) {
  const replies = [];
  const campaign = db.campaigns.find((c) => c.id === conv.state.campaignId && c.workspaceId === conv.workspaceId);
  if (!campaign) {
    conv.state = { campaignId: null, stepIndex: 0, awaiting: null, data: {}, tags: [] };
    return replies;
  }
  while (conv.state.stepIndex < campaign.steps.length) {
    const step = campaign.steps[conv.state.stepIndex];
    if (step.type === 'message') {
      const buttons = (step.buttons || []).filter(Boolean);
      replies.push({ text: renderText(step.text, conv.state.data), buttons });
      conv.state.stepIndex += 1;
      if (buttons.length) { conv.state.awaiting = { type: 'button', buttons }; return replies; }
    } else if (step.type === 'collect') {
      replies.push({ text: renderText(step.prompt, conv.state.data), buttons: [] });
      conv.state.awaiting = { type: 'collect', field: step.field };
      conv.state.stepIndex += 1;
      return replies;
    } else if (step.type === 'tag') {
      if (step.tag && !conv.state.tags.includes(step.tag)) conv.state.tags.push(step.tag);
      conv.state.stepIndex += 1;
    } else if (step.type === 'link') {
      const text = renderText(step.text, conv.state.data);
      replies.push({ text: step.url ? `${text}\n${step.url}` : text, buttons: [] });
      conv.state.stepIndex += 1;
    } else {
      conv.state.stepIndex += 1;
    }
  }
  upsertLead(conv);
  conv.state.awaiting = null;
  conv.state.finishedAt = now();
  return replies;
}

function getOrCreateConversation(workspaceId, { userId, username, channel }) {
  let conv = db.conversations.find(
    (c) => c.workspaceId === workspaceId && c.userId === userId && c.channel === channel);
  if (!conv) {
    conv = {
      id: uid('conv'), workspaceId, userId, username: username || '', channel,
      messages: [], state: { campaignId: null, stepIndex: 0, awaiting: null, data: {}, tags: [] },
      createdAt: now(), updatedAt: now(),
    };
    db.conversations.unshift(conv);
  }
  if (username) conv.username = username;
  return conv;
}
function pushMessage(conv, from, text, buttons) {
  conv.messages.push({ from, text, buttons: buttons || [], at: now() });
  conv.updatedAt = now();
}

function startCampaignIfMatches(workspace, conv, triggerType, text) {
  const campaign = findCampaign(workspace.id, triggerType, text);
  if (!campaign) {
    if (triggerType === 'comment') return [];
    const fallback = db.campaigns.find((c) => c.workspaceId === workspace.id && c.active && c.trigger.type === 'direct');
    const keyword = fallback ? fallback.trigger.keyword : 'AGENTE';
    return [{
      text: `Olá! 👋 Sou o atendimento automático da ${workspace.name}. Manda ${keyword} que eu te mostro como funciona.`,
      buttons: [keyword],
    }];
  }
  conv.state = { campaignId: campaign.id, stepIndex: 0, awaiting: null, data: {}, tags: [] };
  return runFlow(conv);
}

/*
 * Coração do atendimento: usado pelo simulador e pelo webhook, sempre
 * dentro de um workspace. Nenhuma campanha de outro cliente é alcançada.
 */
function handleUserMessage(workspace, { userId, username, channel, triggerType, text }) {
  const conv = getOrCreateConversation(workspace.id, { userId, username, channel });
  pushMessage(conv, 'user', text);
  let replies = [];
  const awaiting = conv.state.awaiting;
  if (awaiting && awaiting.type === 'collect') {
    const result = validateField(awaiting.field, text);
    if (!result.ok) {
      replies = [{ text: result.error, buttons: [] }];
    } else {
      conv.state.data[awaiting.field] = result.value;
      conv.state.awaiting = null;
      upsertLead(conv);
      replies = runFlow(conv);
    }
  } else if (awaiting && awaiting.type === 'button') {
    const chosen = awaiting.buttons.find((b) => normalize(b) === normalize(text)) ||
      awaiting.buttons.find((b) => normalize(text).includes(normalize(b)));
    if (!chosen && triggerType === 'direct' && !findCampaign(workspace.id, 'direct', text)) {
      replies = [{ text: 'Pode tocar em uma das opções abaixo? 👇', buttons: awaiting.buttons }];
    } else if (chosen) {
      conv.state.data.interesse = chosen;
      conv.state.awaiting = null;
      replies = runFlow(conv);
    } else {
      conv.state = { campaignId: null, stepIndex: 0, awaiting: null, data: {}, tags: [] };
      replies = startCampaignIfMatches(workspace, conv, triggerType, text);
    }
  } else {
    replies = startCampaignIfMatches(workspace, conv, triggerType, text);
  }
  for (const r of replies) pushMessage(conv, 'bot', r.text, r.buttons);
  saveDb();
  return { conversation: conv, replies };
}

/* ================================================================== */
/* 6. Instagram/Meta: OAuth, envio e webhook roteado por workspace     */
/* ================================================================== */

// States de OAuth emitidos e ainda não usados (uso único, 10 minutos).
const pendingOAuthStates = new Map();
function pruneOAuthStates() {
  const t = Date.now();
  for (const [nonce, exp] of pendingOAuthStates) if (exp <= t) pendingOAuthStates.delete(nonce);
}
function sessionFingerprint(req) {
  const match = /(?:^|;\s*)techne_session=([^;]+)/.exec((req && req.headers.cookie) || '');
  return match ? crypto.createHash('sha256').update(match[1]).digest('hex').slice(0, 24) : '';
}
function oauthConfigured() {
  return Boolean(META_APP_ID && META_CONFIG_ID && META_REDIRECT_URI);
}
function metaMissingVars() {
  const missing = [];
  if (!META_APP_ID) missing.push('META_APP_ID');
  if (!META_APP_SECRET) missing.push('META_APP_SECRET');
  if (!META_CONFIG_ID) missing.push('META_CONFIG_ID');
  if (!META_REDIRECT_URI) missing.push('META_REDIRECT_URI');
  if (!META_VERIFY_TOKEN) missing.push('META_VERIFY_TOKEN');
  return missing;
}

/*
 * Login unificado da Meta: dialog/oauth com config_id da configuração
 * personalizada (permissões e ativo já definidos nela), sem scope.
 * O state é assinado, de uso único e ligado a workspace, usuário e sessão.
 */
function instagramOAuthUrl(req, workspace, user) {
  if (!oauthConfigured()) return null;
  pruneOAuthStates();
  const nonce = crypto.randomBytes(16).toString('hex');
  const exp = Date.now() + 10 * 60 * 1000;
  pendingOAuthStates.set(nonce, exp);
  const state = signPayload({
    purpose: 'instagram_oauth', workspaceId: workspace.id, userId: user.id,
    session: sessionFingerprint(req), nonce, exp,
  });
  const params = new URLSearchParams({
    client_id: META_APP_ID,
    config_id: META_CONFIG_ID,
    redirect_uri: META_REDIRECT_URI,
    response_type: 'code',
    prompt: 'login',
    state,
  });
  return `https://www.facebook.com/dialog/oauth?${params.toString()}`;
}
function consumeOAuthState(state) {
  pruneOAuthStates();
  if (!state || !state.nonce || !pendingOAuthStates.has(state.nonce)) return false;
  pendingOAuthStates.delete(state.nonce);
  return true;
}

async function graphFetch(pathWithQuery, { method = 'GET', token = '', body = null, form = null } = {}) {
  const headers = {};
  let payload;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  } else if (body !== null) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${META_GRAPH_BASE}/${GRAPH_API_VERSION}${pathWithQuery}`, {
    method, headers, body: payload,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
function graphErrorDetail(data, status) {
  const err = (data && data.error) || {};
  const parts = [];
  if (err.code) parts.push(`código ${err.code}`);
  if (err.message) parts.push(String(err.message).slice(0, 180));
  return parts.join(': ') || `HTTP ${status}`;
}

/*
 * Descobre as contas do Instagram atribuídas ao token (SUAT do login
 * unificado). Tenta a rota principal e equivalentes documentadas,
 * registrando no log só a rota e o resultado, nunca o token.
 */
async function discoverInstagramAccounts(accessToken) {
  const attempts = [
    { route: '/me/assigned_instagram_accounts?fields=id,username',
      extract: (d) => (d.data || []).map((a) => ({ id: String(a.id || ''), username: a.username || '' })) },
    { route: '/me/instagram_accounts?fields=id,username',
      extract: (d) => (d.data || []).map((a) => ({ id: String(a.id || ''), username: a.username || '' })) },
    { route: '/me/accounts?fields=id,name,instagram_business_account{id,username}',
      extract: (d) => (d.data || [])
        .map((p) => p.instagram_business_account)
        .filter(Boolean)
        .map((a) => ({ id: String(a.id || ''), username: a.username || '' })) },
  ];
  for (const attempt of attempts) {
    try {
      const { ok, status, data } = await graphFetch(attempt.route, { token: accessToken });
      const accounts = ok ? attempt.extract(data).filter((a) => a.id) : [];
      console.log(`[instagram] descoberta ${attempt.route.split('?')[0]}: HTTP ${status}, ${accounts.length} conta(s)`);
      if (accounts.length) return accounts;
    } catch (err) {
      console.log(`[instagram] descoberta ${attempt.route.split('?')[0]}: falha de rede (${err.message})`);
    }
  }
  return [];
}

/*
 * Troca o code do login unificado pelo token de usuário do sistema
 * (SUAT, sem expiração) e descobre as contas do Instagram dele.
 * O token fica guardado só no workspace e nunca é exibido nem logado.
 */
async function exchangeInstagramCode(code) {
  const params = new URLSearchParams({
    client_id: META_APP_ID, client_secret: META_APP_SECRET,
    redirect_uri: META_REDIRECT_URI, code,
  });
  const { ok, status, data } = await graphFetch(`/oauth/access_token?${params.toString()}`);
  if (!ok || !data.access_token) {
    console.error('[instagram] troca de code recusada:', graphErrorDetail(data, status));
    throw new Error('A Meta não aceitou o código de autorização.');
  }
  const accessToken = data.access_token;
  const accounts = await discoverInstagramAccounts(accessToken);
  return { accessToken, accounts };
}

/*
 * Assina a conta conectada nos webhooks do app. Sem isso o webhook pode
 * estar verificado no painel e mesmo assim não receber eventos da conta.
 */
async function subscribeInstagramWebhooks(workspace) {
  const ig = normalizeInstagram(workspace.instagram);
  workspace.instagram = ig;
  if (!ig.accessToken || !ig.accountId) {
    ig.webhookSubscription = {
      status: 'error', fields: WEBHOOK_FIELDS, checkedAt: now(),
      detail: 'Sem conta/token conectado para assinar.',
    };
    return ig.webhookSubscription;
  }
  try {
    const { ok, status, data } = await graphFetch(`/${encodeURIComponent(ig.accountId)}/subscribed_apps`, {
      method: 'POST', token: ig.accessToken, form: { subscribed_fields: WEBHOOK_FIELDS },
    });
    ig.webhookSubscription = ok && data.success !== false
      ? { status: 'ok', fields: WEBHOOK_FIELDS, checkedAt: now(), detail: 'Conta assinada nos campos do webhook.' }
      : { status: 'error', fields: WEBHOOK_FIELDS, checkedAt: now(), detail: graphErrorDetail(data, status) };
  } catch (err) {
    ig.webhookSubscription = {
      status: 'error', fields: WEBHOOK_FIELDS, checkedAt: now(),
      detail: `Falha de rede ao assinar: ${err.message}`.slice(0, 220),
    };
  }
  console.log(`[instagram] assinatura de webhook workspace=${workspace.slug}: ${ig.webhookSubscription.status}`);
  // No login via Facebook, a Meta também pode exigir a assinatura da Página
  // vinculada ao Instagram. Tentamos assinar a Página (campos de Página,
  // incluindo standby/handover) e registramos o resultado no log.
  try {
    const pages = await graphFetch('/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}', { token: ig.accessToken });
    const list = (pages.data && pages.data.data) || [];
    console.log(`[instagram] paginas vinculadas encontradas: ${list.length} (HTTP ${pages.status})`);
    for (const page of list) {
      const linkedId = page.instagram_business_account && String(page.instagram_business_account.id);
      if (linkedId && linkedId !== String(ig.accountId)) continue;
      const sub = await graphFetch(`/${encodeURIComponent(page.id)}/subscribed_apps`, {
        method: 'POST', token: page.access_token || ig.accessToken,
        form: { subscribed_fields: 'messages,messaging_postbacks,standby,messaging_handover' },
      });
      console.log(`[instagram] assinatura da pagina ${page.id}: HTTP ${sub.status} ${sub.ok ? 'ok' : graphErrorDetail(sub.data, sub.status)}`);
    }
  } catch (err) {
    console.log(`[instagram] assinatura da pagina: falha (${err.message})`);
  }
  return ig.webhookSubscription;
}

/*
 * Envia mensagem usando o token DO WORKSPACE dono da conversa, pelo
 * host do login unificado. Sem token, registra em modo simulação.
 */
async function sendInstagramMessage(workspace, recipient, { text, buttons }) {
  const ig = normalizeInstagram(workspace.instagram);
  const token = ig.accessToken;
  if (!token || !ig.accountId) {
    console.log(`[instagram:simulado] workspace=${workspace.slug} ->`, text,
      buttons && buttons.length ? `[botões: ${buttons.join(' | ')}]` : '');
    return { simulated: true };
  }
  const message = { text };
  if (buttons && buttons.length) {
    message.quick_replies = buttons.slice(0, 13).map((b) => ({
      content_type: 'text', title: String(b).slice(0, 20), payload: String(b).slice(0, 1000),
    }));
  }
  try {
    const { ok, status, data } = await graphFetch(`/${encodeURIComponent(ig.accountId)}/messages`, {
      method: 'POST', token, body: { recipient, message },
    });
    if (!ok) console.error(`[instagram] erro ao enviar (workspace=${workspace.slug}):`, graphErrorDetail(data, status));
    return data;
  } catch (err) {
    console.error(`[instagram] falha de rede ao enviar (workspace=${workspace.slug}):`, err.message);
    return { error: { message: err.message } };
  }
}

function workspaceByInstagramAccount(accountId) {
  if (!accountId) return null;
  return db.workspaces.find(
    (w) => w.active && w.instagram && String(w.instagram.accountId) === String(accountId)) || null;
}

function readRawBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1e6) { req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.alloc(0)));
  });
}
function validWebhookSignature(req, rawBody) {
  const header = String(req.headers['x-hub-signature-256'] || '');
  if (!header.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', META_APP_SECRET).update(rawBody).digest('hex');
  const given = header.slice('sha256='.length).trim().toLowerCase();
  return given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

async function handleWebhook(req, res, url) {
  if (req.method === 'GET') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (mode === 'subscribe' && META_VERIFY_TOKEN && token === META_VERIFY_TOKEN) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(challenge || '');
    }
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }
  if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
  const rawBody = await readRawBody(req);
  if (META_APP_SECRET && !validWebhookSignature(req, rawBody)) {
    console.error('[webhook] assinatura X-Hub-Signature-256 inválida; evento recusado.');
    return sendJson(res, 403, { ok: false, error: 'Assinatura inválida.' });
  }
  let body = {};
  try { body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {}; } catch { body = {}; }
  sendJson(res, 200, { ok: true }); // responde rápido para a Meta
  console.log(`[webhook] evento recebido: object=${body.object || '?'} entries=${(body.entry || []).length}`);
  try {
    for (const entry of body.entry || []) {
      for (const event of [...(entry.messaging || []), ...(entry.standby || [])]) {
        const accountId = entry.id || (event.recipient && event.recipient.id);
        const workspace = workspaceByInstagramAccount(accountId);
        console.log(`[webhook] direct entry=${entry.id || '?'} workspace=${workspace ? workspace.slug : 'NAO-ENCONTRADO'}`);
        if (!workspace) continue; // conta desconhecida ou workspace desativado
        const senderId = event.sender && event.sender.id;
        const text = (event.message && (event.message.text ||
          (event.message.quick_reply && event.message.quick_reply.payload))) ||
          (event.postback && (event.postback.payload || event.postback.title));
        if (!senderId || !text || (event.message && event.message.is_echo)) continue;
        const { replies } = handleUserMessage(workspace, {
          userId: 'ig:' + senderId, username: '', channel: 'instagram', triggerType: 'direct', text,
        });
        console.log(`[webhook] direct processado workspace=${workspace.slug} respostas=${replies.length}`);
        for (const reply of replies) {
          const sent = await sendInstagramMessage(workspace, { id: senderId }, reply);
          console.log(`[webhook] envio direct workspace=${workspace.slug}: ${sent && sent.message_id ? 'ok' : JSON.stringify(sent).slice(0, 160)}`);
        }
      }
      for (const change of entry.changes || []) {
        if (change.field !== 'comments') continue;
        const workspace = workspaceByInstagramAccount(entry.id);
        console.log(`[webhook] comentario entry=${entry.id || '?'} workspace=${workspace ? workspace.slug : 'NAO-ENCONTRADO'}`);
        if (!workspace) continue;
        const value = change.value || {};
        const from = value.from || {};
        if (!value.text || !from.id) continue;
        if (String(from.id) === String(workspace.instagram.accountId)) continue; // próprio comentário
        const { replies } = handleUserMessage(workspace, {
          userId: 'ig:' + from.id, username: from.username || '',
          channel: 'instagram', triggerType: 'comment', text: value.text,
        });
        for (let i = 0; i < replies.length; i++) {
          const recipient = i === 0 && value.id ? { comment_id: value.id } : { id: from.id };
          await sendInstagramMessage(workspace, recipient, replies[i]);
        }
      }
    }
  } catch (err) {
    console.error('[webhook] erro ao processar evento:', err.message);
  }
}

/* ================================================================== */
/* 7. Rotas da API                                                     */
/* ================================================================== */

function sendJson(res, status, obj, extraHeaders) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      if ((req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) {
        return resolve(Object.fromEntries(new URLSearchParams(data)));
      }
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
  });
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function sanitizeCampaign(input, workspaceId, existing) {
  const triggerType = input.trigger && input.trigger.type === 'comment' ? 'comment' : 'direct';
  const steps = Array.isArray(input.steps) ? input.steps.slice(0, 30).map((s) => {
    if (!s || typeof s !== 'object') return { type: 'message', text: '', buttons: [] };
    if (s.type === 'collect') {
      return {
        type: 'collect',
        field: ['nome', 'whatsapp', 'email'].includes(s.field) ? s.field : 'nome',
        prompt: String(s.prompt || '').slice(0, 1000),
      };
    }
    if (s.type === 'tag') return { type: 'tag', tag: String(s.tag || '').slice(0, 60) };
    if (s.type === 'link') {
      return { type: 'link', text: String(s.text || '').slice(0, 1000), url: String(s.url || '').slice(0, 500) };
    }
    return {
      type: 'message', text: String(s.text || '').slice(0, 1000),
      buttons: (Array.isArray(s.buttons) ? s.buttons : [])
        .map((b) => String(b).slice(0, 40)).filter(Boolean).slice(0, 6),
    };
  }) : [];
  return {
    id: existing ? existing.id : uid('camp'),
    workspaceId,
    name: String(input.name || 'Nova campanha').slice(0, 120),
    active: input.active !== false,
    trigger: { type: triggerType, keyword: String((input.trigger || {}).keyword || '').slice(0, 80) },
    steps,
    createdAt: existing ? existing.createdAt : now(),
    updatedAt: now(),
  };
}

function publicConversation(conv, full) {
  const base = {
    id: conv.id, username: conv.username, channel: conv.channel,
    updatedAt: conv.updatedAt,
    lastMessage: conv.messages.length ? conv.messages[conv.messages.length - 1] : null,
    campaignId: conv.state.campaignId, tags: conv.state.tags || [],
  };
  if (full) base.messages = conv.messages;
  return base;
}

function validateNewUser(body) {
  const name = String(body.name || '').trim().slice(0, 120);
  const email = cleanEmail(body.email);
  const password = String(body.password || '');
  if (name.length < 2) return { error: 'Informe o nome do usuário.' };
  if (!isEmail(email)) return { error: 'Informe um e-mail válido.' };
  if (password.length < 8) return { error: 'A senha precisa ter pelo menos 8 caracteres.' };
  if (db.users.some((u) => u.email === email)) return { error: 'Já existe um usuário com esse e-mail.' };
  return { name, email, password };
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const resource = parts[1];

  /* ---------- login / logout ---------- */
  if (resource === 'login' && req.method === 'POST') {
    const body = await readBody(req);
    const email = cleanEmail(body.email);
    const key = email + '|' + clientIp(req);
    const genericError = { ok: false, error: 'E-mail ou senha inválidos.' };
    if (loginBlocked(key)) {
      return sendJson(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.' });
    }
    const user = db.users.find((u) => u.email === email);
    const workspaceOk = user && (user.role === 'admin' ||
      db.workspaces.some((w) => w.id === user.workspaceId && w.active));
    if (!user || user.active === false || !workspaceOk || !verifyPassword(body.password, user)) {
      registerLoginFailure(key);
      audit(user || null, 'auth.login_failed', `Tentativa de login recusada para ${email || '(sem e-mail)'}.`);
      saveDb();
      return sendJson(res, 401, genericError);
    }
    clearLoginFailures(key);
    user.lastLoginAt = now();
    audit(user, 'auth.login', `${user.email} entrou na plataforma.`);
    saveDb();
    return sendJson(res, 200, { ok: true, user: publicUser(user) }, { 'Set-Cookie': sessionCookie(user) });
  }
  if (resource === 'logout' && req.method === 'POST') {
    return sendJson(res, 200, { ok: true }, {
      'Set-Cookie': 'techne_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0',
    });
  }

  const user = currentUser(req);
  if (!user) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
  const workspace = resolveWorkspace(req, url, user);
  if (!workspace) return sendJson(res, 404, { ok: false, error: 'Workspace não encontrado.' });

  if (resource === 'me' && req.method === 'GET') {
    return sendJson(res, 200, {
      user: publicUser(user),
      workspace: publicWorkspace(workspace),
      workspaces: user.role === 'admin' ? db.workspaces.map(publicWorkspace) : undefined,
    });
  }

  if (resource === 'change-password' && req.method === 'POST') {
    const body = await readBody(req);
    if (!verifyPassword(body.currentPassword, user)) {
      return sendJson(res, 401, { ok: false, error: 'Senha atual incorreta.' });
    }
    const next = String(body.newPassword || '');
    if (next.length < 8) return sendJson(res, 400, { ok: false, error: 'A nova senha precisa ter pelo menos 8 caracteres.' });
    const { salt, passwordHash } = hashPassword(next);
    user.salt = salt; user.passwordHash = passwordHash; user.mustChangePassword = false;
    audit(user, 'auth.password_changed', `${user.email} trocou a própria senha.`);
    saveDb();
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(user) });
  }

  /* ---------- administração de clientes (somente admin) ---------- */
  if (resource === 'admin') {
    if (user.role !== 'admin') return sendJson(res, 403, { ok: false, error: 'Acesso restrito ao administrador.' });

    if (parts[2] === 'clients' && req.method === 'GET' && !parts[3]) {
      return sendJson(res, 200, {
        clients: db.workspaces.map((ws) => ({
          ...publicWorkspace(ws),
          users: db.users.filter((u) => u.workspaceId === ws.id).map(publicUser),
        })),
      });
    }
    if (parts[2] === 'clients' && req.method === 'POST' && !parts[3]) {
      const body = await readBody(req);
      const workspaceName = String(body.workspaceName || '').trim().slice(0, 120);
      if (workspaceName.length < 2) return sendJson(res, 400, { ok: false, error: 'Informe o nome do cliente/empresa.' });
      const valid = validateNewUser(body);
      if (valid.error) return sendJson(res, 400, { ok: false, error: valid.error });
      let slug = slugify(workspaceName);
      if (db.workspaces.some((w) => w.slug === slug)) slug = slug + '-' + crypto.randomBytes(2).toString('hex');
      const ws = {
        id: uid('ws'), name: workspaceName, slug, active: true,
        isAdminWorkspace: false, createdAt: now(), instagram: emptyInstagram(),
      };
      const { salt, passwordHash } = hashPassword(valid.password);
      const clientUser = {
        id: uid('user'), workspaceId: ws.id, role: 'client', name: valid.name,
        email: valid.email, salt, passwordHash, active: true,
        mustChangePassword: true, createdAt: now(), lastLoginAt: null,
      };
      db.workspaces.push(ws);
      db.users.push(clientUser);
      db.campaigns.push(...starterCampaigns(ws.id, workspaceName));
      audit(user, 'admin.client_created', `Cliente "${workspaceName}" criado com usuário ${valid.email}.`, ws.id);
      saveDb();
      return sendJson(res, 201, { client: { ...publicWorkspace(ws), users: [publicUser(clientUser)] } });
    }
    if (parts[2] === 'clients' && parts[3]) {
      const ws = db.workspaces.find((w) => w.id === parts[3]);
      if (!ws) return sendJson(res, 404, { ok: false, error: 'Cliente não encontrado.' });
      if (req.method === 'PATCH' && !parts[4]) {
        const body = await readBody(req);
        if (typeof body.active === 'boolean' && !ws.isAdminWorkspace) {
          ws.active = body.active;
          audit(user, body.active ? 'admin.client_activated' : 'admin.client_deactivated',
            `Cliente "${ws.name}" ${body.active ? 'ativado' : 'desativado'}.`, ws.id);
        }
        if (typeof body.name === 'string' && body.name.trim().length >= 2) ws.name = body.name.trim().slice(0, 120);
        saveDb();
        return sendJson(res, 200, { client: publicWorkspace(ws) });
      }
      if (req.method === 'POST' && parts[4] === 'users') {
        const valid = validateNewUser(await readBody(req));
        if (valid.error) return sendJson(res, 400, { ok: false, error: valid.error });
        const { salt, passwordHash } = hashPassword(valid.password);
        const newUser = {
          id: uid('user'), workspaceId: ws.id, role: ws.isAdminWorkspace ? 'admin' : 'client',
          name: valid.name, email: valid.email, salt, passwordHash, active: true,
          mustChangePassword: true, createdAt: now(), lastLoginAt: null,
        };
        db.users.push(newUser);
        audit(user, 'admin.user_created', `Usuário ${valid.email} criado em "${ws.name}".`, ws.id);
        saveDb();
        return sendJson(res, 201, { user: publicUser(newUser) });
      }
    }
    if (parts[2] === 'audit' && req.method === 'GET') {
      return sendJson(res, 200, { audit: db.audit.slice(0, 200) });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  /* ---------- dashboard do workspace ---------- */
  if (resource === 'dashboard' && req.method === 'GET') {
    const campaigns = db.campaigns.filter((c) => c.workspaceId === workspace.id);
    const leads = db.leads.filter((l) => l.workspaceId === workspace.id);
    const conversations = db.conversations.filter((c) => c.workspaceId === workspace.id);
    const today = new Date().toISOString().slice(0, 10);
    const series = [];
    for (let i = 6; i >= 0; i--) {
      const day = new Date(Date.now() - i * 24 * 3600 * 1000).toISOString().slice(0, 10);
      series.push({
        day,
        leads: leads.filter((l) => (l.createdAt || '').startsWith(day)).length,
        conversations: conversations.filter((c) => (c.createdAt || '').startsWith(day)).length,
      });
    }
    return sendJson(res, 200, {
      workspace: publicWorkspace(workspace),
      campaignsTotal: campaigns.length,
      campaignsActive: campaigns.filter((c) => c.active).length,
      conversationsTotal: conversations.length,
      leadsTotal: leads.length,
      leadsToday: leads.filter((l) => (l.createdAt || '').startsWith(today)).length,
      series,
      recentLeads: leads.slice(0, 5),
      recentConversations: conversations.slice(0, 5).map((c) => publicConversation(c)),
    });
  }

  /* ---------- campanhas ---------- */
  if (resource === 'campaigns') {
    if (req.method === 'GET' && !parts[2]) {
      return sendJson(res, 200, { campaigns: db.campaigns.filter((c) => c.workspaceId === workspace.id) });
    }
    if (req.method === 'POST' && !parts[2]) {
      const campaign = sanitizeCampaign(await readBody(req), workspace.id);
      db.campaigns.unshift(campaign);
      audit(user, 'campaign.created', `Campanha "${campaign.name}" criada em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 201, { campaign });
    }
    const campaign = db.campaigns.find((c) => c.id === parts[2]);
    if (!inScope(campaign, workspace)) return sendJson(res, 404, { ok: false, error: 'Campanha não encontrada.' });
    if (req.method === 'GET') return sendJson(res, 200, { campaign });
    if (req.method === 'PUT') {
      const updated = sanitizeCampaign(await readBody(req), workspace.id, campaign);
      db.campaigns[db.campaigns.indexOf(campaign)] = updated;
      saveDb();
      return sendJson(res, 200, { campaign: updated });
    }
    if (req.method === 'DELETE') {
      db.campaigns = db.campaigns.filter((c) => c.id !== campaign.id);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[3] === 'toggle') {
      campaign.active = !campaign.active;
      campaign.updatedAt = now();
      audit(user, campaign.active ? 'campaign.activated' : 'campaign.paused',
        `Campanha "${campaign.name}" ${campaign.active ? 'ativada' : 'pausada'} em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { campaign });
    }
  }

  /* ---------- leads e conversas ---------- */
  if (resource === 'leads') {
    if (req.method === 'GET') {
      return sendJson(res, 200, { leads: db.leads.filter((l) => l.workspaceId === workspace.id) });
    }
    if (req.method === 'DELETE' && parts[2]) {
      const lead = db.leads.find((l) => l.id === parts[2]);
      if (!inScope(lead, workspace)) return sendJson(res, 404, { ok: false, error: 'Lead não encontrado.' });
      db.leads = db.leads.filter((l) => l.id !== lead.id);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
  }
  if (resource === 'conversations' && req.method === 'GET') {
    if (parts[2]) {
      const conv = db.conversations.find((c) => c.id === parts[2]);
      if (!inScope(conv, workspace)) return sendJson(res, 404, { ok: false, error: 'Conversa não encontrada.' });
      return sendJson(res, 200, { conversation: publicConversation(conv, true) });
    }
    return sendJson(res, 200, {
      conversations: db.conversations
        .filter((c) => c.workspaceId === workspace.id)
        .map((c) => publicConversation(c)),
    });
  }

  /* ---------- simulador (dentro do workspace) ---------- */
  if (resource === 'simulator' && parts[2] === 'message' && req.method === 'POST') {
    const body = await readBody(req);
    const sessionId = String(body.sessionId || uid('sim')).slice(0, 80);
    const triggerType = body.channel === 'comment' ? 'comment' : 'direct';
    const { conversation, replies } = handleUserMessage(workspace, {
      userId: 'sim:' + sessionId,
      username: String(body.username || 'seguidor.teste').slice(0, 60),
      channel: 'simulador', triggerType, text: String(body.text || '').slice(0, 1000),
    });
    return sendJson(res, 200, {
      sessionId, replies,
      conversation: publicConversation(conversation, true),
      leads: db.leads.filter((l) => l.workspaceId === workspace.id && l.conversationId === conversation.id),
    });
  }
  if (resource === 'simulator' && parts[2] === 'reset' && req.method === 'POST') {
    const body = await readBody(req);
    const userId = 'sim:' + String(body.sessionId || '');
    const conv = db.conversations.find((c) => c.workspaceId === workspace.id && c.userId === userId);
    if (conv) {
      db.conversations = db.conversations.filter((c) => c.id !== conv.id);
      db.leads = db.leads.filter((l) => !(l.workspaceId === workspace.id && l.conversationId === conv.id));
      saveDb();
    }
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- conexão Instagram do workspace ---------- */
  if (resource === 'instagram') {
    if (req.method === 'GET' && !parts[2]) {
      return sendJson(res, 200, {
        workspace: publicWorkspace(workspace),
        oauthConfigured: oauthConfigured(),
        metaMissingVars: metaMissingVars(),
        meta: user.role === 'admin'
          ? { appId: META_APP_ID || null, configId: META_CONFIG_ID || null, redirectUri: META_REDIRECT_URI || null }
          : undefined,
        webhookPath: '/webhook/instagram',
        webhookFields: WEBHOOK_FIELDS,
        verifyTokenConfigured: Boolean(META_VERIFY_TOKEN),
        verifyToken: user.role === 'admin' ? (META_VERIFY_TOKEN || null) : undefined,
      });
    }
    if (req.method === 'POST' && parts[2] === 'manual') {
      const body = await readBody(req);
      const accountId = String(body.accountId || '').trim().slice(0, 64);
      const accessToken = String(body.accessToken || '').trim();
      const username = String(body.username || '').trim().replace(/^@/, '').slice(0, 64);
      if (!accountId || !accessToken) {
        return sendJson(res, 400, { ok: false, error: 'Informe o ID da conta do Instagram e o token de acesso.' });
      }
      const conflict = db.workspaces.find(
        (w) => w.id !== workspace.id && w.instagram && String(w.instagram.accountId) === accountId);
      if (conflict) return sendJson(res, 409, { ok: false, error: 'Essa conta do Instagram já está conectada a outro cliente.' });
      // Valida o token na Meta antes de guardar: token malformado ou de outro
      // tipo (ex.: token de verificação do webhook) é recusado aqui, com
      // mensagem clara, em vez de quebrar depois na assinatura do webhook.
      try {
        const check = await graphFetch('/me?fields=id', { token: accessToken });
        if (!check.ok) {
          return sendJson(res, 400, { ok: false,
            error: 'A Meta recusou esse token (' + graphErrorDetail(check.data, check.status) + '). ' +
              'Confira se é um token de acesso válido da conta, ou use o botão Conectar Instagram (login oficial).' });
        }
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: 'Não consegui validar o token na Meta agora. Tente de novo em instantes.' });
      }
      workspace.instagram = {
        ...emptyInstagram(), status: 'connected', accountId, username, accessToken,
        method: 'manual', connectedAt: now(),
      };
      await subscribeInstagramWebhooks(workspace);
      audit(user, 'instagram.connected_manual',
        `Instagram @${username || accountId} conectado manualmente em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
    if (req.method === 'POST' && parts[2] === 'resubscribe') {
      const ig = normalizeInstagram(workspace.instagram);
      if (ig.status !== 'connected' || !ig.accessToken) {
        return sendJson(res, 400, { ok: false, error: 'Conecte o Instagram antes de assinar o webhook.' });
      }
      workspace.instagram = ig;
      const subscription = await subscribeInstagramWebhooks(workspace);
      audit(user, 'instagram.webhook_resubscribe',
        `Assinatura de webhook refeita em "${workspace.name}": ${subscription.status}.`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: subscription.status === 'ok', workspace: publicWorkspace(workspace) });
    }
    if (req.method === 'POST' && parts[2] === 'select') {
      const body = await readBody(req);
      const accountId = String(body.accountId || '').trim();
      const ig = normalizeInstagram(workspace.instagram);
      const chosen = (ig.availableAccounts || []).find((a) => String(a.id) === accountId);
      if (!chosen) return sendJson(res, 404, { ok: false, error: 'Conta não está entre as disponíveis neste espaço.' });
      const conflict = db.workspaces.find(
        (w) => w.id !== workspace.id && w.instagram && String(w.instagram.accountId) === accountId);
      if (conflict) return sendJson(res, 409, { ok: false, error: 'Essa conta do Instagram já está conectada a outro cliente.' });
      const previous = ig.accountId ? { id: ig.accountId, username: ig.username || '' } : null;
      ig.availableAccounts = ig.availableAccounts.filter((a) => String(a.id) !== accountId);
      if (previous) ig.availableAccounts.push(previous);
      ig.accountId = String(chosen.id);
      ig.username = chosen.username || '';
      ig.status = 'connected';
      workspace.instagram = ig;
      await subscribeInstagramWebhooks(workspace);
      audit(user, 'instagram.account_selected',
        `Conta @${ig.username || ig.accountId} selecionada em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
    if (req.method === 'DELETE' && !parts[2]) {
      workspace.instagram = emptyInstagram();
      audit(user, 'instagram.disconnected', `Instagram desconectado de "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
  }

  if (resource === 'settings' && req.method === 'GET') {
    return sendJson(res, 200, {
      workspace: publicWorkspace(workspace),
      oauthConfigured: oauthConfigured(),
      metaMissingVars: metaMissingVars(),
      meta: user.role === 'admin'
        ? { appId: META_APP_ID || null, configId: META_CONFIG_ID || null, redirectUri: META_REDIRECT_URI || null }
        : undefined,
      webhookPath: '/webhook/instagram',
      webhookFields: WEBHOOK_FIELDS,
      verifyTokenConfigured: Boolean(META_VERIFY_TOKEN),
      graphApiVersion: GRAPH_API_VERSION,
    });
  }

  return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
}

/* ---------- OAuth do Instagram (redirect + callback) ---------- */

function handleInstagramConnect(req, res, url) {
  const user = currentUser(req);
  if (!user) { res.writeHead(302, { Location: '/?login=1' }); return res.end(); }
  const workspace = resolveWorkspace(req, url, user);
  if (!workspace) { res.writeHead(404); return res.end('Workspace não encontrado.'); }
  const oauthUrl = instagramOAuthUrl(req, workspace, user);
  if (!oauthUrl) { res.writeHead(302, { Location: '/?instagram=nao-configurado' }); return res.end(); }
  res.writeHead(302, { Location: oauthUrl });
  res.end();
}

async function handleInstagramCallback(req, res, url) {
  const fail = (reason) => { res.writeHead(302, { Location: '/?instagram=erro&motivo=' + encodeURIComponent(reason) }); res.end(); };
  const code = url.searchParams.get('code');
  const state = verifySigned(url.searchParams.get('state') || '');
  if (!code || !state || state.purpose !== 'instagram_oauth') return fail('autorizacao-invalida');
  if (!consumeOAuthState(state)) return fail('autorizacao-expirada-ou-reutilizada');
  const workspace = db.workspaces.find((w) => w.id === state.workspaceId && w.active);
  const user = db.users.find((u) => u.id === state.userId);
  const sessionUser = currentUser(req);
  if (!workspace || !user || !sessionUser || sessionUser.id !== user.id ||
      (state.session && state.session !== sessionFingerprint(req))) {
    return fail('workspace-invalido');
  }
  if (!META_APP_SECRET) return fail('app-secret-nao-configurado');
  try {
    const result = await exchangeInstagramCode(code);
    if (!result.accounts.length) return fail('conta-nao-identificada');
    const [first, ...rest] = result.accounts;
    const conflict = db.workspaces.find(
      (w) => w.id !== workspace.id && w.instagram && String(w.instagram.accountId) === String(first.id));
    if (conflict) return fail('conta-ja-conectada-a-outro-cliente');
    workspace.instagram = {
      ...emptyInstagram(), status: 'connected',
      accountId: String(first.id), username: first.username || '',
      accessToken: result.accessToken, method: 'oauth', connectedAt: now(),
      availableAccounts: rest.map((a) => ({ id: String(a.id), username: a.username || '' })),
    };
    await subscribeInstagramWebhooks(workspace);
    audit(user, 'instagram.connected_oauth',
      `Instagram @${first.username || first.id} conectado via login unificado em "${workspace.name}"` +
      (rest.length ? ` (+${rest.length} conta(s) disponível(is) para seleção)` : '') +
      `. Webhook: ${workspace.instagram.webhookSubscription.status}.`, workspace.id);
    saveDb();
    res.writeHead(302, { Location: '/?instagram=conectado' });
    res.end();
  } catch (err) {
    console.error('[instagram] falha no callback OAuth:', err.message);
    fail('troca-de-token-falhou');
  }
}

/* ================================================================== */
/* 8. Interface web                                                    */
/* ================================================================== */

const PAGE = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Techne Automações — Automação de Instagram para empresas</title>
<meta name="description" content="Campanhas, fluxos e leads do Instagram em um só lugar. Techne Digital.">
<style>
  :root{
    --bg:#040b1c;--bg2:#07142e;--panel:rgba(13,28,58,.72);--panel-solid:#0b1b3a;
    --cyan:#22d3ee;--violet:#8b5cf6;--pink:#e879f9;--text:#ffffff;--muted:#a7bde0;
    --border:rgba(96,140,220,.28);--ok:#34d399;--warn:#fbbf24;--danger:#fb7185;
    --radius:18px;--shadow:0 24px 60px rgba(0,0,0,.45);
  }
  *{box-sizing:border-box}
  html,body{margin:0;padding:0}
  body{font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--text);
    background:
      radial-gradient(1100px 560px at 88% -12%,rgba(139,92,246,.34),transparent 60%),
      radial-gradient(900px 480px at -10% 0%,rgba(34,211,238,.22),transparent 55%),
      radial-gradient(700px 500px at 55% 115%,rgba(232,121,249,.14),transparent 60%),
      linear-gradient(160deg,var(--bg2),var(--bg) 55%);
    min-height:100vh;-webkit-font-smoothing:antialiased}
  a{color:var(--cyan)}
  button{font:inherit}
  ::selection{background:rgba(34,211,238,.4)}

  /* ---------- layout ---------- */
  .shell{display:grid;grid-template-columns:264px 1fr;min-height:100vh}
  .sidebar{position:sticky;top:0;height:100vh;padding:26px 18px;display:flex;flex-direction:column;gap:6px;
    background:linear-gradient(180deg,rgba(10,24,52,.92),rgba(6,15,36,.92));border-right:1px solid var(--border);backdrop-filter:blur(14px)}
  .brand{padding:2px 10px 20px}
  .brand .logo{font-weight:950;letter-spacing:.16em;font-size:19px;line-height:1.15}
  .brand .logo span{background:linear-gradient(90deg,var(--cyan),var(--violet));-webkit-background-clip:text;background-clip:text;color:transparent}
  .brand small{display:block;letter-spacing:.34em;font-size:9.5px;color:var(--muted);margin-top:5px;font-weight:800}
  .nav-item{display:flex;align-items:center;gap:12px;width:100%;text-align:left;background:transparent;border:1px solid transparent;
    color:var(--muted);border-radius:13px;padding:11px 13px;cursor:pointer;font-weight:750;transition:all .18s ease}
  .nav-item:hover{color:#fff;background:rgba(34,211,238,.08);transform:translateX(2px)}
  .nav-item.active{color:#04101f;background:linear-gradient(90deg,var(--cyan),var(--violet));box-shadow:0 10px 26px rgba(56,150,248,.35)}
  .nav-item .ico{width:20px;text-align:center;font-size:16px}
  .side-foot{margin-top:auto;padding:14px 10px 0;border-top:1px solid var(--border);color:var(--muted);font-size:12px;line-height:1.6}
  .main{padding:26px 34px 70px;max-width:1240px;width:100%;margin:0 auto}
  .topbar{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:8px}
  .crumb{color:var(--muted);font-weight:800;letter-spacing:.14em;font-size:11px;text-transform:uppercase}
  .user-chip{display:flex;align-items:center;gap:12px;background:var(--panel);border:1px solid var(--border);
    border-radius:999px;padding:7px 8px 7px 16px;backdrop-filter:blur(10px)}
  .avatar{width:34px;height:34px;border-radius:50%;display:grid;place-items:center;font-weight:950;color:#04101f;
    background:linear-gradient(135deg,var(--cyan),var(--violet))}
  h1{font-size:clamp(28px,4vw,40px);margin:8px 0 8px;letter-spacing:-.02em;line-height:1.08}
  h1 .grad{background:linear-gradient(90deg,var(--cyan),var(--violet),var(--pink));-webkit-background-clip:text;background-clip:text;color:transparent}
  .subtitle{color:var(--muted);font-size:16px;margin:0 0 26px;max-width:720px;line-height:1.55}
  h2{font-size:19px;margin:0 0 12px;letter-spacing:-.01em}

  /* ---------- componentes ---------- */
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(215px,1fr));gap:16px}
  .card{background:linear-gradient(180deg,rgba(20,40,82,.78),var(--panel));border:1px solid var(--border);
    border-radius:var(--radius);padding:22px;box-shadow:var(--shadow);backdrop-filter:blur(12px)}
  .card.hover{transition:transform .18s ease,border-color .18s ease}
  .card.hover:hover{transform:translateY(-3px);border-color:rgba(34,211,238,.55)}
  .metric{font-size:42px;font-weight:950;letter-spacing:-.03em;line-height:1}
  .metric-label{color:var(--muted);font-weight:750;margin-top:8px;font-size:14px}
  .metric-delta{margin-top:10px;font-size:12.5px;font-weight:800;color:var(--ok)}
  .hero{position:relative;overflow:hidden;border-radius:24px;padding:34px;margin-bottom:22px;
    background:linear-gradient(120deg,rgba(34,211,238,.20),rgba(139,92,246,.26) 55%,rgba(232,121,249,.18)),var(--panel-solid);
    border:1px solid rgba(125,170,255,.4);box-shadow:var(--shadow)}
  .hero:after{content:"";position:absolute;right:-90px;top:-90px;width:300px;height:300px;border-radius:50%;
    background:radial-gradient(circle,rgba(34,211,238,.5),transparent 65%);filter:blur(10px)}
  .hero h1{margin-top:0;position:relative;z-index:1}
  .hero p{position:relative;z-index:1;color:#dbeafe;max-width:640px;line-height:1.6;margin:0 0 20px}
  .btn{display:inline-flex;align-items:center;gap:8px;background:linear-gradient(90deg,var(--cyan),var(--violet));
    color:#04101f;border:0;border-radius:12px;padding:12px 20px;font-weight:900;cursor:pointer;
    box-shadow:0 12px 28px rgba(56,150,248,.35);transition:transform .15s ease,box-shadow .15s ease;text-decoration:none}
  .btn:hover{transform:translateY(-1px);box-shadow:0 16px 34px rgba(56,150,248,.45)}
  .btn.ghost{background:rgba(34,211,238,.06);color:var(--cyan);border:1px solid rgba(34,211,238,.6);box-shadow:none}
  .btn.danger{background:rgba(251,113,133,.08);color:var(--danger);border:1px solid rgba(251,113,133,.6);box-shadow:none}
  .btn.small{padding:8px 13px;font-size:13px;border-radius:10px}
  .badge{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:4px 11px;font-size:12px;font-weight:850}
  .badge.on{background:rgba(52,211,153,.16);color:var(--ok);border:1px solid rgba(52,211,153,.65)}
  .badge.off{background:rgba(251,113,133,.12);color:var(--danger);border:1px solid rgba(251,113,133,.55)}
  .badge.neutral{background:rgba(167,189,224,.12);color:var(--muted);border:1px solid var(--border)}
  .tag{display:inline-block;background:rgba(139,92,246,.22);border:1px solid rgba(167,139,250,.7);color:#e9d5ff;
    border-radius:999px;padding:2px 10px;font-size:12px;font-weight:750;margin:2px}
  table{width:100%;border-collapse:collapse}
  th,td{text-align:left;padding:12px 9px;border-bottom:1px solid rgba(96,140,220,.18);vertical-align:top}
  th{color:var(--muted);font-size:11.5px;letter-spacing:.1em;text-transform:uppercase}
  tr:last-child td{border-bottom:0}
  .row{display:flex;gap:14px;flex-wrap:wrap}.row>*{flex:1;min-width:190px}
  .muted{color:var(--muted)} .warn{color:var(--warn);font-weight:800}
  input,select,textarea{width:100%;background:rgba(4,13,32,.75);color:var(--text);border:1px solid var(--border);
    border-radius:12px;padding:12px 14px;margin:6px 0 15px;font:inherit;outline:none;transition:border-color .15s ease,box-shadow .15s ease}
  input:focus,select:focus,textarea:focus{border-color:var(--cyan);box-shadow:0 0 0 3px rgba(34,211,238,.22)}
  label{font-weight:800;font-size:13px;color:var(--muted);letter-spacing:.02em}
  code{background:rgba(4,13,32,.8);border:1px solid var(--border);border-radius:9px;padding:4px 9px;word-break:break-all;font-size:13px}
  .step{border:1px dashed rgba(96,140,220,.45);border-radius:15px;padding:16px;margin-bottom:13px;background:rgba(4,13,32,.45)}
  .empty{text-align:center;padding:44px 22px;color:var(--muted)}
  .empty .big{font-size:44px;margin-bottom:10px}
  .empty h2{color:#fff}
  .hidden{display:none!important}
  .banner{border-radius:15px;padding:15px 18px;margin-bottom:18px;font-weight:750;line-height:1.5;
    background:rgba(251,191,36,.13);border:1px solid rgba(251,191,36,.6);color:#fde68a}
  .banner.ok{background:rgba(52,211,153,.13);border-color:rgba(52,211,153,.6);color:#a7f3d0}
  .banner.err{background:rgba(251,113,133,.13);border-color:rgba(251,113,133,.6);color:#fecdd3}
  #toast{position:fixed;right:22px;bottom:22px;z-index:60;background:linear-gradient(90deg,var(--cyan),var(--violet));
    color:#04101f;font-weight:900;border-radius:14px;padding:14px 19px;box-shadow:var(--shadow);
    opacity:0;transform:translateY(12px);pointer-events:none;transition:all .25s ease;max-width:min(420px,90vw)}
  #toast.show{opacity:1;transform:none}

  /* ---------- gráfico ---------- */
  .chart{display:flex;align-items:flex-end;gap:12px;height:170px;padding-top:16px}
  .bar-wrap{flex:1;display:flex;flex-direction:column;align-items:center;gap:9px;height:100%;justify-content:flex-end}
  .bar{width:min(46px,80%);border-radius:10px 10px 4px 4px;min-height:5px;
    background:linear-gradient(180deg,var(--cyan),var(--violet));box-shadow:0 8px 22px rgba(56,150,248,.4);
    transition:height .5s ease}
  .bar-label{color:var(--muted);font-size:11.5px;font-weight:800;text-transform:capitalize}
  .bar-value{font-weight:950;font-size:14px}

  /* ---------- simulador ---------- */
  .chat{max-width:580px;margin:0 auto;background:linear-gradient(180deg,rgba(16,34,72,.92),rgba(8,20,46,.95));
    border:1px solid var(--border);border-radius:26px;padding:20px;min-height:460px;display:flex;flex-direction:column;box-shadow:var(--shadow)}
  .chat-head{display:flex;align-items:center;gap:12px;padding-bottom:14px;border-bottom:1px solid var(--border);margin-bottom:14px}
  .msgs{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:9px;padding-bottom:12px;max-height:52vh}
  .msg{max-width:83%;padding:11px 15px;border-radius:19px;white-space:pre-wrap;line-height:1.5;animation:pop .22s ease}
  @keyframes pop{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  .msg.bot{background:rgba(30,55,105,.85);border:1px solid var(--border);align-self:flex-start;border-bottom-left-radius:6px}
  .msg.user{background:linear-gradient(90deg,var(--cyan),var(--violet));color:#04101f;font-weight:750;align-self:flex-end;border-bottom-right-radius:6px}
  .quick{display:flex;gap:8px;flex-wrap:wrap;align-self:flex-start}
  .quick button{background:rgba(34,211,238,.07);border:1px solid var(--cyan);color:var(--cyan);
    border-radius:999px;padding:8px 14px;cursor:pointer;font-weight:850;transition:all .15s ease}
  .quick button:hover{background:var(--cyan);color:#04101f}
  .composer{display:flex;gap:9px}.composer input{margin:0}
  .conv{cursor:pointer}.conv:hover td{background:rgba(34,211,238,.06)}

  /* ---------- login ---------- */
  #login{position:fixed;inset:0;z-index:50;display:grid;grid-template-columns:1.15fr 1fr;
    background:radial-gradient(900px 600px at 15% 10%,rgba(139,92,246,.4),transparent 60%),
      radial-gradient(800px 520px at 90% 90%,rgba(34,211,238,.32),transparent 55%),var(--bg)}
  .login-hero{padding:56px;display:flex;flex-direction:column;justify-content:center}
  .login-hero h1{font-size:clamp(38px,5.4vw,64px);max-width:620px}
  .login-hero p{color:#c7d8f5;font-size:18px;line-height:1.65;max-width:540px}
  .login-points{display:grid;gap:13px;margin-top:30px;max-width:520px}
  .login-point{display:flex;gap:13px;align-items:flex-start;background:rgba(13,28,58,.55);
    border:1px solid var(--border);border-radius:15px;padding:15px 17px;backdrop-filter:blur(10px)}
  .login-point b{display:block;margin-bottom:2px}
  .login-point span{color:var(--muted);font-size:14px;line-height:1.5}
  .login-side{display:grid;place-items:center;padding:30px}
  .login-card{width:min(420px,94vw);background:rgba(10,24,52,.82);border:1px solid rgba(125,170,255,.42);
    border-radius:24px;padding:34px;box-shadow:var(--shadow);backdrop-filter:blur(16px)}
  .login-card .btn{width:100%;justify-content:center;padding:14px}
  .signature{letter-spacing:.3em;font-size:10px;color:var(--muted);font-weight:850;margin-top:26px;text-align:center}

  @media (max-width:900px){
    .shell{grid-template-columns:1fr}
    .sidebar{position:static;height:auto;flex-direction:row;flex-wrap:wrap;align-items:center}
    .brand{padding-bottom:6px;width:100%}
    .nav-item{width:auto}
    .side-foot{display:none}
    .main{padding:20px 18px 60px}
    #login{grid-template-columns:1fr;overflow-y:auto}
    .login-hero{padding:36px 26px 6px}
    .login-points{display:none}
  }
</style>
</head>
<body>

<div id="login" class="hidden">
  <section class="login-hero">
    <div class="brand"><div class="logo">TECHNE <span>AUTOMAÇÕES</span></div><small>TECHNE DIGITAL</small></div>
    <h1>Seu Instagram vendendo <span class="grad">enquanto você dorme.</span></h1>
    <p>Campanhas por palavra-chave, respostas automáticas no direct e nos comentários, captura de leads e caixa de entrada — tudo em um painel só, para a sua empresa e para os seus clientes.</p>
    <div class="login-points">
      <div class="login-point"><div>⚡</div><div><b>Resposta em segundos</b><span>Comentário ou direct com a palavra-chave vira conversa automática na hora.</span></div></div>
      <div class="login-point"><div>🎯</div><div><b>Leads organizados</b><span>Nome, WhatsApp e e-mail coletados no fluxo, com tags e origem da campanha.</span></div></div>
      <div class="login-point"><div>🔒</div><div><b>Cada cliente no seu espaço</b><span>Contas separadas, login próprio e Instagram conectado por cliente.</span></div></div>
    </div>
  </section>
  <section class="login-side">
    <div class="login-card">
      <h2 style="font-size:26px;margin-bottom:6px">Bem-vindo de volta</h2>
      <p class="muted" style="margin:0 0 22px;line-height:1.55">Entre com o e-mail e a senha da sua conta Techne Automações.</p>
      <label>E-mail</label>
      <input type="email" id="loginEmail" autocomplete="username" placeholder="voce@empresa.com.br">
      <label>Senha</label>
      <input type="password" id="loginPassword" autocomplete="current-password" placeholder="Sua senha"
        onkeydown="if(event.key==='Enter')doLogin()">
      <p id="loginError" class="warn" style="min-height:20px;margin:0 0 10px"></p>
      <button class="btn" onclick="doLogin()">Entrar na plataforma →</button>
      <div class="signature">TECHNE DIGITAL · SEJA NOTADO. SEJA LEMBRADO.</div>
    </div>
  </section>
</div>

<div class="shell hidden" id="shell">
  <aside class="sidebar">
    <div class="brand"><div class="logo">TECHNE <span>AUTOMAÇÕES</span></div><small>TECHNE DIGITAL</small></div>
    <nav id="nav" style="display:contents"></nav>
    <div class="side-foot">
      Automação oficial via API da Meta.<br>
      <strong style="color:#fff">Seja Notado. Seja Lembrado.</strong>
    </div>
  </aside>
  <div class="main">
    <div class="topbar">
      <div>
        <div class="crumb" id="crumb">Techne Automações</div>
        <div id="workspacePicker"></div>
      </div>
      <div class="user-chip" id="userChip"></div>
    </div>
    <div id="banner"></div>
    <main id="app">Carregando…</main>
  </div>
</div>
<div id="toast"></div>

<script>
var state={section:'dashboard',me:null,workspaceId:null,campaigns:[],editing:null,
  simSession:null,simChannel:'direct',simMessages:[],clients:[]};
var SECTIONS=[
  ['dashboard','Dashboard','▦'],['campaigns','Campanhas e fluxos','⚡'],
  ['inbox','Caixa de entrada','✉'],['leads','Leads','◎'],
  ['simulator','Simulador','◐'],['instagram','Instagram','⬢'],
  ['clients','Clientes','♟',true],['audit','Auditoria','☰',true],
  ['settings','Minha conta','⚙']
];
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){
  return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function fmtDate(s){if(!s)return'';return new Date(s).toLocaleString('pt-BR')}
function initials(name){return String(name||'?').trim().split(/\\s+/).slice(0,2)
  .map(function(p){return p[0]}).join('').toUpperCase()}
function toast(msg){var t=document.getElementById('toast');t.textContent=msg;
  t.classList.add('show');setTimeout(function(){t.classList.remove('show')},3400)}
function scoped(path){
  if(state.me&&state.me.user.role==='admin'&&state.workspaceId){
    return path+(path.indexOf('?')>=0?'&':'?')+'workspaceId='+encodeURIComponent(state.workspaceId);
  }
  return path;
}
async function api(path,opts){
  var res=await fetch(path,Object.assign({headers:{'Content-Type':'application/json'}},opts||{}));
  var data=await res.json().catch(function(){return{}});
  if(res.status===401&&path!=='/api/login'){showLogin();throw new Error('nao autenticado')}
  if(!res.ok)throw new Error(data.error||('Erro '+res.status));
  return data;
}
function showLogin(){
  document.getElementById('login').classList.remove('hidden');
  document.getElementById('shell').classList.add('hidden');
}
async function doLogin(){
  var email=document.getElementById('loginEmail').value;
  var password=document.getElementById('loginPassword').value;
  try{
    await api('/api/login',{method:'POST',body:JSON.stringify({email:email,password:password})});
    document.getElementById('loginError').textContent='';
    await boot();
  }catch(e){document.getElementById('loginError').textContent=e.message}
}
async function logout(){await fetch('/api/logout',{method:'POST'});location.reload()}
async function boot(){
  try{
    state.me=await api('/api/me');
  }catch(e){showLogin();return}
  document.getElementById('login').classList.add('hidden');
  document.getElementById('shell').classList.remove('hidden');
  if(state.me.user.role==='admin'&&!state.workspaceId)state.workspaceId=state.me.workspace.id;
  var params=new URLSearchParams(location.search);
  var ig=params.get('instagram');
  var banner=document.getElementById('banner');
  if(ig==='conectado')banner.innerHTML='<div class="banner ok">Instagram conectado com sucesso. Suas campanhas já podem responder por essa conta.</div>';
  else if(ig==='erro')banner.innerHTML='<div class="banner err">Não foi possível conectar o Instagram ('+esc(params.get('motivo')||'erro')+'). Tente de novo ou use a conexão manual.</div>';
  else if(ig==='nao-configurado')banner.innerHTML='<div class="banner">A conexão automática ainda não foi configurada no servidor (META_APP_ID/META_CONFIG_ID/META_REDIRECT_URI). Use a conexão manual por enquanto.</div>';
  else if(state.me.user.mustChangePassword)banner.innerHTML='<div class="banner">Você entrou com uma senha temporária. Troque sua senha em <strong>Minha conta</strong> para manter o acesso seguro.</div>';
  if(ig)history.replaceState(null,'','/');
  renderChrome();
  render();
}
function renderChrome(){
  var isAdmin=state.me.user.role==='admin';
  document.getElementById('nav').innerHTML=SECTIONS
    .filter(function(s){return !s[3]||isAdmin})
    .map(function(s){
      return '<button class="nav-item '+(state.section===s[0]?'active':'')+'" onclick="go(\\''+s[0]+'\\')">'
        +'<span class="ico">'+s[2]+'</span>'+s[1]+'</button>';
    }).join('');
  var ws=state.me.workspace;
  document.getElementById('crumb').textContent=isAdmin?'Painel do administrador':'Painel do cliente';
  document.getElementById('workspacePicker').innerHTML=isAdmin
    ? '<select style="width:auto;margin:8px 0 0;padding:9px 12px" onchange="switchWorkspace(this.value)">'
      +state.me.workspaces.map(function(w){
        return '<option value="'+w.id+'"'+(w.id===state.workspaceId?' selected':'')+'>'
          +esc(w.name)+(w.active?'':' (desativado)')+'</option>'}).join('')+'</select>'
    : '<div style="font-weight:900;font-size:19px;margin-top:4px">'+esc(ws.name)+'</div>';
  document.getElementById('userChip').innerHTML=
    '<div><div style="font-weight:850;font-size:14px">'+esc(state.me.user.name)+'</div>'
    +'<div class="muted" style="font-size:12px">'+esc(state.me.user.email)+'</div></div>'
    +'<div class="avatar">'+esc(initials(state.me.user.name))+'</div>'
    +'<button class="btn ghost small" onclick="logout()">Sair</button>';
}
function switchWorkspace(id){state.workspaceId=id;state.editing=null;state.simSession=null;state.simMessages=[];render()}
function go(section){state.section=section;state.editing=null;render()}
async function render(){
  renderChrome();
  var el=document.getElementById('app');
  try{
    if(state.section==='dashboard')await viewDashboard(el);
    else if(state.section==='campaigns')await viewCampaigns(el);
    else if(state.section==='inbox')await viewInbox(el);
    else if(state.section==='leads')await viewLeads(el);
    else if(state.section==='simulator')viewSimulator(el);
    else if(state.section==='instagram')await viewInstagram(el);
    else if(state.section==='clients')await viewClients(el);
    else if(state.section==='audit')await viewAudit(el);
    else if(state.section==='settings')viewSettings(el);
  }catch(e){
    if(e.message!=='nao autenticado')
      el.innerHTML='<div class="card empty"><div class="big">⚠</div><h2>Algo não carregou</h2><p>'+esc(e.message)+'</p></div>';
  }
}
function metric(v,label,delta){
  return '<div class="card hover"><div class="metric">'+esc(v)+'</div><div class="metric-label">'+esc(label)+'</div>'
    +(delta?'<div class="metric-delta">'+esc(delta)+'</div>':'')+'</div>';
}
async function viewDashboard(el){
  var d=await api(scoped('/api/dashboard'));
  var max=Math.max.apply(null,d.series.map(function(s){return s.leads+s.conversations}).concat([1]));
  var chart=d.series.map(function(s){
    var total=s.leads+s.conversations;
    var day=new Date(s.day+'T12:00:00').toLocaleDateString('pt-BR',{weekday:'short'}).replace('.','');
    return '<div class="bar-wrap"><div class="bar-value">'+total+'</div>'
      +'<div class="bar" style="height:'+Math.max(4,Math.round(total/max*118))+'px" title="'+s.leads+' leads, '+s.conversations+' conversas"></div>'
      +'<div class="bar-label">'+esc(day)+'</div></div>';
  }).join('');
  var ig=d.workspace.instagram;
  el.innerHTML='<div class="hero"><h1>Olá, '+esc(state.me.user.name.split(' ')[0])+' 👋</h1>'
    +'<p>Você está no espaço <strong>'+esc(d.workspace.name)+'</strong>. '
    +(ig.status==='connected'
      ? 'O Instagram <strong>@'+esc(ig.username||ig.accountId)+'</strong> está conectado e as campanhas ativas já respondem automaticamente.'
      : 'Conecte o Instagram deste cliente para as campanhas começarem a responder de verdade. Enquanto isso, teste tudo no Simulador.')
    +'</p><button class="btn" onclick="go(\\'campaigns\\')">Ver campanhas</button> '
    +'<button class="btn ghost" onclick="go(\\'instagram\\')">'+(ig.status==='connected'?'Gerenciar Instagram':'Conectar Instagram')+'</button></div>'
    +'<div class="grid">'
    +metric(d.campaignsActive+' / '+d.campaignsTotal,'Campanhas ativas')
    +metric(d.conversationsTotal,'Conversas registradas')
    +metric(d.leadsTotal,'Leads capturados')
    +metric(d.leadsToday,'Leads hoje',d.leadsToday?'▲ capturando agora':'')
    +'</div>'
    +'<div class="row" style="margin-top:16px"><div class="card" style="flex:1.4"><h2>Movimento dos últimos 7 dias</h2>'
    +'<p class="muted" style="margin:0">Leads + conversas por dia neste espaço.</p><div class="chart">'+chart+'</div></div>'
    +'<div class="card"><h2>Leads recentes</h2>'
    +(d.recentLeads.length?d.recentLeads.map(function(l){
      return '<p><strong>'+esc(l.nome||l.username||'Sem nome')+'</strong> <span class="muted">'+esc(l.whatsapp||l.email||'')+'</span><br>'
        +'<span class="muted">'+esc(l.campaignName)+' · '+fmtDate(l.createdAt)+'</span></p>'}).join('')
      :'<div class="empty"><div class="big">◎</div><p>Nenhum lead ainda.<br>Teste uma campanha no Simulador.</p></div>')
    +'</div></div>';
}
async function viewCampaigns(el){
  var d=await api(scoped('/api/campaigns'));state.campaigns=d.campaigns;
  if(state.editing!==null){viewCampaignEditor(el);return}
  el.innerHTML='<h1>Campanhas e <span class="grad">fluxos</span></h1>'
    +'<p class="subtitle">Cada campanha espera uma palavra-chave e conduz a conversa até virar lead. Ative, pause e ajuste quando quiser.</p>'
    +'<p><button class="btn" onclick="newCampaign()">+ Nova campanha</button></p>'
    +(d.campaigns.length?d.campaigns.map(function(c){
      return '<div class="card hover" style="margin-bottom:14px"><div class="row"><div><h2>'+esc(c.name)+'</h2>'
        +'<p class="muted" style="margin:0">Gatilho: '+(c.trigger.type==='comment'?'comentário em post':'direct')
        +' com <strong style="color:#fff">'+esc(c.trigger.keyword)+'</strong> · '+c.steps.length+' passos</p></div>'
        +'<div style="flex:0 0 auto"><span class="badge '+(c.active?'on':'off')+'">● '+(c.active?'Ativa':'Pausada')+'</span></div></div>'
        +'<div style="margin-top:14px;display:flex;gap:9px;flex-wrap:wrap">'
        +'<button class="btn ghost small" onclick="editCampaign(\\''+c.id+'\\')">Editar fluxo</button>'
        +'<button class="btn ghost small" onclick="toggleCampaign(\\''+c.id+'\\')">'+(c.active?'Pausar':'Ativar')+'</button>'
        +'<button class="btn danger small" onclick="deleteCampaign(\\''+c.id+'\\')">Excluir</button>'
        +'</div></div>';
    }).join('')
    :'<div class="card empty"><div class="big">⚡</div><h2>Nenhuma campanha ainda</h2><p>Crie a primeira e veja o Instagram trabalhando por você.</p></div>');
}
function newCampaign(){state.editing={name:'',active:true,trigger:{type:'direct',keyword:''},steps:[{type:'message',text:'',buttons:[]}]};render()}
function editCampaign(id){state.editing=JSON.parse(JSON.stringify(state.campaigns.find(function(c){return c.id===id})));render()}
async function toggleCampaign(id){await api(scoped('/api/campaigns/'+id+'/toggle'),{method:'POST'});toast('Campanha atualizada.');render()}
async function deleteCampaign(id){if(confirm('Excluir esta campanha?')){await api(scoped('/api/campaigns/'+id),{method:'DELETE'});toast('Campanha excluída.');render()}}
function stepFields(step,i){
  var type='<label>Tipo do passo</label><select onchange="setStepType('+i+',this.value)">'
    +[['message','💬 Mensagem'],['collect','✎ Coletar dado'],['tag','🏷 Aplicar tag'],['link','↗ Mensagem final com link']]
      .map(function(o){return '<option value="'+o[0]+'"'+(step.type===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select>';
  var body='';
  if(step.type==='message'){
    body='<label>Texto da mensagem</label><textarea rows="3" oninput="state.editing.steps['+i+'].text=this.value">'+esc(step.text)+'</textarea>'
      +'<label>Botões de resposta rápida (separados por vírgula, opcional)</label>'
      +'<input value="'+esc((step.buttons||[]).join(', '))+'" oninput="state.editing.steps['+i+'].buttons=this.value.split(\\',\\').map(function(b){return b.trim()}).filter(Boolean)">';
  }else if(step.type==='collect'){
    body='<label>Dado a coletar</label><select onchange="state.editing.steps['+i+'].field=this.value">'
      +[['nome','Nome'],['whatsapp','WhatsApp'],['email','E-mail']]
        .map(function(o){return '<option value="'+o[0]+'"'+(step.field===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select>'
      +'<label>Pergunta para o seguidor</label><input value="'+esc(step.prompt||'')+'" oninput="state.editing.steps['+i+'].prompt=this.value">';
  }else if(step.type==='tag'){
    body='<label>Tag aplicada ao lead</label><input value="'+esc(step.tag||'')+'" oninput="state.editing.steps['+i+'].tag=this.value" placeholder="ex.: lead-agente">';
  }else if(step.type==='link'){
    body='<label>Texto final (use {nome} ou {email} se quiser)</label><textarea rows="3" oninput="state.editing.steps['+i+'].text=this.value">'+esc(step.text||'')+'</textarea>'
      +'<label>Link</label><input value="'+esc(step.url||'')+'" oninput="state.editing.steps['+i+'].url=this.value" placeholder="https://...">';
  }
  return '<div class="step"><div class="row"><div>'+type+'</div>'
    +'<div style="flex:0 0 auto"><button class="btn danger small" onclick="removeStep('+i+')">Remover</button></div></div>'+body+'</div>';
}
function setStepType(i,type){
  var defaults={message:{type:'message',text:'',buttons:[]},collect:{type:'collect',field:'nome',prompt:''},
    tag:{type:'tag',tag:''},link:{type:'link',text:'',url:''}};
  state.editing.steps[i]=defaults[type];render();
}
function removeStep(i){state.editing.steps.splice(i,1);render()}
function addStep(){state.editing.steps.push({type:'message',text:'',buttons:[]});render()}
function viewCampaignEditor(el){
  var c=state.editing;
  el.innerHTML='<h1>'+(c.id?'Editar campanha':'Nova campanha')+'</h1>'
    +'<p class="subtitle">Monte a conversa passo a passo. O seguidor só vê mensagens naturais, com botões quando você quiser.</p>'
    +'<div class="card"><label>Nome da campanha</label><input value="'+esc(c.name)+'" oninput="state.editing.name=this.value" placeholder="ex.: AGENTE no direct">'
    +'<div class="row"><div><label>Gatilho</label><select onchange="state.editing.trigger.type=this.value">'
    +'<option value="direct"'+(c.trigger.type==='direct'?' selected':'')+'>Palavra-chave no direct</option>'
    +'<option value="comment"'+(c.trigger.type==='comment'?' selected':'')+'>Palavra-chave em comentário</option></select></div>'
    +'<div><label>Palavra-chave</label><input value="'+esc(c.trigger.keyword)+'" oninput="state.editing.trigger.keyword=this.value" placeholder="ex.: AGENTE"></div></div>'
    +'<h2 style="margin-top:18px">Passos do fluxo</h2>'+c.steps.map(stepFields).join('')
    +'<p><button class="btn ghost" onclick="addStep()">+ Adicionar passo</button></p>'
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:8px">'
    +'<button class="btn" onclick="saveCampaign()">Salvar campanha</button>'
    +'<button class="btn ghost" onclick="state.editing=null;render()">Cancelar</button></div></div>';
}
async function saveCampaign(){
  var c=state.editing;
  try{
    if(c.id)await api(scoped('/api/campaigns/'+c.id),{method:'PUT',body:JSON.stringify(c)});
    else await api(scoped('/api/campaigns'),{method:'POST',body:JSON.stringify(c)});
    state.editing=null;toast('Campanha salva.');render();
  }catch(e){toast(e.message)}
}
async function viewInbox(el){
  var d=await api(scoped('/api/conversations'));
  el.innerHTML='<h1>Caixa de <span class="grad">entrada</span></h1>'
    +'<p class="subtitle">Todas as conversas deste espaço, do simulador e do Instagram conectado.</p>'
    +'<div class="card">'
    +(d.conversations.length
      ? '<table><tr><th>Seguidor</th><th>Canal</th><th>Última mensagem</th><th>Tags</th><th>Atualizada</th></tr>'
        +d.conversations.map(function(c){
          return '<tr class="conv" onclick="openConversation(\\''+c.id+'\\')"><td><strong>@'+esc(c.username||'desconhecido')+'</strong></td>'
            +'<td><span class="badge neutral">'+esc(c.channel)+'</span></td>'
            +'<td>'+esc(c.lastMessage?c.lastMessage.text:'')+'</td>'
            +'<td>'+(c.tags||[]).map(function(t){return '<span class="tag">'+esc(t)+'</span>'}).join('')+'</td>'
            +'<td class="muted">'+fmtDate(c.updatedAt)+'</td></tr>'}).join('')+'</table>'
      : '<div class="empty"><div class="big">✉</div><h2>Nenhuma conversa ainda</h2><p>As conversas do simulador e do Instagram aparecem aqui.</p></div>')
    +'</div><div id="convDetail" style="margin-top:16px"></div>';
}
async function openConversation(id){
  var d=await api(scoped('/api/conversations/'+id));var c=d.conversation;
  document.getElementById('convDetail').innerHTML='<div class="card"><h2>@'+esc(c.username||'desconhecido')
    +' <span class="badge neutral">'+esc(c.channel)+'</span></h2>'
    +c.messages.map(function(m){
      return '<p><strong>'+(m.from==='bot'?'Automação':'Seguidor')+':</strong> '+esc(m.text)
        +' <span class="muted" style="font-size:12px">'+fmtDate(m.at)+'</span></p>'}).join('')
    +'</div>';
  document.getElementById('convDetail').scrollIntoView({behavior:'smooth'});
}
async function viewLeads(el){
  var d=await api(scoped('/api/leads'));
  el.innerHTML='<h1>Leads <span class="grad">capturados</span></h1>'
    +'<p class="subtitle">Contatos coletados pelos fluxos deste espaço, prontos para o comercial chamar.</p>'
    +'<div class="card">'
    +(d.leads.length
      ? '<table><tr><th>Nome</th><th>Contato</th><th>Interesse</th><th>Tags</th><th>Campanha</th><th>Data</th><th></th></tr>'
        +d.leads.map(function(l){
          return '<tr><td><strong>'+esc(l.nome||l.username||'Sem nome')+'</strong></td>'
            +'<td>'+esc(l.whatsapp||'')+(l.whatsapp&&l.email?'<br>':'')+esc(l.email||'')+'</td>'
            +'<td>'+esc(l.interesse||'')+'</td>'
            +'<td>'+(l.tags||[]).map(function(t){return '<span class="tag">'+esc(t)+'</span>'}).join('')+'</td>'
            +'<td>'+esc(l.campaignName||'')+'</td><td class="muted">'+fmtDate(l.createdAt)+'</td>'
            +'<td><button class="btn danger small" onclick="deleteLead(\\''+l.id+'\\')">Excluir</button></td></tr>'}).join('')+'</table>'
      : '<div class="empty"><div class="big">◎</div><h2>Nenhum lead ainda</h2><p>Quando um fluxo coletar nome, WhatsApp ou e-mail, o lead aparece aqui.</p></div>')
    +'</div>';
}
async function deleteLead(id){if(confirm('Excluir este lead?')){await api(scoped('/api/leads/'+id),{method:'DELETE'});render()}}
function viewSimulator(el){
  el.innerHTML='<h1>Simulador de <span class="grad">conversa</span></h1>'
    +'<p class="subtitle">Teste os fluxos deste espaço como se fosse um seguidor, sem precisar do Instagram. Experimente mandar <strong>AGENTE</strong> no direct ou comentar <strong>EU QUERO</strong>.</p>'
    +'<div class="row" style="max-width:580px;margin:0 auto 14px"><div><label>Origem da mensagem</label>'
    +'<select id="simChannel" onchange="state.simChannel=this.value">'
    +'<option value="direct"'+(state.simChannel==='direct'?' selected':'')+'>Direct</option>'
    +'<option value="comment"'+(state.simChannel==='comment'?' selected':'')+'>Comentário em post</option></select></div>'
    +'<div style="flex:0 0 auto;align-self:end"><button class="btn ghost" onclick="resetSimulator()">Reiniciar conversa</button></div></div>'
    +'<div class="chat"><div class="chat-head"><div class="avatar">◎</div><div>'
    +'<div style="font-weight:900">seguidor.teste</div><div class="muted" style="font-size:12.5px">simulação · nada é enviado ao Instagram</div></div></div>'
    +'<div class="msgs" id="simMsgs"></div>'
    +'<div class="composer"><input id="simInput" placeholder="Digite como seguidor…" onkeydown="if(event.key===\\'Enter\\')sendSimulator()">'
    +'<button class="btn" onclick="sendSimulator()">Enviar</button></div></div>';
  drawSimulator();
}
function drawSimulator(){
  var box=document.getElementById('simMsgs');if(!box)return;
  box.innerHTML=state.simMessages.map(function(m){
    var quick='';
    if(m.buttons&&m.buttons.length){
      quick='<div class="quick">'+m.buttons.map(function(b){
        return '<button onclick="quickReply(this.textContent)">'+esc(b)+'</button>'}).join('')+'</div>';
    }
    return '<div class="msg '+m.from+'">'+esc(m.text)+'</div>'+quick;
  }).join('')||'<div class="empty"><div class="big">◐</div><p>Nenhuma mensagem ainda.<br>Manda um <strong>AGENTE</strong> aí embaixo 👇</p></div>';
  box.scrollTop=box.scrollHeight;
}
async function sendSimulator(textOverride){
  var input=document.getElementById('simInput');
  var text=(textOverride||input.value||'').trim();if(!text)return;
  input.value='';
  state.simMessages.push({from:'user',text:text});drawSimulator();
  try{
    var d=await api(scoped('/api/simulator/message'),{method:'POST',
      body:JSON.stringify({sessionId:state.simSession,channel:state.simChannel,text:text,username:'seguidor.teste'})});
    state.simSession=d.sessionId;
    d.replies.forEach(function(r){state.simMessages.push({from:'bot',text:r.text,buttons:r.buttons})});
    if(!d.replies.length)state.simMessages.push({from:'bot',text:'(nenhuma campanha ativa casou com essa mensagem)'});
  }catch(e){state.simMessages.push({from:'bot',text:'Erro: '+e.message})}
  drawSimulator();
}
function quickReply(text){sendSimulator(text)}
async function resetSimulator(){
  if(state.simSession)await api(scoped('/api/simulator/reset'),{method:'POST',body:JSON.stringify({sessionId:state.simSession})});
  state.simSession=null;state.simMessages=[];drawSimulator();
}
async function viewInstagram(el){
  var s=await api(scoped('/api/instagram'));
  var ig=s.workspace.instagram;
  var webhookUrl=location.origin+s.webhookPath;
  var connectHref='/auth/instagram/connect'+(state.me.user.role==='admin'&&state.workspaceId
    ? '?workspaceId='+encodeURIComponent(state.workspaceId):'');
  el.innerHTML='<h1>Instagram <span class="grad">conectado</span></h1>'
    +'<p class="subtitle">Conecte a conta profissional de <strong>'+esc(s.workspace.name)+'</strong> para as campanhas responderem no direct e nos comentários de verdade, pela API oficial da Meta.</p>'
    +'<div class="card" style="margin-bottom:16px"><div class="row"><div>'
    +'<h2>'+(ig.status==='connected'?'@'+esc(ig.username||ig.accountId):'Nenhuma conta conectada')+'</h2>'
    +'<p class="muted" style="margin:0;line-height:1.6">'
    +(ig.status==='connected'
      ? 'Conectado '+(ig.method==='oauth'?'via login oficial da Meta':'manualmente')+' em '+fmtDate(ig.connectedAt)+'. O token fica guardado só neste espaço e nunca é exibido.'
      : 'Sem conexão, as campanhas funcionam no simulador e as respostas reais ficam em modo de registro.')
    +'</p></div><div style="flex:0 0 auto">'
    +(ig.status==='connected'?'<span class="badge on">● Conectado</span>':'<span class="badge off">● Desconectado</span>')
    +'</div></div>'
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:18px">'
    +(s.oauthConfigured
      ? '<a class="btn" href="'+connectHref+'">⬢ '+(ig.status==='connected'?'Reconectar Instagram':'Conectar Instagram')+'</a>'
      : '<span class="badge neutral">Conexão automática aguardando configuração do app Meta no servidor</span>')
    +(ig.status==='connected'?'<button class="btn ghost" onclick="resubscribeInstagram()">Reassinar webhook</button>':'')
    +(ig.status==='connected'?'<button class="btn danger" onclick="disconnectInstagram()">Desconectar</button>':'')
    +'</div>'
    +(ig.status==='connected'
      ? '<p class="muted" style="line-height:1.6;margin:14px 0 0">Assinatura de webhook da conta: '
        +((ig.webhookSubscription&&ig.webhookSubscription.status)==='ok'
          ? '<span class="badge on">● Ativa</span> campos '+esc(ig.webhookSubscription.fields||'')
          : '<span class="badge off">● '+(ig.webhookSubscription&&ig.webhookSubscription.status==='error'?'Com erro':'Não confirmada')+'</span> '
            +esc((ig.webhookSubscription&&ig.webhookSubscription.detail)||'Use “Reassinar webhook”.'))
        +'</p>'
      : '')
    +((ig.availableAccounts&&ig.availableAccounts.length)
      ? '<p class="muted" style="line-height:1.6;margin:14px 0 0">Outras contas autorizadas neste espaço:</p>'
        +ig.availableAccounts.map(function(a){
          return '<div style="display:flex;gap:10px;align-items:center;margin-top:8px"><span>@'+esc(a.username||a.id)+'</span>'
            +'<button class="btn ghost small" data-account-id="'+esc(a.id)+'" onclick="selectInstagramAccount(this.dataset.accountId)">Usar esta conta</button></div>'}).join('')
      : '')
    +'</div>'
    +'<div class="row"><div class="card"><h2>Conexão manual (contingência)</h2>'
    +'<p class="muted" style="line-height:1.6">Se o login oficial ainda não estiver liberado, cole o ID da conta profissional e um token de acesso gerado no painel da Meta. Ele é guardado sem exibição e usado só neste espaço.</p>'
    +'<label>ID da conta do Instagram</label><input id="igAccountId" placeholder="ex.: 17841400008460056">'
    +'<label>Usuário (@)</label><input id="igUsername" placeholder="ex.: techne.digital">'
    +'<label>Token de acesso</label><input id="igToken" type="password" autocomplete="off" placeholder="Cole o token aqui">'
    +'<button class="btn" onclick="connectManual()">Salvar conexão</button></div>'
    +'<div class="card"><h2>Webhook da Meta</h2>'
    +'<p class="muted" style="line-height:1.6">No app da Meta, cadastre esta URL e assine os campos <strong>messages</strong>, <strong>messaging_postbacks</strong> e <strong>comments</strong>. Os eventos são roteados automaticamente para o cliente dono da conta, e cada conta conectada é assinada nos webhooks pela plataforma.</p>'
    +(s.meta?'<p class="muted" style="line-height:1.6">App Meta: <code>'+esc(s.meta.appId||'não configurado')+'</code> · Configuração de login: <code>'+esc(s.meta.configId||'não configurada')+'</code><br>Redirect URI: <code>'+esc(s.meta.redirectUri||'não configurada')+'</code></p>':'')
    +((s.metaMissingVars&&s.metaMissingVars.length)?'<p class="muted">Variáveis faltando no servidor: <span class="warn">'+esc(s.metaMissingVars.join(', '))+'</span></p>':'')
    +'<label>URL do webhook</label><p><code>'+esc(webhookUrl)+'</code></p>'
    +(s.verifyToken
      ? '<label>Verify token</label><p><code>'+esc(s.verifyToken)+'</code></p>'
      : '<p class="muted">Verify token: '+(s.verifyTokenConfigured?'configurado no servidor.':'<span class="warn">META_VERIFY_TOKEN não definido no servidor.</span>')+'</p>')
    +'<p class="muted" style="line-height:1.6">Login unificado da Meta com a configuração personalizada do app. Permissões: <code>instagram_basic</code>, <code>instagram_manage_messages</code> e <code>instagram_manage_comments</code>.</p>'
    +'</div></div>';
}
async function connectManual(){
  try{
    await api(scoped('/api/instagram/manual'),{method:'POST',body:JSON.stringify({
      accountId:document.getElementById('igAccountId').value,
      username:document.getElementById('igUsername').value,
      accessToken:document.getElementById('igToken').value})});
    toast('Instagram conectado neste espaço.');render();
  }catch(e){toast(e.message)}
}
async function resubscribeInstagram(){
  try{
    var d=await api(scoped('/api/instagram/resubscribe'),{method:'POST',body:'{}'});
    toast(d.ok?'Webhook assinado para esta conta.':'A Meta recusou a assinatura; veja o status na tela.');
    render();
  }catch(e){toast(e.message)}
}
async function selectInstagramAccount(accountId){
  try{
    await api(scoped('/api/instagram/select'),{method:'POST',body:JSON.stringify({accountId:accountId})});
    toast('Conta do Instagram selecionada neste espaço.');render();
  }catch(e){toast(e.message)}
}
async function disconnectInstagram(){
  if(confirm('Desconectar o Instagram deste espaço? As campanhas param de responder de verdade.')){
    await api(scoped('/api/instagram'),{method:'DELETE'});toast('Instagram desconectado.');render();
  }
}
async function viewClients(el){
  var d=await api('/api/admin/clients');state.clients=d.clients;
  el.innerHTML='<h1>Clientes da <span class="grad">Techne</span></h1>'
    +'<p class="subtitle">Cada cliente tem o próprio espaço, login e Instagram conectado. Você enxerga e gerencia todos; eles só veem os dados deles.</p>'
    +'<div class="card" style="margin-bottom:16px"><h2>Cadastrar novo cliente</h2>'
    +'<div class="row"><div><label>Empresa / cliente</label><input id="newWsName" placeholder="ex.: Clínica Sorriso"></div>'
    +'<div><label>Nome do usuário</label><input id="newUserName" placeholder="ex.: Maria Silva"></div></div>'
    +'<div class="row"><div><label>E-mail de acesso</label><input id="newUserEmail" type="email" placeholder="maria@clinicasorriso.com.br"></div>'
    +'<div><label>Senha temporária</label><input id="newUserPassword" type="text" placeholder="Mínimo 8 caracteres"></div></div>'
    +'<p class="muted">O cliente troca a senha no primeiro acesso. Passe a temporária por um canal seguro.</p>'
    +'<button class="btn" onclick="createClient()">+ Cadastrar cliente</button></div>'
    +d.clients.map(function(c){
      var ig=c.instagram;
      return '<div class="card hover" style="margin-bottom:14px"><div class="row"><div>'
        +'<h2>'+esc(c.name)+(c.isAdminWorkspace?' <span class="badge neutral">Techne</span>':'')+'</h2>'
        +'<p class="muted" style="margin:0;line-height:1.7">'
        +(ig.status==='connected'
          ? 'Instagram <strong style="color:#fff">@'+esc(ig.username||ig.accountId)+'</strong> conectado'
          : 'Instagram não conectado')
        +' · '+c.counters.campaignsActive+'/'+c.counters.campaigns+' campanhas ativas'
        +' · '+c.counters.leads+' leads · '+c.counters.conversations+' conversas</p>'
        +'<p class="muted" style="margin:6px 0 0">'+c.users.map(function(u){
            return esc(u.name)+' &lt;'+esc(u.email)+'&gt;'+(u.mustChangePassword?' (senha temporária)':'')}).join('<br>')+'</p>'
        +'</div><div style="flex:0 0 auto;display:flex;flex-direction:column;gap:8px;align-items:flex-end">'
        +'<span class="badge '+(c.active?'on':'off')+'">● '+(c.active?'Ativo':'Desativado')+'</span>'
        +'<span class="badge '+(ig.status==='connected'?'on':'neutral')+'">⬢ '+(ig.status==='connected'?'Instagram conectado':'Sem Instagram')+'</span>'
        +'</div></div>'
        +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:14px">'
        +'<button class="btn ghost small" onclick="openClient(\\''+c.id+'\\')">Abrir espaço</button>'
        +(c.isAdminWorkspace?'':'<button class="btn '+(c.active?'danger':'ghost')+' small" onclick="toggleClient(\\''+c.id+'\\','+(!c.active)+')">'
          +(c.active?'Desativar cliente':'Reativar cliente')+'</button>')
        +'</div></div>';
    }).join('');
}
async function createClient(){
  try{
    await api('/api/admin/clients',{method:'POST',body:JSON.stringify({
      workspaceName:document.getElementById('newWsName').value,
      name:document.getElementById('newUserName').value,
      email:document.getElementById('newUserEmail').value,
      password:document.getElementById('newUserPassword').value})});
    toast('Cliente cadastrado com campanhas de exemplo.');render();
  }catch(e){toast(e.message)}
}
async function toggleClient(id,active){
  await api('/api/admin/clients/'+id,{method:'PATCH',body:JSON.stringify({active:active})});
  toast(active?'Cliente reativado.':'Cliente desativado: login e automações pausados.');render();
}
function openClient(id){state.workspaceId=id;state.section='dashboard';render()}
async function viewAudit(el){
  var d=await api('/api/admin/audit');
  el.innerHTML='<h1>Trilha de <span class="grad">auditoria</span></h1>'
    +'<p class="subtitle">Logins, cadastros, conexões e ativações — visível só para o administrador.</p>'
    +'<div class="card">'
    +(d.audit.length?'<table><tr><th>Quando</th><th>Quem</th><th>Ação</th><th>Detalhe</th></tr>'
      +d.audit.map(function(a){
        return '<tr><td class="muted">'+fmtDate(a.at)+'</td><td>'+esc(a.userEmail)+'</td>'
          +'<td><code>'+esc(a.action)+'</code></td><td>'+esc(a.detail)+'</td></tr>'}).join('')+'</table>'
      :'<div class="empty"><div class="big">☰</div><p>Nenhum registro ainda.</p></div>')
    +'</div>';
}
function viewSettings(el){
  var u=state.me.user;
  el.innerHTML='<h1>Minha <span class="grad">conta</span></h1>'
    +'<p class="subtitle">Seus dados de acesso à plataforma.</p>'
    +'<div class="row"><div class="card"><h2>Perfil</h2>'
    +'<p><strong>'+esc(u.name)+'</strong><br><span class="muted">'+esc(u.email)+'</span></p>'
    +'<p><span class="badge neutral">'+(u.role==='admin'?'Administrador Techne':'Cliente')+'</span> '
    +'<span class="badge neutral">'+esc(state.me.workspace.name)+'</span></p>'
    +'<p class="muted">Último acesso: '+fmtDate(u.lastLoginAt)+'</p></div>'
    +'<div class="card"><h2>Trocar senha</h2>'
    +(u.mustChangePassword?'<p class="warn">Você está com senha temporária. Troque agora.</p>':'')
    +'<label>Senha atual</label><input type="password" id="curPassword" autocomplete="current-password">'
    +'<label>Nova senha</label><input type="password" id="newPassword" autocomplete="new-password" placeholder="Mínimo 8 caracteres">'
    +'<button class="btn" onclick="changePassword()">Salvar nova senha</button></div></div>';
}
async function changePassword(){
  try{
    await api('/api/change-password',{method:'POST',body:JSON.stringify({
      currentPassword:document.getElementById('curPassword').value,
      newPassword:document.getElementById('newPassword').value})});
    toast('Senha trocada com sucesso.');
    document.getElementById('banner').innerHTML='';
    state.me=await api('/api/me');render();
  }catch(e){toast(e.message)}
}
boot();
</script>
</body>
</html>`;

/* ================================================================== */
/* Servidor                                                            */
/* ================================================================== */


const LEGAL_STYLE = `<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#050b1d;color:#e8ecf8;line-height:1.65}
header{padding:28px 24px;border-bottom:1px solid rgba(255,255,255,.12);background:linear-gradient(120deg,#071331,#0b1e4b)}
header .brand{font-weight:800;letter-spacing:.18em;font-size:13px;color:#22d3ee}
header h1{margin:8px 0 0;font-size:30px;color:#fff}
main{max-width:820px;margin:0 auto;padding:32px 24px 64px}
h2{color:#fff;margin:32px 0 8px;font-size:20px}p,li{color:#c7cfe6}a{color:#22d3ee}
.meta{color:#8fa0c4;font-size:14px}footer{max-width:820px;margin:0 auto;padding:0 24px 40px;color:#8fa0c4;font-size:13px;letter-spacing:.14em}
</style>`;
function legalPage(title, bodyHtml) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} — Techne Automações</title>${LEGAL_STYLE}</head><body><header><div class="brand">TECHNE DIGITAL</div><h1>${title}</h1></header><main>${bodyHtml}</main><footer>TECHNE AUTOMAÇÕES · TECHNE DIGITAL</footer></body></html>`;
}
const PRIVACY_PAGE = legalPage('Política de Privacidade', `
<p class="meta"><strong>Última atualização: 15 de dezembro de 2026</strong></p>
<p>A Techne Automações é uma plataforma da Techne Digital que permite a empresas automatizar o atendimento no Instagram: respostas automáticas a palavras-chave no direct e em comentários, coleta de dados de contato com consentimento e organização dos leads gerados.</p>
<h2>Quais dados tratamos</h2>
<ul>
<li><strong>Dados da conta conectada:</strong> quando uma empresa conecta o Instagram dela à plataforma, recebemos da Meta o identificador e o nome de usuário da conta profissional e um token de acesso, guardado de forma restrita e nunca exibido na interface. Usamos esse token apenas para operar as automações daquela empresa.</li>
<li><strong>Mensagens e comentários:</strong> recebemos, via webhook da Meta, as mensagens e os comentários dirigidos à conta conectada, para identificar a palavra-chave, executar o fluxo configurado pela empresa e registrar a conversa na caixa de entrada dela.</li>
<li><strong>Dados informados pelo lead:</strong> durante a conversa automatizada, a pessoa pode informar nome, WhatsApp e e-mail. Esses dados ficam disponíveis apenas para a empresa dona da conta do Instagram que ela contatou.</li>
<li><strong>Dados de acesso à plataforma:</strong> nome, e-mail e senha (guardada somente como hash) dos usuários cadastrados pela Techne Digital ou pela empresa cliente, além de registros de auditoria (logins, conexões e alterações administrativas).</li>
</ul>
<h2>Como usamos os dados</h2>
<p>Usamos os dados exclusivamente para: executar as automações configuradas pela empresa, responder às pessoas que interagiram com a conta dela, organizar leads e conversas, manter a segurança da plataforma e cumprir obrigações legais. Não vendemos dados pessoais e não usamos as mensagens para publicidade própria nem para treinar modelos de inteligência artificial.</p>
<h2>Compartilhamento</h2>
<p>Os dados de cada empresa ficam isolados no espaço dela e só são acessíveis aos usuários autorizados daquela empresa e à administração da Techne Digital. Compartilhamos dados apenas com a Meta (para operar a integração com o Instagram), com provedores de infraestrutura necessários para hospedar a plataforma e quando exigido por lei ou ordem de autoridade competente.</p>
<h2>Retenção e exclusão</h2>
<p>Mantemos os dados enquanto a empresa usar a plataforma. Ao encerrar o uso, ou mediante solicitação, excluímos os dados pessoais tratados, ressalvados os que precisarmos manter por obrigação legal. As instruções estão na página de <a href="/exclusao-de-dados">Exclusão de Dados</a>.</p>
<h2>Direitos do titular</h2>
<p>Nos termos da LGPD, você pode solicitar acesso, correção, anonimização ou exclusão dos seus dados, bem como informações sobre o tratamento, pelo e-mail <a href="mailto:marcelo@technedigital.com.br">marcelo@technedigital.com.br</a>. Se os dados foram coletados pela conta de uma empresa cliente, encaminharemos o pedido a ela, que é a controladora daqueles dados.</p>
<h2>Segurança</h2>
<p>Senhas são guardadas apenas como hash, sessões são assinadas, tokens do Instagram nunca são exibidos e os eventos recebidos da Meta são validados por assinatura criptográfica. O acesso é restrito por empresa (multi-tenant).</p>
<h2>Alterações</h2>
<p>Podemos atualizar esta política; a data no topo indica a versão vigente. Mudanças relevantes serão comunicadas aos clientes da plataforma.</p>
<p><strong>Contato:</strong> <a href="mailto:marcelo@technedigital.com.br">marcelo@technedigital.com.br</a></p>`);
const DELETION_PAGE = legalPage('Exclusão de Dados', `
<p>Se você interagiu com uma conta do Instagram que usa a Techne Automações, ou se é cliente da plataforma, pode pedir a exclusão dos seus dados pessoais a qualquer momento:</p>
<ol>
<li>Envie um e-mail para <a href="mailto:marcelo@technedigital.com.br">marcelo@technedigital.com.br</a> com o assunto <strong>"Exclusão de dados"</strong>, informando o seu nome de usuário do Instagram e, se souber, a empresa com a qual você interagiu.</li>
<li>Confirmaremos o recebimento e poderemos pedir uma verificação simples de identidade para evitar exclusões indevidas.</li>
<li>Excluiremos os dados pessoais associados (mensagens registradas, nome, WhatsApp e e-mail informados e demais registros) e confirmaremos a conclusão pelo mesmo e-mail.</li>
</ol>
<p>Empresas clientes que encerram o uso da plataforma também podem solicitar, pelo mesmo e-mail, a exclusão completa do espaço delas, incluindo a desconexão da conta do Instagram e a remoção do token de acesso guardado.</p>
<p>Você também pode revogar o acesso do aplicativo diretamente no Instagram, em <strong>Configurações → Apps e sites</strong>, o que interrompe imediatamente as automações daquela conta.</p>
<p>Veja também a nossa <a href="/privacidade">Política de Privacidade</a>.</p>`);

loadDb();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, app: 'Techne Automações' });
    }
    if (url.pathname === '/webhook/instagram') return await handleWebhook(req, res, url);
    if (url.pathname === '/auth/instagram/connect') return handleInstagramConnect(req, res, url);
    if (url.pathname === '/auth/instagram/callback') return await handleInstagramCallback(req, res, url);
    if (url.pathname === '/privacidade' || url.pathname === '/privacidade/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PRIVACY_PAGE);
    }
    if (url.pathname === '/exclusao-de-dados' || url.pathname === '/exclusao-de-dados/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(DELETION_PAGE);
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PAGE);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado.');
  } catch (err) {
    console.error('[server] erro:', err.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'Erro interno.' });
  }
});

server.listen(PORT, () => {
  console.log(`Techne Automações ouvindo na porta ${PORT} (dados em ${DATA_DIR})`);
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.log('Aviso: ADMIN_EMAIL/ADMIN_PASSWORD não definidos; nenhum administrador será criado e o login ficará indisponível.');
  }
  if (!SESSION_SECRET) console.log('Aviso: SESSION_SECRET não definido; usando segredo derivado. Defina um valor longo e aleatório em produção.');
  if (!oauthConfigured()) console.log('Aviso: login unificado do Instagram não configurado (META_APP_ID/META_CONFIG_ID/META_REDIRECT_URI); conexão manual disponível.');
});
