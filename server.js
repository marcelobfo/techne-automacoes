'use strict';
/* v2026-12-21 tres planos: Essencial 149, IA 249 destaque, Pro 499 multi-contas (3 IG/WA/FB) */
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
const { AsyncLocalStorage } = require('async_hooks');
const { execFile } = require('child_process');
const auditContext = new AsyncLocalStorage();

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
const META_WHATSAPP_CONFIG_ID = process.env.META_WHATSAPP_CONFIG_ID || '2365123007642952';
const META_WHATSAPP_REDIRECT_URI = process.env.META_WHATSAPP_REDIRECT_URI ||
  'https://automacoes.technedigital.com.br/auth/whatsapp/callback';
const GRAPH_API_VERSION = process.env.GRAPH_API_VERSION || 'v27.0';
// Base da Graph API; o override existe só para testes locais com mock.
const META_GRAPH_BASE = (process.env.META_GRAPH_BASE || 'https://graph.facebook.com').replace(/\/$/, '');
// Base da API da OpenAI; o override existe só para testes locais com mock.
const OPENAI_API_BASE = (process.env.OPENAI_API_BASE || 'https://api.openai.com').replace(/\/$/, '');
// Campos da assinatura DA CONTA (subscribed_apps). messaging_handover/standby
// são só do app (painel da Meta); a conta recusa esses campos (erro 100).
const WEBHOOK_FIELDS = 'messages,messaging_postbacks,comments';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const LOGIN_MAX_ATTEMPTS = Number(process.env.LOGIN_MAX_ATTEMPTS || 5);
const LOGIN_LOCK_MS = Number(process.env.LOGIN_LOCK_MS || 15 * 60 * 1000);
const TECHNE_WORKSPACE_ID = 'ws-techne';
// Upload de mídia dos agendamentos: arquivos em DATA_DIR/media, servidos
// publicamente em /media/<nome-aleatório> para a Meta baixar.
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const MEDIA_MAX_BYTES = (() => {
  const v = Number(process.env.MEDIA_MAX_BYTES || 0);
  return Number.isFinite(v) && v >= 1024 * 1024 ? Math.floor(v) : 100 * 1024 * 1024;
})();
// Opcional: base pública fixa (ex.: https://automacoes.technedigital.com.br).
// Sem ela, a URL é montada do Host da requisição (https fora de localhost).
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');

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

function emptyIntegrations() {
  return {
    webhook: { url: '', events: ['lead.criado', 'conversa.iniciada'] },
    whatsapp: { phoneNumberId: '', token: '', wabaId: '', label: '', displayPhone: '', verifiedName: '', method: '', connectedAt: null },
    whatsappNumbers: [],
    ai: { enabled: false, provider: 'openai', apiKey: '', model: '', instructions: '', goal: '', knowledge: '', knowledgeFiles: [],
      channels: { instagram: true, comments: false, whatsapp: false, messenger: false }, accountKeys: [] },
    calendar: { link: '', icalUrl: '', calendlyToken: '', calendlyEventType: '' },
    sheets: { url: '' },
    zapier: { url: '' },
    crm: { url: '', provider: '' },
    asaas: { apiKey: '', environment: 'sandbox', webhookToken: '' },
    googlePlaces: { apiKey: '' },
    emailSmtp: { host: '', port: 587, secure: false, user: '', pass: '', from: '' },
    quickReplies: ['Olá! Como posso ajudar?', 'Obrigado pelo contato! Já te respondo.', 'Pode me passar seu WhatsApp com DDD?'],
    followUp: { enabled: false, hours: 4, message: 'Oi {nome}! Passando para saber se ainda posso te ajudar. 😊' },
    businessHours: { enabled: false, start: '08:00', end: '18:00', days: [1, 2, 3, 4, 5],
      message: 'Olá! Nosso horário de atendimento é de segunda a sexta, das 8h às 18h. Deixe sua mensagem que respondemos assim que voltarmos. 🙏' },
    crmProviders: {
      rdstation: { apiKey: '', conversion: 'techne-automacoes' },
      mailchimp: { apiKey: '', listId: '' },
      activecampaign: { accountUrl: '', apiToken: '', tag: 'techne-automacoes' },
      leadlovers: { token: '', machineCode: '', sequenceCode: '' },
    },
  };
}
/* Modelo do agente: '' = automático (recomendado). gemini-2.0-* foi aposentado
 * pela Google (404) e o uso real caía no fallback 2.5 — normaliza para automático. */
const AI_DEFAULT_MODEL = { openai: 'gpt-4o-mini', gemini: 'gemini-2.5-flash', claude: 'claude-haiku-4-5-20251001' };
const AI_FALLBACK_MODELS = {
  openai: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1'],
  gemini: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'],
  claude: ['claude-haiku-4-5-20251001', 'claude-sonnet-4-5', 'claude-opus-4-5'],
};
function normalizeAiModel(provider, model) {
  const m = String(model || '').trim().slice(0, 80);
  if (provider === 'gemini' && /^gemini-2\.0/.test(m)) return '';
  return m;
}
function effectiveAiModel(provider, model) {
  return normalizeAiModel(provider, model) || AI_DEFAULT_MODEL[provider] || AI_DEFAULT_MODEL.openai;
}
function normalizeIntegrations(raw) {
  const base = emptyIntegrations();
  if (!raw || typeof raw !== 'object') return base;
  return {
    webhook: { ...base.webhook, ...(raw.webhook || {}),
      events: Array.isArray(raw.webhook && raw.webhook.events) ? raw.webhook.events : base.webhook.events },
    whatsapp: { ...base.whatsapp, ...(raw.whatsapp || {}) },
    whatsappNumbers: Array.isArray(raw.whatsappNumbers) ? raw.whatsappNumbers : [],
    ai: { ...base.ai, ...(raw.ai || {}),
      channels: { ...base.ai.channels, ...((raw.ai && raw.ai.channels) || {}) },
      accountKeys: Array.isArray(raw.ai && raw.ai.accountKeys) ? raw.ai.accountKeys.map(String).slice(0, 9) : [] },
    calendar: { ...base.calendar, ...(raw.calendar || {}) },
    asaas: { ...base.asaas, ...(raw.asaas || {}) },
    googlePlaces: { ...base.googlePlaces, ...(raw.googlePlaces || {}) },
    emailSmtp: { ...base.emailSmtp, ...(raw.emailSmtp || {}) },
    quickReplies: Array.isArray(raw.quickReplies) ? raw.quickReplies.map((q) => String(q).slice(0, 500)).slice(0, 20) : base.quickReplies,
    followUp: { ...base.followUp, ...(raw.followUp || {}) },
    businessHours: { ...base.businessHours, ...(raw.businessHours || {}),
      days: Array.isArray(raw.businessHours && raw.businessHours.days) ? raw.businessHours.days : base.businessHours.days },
    sheets: { ...base.sheets, ...(raw.sheets || {}) },
    zapier: { ...base.zapier, ...(raw.zapier || {}) },
    crm: { ...base.crm, ...(raw.crm || {}) },
    crmProviders: {
      rdstation: { ...base.crmProviders.rdstation, ...((raw.crmProviders || {}).rdstation || {}) },
      mailchimp: { ...base.crmProviders.mailchimp, ...((raw.crmProviders || {}).mailchimp || {}) },
      activecampaign: { ...base.crmProviders.activecampaign, ...((raw.crmProviders || {}).activecampaign || {}) },
      leadlovers: { ...base.crmProviders.leadlovers, ...((raw.crmProviders || {}).leadlovers || {}) },
    },
  };
}
function getIntegrations(workspace) {
  workspace.integrations = normalizeIntegrations(workspace.integrations);
  const ai = workspace.integrations.ai;
  ai.model = normalizeAiModel(ai.provider, ai.model);
  return workspace.integrations;
}
/* Visão pública das integrações: segredos NUNCA saem daqui, só o status. */
function publicIntegrations(workspace) {
  const it = getIntegrations(workspace);
  return {
    webhook: { url: it.webhook.url, events: it.webhook.events, configured: Boolean(it.webhook.url) },
    whatsapp: { phoneNumberId: it.whatsapp.phoneNumberId, wabaId: it.whatsapp.wabaId || '', hasToken: Boolean(it.whatsapp.token),
      label: it.whatsapp.label || '', displayPhone: it.whatsapp.displayPhone || '',
      verifiedName: it.whatsapp.verifiedName || '', method: it.whatsapp.method || '',
      connectedAt: it.whatsapp.connectedAt || null,
      embedded: { appId: META_APP_ID, configId: META_WHATSAPP_CONFIG_ID,
        configured: Boolean(META_APP_ID && META_WHATSAPP_CONFIG_ID) },
      configured: Boolean(it.whatsapp.phoneNumberId && it.whatsapp.token) },
    accountLimits: planAccountLimits(workspace),
    whatsappNumbers: (it.whatsappNumbers || []).map((n) => ({ id: n.id, label: n.label || '', displayPhone: n.displayPhone || '', verifiedName: n.verifiedName || '', method: n.method || '', paused: Boolean(n.paused), primary: Boolean(n.primary),
      phoneNumberId: n.phoneNumberId || '', wabaId: n.wabaId || '', hasToken: Boolean(n.token),
      configured: Boolean(n.phoneNumberId && n.token) })),
    ai: { enabled: Boolean(it.ai.enabled), provider: it.ai.provider || 'openai',
      model: it.ai.model || '',
      effectiveProvider: resolveAi(workspace).provider || 'openai',
      effectiveModel: effectiveAiModel(resolveAi(workspace).provider, resolveAi(workspace).model),
      instructions: it.ai.instructions || '', goal: it.ai.goal || '', knowledge: it.ai.knowledge || '',
      goalReachedCount: db.conversations.filter((c) => c.workspaceId === workspace.id && c.goalReached).length,
      knowledgeFiles: (Array.isArray(it.ai.knowledgeFiles) ? it.ai.knowledgeFiles : [])
        .map((f) => ({ name: f.name, size: f.size, text: f.text })),
      hasApiKey: Boolean(resolveAi(workspace).apiKey),
      ownApiKey: Boolean(it.ai.apiKey), aiUsage: aiUsageStatus(workspace),
      channels: { instagram: true, comments: false, whatsapp: false, messenger: false, ...(it.ai.channels || {}) },
      accountKeys: Array.isArray(it.ai.accountKeys) ? it.ai.accountKeys : [],
      configured: Boolean(it.ai.enabled && resolveAi(workspace).apiKey) },
    quickReplies: it.quickReplies || [], followUp: it.followUp, businessHours: it.businessHours,
    asaas: { environment: it.asaas.environment || 'sandbox', hasApiKey: Boolean(it.asaas.apiKey),
      hasWebhookToken: Boolean(it.asaas.webhookToken), configured: Boolean(it.asaas.apiKey),
      webhookUrl: (process.env.APP_URL || 'https://automacoes.technedigital.com.br') + '/webhook/asaas-vendas?workspaceId=' + workspace.id },
    emailSmtp: { host: it.emailSmtp.host || '', port: it.emailSmtp.port || 587,
      secure: Boolean(it.emailSmtp.secure), user: it.emailSmtp.user || '',
      from: it.emailSmtp.from || '', hasPass: Boolean(it.emailSmtp.pass),
      configured: Boolean(it.emailSmtp.host && it.emailSmtp.from) },
    googlePlaces: { hasApiKey: Boolean(it.googlePlaces.apiKey), configured: Boolean(it.googlePlaces.apiKey) },
    channelAccounts: channelAccounts(workspace),
    calendar: { link: it.calendar.link, icalUrl: it.calendar.icalUrl || '', hasCalendlyToken: Boolean(it.calendar.calendlyToken), calendlyEventType: it.calendar.calendlyEventType || '', configured: Boolean(it.calendar.link || it.calendar.icalUrl || it.calendar.calendlyToken) },
    sheets: { url: it.sheets.url, configured: Boolean(it.sheets.url) },
    zapier: { url: it.zapier.url, configured: Boolean(it.zapier.url) },
    crm: { url: it.crm.url, provider: it.crm.provider || '', configured: Boolean(it.crm.url) },
    crmProviders: {
      rdstation: { hasApiKey: Boolean(it.crmProviders.rdstation.apiKey),
        conversion: it.crmProviders.rdstation.conversion || '',
        configured: Boolean(it.crmProviders.rdstation.apiKey) },
      mailchimp: { hasApiKey: Boolean(it.crmProviders.mailchimp.apiKey),
        listId: it.crmProviders.mailchimp.listId || '',
        configured: Boolean(it.crmProviders.mailchimp.apiKey && it.crmProviders.mailchimp.listId) },
      activecampaign: { accountUrl: it.crmProviders.activecampaign.accountUrl || '',
        hasApiToken: Boolean(it.crmProviders.activecampaign.apiToken),
        tag: it.crmProviders.activecampaign.tag || '',
        configured: Boolean(it.crmProviders.activecampaign.accountUrl && it.crmProviders.activecampaign.apiToken) },
      leadlovers: { hasToken: Boolean(it.crmProviders.leadlovers.token),
        machineCode: it.crmProviders.leadlovers.machineCode || '',
        sequenceCode: it.crmProviders.leadlovers.sequenceCode || '',
        configured: Boolean(it.crmProviders.leadlovers.token && it.crmProviders.leadlovers.machineCode) },
    },
  };
}

function seedDb() {
  const workspace = {
    id: TECHNE_WORKSPACE_ID, name: 'Techne Digital', slug: 'techne-digital',
    active: true, isAdminWorkspace: true, createdAt: now(), instagram: emptyInstagram(), integrations: emptyIntegrations(),
  };
  return {
    version: 2,
    workspaces: [workspace],
    users: [],
    campaigns: starterCampaigns(TECHNE_WORKSPACE_ID, 'Techne Digital'),
    leads: [],
    conversations: [],
    events: [],
    schedules: [],
    media: [],
    prospects: [], prospectSearches: [], meetings: [],
    contacts: [],
    broadcasts: [],
    audit: [],
    sessions: [],
    accessLog: [],
    settings: { security: { requireAdmin2fa: false, requireClient2fa: false,
      auditRetention: 5000, backupRetentionDays: 14 },
      privacy: { dpoEmail: '', legalName: '', cnpj: '', termsVersion: '2026-12-20',
        retentionConversationDays: 30, retentionAfterCancellationDays: 30 } },
  };
}

let db;
let pgPool = null;
let pgSaveTimer = null;
let pgSaving = false;
let pgDirty = false;
async function pgPersist() {
  if (!pgPool) return;
  if (pgSaving) { pgDirty = true; return; }
  pgSaving = true;
  try {
    await pgPool.query(
      'INSERT INTO techne_state (id, data, updated_at) VALUES (1, $1::jsonb, now()) ' +
      'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
      [JSON.stringify(stateForStorage())]);
  } catch (err) {
    console.error('[postgres] falha ao salvar:', err.message);
  } finally {
    pgSaving = false;
    if (pgDirty) { pgDirty = false; void pgPersist(); }
  }
}
function schedulePgSave() {
  if (!pgPool) return;
  clearTimeout(pgSaveTimer);
  pgSaveTimer = setTimeout(() => void pgPersist(), 300);
}
async function initPostgres() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) { console.log('[postgres] DATABASE_URL não definido; usando arquivo JSON.'); return false; }
  try {
    const { Pool } = require('pg');
    pgPool = new Pool({ connectionString: url, max: 5 });
    await pgPool.query('CREATE TABLE IF NOT EXISTS techne_state (' +
      'id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
    const { rows } = await pgPool.query('SELECT data FROM techne_state WHERE id = 1');
    if (rows.length && rows[0].data && rows[0].data.version === 2) {
      db = decryptStateInPlace(rows[0].data);
      if (!Array.isArray(db.schedules)) db.schedules = [];
      if (!Array.isArray(db.media)) db.media = [];
      if (!db.settings || typeof db.settings !== 'object') db.settings = {};
      if (!db.settings.smtp) db.settings.smtp = { host: '', port: 587, secure: false, user: '', pass: '', from: '' };
      if (!Array.isArray(db.passwordResets)) db.passwordResets = [];
  if (!db.settings.billing) db.settings.billing = { enabled: false, environment: 'sandbox',
    apiKey: '', webhookToken: '', planName: 'Plano Techne Automações', planValue: 147, plans: [] };
  if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
  if (!Array.isArray(db.payments)) db.payments = [];
  if (!Array.isArray(db.contacts)) db.contacts = [];
  if (!Array.isArray(db.broadcasts)) db.broadcasts = [];
  if (!Array.isArray(db.products)) db.products = [];
  if (!Array.isArray(db.orders)) db.orders = [];
  if (!Array.isArray(db.events)) db.events = [];
  if (!db.settings.social) db.settings.social = { googleClientId: '', googleClientSecret: '' };
  if (!db.settings.creativeAi) db.settings.creativeAi = { provider: 'gemini', apiKey: '', model: '', useAgentToken: true };
      ensureStateShape();
      ensureAdminUser();
      console.log('[postgres] dados carregados do Postgres.');
    } else {
      loadDb(); // migra o JSON atual (volume) para o Postgres
      await pgPersist();
      console.log('[postgres] dados migrados do arquivo JSON para o Postgres.');
    }
    return true;
  } catch (err) {
    console.error('[postgres] falha ao conectar, seguindo com arquivo JSON:', err.message);
    pgPool = null;
    return false;
  }
}
function loadDb() {
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { /* primeira execução */ }
  if (parsed && parsed.version === 2 && Array.isArray(parsed.workspaces)) {
    db = decryptStateInPlace(parsed);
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
  if (!Array.isArray(db.schedules)) db.schedules = [];
  if (!Array.isArray(db.media)) db.media = [];
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  if (!db.settings.smtp) db.settings.smtp = { host: '', port: 587, secure: false, user: '', pass: '', from: '' };
  if (!Array.isArray(db.passwordResets)) db.passwordResets = [];
  if (!db.settings.billing) db.settings.billing = { enabled: false, environment: 'sandbox',
    apiKey: '', webhookToken: '', planName: 'Plano Techne Automações', planValue: 147, plans: [] };
  if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
  if (!Array.isArray(db.payments)) db.payments = [];
  if (!Array.isArray(db.contacts)) db.contacts = [];
  if (!Array.isArray(db.broadcasts)) db.broadcasts = [];
  if (!Array.isArray(db.products)) db.products = [];
  if (!Array.isArray(db.orders)) db.orders = [];
  if (!Array.isArray(db.events)) db.events = [];
  if (!db.settings.social) db.settings.social = { googleClientId: '', googleClientSecret: '' };
  if (!db.settings.creativeAi) db.settings.creativeAi = { provider: 'gemini', apiKey: '', model: '', useAgentToken: true };
  ensureStateShape();
  ensureAdminUser();
}
function saveDb() {
  schedulePgSave();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(stateForStorage(), null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}


/* ================================================================== */
/* 2.5 Estado, backup, segurança (2FA/sessões) e bloqueio inadimplente */
/* ================================================================== */


/* ----- Criptografia em repouso dos segredos guardados no estado -----
 * Em memória o estado segue em texto claro (código atual não muda); ao
 * persistir (Postgres, arquivo JSON e backup) os campos secretos vão
 * cifrados com AES-256-GCM. Na leitura, valores cifrados são abertos e
 * valores antigos em texto claro são aceitos e cifrados na próxima
 * gravação (migração transparente). Chave: ENCRYPTION_KEY ou
 * SESSION_SECRET do servidor — precisa ser estável; sem nenhuma das
 * duas, NÃO cifra (para não trancar os segredos com chave derivada
 * mutável) e o painel admin avisa. Se a chave mudar, o valor cifrado é
 * preservado como está (não é apagado) até a chave certa voltar. */
const SECRET_KEYS = new Set(['accessToken', 'apiKey', 'apiToken', 'webhookToken',
  'googleClientSecret', 'calendlyToken', 'token', 'pass', 'secret', 'pendingSecret']);
function encryptionKey() {
  const material = (process.env.ENCRYPTION_KEY || '').trim() || SESSION_SECRET;
  if (!material) return null;
  return crypto.createHash('sha256').update('techne-automacoes:v1:' + material).digest();
}
function encryptionStatus() { return encryptionKey() ? 'ativa' : 'sem-chave'; }
function encryptSecretValue(value) {
  const key = encryptionKey();
  if (!key || !value || String(value).startsWith('enc:v1:')) return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'enc:v1:' + iv.toString('base64url') + ':' + tag.toString('base64url') +
    ':' + encrypted.toString('base64url');
}
function decryptSecretValue(value) {
  if (!value || !String(value).startsWith('enc:v1:')) return value;
  const key = encryptionKey();
  if (!key) return value;
  try {
    const [, , ivB64, tagB64, dataB64] = String(value).split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    console.error('[criptografia] segredo não abriu com a chave atual (ENCRYPTION_KEY/SESSION_SECRET mudou?). Valor preservado cifrado.');
    return value;
  }
}
function transformSecrets(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) transformSecrets(item, fn); return; }
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'string' && value && SECRET_KEYS.has(key)) node[key] = fn(value);
    else if (value && typeof value === 'object') transformSecrets(value, fn);
  }
}
/* Cópia do estado pronta para persistir (segredos cifrados). */
function stateForStorage() {
  const copy = JSON.parse(JSON.stringify(db));
  transformSecrets(copy, encryptSecretValue);
  return copy;
}
/* Abre os segredos de um estado recém-lido (Postgres/JSON/backup). */
function decryptStateInPlace(state) {
  if (state && typeof state === 'object') transformSecrets(state, decryptSecretValue);
  return state;
}

function ensureStateShape() {
  if (!db || typeof db !== 'object') return;
  if (!Array.isArray(db.prospects)) db.prospects = [];
  if (!Array.isArray(db.prospectSearches)) db.prospectSearches = [];
  if (!Array.isArray(db.meetings)) db.meetings = [];
  if (!Array.isArray(db.sessions)) db.sessions = [];
  if (!Array.isArray(db.accessLog)) db.accessLog = [];
  if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  if (!db.settings.security || typeof db.settings.security !== 'object') db.settings.security = {};
  const sec = db.settings.security;
  if (typeof sec.requireAdmin2fa !== 'boolean') sec.requireAdmin2fa = false;
  if (typeof sec.requireClient2fa !== 'boolean') sec.requireClient2fa = false;
  if (!Number.isFinite(sec.auditRetention)) sec.auditRetention = 5000;
  if (!Number.isFinite(sec.backupRetentionDays)) sec.backupRetentionDays = 14;
  if (!db.settings.privacy || typeof db.settings.privacy !== 'object') db.settings.privacy = {};
  for (const k of ['dpoEmail', 'legalName', 'cnpj']) {
    if (typeof db.settings.privacy[k] !== 'string') db.settings.privacy[k] = '';
  }
  if (!db.settings.privacy.termsVersion) db.settings.privacy.termsVersion = '2026-12-20';
  if (!Number.isFinite(db.settings.privacy.retentionConversationDays)) {
    db.settings.privacy.retentionConversationDays = 30;
  }
  if (!Number.isFinite(db.settings.privacy.retentionAfterCancellationDays)) {
    db.settings.privacy.retentionAfterCancellationDays = 30;
  }
  ensureEmailTemplates();
  for (const u of db.users || []) {
    if (u.role === 'client' && !['owner', 'attendant', 'viewer'].includes(u.clientRole)) u.clientRole = 'owner';
  }
}
function databaseKind() { return pgPool ? 'postgres' : 'json'; }

/* ----- Backup automático em DATA_DIR/backups (retenção 14 dias) ----- */
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_RETENTION_MS = 14 * 24 * 3600 * 1000;
function listBackups() {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter((n) => /^techne-backup-[\w.-]+\.json$/.test(n))
      .map((name) => {
        const st = fs.statSync(path.join(BACKUP_DIR, name));
        return { name, size: st.size, at: st.mtime.toISOString(), mtime: st.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch { return []; }
}
function pruneBackups() {
  const days = db && db.settings && db.settings.security &&
    Number(db.settings.security.backupRetentionDays);
  const cutoff = Date.now() - (Number.isFinite(days) && days >= 1 ? days : 14) * 24 * 3600 * 1000;
  for (const b of listBackups()) {
    if (b.mtime < cutoff) { try { fs.unlinkSync(path.join(BACKUP_DIR, b.name)); } catch { /* ignora */ } }
  }
}
function createBackup(reason) {
  ensureStateShape();
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const suffix = reason ? '-' + String(reason).replace(/[^\w-]/g, '').slice(0, 24) : '';
  let name = `techne-backup-${stamp}${suffix}.json`;
  let i = 1;
  while (fs.existsSync(path.join(BACKUP_DIR, name))) { name = `techne-backup-${stamp}${suffix}-${i}.json`; i += 1; }
  const content = JSON.stringify(stateForStorage(), null, 2);
  fs.writeFileSync(path.join(BACKUP_DIR, name), content, { mode: 0o600 });
  pruneBackups();
  const st = fs.statSync(path.join(BACKUP_DIR, name));
  console.log(`[backup] criado ${name} (${st.size} bytes)`);
  return { name, size: st.size, at: st.mtime.toISOString(), content };
}
function maybeDailyBackup() {
  try {
    const list = listBackups();
    if (!list.length || Date.now() - list[0].mtime > 24 * 3600 * 1000) createBackup('automatico');
    else pruneBackups();
  } catch (err) { console.error('[backup] falha:', err.message); }
}
function validateBackupData(parsed) {
  return Boolean(parsed && typeof parsed === 'object' && parsed.version === 2 &&
    Array.isArray(parsed.workspaces) && Array.isArray(parsed.users) &&
    parsed.workspaces.length && Array.isArray(parsed.campaigns));
}
async function restoreBackupData(parsed, actor) {
  if (!validateBackupData(parsed)) throw new Error('Arquivo de backup inválido (não parece um backup da Techne Automações).');
  createBackup('pre-restauracao'); // rede de segurança antes de trocar o estado
  db = decryptStateInPlace(parsed);
  ensureStateShape();
  if (!Array.isArray(db.schedules)) db.schedules = [];
  if (!Array.isArray(db.media)) db.media = [];
  if (!Array.isArray(db.audit)) db.audit = [];
  ensureAdminUser();
  audit(actor || null, 'system.backup_restored', 'Backup restaurado pelo administrador.');
  saveDb();
  await pgPersist();
}

/* ----- Política de senha forte (novas senhas; login antigo não trava) ----- */
function strongPasswordError(password) {
  const pw = String(password || '');
  if (pw.length < 10) return 'A senha precisa ter pelo menos 10 caracteres, com letra e número.';
  if (!/[A-Za-zÀ-ÖØ-öø-ÿ]/.test(pw) || !/\d/.test(pw)) return 'A senha precisa ter pelo menos 10 caracteres, com letra e número.';
  return '';
}

/* ----- Registro de acessos (login ok/falha), teto de 500 ----- */
function summarizeUserAgent(ua) {
  const raw = String(ua || '').slice(0, 300);
  if (!raw) return '';
  const browser = /Edg\//.test(raw) ? 'Edge' : /OPR\//.test(raw) ? 'Opera'
    : /Chrome\//.test(raw) ? 'Chrome' : /Firefox\//.test(raw) ? 'Firefox'
    : /Safari\//.test(raw) ? 'Safari' : 'Navegador';
  const os = /Android/i.test(raw) ? 'Android' : /iPhone|iPad/i.test(raw) ? 'iOS'
    : /Windows/i.test(raw) ? 'Windows' : /Mac OS/i.test(raw) ? 'macOS'
    : /Linux/i.test(raw) ? 'Linux' : '';
  return (browser + (os ? ' · ' + os : '')).slice(0, 80);
}
function recordAccess(req, { email, userId, ok, reason }) {
  ensureStateShape();
  db.accessLog.unshift({
    id: uid('access'), at: now(), email: String(email || '').slice(0, 160),
    userId: userId || null, ok: Boolean(ok), reason: String(reason || '').slice(0, 80),
    ip: req ? clientIp(req) : '', userAgent: req ? summarizeUserAgent(req.headers['user-agent']) : '',
  });
  db.accessLog = db.accessLog.slice(0, 2000);
}

/* ----- Sessões registradas e revogáveis ----- */
function pruneSessions() {
  ensureStateShape();
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  db.sessions = db.sessions.filter((x) =>
    new Date(x.expiresAt || 0).getTime() > cutoff &&
    (!x.revokedAt || new Date(x.revokedAt).getTime() > cutoff)).slice(0, 2000);
}
function registerSession(user, req, preset) {
  ensureStateShape();
  pruneSessions();
  const rec = {
    id: (preset && preset.id) || uid('sess'),
    userId: user.id,
    createdAt: (preset && preset.createdAt) || now(),
    lastSeenAt: now(),
    expiresAt: new Date((preset && preset.expiresAtMs) || (Date.now() + SESSION_TTL_MS)).toISOString(),
    ip: req ? clientIp(req) : '',
    userAgent: req ? summarizeUserAgent(req.headers['user-agent']) : '',
    revokedAt: null,
  };
  db.sessions.unshift(rec);
  return rec;
}
function publicSession(rec, currentId) {
  return { id: rec.id, createdAt: rec.createdAt, lastSeenAt: rec.lastSeenAt,
    expiresAt: rec.expiresAt, ip: rec.ip || '', userAgent: rec.userAgent || '',
    current: rec.id === currentId };
}

/* ----- 2FA TOTP (RFC 6238, implementação própria com crypto) ----- */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(bytes);
}
function totpCodeAt(secret, timeMs) {
  const counter = Math.floor(timeMs / 30000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const offset = digest[digest.length - 1] & 15;
  const code = ((digest[offset] & 127) << 24) | (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) | digest[offset + 3];
  return String(code % 1000000).padStart(6, '0');
}
function verifyTotp(secret, code) {
  const given = String(code || '').replace(/\D/g, '');
  if (!secret || given.length !== 6) return false;
  for (const drift of [-1, 0, 1]) {
    const expected = totpCodeAt(secret, Date.now() + drift * 30000);
    if (crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return true;
  }
  return false;
}
function recoveryCodeHash(code) {
  return crypto.createHash('sha256')
    .update(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
}
/* Aceita código TOTP ou código de recuperação (uso único: consome). */
function verifySecondFactor(user, code) {
  const totp = user && user.totp;
  if (!totp || !totp.enabled) return true;
  if (verifyTotp(totp.secret, code)) return true;
  const hash = recoveryCodeHash(code);
  const idx = (totp.recoveryHashes || []).indexOf(hash);
  if (idx >= 0) { totp.recoveryHashes.splice(idx, 1); return true; }
  return false;
}
function mustSetup2fa(user) {
  ensureStateShape();
  if (!user || (user.totp && user.totp.enabled)) return false;
  if (user.role === 'admin') return Boolean(db.settings.security.requireAdmin2fa);
  return Boolean(db.settings.security.requireClient2fa &&
    (user.clientRole || 'owner') === 'owner');
}
function clientRoleOf(user) {
  if (!user || user.role === 'admin') return 'admin';
  return ['owner', 'attendant', 'viewer'].includes(user.clientRole) ? user.clientRole : 'owner';
}

/* ----- Bloqueio por inadimplência / manual ----- */
function workspaceBlockInfo(workspace) {
  if (!workspace || workspace.isAdminWorkspace || workspace.id === TECHNE_WORKSPACE_ID) return null;
  ensureStateShape();
  const unlockUntil = workspace.manualUnlockUntil ? new Date(workspace.manualUnlockUntil).getTime() : 0;
  if (unlockUntil > Date.now()) return null;
  if (workspace.manualBlock) {
    return { blocked: true, reason: 'manual', status: 'manual',
      message: 'O acesso às automações deste espaço foi pausado pela Techne. Fale com a gente para regularizar e reativar.' };
  }
  const sub = (db.subscriptions || []).find((x) => x.workspaceId === workspace.id);
  if (!sub || !['past_due', 'cancelled'].includes(sub.status)) return null;
  const periodEndRaw = sub.currentPeriodEnd || sub.periodEnd || sub.paidUntil || sub.nextDueDate || '';
  let blocked = false;
  if (periodEndRaw) {
    const end = new Date(String(periodEndRaw).length <= 10 ? periodEndRaw + 'T23:59:59' : periodEndRaw);
    blocked = Number.isFinite(end.getTime()) && end.getTime() < Date.now();
  } else {
    const ref = sub.pastDueSince || sub.cancelledAt || sub.updatedAt || sub.createdAt;
    const refMs = ref ? new Date(ref).getTime() : NaN;
    blocked = Number.isFinite(refMs) && Date.now() - refMs > 3 * 24 * 3600 * 1000;
  }
  if (!blocked) return null;
  return { blocked: true, reason: sub.status, status: sub.status,
    nextDueDate: sub.nextDueDate || '',
    message: sub.status === 'cancelled'
      ? 'Sua assinatura foi cancelada e o período já pago terminou. As automações estão pausadas — regularize em Minha assinatura para reativar.'
      : 'Sua assinatura está em atraso e as automações estão pausadas. Regularize o pagamento em Minha assinatura para reativar tudo.' };
}
function automationsBlocked(workspace) { return Boolean(workspaceBlockInfo(workspace)); }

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
function sessionCookie(user, req) {
  const rec = registerSession(user, req);
  const token = signPayload({ uid: user.id, sid: rec.id, iat: Date.now(), exp: Date.now() + SESSION_TTL_MS });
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
  ensureStateShape();
  let rec = null;
  if (payload.sid) {
    rec = db.sessions.find((x) => x.id === payload.sid && x.userId === user.id) || null;
    if (!rec || rec.revokedAt || new Date(rec.expiresAt).getTime() <= Date.now()) return null;
  } else {
    // Cookie antigo (antes do registro de sessões): aceita e registra uma
    // vez, com id derivado do token, para não deslogar todo mundo no deploy
    // e a sessão passar a ser listável/revogável.
    const legacyId = 'sess-legado-' + crypto.createHash('sha256').update(match[1]).digest('hex').slice(0, 24);
    rec = db.sessions.find((x) => x.id === legacyId) || null;
    if (rec && (rec.revokedAt || new Date(rec.expiresAt).getTime() <= Date.now())) return null;
    if (!rec) {
      rec = registerSession(user, req, { id: legacyId,
        createdAt: payload.iat ? new Date(payload.iat).toISOString() : now(),
        expiresAtMs: payload.exp });
      saveDb();
    }
  }
  req._sessionId = rec.id;
  if (Date.now() - new Date(rec.lastSeenAt).getTime() > 5 * 60 * 1000) {
    rec.lastSeenAt = now();
    rec.ip = clientIp(req) || rec.ip;
    saveDb();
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
  const ctx = auditContext.getStore() || {};
  db.audit.unshift({
    id: uid('audit'), at: now(),
    userId: user ? user.id : null,
    userEmail: user ? user.email : 'sistema',
    workspaceId: workspaceId || (user ? user.workspaceId : null),
    action, detail: String(detail || '').slice(0, 300),
    ip: ctx.ip || '', userAgent: ctx.userAgent || '',
  });
  const retention = db.settings && db.settings.security &&
    Number(db.settings.security.auditRetention);
  db.audit = db.audit.slice(0, Number.isFinite(retention)
    ? Math.min(20000, Math.max(500, retention)) : 5000);
}

/* Alertas em tempo real: eventos por workspace para o sino/cartões do painel. */
const EVENT_CHANNEL_LABEL = { whatsapp: 'WhatsApp', instagram: 'Instagram', comment: 'Comentário no Instagram',
  messenger: 'Messenger', direct: 'Instagram direct' };
function recordEvent(workspaceId, type, title, detail, channel, ref = {}) {
  if (!workspaceId || channel === 'simulador') return null;
  if (!Array.isArray(db.events)) db.events = [];
  const ev = {
    id: uid('ev'), workspaceId, type,
    title: String(title || '').slice(0, 120),
    detail: String(detail || '').slice(0, 220),
    channel: channel || '',
    conversationId: ref.conversationId || '', leadId: ref.leadId || '', orderId: ref.orderId || '',
    section: ref.section || 'inbox',
    at: now(), readBy: [],
  };
  db.events.unshift(ev);
  db.events = db.events.slice(0, 500);
  return ev;
}
function publicEvent(ev, userId) {
  return { id: ev.id, type: ev.type, title: ev.title, detail: ev.detail, channel: ev.channel,
    conversationId: ev.conversationId || '', leadId: ev.leadId || '', orderId: ev.orderId || '',
    section: ev.section || 'inbox', at: ev.at, read: (ev.readBy || []).includes(userId) };
}

function publicWorkspace(ws) {
  ensureMultiAccounts(ws);
  const ig = ws.instagram || emptyInstagram();
  const limits = planAccountLimits(ws);
  return {
    id: ws.id, name: ws.name, slug: ws.slug, active: ws.active,
    isAdminWorkspace: Boolean(ws.isAdminWorkspace), createdAt: ws.createdAt,
    billingBlock: workspaceBlockInfo(ws),
    deletionRequested: ws.deletionRequested || null,
    manualUnlockUntil: ws.manualUnlockUntil || null,
    manualBlock: Boolean(ws.manualBlock),
    instagram: {
      status: ig.status, accountId: ig.accountId, username: ig.username,
      profilePictureUrl: ig.profilePictureUrl || '',
      method: ig.method, connectedAt: ig.connectedAt,
      hasToken: Boolean(ig.accessToken),
      availableAccounts: (ig.availableAccounts || []).map((a) => ({ id: String(a.id), username: a.username || '' })),
      webhookSubscription: ig.webhookSubscription || { status: 'unknown', fields: '', checkedAt: null, detail: '' },
    },
    instagramAccounts: ws.instagramAccounts.map((a) => ({ accountId: a.accountId, username: a.username || '',
      profilePictureUrl: a.profilePictureUrl || '', status: a.status, primary: Boolean(a.primary),
      paused: Boolean(a.paused), connectedAt: a.connectedAt || null, hasToken: Boolean(a.accessToken) })),
    facebookPages: ws.facebookPages.map((pg) => ({ id: pg.id, name: pg.name || '',
      instagramAccountId: pg.instagramAccountId || '', primary: Boolean(pg.primary),
      paused: Boolean(pg.paused), connectedAt: pg.connectedAt || null, hasToken: Boolean(pg.accessToken) })),
    accountLimits: limits,
    accountUsage: { instagram: ws.instagramAccounts.length, facebook: ws.facebookPages.length,
      whatsapp: allWhatsAppNumbers(ws, true).length },
    counters: {
      campaigns: db.campaigns.filter((c) => c.workspaceId === ws.id).length,
      campaignsActive: db.campaigns.filter((c) => c.workspaceId === ws.id && c.active && c.status !== 'draft').length,
      leads: db.leads.filter((l) => l.workspaceId === ws.id).length,
      conversations: db.conversations.filter((c) => c.workspaceId === ws.id).length,
      users: db.users.filter((u) => u.workspaceId === ws.id).length,
    },
  };
}
function publicUser(user) {
  return {
    id: user.id, name: user.name, email: user.email, role: user.role,
    clientRole: user.role === 'admin' ? 'admin' : clientRoleOf(user),
    workspaceId: user.workspaceId, active: user.active !== false,
    mustChangePassword: Boolean(user.mustChangePassword),
    totpEnabled: Boolean(user.totp && user.totp.enabled),
    mustSetup2fa: mustSetup2fa(user),
    createdAt: user.createdAt, lastLoginAt: user.lastLoginAt,
    consent: user.consent || null,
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
/* 4.5 Integrações: webhook de saída e agente de IA                    */
/* ================================================================== */

/*
 * Dispara o webhook de saída do workspace (Zapier/Make/Sheets/CRM etc.).
 * Fire-and-forget: falha aqui nunca quebra o fluxo de atendimento.
 * Log só com evento/workspace/status — sem dados pessoais nem segredos.
 */
async function fireWebhook(workspace, event, { campaign = null, contact = {}, test = false, dest = 'webhook', urlOverride = '' } = {}) {
  const it = getIntegrations(workspace);
  const url = (urlOverride || (it[dest] && it[dest].url) || '').trim();
  if (!url) return { skipped: true };
  if (dest === 'webhook' && !test && !(it.webhook.events || []).includes(event)) return { skipped: true };
  const payload = {
    event,
    test: Boolean(test),
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
    campaign: campaign ? { id: campaign.id, name: campaign.name } : null,
    contact: {
      nome: contact.nome || '', whatsapp: contact.whatsapp || '',
      email: contact.email || '', username: contact.username || '',
      tags: contact.tags || [], origem: contact.origem || '',
    },
    timestamp: now(),
  };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    console.log(`[integracoes] ${dest} evento=${event} workspace=${workspace.slug}: HTTP ${res.status}`);
    return { ok: res.ok, status: res.status };
  } catch (err) {
    console.log(`[integracoes] ${dest} evento=${event} workspace=${workspace.slug}: falha (${err.message})`);
    return { ok: false, error: err.message };
  }
}

/* Envia o evento para todos os destinos configurados (webhook, Sheets, Zapier/Make, CRM). */
function fireIntegrations(workspace, event, opts = {}) {
  for (const dest of ['webhook', 'sheets', 'zapier', 'crm']) {
    void fireWebhook(workspace, event, { ...opts, dest });
  }
  if (event === 'lead.criado' && opts.contact) {
    void sendLeadToCrmProviders(workspace, opts.contact, opts.campaign);
  }
}
async function crmFetch(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
async function sendLeadToProvider(workspace, provider, contact, campaign) {
  const cfg = getIntegrations(workspace).crmProviders[provider];
  const name = contact.nome || '';
  const email = contact.email || '';
  const phone = contact.whatsapp || '';
  const tags = contact.tags || [];
  if (provider === 'rdstation') {
    if (!cfg.apiKey || (!email && !phone)) return { skipped: true };
    return crmFetch('https://api.rd.services/platform/conversions?api_key=' + encodeURIComponent(cfg.apiKey), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_type: 'CONVERSION', event_family: 'CDP', payload: {
        conversion_identifier: cfg.conversion || 'techne-automacoes',
        name, email: email || undefined, mobile_phone: phone || undefined,
        tags: tags.concat(['techne-automacoes']),
        cf_origem: campaign ? campaign.name : 'Instagram',
      } }),
    });
  }
  if (provider === 'mailchimp') {
    if (!cfg.apiKey || !cfg.listId || !email) return { skipped: true };
    const dc = cfg.apiKey.split('-').pop();
    const hash = crypto.createHash('md5').update(email.toLowerCase()).digest('hex');
    const auth = 'Basic ' + Buffer.from('anystring:' + cfg.apiKey).toString('base64');
    const r = await crmFetch(`https://${dc}.api.mailchimp.com/3.0/lists/${encodeURIComponent(cfg.listId)}/members/${hash}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: auth },
      body: JSON.stringify({ email_address: email, status_if_new: 'subscribed',
        merge_fields: { FNAME: name.split(' ')[0] || '', LNAME: name.split(' ').slice(1).join(' ') } }),
    });
    if (r.ok && tags.length) {
      await crmFetch(`https://${dc}.api.mailchimp.com/3.0/lists/${encodeURIComponent(cfg.listId)}/members/${hash}/tags`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify({ tags: tags.map((t) => ({ name: t, status: 'active' })) }),
      }).catch(() => {});
    }
    return r;
  }
  if (provider === 'activecampaign') {
    if (!cfg.accountUrl || !cfg.apiToken || !email) return { skipped: true };
    const base = cfg.accountUrl.replace(/\/+$/, '');
    const headers = { 'Content-Type': 'application/json', 'Api-Token': cfg.apiToken };
    const r = await crmFetch(base + '/api/3/contact/sync', {
      method: 'POST', headers,
      body: JSON.stringify({ contact: { email, firstName: name.split(' ')[0] || '',
        lastName: name.split(' ').slice(1).join(' '), phone } }),
    });
    const contactId = r.data && r.data.contact && r.data.contact.id;
    const tagName = cfg.tag || tags[0];
    if (r.ok && contactId && tagName) {
      const tagRes = await crmFetch(base + '/api/3/tags', {
        method: 'POST', headers, body: JSON.stringify({ tag: { tag: tagName, tagType: 'contact' } }),
      }).catch(() => null);
      let tagId = tagRes && tagRes.data && tagRes.data.tag && tagRes.data.tag.id;
      if (!tagId) {
        const list = await crmFetch(base + '/api/3/tags?search=' + encodeURIComponent(tagName),
          { headers }).catch(() => null);
        tagId = list && list.data && list.data.tags && list.data.tags[0] && list.data.tags[0].id;
      }
      if (tagId) {
        await crmFetch(base + '/api/3/contactTags', {
          method: 'POST', headers,
          body: JSON.stringify({ contactTag: { contact: contactId, tag: tagId } }),
        }).catch(() => {});
      }
    }
    return r;
  }
  if (provider === 'leadlovers') {
    if (!cfg.token || !cfg.machineCode || !email) return { skipped: true };
    return crmFetch('https://api.leadlovers.com/webapi/lead?token=' + encodeURIComponent(cfg.token), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ MachineCode: Number(cfg.machineCode) || cfg.machineCode,
        EmailSequenceCode: cfg.sequenceCode ? (Number(cfg.sequenceCode) || cfg.sequenceCode) : undefined,
        Name: name, Email: email, Telephone: phone, Tags: tags.join(',') }),
    });
  }
  return { skipped: true };
}
async function sendLeadToCrmProviders(workspace, contact, campaign) {
  for (const provider of ['rdstation', 'mailchimp', 'activecampaign', 'leadlovers']) {
    try {
      const r = await sendLeadToProvider(workspace, provider, contact, campaign);
      if (!r.skipped) console.log(`[crm] ${provider} workspace=${workspace.slug}: HTTP ${r.status}`);
    } catch (err) {
      console.log(`[crm] ${provider} workspace=${workspace.slug}: falha (${err.message})`);
    }
  }
}

/*
 * Resposta do agente de IA (OpenAI/Gemini/Claude) quando nenhuma campanha casa com a
 * mensagem do direct. Em qualquer erro retorna null e o fluxo segue
 * com a resposta padrão — nunca quebra o atendimento.
 */
function knowledgeChunks(knowledge, query) {
  const text = String(knowledge || '').trim();
  if (!text) return '';
  const chunks = text.split(/\n\s*\n/).map((c) => c.trim()).filter(Boolean);
  const words = normalize(query).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const scored = chunks.map((c) => {
    const nc = normalize(c).toLowerCase();
    let score = 0;
    for (const w of words) if (nc.includes(w)) score += 1;
    return { c, score };
  }).sort((a, b) => b.score - a.score);
  const picked = scored.filter((x) => x.score > 0).slice(0, 4).map((x) => x.c);
  const use = picked.length ? picked : chunks.slice(0, 2);
  return use.join('\n\n').slice(0, 6000);
}

function resolveAiWithSource(workspace) {
  const ai = getIntegrations(workspace).ai;
  if (ai.apiKey) return { ai, source: 'own' };
  const c = db.settings && db.settings.creativeAi;
  if (c && c.apiKey) {
    const allowance = planAiAllowance(workspace);
    if (!allowance.included) {
      return { ai: { ...ai, apiKey: '' }, source: 'none', blockedByPlan: true };
    }
    return { ai: { ...ai, provider: c.provider || 'gemini', apiKey: c.apiKey,
      model: ai.model && ai.provider === c.provider ? ai.model : '' }, source: 'platform' };
  }
  return { ai, source: 'none' };
}
function resolveAi(workspace) { return resolveAiWithSource(workspace).ai; }


/* ===== Uso e custos: tokens de IA, imagens e WhatsApp ===== */
function usagePrices() {
  if (!db.settings) db.settings = {};
  if (!db.settings.usagePrices) db.settings.usagePrices = {
    geminiInputPer1M: 0.30, geminiOutputPer1M: 2.50,
    openaiInputPer1M: 0.15, openaiOutputPer1M: 0.60,
    claudeInputPer1M: 1.00, claudeOutputPer1M: 5.00,
    imageEach: 0.039, whatsappPerMessage: 0.035, usdBrl: 5.40,
  };
  return db.settings.usagePrices;
}
function recordUsage(workspace, kind, extra = {}) {
  if (!Array.isArray(db.usage)) db.usage = [];
  db.usage.unshift({ id: crypto.randomBytes(8).toString('hex'), workspaceId: workspace.id,
    kind, provider: extra.provider || '', model: extra.model || '',
    inputTokens: Number(extra.inputTokens) || 0, outputTokens: Number(extra.outputTokens) || 0,
    totalTokens: Number(extra.totalTokens) || ((Number(extra.inputTokens) || 0) + (Number(extra.outputTokens) || 0)),
    count: Number(extra.count) || 1, source: extra.source || '', at: now() });
  db.usage = db.usage.slice(0, 20000);
  saveDb();
}
function monthKey(d) { return String(d || '').slice(0, 7); }
function usageSummary(workspaceId, month) {
  const m = month || monthKey(now());
  const rows = (db.usage || []).filter((u) => u.workspaceId === workspaceId && monthKey(u.at) === m);
  const sum = { month: m, aiCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
    images: 0, captions: 0, whatsappSent: 0, whatsappReceived: 0, costUsd: 0,
    platformTokens: 0, platformImages: 0, ownTokens: 0, ownImages: 0 };
  const prices = usagePrices();
  for (const u of rows) {
    if (u.kind === 'ai_text' || u.kind === 'ai_caption') {
      sum.aiCalls += 1; sum.inputTokens += u.inputTokens; sum.outputTokens += u.outputTokens;
      sum.totalTokens += u.totalTokens;
      if (u.source === 'platform') sum.platformTokens += u.totalTokens;
      else if (u.source === 'own') sum.ownTokens += u.totalTokens;
      if (u.kind === 'ai_caption') sum.captions += 1;
      const inp = prices[(u.provider || 'gemini') + 'InputPer1M'] || 0;
      const out = prices[(u.provider || 'gemini') + 'OutputPer1M'] || 0;
      sum.costUsd += (u.inputTokens / 1e6) * inp + (u.outputTokens / 1e6) * out;
    } else if (u.kind === 'ai_image') { sum.images += u.count;
      if (u.source === 'platform') sum.platformImages += u.count;
      else if (u.source === 'own') sum.ownImages += u.count;
      sum.costUsd += u.count * (prices.imageEach || 0); }
    else if (u.kind === 'whatsapp_sent') { sum.whatsappSent += u.count; sum.costUsd += u.count * (prices.whatsappPerMessage || 0); }
    else if (u.kind === 'whatsapp_received') { sum.whatsappReceived += u.count; }
  }
  sum.costUsd = Math.round(sum.costUsd * 10000) / 10000;
  sum.costBrl = Math.round(sum.costUsd * (prices.usdBrl || 5.4) * 100) / 100;
  return sum;
}
/* Limites de tokens/imagens valem só para a IA integrada (token da
 * plataforma). Quem usa a própria chave nunca é bloqueado por limite
 * de plano — o custo é dele, direto no provedor. */
function usageLimitHit(workspace, kind, source) {
  const limits = workspace.usageLimits || {};
  const sum = usageSummary(workspace.id);
  if (kind === 'whatsapp' && limits.monthlyWhatsapp > 0 && sum.whatsappSent >= limits.monthlyWhatsapp) return true;
  if (source !== 'platform') return false;
  const allowance = planAiAllowance(workspace);
  if (kind === 'tokens') {
    if (!allowance.included) return true;
    if (allowance.monthlyTokens > 0 && sum.platformTokens >= allowance.monthlyTokens) return true;
    if (limits.monthlyTokens > 0 && sum.platformTokens >= limits.monthlyTokens) return true;
  }
  if (kind === 'images') {
    if (!allowance.included) return true;
    if (allowance.monthlyImages > 0 && sum.platformImages >= allowance.monthlyImages) return true;
    if (limits.monthlyImages > 0 && sum.platformImages >= limits.monthlyImages) return true;
  }
  return false;
}
function notifyAiLimit(workspace, kind) {
  const month = monthKey(now());
  if (!workspace.aiLimitNotified || workspace.aiLimitNotified.month !== month) {
    workspace.aiLimitNotified = { month, kinds: [] };
  }
  if (workspace.aiLimitNotified.kinds.includes(kind)) return;
  workspace.aiLimitNotified.kinds.push(kind);
  const plan = workspacePlan(workspace);
  recordEvent(workspace.id, 'ai_limit', '⚠ Limite da IA integrada atingido',
    'O limite mensal de ' + (kind === 'images' ? 'imagens' : 'tokens') +
    ' do plano ' + (plan ? plan.name : '') + ' acabou e a IA integrada pausou até o mês que vem. ' +
    'Para continuar agora: faça upgrade em Minha assinatura ou cadastre sua própria chave de IA em Integrações.',
    'sistema', { section: 'subscription' });
  saveDb();
}


/* ===== Memória de conversa + agenda (reciclagem automática) ===== */
const calendarCache = new Map();
function pruneConversations() {
  const days = db && db.settings && db.settings.privacy &&
    Number(db.settings.privacy.retentionConversationDays);
  const cutoff = Date.now() - (Number.isFinite(days) && days >= 1 ? days : 30) * 24 * 3600 * 1000;
  const before = db.conversations.length;
  db.conversations = db.conversations.filter((c) => new Date(c.updatedAt || c.createdAt).getTime() > cutoff);
  for (const c of db.conversations) if (c.messages && c.messages.length > 60) c.messages = c.messages.slice(-60);
  if (db.conversations.length !== before) saveDb();
}
async function calendarContext(workspace) {
  const cal = getIntegrations(workspace).calendar || {};
  const cached = calendarCache.get(workspace.id);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.text;
  let text = '';
  try {
    if (cal.calendlyToken && cal.calendlyEventType) {
      const start = new Date(Date.now() + 3600e3).toISOString();
      const end = new Date(Date.now() + 7 * 24 * 3600e3).toISOString();
      const res = await fetch('https://api.calendly.com/event_type_available_times?event_type=' +
        encodeURIComponent(cal.calendlyEventType) + '&start_time=' + encodeURIComponent(start) +
        '&end_time=' + encodeURIComponent(end),
        { headers: { Authorization: 'Bearer ' + cal.calendlyToken }, signal: AbortSignal.timeout(10000) });
      const data = await res.json().catch(() => ({}));
      const slots = (data.collection || []).filter((x) => x.status === 'available').slice(0, 12)
        .map((x) => new Date(x.start_time).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
      if (slots.length) text = 'Horários livres no Calendly (próximos 7 dias): ' + slots.join('; ') + '.';
    } else if (cal.icalUrl) {
      const res = await fetch(cal.icalUrl, { signal: AbortSignal.timeout(10000) });
      const ics = await res.text();
      const busy = [];
      const nowMs = Date.now(); const limit = nowMs + 7 * 24 * 3600e3;
      for (const block of ics.split('BEGIN:VEVENT').slice(1)) {
        const m = block.match(/DTSTART[^:\n]*:([0-9TZ]+)/);
        if (!m) continue;
        const raw = m[1];
        const iso = raw.length >= 15 ? raw.slice(0,4)+'-'+raw.slice(4,6)+'-'+raw.slice(6,8)+'T'+raw.slice(9,11)+':'+raw.slice(11,13)+':'+raw.slice(13,15)+(raw.endsWith('Z')?'Z':'') : raw;
        const t = new Date(iso).getTime();
        if (t > nowMs && t < limit) busy.push(new Date(t).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
      }
      text = busy.length ? 'Horários OCUPADOS na agenda (próximos 7 dias): ' + busy.slice(0, 20).join('; ') +
        '. Não ofereça esses horários.' : 'Agenda livre nos próximos 7 dias (sem compromissos).';
    }
  } catch (err) { console.log('[agenda] workspace=' + workspace.slug + ': ' + err.message); }
  calendarCache.set(workspace.id, { at: Date.now(), text });
  return text;
}


/* ===== Atendimento: horário, envio por canal, follow-up ===== */
function spParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const get = (t) => (parts.find((x) => x.type === t) || {}).value || '';
  const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { day: days[get('weekday')], minutes: (Number(get('hour')) % 24) * 60 + Number(get('minute')),
    dateKey: get('year') + '-' + get('month') + '-' + get('day') };
}
function outsideBusinessHours(workspace) {
  const bh = getIntegrations(workspace).businessHours || {};
  if (!bh.enabled) return false;
  const nowSp = spParts();
  const toMin = (v) => { const [h, m] = String(v || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
  if (!(bh.days || []).includes(nowSp.day)) return true;
  return nowSp.minutes < toMin(bh.start) || nowSp.minutes >= toMin(bh.end);
}
function offHoursReply(workspace, conv) {
  if (!outsideBusinessHours(workspace)) return null;
  const today = spParts().dateKey;
  if (conv.offHoursSentOn === today) return null;
  conv.offHoursSentOn = today;
  return getIntegrations(workspace).businessHours.message || null;
}
/* ID do destinatário como a Meta espera: conversas do Instagram são
 * gravadas com prefixo interno "ig:<id>" (webhook) — enviar o prefixo
 * faz a Meta recusar ("recipient id" inválido). WhatsApp: só dígitos. */
function channelRecipientId(conv) {
  const raw = String((conv && conv.userId) || '').trim();
  if (conv && conv.channel === 'whatsapp') return raw.replace(/\D/g, '');
  return raw.replace(/^(ig|fb|messenger|sim):/i, '');
}
/* Erro da Meta traduzido para linguagem de cliente (com o código, para
 * suporte). Nunca devolve "502" genérico sem explicação. */
function friendlyMetaError(channel, data, status) {
  const err = (data && data.error) || {};
  const code = Number(err.code) || 0;
  const sub = Number(err.error_subcode) || 0;
  const detail = String(err.message || '').slice(0, 160);
  const canal = channel === 'whatsapp' ? 'WhatsApp' : channel === 'messenger' ? 'Messenger' : 'Instagram';
  let msg;
  if (code === 190 || sub === 463 || sub === 467) {
    msg = 'A conexão com o ' + canal + ' expirou ou foi revogada. Reconecte a conta em Instagram/Integrações e tente de novo.';
  } else if (code === 10 || code === 200 || code === 294 || code === 3) {
    msg = 'A Meta não autorizou o envio pelo ' + canal + ' (permissão pendente de aprovação ou conta sem acesso). Reconecte a conta; se continuar, fale com a Techne.';
  } else if (code === 131047 || code === 131051 || code === 131026 || /24 hours|re-engagement|window/i.test(detail)) {
    msg = 'A janela de 24 horas do WhatsApp fechou para esta conversa. Só dá para retomar com um modelo aprovado (Disparos) ou aguardando a pessoa escrever de novo.';
  } else if (code === 100 || /recipient|not a valid|invalid.*id/i.test(detail)) {
    msg = 'Não consegui identificar o destinatário desta conversa no ' + canal + '. Peça para a pessoa mandar uma nova mensagem e responda por ela.';
  } else if (code === 551 || code === 1545041 || /not available|blocked/i.test(detail)) {
    msg = 'A pessoa não está disponível para receber mensagem no ' + canal + ' agora (pode ter bloqueado ou desativado as mensagens).';
  } else if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613) {
    msg = 'A Meta limitou os envios por alguns minutos. Aguarde um pouco e tente de novo.';
  } else {
    msg = 'A Meta recusou o envio pelo ' + canal + '. Tente de novo em instantes; se repetir, reconecte a conta.';
  }
  if (code) msg += ' (código ' + code + (detail ? ': ' + detail : '') + ')';
  else if (detail) msg += ' (' + detail + ')';
  return msg;
}
async function sendChannelMessage(workspace, conv, text) {
  try {
    const recipientId = channelRecipientId(conv);
    if (conv.channel === 'whatsapp') {
      const waKey = conversationAccountKey(conv, workspace);
      const number = allWhatsAppNumbers(workspace).find((n) => accountKeyOf('whatsapp', n.phoneNumberId) === waKey) || allWhatsAppNumbers(workspace)[0];
      if (!number) return { ok: false, httpStatus: 400, error: 'Nenhum número de WhatsApp configurado neste espaço. Configure em Integrações antes de responder.' };
      if (!recipientId) return { ok: false, httpStatus: 400, error: 'Esta conversa não tem um número de WhatsApp válido para responder.' };
      const r = await sendWhatsAppDetailed(number, recipientId, text, workspace);
      return r.ok ? { ok: true }
        : { ok: false, httpStatus: 400, error: friendlyMetaError('whatsapp', r.data, r.status) };
    }
    if (conv.channel === 'messenger') {
      const pageKey = conversationAccountKey(conv, workspace);
      const page = facebookPagesOf(workspace).find((pg) => accountKeyOf('messenger', pg.id) === pageKey && !pg.paused);
      const token = (page && page.accessToken) || (workspace.instagram && workspace.instagram.accessToken);
      if (!token) return { ok: false, httpStatus: 400, error: 'Messenger sem conta conectada. Conecte a conta em Instagram/Integrações antes de responder.' };
      if (!recipientId) return { ok: false, httpStatus: 400, error: 'Esta conversa não tem um destinatário válido no Messenger.' };
      const res = await fetch(`${META_GRAPH_BASE}/${GRAPH_API_VERSION}/me/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ recipient: { id: recipientId }, message: { text: String(text).slice(0, 1000) } }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      return res.ok ? { ok: true }
        : { ok: false, httpStatus: 400, error: friendlyMetaError('messenger', data, res.status) };
    }
    if (conv.channel === 'simulador') return { ok: true, simulated: true };
    const igKey0 = conversationAccountKey(conv, workspace);
    const ig = instagramAccountFor(workspace, igKey0.startsWith('instagram:') ? igKey0.slice(10) : null) ||
      normalizeInstagram(workspace.instagram);
    if (!ig.accessToken || !ig.accountId) {
      return { ok: false, httpStatus: 400, error: 'Instagram não conectado neste espaço. Conecte a conta na tela Instagram antes de responder.' };
    }
    if (!recipientId) return { ok: false, httpStatus: 400, error: 'Esta conversa não tem um destinatário válido no Instagram.' };
    const igKey = conversationAccountKey(conv, workspace);
    const data = await sendInstagramMessage(workspace, { id: recipientId },
      { text, buttons: [], accountId: igKey.startsWith('instagram:') ? igKey.slice(10) : undefined });
    if (data && data.error) {
      return { ok: false, httpStatus: 400, error: friendlyMetaError('instagram', data, data._status || 400) };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, httpStatus: 503, error: 'Não consegui falar com a Meta agora (falha de rede). Sua mensagem não foi enviada; tente de novo em instantes.' };
  }
}

/* ===== Vendas: catálogo + Pix Asaas do workspace ===== */
async function workspaceAsaasFetch(workspace, path, { method = 'GET', body } = {}) {
  const cfg = getIntegrations(workspace).asaas || {};
  if (!cfg.apiKey) return { ok: false, status: 0, data: {}, error: 'Asaas não configurado neste espaço.' };
  const base = cfg.environment === 'production' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', access_token: cfg.apiKey, 'User-Agent': 'TechneAutomacoes/1.0' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
async function createPixOrder(workspace, conv, product) {
  if (!Array.isArray(db.orders)) db.orders = [];
  const cfg = getIntegrations(workspace).asaas || {};
  if (!cfg.apiKey) return { ok: false, error: 'Configure a chave do Asaas em Integrações para vender pelo chat.' };
  const d = (conv && conv.state && conv.state.data) || {};
  const name = d.nome || (conv && conv.username) || 'Cliente';
  const cust = await workspaceAsaasFetch(workspace, '/customers', { method: 'POST', body: {
    name, email: d.email || undefined,
    mobilePhone: d.whatsapp || (conv && conv.channel === 'whatsapp' ? conv.userId : undefined),
    externalReference: conv ? conv.id : '',
  } });
  if (!cust.ok || !cust.data.id) return { ok: false, error: 'Asaas recusou o cadastro do cliente: ' + asaasError(cust.data, cust.status) };
  const order = { id: uid('order'), workspaceId: workspace.id, conversationId: conv ? conv.id : '',
    productId: product.id, productName: product.name, amount: Number(product.price),
    customerName: name, channel: conv ? conv.channel : '', status: 'aguardando_pagamento',
    createdAt: now(), updatedAt: now() };
  const due = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
  const pay = await workspaceAsaasFetch(workspace, '/payments', { method: 'POST', body: {
    customer: cust.data.id, billingType: 'PIX', value: order.amount, dueDate: due,
    description: product.name + ' — ' + workspace.name, externalReference: order.id,
  } });
  if (!pay.ok || !pay.data.id) return { ok: false, error: 'Asaas recusou a cobrança: ' + asaasError(pay.data, pay.status) };
  order.paymentId = pay.data.id;
  order.invoiceUrl = pay.data.invoiceUrl || '';
  const qr = await workspaceAsaasFetch(workspace, `/payments/${encodeURIComponent(pay.data.id)}/pixQrCode`);
  order.pixPayload = (qr.data && qr.data.payload) || '';
  db.orders.unshift(order);
  recordEvent(workspace.id, 'order_created', '🧾 Novo pedido aguardando Pix',
    order.productName + ' — R$ ' + order.amount.toFixed(2).replace('.', ',') + ' (' + name + ')',
    order.channel, { conversationId: order.conversationId, orderId: order.id, section: 'sales' });
  saveDb();
  return { ok: true, order };
}
async function processAiSale(workspace, conv, replyText) {
  const m = /\[PEDIDO:\s*([^\]]+)\]/i.exec(String(replyText || ''));
  if (!m) return replyText;
  const clean = String(replyText).replace(m[0], '').trim();
  const product = (db.products || []).find((pr) => pr.workspaceId === workspace.id && pr.active &&
    normalize(pr.name) === normalize(m[1].trim()));
  if (!product) return clean;
  const created = await createPixOrder(workspace, conv, product);
  if (!created.ok) return clean + '\n\nTive um problema para gerar o Pix agora (' + created.error + ') Nossa equipe já foi avisada.';
  const o = created.order;
  return clean + '\n\n🧾 Pedido: ' + o.productName + ' — R$ ' + o.amount.toFixed(2).replace('.', ',') +
    '\nPague com Pix copia e cola:\n' + (o.pixPayload || o.invoiceUrl) +
    '\nAssim que o pagamento confirmar, te aviso por aqui. ✅';
}
async function markOrderPaid(order, payment) {
  if (order.status === 'pago') return;
  order.status = 'pago';
  order.paidAt = now();
  order.updatedAt = now();
  const workspace = db.workspaces.find((w) => w.id === order.workspaceId);
  const conv = db.conversations.find((c) => c.id === order.conversationId);
  const lead = db.leads.find((l) => l.conversationId === order.conversationId && l.workspaceId === order.workspaceId);
  if (lead) { lead.stage = 'ganho'; lead.updatedAt = now(); }
  const goalWasNew = Boolean(conv && !conv.goalReached);
  if (conv) conv.goalReached = conv.goalReached || now();
  recordEvent(order.workspaceId, 'sale_paid', '💰 Venda Pix paga!',
    order.productName + ' — R$ ' + Number(order.amount).toFixed(2).replace('.', ',') +
    (order.customerName ? ' (' + order.customerName + ')' : ''),
    order.channel, { conversationId: order.conversationId, orderId: order.id, section: 'sales' });
  if (goalWasNew) recordEvent(order.workspaceId, 'goal', '🎯 Meta da IA atingida',
    (conv.username || order.customerName || 'Cliente') + ' comprou pelo chat.', conv.channel,
    { conversationId: conv.id, section: 'inbox' });
  audit(null, 'sales.paid', `Pedido pago: ${order.productName} R$ ${order.amount} em "${workspace ? workspace.name : '?'}".`, order.workspaceId);
  saveDb();
  if (workspace && conv && conv.channel !== 'simulador') {
    const text = '✅ Pagamento confirmado! Seu pedido de ' + order.productName + ' está garantido. Obrigado pela compra! 🙏';
    pushMessage(conv, 'bot', text);
    saveDb();
    await sendChannelMessage(workspace, conv, text);
  }
}

let followUpRunning = false;
async function runFollowUps() {
  if (followUpRunning) return;
  followUpRunning = true;
  try {
    for (const workspace of db.workspaces) {
      if (automationsBlocked(workspace)) continue;
      const fu = getIntegrations(workspace).followUp || {};
      if (!fu.enabled) continue;
      const waitMs = Math.max(1, Number(fu.hours) || 4) * 3600 * 1000;
      for (const conv of db.conversations.filter((c) => c.workspaceId === workspace.id)) {
        if (conv.channel === 'simulador' || conv.humanTakeover || conv.followUpSentAt) continue;
        if (optedOutForConversation(conv)) continue;
        const msgs = conv.messages || [];
        if (!msgs.length || msgs[msgs.length - 1].from !== 'bot') continue;
        const lastUser = [...msgs].reverse().find((m) => m.from === 'user');
        if (!lastUser) continue;
        const sinceUser = Date.now() - new Date(lastUser.at).getTime();
        const sinceBot = Date.now() - new Date(msgs[msgs.length - 1].at).getTime();
        if (sinceBot < waitMs || sinceUser > 23 * 3600 * 1000) continue;
        const nome = ((conv.state && conv.state.data && conv.state.data.nome) || conv.username || '').split(' ')[0];
        const text = String(fu.message || '').replace(/\{nome\}/g, nome).trim();
        if (!text) continue;
        const sent = await sendChannelMessage(workspace, conv, text);
        if (sent.ok) {
          pushMessage(conv, 'bot', text);
          conv.followUpSentAt = now();
          saveDb();
          console.log('[followup] enviado workspace=' + workspace.slug + ' canal=' + conv.channel);
        }
      }
    }
  } catch (err) { console.error('[followup]', err.message); }
  finally { followUpRunning = false; }
}

/* ===== Reuniões agendadas pela IA / manuais ===== */
const MEETING_STATUSES = ['agendada','confirmada','cancelada','realizada','faltou'];
function meetingWhen(v){
  if(!v) return null;
  let t=String(v).trim();
  // "2026-12-22T14:00" sem fuso = horário de São Paulo
  if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(t)) t=t+(t.length===16?':00':'')+'-03:00';
  const d=new Date(t); return Number.isNaN(d.getTime())?null:d;
}
function fmtMeetingWhen(iso){
  const d=new Date(iso); if(Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});
}
function publicMeeting(m){
  const start=new Date(m.startsAt), end=new Date(m.endsAt||new Date(start.getTime()+30*60000));
  const fmt=(d)=>d.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
  const title=m.title||('Reunião com '+(m.name||'lead'));
  const details=['Lead: '+(m.name||''),m.phone?'WhatsApp: '+m.phone:'',m.email?'E-mail: '+m.email:'',
    m.meetingLink?'Link da reunião: '+m.meetingLink:'','Agendado pela Techne Automações'].filter(Boolean).join('\n');
  const google='https://calendar.google.com/calendar/render?action=TEMPLATE&text='+encodeURIComponent(title)+
    '&dates='+fmt(start)+'/'+fmt(end)+'&details='+encodeURIComponent(details)+
    (m.meetingLink?'&location='+encodeURIComponent(m.meetingLink):'')+'&ctz=America%2FSao_Paulo';
  return {...m, googleCalendarUrl:google, whenLabel:fmtMeetingWhen(m.startsAt)};
}
function meetingIcs(m){
  const esc=(x)=>String(x||'').replace(/\\/g,'\\\\').replace(/;/g,'\\;').replace(/,/g,'\\,').replace(/\n/g,'\\n');
  const fmt=(d)=>new Date(d).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
  return ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Techne Automacoes//Reunioes//PT-BR','BEGIN:VEVENT',
    'UID:'+m.id+'@automacoes.technedigital.com.br','DTSTAMP:'+fmt(new Date()),'DTSTART:'+fmt(m.startsAt),
    'DTEND:'+fmt(m.endsAt||new Date(new Date(m.startsAt).getTime()+30*60000)),
    'SUMMARY:'+esc(m.title||('Reunião com '+(m.name||'lead'))),
    'DESCRIPTION:'+esc(['Lead: '+(m.name||''),m.phone?'WhatsApp: '+m.phone:'',m.meetingLink||''].filter(Boolean).join('\n')),
    m.meetingLink?'LOCATION:'+esc(m.meetingLink):'','STATUS:'+(m.status==='cancelada'?'CANCELLED':'CONFIRMED'),
    'END:VEVENT','END:VCALENDAR'].filter(Boolean).join('\r\n');
}
function meetingConflict(workspaceId,start,end,ignoreId){
  return (db.meetings||[]).find((m)=>m.workspaceId===workspaceId&&m.id!==ignoreId&&
    ['agendada','confirmada'].includes(m.status)&&new Date(m.startsAt)<end&&new Date(m.endsAt||m.startsAt)>start)||null;
}
function upsertMeeting(workspace,input,actor){
  if(!Array.isArray(db.meetings)) db.meetings=[];
  const start=meetingWhen(input.startsAt||input.start||input.dataHora);
  if(!start) return {error:'Informe data e hora válidas da reunião.'};
  const duration=Math.min(480,Math.max(5,Number(input.durationMinutes)||30));
  const end=input.endsAt?meetingWhen(input.endsAt):new Date(start.getTime()+duration*60000);
  if(!end||end<=start) return {error:'Horário de término inválido.'};
  const phone=String(input.phone||input.whatsapp||'').replace(/\D/g,'');
  const email=String(input.email||'').trim().toLowerCase();
  let lead=input.leadId?(db.leads||[]).find((l)=>l.id===input.leadId&&l.workspaceId===workspace.id):null;
  if(!lead&&input.conversationId) lead=(db.leads||[]).find((l)=>l.conversationId===input.conversationId&&l.workspaceId===workspace.id);
  if(!lead&&(phone||email)) lead=(db.leads||[]).find((l)=>l.workspaceId===workspace.id&&
    ((phone&&String(l.whatsapp||'').replace(/\D/g,'').endsWith(phone.slice(-10)))||(email&&String(l.email||'').toLowerCase()===email)));
  const dup=db.meetings.find((m)=>m.workspaceId===workspace.id&&['agendada','confirmada'].includes(m.status)&&
    Math.abs(new Date(m.startsAt)-start)<60000&&
    ((lead&&m.leadId===lead.id)||(phone&&String(m.phone||'').replace(/\D/g,'').endsWith(phone.slice(-10)))||
     (input.conversationId&&m.conversationId===input.conversationId)));
  if(dup&&!input.forceNew) return {meeting:dup,duplicated:true};
  const cal=getIntegrations(workspace).calendar||{};
  const m={id:uid('meet'),workspaceId:workspace.id,leadId:lead?lead.id:(input.leadId||''),
    contactId:input.contactId||'',name:String(input.name||(lead&&(lead.nome||lead.username))||'').slice(0,120),
    phone:phone||(lead?String(lead.whatsapp||'').replace(/\D/g,''):''),email:email||(lead?lead.email||'':''),
    channel:input.channel||(lead?lead.channel:'')||'',startsAt:start.toISOString(),endsAt:end.toISOString(),
    timezone:'America/Sao_Paulo',title:String(input.title||'').slice(0,160)||('Reunião com '+String(input.name||(lead&&(lead.nome||lead.username))||'lead')),
    meetingLink:String(input.meetingLink||input.link||cal.link||'').slice(0,500),
    status:MEETING_STATUSES.includes(input.status)?input.status:'agendada',
    origin:input.origin==='manual'?'manual':'ia',conversationId:input.conversationId||(lead?lead.conversationId||'':''),
    notes:String(input.notes||'').slice(0,1000),reminder1hSentAt:null,reminderAtSentAt:null,
    createdAt:now(),updatedAt:now()};
  const conflict=meetingConflict(workspace.id,start,end,null);
  if(conflict) m.conflictWith=conflict.id;
  db.meetings.unshift(m);
  if(lead){lead.stage='agendado';lead.updatedAt=now();}
  recordEvent(workspace.id,'meeting','📅 Reunião agendada',
    (m.name||'Lead')+' · '+fmtMeetingWhen(m.startsAt)+(m.meetingLink?' · link na ficha':''),
    m.channel||'sistema',{conversationId:m.conversationId,leadId:m.leadId,section:'meetings'});
  audit(actor||null,'meeting.created','Reunião '+(m.origin==='ia'?'agendada pela IA':'criada manualmente')+
    ' em "'+workspace.name+'" para '+fmtMeetingWhen(m.startsAt)+' ('+(m.name||'lead')+').',workspace.id);
  saveDb();
  return {meeting:m,conflict:conflict?publicMeeting(conflict):null};
}
function parseMeetingDateHeuristic(text){
  const t=String(text||'');
  const nowSp=new Date(new Date().toLocaleString('en-US',{timeZone:'America/Sao_Paulo'}));
  let day=null;
  const dm=t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  const tm=t.match(/\b(?:às|as|para as|horário de)?\s*(\d{1,2})(?:[:h](\d{2}))?\s*(?:h|horas)?\b/i);
  if(/amanh[ãa]/i.test(t)){day=new Date(nowSp);day.setDate(day.getDate()+1);}
  else if(/\bhoje\b/i.test(t)){day=new Date(nowSp);}
  else if(dm){day=new Date(Number(dm[3]?(dm[3].length===2?'20'+dm[3]:dm[3]):nowSp.getFullYear()),Number(dm[2])-1,Number(dm[1]));}
  if(!day||!tm) return null;
  const hh=Number(tm[1]),mm=Number(tm[2]||0);
  if(hh>23||mm>59) return null;
  const pad=(n)=>String(n).padStart(2,'0');
  return day.getFullYear()+'-'+pad(day.getMonth()+1)+'-'+pad(day.getDate())+'T'+pad(hh)+':'+pad(mm);
}
async function processAiMeeting(workspace,conv,replyText,userText){
  let text=String(replyText||'');
  const marker=text.match(/\[\[REUNIAO(?::([^\]]+))?\]\]/i);
  const cancel=/\[\[REUNIAO_CANCELAR\]\]/i.test(text);
  const resched=text.match(/\[\[REUNIAO_REMARCAR:([^\]]+)\]\]/i);
  text=text.replace(/\[\[REUNIAO(?::[^\]]+)?\]\]/gi,'').replace(/\[\[REUNIAO_CANCELAR\]\]/gi,'')
    .replace(/\[\[REUNIAO_REMARCAR:[^\]]+\]\]/gi,'').trim();
  if(!conv) return text;
  const d=(conv.state&&conv.state.data)||{};
  const base={name:d.nome||conv.username||'',phone:d.whatsapp||(conv.channel==='whatsapp'?conv.userId:''),
    email:d.email||'',channel:conv.channel,conversationId:conv.id,origin:'ia'};
  const future=(db.meetings||[]).filter((m)=>m.workspaceId===workspace.id&&m.conversationId===conv.id&&
    ['agendada','confirmada'].includes(m.status)&&new Date(m.startsAt)>new Date(Date.now()-3600e3))
    .sort((a,b)=>String(a.startsAt).localeCompare(String(b.startsAt)))[0];
  try{
    if(cancel&&future){
      future.status='cancelada';future.updatedAt=now();
      recordEvent(workspace.id,'meeting','📅 Reunião cancelada',(future.name||'Lead')+' · '+fmtMeetingWhen(future.startsAt),
        conv.channel,{conversationId:conv.id,leadId:future.leadId,section:'meetings'});
      audit(null,'meeting.cancelled','Reunião cancelada pela IA em "'+workspace.name+'".',workspace.id);saveDb();
      return text;
    }
    if(resched&&future){
      let data={};try{data=JSON.parse(resched[1]);}catch{data={startsAt:resched[1]};}
      const start=meetingWhen(data.startsAt||data.dataHora||parseMeetingDateHeuristic(resched[1]));
      if(start){const dur=new Date(future.endsAt)-new Date(future.startsAt);
        future.startsAt=start.toISOString();future.endsAt=new Date(start.getTime()+dur).toISOString();
        future.status='agendada';future.reminder1hSentAt=null;future.reminderAtSentAt=null;future.updatedAt=now();
        recordEvent(workspace.id,'meeting','📅 Reunião remarcada',(future.name||'Lead')+' · '+fmtMeetingWhen(future.startsAt),
          conv.channel,{conversationId:conv.id,leadId:future.leadId,section:'meetings'});
        audit(null,'meeting.rescheduled','Reunião remarcada pela IA em "'+workspace.name+'" para '+fmtMeetingWhen(future.startsAt)+'.',workspace.id);
        saveDb();}
      return text;
    }
    let data=null;
    if(marker&&marker[1]){try{data=JSON.parse(marker[1]);}catch{data={startsAt:marker[1]};}}
    else if(/(agendad[oa]|confirmad[oa]|marcad[oa]|registrad[oa]|te espero|nos vemos)/i.test(text)&&
      /(reuni[ãa]o|liga[çc][ãa]o|chamada|encontro|hor[áa]rio)/i.test(text+' '+(userText||''))){
      const when=parseMeetingDateHeuristic(text)||parseMeetingDateHeuristic(userText);
      if(when) data={startsAt:when};
    }
    if(data&&(data.startsAt||data.dataHora)){
      if(!conv.state) conv.state={data:{}};
      if(!conv.state.data) conv.state.data={};
      if(base.name&&!conv.state.data.nome) conv.state.data.nome=base.name;
      if(base.phone&&conv.channel==='whatsapp'&&!conv.state.data.whatsapp)
        conv.state.data.whatsapp=String(base.phone).replace(/\D/g,'').replace(/^55(?=\d{10,11}$)/,'');
      upsertLead(conv);
      const r=upsertMeeting(workspace,{...base,...data,name:data.name||base.name,
        phone:data.phone||data.whatsapp||base.phone,email:data.email||base.email,
        meetingLink:data.meetingLink||data.link||''},null);
      if(r.meeting&&!r.duplicated){
        const link=r.meeting.meetingLink;
        if(link&&!text.includes(link)) text+='\n\n📅 Reunião registrada para '+fmtMeetingWhen(r.meeting.startsAt)+
          '.\nLink para participar: '+link;
        else if(!/registrad|agendad/i.test(text)) text+='\n\n📅 Reunião registrada para '+fmtMeetingWhen(r.meeting.startsAt)+'.';
      }
    }
  }catch(err){console.log('[reunioes] workspace='+workspace.slug+': '+err.message);}
  return text;
}
async function processAiActions(workspace,conv,replyText,userText){
  const afterSale=await processAiSale(workspace,conv,replyText);
  return processAiMeeting(workspace,conv,afterSale,userText);
}
function runMeetingReminders(){
  if(!Array.isArray(db.meetings)) return;
  let changed=false;const t=Date.now();
  for(const m of db.meetings){
    if(!['agendada','confirmada'].includes(m.status)) continue;
    const start=new Date(m.startsAt).getTime();
    if(!m.reminder1hSentAt&&start-t<=3600e3&&start-t>0){
      m.reminder1hSentAt=now();changed=true;
      recordEvent(m.workspaceId,'meeting','⏰ Reunião em 1 hora',(m.name||'Lead')+' · '+fmtMeetingWhen(m.startsAt),
        m.channel||'sistema',{conversationId:m.conversationId,leadId:m.leadId,section:'meetings'});
    }
    if(!m.reminderAtSentAt&&start<=t&&t-start<15*60000){
      m.reminderAtSentAt=now();changed=true;
      recordEvent(m.workspaceId,'meeting','📅 Reunião agora',(m.name||'Lead')+' · '+fmtMeetingWhen(m.startsAt)+
        (m.meetingLink?' · link no menu Reuniões':''),m.channel||'sistema',
        {conversationId:m.conversationId,leadId:m.leadId,section:'meetings'});
    }
  }
  if(changed) saveDb();
}


async function aiReply(workspace, userText, extraInstructions = '', conv = null) {
  if (automationsBlocked(workspace)) return null;
  const resolvedAi = resolveAiWithSource(workspace);
  const ai = resolvedAi.ai;
  if (!ai.enabled || !ai.apiKey) return null;
  if (usageLimitHit(workspace, 'tokens', resolvedAi.source)) {
    console.log('[uso] limite mensal da IA integrada atingido workspace=' + workspace.slug);
    notifyAiLimit(workspace, 'tokens');
    return null;
  }
  const provider = ai.provider || 'openai';
  let instructions = (ai.instructions || '').trim() ||
    `Você é o atendimento automático da empresa ${workspace.name} no Instagram. ` +
    'Responda de forma curta, simpática e em português, ajudando a pessoa e ' +
    'convidando para continuar a conversa. Não invente preços nem prazos.';
  const kbText = [ai.knowledge || '']
    .concat((Array.isArray(ai.knowledgeFiles) ? ai.knowledgeFiles : []).map((f) => f.text || ''))
    .join('\n\n');
  const kb = knowledgeChunks(kbText, userText);
  if (kb) instructions += '\n\nBase de conhecimento da empresa (use só estas informações; se não estiver aqui, diga que vai confirmar):\n' + kb;
  const calLink = (getIntegrations(workspace).calendar || {}).link || '';
  instructions += '\n\nData/hora atual: ' + new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) + ' (America/Sao_Paulo).';
  instructions += '\nREGRAS DE ATENDIMENTO: você TEM memória desta conversa (histórico abaixo). Nunca recomece do zero, nunca se reapresente se já se apresentou, nunca peça de novo o que a pessoa já informou (nome, interesse, dia, horário). Avance sempre para o próximo passo. Se a pessoa quer agendar: colete nome, interesse e dia/horário; confira a agenda informada; se o horário estiver livre, RESUMA o agendamento (nome, interesse, dia e hora) e peça confirmação; quando ela confirmar, finalize dizendo que está agendado/registrado e que a equipe enviará a confirmação, e pergunte se precisa de algo mais. Se já finalizou, só responda dúvidas novas. Não prometa horário ocupado.';
  if (calLink) instructions += '\nLink oficial de agendamento (envie quando for agendar/confirmar): ' + calLink;
  instructions += '\nREGISTRO DE REUNIÃO (obrigatório): quando a pessoa CONFIRMAR dia e horário de reunião/ligação, termine a resposta com o marcador interno exato [[REUNIAO:{"name":"nome","startsAt":"AAAA-MM-DDTHH:MM","durationMinutes":30,"title":"Reunião com nome"}]] usando data/hora de America/Sao_Paulo. O marcador é removido antes de enviar e cria a reunião no painel. Nunca mostre nem explique o marcador. Se cancelar, termine com [[REUNIAO_CANCELAR]]. Se remarcar, termine com [[REUNIAO_REMARCAR:{"startsAt":"AAAA-MM-DDTHH:MM"}]]. Só use marcador com confirmação explícita, nunca para horário apenas sugerido.';
  const catalog = (db.products || []).filter((pr) => pr.workspaceId === workspace.id && pr.active);
  if (catalog.length) {
    instructions += '\nCATÁLOGO (apresente quando fizer sentido; preços em R$):\n' +
      catalog.map((pr) => '- ' + pr.name + ': R$ ' + Number(pr.price).toFixed(2).replace('.', ',') +
        (pr.description ? ' — ' + pr.description : '')).join('\n') +
      '\nQuando a pessoa CONFIRMAR que quer comprar um item, termine sua resposta com o marcador exato [PEDIDO: nome do item] (o sistema gera o Pix automaticamente). Não invente itens fora do catálogo.';
  }
  if (ai.goal) instructions += '\nMETA DESTA CONVERSA: conduza naturalmente a pessoa até: ' + ai.goal + '. Avance um passo por mensagem, sem pressionar.';
  const agenda = await calendarContext(workspace);
  if (agenda) instructions += '\n' + agenda;
  if (conv && conv.state && conv.state.data && Object.keys(conv.state.data).length) {
    instructions += '\nDados já coletados desta pessoa: ' + JSON.stringify(conv.state.data).slice(0, 600);
  }
  if (conv && Array.isArray(conv.messages) && conv.messages.length) {
    const histMsgs = conv.messages.length && conv.messages[conv.messages.length-1].from==='user' ? conv.messages.slice(0,-1) : conv.messages;
    const hist = histMsgs.slice(-16).map((m) => (m.from === 'user' ? 'Cliente: ' : 'Você: ') + String(m.text || '').slice(0, 300)).join('\\n');
    instructions += '\n\nHistórico recente da conversa (continue daqui, sem repetir):\n' + hist;
  }
  if (extraInstructions) instructions += '\n\n' + extraInstructions;
  instructions = instructions.slice(0, 12000);
  const user = String(userText || '').slice(0, 1000);
  try {
    let text = '';
    if (provider === 'gemini') {
      const models = [...new Set([effectiveAiModel('gemini', ai.model), 'gemini-2.5-flash', 'gemini-2.0-flash'])];
      let res = null; let data = {}; let usedModel = models[0];
      for (const model of models) {
        usedModel = model;
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': ai.apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: instructions }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: { maxOutputTokens: 300, temperature: 0.7 },
          }),
          signal: AbortSignal.timeout(20000),
        });
        data = await res.json().catch(() => ({}));
        if (res.ok) break;
        console.log(`[integracoes] IA gemini ${model} workspace=${workspace.slug}: HTTP ${res.status}`);
        if (res.status !== 404) return null;
      }
      if (!res || !res.ok) return null;
      const um = data.usageMetadata || {};
      recordUsage(workspace, 'ai_text', { provider: 'gemini', model: usedModel, source: resolvedAi.source,
        inputTokens: um.promptTokenCount, outputTokens: um.candidatesTokenCount, totalTokens: um.totalTokenCount });
      const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      text = Array.isArray(parts) ? parts.map((p) => p.text || '').join('').trim() : '';
    } else if (provider === 'claude') {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': ai.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: effectiveAiModel('claude', ai.model), max_tokens: 300, temperature: 0.7,
          system: instructions, messages: [{ role: 'user', content: user }],
        }),
        signal: AbortSignal.timeout(20000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { console.log(`[integracoes] IA claude workspace=${workspace.slug}: HTTP ${res.status}`); return null; }
      recordUsage(workspace, 'ai_text', { provider: 'claude', model: effectiveAiModel('claude', ai.model), source: resolvedAi.source,
        inputTokens: data.usage && data.usage.input_tokens, outputTokens: data.usage && data.usage.output_tokens });
      text = Array.isArray(data.content)
        ? data.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim() : '';
    } else {
      const res = await fetch(`${OPENAI_API_BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ai.apiKey}` },
        body: JSON.stringify({
          model: effectiveAiModel('openai', ai.model),
          messages: [
            { role: 'system', content: instructions },
            { role: 'user', content: user },
          ],
          max_tokens: 300, temperature: 0.7,
        }),
        signal: AbortSignal.timeout(20000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { console.log(`[integracoes] IA openai workspace=${workspace.slug}: HTTP ${res.status}`); return null; }
      recordUsage(workspace, 'ai_text', { provider: 'openai', model: effectiveAiModel('openai', ai.model), source: resolvedAi.source,
        inputTokens: data.usage && data.usage.prompt_tokens, outputTokens: data.usage && data.usage.completion_tokens,
        totalTokens: data.usage && data.usage.total_tokens });
      text = data.choices && data.choices[0] && data.choices[0].message &&
        String(data.choices[0].message.content || '').trim();
    }
    return text ? text.slice(0, 1000) : null;
  } catch (err) {
    console.log(`[integracoes] IA workspace=${workspace.slug}: falha (${err.message})`);
    return null;
  }
}

/* Envia texto pelo WhatsApp Cloud API do workspace. Retorna {ok} sem lançar. */
async function sendWhatsAppDetailed(number, to, message, workspace) {
  const res = await fetch(`${META_GRAPH_BASE}/${GRAPH_API_VERSION}/${encodeURIComponent(number.phoneNumberId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + number.token },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: String(to).replace(/\D/g, ''), type: 'text',
      text: { body: String(message).slice(0, 1000) } }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && workspace) recordUsage(workspace, 'whatsapp_sent', { provider: 'whatsapp' });
  if (!res.ok) console.error('[whatsapp] envio recusado workspace=' + (workspace ? workspace.slug : '?') + ': ' + graphErrorDetail(data, res.status));
  return { ok: res.ok, status: res.status, data };
}
async function sendWhatsAppFromNumber(number, to, message, workspace) {
  const r = await sendWhatsAppDetailed(number, to, message, workspace);
  return r.ok;
}
function allWhatsAppNumbers(workspace, includePaused) {
  const it = getIntegrations(workspace);
  const list = [];
  if (it.whatsapp.phoneNumberId && it.whatsapp.token) {
    list.push({ id: 'principal', label: it.whatsapp.label || 'Principal', phoneNumberId: it.whatsapp.phoneNumberId,
      wabaId: it.whatsapp.wabaId || '', token: it.whatsapp.token, displayPhone: it.whatsapp.displayPhone || '',
      verifiedName: it.whatsapp.verifiedName || '', method: it.whatsapp.method || '', primary: true, paused: false });
  }
  for (const n of it.whatsappNumbers || []) {
    if (n.phoneNumberId && n.token && !list.some((x) => x.phoneNumberId === n.phoneNumberId)) list.push(n);
  }
  const limit = planAccountLimits(workspace).whatsapp;
  list.forEach((n, i) => { n.paused = i >= limit; });
  return includePaused ? list : list.filter((n) => !n.paused);
}

/* ===== Contas por canal: chave estável p/ inbox/automações ===== */
function accountKeyOf(channel, id) { return channel + ':' + String(id || ''); }
function channelAccounts(workspace) {
  const out = [];
  for (const n of allWhatsAppNumbers(workspace, true)) {
    out.push({ key: accountKeyOf('whatsapp', n.phoneNumberId), channel: 'whatsapp', id: String(n.phoneNumberId),
      label: n.displayPhone || n.label || n.verifiedName || 'WhatsApp',
      detail: [n.verifiedName, n.label].filter((x, i, a) => x && a.indexOf(x) === i && x !== (n.displayPhone || '')).join(' · '),
      primary: Boolean(n.primary), paused: Boolean(n.paused), profilePictureUrl: '' });
  }
  for (const a of instagramAccountsOf(workspace)) {
    out.push({ key: accountKeyOf('instagram', a.accountId), channel: 'instagram', id: String(a.accountId),
      label: '@' + (a.username || a.accountId), detail: 'Instagram',
      primary: Boolean(a.primary), paused: Boolean(a.paused), profilePictureUrl: a.profilePictureUrl || '' });
  }
  for (const pg of facebookPagesOf(workspace)) {
    out.push({ key: accountKeyOf('messenger', pg.id), channel: 'messenger', id: String(pg.id),
      label: pg.name || ('Página ' + pg.id), detail: 'Facebook / Messenger',
      primary: Boolean(pg.primary), paused: Boolean(pg.paused), profilePictureUrl: '' });
  }
  return out;
}
function primaryAccountKey(workspace, channel) {
  if (!workspace || channel === 'simulador') return 'simulador:';
  const list = channelAccounts(workspace).filter((a) => a.channel === channel);
  const chosen = list.find((a) => a.primary && !a.paused) || list.find((a) => !a.paused) || list[0];
  return chosen ? chosen.key : accountKeyOf(channel, '');
}
function conversationAccountKey(conv, workspace) {
  if (conv && conv.accountKey) return conv.accountKey;
  const ws = workspace || db.workspaces.find((w) => w.id === (conv && conv.workspaceId));
  return primaryAccountKey(ws, conv ? conv.channel : '');
}
function accountLabelOf(workspace, key) {
  const found = channelAccounts(workspace).find((a) => a.key === key);
  if (found) return (found.channel === 'whatsapp' ? 'WhatsApp ' : found.channel === 'instagram' ? '' : 'Messenger ') + found.label;
  return key && key.startsWith('simulador') ? 'Simulador' : 'Conta principal';
}
function sanitizeAccountKeys(input, workspace) {
  if (!Array.isArray(input)) return [];
  const valid = new Set(channelAccounts(workspace).filter((a) => !a.paused).map((a) => a.key));
  return [...new Set(input.map((x) => String(x || '').trim()).filter((x) => valid.has(x)))].slice(0, 9);
}
function accountKeysAllow(keys, key) {
  return !Array.isArray(keys) || !keys.length || keys.includes(key);
}
function aiAccountAllowed(workspace, key) {
  return accountKeysAllow(getIntegrations(workspace).ai.accountKeys, key);
}

async function sendWhatsAppText(workspace, toDigits, message) {
  const wa = getIntegrations(workspace).whatsapp;
  const digits = String(toDigits || '').replace(/\D/g, '');
  if (!wa.phoneNumberId || !wa.token || !digits || !message) return { ok: false, skipped: true };
  if (usageLimitHit(workspace, 'whatsapp')) return { ok: false, skipped: true, limit: true };
  const to = digits.length <= 11 ? '55' + digits : digits;
  try {
    const { ok, status } = await graphFetch(`/${encodeURIComponent(wa.phoneNumberId)}/messages`, {
      method: 'POST', token: wa.token,
      body: { messaging_product: 'whatsapp', to, type: 'text', text: { body: String(message).slice(0, 1000) } },
    });
    console.log(`[integracoes] whatsapp workspace=${workspace.slug}: ${ok ? 'ok' : 'HTTP ' + status}`);
    if (ok) recordUsage(workspace, 'whatsapp_sent', { provider: 'whatsapp' });
    return { ok };
  } catch (err) {
    console.log(`[integracoes] whatsapp workspace=${workspace.slug}: falha (${err.message})`);
    return { ok: false };
  }
}

/* ================================================================== */
/* 5. Motor de fluxos                                                  */
/* ================================================================== */

function isLiveCampaign(c) {
  return Boolean(c && c.active && c.status !== 'draft');
}
function findCampaign(workspaceId, triggerType, text, accountKey) {
  const t = normalize(text);
  return db.campaigns.find(
    (c) => c.workspaceId === workspaceId && isLiveCampaign(c) && c.trigger.type === triggerType &&
      accountKeysAllow(c.accountKeys, accountKey) &&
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
  const isNew = !lead;
  const before = lead ? JSON.stringify([lead.nome, lead.whatsapp, lead.email, lead.interesse, lead.tags]) : '';
  if (!lead) {
    lead = {
      id: uid('lead'), workspaceId: conv.workspaceId, conversationId: conv.id,
      username: conv.username || '', channel: conv.channel, createdAt: now(), tags: [], stage: 'novo', notes: '',
    };
    db.leads.unshift(lead);
  }
  lead.nome = d.nome || lead.nome || '';
  lead.whatsapp = d.whatsapp || lead.whatsapp || '';
  lead.email = d.email || lead.email || '';
  lead.interesse = d.interesse || lead.interesse || '';
  lead.data = { ...(lead.data || {}), ...d };
  lead.channel = conv.channel || lead.channel;
  lead.origin = campaign ? campaign.name : (lead.origin || conv.channel || '');
  if (!lead.consentStatus) {
    lead.consentStatus = lead.optOut ? 'opt-out' : 'conversa-iniciada-pelo-contato';
  }
  if (!lead.stage) lead.stage = 'novo';
  lead.campaignId = conv.state.campaignId || lead.campaignId || '';
  lead.campaignName = campaign ? campaign.name : lead.campaignName || '';
  for (const tag of conv.state.tags || []) if (!lead.tags.includes(tag)) lead.tags.push(tag);
  lead.updatedAt = now();
  const goalNew = Boolean((lead.whatsapp || lead.email) && !conv.goalReached);
  if (goalNew) conv.goalReached = now();
  if (isNew && conv.channel !== 'simulador') {
    recordEvent(conv.workspaceId, 'lead', '◎ Novo lead',
      (lead.nome || lead.username || 'Sem nome') + (lead.interesse ? ' — ' + String(lead.interesse).slice(0, 90) : ''),
      conv.channel, { conversationId: conv.id, leadId: lead.id, section: 'leads' });
  }
  if (goalNew && conv.channel !== 'simulador') {
    recordEvent(conv.workspaceId, 'goal', '🎯 Meta da IA atingida',
      (lead.nome || lead.username || 'Cliente') + ' deixou ' + (lead.whatsapp ? 'o WhatsApp' : 'o e-mail') + '.',
      conv.channel, { conversationId: conv.id, leadId: lead.id, section: 'leads' });
  }
  const after = JSON.stringify([lead.nome, lead.whatsapp, lead.email, lead.interesse, lead.tags]);
  if (isNew || after !== before) {
    const workspace = db.workspaces.find((w) => w.id === conv.workspaceId);
    if (workspace) {
      fireIntegrations(workspace, 'lead.criado', {
        campaign,
        contact: {
          nome: lead.nome, whatsapp: lead.whatsapp, email: lead.email,
          username: lead.username, tags: lead.tags,
          origem: campaign ? campaign.name : (lead.channel || ''),
        },
      });
    }
  }
  return lead;
}


/* ----- LGPD: opt-out por contato ("PARE"/"SAIR") e consentimento ----- */
const OPT_OUT_CONFIRMATION = 'Pronto! Você não receberá mais mensagens de campanha por aqui. ' +
  'Se precisar de atendimento, é só chamar neste mesmo canal.';
function isOptOutText(text) {
  const t = normalize(text).replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
  return ['PARE', 'SAIR', 'PARAR', 'DESCADASTRAR', 'STOP'].includes(t);
}
function phoneKey(v) {
  const d = String(v || '').replace(/\D/g, '');
  return d.startsWith('55') && d.length > 11 ? d.slice(2) : d;
}
function contactMatches(c, idn) {
  if (!c || !idn) return false;
  if (idn.phone && c.phone && phoneKey(c.phone) === phoneKey(idn.phone)) return true;
  if (idn.email && c.email && cleanEmail(c.email) === cleanEmail(idn.email)) return true;
  const ig = String(idn.instagramId || '').replace(/^ig:/i, '');
  if (ig && c.instagramId && String(c.instagramId).replace(/^ig:/i, '') === ig) return true;
  if (idn.username && c.username &&
      String(c.username).toLowerCase() === String(idn.username).toLowerCase()) return true;
  return false;
}
function findContact(workspaceId, idn) {
  return (db.contacts || []).find((c) => c.workspaceId === workspaceId && contactMatches(c, idn)) || null;
}
function isOptedOut(workspaceId, idn) {
  return (db.contacts || []).some((c) => c.workspaceId === workspaceId &&
    c.optIn === false && contactMatches(c, idn));
}
function optedOutForConversation(conv) {
  if (!conv) return false;
  if (conv.optOut) return true;
  const d = (conv.state && conv.state.data) || {};
  return isOptedOut(conv.workspaceId, {
    phone: conv.channel === 'whatsapp' ? conv.userId : d.whatsapp,
    email: d.email, instagramId: conv.channel === 'instagram' ? conv.userId : '',
    username: conv.username,
  });
}
/* Registra o opt-out: cria/atualiza o contato como bloqueado para disparos
 * e marca os leads da mesma pessoa. O registro mínimo fica para o bloqueio
 * continuar valendo (sai se o cliente excluir o contato a pedido). */
function markOptOut(workspace, { channel, userId, username, phone, email }) {
  if (!Array.isArray(db.contacts)) db.contacts = [];
  const idn = {
    phone: phone || (channel === 'whatsapp' ? userId : ''),
    email: email || '',
    instagramId: channel === 'instagram' ? userId : '',
    username: username || '',
  };
  let contact = findContact(workspace.id, idn);
  if (!contact) {
    contact = { id: uid('contact'), workspaceId: workspace.id, name: username || '',
      phone: phoneKey(idn.phone), email: cleanEmail(idn.email), tags: [],
      instagramId: idn.instagramId || '', username: username || '',
      source: channel || 'mensagem', createdAt: now() };
    db.contacts.unshift(contact);
  }
  contact.optIn = false;
  contact.consentStatus = 'opt-out';
  contact.optOutAt = now();
  contact.optOutChannel = channel || '';
  if (idn.instagramId && !contact.instagramId) contact.instagramId = idn.instagramId;
  if (username && !contact.username) contact.username = username;
  for (const lead of db.leads || []) {
    if (lead.workspaceId !== workspace.id) continue;
    const leadIdn = { phone: lead.whatsapp, email: lead.email, username: lead.username,
      instagramId: '' };
    const conv = db.conversations.find((c) => c.id === lead.conversationId);
    if (conv && conv.channel === 'instagram') leadIdn.instagramId = conv.userId;
    if (contactMatches({ phone: leadIdn.phone, email: leadIdn.email,
        instagramId: leadIdn.instagramId, username: leadIdn.username }, idn) ||
        (conv && conv.userId === userId && conv.channel === channel)) {
      lead.optOut = true;
      lead.consentStatus = 'opt-out';
      lead.optOutAt = contact.optOutAt;
    }
  }
  audit(null, 'privacy.opt_out',
    `Opt-out registrado (${channel || 'mensagem'}): contato bloqueado para disparos em "${workspace.name}".`,
    workspace.id);
  recordEvent(workspace.id, 'optout', '🚫 Contato pediu para parar (opt-out)',
    'Disparos para essa pessoa foram bloqueados automaticamente.', channel || '',
    { section: 'contacts' });
  return contact;
}

function captureLeadFromConversation(workspace, conv, lastText) {
  if (!conv.state) conv.state = { campaignId: null, stepIndex: 0, awaiting: null, data: {}, tags: [] };
  if (!conv.state.data) conv.state.data = {};
  if (conv.channel === 'whatsapp' && conv.userId) conv.state.data.whatsapp = conv.state.data.whatsapp || conv.userId;
  if (conv.username && !conv.state.data.nome) conv.state.data.nome = conv.username;
  if (lastText && !conv.state.data.interesse) conv.state.data.interesse = String(lastText).slice(0, 200);
  const lead = upsertLead(conv);
  markProspectReply(workspace, conv);
  return lead;
}

async function runFlow(conv) {
  const replies = [];
  const campaign = db.campaigns.find((c) => c.id === conv.state.campaignId && c.workspaceId === conv.workspaceId);
  if (!campaign) {
    conv.state = { campaignId: null, stepIndex: 0, awaiting: null, data: {}, tags: [] };
    return replies;
  }
  let guard = 0;
  while (conv.state.stepIndex < campaign.steps.length && guard < 60) {
    guard += 1;
    const step = campaign.steps[conv.state.stepIndex];
    const advance = () => {
      if (step.nextId === '__fim__') {
        conv.state.stepIndex = campaign.steps.length;
      } else if (step.nextId) {
        const idx = campaign.steps.findIndex((x) => x.id === step.nextId);
        conv.state.stepIndex = idx >= 0 ? idx : campaign.steps.length;
      } else {
        conv.state.stepIndex += 1;
      }
    };
    if (step.type === 'message') {
      const buttons = (step.buttons || []).filter(Boolean);
      replies.push({ text: renderText(step.text, conv.state.data), buttons });
      advance();
      if (buttons.length) { conv.state.awaiting = { type: 'button', buttons }; return replies; }
    } else if (step.type === 'collect') {
      replies.push({ text: renderText(step.prompt, conv.state.data), buttons: [] });
      conv.state.awaiting = { type: 'collect', field: step.field };
      advance();
      return replies;
    } else if (step.type === 'webhook' || step.type === 'sheets' || step.type === 'zapier' || step.type === 'crm') {
      const ws = db.workspaces.find((w) => w.id === conv.workspaceId);
      if (ws) {
        const d = conv.state.data || {};
        void fireWebhook(ws, step.event || 'lead.criado', {
          campaign, dest: step.type === 'webhook' ? 'webhook' : step.type,
          urlOverride: step.type === 'webhook' ? (step.url || '') : '',
          contact: { nome: d.nome || '', whatsapp: d.whatsapp || '', email: d.email || '',
            username: conv.username || '', tags: conv.state.tags || [],
            origem: campaign ? campaign.name : (conv.channel || '') },
        });
      }
      advance();
    } else if (step.type === 'whatsapp') {
      const ws = db.workspaces.find((w) => w.id === conv.workspaceId);
      const d = conv.state.data || {};
      if (ws && d.whatsapp) {
        void sendWhatsAppText(ws, d.whatsapp, renderText(step.text, d));
      }
      advance();
    } else if (step.type === 'email') {
      const ws = db.workspaces.find((w) => w.id === conv.workspaceId);
      const d = { ...(conv.state.data || {}), empresa: ws ? ws.name : '', link: (conv.state.data || {}).link || '' };
      const to = cleanEmail(step.toMode === 'fixed' ? renderText(step.to || '', d) : (d.email || ''));
      if (ws && isEmail(to)) {
        void sendWorkspaceMail(ws, to, renderText(step.subject || 'Mensagem de {empresa}', d),
          renderText(step.body || '', d), step.mode === 'html' ? 'html' : 'text')
          .then((r) => console.log('[email-fluxo] workspace=' + ws.slug + ' envio ' + (r.ok ? 'ok' : 'pulado/sem SMTP')))
          .catch((err) => console.error('[email-fluxo] falha workspace=' + ws.slug + ':', err.message));
      } else {
        console.log('[email-fluxo] sem destinatario valido; passo pulado.');
      }
      advance();
    } else if (step.type === 'ai') {
      const ws = db.workspaces.find((w) => w.id === conv.workspaceId);
      const d = conv.state.data || {};
      const aiText = ws ? await aiReply(ws, renderText(step.prompt || 'Cumprimente e ajude o cliente.', d),
        step.instructions || '') : null;
      if (aiText) replies.push({ text: await processAiActions(ws, conv, aiText, ''), buttons: [] });
      else if (step.fallback) replies.push({ text: renderText(step.fallback, d), buttons: [] });
      advance();
    } else if (step.type === 'setfield') {
      if (step.field) conv.state.data[step.field] = renderText(step.value || '', conv.state.data);
      advance();
    } else if (step.type === 'calendar') {
      const ws = db.workspaces.find((w) => w.id === conv.workspaceId);
      const link = ws ? (getIntegrations(ws).calendar.link || '').trim() : '';
      const text = renderText(step.text || 'Agende aqui:', conv.state.data) + (link ? `\n${link}` : '');
      replies.push({ text, buttons: [] });
      advance();
    } else if (step.type === 'tag') {
      if (step.tag && !conv.state.tags.includes(step.tag)) conv.state.tags.push(step.tag);
      advance();
    } else if (step.type === 'link') {
      let text = renderText(step.text, conv.state.data);
      if (step.url) text += `\n${step.url}`;
      const ws = db.workspaces.find((w) => w.id === conv.workspaceId);
      const calendarLink = ws && campaign.includeCalendarLink
        ? (getIntegrations(ws).calendar.link || '').trim() : '';
      if (calendarLink) text += `\n\nAgende aqui: ${calendarLink}`;
      replies.push({ text, buttons: [] });
      advance();
    } else {
      advance();
    }
  }
  upsertLead(conv);
  conv.state.awaiting = null;
  conv.state.finishedAt = now();
  return replies;
}

function getOrCreateConversation(workspaceId, { userId, username, channel, accountKey, accountLabel }) {
  const workspace0 = db.workspaces.find((w) => w.id === workspaceId);
  const key = accountKey || primaryAccountKey(workspace0, channel);
  let conv = db.conversations.find(
    (c) => c.workspaceId === workspaceId && c.userId === userId && c.channel === channel &&
      conversationAccountKey(c, workspace0) === key);
  if (!conv) {
    conv = {
      id: uid('conv'), workspaceId, userId, username: username || '', channel,
      accountKey: key, accountLabel: accountLabel || accountLabelOf(workspace0, key), unread: 0,
      messages: [], state: { campaignId: null, stepIndex: 0, awaiting: null, data: {}, tags: [] },
      createdAt: now(), updatedAt: now(),
    };
    db.conversations.unshift(conv);
    const workspace = db.workspaces.find((w) => w.id === workspaceId);
    if (workspace) {
      fireIntegrations(workspace, 'conversa.iniciada', {
        contact: { username: username || '', origem: channel },
      });
    }
  }
  if (username) conv.username = username;
  if (!conv.accountKey) { conv.accountKey = key; conv.accountLabel = accountLabel || accountLabelOf(workspace0, key); }
  return conv;
}
function pushMessage(conv, from, text, buttons) {
  conv.messages.push({ from, text, buttons: buttons || [], at: now() });
  conv.updatedAt = now();
  if (from === 'user') { conv.followUpSentAt = null; conv.unread = (conv.unread || 0) + 1; }
}

async function classifyIntent(workspace, campaigns, text) {
  const ai = resolveAi(workspace);
  if (!ai.apiKey || !campaigns.length) return null;
  const list = campaigns.map((c, i) => (i + 1) + '. ' + c.trigger.intent).join('\\n');
  const answer = await aiReply(workspace, text,
    'Classifique a mensagem do cliente em UMA das intenções abaixo. Responda SOMENTE com o número da intenção, ou 0 se nenhuma combinar claramente.\n' + list);
  const n = parseInt(String(answer || '').trim(), 10);
  return n >= 1 && n <= campaigns.length ? campaigns[n - 1] : null;
}
async function startCampaignIfMatches(workspace, conv, triggerType, text) {
  const accountKey = conversationAccountKey(conv, workspace);
  let campaign = findCampaign(workspace.id, triggerType, text, accountKey);
  if (!campaign) {
    const intentCampaigns = db.campaigns.filter((c) => c.workspaceId === workspace.id && isLiveCampaign(c) &&
      c.trigger.type === triggerType && c.trigger.intent && accountKeysAllow(c.accountKeys, accountKey));
    if (intentCampaigns.length) campaign = await classifyIntent(workspace, intentCampaigns, text);
  }
  if (!campaign) {
    const aiCfg = getIntegrations(workspace).ai;
    const channels = aiCfg.channels || {};
    const aiOn = Boolean(aiCfg.enabled && aiAccountAllowed(workspace, accountKey));
    if (triggerType === 'comment') {
      if (!aiOn || !channels.comments) return [];
      const aiComment = await aiReply(workspace, text,
        'A pessoa comentou num post. Responda convidando para continuar no direct.');
      return aiComment ? [{ text: aiComment, buttons: [] }] : [];
    }
    if (conv.channel === 'whatsapp' || conv.channel === 'messenger') {
      if (!aiOn || !channels[conv.channel]) return [];
      const aiText = await aiReply(workspace, text,
        conv.channel === 'whatsapp' ? 'Você está respondendo no WhatsApp da empresa. Seja breve e acolhedor.'
          : 'Você está respondendo no Messenger da empresa. Seja breve e acolhedor.', conv);
      return aiText ? [{ text: await processAiActions(workspace, conv, aiText, text), buttons: [] }] : [];
    }
    if (channels.instagram === false || !aiAccountAllowed(workspace, accountKey)) return [];
    const aiText = await aiReply(workspace, text, '', conv);
    if (aiText) return [{ text: await processAiActions(workspace, conv, aiText, text), buttons: [] }];
    const fallback = db.campaigns.find((c) => c.workspaceId === workspace.id && isLiveCampaign(c) &&
      c.trigger.type === 'direct' && accountKeysAllow(c.accountKeys, accountKey));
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
async function handleUserMessage(workspace, { userId, username, channel, triggerType, text, accountKey, accountLabel }) {
  const conv = getOrCreateConversation(workspace.id, { userId, username, channel, accountKey, accountLabel });
  pushMessage(conv, 'user', text);
  if (channel !== 'simulador') {
    recordEvent(workspace.id, triggerType === 'comment' ? 'comment' : 'message',
      triggerType === 'comment' ? '💬 Novo comentário no Instagram' : '✉ Nova mensagem no ' + (channel === 'whatsapp' ? 'WhatsApp' : channel === 'messenger' ? 'Messenger' : 'Instagram'),
      (username ? '@' + username + ': ' : '') + String(text).slice(0, 140),
      triggerType === 'comment' ? 'comment' : channel,
      { conversationId: conv.id, section: 'inbox' });
  }
  if (channel !== 'simulador' && triggerType === 'direct' && isOptOutText(text)) {
    conv.optOut = true;
    markOptOut(workspace, { channel, userId, username });
    pushMessage(conv, 'bot', OPT_OUT_CONFIRMATION);
    saveDb();
    return { conversation: conv, replies: [{ text: OPT_OUT_CONFIRMATION, buttons: [] }] };
  }
  if (conv.humanTakeover) { saveDb(); return { conversation: conv, replies: [] }; }
  if (channel !== 'simulador' && automationsBlocked(workspace)) {
    saveDb(); return { conversation: conv, replies: [] };
  }
  const off = channel === 'simulador' ? null : offHoursReply(workspace, conv);
  if (off) { pushMessage(conv, 'bot', off); saveDb(); return { conversation: conv, replies: [{ text: off, buttons: [] }] }; }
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
      replies = await runFlow(conv);
    }
  } else if (awaiting && awaiting.type === 'button') {
    const chosen = awaiting.buttons.find((b) => normalize(b) === normalize(text)) ||
      awaiting.buttons.find((b) => normalize(text).includes(normalize(b)));
    if (!chosen && triggerType === 'direct' && !findCampaign(workspace.id, 'direct', text, conversationAccountKey(conv, workspace))) {
      replies = [{ text: 'Pode tocar em uma das opções abaixo? 👇', buttons: awaiting.buttons }];
    } else if (chosen) {
      conv.state.data.interesse = chosen;
      conv.state.awaiting = null;
      replies = await runFlow(conv);
    } else {
      conv.state = { campaignId: null, stepIndex: 0, awaiting: null, data: {}, tags: [] };
      replies = await startCampaignIfMatches(workspace, conv, triggerType, text);
    }
  } else {
    replies = await startCampaignIfMatches(workspace, conv, triggerType, text);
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


/* Embedded Signup do WhatsApp: troca o code pelo token do usuário do
 * sistema, assina o app na WABA e guarda como número principal.
 * O token nunca sai na API pública nem vai para log. */
async function connectWhatsAppEmbedded(workspace, user, input) {
  const code = String((input && input.code) || '').trim();
  const wabaId = String((input && (input.wabaId || input.waba_id)) || '').trim();
  const phoneNumberId = String((input && (input.phoneNumberId || input.phone_number_id)) || '').trim();
  if (!META_APP_ID || !META_APP_SECRET) {
    const e = new Error('A conexão automática do WhatsApp ainda não está configurada no servidor. Fale com a Techne ou use a configuração manual.');
    e.status = 400; throw e;
  }
  if (!code) { const e = new Error('A Meta não devolveu o código de autorização. Tente conectar de novo.'); e.status = 400; throw e; }
  if (!/^\d{5,30}$/.test(wabaId) || !/^\d{5,30}$/.test(phoneNumberId)) {
    const e = new Error('Não recebemos os dados da conta e do número do WhatsApp. Conclua todas as etapas na janela da Meta e tente de novo.');
    e.status = 400; throw e;
  }
  const params = new URLSearchParams({ client_id: META_APP_ID, client_secret: META_APP_SECRET, code });
  let exchange;
  try { exchange = await graphFetch(`/oauth/access_token?${params.toString()}`); }
  catch { const e = new Error('Não consegui falar com a Meta agora. Confira a conexão e tente de novo em instantes.'); e.status = 400; throw e; }
  if (!exchange.ok || !exchange.data.access_token) {
    console.error('[whatsapp] embedded signup troca de code recusada:', graphErrorDetail(exchange.data, exchange.status));
    const e = new Error('A Meta não aceitou a autorização do WhatsApp. Tente conectar de novo; se repetir, fale com a Techne.');
    e.status = 400; throw e;
  }
  const token = exchange.data.access_token;
  let subscriptionOk = false; let subscriptionDetail = '';
  try {
    const sub = await graphFetch(`/${encodeURIComponent(wabaId)}/subscribed_apps`, { method: 'POST', token, form: {} });
    subscriptionOk = Boolean(sub.ok && sub.data.success !== false);
    if (!subscriptionOk) subscriptionDetail = graphErrorDetail(sub.data, sub.status);
  } catch (err) { subscriptionDetail = err.message; }
  let displayPhone = ''; let verifiedName = '';
  try {
    const info = await graphFetch(`/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name`, { token });
    if (info.ok) { displayPhone = info.data.display_phone_number || ''; verifiedName = info.data.verified_name || ''; }
  } catch { /* dados do número são complementares */ }
  const it = getIntegrations(workspace);
  const existingNumbers = allWhatsAppNumbers(workspace, true);
  const isNewNumber = !existingNumbers.some((n) => n.phoneNumberId === phoneNumberId);
  if (isNewNumber && existingNumbers.length >= planAccountLimits(workspace).whatsapp) {
    const e = new Error(accountLimitMessage('whatsapp', planAccountLimits(workspace).whatsapp));
    e.status = 422; throw e;
  }
  if (!it.whatsapp.phoneNumberId || it.whatsapp.phoneNumberId === phoneNumberId) {
    it.whatsapp = { ...it.whatsapp, phoneNumberId, wabaId, token,
      label: verifiedName || displayPhone || 'WhatsApp', displayPhone, verifiedName,
      method: 'embedded_signup', connectedAt: now() };
  } else {
    const extra = (it.whatsappNumbers || []).find((n) => n.phoneNumberId === phoneNumberId);
    const record = { id: extra ? extra.id : uid('wa'), label: verifiedName || displayPhone || 'WhatsApp',
      phoneNumberId, wabaId, token, displayPhone, verifiedName, method: 'embedded_signup', connectedAt: now() };
    if (extra) Object.assign(extra, record); else it.whatsappNumbers.push(record);
  }
  audit(user, 'whatsapp.embedded_connected',
    `WhatsApp conectado via Embedded Signup em "${workspace.name}"` +
    (displayPhone ? ` (${displayPhone})` : '') +
    (subscriptionOk ? '; app assinado na WABA.' : '; assinatura na WABA pendente.'), workspace.id);
  saveDb();
  console.log(`[whatsapp] embedded signup workspace=${workspace.slug}: conectado, assinatura=${subscriptionOk ? 'ok' : 'pendente'}`);
  return { subscriptionOk, subscriptionDetail: subscriptionOk ? '' : 'Número conectado, mas a assinatura de webhooks ficou pendente. Reconecte ou fale com a Techne se as mensagens não chegarem.' };
}
function disconnectWhatsApp(workspace, user, numberId) {
  const it = getIntegrations(workspace);
  if (numberId && numberId !== 'principal') {
    it.whatsappNumbers = (it.whatsappNumbers || []).filter((n) => n.id !== numberId && n.phoneNumberId !== numberId);
  } else {
    const next = (it.whatsappNumbers || []).find((n) => n.phoneNumberId && n.token);
    if (next) {
      it.whatsapp = { phoneNumberId: next.phoneNumberId, token: next.token, wabaId: next.wabaId || '',
        label: next.label || '', displayPhone: next.displayPhone || '', verifiedName: next.verifiedName || '',
        method: next.method || 'manual', connectedAt: next.connectedAt || now() };
      it.whatsappNumbers = it.whatsappNumbers.filter((n) => n !== next);
    } else {
      it.whatsapp = { phoneNumberId: '', token: '', wabaId: '', label: '', displayPhone: '',
        verifiedName: '', method: '', connectedAt: null };
    }
  }
  audit(user, 'whatsapp.disconnected', `WhatsApp desconectado em "${workspace.name}" (credenciais locais removidas).`, workspace.id);
  saveDb();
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
  try {
    const prof = await graphFetch(`/${encodeURIComponent(ig.accountId)}?fields=username,profile_picture_url`, { token: ig.accessToken });
    if (prof.ok && prof.data.profile_picture_url) ig.profilePictureUrl = prof.data.profile_picture_url;
    if (prof.ok && prof.data.username) ig.username = prof.data.username;
  } catch (err) { /* foto e opcional */ }
  // No login via Facebook, a Meta também pode exigir a assinatura da Página
  // vinculada ao Instagram. Tentamos assinar a Página (campos de Página,
  // incluindo standby/handover) e registramos o resultado no log.
  try {
    const pages = await graphFetch('/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}', { token: ig.accessToken });
    const list = (pages.data && pages.data.data) || [];
    addFacebookPages(workspace, list.map((pg) => ({ id: pg.id, name: pg.name, accessToken: pg.access_token,
      instagramAccountId: pg.instagram_business_account && pg.instagram_business_account.id })));
    console.log(`[instagram] paginas vinculadas encontradas: ${list.length} (HTTP ${pages.status})`);
    for (const page of list) {
      const linkedId = page.instagram_business_account && String(page.instagram_business_account.id);
      if (linkedId && linkedId !== String(ig.accountId)) continue;
      const sub = await graphFetch(`/${encodeURIComponent(page.id)}/subscribed_apps`, {
        method: 'POST', token: page.access_token || ig.accessToken,
        form: { subscribed_fields: 'messages,messaging_postbacks,standby' },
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
async function sendInstagramMessage(workspace, recipient, { text, buttons, accountId }) {
  const ig = instagramAccountFor(workspace, accountId) || normalizeInstagram(workspace.instagram);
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
    if (!ok) {
      console.error(`[instagram] erro ao enviar (workspace=${workspace.slug}):`, graphErrorDetail(data, status));
      if (data && typeof data === 'object') data._status = status;
    }
    return data;
  } catch (err) {
    console.error(`[instagram] falha de rede ao enviar (workspace=${workspace.slug}):`, err.message);
    return { error: { message: err.message } };
  }
}

function workspaceByInstagramAccount(accountId) {
  if (!accountId) return null;
  return db.workspaces.find((w) => w.active && instagramAccountsOf(w)
    .some((a) => String(a.accountId) === String(accountId) && !a.paused)) || null;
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
        const { replies } = await handleUserMessage(workspace, {
          userId: 'ig:' + senderId, username: '', channel: 'instagram', triggerType: 'direct', text,
          accountKey: accountKeyOf('instagram', accountId),
        });
        console.log(`[webhook] direct processado workspace=${workspace.slug} respostas=${replies.length}`);
        for (const reply of replies) {
          const sent = await sendInstagramMessage(workspace, { id: senderId }, { ...reply, accountId });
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
        if (String(from.id) === String(entry.id)) continue; // próprio comentário
        const { replies } = await handleUserMessage(workspace, {
          userId: 'ig:' + from.id, username: from.username || '',
          channel: 'instagram', triggerType: 'comment', text: value.text,
          accountKey: accountKeyOf('instagram', entry.id),
        });
        for (let i = 0; i < replies.length; i++) {
          const recipient = i === 0 && value.id ? { comment_id: value.id } : { id: from.id };
          await sendInstagramMessage(workspace, recipient, { ...replies[i], accountId: entry.id });
        }
      }
    }
  } catch (err) {
    console.error('[webhook] erro ao processar evento:', err.message);
  }
}


/* ================================================================== */
/* 6.4 Upload de mídia dos agendamentos                                */
/* ================================================================== */

/*
 * O arquivo chega como corpo binário direto (sem multipart e sem base64),
 * em streaming para DATA_DIR/media com nome aleatório imprevisível — o
 * nome original nunca é usado como caminho. O tipo é conferido pelos
 * magic bytes (não pela extensão nem pelo Content-Type declarado):
 * MP4/MOV (caixa ftyp), JPG e PNG. A rota pública GET /media/<arquivo>
 * serve o arquivo para a Meta baixar, com suporte a Range.
 */
const MEDIA_CONTENT_TYPES = {
  mp4: 'video/mp4', mov: 'video/quicktime', jpg: 'image/jpeg', png: 'image/png',
};

function detectMediaType(head) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { kind: 'image', ext: '.jpg', contentType: MEDIA_CONTENT_TYPES.jpg };
  }
  if (head.length >= 8 &&
      head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { kind: 'image', ext: '.png', contentType: MEDIA_CONTENT_TYPES.png };
  }
  if (head.length >= 12 && head.toString('ascii', 4, 8) === 'ftyp') {
    const boxSize = head.readUInt32BE(0);
    if (boxSize < 16 || boxSize > 1024) return null;
    const brands = [];
    const end = Math.min(head.length, boxSize);
    for (let off = 8; off + 4 <= end; off += 4) {
      if (off === 12) continue; // minor_version, não é brand
      brands.push(head.toString('ascii', off, off + 4));
    }
    if (brands[0] === 'qt  ') {
      return { kind: 'video', ext: '.mov', contentType: MEDIA_CONTENT_TYPES.mov };
    }
    const mp4Brands = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6',
      'mp41', 'mp42', 'avc1', 'dash', 'mp4v', 'M4V ', 'MSNV', 'NDAS']);
    if (brands.some((b) => mp4Brands.has(b))) {
      return { kind: 'video', ext: '.mp4', contentType: MEDIA_CONTENT_TYPES.mp4 };
    }
  }
  return null;
}

function formatMediaSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1).replace('.', ',') + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

/* Base pública para montar a URL da mídia. Em produção o app roda atrás
 * de proxy com TLS (Cloudflare/Easypanel), então host público = https;
 * localhost continua http para desenvolvimento. PUBLIC_BASE_URL fixa
 * a base quando definida. */
function publicBaseUrl(req) {
  if (PUBLIC_BASE_URL) {
    try {
      const u = new URL(PUBLIC_BASE_URL);
      if (u.protocol === 'https:' || u.protocol === 'http:') return PUBLIC_BASE_URL;
    } catch { /* ignora e monta pelo Host */ }
  }
  const host = String(req.headers.host || 'localhost').split(',')[0].trim();
  const safeHost = (/^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(host) ||
    /^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/.test(host)) ? host : 'localhost';
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  let proto;
  if (forwarded === 'https' || forwarded === 'http') proto = forwarded;
  else if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(safeHost)) proto = 'http';
  else proto = 'https';
  return proto + '://' + safeHost;
}


/* ===== Compactação de mídia e limpeza pós-publicação =====
 * Imagem: no máximo 1080x1350 sem distorcer/cortar, JPEG qualidade alta.
 * Vídeo: H.264 CRF 22, no máximo 1080x1920, AAC 128k, faststart.
 * Se o resultado não ficar menor (e já estiver no formato/tamanho),
 * mantém o original. Sem ffmpeg, upload segue como antes. */
let ffmpegChecked = null;
function runTool(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs || 120000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}
async function ffmpegAvailable() {
  if (ffmpegChecked !== null) return ffmpegChecked;
  const r = await runTool(process.env.FFMPEG_PATH || 'ffmpeg', ['-version'], 10000);
  ffmpegChecked = r.ok;
  if (!r.ok) console.log('[media] ffmpeg indisponível: upload sem compactação.');
  return ffmpegChecked;
}
async function probeMedia(filePath) {
  const r = await runTool(process.env.FFPROBE_PATH || 'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name',
     '-show_entries', 'format=duration', '-of', 'json', filePath], 30000);
  try {
    const j = JSON.parse(r.stdout || '{}');
    const st = (j.streams || [])[0] || {};
    return { width: Number(st.width) || 0, height: Number(st.height) || 0,
      codec: st.codec_name || '', duration: Number(j.format && j.format.duration) || 0 };
  } catch { return { width: 0, height: 0, codec: '', duration: 0 }; }
}
async function makeThumb(sourcePath, kind) {
  if (!(await ffmpegAvailable())) return '';
  const thumbName = crypto.randomBytes(24).toString('hex') + '.jpg';
  const thumbPath = path.join(MEDIA_DIR, thumbName);
  const args = kind === 'video'
    ? ['-y', '-ss', '1', '-i', sourcePath, '-frames:v', '1',
       '-vf', 'scale=360:-2', '-q:v', '5', thumbPath]
    : ['-y', '-i', sourcePath, '-vf', 'scale=360:-2', '-q:v', '5', thumbPath];
  const r = await runTool(process.env.FFMPEG_PATH || 'ffmpeg', args, 60000);
  if (!r.ok || !fs.existsSync(thumbPath) || fs.statSync(thumbPath).size === 0) {
    await fs.promises.unlink(thumbPath).catch(() => {});
    return '';
  }
  await fs.promises.chmod(thumbPath, 0o644).catch(() => {});
  return thumbName;
}
async function compressMediaFile(tmpPath, detected, originalSize) {
  const fallback = { path: tmpPath, ext: detected.ext, contentType: detected.contentType,
    size: originalSize, compressed: false, note: '' };
  if (!(await ffmpegAvailable())) return { ...fallback, note: 'ffmpeg indisponível' };
  const info = await probeMedia(tmpPath);
  const outPath = tmpPath + '.opt' + (detected.kind === 'video' ? '.mp4' : '.jpg');
  let args;
  if (detected.kind === 'image') {
    args = ['-y', '-i', tmpPath,
      '-vf', "scale='min(1080,iw)':'min(1350,ih)':force_original_aspect_ratio=decrease:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2",
      '-frames:v', '1', '-q:v', '3', '-pix_fmt', 'yuvj420p', outPath];
  } else {
    args = ['-y', '-i', tmpPath,
      '-vf', "scale='min(1080,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps='min(30,source_fps)'",
      '-c:v', 'libx264', '-crf', '22', '-preset', 'fast', '-profile:v', 'high',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outPath];
  }
  const timeout = detected.kind === 'video'
    ? Math.min(15 * 60 * 1000, 120000 + Math.round((info.duration || 60) * 8000)) : 120000;
  const r = await runTool(process.env.FFMPEG_PATH || 'ffmpeg', args, timeout);
  if (!r.ok || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    await fs.promises.unlink(outPath).catch(() => {});
    console.log('[media] compactação falhou, mantendo original.');
    return { ...fallback, note: 'compactação falhou' };
  }
  const outSize = fs.statSync(outPath).size;
  const within = detected.kind === 'image'
    ? (info.width <= 1080 && info.height <= 1350)
    : (info.width <= 1080 && info.height <= 1920 && info.codec === 'h264' && detected.ext === '.mp4');
  if (outSize >= originalSize && within) {
    await fs.promises.unlink(outPath).catch(() => {});
    return { ...fallback, note: 'original já otimizado' };
  }
  return { path: outPath, ext: detected.kind === 'video' ? '.mp4' : '.jpg',
    contentType: detected.kind === 'video' ? MEDIA_CONTENT_TYPES.mp4 : MEDIA_CONTENT_TYPES.jpg,
    size: outSize, compressed: outSize < originalSize, note: '' };
}
function localMediaFileName(value) {
  const m = /\/media\/([a-f0-9]{48}\.(?:mp4|mov|jpg|png))(?:\?|$)/.exec(String(value || ''));
  return m ? m[1] : '';
}
function scheduleMediaUrls(schedule) {
  return [schedule.mediaUrl, ...(schedule.mediaUrls || []), schedule.coverUrl]
    .map((u) => String(u || '').trim()).filter(Boolean);
}
/* Apaga os arquivos pesados de um agendamento já publicado/cancelado/
 * excluído, mantendo miniatura leve. Nunca apaga arquivo ainda usado
 * por outro agendamento pendente/com erro, nem de outro workspace. */
async function cleanupScheduleMedia(schedule, reason) {
  try {
    const urls = [...new Set(scheduleMediaUrls(schedule))];
    const fileNames = [...new Set(urls.map(localMediaFileName).filter(Boolean))];
    if (!fileNames.length) return 0;
    const keepThumbName = localMediaFileName(schedule.thumbUrl);
    if (!keepThumbName) {
      const first = fileNames.find((f) => fs.existsSync(path.join(MEDIA_DIR, f)));
      if (first) {
        const kind = /\.(mp4|mov)$/.test(first) ? 'video' : 'image';
        const thumbName = await makeThumb(path.join(MEDIA_DIR, first), kind);
        if (thumbName) schedule.thumbUrl = '/media/' + thumbName;
      }
    }
    const thumbName = localMediaFileName(schedule.thumbUrl);
    let freed = 0;
    for (const fileName of fileNames) {
      if (fileName === thumbName) continue;
      const record = (db.media || []).find((m) => m.fileName === fileName);
      if (record && record.workspaceId !== schedule.workspaceId) continue;
      const stillUsed = db.schedules.some((other) => other.id !== schedule.id &&
        ['agendado', 'publicando', 'erro'].includes(other.status) &&
        scheduleMediaUrls(other).some((u) => localMediaFileName(u) === fileName));
      if (stillUsed) continue;
      const filePath = path.join(MEDIA_DIR, fileName);
      try {
        const stat = fs.statSync(filePath);
        await fs.promises.unlink(filePath);
        freed += stat.size;
        if (record) { record.deletedAt = now(); record.deletedReason = reason; }
      } catch { /* já apagado */ }
    }
    if (freed > 0) {
      schedule.mediaCleanedAt = now();
      schedule.mediaBytesFreed = (schedule.mediaBytesFreed || 0) + freed;
      console.log('[media] limpeza ' + reason + ' agendamento=' + schedule.id +
        ' liberou ' + formatMediaSize(freed) + ', miniatura mantida.');
    }
    return freed;
  } catch (err) {
    console.error('[media] limpeza falhou:', err.message);
    return 0;
  }
}

async function handleMediaUpload(req, res, url, user, workspace) {
  const expect = url.searchParams.get('expect') || '';
  if (expect && expect !== 'video' && expect !== 'image') {
    req.resume();
    return sendJson(res, 400, { ok: false, error: 'Tipo de mídia inválido.' });
  }
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const tmpPath = path.join(MEDIA_DIR, '.upload-' + crypto.randomBytes(16).toString('hex') + '.tmp');
  const discardLimit = MEDIA_MAX_BYTES * 2 + 1024 * 1024;
  let handle = null;
  let total = 0;
  let tooLarge = false;
  let head = Buffer.alloc(0);
  try {
    handle = await fs.promises.open(tmpPath, 'wx', 0o600);
    for await (const chunk of req) {
      total += chunk.length;
      if (head.length < 64) head = Buffer.concat([head, chunk.subarray(0, 64 - head.length)]);
      if (total > MEDIA_MAX_BYTES) tooLarge = true;
      // Passou do limite: para de gravar, mas continua recebendo (descartando)
      // para o navegador conseguir ler o erro claro em vez de cair a conexão.
      if (!tooLarge) await handle.write(chunk);
      if (total > discardLimit) {
        await handle.close().catch(() => {});
        handle = null;
        await fs.promises.unlink(tmpPath).catch(() => {});
        req.destroy();
        return;
      }
    }
    await handle.close();
    handle = null;
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.promises.unlink(tmpPath).catch(() => {});
    if (!res.headersSent && !req.destroyed) {
      return sendJson(res, 400, { ok: false, error: 'O envio foi interrompido. Tente enviar o arquivo de novo.' });
    }
    return;
  }
  const discard = () => fs.promises.unlink(tmpPath).catch(() => {});
  if (tooLarge) {
    await discard();
    return sendJson(res, 413, { ok: false,
      error: 'Arquivo grande demais (' + formatMediaSize(total) + '). O limite é ' +
        Math.round(MEDIA_MAX_BYTES / 1024 / 1024) + ' MB. Envie um arquivo menor.' });
  }
  if (total === 0) {
    await discard();
    return sendJson(res, 400, { ok: false, error: 'O arquivo enviado está vazio. Escolha o arquivo de novo.' });
  }
  const detected = total >= 16 ? detectMediaType(head) : null;
  if (!detected) {
    await discard();
    return sendJson(res, 400, { ok: false,
      error: 'Formato não aceito. Envie vídeo em MP4 ou MOV, ou imagem em JPG ou PNG.' });
  }
  if (expect && detected.kind !== expect) {
    await discard();
    return sendJson(res, 400, { ok: false,
      error: expect === 'video'
        ? 'Para Reel, envie um vídeo em MP4 ou MOV.'
        : 'Para post, envie uma imagem em JPG ou PNG.' });
  }
  const optimized = await compressMediaFile(tmpPath, detected, total);
  const thumbName = await makeThumb(optimized.path, detected.kind);
  let fileName;
  let finalPath;
  do {
    fileName = crypto.randomBytes(24).toString('hex') + optimized.ext;
    finalPath = path.join(MEDIA_DIR, fileName);
  } while (fs.existsSync(finalPath));
  try {
    await fs.promises.rename(optimized.path, finalPath);
    if (optimized.path !== tmpPath) await fs.promises.unlink(tmpPath).catch(() => {});
    await fs.promises.chmod(finalPath, 0o644).catch(() => {});
  } catch (err) {
    await discard();
    console.error('[media] falha ao gravar arquivo:', err.message);
    return sendJson(res, 500, { ok: false, error: 'Não conseguimos guardar o arquivo. Tente de novo em instantes.' });
  }
  if (!Array.isArray(db.media)) db.media = [];
  db.media.unshift({
    id: uid('media'), workspaceId: workspace.id, fileName,
    kind: detected.kind, contentType: optimized.contentType, size: optimized.size,
    originalSize: total, compressed: optimized.compressed,
    thumbFileName: thumbName || '', createdAt: now(), createdBy: user.id,
  });
  // Auditoria sem nome original e sem o nome aleatório (a URL é a chave).
  audit(user, 'media.uploaded',
    'Arquivo de ' + (detected.kind === 'video' ? 'vídeo' : 'imagem') + ' (' +
    formatMediaSize(total) + ' → ' + formatMediaSize(optimized.size) +
    ') enviado em "' + workspace.name + '".', workspace.id);
  try { saveDb(); } catch (err) { console.error('[media] falha ao salvar registro:', err.message); }
  const mediaPath = '/media/' + fileName;
  return sendJson(res, 201, {
    ok: true, url: publicBaseUrl(req) + mediaPath, path: mediaPath,
    kind: detected.kind, contentType: optimized.contentType, size: optimized.size,
    originalSize: total, compressed: optimized.compressed,
    thumbUrl: thumbName ? publicBaseUrl(req) + '/media/' + thumbName : '',
  });
}

/* Rota pública: a Meta baixa a mídia daqui. Só aceita o nome aleatório
 * gerado no upload (48 hex + extensão conhecida) — sem path traversal. */
function handlePublicMedia(req, res, url) {
  const notFound = () => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Mídia não encontrada.');
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Método não permitido.');
  }
  const fileName = url.pathname.slice('/media/'.length);
  const match = /^([a-f0-9]{48})\.(mp4|mov|jpg|png)$/.exec(fileName);
  if (!match) return notFound();
  const filePath = path.join(MEDIA_DIR, fileName);
  if (path.dirname(filePath) !== MEDIA_DIR) return notFound();
  let stat;
  try { stat = fs.statSync(filePath); } catch { return notFound(); }
  if (!stat.isFile() || stat.size === 0) return notFound();

  const headers = {
    'Content-Type': MEDIA_CONTENT_TYPES[match[2]],
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Disposition': 'inline; filename="midia.' + match[2] + '"',
  };
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = req.headers.range;
  if (range && !String(range).includes(',')) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    const unsatisfiable = () => {
      res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size,
        'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Intervalo inválido.');
    };
    if (!m || (m[1] === '' && m[2] === '')) return unsatisfiable();
    if (m[1] === '') {
      const suffix = Number(m[2]);
      if (!suffix) return unsatisfiable();
      start = Math.max(0, stat.size - suffix);
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? stat.size - 1 : Math.min(Number(m[2]), stat.size - 1);
      if (start >= stat.size || start > end) return unsatisfiable();
    }
    status = 206;
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + stat.size;
  }
  headers['Content-Length'] = String(end - start + 1);
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => { res.destroy(); });
  stream.pipe(res);
}

/* ================================================================== */
/* 6.5 Agendamento de postagens no Instagram                           */
/* ================================================================== */

const SCHEDULE_TYPES = ['reel', 'post', 'carrossel'];
const SCHEDULE_POLL_MS = Number(process.env.SCHEDULE_POLL_MS || 5000);
const SCHEDULE_POLL_MAX = Number(process.env.SCHEDULE_POLL_MAX || 24);

const CAROUSEL_MIN_SLIDES = 2;
const CAROUSEL_MAX_SLIDES = 10; // limite do Instagram
function validHttpsUrl(value) {
  const url = String(value || '').trim().slice(0, 1000);
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? url : '';
  } catch { return ''; }
}
/* Slides de um carrossel já salvo. Agendamentos antigos (antes do
 * carrossel de vários slides) só têm mediaUrl: devolve 1 item e a
 * publicação segue como imagem única, sem quebrar o que já estava
 * programado. */
function scheduleSlides(schedule) {
  if (Array.isArray(schedule.mediaUrls) && schedule.mediaUrls.length) {
    return schedule.mediaUrls.map((u) => String(u || '').trim()).filter(Boolean);
  }
  return schedule.mediaUrl ? [String(schedule.mediaUrl).trim()] : [];
}
function isVideoUrl(url) {
  try { return /\.(mp4|mov)$/i.test(new URL(url).pathname); } catch { return false; }
}
function sanitizeSchedule(input, workspaceId, existing) {
  const type = SCHEDULE_TYPES.includes(input.type) ? input.type : 'post';
  let mediaUrls = [];
  if (type === 'carrossel') {
    const raw = Array.isArray(input.mediaUrls)
      ? input.mediaUrls
      : String(input.mediaUrls || '').split(/\r?\n/);
    mediaUrls = raw.map((u) => String(u || '').trim()).filter(Boolean);
    if (!mediaUrls.length && input.mediaUrl) mediaUrls = [String(input.mediaUrl).trim()];
    if (mediaUrls.length < CAROUSEL_MIN_SLIDES) {
      return { error: 'O carrossel precisa de pelo menos 2 imagens. ' +
        'Envie ou cole o link de cada slide (de 2 a 10), ou troque o tipo para Post se for uma imagem só.' };
    }
    if (mediaUrls.length > CAROUSEL_MAX_SLIDES) {
      return { error: 'O carrossel aceita no máximo 10 slides e você colocou ' +
        mediaUrls.length + '. Tire os excedentes para salvar.' };
    }
    for (let i = 0; i < mediaUrls.length; i++) {
      if (!validHttpsUrl(mediaUrls[i])) {
        return { error: 'O slide ' + (i + 1) + ' do carrossel está sem link válido. ' +
          'Envie a imagem ou cole o link público começando com https://.' };
      }
      mediaUrls[i] = validHttpsUrl(mediaUrls[i]);
    }
  }
  const mediaUrl = type === 'carrossel' ? mediaUrls[0] : validHttpsUrl(input.mediaUrl);
  if (!mediaUrl) {
    return { error: 'Envie o arquivo ou cole o link público da mídia começando com https://.' };
  }
  /* Capa do Reel (opcional): imagem própria (cover_url) ou o segundo do
   * vídeo que vira capa (thumb_offset). Só vale para Reel. */
  let coverUrl = '';
  let thumbOffsetSeconds = null;
  if (type === 'reel') {
    if (String(input.coverUrl || '').trim()) {
      coverUrl = validHttpsUrl(input.coverUrl);
      if (!coverUrl) {
        return { error: 'O link da capa do Reel não é válido. Envie a imagem da capa ' +
          'ou cole um link público começando com https://, ou deixe o campo vazio.' };
      }
    }
    const rawThumb = input.thumbOffsetSeconds;
    if (rawThumb !== undefined && rawThumb !== null && String(rawThumb).trim() !== '') {
      const secs = Number(String(rawThumb).replace(',', '.'));
      if (!Number.isFinite(secs) || secs < 0 || secs > 3600) {
        return { error: 'Informe em qual segundo do vídeo fica a capa, com um número ' +
          'a partir de 0 (ex.: 2 ou 2,5), ou deixe o campo vazio.' };
      }
      thumbOffsetSeconds = Math.round(secs * 1000) / 1000;
    }
  }
  const when = new Date(input.scheduledAt || '');
  if (Number.isNaN(when.getTime())) return { error: 'Informe a data e a hora da publicação.' };
  return {
    schedule: {
      id: existing ? existing.id : uid('post'),
      workspaceId, type, mediaUrl,
      mediaUrls: type === 'carrossel' ? mediaUrls : [],
      coverUrl, thumbOffsetSeconds,
      thumbUrl: validHttpsUrl(input.thumbUrl) ||
        (/^\/media\/[a-f0-9]{48}\.jpg$/.test(String(input.thumbUrl || '')) ? String(input.thumbUrl) : '') ||
        (existing ? (existing.thumbUrl || '') : ''),
      mediaCleanedAt: existing ? (existing.mediaCleanedAt || null) : null,
      mediaBytesFreed: existing ? (existing.mediaBytesFreed || 0) : 0,
      caption: String(input.caption || '').slice(0, 2200),
      instagramAccountId: String(input.instagramAccountId || (existing ? existing.instagramAccountId : '') || '').slice(0, 64),
      facebookPageId: String(input.facebookPageId || (existing ? existing.facebookPageId : '') || '').slice(0, 64),
      crossPostFacebook: input.crossPostFacebook !== false,
      scheduledAt: when.toISOString(),
      status: 'agendado',
      containerId: null, childContainerIds: [], mediaId: null, error: '',
      facebookPostId: existing ? (existing.facebookPostId || null) : null,
      facebookPage: existing ? (existing.facebookPage || '') : '',
      facebookError: existing ? (existing.facebookError || '') : '',
      metrics: existing ? (existing.metrics || null) : null,
      metricsError: existing ? (existing.metricsError || '') : '',
      publishedAt: null,
      createdAt: existing ? existing.createdAt : now(),
      updatedAt: now(),
    },
  };
}
function publicSchedule(sch) { return { ...sch }; }

/* Mensagem clara para os erros mais comuns de publicação. */
function publishErrorMessage(data, status) {
  const err = (data && data.error) || {};
  const msg = String(err.message || '');
  if (err.code === 10 || /permission|instagram_content_publish/i.test(msg)) {
    return 'A Meta recusou por falta de permissão de publicação (instagram_content_publish). ' +
      'Essa permissão precisa ser aprovada no App Review e a conta reconectada depois. Detalhe: ' +
      graphErrorDetail(data, status);
  }
  if (err.code === 190) {
    return 'O token da conta conectada expirou ou foi revogado. Reconecte o Instagram e tente de novo. Detalhe: ' +
      graphErrorDetail(data, status);
  }
  return 'A Meta recusou a publicação (' + graphErrorDetail(data, status) + '). ' +
    'Confira se a mídia está em URL pública, no formato aceito pelo Instagram.';
}

/*
 * Publica um agendamento via Graph API: cria o container, aguarda ficar
 * pronto (polling com limite) e publica. Marca "publicando" ANTES para o
 * scheduler nunca duplicar. Erro fica guardado no próprio agendamento.
 */

/* Publicação cruzada na Página do Facebook vinculada ao Instagram. */
async function publishToFacebookPage(workspace, schedule) {
  const ig = instagramAccountFor(workspace, schedule.instagramAccountId) || normalizeInstagram(workspace.instagram);
  const chosenPage = facebookPagesOf(workspace).find((pg) => !pg.paused &&
    ((schedule.facebookPageId && String(pg.id) === String(schedule.facebookPageId)) ||
     (!schedule.facebookPageId && pg.primary)));
  if (chosenPage && chosenPage.accessToken) {
    const page = { id: chosenPage.id, name: chosenPage.name, access_token: chosenPage.accessToken };
    return publishToChosenFacebookPage(workspace, schedule, page);
  }
  const pages = await graphFetch('/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}', { token: ig.accessToken });
  const list = (pages.data && pages.data.data) || [];
  const page = list.find((pg) => pg.instagram_business_account &&
    String(pg.instagram_business_account.id) === String(ig.accountId)) || list[0];
  if (!page) return { ok: false, error: 'Nenhuma Página do Facebook vinculada encontrada.' };
  addFacebookPages(workspace, [{ id: page.id, name: page.name, accessToken: page.access_token,
    instagramAccountId: page.instagram_business_account && page.instagram_business_account.id }]);
  return publishToChosenFacebookPage(workspace, schedule, page, ig.accessToken);
}
async function publishToChosenFacebookPage(workspace, schedule, page, fallbackToken) {
  const token = page.access_token || fallbackToken;
  if (schedule.type === 'reel') {
    const start = await graphFetch(`/${encodeURIComponent(page.id)}/video_reels`, {
      method: 'POST', token, form: { upload_phase: 'start' } });
    const videoId = start.data && start.data.video_id;
    if (!start.ok || !videoId) return { ok: false, error: publishErrorMessage(start.data, start.status) };
    const up = await fetch(`https://rupload.facebook.com/video-upload/${GRAPH_API_VERSION}/${videoId}`, {
      method: 'POST',
      headers: { Authorization: 'OAuth ' + token, file_url: schedule.mediaUrl },
      signal: AbortSignal.timeout(120000) });
    if (!up.ok) return { ok: false, error: 'Upload do Reel para a Página recusado (HTTP ' + up.status + ').' };
    const finish = await graphFetch(`/${encodeURIComponent(page.id)}/video_reels`, {
      method: 'POST', token,
      form: { upload_phase: 'finish', video_id: videoId, video_state: 'PUBLISHED', description: stripRichMarkup(schedule.caption) } });
    if (!finish.ok) return { ok: false, error: publishErrorMessage(finish.data, finish.status) };
    return { ok: true, pageName: page.name, id: String(videoId) };
  }
  const slides = schedule.type === 'carrossel' ? scheduleSlides(schedule) : [];
  if (slides.length > 1) {
    /* Álbum na Página: sobe cada foto como não publicada e junta tudo
     * num post só (attached_media). Slide em vídeo não entra nesse
     * formato: nesse caso nada é postado na Página e o motivo fica
     * registrado, sem fingir que saiu. */
    if (slides.some(isVideoUrl)) {
      return { ok: false, error: 'Carrossel com vídeo ainda não é publicado na Página do Facebook. ' +
        'Ele saiu no Instagram; na Página, poste manualmente se quiser.' };
    }
    const photoIds = [];
    for (let i = 0; i < slides.length; i++) {
      const up = await graphFetch(`/${encodeURIComponent(page.id)}/photos`, {
        method: 'POST', token, form: { url: slides[i], published: 'false' } });
      if (!up.ok || !up.data.id) {
        return { ok: false, error: 'A Página recusou a foto ' + (i + 1) + ' do carrossel: ' +
          publishErrorMessage(up.data, up.status) };
      }
      photoIds.push(String(up.data.id));
    }
    const form = { message: stripRichMarkup(schedule.caption) };
    photoIds.forEach((id, i) => { form['attached_media[' + i + ']'] = JSON.stringify({ media_fbid: id }); });
    const feed = await graphFetch(`/${encodeURIComponent(page.id)}/feed`, {
      method: 'POST', token, form });
    if (!feed.ok || !feed.data.id) return { ok: false, error: publishErrorMessage(feed.data, feed.status) };
    return { ok: true, pageName: page.name, id: String(feed.data.id) };
  }
  const photo = await graphFetch(`/${encodeURIComponent(page.id)}/photos`, {
    method: 'POST', token, form: { url: schedule.mediaUrl, caption: stripRichMarkup(schedule.caption) } });
  if (!photo.ok || !photo.data.id) return { ok: false, error: publishErrorMessage(photo.data, photo.status) };
  return { ok: true, pageName: page.name, id: String(photo.data.post_id || photo.data.id) };
}

async function publishSchedule(schedule, actor) {
  const workspace = db.workspaces.find((w) => w.id === schedule.workspaceId);
  const fail = (message) => {
    schedule.status = 'erro';
    schedule.error = String(message).slice(0, 600);
    schedule.updatedAt = now();
    audit(actor || null, 'schedule.publish_failed',
      `Falha ao publicar agendamento em "${workspace ? workspace.name : '?'}": ${schedule.error}`,
      schedule.workspaceId);
    saveDb();
    console.log(`[agendamentos] erro workspace=${workspace ? workspace.slug : '?'} id=${schedule.id}`);
    return schedule;
  };
  if (!workspace || !workspace.active) return fail('Espaço do cliente desativado ou não encontrado.');
  const ig = instagramAccountFor(workspace, schedule.instagramAccountId);
  if (!ig || ig.status !== 'connected' || !ig.accountId || !ig.accessToken) {
    return fail(schedule.instagramAccountId
      ? 'A conta de Instagram escolhida não está conectada ou está pausada pelo limite do plano. Reconecte ou escolha outra conta.'
      : 'Instagram não conectado neste espaço. Conecte a conta antes de publicar.');
  }
  schedule.instagramAccountId = String(ig.accountId);
  schedule.status = 'publicando';
  schedule.error = '';
  schedule.updatedAt = now();
  saveDb();
  console.log(`[agendamentos] publicando workspace=${workspace.slug} tipo=${schedule.type} id=${schedule.id}`);
  /* Aguarda um container ficar pronto (mesmo polling de sempre). */
  const waitContainer = async (containerId, label) => {
    for (let i = 0; i < SCHEDULE_POLL_MAX; i++) {
      const st = await graphFetch(
        `/${encodeURIComponent(containerId)}?fields=status_code`, { token: ig.accessToken });
      const code = st.data && st.data.status_code;
      if (code === 'FINISHED') return '';
      if (code === 'ERROR' || code === 'EXPIRED') {
        return 'A Meta não conseguiu processar ' + label + ' (status ' + code + '). ' +
          'Confira formato, tamanho e se a URL é pública.';
      }
      if (i < SCHEDULE_POLL_MAX - 1) await new Promise((r) => setTimeout(r, SCHEDULE_POLL_MS));
    }
    return 'A mídia demorou demais para processar na Meta (' + label + '). ' +
      'Tente publicar de novo em alguns minutos.';
  };
  try {
    const plainCaption = stripRichMarkup(schedule.caption);
    const slides = schedule.type === 'carrossel' ? scheduleSlides(schedule) : [];
    let form;
    if (schedule.type === 'reel') {
      form = { media_type: 'REELS', video_url: schedule.mediaUrl, caption: plainCaption, share_to_feed: 'true' };
      /* Capa própria tem prioridade; sem capa, vale o segundo escolhido
       * (a Meta espera thumb_offset em milissegundos). */
      if (schedule.coverUrl) form.cover_url = schedule.coverUrl;
      else if (schedule.thumbOffsetSeconds != null) {
        form.thumb_offset = String(Math.round(Number(schedule.thumbOffsetSeconds) * 1000));
      }
    } else if (slides.length > 1) {
      /* Carrossel: um container filho por slide (is_carousel_item),
       * na ordem, aguardando cada um; depois o container pai. */
      schedule.childContainerIds = [];
      for (let i = 0; i < slides.length; i++) {
        const childForm = isVideoUrl(slides[i])
          ? { media_type: 'VIDEO', video_url: slides[i], is_carousel_item: 'true' }
          : { image_url: slides[i], is_carousel_item: 'true' };
        const child = await graphFetch(`/${encodeURIComponent(ig.accountId)}/media`, {
          method: 'POST', token: ig.accessToken, form: childForm,
        });
        if (!child.ok || !child.data.id) {
          return fail('A Meta recusou o slide ' + (i + 1) + ' do carrossel: ' +
            publishErrorMessage(child.data, child.status));
        }
        schedule.childContainerIds.push(String(child.data.id));
        schedule.updatedAt = now();
        saveDb();
        const childError = await waitContainer(String(child.data.id), 'o slide ' + (i + 1) + ' do carrossel');
        if (childError) return fail(childError);
      }
      form = { media_type: 'CAROUSEL', children: schedule.childContainerIds.join(','), caption: plainCaption };
    } else {
      /* Post, ou carrossel antigo de 1 mídia já programado antes desta
       * versão: publica como imagem única, como sempre foi. */
      form = { image_url: schedule.mediaUrl, caption: plainCaption };
    }
    const created = await graphFetch(`/${encodeURIComponent(ig.accountId)}/media`, {
      method: 'POST', token: ig.accessToken, form,
    });
    if (!created.ok || !created.data.id) return fail(publishErrorMessage(created.data, created.status));
    schedule.containerId = String(created.data.id);
    schedule.updatedAt = now();
    saveDb();
    const waitError = await waitContainer(schedule.containerId, 'a mídia');
    if (waitError) return fail(waitError);
    const published = await graphFetch(`/${encodeURIComponent(ig.accountId)}/media_publish`, {
      method: 'POST', token: ig.accessToken, form: { creation_id: schedule.containerId },
    });
    if (!published.ok || !published.data.id) return fail(publishErrorMessage(published.data, published.status));
    schedule.status = 'publicado';
    schedule.mediaId = String(published.data.id);
    if (schedule.crossPostFacebook !== false && !schedule.facebookPostId) {
      try {
        const fb = await publishToFacebookPage(workspace, schedule);
        if (fb.ok) { schedule.facebookPostId = fb.id; schedule.facebookPage = fb.pageName; schedule.facebookError = ''; }
        else schedule.facebookError = fb.error;
        console.log(`[agendamentos] facebook workspace=${workspace.slug}: ${fb.ok ? 'ok' : fb.error}`);
      } catch (err) { schedule.facebookError = 'Falha ao publicar na Página: ' + err.message; }
    }
    schedule.publishedAt = now();
    await cleanupScheduleMedia(schedule, 'publicado');
    schedule.error = '';
    schedule.updatedAt = now();
    audit(actor || null, 'schedule.published',
      `Postagem (${schedule.type}) publicada em "${workspace.name}".`, schedule.workspaceId);
    saveDb();
    console.log(`[agendamentos] publicado workspace=${workspace.slug} id=${schedule.id}`);
    return schedule;
  } catch (err) {
    return fail('Falha de rede ao falar com a Meta. Tente de novo em instantes.');
  }
}


/* ---- Métricas das publicações (views, curtidas, destaque) ---- */
const METRICS_STALE_MS = 60 * 60 * 1000; // 1h ao abrir a tela
function emptyMetrics() {
  return { views: null, likes: null, comments: null, shares: null, saves: null,
    reach: null, permalink: '', updatedAt: null };
}
function metricNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}
async function fetchScheduleMetrics(workspace, schedule) {
  const ig = instagramAccountFor(workspace, schedule.instagramAccountId) || normalizeInstagram(workspace.instagram);
  if (!schedule.mediaId) return { ok: false, error: 'Publicação sem ID de mídia.' };
  if (!ig.accessToken) return { ok: false, error: 'Instagram não conectado neste espaço.' };
  const metrics = { ...emptyMetrics(), ...(schedule.metrics || {}) };
  let gotSomething = false;
  let lastError = '';
  try {
    const basic = await graphFetch(
      `/${encodeURIComponent(schedule.mediaId)}?fields=id,permalink,media_type,media_product_type,like_count,comments_count`,
      { token: ig.accessToken });
    if (basic.ok) {
      gotSomething = true;
      metrics.likes = metricNumber(basic.data.like_count);
      metrics.comments = metricNumber(basic.data.comments_count);
      if (basic.data.permalink) metrics.permalink = String(basic.data.permalink).slice(0, 500);
    } else lastError = graphErrorDetail(basic.data, basic.status);
    // Insights: "views" é a métrica atual; conjuntos antigos como reserva.
    const isReel = schedule.type === 'reel';
    const metricSets = [
      'views,reach,saved,shares',
      isReel ? 'plays,reach,saved,shares' : 'impressions,reach,saved',
      'reach,saved',
    ];
    for (const set of metricSets) {
      const ins = await graphFetch(
        `/${encodeURIComponent(schedule.mediaId)}/insights?metric=${set}`,
        { token: ig.accessToken });
      if (!ins.ok) { lastError = graphErrorDetail(ins.data, ins.status); continue; }
      const byName = {};
      for (const item of (ins.data && ins.data.data) || []) {
        const v = item.values && item.values[0] ? item.values[0].value : null;
        byName[item.name] = metricNumber(v);
      }
      if (byName.views != null) metrics.views = byName.views;
      else if (byName.plays != null) metrics.views = byName.plays;
      else if (byName.impressions != null) metrics.views = byName.impressions;
      if (byName.reach != null) metrics.reach = byName.reach;
      if (byName.saved != null) metrics.saves = byName.saved;
      if (byName.shares != null) metrics.shares = byName.shares;
      gotSomething = true;
      break;
    }
  } catch (err) {
    lastError = err.message;
  }
  if (!gotSomething) {
    schedule.metricsError = ('Não consegui buscar as métricas agora (' + lastError + ').').slice(0, 400);
    schedule.updatedAt = now();
    return { ok: false, error: schedule.metricsError };
  }
  metrics.updatedAt = now();
  schedule.metrics = metrics;
  schedule.metricsError = '';
  schedule.updatedAt = now();
  return { ok: true };
}
async function refreshWorkspaceMetrics(workspace, { force = false, maxAgeMs = METRICS_STALE_MS, sinceDays = null } = {}) {
  const cutoff = sinceDays ? Date.now() - sinceDays * 24 * 3600 * 1000 : null;
  const targets = db.schedules.filter((sch) => {
    if (sch.workspaceId !== workspace.id || sch.status !== 'publicado' || !sch.mediaId) return false;
    if (cutoff) {
      const when = new Date(sch.publishedAt || sch.scheduledAt).getTime();
      if (!Number.isFinite(when) || when < cutoff) return false;
    }
    if (!force && sch.metrics && sch.metrics.updatedAt &&
        Date.now() - new Date(sch.metrics.updatedAt).getTime() < maxAgeMs) return false;
    return true;
  });
  let refreshed = 0; let failed = 0;
  for (const sch of targets) {
    const r = await fetchScheduleMetrics(workspace, sch);
    if (r.ok) refreshed += 1; else failed += 1;
  }
  if (targets.length) saveDb();
  return { total: targets.length, refreshed, failed };
}
let metricsRefreshRunning = false;
async function runMetricsRefresh() {
  if (metricsRefreshRunning) return;
  metricsRefreshRunning = true;
  try {
    for (const ws of db.workspaces) {
      if (!ws.active) continue;
      const r = await refreshWorkspaceMetrics(ws, { maxAgeMs: 6 * 3600 * 1000, sinceDays: 30 });
      if (r.total) console.log(`[metricas] workspace=${ws.slug} atualizadas=${r.refreshed} falhas=${r.failed}`);
    }
  } catch (err) {
    console.error('[metricas] erro na atualização periódica:', err.message);
  } finally { metricsRefreshRunning = false; }
}

/* Scheduler: a cada 60s publica os vencidos; roda também na subida. */
let schedulerRunning = false;
async function runScheduler() {
  if (schedulerRunning) return;
  schedulerRunning = true;
  try {
    const due = db.schedules
      .filter((sch) => sch.status === 'agendado' && new Date(sch.scheduledAt).getTime() <= Date.now() &&
        !automationsBlocked(db.workspaces.find((w) => w.id === sch.workspaceId)))
      .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
    for (const sch of due) {
      if (sch.status !== 'agendado') continue; // já tratado em paralelo
      await publishSchedule(sch, null);
    }
  } catch (err) {
    console.error('[agendamentos] erro no scheduler:', err.message);
  } finally {
    schedulerRunning = false;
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
function readBodyLarge(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0; let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { tooBig = true; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function sanitizeCampaign(input, workspaceId, existing) {
  const triggerType = input.trigger && input.trigger.type === 'comment' ? 'comment' : 'direct';
  const types = ['message', 'collect', 'tag', 'link', 'whatsapp', 'webhook', 'sheets',
    'zapier', 'crm', 'ai', 'calendar', 'save', 'setfield', 'email'];
  const steps = Array.isArray(input.steps) ? input.steps.slice(0, 30).map((s, i) => {
    if (!s || typeof s !== 'object') return { id: 'step-' + i, type: 'message', text: '', buttons: [] };
    const step = {
      id: String(s.id || ('step-' + i)).slice(0, 40),
      type: types.includes(s.type) ? s.type : 'message',
      x: Math.max(0, Math.min(4000, Number(s.x) || 0)),
      y: Math.max(0, Math.min(4000, Number(s.y) || 0)),
      nextId: String(s.nextId || '').slice(0, 40),
    };
    if (step.type === 'collect') {
      step.field = ['nome', 'whatsapp', 'email'].includes(s.field) ? s.field : 'nome';
      step.prompt = String(s.prompt || '').slice(0, 1000);
    } else if (step.type === 'tag') {
      step.tag = String(s.tag || '').slice(0, 60);
    } else if (step.type === 'link' || step.type === 'calendar') {
      step.text = String(s.text || '').slice(0, 1000);
      step.url = String(s.url || '').slice(0, 500);
    } else if (step.type === 'whatsapp' || step.type === 'ai') {
      step.text = String(s.text || s.prompt || '').slice(0, 1000);
      step.prompt = String(s.prompt || s.text || '').slice(0, 1000);
      step.fallback = String(s.fallback || '').slice(0, 1000);
    } else if (step.type === 'email') {
      step.toMode = s.toMode === 'fixed' ? 'fixed' : 'lead';
      step.to = String(s.to || '').slice(0, 200);
      step.subject = String(s.subject || '').slice(0, 200);
      step.mode = s.mode === 'html' ? 'html' : 'text';
      step.body = String(s.body || '').slice(0, 20000);
    } else if (['webhook', 'sheets', 'zapier', 'crm'].includes(step.type)) {
      step.url = String(s.url || '').slice(0, 500);
      step.event = String(s.event || 'lead.criado').slice(0, 60);
    } else if (step.type === 'save' || step.type === 'setfield') {
      step.field = ['nome', 'whatsapp', 'email', 'interesse'].includes(s.field) ? s.field : 'interesse';
      step.value = String(s.value || '').slice(0, 200);
    } else {
      step.text = String(s.text || '').slice(0, 1000);
      step.buttons = (Array.isArray(s.buttons) ? s.buttons : [])
        .map((b) => String(b).slice(0, 40)).filter(Boolean).slice(0, 6);
    }
    return step;
  }) : [];
  return {
    id: existing ? existing.id : uid('camp'),
    workspaceId,
    name: String(input.name || 'Nova campanha').slice(0, 120),
    active: input.active !== false,
    trigger: { type: triggerType, keyword: String((input.trigger || {}).keyword || '').slice(0, 80),
      intent: String((input.trigger || {}).intent || '').slice(0, 200) },
    includeCalendarLink: Boolean(input.includeCalendarLink),
    accountKeys: sanitizeAccountKeys(input.accountKeys,
      db.workspaces.find((w) => w.id === workspaceId) || { id: workspaceId, instagramAccounts: [], facebookPages: [], integrations: {} }),
    steps,
    status: existing ? (existing.status === 'draft' ? 'draft' : 'published') : 'published',
    draft: existing ? (existing.draft || null) : null,
    publishedAt: existing ? (existing.publishedAt || existing.createdAt || now()) : null,
    createdAt: existing ? existing.createdAt : now(),
    updatedAt: now(),
  };
}
function campaignDraftOf(c) {
  return { name: c.name, trigger: c.trigger, steps: c.steps, accountKeys: c.accountKeys || [],
    includeCalendarLink: Boolean(c.includeCalendarLink), updatedAt: now() };
}

function publicConversation(conv, full, workspace) {
  const ws = workspace || db.workspaces.find((w) => w.id === conv.workspaceId);
  const key = conversationAccountKey(conv, ws);
  const base = {
    id: conv.id, username: conv.username, channel: conv.channel,
    accountKey: key, accountLabel: conv.accountLabel || accountLabelOf(ws, key),
    unread: conv.unread || 0,
    updatedAt: conv.updatedAt,
    lastMessage: conv.messages.length ? conv.messages[conv.messages.length - 1] : null,
    campaignId: conv.state.campaignId, tags: conv.state.tags || [],
    humanTakeover: Boolean(conv.humanTakeover), goalReached: conv.goalReached || null,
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
  const pwError = strongPasswordError(password);
  if (pwError) return { error: pwError };
  if (db.users.some((u) => u.email === email)) return { error: 'Já existe um usuário com esse e-mail.' };
  return { name, email, password };
}

function smtpSettings() {
  if (!db.settings) db.settings = {};
  if (!db.settings.smtp) db.settings.smtp = { host: '', port: 587, secure: false, user: '', pass: '', from: '' };
  return db.settings.smtp;
}
function appBaseUrl() {
  return (process.env.APP_URL || 'https://automacoes.technedigital.com.br').replace(/\/$/, '');
}
function escapeHtmlServer(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/* Modelos de e-mail editáveis pelo admin (settings.emailTemplates).
 * Variáveis: {nome} {empresa} {link} {valor} {vencimento}. */
const EMAIL_TEMPLATE_KEYS = ['passwordReset', 'welcome', 'paymentConfirmed', 'paymentOverdue'];
const DEFAULT_EMAIL_TEMPLATES = {
  passwordReset: {
    subject: 'Recuperação de senha — Techne Automações',
    body: 'Olá, {nome}!\n\nRecebemos um pedido para redefinir a sua senha na Techne Automações.\n' +
      'Crie uma nova senha neste link (vale por 1 hora):\n{link}\n\n' +
      'Se não foi você, ignore este e-mail — sua senha continua a mesma.\n\nTechne Digital',
  },
  welcome: {
    subject: 'Bem-vindo(a) à Techne Automações, {nome}!',
    body: 'Olá, {nome}!\n\nSua conta da {empresa} na Techne Automações foi criada. ' +
      'É por ela que você automatiza o atendimento no Instagram, WhatsApp e Messenger, ' +
      'organiza leads e agenda publicações.\n\nAcesse a plataforma aqui:\n{link}\n\n' +
      'Qualquer dúvida, responda este e-mail que a gente ajuda.\n\nTechne Digital',
  },
  paymentConfirmed: {
    subject: 'Pagamento confirmado — Techne Automações',
    body: 'Olá, {nome}!\n\nRecebemos o pagamento de {valor} da assinatura da {empresa}. ' +
      'Sua conta está ativa e as automações seguem funcionando.\n\n' +
      'Veja os detalhes em Minha assinatura:\n{link}\n\nObrigado pela confiança!\n\nTechne Digital',
  },
  paymentOverdue: {
    subject: 'Pagamento em atraso — Techne Automações',
    body: 'Olá, {nome}!\n\nA fatura de {valor} da assinatura da {empresa}, com vencimento em ' +
      '{vencimento}, ainda não foi paga. Para não interromper suas automações, regularize ' +
      'pelo link abaixo:\n{link}\n\nSe já pagou, desconsidere este aviso.\n\nTechne Digital',
  },
};
function ensureEmailTemplates() {
  if (!db || typeof db !== 'object') return DEFAULT_EMAIL_TEMPLATES;
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  if (!db.settings.emailTemplates || typeof db.settings.emailTemplates !== 'object') {
    db.settings.emailTemplates = {};
  }
  for (const key of EMAIL_TEMPLATE_KEYS) {
    const cur = db.settings.emailTemplates[key];
    if (!cur || typeof cur !== 'object') {
      db.settings.emailTemplates[key] = { ...DEFAULT_EMAIL_TEMPLATES[key] };
    } else {
      if (typeof cur.subject !== 'string' || !cur.subject.trim()) {
        cur.subject = DEFAULT_EMAIL_TEMPLATES[key].subject;
      }
      if (typeof cur.body !== 'string' || !cur.body.trim()) {
        cur.body = DEFAULT_EMAIL_TEMPLATES[key].body;
      }
    }
  }
  return db.settings.emailTemplates;
}
function renderEmailTemplate(key, vars) {
  const tpl = ensureEmailTemplates()[key] || DEFAULT_EMAIL_TEMPLATES[key] ||
    { subject: '', body: '' };
  const fill = (text) => String(text || '').replace(
    /\{(nome|empresa|link|valor|vencimento)\}/g,
    (_, k) => String((vars && vars[k]) || ''));
  return { subject: fill(tpl.subject), text: fill(tpl.body) };
}
/* Texto com marcação de WhatsApp (*negrito*, _itálico_, ~tachado~, listas
 * com •) é o formato salvo pelo editor visual. Aqui ele vira HTML seguro
 * para o e-mail (tudo escapado antes) ou texto puro para legenda/canais
 * que não entendem marcação. Nunca salvamos HTML cru do contenteditable. */
function stripRichMarkup(text) {
  return String(text == null ? '' : text)
    .replace(/\*([^\*\n]+)\*/g, '$1')
    .replace(/_([^_\n]+)_/g, '$1')
    .replace(/~([^~\n]+)~/g, '$1');
}
function emailInlineHtml(line) {
  const parts = escapeHtmlServer(line).split(/(https?:\/\/[^\s<]+)/g);
  return parts.map((part, i) => {
    if (i % 2 === 1) return `<a href="${part}" style="color:#0e7490">${part}</a>`;
    return part
      .replace(/\*([^\*\n]+)\*/g, '<strong>$1</strong>')
      .replace(/_([^_\n]+)_/g, '<em>$1</em>')
      .replace(/~([^~\n]+)~/g, '<s>$1</s>');
  }).join('');
}
function emailHtmlFromText(text) {
  const paragraphs = String(text || '').split(/\n{2,}/).map((block) => {
    const lines = block.trim().split('\n');
    let html = '';
    let i = 0;
    while (i < lines.length) {
      if (/^\s*[•\-]\s+/.test(lines[i])) {
        html += '<ul style="margin:0 0 16px;padding-left:22px;line-height:1.65">';
        while (i < lines.length && /^\s*[•\-]\s+/.test(lines[i])) {
          html += `<li>${emailInlineHtml(lines[i].replace(/^\s*[•\-]\s+/, ''))}</li>`;
          i += 1;
        }
        html += '</ul>';
      } else {
        const group = [];
        while (i < lines.length && !/^\s*[•\-]\s+/.test(lines[i])) {
          group.push(emailInlineHtml(lines[i]));
          i += 1;
        }
        const safe = group.join('<br>');
        if (safe) html += `<p style="margin:0 0 16px;line-height:1.65">${safe}</p>`;
      }
    }
    return html;
  }).join('');
  return '<!doctype html><html lang="pt-BR"><body style="margin:0;background:#f6f7f9;' +
    'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c2733">' +
    '<div style="max-width:560px;margin:0 auto;padding:28px 18px">' +
    '<div style="background:#14213d;border-radius:14px 14px 0 0;padding:20px 26px">' +
    '<span style="color:#fff;font-weight:800;letter-spacing:.08em">TECHNE </span>' +
    '<span style="color:#67e8f9;font-weight:800;letter-spacing:.08em">AUTOMAÇÕES</span></div>' +
    '<div style="background:#ffffff;border:1px solid #e3e8ef;border-top:0;' +
    'border-radius:0 0 14px 14px;padding:26px">' + paragraphs + '</div>' +
    '<p style="color:#66788c;font-size:12px;text-align:center;margin:16px 0 0">' +
    'TECHNE DIGITAL · SEJA NOTADO. SEJA LEMBRADO.</p></div></body></html>';
}
async function sendMail(to, subject, text, html) {
  const smtp = smtpSettings();
  if (!smtp.host || !smtp.from) {
    console.log(`[smtp] envio pulado (SMTP não configurado): para=${to} assunto="${subject}"`);
    return { ok: false, skipped: true };
  }
  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({
    host: smtp.host, port: Number(smtp.port) || 587, secure: Boolean(smtp.secure),
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
  });
  await transport.sendMail({ from: smtp.from, to, subject,
    text: stripRichMarkup(text), html: html || emailHtmlFromText(text) });
  return { ok: true };
}
function sanitizeEmailHtml(html) {
  let out = String(html || '').slice(0, 30000);
  out = out.replace(/<\s*(script|style|iframe|object|embed|form|link|meta|title)[\s\S]*?(?:<\/\s*\1\s*>|\/>)/gi, '');
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^<>]*)?)>/g, (m, slash, tag, attrs) => {
    const t = tag.toLowerCase();
    const allowed = ['p','br','strong','b','em','i','u','s','ul','ol','li','a','h1','h2','h3','blockquote','span','div'];
    if (!allowed.includes(t)) return '';
    if (slash) return '</' + t + '>';
    if (t === 'br') return '<br>';
    if (t === 'a') {
      const hrefM = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs || '');
      const href = hrefM ? (hrefM[1] || hrefM[2] || hrefM[3] || '') : '';
      if (/^(https?:\/\/|mailto:)/i.test(href)) {
        return '<a href="' + escapeHtmlServer(href) + '" style="color:#0e7490">';
      }
      return '<a>';
    }
    return '<' + t + '>';
  });
  return out;
}
async function sendWorkspaceMail(workspace, to, subject, body, mode) {
  const smtp = getIntegrations(workspace).emailSmtp || {};
  if (!smtp.host || !smtp.from) {
    console.log('[email-fluxo] SMTP do workspace nao configurado workspace=' + workspace.slug);
    return { ok: false, skipped: true, error: 'Configure seu e-mail (SMTP) em Integrações → E-mail (SMTP) antes de enviar.' };
  }
  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({
    host: smtp.host, port: Number(smtp.port) || 587, secure: Boolean(smtp.secure),
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
  });
  const isHtml = mode === 'html';
  const html = isHtml ? sanitizeEmailHtml(body) : emailHtmlFromText(body);
  const text = isHtml
    ? sanitizeEmailHtml(body).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '')
    : stripRichMarkup(body);
  await transport.sendMail({ from: smtp.from, to, subject, text, html });
  return { ok: true };
}
/* Envia um modelo sem nunca derrubar o fluxo chamador. */
async function sendTemplateMail(key, to, vars) {
  if (!to || !isEmail(cleanEmail(to))) return { ok: false, skipped: true };
  try {
    const { subject, text } = renderEmailTemplate(key, vars || {});
    const sent = await sendMail(cleanEmail(to), subject, text);
    if (sent.ok) console.log(`[smtp] modelo ${key} enviado para ${cleanEmail(to)}.`);
    return sent;
  } catch (err) {
    console.error(`[smtp] falha ao enviar modelo ${key}:`, err.message);
    return { ok: false, error: err.message };
  }
}
function workspaceOwnerUser(workspace) {
  const users = (db.users || []).filter((u) => u.workspaceId === workspace.id && u.active !== false);
  return users.find((u) => u.role === 'client' && clientRoleOf(u) === 'owner') || users[0] || null;
}
function formatBRL(v) {
  const n = Number(v);
  return Number.isFinite(n)
    ? 'R$ ' + n.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.') : '';
}
function formatDateBR(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v || '');
}

function billingSettings() {
  if (!db.settings) db.settings = {};
  if (!db.settings.billing) db.settings.billing = { enabled: false, environment: 'sandbox',
    apiKey: '', webhookToken: '', planName: 'Plano Techne Automações', planValue: 147, plans: [] };
  return db.settings.billing;
}
/* ===== Planos da plataforma (3 planos, editáveis no Financeiro) =====
 * Essencial: automação completa, IA só com a chave do próprio cliente.
 * IA (destaque): IA integrada com token da plataforma e limite mensal.
 * Pro: limites maiores + suporte prioritário.
 * Contatos ilimitados nos três, sem custo por contato.
 * Assinaturas antigas (planName legado, sem planId do catálogo) não são
 * alteradas: seguem com o comportamento anterior. */
const DEFAULT_PLAN_CATALOG = [
  { id: 'essencial', name: 'Essencial', value: 149, featured: false,
    description: 'Automação completa para atender e vender, com a sua própria chave de IA.',
    aiIncluded: false, aiPosts: false, monthlyTokens: 0, monthlyImages: 0,
    maxInstagramAccounts: 1, maxWhatsappAccounts: 1, maxFacebookPages: 1,
    features: ['Instagram e WhatsApp oficiais (API da Meta)',
      'Contatos ilimitados, sem custo por contato',
      'Fluxos automáticos com editor visual arrasta e solta',
      'Agendamento de posts, Reels e carrosséis',
      'Disparos segmentados por tag e vendas com Pix no chat',
      'Caixa de entrada unificada, alertas e leads em Kanban',
      'Agente de IA com a sua chave (Gemini, OpenAI ou Claude)'] },
  { id: 'ia', name: 'IA', value: 249, featured: true,
    description: 'Tudo do Essencial com a IA já integrada, sem configurar chave.',
    aiIncluded: true, aiPosts: true, monthlyTokens: 1000000, monthlyImages: 30,
    maxInstagramAccounts: 1, maxWhatsappAccounts: 1, maxFacebookPages: 1,
    features: ['Tudo do plano Essencial',
      'Contatos ilimitados, sem custo por contato',
      'Agente de IA integrada (sem configurar chave)',
      '1.000.000 de tokens de IA por mês inclusos',
      '30 imagens de criativos com IA por mês',
      'Criação de posts e legendas com IA',
      'Acabou o limite? Use sua chave ou faça upgrade'] },
  { id: 'pro', name: 'Pro', value: 499, featured: false,
    description: 'Para quem vende muito: até 3 contas de cada canal, limites maiores de IA e suporte prioritário.',
    aiIncluded: true, aiPosts: true, monthlyTokens: 3000000, monthlyImages: 100,
    maxInstagramAccounts: 3, maxWhatsappAccounts: 3, maxFacebookPages: 3,
    features: ['Tudo do plano IA',
      'Até 3 contas de Instagram, WhatsApp e Facebook no mesmo espaço',
      'Contatos ilimitados, sem custo por contato',
      '3.000.000 de tokens de IA por mês inclusos',
      '100 imagens de criativos com IA por mês',
      'Suporte prioritário da Techne',
      'Ideal para alto volume de conversas'] },
];
function sanitizePlan(p, i) {
  const base = DEFAULT_PLAN_CATALOG[i] || {};
  const features = Array.isArray(p.features)
    ? p.features.map((f) => String(f || '').trim().slice(0, 140)).filter(Boolean).slice(0, 12)
    : (base.features || []);
  return {
    id: slugify(String(p.id || base.id || ('plano-' + (i + 1)))).slice(0, 40),
    name: String(p.name || base.name || '').trim().slice(0, 80),
    value: Math.max(1, Number(p.value) || Number(base.value) || 1),
    description: String(p.description != null ? p.description : (base.description || '')).trim().slice(0, 240),
    featured: Boolean(p.featured),
    aiIncluded: Boolean(p.aiIncluded),
    aiPosts: Boolean(p.aiPosts),
    monthlyTokens: Math.max(0, Math.floor(Number(p.monthlyTokens) || 0)),
    monthlyImages: Math.max(0, Math.floor(Number(p.monthlyImages) || 0)),
    maxInstagramAccounts: Math.min(10, Math.max(1, Math.floor(Number(p.maxInstagramAccounts) || Number(base.maxInstagramAccounts) || 1))),
    maxWhatsappAccounts: Math.min(10, Math.max(1, Math.floor(Number(p.maxWhatsappAccounts) || Number(base.maxWhatsappAccounts) || 1))),
    maxFacebookPages: Math.min(10, Math.max(1, Math.floor(Number(p.maxFacebookPages) || Number(base.maxFacebookPages) || 1))),
    features,
  };
}
function planCatalog() {
  const b = billingSettings();
  if (!Array.isArray(b.planCatalog) || !b.planCatalog.length) {
    b.planCatalog = DEFAULT_PLAN_CATALOG.map((p, i) => sanitizePlan(p, i));
  }
  const catalog = b.planCatalog.map((p, i) => sanitizePlan(p, i));
  for (const plan of catalog) {
    if (plan.id === 'pro') {
      if (Number(plan.value) === 399) plan.value = 499;
      const feat = 'Até 3 contas de Instagram, WhatsApp e Facebook no mesmo espaço';
      if (!plan.features.some((f) => /3 contas/i.test(f))) plan.features.splice(1, 0, feat);
      if (!/3 contas/i.test(plan.description)) plan.description = 'Para quem vende muito: até 3 contas de cada canal, limites maiores de IA e suporte prioritário.';
    }
  }
  b.planCatalog = catalog;
  return catalog;
}
function planAccountLimits(workspace) {
  const plan = workspace && workspace.id !== TECHNE_WORKSPACE_ID ? workspacePlan(workspace) : null;
  if (!plan) return { instagram: 3, whatsapp: 3, facebook: 3, plan: null };
  return { instagram: plan.maxInstagramAccounts || 1, whatsapp: plan.maxWhatsappAccounts || 1,
    facebook: plan.maxFacebookPages || 1, plan };
}
function accountLimitMessage(channel, limit) {
  const names = { instagram: 'conta(s) de Instagram', whatsapp: 'conta(s) de WhatsApp', facebook: 'Página(s) do Facebook' };
  return 'Seu plano permite até ' + limit + ' ' + (names[channel] || 'conta(s)') +
    ' conectada(s). Para conectar mais, faça upgrade para o plano Pro (até 3 de cada canal) em Minha assinatura.';
}
function ensureMultiAccounts(workspace) {
  if (!workspace || typeof workspace !== 'object') return workspace;
  if (!Array.isArray(workspace.instagramAccounts)) workspace.instagramAccounts = [];
  const legacy = normalizeInstagram(workspace.instagram);
  if (legacy.accountId && !workspace.instagramAccounts.some((a) => String(a.accountId) === String(legacy.accountId))) {
    workspace.instagramAccounts.unshift({ ...legacy, primary: true });
  }
  const seen = new Set();
  workspace.instagramAccounts = workspace.instagramAccounts.filter((a) => {
    if (!a || !a.accountId || seen.has(String(a.accountId))) return false;
    seen.add(String(a.accountId)); return true;
  }).map((a) => ({ ...normalizeInstagram(a), primary: Boolean(a.primary), paused: Boolean(a.paused) }));
  if (workspace.instagramAccounts.length && !workspace.instagramAccounts.some((a) => a.primary)) {
    workspace.instagramAccounts[0].primary = true;
  }
  const limits = planAccountLimits(workspace);
  const orderedIg = [...workspace.instagramAccounts].sort((a, b) => Number(b.primary) - Number(a.primary));
  orderedIg.forEach((a, i) => { a.paused = i >= limits.instagram; });
  const primaryIg = workspace.instagramAccounts.find((a) => a.primary) || workspace.instagramAccounts[0];
  workspace.instagram = primaryIg ? { ...primaryIg } : legacy;
  if (!Array.isArray(workspace.facebookPages)) workspace.facebookPages = [];
  const seenPages = new Set();
  workspace.facebookPages = workspace.facebookPages.filter((pg) => {
    if (!pg || !pg.id || seenPages.has(String(pg.id))) return false;
    seenPages.add(String(pg.id)); return true;
  }).map((pg) => ({ id: String(pg.id), name: String(pg.name || '').slice(0, 120),
    accessToken: pg.accessToken || '', instagramAccountId: String(pg.instagramAccountId || ''),
    primary: Boolean(pg.primary), paused: Boolean(pg.paused), connectedAt: pg.connectedAt || null }));
  if (workspace.facebookPages.length && !workspace.facebookPages.some((pg) => pg.primary)) {
    workspace.facebookPages[0].primary = true;
  }
  [...workspace.facebookPages].sort((a, b) => Number(b.primary) - Number(a.primary))
    .forEach((pg, i) => { pg.paused = i >= limits.facebook; });
  return workspace;
}
function instagramAccountsOf(workspace) { ensureMultiAccounts(workspace); return workspace.instagramAccounts; }
function facebookPagesOf(workspace) { ensureMultiAccounts(workspace); return workspace.facebookPages; }
function instagramAccountFor(workspace, accountId) {
  const list = instagramAccountsOf(workspace);
  if (accountId) return list.find((a) => String(a.accountId) === String(accountId) && !a.paused) || null;
  return list.find((a) => a.primary && !a.paused) || list.find((a) => !a.paused) || null;
}
function syncPrimaryInstagram(workspace) {
  const primary = instagramAccountsOf(workspace).find((a) => a.primary) || workspace.instagramAccounts[0];
  workspace.instagram = primary ? { ...primary } : emptyInstagram();
  return workspace.instagram;
}
function addInstagramAccount(workspace, account, makePrimary) {
  ensureMultiAccounts(workspace);
  const existing = workspace.instagramAccounts.find((a) => String(a.accountId) === String(account.accountId));
  if (!existing && workspace.instagramAccounts.length >= planAccountLimits(workspace).instagram) {
    const e = new Error(accountLimitMessage('instagram', planAccountLimits(workspace).instagram));
    e.status = 422; throw e;
  }
  const normalized = { ...normalizeInstagram(account), primary: Boolean(makePrimary || !workspace.instagramAccounts.length) };
  if (existing) Object.assign(existing, normalized, { primary: existing.primary || normalized.primary });
  else workspace.instagramAccounts.push(normalized);
  if (normalized.primary) workspace.instagramAccounts.forEach((a) => { a.primary = String(a.accountId) === String(account.accountId); });
  ensureMultiAccounts(workspace);
  return workspace.instagramAccounts.find((a) => String(a.accountId) === String(account.accountId));
}
function addFacebookPages(workspace, pages) {
  ensureMultiAccounts(workspace);
  const limit = planAccountLimits(workspace).facebook;
  for (const pg of pages || []) {
    if (!pg || !pg.id) continue;
    const existing = workspace.facebookPages.find((x) => String(x.id) === String(pg.id));
    if (existing) { Object.assign(existing, { name: pg.name || existing.name,
      accessToken: pg.accessToken || existing.accessToken,
      instagramAccountId: String(pg.instagramAccountId || existing.instagramAccountId || '') }); continue; }
    if (workspace.facebookPages.length >= limit) break;
    workspace.facebookPages.push({ id: String(pg.id), name: String(pg.name || '').slice(0, 120),
      accessToken: pg.accessToken || '', instagramAccountId: String(pg.instagramAccountId || ''),
      primary: !workspace.facebookPages.length, paused: false, connectedAt: now() });
  }
  ensureMultiAccounts(workspace);
  return workspace.facebookPages;
}
function workspaceSubscription(workspace) {
  return (db.subscriptions || []).find((x) => x.workspaceId === workspace.id) || null;
}
function workspacePlan(workspace) {
  const sub = workspaceSubscription(workspace);
  if (!sub) return null;
  return planCatalog().find((p) => (sub.planId && p.id === sub.planId) ||
    (!sub.planId && p.name === sub.planName)) || null;
}
/* Direito à IA integrada (token da plataforma) deste workspace.
 * Sem assinatura (espaço da Techne e clientes criados manualmente antes
 * dos planos) e assinatura legada: comportamento anterior, sem limite
 * de plano. Plano do catálogo: vale o que o plano diz. */
function planAiAllowance(workspace) {
  if (workspace.id === TECHNE_WORKSPACE_ID) {
    return { included: true, monthlyTokens: 0, monthlyImages: 0, unlimited: true, plan: null };
  }
  const sub = workspaceSubscription(workspace);
  if (!sub) return { included: true, monthlyTokens: 0, monthlyImages: 0, unlimited: true, plan: null };
  const plan = workspacePlan(workspace);
  if (!plan) return { included: true, monthlyTokens: 0, monthlyImages: 0, unlimited: true, plan: null, legacy: true };
  return { included: Boolean(plan.aiIncluded), monthlyTokens: plan.monthlyTokens,
    monthlyImages: plan.monthlyImages, unlimited: false, plan };
}
function aiUsageStatus(workspace) {
  const allowance = planAiAllowance(workspace);
  const sum = usageSummary(workspace.id);
  const pct = (used, limit) => limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return {
    planId: allowance.plan ? allowance.plan.id : null,
    planName: allowance.plan ? allowance.plan.name : null,
    aiIncluded: allowance.included, unlimited: Boolean(allowance.unlimited),
    monthlyTokens: allowance.monthlyTokens, usedTokens: sum.platformTokens,
    tokensPct: pct(sum.platformTokens, allowance.monthlyTokens),
    monthlyImages: allowance.monthlyImages, usedImages: sum.platformImages,
    imagesPct: pct(sum.platformImages, allowance.monthlyImages),
    ownTokens: sum.ownTokens, ownImages: sum.ownImages,
  };
}
function asaasBase() {
  // Override existe só para testes locais com mock.
  if (process.env.ASAAS_API_BASE) return process.env.ASAAS_API_BASE.replace(/\/$/, '');
  return billingSettings().environment === 'production'
    ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
}
async function asaasFetch(path, { method = 'GET', body } = {}) {
  const b = billingSettings();
  const res = await fetch(asaasBase() + path, {
    method,
    headers: { 'Content-Type': 'application/json', access_token: b.apiKey,
      'User-Agent': 'TechneAutomacoes/1.0' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
function asaasError(data, status) {
  const e = data && Array.isArray(data.errors) && data.errors[0];
  return e ? (e.description || e.code || 'Erro no Asaas') : `Asaas respondeu HTTP ${status}`;
}
function cleanAsaasKey(v) { return String(v || '').trim().replace(/^["']|["']$/g, '').replace(/\s+/g, ''); }
function asaasKeyProblem(v) { const k = cleanAsaasKey(v); if (!k) return null; if (!k.startsWith('$aact_')) return 'Essa chave não parece ser do Asaas (ela começa com $aact_). Confira em Asaas → Integrações → API.'; if (k.length < 40) return 'A chave parece incompleta (curta demais, ' + k.length + ' caracteres). Copie a chave inteira do Asaas, sem cortar nenhum caractere.'; return null; }
async function testAsaasConnection(apiKey, environment) {
  const key = cleanAsaasKey(apiKey);
  const env = environment === 'production' ? 'production' : 'sandbox';
  if (!key) return { status: 400, error: 'Informe a chave de API do Asaas antes de testar.' };
  const problem = asaasKeyProblem(key); if (problem) return { status: 400, error: problem };
  const base = process.env.ASAAS_API_BASE ? process.env.ASAAS_API_BASE.replace(/\/$/, '')
    : (env === 'production' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3');
  let res;
  try {
    res = await fetch(base + '/customers?limit=1', { headers: { 'Content-Type': 'application/json', access_token: key, 'User-Agent': 'TechneAutomacoes/1.0' }, signal: AbortSignal.timeout(20000) });
  } catch (err) {
    console.error('[asaas] teste rede env=' + env + ':', err.message);
    return { status: 503, error: 'Não consegui falar com o Asaas agora (rede). Tente de novo em instantes.' };
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return { status: 200, environment: env };
  console.error('[asaas] teste recusado env=' + env + ' http=' + res.status);
  const outro = env === 'production' ? 'Sandbox (teste)' : 'Produção';
  if (res.status === 401 || res.status === 403) return { status: 400, error: 'O Asaas recusou a chave no ambiente ' + (env === 'production' ? 'Produção' : 'Sandbox') + ': ' + asaasError(data, res.status) + ' Se a chave é da sua conta real, selecione Produção; chave de teste só funciona em Sandbox. Confira também se colou a chave completa, sem espaços.' };
  return { status: 400, error: 'O Asaas respondeu: ' + asaasError(data, res.status) };
}
const PAID_PAYMENT_STATUSES = ['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH'];
function paymentCents(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
function paymentDateKey(v) { return String(v || '').slice(0, 10); }
function isPaidPaymentStatus(status) {
  return PAID_PAYMENT_STATUSES.includes(String(status || '').toUpperCase()) ||
    status === 'CHECKOUT_PAID';
}
/* O checkout pode gerar, no Asaas, um pagamento com ID diferente da fatura
 * local criada no cadastro (cliente/assinatura novos via customerData).
 * Sem fundir os dois registros, a assinatura ativa e a fatura antiga segue
 * "Aguardando pagamento" no Financeiro (caso real 20/12). A fusão exige
 * mesmo workspace, mesmo valor e mesmo vencimento, fatura local ainda não
 * paga e algum vínculo compatível (assinatura, checkout, cliente, forma de
 * pagamento ou externalReference) — nunca só valor solto. */
function findLocalInvoiceToMerge(workspaceId, payment) {
  if (!workspaceId || !payment || !payment.id) return null;
  const cents = paymentCents(payment.value);
  const due = paymentDateKey(payment.dueDate);
  if (cents == null || !due) return null;
  const candidates = (db.payments || []).filter((rec) =>
    rec.workspaceId === workspaceId && rec.id !== payment.id &&
    paymentCents(rec.value) === cents && paymentDateKey(rec.dueDate) === due);
  if (!candidates.length) return null;
  const sub = (db.subscriptions || []).find((x) => x.workspaceId === workspaceId);
  const scored = candidates.map((rec) => {
    let score = 0;
    if (payment.subscription && rec.subscriptionId === payment.subscription) score += 4;
    if (payment.checkoutSession && rec.checkoutSession === payment.checkoutSession) score += 4;
    if (sub && sub.checkoutId && rec.checkoutSession === sub.checkoutId) score += 3;
    if (payment.customer && rec.customerId === payment.customer) score += 3;
    if (payment.externalReference && rec.externalReference === payment.externalReference) score += 3;
    if (payment.billingType && rec.billingType === payment.billingType) score += 2;
    if (sub && sub.subscriptionId && rec.subscriptionId === sub.subscriptionId) score += 2;
    if (sub && sub.customerId && rec.customerId === sub.customerId) score += 1;
    return { rec, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  return scored.length ? scored[0].rec : null;
}
function upsertPaymentRecord(workspaceId, payment, event) {
  if (!Array.isArray(db.payments)) db.payments = [];
  if (!Array.isArray(db.contacts)) db.contacts = [];
  if (!Array.isArray(db.broadcasts)) db.broadcasts = [];
  if (!Array.isArray(db.products)) db.products = [];
  if (!Array.isArray(db.orders)) db.orders = [];
  if (!Array.isArray(db.events)) db.events = [];
  if (!db.settings.social) db.settings.social = { googleClientId: '', googleClientSecret: '' };
  if (!db.settings.creativeAi) db.settings.creativeAi = { provider: 'gemini', apiKey: '', model: '', useAgentToken: true };
  let rec = db.payments.find((x) => x.id === payment.id);
  if (!rec && workspaceId) rec = findLocalInvoiceToMerge(workspaceId, payment);
  if (!rec) { rec = { id: payment.id, workspaceId }; db.payments.unshift(rec); }
  if (rec.id !== payment.id) {
    rec.previousLocalId = rec.previousLocalId || rec.id;
    rec.id = payment.id;
  }
  rec.workspaceId = workspaceId || rec.workspaceId;
  rec.subscriptionId = payment.subscription || rec.subscriptionId || '';
  rec.customerId = payment.customer || rec.customerId || '';
  rec.checkoutSession = payment.checkoutSession || rec.checkoutSession || '';
  rec.externalReference = payment.externalReference || rec.externalReference || '';
  // Um registro já pago não volta para pendente por uma consulta antiga.
  if (!(isPaidPaymentStatus(rec.status) && !isPaidPaymentStatus(payment.status) &&
      payment.status !== 'REFUNDED' && payment.status !== 'CHARGEBACK_REQUESTED')) {
    rec.status = payment.status || rec.status || '';
  }
  rec.value = payment.value != null ? payment.value : rec.value;
  rec.dueDate = payment.dueDate || rec.dueDate || '';
  rec.invoiceUrl = payment.invoiceUrl || rec.invoiceUrl || '';
  rec.billingType = payment.billingType || rec.billingType || '';
  rec.paidAt = payment.paymentDate || payment.clientPaymentDate || rec.paidAt || null;
  rec.lastEvent = event || rec.lastEvent || '';
  rec.updatedAt = now();
  db.payments = db.payments.slice(0, 1000);
  return rec;
}
/* Assinatura ativada por evidência do Asaas (checkout PAID ou pagamento
 * confirmado localizado) precisa refletir na fatura correspondente, mesmo
 * quando o pagamento real tem outro ID. Só atualiza a fatura local de mesmo
 * valor/vencimento (ou a pendente mais recente do plano) e guarda a
 * evidência usada — sem evidência, nada é marcado como pago. */
function reconcilePaidInvoice(workspace, sub, evidence) {
  if (!workspace || !evidence) return null;
  if (!Array.isArray(db.payments)) db.payments = [];
  const status = isPaidPaymentStatus(evidence.status) ? evidence.status : 'CONFIRMED';
  if (evidence.id) {
    return upsertPaymentRecord(workspace.id, { ...evidence, status }, evidence.event || 'SYNC');
  }
  const cents = paymentCents(evidence.value != null ? evidence.value : (sub && sub.value));
  const due = paymentDateKey(evidence.dueDate || (sub && sub.nextDueDate));
  const pending = (db.payments || []).filter((rec) =>
    rec.workspaceId === workspace.id && !isPaidPaymentStatus(rec.status) &&
    (cents == null || paymentCents(rec.value) === cents));
  let rec = due ? pending.find((x) => paymentDateKey(x.dueDate) === due) : null;
  if (!rec && pending.length === 1) rec = pending[0];
  if (!rec) return null;
  rec.status = status;
  if (evidence.billingType) rec.billingType = evidence.billingType;
  else if (sub && sub.paymentMethod) rec.billingType = rec.billingType || sub.paymentMethod;
  rec.paidAt = evidence.paidAt || rec.paidAt || now();
  if (sub && sub.subscriptionId) rec.subscriptionId = rec.subscriptionId || sub.subscriptionId;
  if (sub && sub.customerId) rec.customerId = rec.customerId || sub.customerId;
  if (sub && sub.checkoutId) rec.checkoutSession = rec.checkoutSession || sub.checkoutId;
  rec.reconciledBy = evidence.source || 'asaas';
  rec.lastEvent = evidence.event || rec.lastEvent || 'SYNC';
  rec.updatedAt = now();
  return rec;
}
function refreshLastPaymentStatus(workspace, sub) {
  if (!workspace || !sub) return;
  const mine = (db.payments || []).filter((x) => x.workspaceId === workspace.id);
  const paid = mine.find((x) => isPaidPaymentStatus(x.status));
  if (paid) {
    sub.lastPaymentStatus = paid.status === 'CHECKOUT_PAID' ? 'CONFIRMED' : paid.status;
    sub.lastPaidPaymentId = paid.id;
    sub.lastPaidAt = paid.paidAt || sub.lastPaidAt || null;
  } else if (sub.checkoutPaidAt) {
    sub.lastPaymentStatus = 'CONFIRMED';
  } else if (mine.length && !isPaidPaymentStatus(sub.lastPaymentStatus)) {
    sub.lastPaymentStatus = mine[0].status || sub.lastPaymentStatus || '';
  }
}
function applyPaymentStatus(workspace, payment, event) {
  if (!workspace) return;
  if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
  let sub = db.subscriptions.find((x) => x.workspaceId === workspace.id);
  if (!sub) { sub = { workspaceId: workspace.id }; db.subscriptions.unshift(sub); }
  const paid = PAID_PAYMENT_STATUSES.includes(payment.status) ||
    ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(event);
  const effective = paid && !PAID_PAYMENT_STATUSES.includes(payment.status)
    ? { ...payment, status: 'CONFIRMED' } : payment;
  const rec = payment.id ? upsertPaymentRecord(workspace.id, effective, event) : null;
  sub.updatedAt = now();
  if (paid) {
    sub.status = 'active';
    sub.pastDueSince = null;
    sub.lastPaymentStatus = effective.status;
    sub.lastPaidPaymentId = payment.id || sub.lastPaidPaymentId || '';
    sub.lastPaidAt = effective.paymentDate || effective.clientPaymentDate || now();
    workspace.pendingPayment = false;
    if (!workspace.active) {
      workspace.active = true;
      audit(null, 'billing.activated', `Pagamento confirmado: "${workspace.name}" ativado.`, workspace.id);
    }
  } else if (payment.status === 'OVERDUE' || event === 'PAYMENT_OVERDUE') {
    if (sub.status !== 'past_due' || !sub.pastDueSince) sub.pastDueSince = now();
    if (sub.status !== 'active') sub.status = 'past_due';
    if (payment.dueDate) sub.nextDueDate = payment.dueDate;
    audit(null, 'billing.overdue', `Fatura vencida de "${workspace.name}".`, workspace.id);
  } else if (['REFUNDED', 'CHARGEBACK_REQUESTED'].includes(payment.status)) {
    sub.status = 'refunded';
    sub.lastPaymentStatus = payment.status;
  }
  refreshLastPaymentStatus(workspace, sub);
  const overdue = payment.status === 'OVERDUE' || event === 'PAYMENT_OVERDUE';
  if (paid || overdue) {
    const flag = paid ? 'confirmedEmailAt' : 'overdueEmailAt';
    if (!rec || !rec[flag]) {
      if (rec) rec[flag] = now();
      const owner = workspaceOwnerUser(workspace);
      if (owner) {
        void sendTemplateMail(paid ? 'paymentConfirmed' : 'paymentOverdue', owner.email, {
          nome: owner.name || '', empresa: workspace.name,
          valor: formatBRL(payment.value != null ? payment.value : sub.value),
          vencimento: formatDateBR(payment.dueDate || sub.nextDueDate),
          link: payment.invoiceUrl || (appBaseUrl() + '/'),
        });
      }
    }
  }
}

function activateWorkspaceBilling(workspace, sub, reason, evidence) {
  if (!workspace) return false;
  if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
  const rec = sub || db.subscriptions.find((x) => x.workspaceId === workspace.id);
  if (rec) {
    rec.status = 'active';
    rec.pastDueSince = null;
    rec.updatedAt = now();
    // Ativação sempre vem de evidência do Asaas (checkout pago, assinatura
    // do checkout ou pagamento confirmado): a fatura correspondente
    // reflete o pagamento junto, sem esperar outra sincronização.
    reconcilePaidInvoice(workspace, rec, evidence || {
      status: 'CONFIRMED', value: rec.value,
      billingType: rec.paymentMethod || '', paidAt: rec.checkoutPaidAt || now(),
      source: reason || 'asaas', event: 'SYNC',
    });
    refreshLastPaymentStatus(workspace, rec);
  }
  const wasActive = Boolean(workspace.active);
  workspace.active = true;
  workspace.pendingPayment = false;
  if (!wasActive) {
    audit(null, 'billing.activated',
      `Pagamento confirmado (${reason || 'Asaas'}): "${workspace.name}" ativado.`, workspace.id);
  }
  return true;
}

let billingSyncRunning = false;
let billingSyncLastAt = 0;
/* Rede de segurança: webhook pode não chegar (URL/token/eventos no Asaas)
 * ou chegar sem vínculo completo. Caso real 20/12: checkout com
 * customerData cria cliente/assinatura NOVOS no Asaas; o pagamento fica
 * sob esse cliente novo, sem externalReference do workspace, e consultar
 * só checkout/cliente original não acha nada. Por isso a busca também usa
 * e-mail do dono, checkoutSession da assinatura/pagamento e listas
 * recentes de assinaturas/pagamentos. Cada verificação grava diagnóstico
 * visível no Financeiro (lastSyncAt/lastSyncResult/lastSyncError). */
async function syncOneSubscription(sub, ws) {
  const notes = []; const errors = []; let updated = 0;
  const wasActive = sub.status === 'active' && ws.active && !ws.pendingPayment;
  const paidStatuses = ['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH'];
  try {
    if (sub.checkoutPaidAt && sub.status !== 'active') {
      activateWorkspaceBilling(ws, sub, 'checkout pago');
      notes.push('checkout já constava pago');
    }
    if (sub.checkoutId) {
      const co = await asaasFetch(`/checkouts/${encodeURIComponent(sub.checkoutId)}`);
      if (co.ok && co.data) {
        const d = co.data;
        sub.checkoutStatus = String(d.status || sub.checkoutStatus || '');
        const sid = (typeof d.subscription === 'string' && d.subscription) ||
          (d.subscription && d.subscription.id) || (d.subscriptionData || {}).id || '';
        if (sid) sub.subscriptionId = sid;
        const cid = (typeof d.customer === 'string' && d.customer) ||
          (d.customer && d.customer.id) || (d.customerData || {}).id || '';
        if (cid && !sub.customerId) sub.customerId = cid;
        notes.push('checkout ' + (sub.checkoutStatus || 'sem status'));
        if (String(d.status || '').toUpperCase() === 'PAID') {
          sub.checkoutPaidAt = sub.checkoutPaidAt || now();
          sub.lastPaymentStatus = 'CHECKOUT_PAID';
          activateWorkspaceBilling(ws, sub, 'checkout pago');
        }
      } else {
        errors.push('consulta ao checkout HTTP ' + co.status);
      }
    }
    // Clientes candidatos: o do cadastro + todos com o e-mail do dono
    // (o checkout com customerData cria outro cliente com o mesmo e-mail).
    const customerIds = new Set(sub.customerId ? [sub.customerId] : []);
    const owner = workspaceOwnerUser(ws);
    const ownerEmail = owner && owner.email ? cleanEmail(owner.email) : '';
    if (ownerEmail) {
      const r = await asaasFetch(`/customers?email=${encodeURIComponent(ownerEmail)}&limit=20`);
      if (r.ok && Array.isArray(r.data.data)) {
        for (const c of r.data.data) if (c && c.id) customerIds.add(c.id);
      } else if (!r.ok) errors.push('busca de cliente por e-mail HTTP ' + r.status);
    }
    // Assinaturas: por cliente + recentes casando checkoutSession/extRef.
    const subCandidates = new Map();
    const collectSubs = (list) => {
      for (const x of list || []) if (x && x.id) subCandidates.set(x.id, x);
    };
    for (const cid of customerIds) {
      const r = await asaasFetch(`/subscriptions?customer=${encodeURIComponent(cid)}&limit=20`);
      if (r.ok) collectSubs(r.data.data);
    }
    {
      const r = await asaasFetch('/subscriptions?limit=100');
      if (r.ok) collectSubs(r.data.data);
      else errors.push('lista de assinaturas HTTP ' + r.status);
    }
    let matchedSub = null;
    for (const x of subCandidates.values()) {
      const byCheckout = sub.checkoutId &&
        (x.checkoutSession === sub.checkoutId || x.checkoutId === sub.checkoutId);
      const byRef = x.externalReference === ws.id;
      const byId = sub.subscriptionId && x.id === sub.subscriptionId;
      const byCustomer = x.customer && customerIds.has(x.customer) &&
        (!sub.subscriptionId || x.id === sub.subscriptionId);
      if (byCheckout || byRef || byId || byCustomer) { matchedSub = x; break; }
    }
    if (matchedSub) {
      sub.subscriptionId = matchedSub.id;
      if (matchedSub.customer) { sub.customerId = matchedSub.customer; customerIds.add(matchedSub.customer); }
      if (matchedSub.nextDueDate) sub.nextDueDate = matchedSub.nextDueDate;
      notes.push('assinatura localizada no Asaas (' + (matchedSub.status || 'sem status') + ')');
      // Assinatura nascida do nosso checkout só existe após o pagamento.
      if (sub.checkoutId && matchedSub.checkoutSession === sub.checkoutId) {
        sub.checkoutPaidAt = sub.checkoutPaidAt || now();
        activateWorkspaceBilling(ws, sub, 'assinatura do checkout localizada');
      }
    }
    // Pagamentos: por assinatura, por clientes candidatos, externalReference
    // e recentes casando checkoutSession/assinatura/cliente.
    const payments = new Map();
    const collect = (list) => {
      for (const pay of list || []) if (pay && pay.id) payments.set(pay.id, pay);
    };
    if (sub.subscriptionId) {
      const r = await asaasFetch(`/subscriptions/${encodeURIComponent(sub.subscriptionId)}/payments`);
      if (r.ok) collect(r.data.data); else errors.push('faturas da assinatura HTTP ' + r.status);
    }
    for (const cid of customerIds) {
      const r = await asaasFetch(`/payments?customer=${encodeURIComponent(cid)}&limit=20`);
      if (r.ok) collect(r.data.data);
    }
    {
      const r = await asaasFetch(`/payments?externalReference=${encodeURIComponent(ws.id)}&limit=20`);
      if (r.ok) collect(r.data.data);
      const recent = await asaasFetch('/payments?limit=100');
      if (recent.ok) collect(recent.data.data);
    }
    let paidFound = false;
    // Pendentes primeiro, pagos por último: o status final da última
    // fatura nunca volta para "aguardando" depois de um pagamento pago.
    const orderedPayments = [...payments.values()].sort((a, b) =>
      (paidStatuses.includes(a.status) ? 1 : 0) - (paidStatuses.includes(b.status) ? 1 : 0));
    for (const payment of orderedPayments) {
      const relevant =
        payment.externalReference === ws.id ||
        (sub.checkoutId && payment.checkoutSession === sub.checkoutId) ||
        (sub.subscriptionId && payment.subscription === sub.subscriptionId) ||
        (payment.customer && customerIds.has(payment.customer) &&
          (!payment.subscription || !sub.subscriptionId ||
            payment.subscription === sub.subscriptionId));
      if (!relevant) continue;
      if (payment.subscription && !sub.subscriptionId) sub.subscriptionId = payment.subscription;
      if (payment.customer && !sub.customerId) sub.customerId = payment.customer;
      upsertPaymentRecord(ws.id, payment, 'SYNC');
      applyPaymentStatus(ws, payment, '');
      updated += 1;
      if (paidStatuses.includes(payment.status)) paidFound = true;
    }
    if (paidFound) {
      activateWorkspaceBilling(ws, sub, 'pagamento confirmado na sincronização');
      notes.push('pagamento confirmado localizado');
    }
    if (sub.checkoutPaidAt && sub.status !== 'active') {
      activateWorkspaceBilling(ws, sub, 'checkout pago');
    }
    if (sub.status === 'active') {
      ws.active = true; ws.pendingPayment = false;
      // Assinatura ativa + fatura local pendente = inconsistência do caso
      // do print: reconcilia com a evidência já localizada nesta sync.
      if (paidFound || sub.checkoutPaidAt) {
        reconcilePaidInvoice(ws, sub, {
          status: 'CONFIRMED', value: sub.value,
          billingType: sub.paymentMethod || '',
          paidAt: sub.checkoutPaidAt || sub.lastPaidAt || now(),
          source: 'sincronizacao', event: 'SYNC',
        });
      }
      refreshLastPaymentStatus(ws, sub);
    }
  } catch (err) {
    errors.push(String(err.message || err).slice(0, 160));
    console.error(`[asaas] sync workspace=${ws.slug}:`, err.message);
  }
  sub.updatedAt = now();
  sub.lastSyncAt = now();
  const isActive = sub.status === 'active' && ws.active;
  sub.lastSyncResult = isActive
    ? 'Aprovado/ativo — pagamento confirmado no Asaas.'
    : 'Ainda sem pagamento confirmado localizado' +
      (notes.length ? ' (' + notes.join('; ') + ')' : '') + '.';
  sub.lastSyncError = (!isActive && errors.length) ? errors.join('; ') : '';
  return { updated, activated: !wasActive && isActive ? 1 : 0,
    workspaceId: ws.id, workspaceName: ws.name, status: sub.status,
    workspaceActive: Boolean(ws.active), message: sub.lastSyncResult,
    error: sub.lastSyncError };
}
async function syncBillingSubscriptions(reason, force, onlyWorkspaceId) {
  const b = billingSettings();
  if (!b.apiKey) return { updated: 0, activated: 0, skipped: true, details: [],
    message: 'Configure a chave do Asaas no Financeiro primeiro.' };
  if (billingSyncRunning) return { updated: 0, activated: 0, skipped: true, details: [],
    message: 'Já existe uma verificação em andamento; aguarde alguns segundos.' };
  const nowMs = Date.now();
  if (!force && !onlyWorkspaceId && nowMs - billingSyncLastAt < 2 * 60 * 1000) {
    return { updated: 0, activated: 0, skipped: true, details: [] };
  }
  const pending = (db.subscriptions || []).filter((sub) => {
    if (!sub) return false;
    if (onlyWorkspaceId) return sub.workspaceId === onlyWorkspaceId;
    if (sub.status === 'cancelled') return false;
    if (force) return true;
    const ws = db.workspaces.find((w) => w.id === sub.workspaceId);
    if (sub.status !== 'active' || !ws || !ws.active || ws.pendingPayment) return true;
    // Ativa mas com fatura local pendente (print 20/12): sincroniza as
    // duas juntas até a fatura refletir o pagamento confirmado.
    return (db.payments || []).some((x) => x.workspaceId === sub.workspaceId &&
      !isPaidPaymentStatus(x.status) && x.status !== 'REFUNDED' &&
      x.status !== 'CHARGEBACK_REQUESTED');
  }).slice(0, 50);
  billingSyncRunning = true;
  billingSyncLastAt = nowMs;
  let updated = 0; let activated = 0; const details = [];
  try {
    for (const sub of pending) {
      const ws = db.workspaces.find((w) => w.id === sub.workspaceId);
      if (!ws) continue;
      const r = await syncOneSubscription(sub, ws);
      updated += r.updated; activated += r.activated; details.push(r);
    }
    if (!db.settings) db.settings = {};
    db.settings.billingSync = { at: now(), reason: reason || 'auto',
      checked: details.length, updated, activated,
      environment: b.environment || 'sandbox' };
    saveDb();
    console.log(`[asaas] sync (${reason || 'auto'}) verificadas=${details.length} faturas=${updated} ativadas=${activated}`);
  } finally {
    billingSyncRunning = false;
  }
  return { updated, activated, details };
}

/* Modelos de imagem (criativos): '' = automático = melhor disponível na API
 * do provedor (família Nano Banana no Gemini), com fallback para o padrão
 * conhecido. Só entram nomes que a API listar ou o padrão atual. */
const IMAGE_DEFAULT_MODEL = { gemini: 'gemini-2.5-flash-image', openai: 'gpt-image-1' };
const imageModelsCache = new Map();
function rankImageModel(m) {
  const v = /gemini-(\d+(?:\.\d+)?)/.exec(m);
  const version = v ? parseFloat(v[1]) : 0;
  return version * 10 + (/pro/.test(m) ? 2 : /flash/.test(m) ? 1 : 0);
}
async function listImageModels(provider, apiKey) {
  if (!apiKey || !IMAGE_DEFAULT_MODEL[provider]) return { models: [], source: 'fallback', error: '' };
  const cacheKey = provider + ':' + crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
  const cached = imageModelsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 3600 * 1000) return cached.result;
  let models = []; let error = '';
  try {
    if (provider === 'gemini') {
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
        headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(15000) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      models = (d.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter((m) => /image/.test(m) && !/embedding/.test(m));
    } else {
      const r = await fetch(`${OPENAI_API_BASE}/v1/models`, {
        headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      models = (d.data || []).map((m) => m.id).filter((m) => /image/.test(m || ''));
    }
  } catch (err) {
    error = 'Não consegui buscar a lista no provedor (' + err.message + '); usando o padrão conhecido.';
    console.log('[criativo] lista de modelos de imagem ' + provider + ': ' + err.message);
  }
  models = [...new Set(models)].sort((a, b) => rankImageModel(b) - rankImageModel(a) || a.localeCompare(b)).slice(0, 30);
  const result = { models, source: models.length ? 'api' : 'fallback', error };
  imageModelsCache.set(cacheKey, { at: Date.now(), result });
  return result;
}
function creativeAiSettings() {
  if (!db.settings.creativeAi) db.settings.creativeAi = { provider: 'gemini', apiKey: '', model: '', useAgentToken: true };
  return db.settings.creativeAi;
}
function resolveCreativeKey(workspace) {
  const c = creativeAiSettings();
  const ownAi = getIntegrations(workspace).ai;
  const own = ownAi.apiKey
    ? { provider: ownAi.provider || 'openai', apiKey: ownAi.apiKey, model: '', source: 'own' } : null;
  let platform = null;
  if (c.apiKey) {
    platform = { provider: c.provider || 'gemini', apiKey: c.apiKey, model: c.model || '', source: 'platform' };
  } else if (c.useAgentToken) {
    const techne = db.workspaces.find((w) => w.id === TECHNE_WORKSPACE_ID);
    if (techne && techne.id !== workspace.id) {
      const tai = getIntegrations(techne).ai;
      if (tai.apiKey) platform = { provider: tai.provider || 'openai', apiKey: tai.apiKey, model: '', source: 'platform' };
    } else if (workspace.id === TECHNE_WORKSPACE_ID && own) {
      platform = { ...own, source: 'platform' };
    }
  }
  const allowance = planAiAllowance(workspace);
  if (platform && allowance.included) {
    if (!usageLimitHit(workspace, 'images', 'platform')) return platform;
    if (own) return own; // limite da integrada acabou: segue na chave do cliente
    return { ...platform, limitExceeded: true };
  }
  if (own) return own;
  if (platform && !allowance.included) return { blockedByPlan: true, source: 'none' };
  return null;
}
function aiPostsAllowed(user, workspace) {
  if (user.role === 'admin') return true;
  const b = billingSettings();
  const sub = workspaceSubscription(workspace);
  if (!sub || (sub.status !== 'active' && automationsBlocked(workspace))) return false;
  if (sub.status !== 'active' && workspaceBlockInfo(workspace)) return false;
  const plan = workspacePlan(workspace);
  if (plan) {
    // Plano com IA integrada, ou qualquer plano com a chave própria do cliente.
    return Boolean(plan.aiPosts || plan.aiIncluded || getIntegrations(workspace).ai.apiKey);
  }
  if (sub.planName && sub.planName === b.planName) return Boolean(b.baseAiPosts);
  const legacy = (Array.isArray(b.plans) ? b.plans : []).find((p) => p.name === sub.planName);
  return Boolean(legacy && legacy.aiPosts);
}
async function generateCreativeImage(workspace, prompt) {
  const cfg = resolveCreativeKey(workspace);
  if (!cfg || cfg.blockedByPlan) {
    throw new Error('Seu plano usa a sua própria chave de IA. Cadastre em Integrações → Agente de IA ou faça upgrade para o plano IA em Minha assinatura.');
  }
  if (cfg.limitExceeded) {
    notifyAiLimit(workspace, 'images');
    throw new Error('Limite mensal de imagens da IA integrada atingido. Faça upgrade em Minha assinatura ou cadastre sua própria chave de IA em Integrações.');
  }
  const fullPrompt = 'Crie um criativo quadrado para post de Instagram, profissional e chamativo, ' +
    'sem texto pequeno ilegível. Negócio: ' + workspace.name + '. Pedido: ' + prompt;
  if (cfg.provider === 'openai') {
    const res = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify({ model: cfg.model || IMAGE_DEFAULT_MODEL.openai, prompt: fullPrompt, size: '1024x1024' }),
      signal: AbortSignal.timeout(120000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.data || !data.data[0] || !data.data[0].b64_json) {
      throw new Error('A OpenAI não gerou a imagem (HTTP ' + res.status + '). Confira o token/modelo.');
    }
    recordUsage(workspace, 'ai_image', { provider: 'openai', model: cfg.model || IMAGE_DEFAULT_MODEL.openai, source: cfg.source });
    return Buffer.from(data.data[0].b64_json, 'base64');
  }
  if (cfg.provider === 'gemini') {
    const discovered = cfg.model ? [] : (await listImageModels('gemini', cfg.apiKey)).models;
    const chain = [...new Set([cfg.model, ...discovered, IMAGE_DEFAULT_MODEL.gemini].filter(Boolean))];
    let lastStatus = 0;
    for (const model of chain) {
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' +
        encodeURIComponent(model) + ':generateContent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
        body: JSON.stringify({ contents: [{ parts: [{ text: fullPrompt }] }] }),
        signal: AbortSignal.timeout(120000),
      });
      const data = await res.json().catch(() => ({}));
      const parts = data.candidates && data.candidates[0] && data.candidates[0].content &&
        data.candidates[0].content.parts;
      const img = Array.isArray(parts) ? parts.find((p) => p.inlineData && p.inlineData.data) : null;
      if (res.ok && img) {
        const um = data.usageMetadata || {};
        recordUsage(workspace, 'ai_image', { provider: 'gemini', model, source: cfg.source,
          inputTokens: um.promptTokenCount, outputTokens: um.candidatesTokenCount, totalTokens: um.totalTokenCount });
        return Buffer.from(img.inlineData.data, 'base64');
      }
      lastStatus = res.status;
      console.log('[criativo] imagem gemini ' + model + ': HTTP ' + res.status);
      if (res.status !== 404 && res.status !== 400) break;
    }
    throw new Error('O Gemini não gerou a imagem (HTTP ' + lastStatus + '). Confira o token/modelo.');
  }
  throw new Error('O Claude não gera imagens. Para criativos, use Gemini ou OpenAI no token do admin.');
}
async function generateCaption(workspace, prompt, dayIndex) {
  const cfg = resolveCreativeKey(workspace);
  if (!cfg || cfg.blockedByPlan || cfg.limitExceeded) return '';
  if (usageLimitHit(workspace, 'tokens', cfg.source)) { notifyAiLimit(workspace, 'tokens'); return ''; }
  const ask = 'Escreva uma legenda curta e vendedora para Instagram (português, com emojis moderados e ' +
    '3 a 5 hashtags) para a empresa ' + workspace.name + ', sobre: ' + prompt +
    (dayIndex ? ' (variação do dia ' + (dayIndex + 1) + ', diferente das anteriores)' : '') +
    '. Responda só com a legenda.';
  try {
    if (cfg.provider === 'gemini') {
      for (const model of ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash']) {
        try {
          const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
            body: JSON.stringify({ contents: [{ parts: [{ text: ask }] }] }),
            signal: AbortSignal.timeout(30000) });
          const data = await res.json().catch(() => ({}));
          const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
          const text = Array.isArray(parts) ? parts.map((p) => p.text || '').join('').trim() : '';
          if (text) { const um = data.usageMetadata || {};
            recordUsage(workspace, 'ai_caption', { provider: 'gemini', model, source: cfg.source,
              inputTokens: um.promptTokenCount, outputTokens: um.candidatesTokenCount, totalTokens: um.totalTokenCount });
            return text.slice(0, 2200); }
          console.log('[criativo] legenda gemini ' + model + ': HTTP ' + res.status);
        } catch (err) { console.log('[criativo] legenda gemini ' + model + ': ' + err.message); }
      }
      return '';
    }
    if (cfg.provider === 'claude') {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 400,
          messages: [{ role: 'user', content: ask }] }),
        signal: AbortSignal.timeout(30000) });
      const data = await res.json().catch(() => ({}));
      return Array.isArray(data.content) ? data.content.map((c) => c.text || '').join('').trim().slice(0, 2200) : '';
    }
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: ask }], max_tokens: 400 }),
      signal: AbortSignal.timeout(30000) });
    const data = await res.json().catch(() => ({}));
    return data.choices && data.choices[0] ? String(data.choices[0].message.content || '').trim().slice(0, 2200) : '';
  } catch { return ''; }
}
function fallbackCaption(workspace, prompt) {
  const tag = workspace.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 ]/g, '').trim().split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
  return '✨ ' + prompt.charAt(0).toUpperCase() + prompt.slice(1) + '\n\n' +
    'Aqui na ' + workspace.name + ' a gente capricha para você! 😍\n' +
    'Chama no direct e garante o seu. 👇\n\n' +
    '#' + tag + ' #Novidade #VemPraCa';
}
async function saveCreativeMedia(req, user, workspace, buffer) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const tmpPath = path.join(MEDIA_DIR, '.creative-' + crypto.randomBytes(12).toString('hex') + '.png');
  await fs.promises.writeFile(tmpPath, buffer);
  const optimized = await compressMediaFile(tmpPath,
    { kind: 'image', ext: '.png', contentType: MEDIA_CONTENT_TYPES.png }, buffer.length);
  const thumbName = await makeThumb(optimized.path, 'image');
  const fileName = crypto.randomBytes(24).toString('hex') + optimized.ext;
  await fs.promises.rename(optimized.path, path.join(MEDIA_DIR, fileName));
  if (optimized.path !== tmpPath) await fs.promises.unlink(tmpPath).catch(() => {});
  if (!Array.isArray(db.media)) db.media = [];
  db.media.unshift({ id: uid('media'), workspaceId: workspace.id, fileName, kind: 'image',
    contentType: optimized.contentType, size: optimized.size, originalSize: buffer.length,
    compressed: optimized.compressed, thumbFileName: thumbName || '',
    createdAt: now(), createdBy: user.id, aiGenerated: true });
  return publicBaseUrl(req) + '/media/' + fileName;
}

async function handleWhatsAppWebhook(payload) {
  try {
    for (const entry of payload.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        const phoneNumberId = value.metadata && value.metadata.phone_number_id;
        for (const msg of value.messages || []) {
          if (msg.type !== 'text' || !msg.text || !msg.text.body) continue;
          let found = null;
          for (const ws of db.workspaces) {
            const number = allWhatsAppNumbers(ws).find((n) => n.phoneNumberId === phoneNumberId);
            if (number) { found = { ws, number }; break; }
          }
          if (!found) { console.log('[whatsapp] numero nao cadastrado: ' + phoneNumberId); continue; }
          recordUsage(found.ws, 'whatsapp_received', { provider: 'whatsapp' });
          pruneConversations();
          const contactName = (value.contacts && value.contacts[0] && value.contacts[0].profile && value.contacts[0].profile.name) || '';
          const { conversation: conv, replies } = await handleUserMessage(found.ws, {
            userId: msg.from, username: contactName, channel: 'whatsapp', triggerType: 'direct',
            text: msg.text.body, accountKey: accountKeyOf('whatsapp', phoneNumberId),
          });
          if (!isOptOutText(msg.text.body)) captureLeadFromConversation(found.ws, conv, msg.text.body);
          saveDb();
          for (const reply of replies) {
            const ok = await sendWhatsAppFromNumber(found.number, msg.from, reply.text, found.ws);
            console.log('[whatsapp] resposta workspace=' + found.ws.slug + ' numero=' + phoneNumberId + ': ' + (ok ? 'ok' : 'erro'));
          }
        }
      }
    }
  } catch (err) { console.error('[whatsapp] webhook:', err.message); }
}
async function handleMessengerWebhook(payload) {
  try {
    for (const entry of payload.entry || []) {
      for (const event of entry.messaging || []) {
        const text = event.message && event.message.text;
        const senderId = event.sender && event.sender.id;
        if (!text || !senderId || (event.message && event.message.is_echo)) continue;
        const pageId = entry.id || (event.recipient && event.recipient.id);
        const ws = db.workspaces.find((w) => {
          const pages = facebookPagesOf(w).filter((pg) => !pg.paused);
          return pageId ? pages.some((pg) => String(pg.id) === String(pageId))
            : Boolean(w.instagram && w.instagram.accessToken);
        });
        const messengerPage = ws ? facebookPagesOf(ws).find((pg) => String(pg.id) === String(pageId) && !pg.paused) : null;
        if (!ws) continue;
        const { conversation: conv, replies } = await handleUserMessage(ws, {
          userId: senderId, username: '', channel: 'messenger', triggerType: 'direct', text,
          accountKey: accountKeyOf('messenger', pageId || (messengerPage && messengerPage.id) || ''),
        });
        if (!isOptOutText(text)) captureLeadFromConversation(ws, conv, text);
        saveDb();
        const token = (messengerPage && messengerPage.accessToken) ||
          (ws.instagram && ws.instagram.accessToken);
        for (const reply of replies) {
          if (!token) break;
          const res = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ recipient: { id: senderId }, message: { text: reply.text.slice(0, 1000) } }),
            signal: AbortSignal.timeout(15000),
          });
          console.log('[messenger] resposta workspace=' + ws.slug + ' pagina=' + (pageId || '?') + ': HTTP ' + res.status);
        }
      }
    }
  } catch (err) { console.error('[messenger] webhook:', err.message); }
}


/* ===== Prospecção com IA: encontrar empresas, validar e abordar ===== */
const PROSPECT_STATUSES = ['encontrada', 'importada', 'abordada', 'respondeu', 'interessada', 'descartada', 'bloqueada'];
function prospectList(workspace) {
  if (!Array.isArray(db.prospects)) db.prospects = [];
  return db.prospects.filter((p) => p.workspaceId === workspace.id);
}
function normalizePhoneBR(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('55') && d.length > 11) d = d.slice(2);
  if (d.length === 10 && /^[1-9][0-9][6-9]/.test(d)) d = d.slice(0, 2) + '9' + d.slice(2);
  const valid = /^[1-9][0-9]9[0-9]{8}$/.test(d) || /^[1-9][0-9][2-5][0-9]{7}$/.test(d);
  const mobile = /^[1-9][0-9]9[0-9]{8}$/.test(d);
  return { phone: valid ? d : d, valid, mobile, whatsappLikely: mobile };
}
function prospectScore(p) {
  let s = 0;
  if (p.name) s += 20;
  if (p.phoneValid) s += 25;
  if (p.whatsappLikely) s += 15;
  if (p.emailValid) s += 20;
  if (p.website) s += 10;
  if (p.city) s += 5;
  if (p.segment) s += 5;
  return Math.min(100, s);
}
function enrichProspect(workspace, raw) {
  const ph = normalizePhoneBR(raw.phone || raw.whatsapp || '');
  const email = cleanEmail(raw.email || '');
  const website = String(raw.website || raw.site || '').trim().slice(0, 500);
  let domain = '';
  try { if (website) domain = new URL(website.startsWith('http') ? website : 'https://' + website).hostname.replace(/^www\./, ''); } catch { /* site inválido */ }
  const p = {
    id: uid('prospect'), workspaceId: workspace.id,
    name: String(raw.name || raw.empresa || '').trim().slice(0, 160),
    segment: String(raw.segment || raw.segmento || '').trim().slice(0, 120),
    city: String(raw.city || raw.cidade || '').trim().slice(0, 120),
    region: String(raw.region || raw.regiao || '').trim().slice(0, 120),
    size: String(raw.size || raw.porte || '').trim().slice(0, 60),
    address: String(raw.address || '').trim().slice(0, 300),
    phone: ph.phone, phoneValid: ph.valid, whatsappLikely: ph.whatsappLikely,
    email, emailValid: Boolean(email && isEmail(email)),
    website, domain,
    social: String(raw.social || raw.redes || '').trim().slice(0, 300),
    rating: Number(raw.rating) || null, reviews: Number(raw.reviews) || null,
    placeId: String(raw.placeId || '').slice(0, 200),
    source: String(raw.source || 'importacao').slice(0, 60),
    sourceDetail: String(raw.sourceDetail || '').slice(0, 200),
    status: 'encontrada', contactId: '', leadId: '', broadcastId: '',
    createdAt: now(), updatedAt: now(),
  };
  p.score = prospectScore(p);
  if (isOptedOut(workspace.id, { phone: p.phone, email: p.email })) p.status = 'bloqueada';
  return p;
}
function prospectKey(p) {
  if (p.placeId) return 'place:' + p.placeId;
  if (p.phone && p.phoneValid) return 'phone:' + phoneKey(p.phone);
  if (p.email) return 'email:' + p.email;
  return 'name:' + normalize(p.name) + '|' + normalize(p.city);
}
function prospectSearchList(workspace) {
  if (!Array.isArray(db.prospectSearches)) db.prospectSearches = [];
  return db.prospectSearches.filter((x) => x.workspaceId === workspace.id);
}
function publicProspectSearch(workspace, search) {
  const list = prospectList(workspace).filter((p) => (search.prospectIds || []).includes(p.id) ||
    (Array.isArray(p.searchIds) && p.searchIds.includes(search.id)));
  const count = (statuses) => list.filter((p) => statuses.includes(p.status)).length;
  return { ...search, prospectIds: list.map((p) => p.id), found: list.length,
    imported: count(['importada', 'abordada', 'respondeu', 'interessada']),
    approached: count(['abordada', 'respondeu', 'interessada']),
    replied: count(['respondeu', 'interessada']) };
}
function createProspectSearch(workspace, profile, source) {
  if (!Array.isArray(db.prospectSearches)) db.prospectSearches = [];
  const date = new Date().toLocaleDateString('pt-BR');
  const name = [profile.segment, profile.region ? 'em ' + profile.region : '', '·', date]
    .filter(Boolean).join(' ').slice(0, 140);
  const search = { id: uid('psearch'), workspaceId: workspace.id, name,
    segment: profile.segment || '', region: profile.region || '', size: profile.size || '',
    limit: Number(profile.limit) || 20, source: source || 'google-places',
    prospectIds: [], runs: 1, createdAt: now(), updatedAt: now(), lastRunAt: now() };
  db.prospectSearches.unshift(search);
  return search;
}
function storeProspects(workspace, raws, searchId) {
  if (!Array.isArray(db.prospects)) db.prospects = [];
  const existing = new Map(prospectList(workspace).map((p) => [prospectKey(p), p]));
  const contactPhones = new Set((db.contacts || []).filter((c) => c.workspaceId === workspace.id && c.phone).map((c) => phoneKey(c.phone)));
  const contactEmails = new Set((db.contacts || []).filter((c) => c.workspaceId === workspace.id && c.email).map((c) => cleanEmail(c.email)));
  let added = 0; let updated = 0; let skipped = 0; const items = [];
  for (const raw of raws) {
    const p = enrichProspect(workspace, raw);
    if (!p.name && !p.phone && !p.email) { skipped += 1; continue; }
    const key = prospectKey(p);
    const old = existing.get(key);
    p.alreadyContact = Boolean((p.phone && contactPhones.has(phoneKey(p.phone))) || (p.email && contactEmails.has(p.email)));
    if (old) {
      for (const f of ['name', 'segment', 'city', 'region', 'size', 'address', 'phone', 'email', 'website', 'domain', 'social']) {
        if (!old[f] && p[f]) old[f] = p[f];
      }
      old.phoneValid = old.phoneValid || p.phoneValid;
      old.whatsappLikely = old.whatsappLikely || p.whatsappLikely;
      old.emailValid = old.emailValid || p.emailValid;
      old.alreadyContact = p.alreadyContact;
      if (p.status === 'bloqueada') old.status = 'bloqueada';
      old.score = prospectScore(old); old.updatedAt = now();
      if (searchId) { old.searchIds = [...new Set([...(old.searchIds || []), searchId])]; }
      updated += 1; items.push(old);
    } else {
      if (searchId) p.searchIds = [searchId];
      db.prospects.unshift(p); existing.set(key, p); added += 1; items.push(p);
    }
  }
  return { added, updated, skipped, items };
}
function parseProspectsCsv(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const sep = lines[0].includes(';') ? ';' : ',';
  const header = lines[0].toLowerCase();
  const hasHeader = /nome|empresa|telefone|whatsapp|phone|email|e-mail|cidade|segmento/.test(header);
  const cols = hasHeader ? header.split(sep).map((c) => c.trim()) : ['empresa', 'telefone', 'email', 'cidade', 'segmento'];
  const idx = (names) => cols.findIndex((c) => names.some((n) => c.includes(n)));
  const map = { name: idx(['empresa', 'nome', 'name']), phone: idx(['whatsapp', 'telefone', 'phone', 'celular']),
    email: idx(['email', 'e-mail']), city: idx(['cidade', 'city']), segment: idx(['segmento', 'ramo']),
    website: idx(['site', 'website', 'url']), social: idx(['rede', 'instagram', 'social']) };
  return lines.slice(hasHeader ? 1 : 0).map((line) => {
    const parts = line.split(sep).map((x) => x.trim().replace(/^"|"$/g, ''));
    const get = (k) => (map[k] >= 0 ? parts[map[k]] || '' : '');
    return { name: get('name'), phone: get('phone'), email: get('email'), city: get('city'),
      segment: get('segment'), website: get('website'), social: get('social'), source: 'lista-importada' };
  }).filter((x) => x.name || x.phone || x.email);
}
async function googlePlacesSearch(workspace, { segment, region, size, limit }) {
  const key = (getIntegrations(workspace).googlePlaces || {}).apiKey || '';
  if (!key) return { needsKey: true };
  const query = [segment, region].filter(Boolean).join(' em ');
  const wanted = Math.max(1, Math.min(60, Number(limit) || 20));
  const places = [];
  let pageToken = '';
  while (places.length < wanted) {
    const url = (process.env.GOOGLE_PLACES_API_BASE || 'https://maps.googleapis.com/maps/api/place') + '/textsearch/json?query=' +
      encodeURIComponent(query) + '&language=pt-BR&region=br&key=' + encodeURIComponent(key) +
      (pageToken ? '&pagetoken=' + encodeURIComponent(pageToken) : '');
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const data = await res.json().catch(() => ({}));
    if (data.status === 'REQUEST_DENIED' || data.status === 'INVALID_REQUEST') {
      throw new Error('O Google recusou a busca. Confira se a chave está correta e se a Places API está ativada no projeto. Detalhe: ' + (data.error_message || data.status));
    }
    if (data.status === 'OVER_QUERY_LIMIT') throw new Error('Limite de buscas do Google atingido por agora. Tente mais tarde ou confira a cota do projeto.');
    for (const r of data.results || []) places.push(r);
    pageToken = data.next_page_token || '';
    if (!pageToken || !(data.results || []).length) break;
    await new Promise((r) => setTimeout(r, 2100));
  }
  const raws = [];
  for (const r of places.slice(0, wanted)) {
    let detail = {};
    try {
      const dres = await fetch((process.env.GOOGLE_PLACES_API_BASE || 'https://maps.googleapis.com/maps/api/place') + '/details/json?place_id=' +
        encodeURIComponent(r.place_id) +
        '&fields=name,formatted_phone_number,international_phone_number,website,url,formatted_address,types,rating,user_ratings_total,business_status&language=pt-BR&key=' +
        encodeURIComponent(key), { signal: AbortSignal.timeout(20000) });
      const ddata = await dres.json().catch(() => ({}));
      detail = ddata.result || {};
    } catch { /* mantém dados da busca */ }
    const address = detail.formatted_address || r.formatted_address || '';
    raws.push({
      name: detail.name || r.name, segment, region, size,
      city: region, address,
      phone: detail.international_phone_number || detail.formatted_phone_number || '',
      website: detail.website || '', social: detail.url || '',
      rating: detail.rating || r.rating, reviews: detail.user_ratings_total || r.user_ratings_total,
      placeId: r.place_id, source: 'google-places', sourceDetail: query,
    });
  }
  return { raws };
}
function importProspectsToContacts(workspace, prospects, tag) {
  if (!Array.isArray(db.contacts)) db.contacts = [];
  if (!Array.isArray(db.leads)) db.leads = [];
  let contacts = 0; let leads = 0;
  for (const p of prospects) {
    if (p.status === 'bloqueada' || p.status === 'descartada') continue;
    let contact = findContact(workspace.id, { phone: p.phone, email: p.email });
    const tags = [...new Set(['prospeccao', tag].filter(Boolean))];
    if (!contact) {
      contact = { id: uid('contact'), workspaceId: workspace.id, name: p.name, company: p.name,
        phone: p.phoneValid ? p.phone : '', email: p.emailValid ? p.email : '', tags,
        optIn: true, source: 'prospeccao', consentStatus: 'interesse-legitimo-prospeccao',
        consentAt: now(), createdAt: now() };
      db.contacts.unshift(contact); contacts += 1;
    } else {
      contact.company = contact.company || p.name;
      contact.tags = [...new Set((contact.tags || []).concat(tags))];
    }
    p.contactId = contact.id;
    let lead = db.leads.find((l) => l.workspaceId === workspace.id && l.prospectId === p.id);
    if (!lead) {
      lead = { id: uid('lead'), workspaceId: workspace.id, conversationId: '', prospectId: p.id,
        username: '', channel: 'prospeccao', nome: p.name, whatsapp: p.phoneValid ? p.phone : '',
        email: p.emailValid ? p.email : '', interesse: 'Prospecção: ' + (p.segment || 'empresa encontrada'),
        data: { empresa: p.name, cidade: p.city, segmento: p.segment, site: p.website },
        origin: 'Prospecção com IA', tags, stage: 'novo', notes: '', consentStatus: 'interesse-legitimo-prospeccao',
        createdAt: now(), updatedAt: now() };
      db.leads.unshift(lead); leads += 1;
    }
    lead.tags = [...new Set((lead.tags || []).concat(tags))];
    p.leadId = lead.id;
    if (['encontrada'].includes(p.status)) p.status = 'importada';
    p.updatedAt = now();
  }
  return { contacts, leads };
}
function markProspectReply(workspace, conv) {
  if (!conv || conv.channel === 'simulador' || !Array.isArray(db.prospects)) return;
  const d = (conv.state && conv.state.data) || {};
  const phone = conv.channel === 'whatsapp' ? conv.userId : d.whatsapp;
  const email = d.email;
  if (!phone && !email) return;
  for (const p of db.prospects) {
    if (p.workspaceId !== workspace.id) continue;
    const match = (phone && p.phone && phoneKey(p.phone) === phoneKey(phone)) ||
      (email && p.email && cleanEmail(p.email) === cleanEmail(email));
    if (match && ['abordada', 'importada'].includes(p.status)) {
      p.status = 'respondeu'; p.repliedAt = now(); p.updatedAt = now();
      const lead = (db.leads || []).find((l) => l.id === p.leadId);
      if (lead && lead.stage === 'novo') { lead.stage = 'atendimento'; lead.updatedAt = now(); }
      recordEvent(workspace.id, 'prospect_reply', '🎯 Empresa prospectada respondeu',
        p.name + ' respondeu. O vendedor já pode conversar com quem demonstrou interesse.',
        conv.channel, { section: 'prospecting', leadId: p.leadId || '' });
    }
  }
}
async function aiText(workspace, system, userText) {
  const resolved = resolveAiWithSource(workspace);
  const ai = resolved.ai;
  if (!ai.apiKey) return null;
  if (usageLimitHit(workspace, 'tokens', resolved.source)) { notifyAiLimit(workspace, 'tokens'); return null; }
  const provider = ai.provider || 'openai';
  try {
    if (provider === 'gemini') {
      const model = effectiveAiModel('gemini', ai.model);
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': ai.apiKey },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: userText }] }],
          generationConfig: { maxOutputTokens: 300, temperature: 0.7 } }),
        signal: AbortSignal.timeout(25000) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return null;
      const um = data.usageMetadata || {};
      recordUsage(workspace, 'ai_text', { provider, model, source: resolved.source,
        inputTokens: um.promptTokenCount, outputTokens: um.candidatesTokenCount, totalTokens: um.totalTokenCount });
      const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      return Array.isArray(parts) ? parts.map((x) => x.text || '').join('').trim() : null;
    }
    if (provider === 'claude') {
      const model = effectiveAiModel('claude', ai.model);
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': ai.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 300, temperature: 0.7, system,
          messages: [{ role: 'user', content: userText }] }),
        signal: AbortSignal.timeout(25000) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return null;
      recordUsage(workspace, 'ai_text', { provider, model, source: resolved.source,
        inputTokens: data.usage && data.usage.input_tokens, outputTokens: data.usage && data.usage.output_tokens });
      return Array.isArray(data.content) ? data.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim() : null;
    }
    const model = effectiveAiModel('openai', ai.model);
    const res = await fetch(OPENAI_API_BASE + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ai.apiKey },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: userText }],
        max_tokens: 300, temperature: 0.7 }),
      signal: AbortSignal.timeout(25000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return null;
    recordUsage(workspace, 'ai_text', { provider, model, source: resolved.source,
      inputTokens: data.usage && data.usage.prompt_tokens, outputTokens: data.usage && data.usage.completion_tokens,
      totalTokens: data.usage && data.usage.total_tokens });
    return data.choices && data.choices[0] ? String(data.choices[0].message.content || '').trim() : null;
  } catch { return null; }
}
function prospectCounters(workspace) {
  const list = prospectList(workspace);
  const by = {};
  for (const s of PROSPECT_STATUSES) by[s] = list.filter((p) => p.status === s).length;
  return { total: list.length, byStatus: by,
    abordados: by.abordada + by.respondeu + by.interessada,
    responderam: by.respondeu + by.interessada };
}

function parseContactsCsv(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const sep = lines[0].includes(';') ? ';' : ',';
  const header = lines[0].toLowerCase();
  const hasHeader = /nome|name|telefone|whatsapp|phone|email|e-mail/.test(header);
  const cols = hasHeader ? header.split(sep).map((c) => c.trim()) : ['nome', 'whatsapp', 'email', 'tags'];
  const idx = (names) => cols.findIndex((c) => names.some((n) => c.includes(n)));
  const iName = idx(['nome', 'name']);
  const iPhone = idx(['whatsapp', 'telefone', 'phone', 'celular']);
  const iEmail = idx(['email', 'e-mail']);
  const iTags = idx(['tag']);
  const out = [];
  for (const line of lines.slice(hasHeader ? 1 : 0)) {
    const parts = line.split(sep).map((p) => p.trim().replace(/^"|"$/g, ''));
    const phone = String(iPhone >= 0 ? parts[iPhone] : '').replace(/\D/g, '');
    const email = iEmail >= 0 ? String(parts[iEmail] || '').toLowerCase() : '';
    if (!phone && !email) continue;
    out.push({ name: iName >= 0 ? parts[iName] : '', phone, email,
      tags: iTags >= 0 && parts[iTags] ? parts[iTags].split(/[|/]/).map((t) => t.trim()).filter(Boolean) : [] });
  }
  return out;
}
function contactTagStats(workspace) {
  const list = (db.contacts || []).filter((c) => c.workspaceId === workspace.id);
  const map = new Map();
  for (const c of list) {
    const eligible = c.optIn !== false && !isOptedOut(workspace.id, c);
    const wa = eligible && String(c.phone || '').replace(/\D/g, '').length >= 10;
    const ig = eligible && !!c.instagramId;
    for (const t of c.tags || []) {
      if (!map.has(t)) map.set(t, { tag: t, total: 0, whatsapp: 0, instagram: 0, eligible: 0 });
      const st = map.get(t); st.total += 1;
      if (eligible) st.eligible += 1;
      if (wa) st.whatsapp += 1;
      if (ig) st.instagram += 1;
    }
  }
  return [...map.values()].sort((a, b) => b.total - a.total || a.tag.localeCompare(b.tag));
}
function broadcastTargets(workspace, channel, tags) {
  let targets = (db.contacts || []).filter((c) => c.workspaceId === workspace.id &&
    c.optIn !== false && !isOptedOut(workspace.id, c));
  const wanted = (tags || []).filter(Boolean);
  if (wanted.length) targets = targets.filter((c) => (c.tags || []).some((t) => wanted.includes(t)));
  if (channel === 'whatsapp') targets = targets.filter((c) => String(c.phone || '').replace(/\D/g, '').length >= 10);
  if (channel === 'instagram') targets = targets.filter((c) => c.instagramId);
  return targets;
}
async function sendBroadcast(bc) {
  const workspace = db.workspaces.find((w) => w.id === bc.workspaceId);
  if (!workspace) { bc.status = 'erro'; bc.error = 'Workspace não encontrado.'; return; }
  const block = workspaceBlockInfo(workspace);
  if (block) { bc.status = 'erro'; bc.error = block.message; saveDb(); return; }
  bc.status = 'enviando';
  saveDb();
  const bcTags = Array.isArray(bc.tags) && bc.tags.length ? bc.tags : (bc.tag ? [bc.tag] : []);
  let targets = broadcastTargets(workspace, bc.channel, bcTags);
  bc.total = targets.length;
  bc.sent = 0; bc.failed = 0;
  const numbers = allWhatsAppNumbers(workspace);
  for (const contact of targets) {
    const text = String(bc.message || '')
      .replace(/\{nome\}/g, (contact.name || '').split(' ')[0] || '')
      .replace(/\{empresa\}/g, contact.company || workspace.name);
    try {
      let ok = false;
      if (bc.channel === 'whatsapp') {
        const number = numbers.find((n) => n.id === bc.whatsappNumberId) || numbers[0];
        if (!number) throw new Error('Nenhum número de WhatsApp cadastrado.');
        let to = contact.phone;
        if (to.length <= 11) to = '55' + to;
        if (bc.templateName) {
          const res = await fetch(`${META_GRAPH_BASE}/${GRAPH_API_VERSION}/${encodeURIComponent(number.phoneNumberId)}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + number.token },
            body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template',
              template: { name: bc.templateName, language: { code: bc.templateLanguage || 'pt_BR' },
                components: [{ type: 'body', parameters: [{ type: 'text', text: (contact.name || '').split(' ')[0] || 'cliente' }] }] } }),
            signal: AbortSignal.timeout(15000) });
          ok = res.ok;
          if (ok) recordUsage(workspace, 'whatsapp_sent', { provider: 'whatsapp' });
        } else {
          ok = await sendWhatsAppFromNumber(number, to, text, workspace);
        }
      } else if (bc.channel === 'instagram') {
        if (!contact.instagramId || !workspace.instagram || !workspace.instagram.accessToken) {
          throw new Error('Contato sem Instagram vinculado.');
        }
        const res = await fetch(`${META_GRAPH_BASE}/${GRAPH_API_VERSION}/${encodeURIComponent(workspace.instagram.accountId)}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json',
            Authorization: 'Bearer ' + workspace.instagram.accessToken },
          body: JSON.stringify({ recipient: { id: String(contact.instagramId).replace(/^ig:/i, '') }, message: { text: text.slice(0, 1000) } }),
          signal: AbortSignal.timeout(15000) });
        ok = res.ok;
      }
      if (ok) bc.sent += 1; else bc.failed += 1;
    } catch { bc.failed += 1; }
    await new Promise((r) => setTimeout(r, 350));
  }
  bc.status = bc.failed && !bc.sent ? 'erro' : 'enviado';
  bc.finishedAt = now();
  if (Array.isArray(bc.prospectIds) && bc.sent > 0 && Array.isArray(db.prospects)) {
    for (const prospect of db.prospects) {
      if (prospect.workspaceId === workspace.id && bc.prospectIds.includes(prospect.id) &&
          ['encontrada', 'importada'].includes(prospect.status)) {
        prospect.status = 'abordada'; prospect.approachedAt = now(); prospect.updatedAt = now();
      }
    }
  }
  audit(null, 'broadcast.sent', 'Disparo "' + bc.name + '": ' + bc.sent + ' enviados, ' + bc.failed + ' falhas.', workspace.id);
  saveDb();
}
async function runBroadcastScheduler() {
  const due = (db.broadcasts || []).filter((b) => b.status === 'agendado' &&
    new Date(b.scheduledAt).getTime() <= Date.now() &&
    !automationsBlocked(db.workspaces.find((w) => w.id === b.workspaceId)));
  for (const bc of due) {
    bc.status = 'enviando';
    saveDb();
    await sendBroadcast(bc);
  }
}

/* ----- LGPD: exportação do workspace e exclusão completa ----- */
const EXPORT_SECRET_KEYS = new Set([...SECRET_KEYS, 'passwordHash', 'salt', 'totp',
  'recoveryHashes', 'tokenHash', 'integrations']);
function stripSecretsDeep(value) {
  if (Array.isArray(value)) return value.map(stripSecretsDeep);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (EXPORT_SECRET_KEYS.has(k)) continue;
    out[k] = stripSecretsDeep(v);
  }
  return out;
}
function workspaceExport(workspace) {
  const id = workspace.id;
  const pick = (arr) => stripSecretsDeep((arr || []).filter((r) => r.workspaceId === id));
  return {
    exportedAt: now(),
    format: 'techne-automacoes-export-v1',
    note: 'Exportação dos dados do workspace (LGPD). Segredos, tokens e senhas não são incluídos.',
    workspace: { id, name: workspace.name, slug: workspace.slug, active: workspace.active,
      createdAt: workspace.createdAt, consent: workspace.consent || null,
      instagram: { status: (workspace.instagram || {}).status || '',
        username: (workspace.instagram || {}).username || '',
        accountId: (workspace.instagram || {}).accountId || '' } },
    users: (db.users || []).filter((u) => u.workspaceId === id).map((u) => ({
      id: u.id, name: u.name, email: u.email, role: u.role,
      clientRole: u.role === 'admin' ? 'admin' : clientRoleOf(u),
      active: u.active !== false, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt,
      consent: u.consent || null })),
    campaigns: pick(db.campaigns),
    leads: pick(db.leads),
    contacts: pick(db.contacts),
    conversations: pick(db.conversations),
    schedules: pick(db.schedules),
    broadcasts: pick(db.broadcasts),
    prospects: pick(db.prospects), prospectSearches: pick(db.prospectSearches),
    products: pick(db.products),
    orders: pick(db.orders),
    subscription: stripSecretsDeep((db.subscriptions || [])
      .find((x) => x.workspaceId === id) || null),
    payments: pick(db.payments),
  };
}
/* Apaga o workspace e todos os dados dele. Auditoria mínima do evento fica
 * (sem conteúdo das conversas), como registro da exclusão. */
function deleteWorkspaceData(workspace, actor) {
  const id = workspace.id;
  const counts = {};
  for (const key of ['campaigns', 'leads', 'conversations', 'contacts', 'broadcasts', 'prospects', 'prospectSearches', 'meetings',
      'products', 'orders', 'schedules', 'events', 'subscriptions', 'payments', 'usage']) {
    if (!Array.isArray(db[key])) continue;
    const before = db[key].length;
    db[key] = db[key].filter((r) => r.workspaceId !== id);
    counts[key] = before - db[key].length;
  }
  if (Array.isArray(db.media)) {
    for (const m of db.media.filter((x) => x.workspaceId === id)) {
      try { fs.unlinkSync(path.join(MEDIA_DIR, path.basename(String(m.fileName || '')))); }
      catch { /* arquivo já não existe */ }
    }
    const before = db.media.length;
    db.media = db.media.filter((x) => x.workspaceId !== id);
    counts.media = before - db.media.length;
  }
  const userIds = (db.users || []).filter((u) => u.workspaceId === id).map((u) => u.id);
  db.users = (db.users || []).filter((u) => u.workspaceId !== id);
  db.sessions = (db.sessions || []).filter((x) => !userIds.includes(x.userId));
  db.passwordResets = (db.passwordResets || []).filter((x) => !userIds.includes(x.userId));
  counts.users = userIds.length;
  db.workspaces = db.workspaces.filter((w) => w.id !== id);
  audit(actor || null, 'privacy.workspace_deleted',
    `Workspace "${workspace.name}" e seus dados foram excluídos definitivamente ` +
    `(${counts.leads || 0} leads, ${counts.conversations || 0} conversas, ` +
    `${counts.contacts || 0} contatos, ${counts.users} usuários).`, id);
  return counts;
}
/* Exclusão de uma pessoa (lead/contato) a pedido: some lead, contato e
 * conversas vinculados, com registro em auditoria (sem dados pessoais). */
function deletePersonData(workspace, idn, conversationIds) {
  const convIds = new Set(conversationIds || []);
  const leads = (db.leads || []).filter((l) => l.workspaceId === workspace.id &&
    (convIds.has(l.conversationId) ||
     contactMatches({ phone: l.whatsapp, email: l.email, username: l.username,
       instagramId: '' }, idn)));
  for (const l of leads) if (l.conversationId) convIds.add(l.conversationId);
  const convs = (db.conversations || []).filter((c) => c.workspaceId === workspace.id &&
    (convIds.has(c.id) ||
     (idn.phone && c.channel === 'whatsapp' && phoneKey(c.userId) === phoneKey(idn.phone)) ||
     (idn.instagramId && c.channel === 'instagram' &&
       String(c.userId).replace(/^ig:/i, '') === String(idn.instagramId).replace(/^ig:/i, '')) ||
     (idn.username && c.username &&
       String(c.username).toLowerCase() === String(idn.username).toLowerCase())));
  for (const c of convs) convIds.add(c.id);
  const leadIds = new Set(leads.map((l) => l.id));
  const beforeContacts = (db.contacts || []).length;
  db.contacts = (db.contacts || []).filter((c) =>
    !(c.workspaceId === workspace.id && contactMatches(c, idn)));
  db.leads = (db.leads || []).filter((l) => !leadIds.has(l.id));
  db.conversations = (db.conversations || []).filter((c) => !convIds.has(c.id));
  db.events = (db.events || []).filter((e) =>
    !(e.workspaceId === workspace.id &&
      (leadIds.has(e.leadId) || convIds.has(e.conversationId))));
  return { leads: leads.length, conversations: convs.length,
    contacts: beforeContacts - db.contacts.length };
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
      recordAccess(req, { email, ok: false, reason: 'bloqueio_temporario' });
      saveDb();
      return sendJson(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.' });
    }
    const user = db.users.find((u) => u.email === email);
    const workspaceOk = user && (user.role === 'admin' ||
      db.workspaces.some((w) => w.id === user.workspaceId && w.active));
    if (!user || user.active === false || !workspaceOk || !verifyPassword(body.password, user)) {
      registerLoginFailure(key);
      recordAccess(req, { email, userId: user ? user.id : null, ok: false, reason: 'credenciais_invalidas' });
      audit(user || null, 'auth.login_failed', `Tentativa de login recusada para ${email || '(sem e-mail)'}.`);
      saveDb();
      return sendJson(res, 401, genericError);
    }
    if (user.totp && user.totp.enabled) {
      const code = String(body.totp || body.code || '').trim();
      if (!code) {
        return sendJson(res, 401, { ok: false, needTotp: true,
          error: 'Informe o código de verificação em duas etapas (app autenticador ou código de recuperação).' });
      }
      if (!verifySecondFactor(user, code)) {
        registerLoginFailure(key);
        recordAccess(req, { email, userId: user.id, ok: false, reason: '2fa_invalido' });
        audit(user, 'auth.login_2fa_failed', `Código 2FA recusado para ${email}.`);
        saveDb();
        return sendJson(res, 401, { ok: false, needTotp: true,
          error: 'Código de verificação inválido. Confira o app autenticador e tente de novo.' });
      }
    }
    clearLoginFailures(key);
    user.lastLoginAt = now();
    recordAccess(req, { email, userId: user.id, ok: true, reason: 'login' });
    audit(user, 'auth.login', `${user.email} entrou na plataforma.`);
    const cookie = sessionCookie(user, req);
    saveDb();
    return sendJson(res, 200, { ok: true, user: publicUser(user) }, { 'Set-Cookie': cookie });
  }
  if (resource === 'logout' && req.method === 'POST') {
    const sessionUser = currentUser(req);
    if (sessionUser && req._sessionId) {
      const rec = (db.sessions || []).find((x) => x.id === req._sessionId);
      if (rec && !rec.revokedAt) { rec.revokedAt = now(); saveDb(); }
    }
    return sendJson(res, 200, { ok: true }, {
      'Set-Cookie': 'techne_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0',
    });
  }

  if (resource === 'plans' && req.method === 'GET') {
    return sendJson(res, 200, { plans: planCatalog() });
  }

  /* ---------- cadastro público com checkout (Asaas) ---------- */
  if (resource === 'signup' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.acceptTerms !== true) {
      return sendJson(res, 400, { ok: false,
        error: 'Para criar a conta, aceite os Termos de Uso e a Política de Privacidade.' });
    }
    const b = billingSettings();
    if (!b.enabled || !b.apiKey) {
      return sendJson(res, 403, { ok: false, error: 'Cadastro online ainda não liberado. Fale com a Techne.' });
    }
    const company = String(body.company || '').trim().slice(0, 120);
    const valid = validateNewUser(body);
    if (company.length < 2) return sendJson(res, 400, { ok: false, error: 'Informe o nome da empresa.' });
    if (valid.error) return sendJson(res, 400, { ok: false, error: valid.error });
    const cpfCnpj = String(body.cpfCnpj || '').replace(/\D/g, '');
    if (cpfCnpj.length !== 11 && cpfCnpj.length !== 14) {
      return sendJson(res, 400, { ok: false, error: 'Informe um CPF ou CNPJ válido para a cobrança.' });
    }
    // WhatsApp/telefone com DDD: o checkout do Asaas exige phoneNumber.
    let phone = String(body.phone || body.whatsapp || '').replace(/\D/g, '');
    if ((phone.length === 12 || phone.length === 13) && phone.startsWith('55')) phone = phone.slice(2);
    if (!/^[1-9][0-9](9\d{8}|\d{8})$/.test(phone)) {
      return sendJson(res, 400, { ok: false,
        error: 'Informe seu WhatsApp com DDD e o 9 na frente: 11 dígitos no total (ex.: 38 98877-6655).' });
    }
    // Endereço de cobrança: o checkout do Asaas exige address (e usa
    // addressNumber/province/postalCode). Cidade/UF ficam guardados no
    // workspace; no customerData a cidade é código IBGE, então quem
    // identifica a cidade para o Asaas é o CEP.
    const addrIn = (body.address && typeof body.address === 'object') ? body.address : body;
    const address = {
      postalCode: String(addrIn.postalCode || addrIn.cep || '').replace(/\D/g, ''),
      street: String(addrIn.street || addrIn.address || '').trim().slice(0, 160),
      number: String(addrIn.number || addrIn.addressNumber || '').trim().slice(0, 20),
      complement: String(addrIn.complement || '').trim().slice(0, 120),
      province: String(addrIn.province || addrIn.neighborhood || addrIn.bairro || '').trim().slice(0, 120),
      city: String(addrIn.city || addrIn.cidade || '').trim().slice(0, 120),
      state: String(addrIn.state || addrIn.uf || '').trim().toUpperCase().slice(0, 2),
    };
    const UFS = ['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'];
    if (address.postalCode.length !== 8) return sendJson(res, 400, { ok: false, error: 'Informe o CEP com 8 dígitos (ex.: 30110-010).' });
    if (address.street.length < 3) return sendJson(res, 400, { ok: false, error: 'Informe o endereço (rua/avenida) para a cobrança.' });
    if (!address.number) return sendJson(res, 400, { ok: false, error: 'Informe o número do endereço (ou S/N).' });
    if (address.province.length < 2) return sendJson(res, 400, { ok: false, error: 'Informe o bairro.' });
    if (address.city.length < 2) return sendJson(res, 400, { ok: false, error: 'Informe a cidade.' });
    if (!UFS.includes(address.state)) return sendJson(res, 400, { ok: false, error: 'Selecione a UF do endereço.' });
    let slug = slugify(company);
    if (db.workspaces.some((w) => w.slug === slug)) slug = slug + '-' + crypto.randomBytes(2).toString('hex');
    ensureStateShape();
    const consent = { termsAcceptedAt: now(),
      termsVersion: db.settings.privacy.termsVersion,
      privacyVersion: db.settings.privacy.termsVersion,
      ip: clientIp(req), userAgent: summarizeUserAgent(req.headers['user-agent']) };
    const ws = { id: uid('ws'), name: company, slug, active: false, pendingPayment: true,
      isAdminWorkspace: false, createdAt: now(), instagram: emptyInstagram(),
      integrations: emptyIntegrations(), contactPhone: phone, address, consent: { ...consent, acceptedBy: valid.email } };
    const { salt, passwordHash } = hashPassword(valid.password);
    const clientUser = { id: uid('user'), workspaceId: ws.id, role: 'client', name: valid.name,
      email: valid.email, salt, passwordHash, active: true, mustChangePassword: false,
      clientRole: 'owner', phone, consent, createdAt: now(), lastLoginAt: null };
    try {
      const cust = await asaasFetch('/customers', { method: 'POST', body: {
        name: company, email: valid.email, cpfCnpj, phone, mobilePhone: phone,
        address: address.street, addressNumber: address.number,
        complement: address.complement || undefined, province: address.province,
        postalCode: address.postalCode,
        externalReference: ws.id, notificationDisabled: false } });
      if (!cust.ok) return sendJson(res, 422, { ok: false, error: 'O Asaas recusou o cadastro para cobrança: ' + asaasError(cust.data, cust.status) });
      const due = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const catalog = planCatalog();
      const chosenPlan = catalog.find((p) => p.id === String(body.planId || '')) ||
        catalog.find((p) => p.featured) || catalog[0];
      const planValue = Number(chosenPlan.value);
      const planName = 'Techne Automações ' + chosenPlan.name;
      // Forma de pagamento escolhida pelo cliente. Cartão usa o Checkout
      // recorrente do Asaas (chargeTypes RECURRENT só aceita CREDIT_CARD);
      // Pix/boleto usam assinatura com billingType definido. Nunca UNDEFINED:
      // em sandbox a fatura UNDEFINED só ofereceu boleto.
      const paymentMethod = ['CREDIT_CARD', 'PIX', 'BOLETO'].includes(String(body.paymentMethod || ''))
        ? String(body.paymentMethod) : 'CREDIT_CARD';
      let checkoutUrl = ''; let subscriptionId = ''; let checkoutId = ''; let first = null;
      if (paymentMethod === 'CREDIT_CARD') {
        const checkoutBody = {
          billingTypes: ['CREDIT_CARD'], chargeTypes: ['RECURRENT'],
          minutesToExpire: 1440, externalReference: ws.id,
          callback: { successUrl: appBaseUrl() + '/?checkout=sucesso',
            cancelUrl: appBaseUrl() + '/cadastro?checkout=cancelado',
            expiredUrl: appBaseUrl() + '/cadastro?checkout=expirado' },
          items: [{ name: planName.slice(0, 30),
            description: ('Assinatura mensal ' + planName).slice(0, 200),
            quantity: 1, value: planValue }],
          subscription: { cycle: 'MONTHLY', nextDueDate: due + ' 12:00:00' } };
        let co = await asaasFetch('/checkouts', { method: 'POST',
          body: { ...checkoutBody, customer: cust.data.id } });
        if (!co.ok || !(co.data.link || co.data.url)) {
          // Alguns cenários recusam associar o cliente já criado; tenta uma
          // vez com customerData (nunca os dois juntos, conforme a doc).
          console.error('[asaas] checkout com customer recusado http=' + co.status +
            ' erro=' + asaasError(co.data, co.status));
          co = await asaasFetch('/checkouts', { method: 'POST',
            body: { ...checkoutBody, customerData: { name: company,
              cpfCnpj, email: valid.email, phone, phoneNumber: phone,
              address: address.street, addressNumber: address.number,
              complement: address.complement || undefined,
              province: address.province, postalCode: address.postalCode } } });
        }
        if (!co.ok || !(co.data.link || co.data.url)) {
          console.error('[asaas] checkout recusado http=' + co.status +
            ' erro=' + asaasError(co.data, co.status));
          // 422, nunca 502: o proxy troca 502 por página HTML e a tela
          // perde a mensagem, mostrando só erro genérico.
          return sendJson(res, 422, { ok: false,
            error: 'Não consegui abrir o pagamento com cartão no Asaas: ' +
              asaasError(co.data, co.status) + ' Tente Pix ou boleto, ou fale com a Techne.' });
        }
        checkoutId = co.data.id || ''; checkoutUrl = co.data.link || co.data.url;
      } else {
        const subRes = await asaasFetch('/subscriptions', { method: 'POST', body: {
          customer: cust.data.id, billingType: paymentMethod, value: planValue,
          nextDueDate: due, cycle: 'MONTHLY', description: planName,
          externalReference: ws.id } });
        if (!subRes.ok) return sendJson(res, 422, { ok: false, error: 'O Asaas recusou a assinatura: ' + asaasError(subRes.data, subRes.status) });
        subscriptionId = subRes.data.id;
        const pays = await asaasFetch(`/subscriptions/${encodeURIComponent(subscriptionId)}/payments`);
        first = pays.ok && Array.isArray(pays.data.data) ? pays.data.data[0] : null;
        checkoutUrl = first ? first.invoiceUrl : '';
      }
      db.workspaces.push(ws);
      db.users.push(clientUser);
      db.campaigns.push(...starterCampaigns(ws.id, company));
      if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
      db.subscriptions.unshift({ workspaceId: ws.id, customerId: cust.data.id,
        subscriptionId, checkoutId, checkoutUrl, paymentMethod, status: 'pending',
        value: planValue, planName, planId: chosenPlan.id, cycle: 'MONTHLY', nextDueDate: due,
        lastPaymentStatus: first ? first.status : '', createdAt: now(), updatedAt: now() });
      if (first) upsertPaymentRecord(ws.id, first, 'PAYMENT_CREATED');
      audit(null, 'billing.signup', `Cadastro de "${company}" aguardando pagamento (plano ${chosenPlan.name}, ${formatBRL(planValue)}/mês).`, ws.id);
      audit(clientUser, 'privacy.consent_recorded',
        `Aceite dos Termos/Privacidade (versão ${consent.termsVersion}) registrado no cadastro de "${company}".`,
        ws.id);
      saveDb();
      void sendTemplateMail('welcome', valid.email,
        { nome: valid.name, empresa: company, link: appBaseUrl() + '/' });
      return sendJson(res, 201, { ok: true, checkoutUrl,
        message: 'Cadastro criado! Conclua o pagamento para ativar sua conta.' });
    } catch (err) {
      console.error('[asaas] signup:', err.message);
      return sendJson(res, 422, { ok: false, error: 'Falha ao falar com o Asaas (' + String(err.message || err).slice(0, 120) + '). Tente de novo em instantes.' });
    }
  }

  /* ---------- recuperação de senha ---------- */
  if (resource === 'forgot-password' && req.method === 'POST') {
    const body = await readBody(req);
    const email = cleanEmail(body.email);
    const target = db.users.find((u) => u.email === email && u.active !== false);
    if (target) {
      const token = crypto.randomBytes(32).toString('hex');
      if (!Array.isArray(db.passwordResets)) db.passwordResets = [];
  if (!db.settings.billing) db.settings.billing = { enabled: false, environment: 'sandbox',
    apiKey: '', webhookToken: '', planName: 'Plano Techne Automações', planValue: 147, plans: [] };
  if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
  if (!Array.isArray(db.payments)) db.payments = [];
  if (!Array.isArray(db.contacts)) db.contacts = [];
  if (!Array.isArray(db.broadcasts)) db.broadcasts = [];
  if (!Array.isArray(db.products)) db.products = [];
  if (!Array.isArray(db.orders)) db.orders = [];
  if (!Array.isArray(db.events)) db.events = [];
  if (!db.settings.social) db.settings.social = { googleClientId: '', googleClientSecret: '' };
  if (!db.settings.creativeAi) db.settings.creativeAi = { provider: 'gemini', apiKey: '', model: '', useAgentToken: true };
      db.passwordResets = db.passwordResets.filter((r) => r.userId !== target.id);
      db.passwordResets.push({
        userId: target.id,
        tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
      audit(target, 'auth.password_reset_requested', `Recuperação de senha solicitada para ${email}.`);
      saveDb();
      const targetWs = db.workspaces.find((w) => w.id === target.workspaceId);
      const sent = await sendTemplateMail('passwordReset', email, {
        nome: target.name || '', empresa: targetWs ? targetWs.name : '',
        link: `${appBaseUrl()}/redefinir-senha?token=${token}` });
      if (sent.skipped) console.log('[smtp] recuperação pedida, mas SMTP ainda não configurado.');
    }
    // Resposta sempre igual, exista o e-mail ou não.
    return sendJson(res, 200, { ok: true,
      message: 'Se este e-mail estiver cadastrado, você receberá um link para criar uma nova senha.' });
  }
  if (resource === 'reset-password' && req.method === 'POST') {
    const body = await readBody(req);
    const token = String(body.token || '');
    const password = String(body.password || '');
    const pwError = strongPasswordError(password);
    if (pwError) return sendJson(res, 400, { ok: false, error: pwError });
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const rec = (db.passwordResets || []).find((r) => r.tokenHash === hash);
    if (!rec || new Date(rec.expiresAt).getTime() < Date.now()) {
      return sendJson(res, 400, { ok: false, error: 'Link inválido ou expirado. Peça uma nova recuperação.' });
    }
    const target = db.users.find((u) => u.id === rec.userId);
    if (!target) return sendJson(res, 400, { ok: false, error: 'Link inválido ou expirado.' });
    const { salt, passwordHash } = hashPassword(password);
    target.salt = salt; target.passwordHash = passwordHash; target.mustChangePassword = false;
    ensureStateShape();
    for (const rec of db.sessions) {
      if (rec.userId === target.id && !rec.revokedAt) rec.revokedAt = now();
    }
    db.passwordResets = db.passwordResets.filter((r) => r.userId !== target.id);
    audit(target, 'auth.password_reset', `${target.email} redefiniu a senha pelo link de recuperação.`);
    saveDb();
    return sendJson(res, 200, { ok: true });
  }

  const user = currentUser(req);
  if (!user) return sendJson(res, 401, { ok: false, error: 'Não autenticado.' });
  const workspace = resolveWorkspace(req, url, user);
  if (!workspace) return sendJson(res, 404, { ok: false, error: 'Workspace não encontrado.' });
  ensureStateShape();
  if (user.role !== 'admin') {
    const role = clientRoleOf(user);
    const ownAccount = ['me', 'security', 'change-password'].includes(resource);
    if (role === 'viewer' && !ownAccount && req.method !== 'GET') {
      return sendJson(res, 403, { ok: false,
        error: 'Seu acesso é somente leitura. Fale com o dono da conta para fazer alterações.' });
    }
    if (role === 'attendant' && !ownAccount) {
      const allowed = {
        dashboard: ['GET'], campaigns: ['GET'], conversations: ['GET', 'PUT', 'POST'],
        leads: ['GET', 'PUT'], contacts: ['GET'], events: ['GET', 'POST'],
        simulator: ['POST'], integrations: ['GET'], settings: ['GET'],
        schedules: ['GET'], instagram: ['GET'], prospecting: ['GET'], meetings: ['GET','POST','PUT'],
      };
      if (!allowed[resource] || !allowed[resource].includes(req.method) ||
          (resource === 'leads' && req.method === 'PUT' && !parts[2])) {
        return sendJson(res, 403, { ok: false,
          error: 'Seu acesso de atendente é para caixa de entrada e leads. Financeiro, disparos e configurações ficam com o dono da conta.' });
      }
    }
    if (role !== 'owner' && resource === 'subscription' && req.method !== 'GET') {
      return sendJson(res, 403, { ok: false, error: 'Assinatura só pode ser alterada pelo dono da conta.' });
    }
    if (role === 'attendant' && resource === 'subscription') {
      return sendJson(res, 403, { ok: false, error: 'Financeiro fica com o dono da conta.' });
    }
  }
  if (mustSetup2fa(user) && !['me', 'security', 'change-password'].includes(resource)) {
    return sendJson(res, 403, { ok: false, mustSetup2fa: true,
      error: 'Ative a verificação em duas etapas em Minha conta para continuar (exigência de segurança do admin).' });
  }

  /* ---------- segurança da conta: 2FA, sessões, exigência do admin ---------- */
  if (resource === 'security') {
    if (req.method === 'GET' && !parts[2]) {
      pruneSessions();
      return sendJson(res, 200, {
        totpEnabled: Boolean(user.totp && user.totp.enabled),
        totpEnabledAt: (user.totp && user.totp.enabledAt) || null,
        recoveryCodesLeft: user.totp && user.totp.enabled ? (user.totp.recoveryHashes || []).length : 0,
        requireAdmin2fa: Boolean(db.settings.security.requireAdmin2fa),
        mustSetup2fa: mustSetup2fa(user),
        isAdmin: user.role === 'admin',
        database: user.role === 'admin' ? databaseKind() : undefined,
        sessions: db.sessions.filter((x) => x.userId === user.id && !x.revokedAt &&
          new Date(x.expiresAt).getTime() > Date.now())
          .map((x) => publicSession(x, req._sessionId)),
      });
    }
    if (req.method === 'POST' && parts[2] === '2fa' && parts[3] === 'setup') {
      if (user.totp && user.totp.enabled) {
        return sendJson(res, 409, { ok: false, error: 'O 2FA já está ativo. Desative antes de gerar um novo segredo.' });
      }
      const secret = base32Encode(crypto.randomBytes(20));
      user.totp = { enabled: false, secret: '', pendingSecret: secret, recoveryHashes: [], enabledAt: null };
      saveDb();
      const label = encodeURIComponent('Techne Automações:' + user.email);
      return sendJson(res, 200, { ok: true, secret,
        secretFormatted: secret.replace(/(.{4})/g, '$1 ').trim(),
        otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Techne Automações')}&digits=6&period=30` });
    }
    if (req.method === 'POST' && parts[2] === '2fa' && parts[3] === 'confirm') {
      const body = await readBody(req);
      const pending = user.totp && user.totp.pendingSecret;
      if (!pending) return sendJson(res, 400, { ok: false, error: 'Gere o segredo primeiro (Ativar 2FA).' });
      if (!verifyTotp(pending, body.code)) {
        return sendJson(res, 400, { ok: false, error: 'Código inválido. Confira o app autenticador (relógio do celular) e tente de novo.' });
      }
      const recoveryCodes = Array.from({ length: 8 }, () =>
        crypto.randomBytes(4).toString('hex').toUpperCase().replace(/(.{4})(.{4})/, '$1-$2'));
      user.totp = { enabled: true, secret: pending, pendingSecret: '',
        recoveryHashes: recoveryCodes.map(recoveryCodeHash), enabledAt: now() };
      audit(user, 'auth.2fa_enabled', `${user.email} ativou a verificação em duas etapas.`);
      saveDb();
      return sendJson(res, 200, { ok: true, recoveryCodes });
    }
    if (req.method === 'POST' && parts[2] === '2fa' && parts[3] === 'disable') {
      const body = await readBody(req);
      if (!user.totp || !user.totp.enabled) return sendJson(res, 400, { ok: false, error: 'O 2FA não está ativo.' });
      if (user.role === 'admin' && db.settings.security.requireAdmin2fa) {
        return sendJson(res, 403, { ok: false, error: 'Desligue primeiro a exigência “exigir 2FA do admin” para desativar o seu 2FA.' });
      }
      if (!verifyPassword(body.password, user)) return sendJson(res, 401, { ok: false, error: 'Senha atual incorreta.' });
      if (!verifySecondFactor(user, body.code)) {
        return sendJson(res, 400, { ok: false, error: 'Código de verificação inválido.' });
      }
      user.totp = { enabled: false, secret: '', pendingSecret: '', recoveryHashes: [], enabledAt: null };
      audit(user, 'auth.2fa_disabled', `${user.email} desativou a verificação em duas etapas.`);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[2] === 'require-admin-2fa') {
      if (user.role !== 'admin') return sendJson(res, 403, { ok: false, error: 'Apenas o super admin.' });
      const body = await readBody(req);
      db.settings.security.requireAdmin2fa = Boolean(body.enabled);
      audit(user, 'auth.require_admin_2fa_' + (body.enabled ? 'on' : 'off'),
        `Exigência de 2FA do admin ${body.enabled ? 'ligada' : 'desligada'}.`);
      saveDb();
      return sendJson(res, 200, { ok: true, requireAdmin2fa: db.settings.security.requireAdmin2fa,
        mustSetup2fa: mustSetup2fa(user) });
    }
    if (req.method === 'POST' && parts[2] === 'sessions' && parts[3] === 'revoke-others') {
      let revoked = 0;
      for (const rec of db.sessions) {
        if (rec.userId === user.id && rec.id !== req._sessionId && !rec.revokedAt) {
          rec.revokedAt = now(); revoked += 1;
        }
      }
      audit(user, 'auth.sessions_revoked', `${user.email} revogou ${revoked} outra(s) sessão(ões).`);
      saveDb();
      return sendJson(res, 200, { ok: true, revoked });
    }
    if (req.method === 'POST' && parts[2] === 'sessions' && parts[3] && parts[4] === 'revoke') {
      const rec = db.sessions.find((x) => x.id === parts[3] && x.userId === user.id);
      if (!rec) return sendJson(res, 404, { ok: false, error: 'Sessão não encontrada.' });
      if (!rec.revokedAt) rec.revokedAt = now();
      audit(user, 'auth.session_revoked', `${user.email} revogou uma sessão (${rec.userAgent || 'dispositivo'} · ${rec.ip || 'sem IP'}).`);
      saveDb();
      return sendJson(res, 200, { ok: true, current: rec.id === req._sessionId });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  /* ---------- admin: banco, backup/restauração e acessos ---------- */
  if (resource === 'admin' && (parts[2] === 'system' || parts[2] === 'backup')) {
    if (user.role !== 'admin') return sendJson(res, 403, { ok: false, error: 'Apenas o super admin.' });
    if (parts[2] === 'system' && req.method === 'GET') {
      return sendJson(res, 200, { database: databaseKind(), encryption: encryptionStatus(),
        backups: listBackups().map(({ name, size, at }) => ({ name, size, at })),
        accessLog: db.accessLog.slice(0, 100),
        security: { ...db.settings.security }, privacy: { ...db.settings.privacy } });
    }
    if (parts[2] === 'system' && parts[3] === 'settings' && req.method === 'POST') {
      const body = await readBody(req);
      const sec = db.settings.security;
      if (body.auditRetention != null) {
        sec.auditRetention = Math.min(20000, Math.max(500, Number(body.auditRetention) || 5000));
      }
      if (body.backupRetentionDays != null) {
        sec.backupRetentionDays = Math.min(365, Math.max(1, Number(body.backupRetentionDays) || 14));
      }
      if (typeof body.requireClient2fa === 'boolean') sec.requireClient2fa = body.requireClient2fa;
      if (body.dpoEmail != null) {
        const email = cleanEmail(body.dpoEmail);
        if (email && !isEmail(email)) return sendJson(res, 400, { ok: false, error: 'E-mail do encarregado inválido.' });
        db.settings.privacy.dpoEmail = email;
      }
      if (body.legalName != null) db.settings.privacy.legalName = String(body.legalName).trim().slice(0, 160);
      if (body.cnpj != null) db.settings.privacy.cnpj = String(body.cnpj).replace(/[^\d./-]/g, '').slice(0, 24);
      if (body.termsVersion != null && String(body.termsVersion).trim()) {
        db.settings.privacy.termsVersion = String(body.termsVersion).trim().slice(0, 40);
      }
      if (body.retentionConversationDays != null) {
        db.settings.privacy.retentionConversationDays =
          Math.min(3650, Math.max(1, Number(body.retentionConversationDays) || 30));
      }
      if (body.retentionAfterCancellationDays != null) {
        db.settings.privacy.retentionAfterCancellationDays =
          Math.min(3650, Math.max(0, Number(body.retentionAfterCancellationDays) || 0));
      }
      audit(user, 'system.settings_updated', 'Configurações de segurança/privacidade atualizadas pelo admin.');
      saveDb();
      return sendJson(res, 200, { ok: true, security: { ...sec }, privacy: { ...db.settings.privacy } });
    }
    if (parts[2] === 'backup' && parts[3] === 'download' && req.method === 'GET') {
      const backup = createBackup('manual');
      audit(user, 'system.backup_downloaded', `Backup ${backup.name} baixado pelo administrador.`);
      saveDb();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${backup.name}"`,
        'X-Content-Type-Options': 'nosniff' });
      return res.end(backup.content);
    }
    if (parts[2] === 'backup' && parts[3] === 'restore' && req.method === 'POST') {
      const body = await readBodyLarge(req, 50 * 1024 * 1024);
      if (String(body.confirm || '') !== 'RESTAURAR') {
        return sendJson(res, 400, { ok: false, error: 'Confirme a restauração digitando RESTAURAR.' });
      }
      let parsed = null;
      try {
        if (body.name) {
          const name = path.basename(String(body.name));
          if (!/^techne-backup-[\w.-]+\.json$/.test(name)) throw new Error('nome inválido');
          parsed = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, name), 'utf8'));
        } else if (typeof body.content === 'string') {
          parsed = JSON.parse(body.content);
        } else if (body.content && typeof body.content === 'object') {
          parsed = body.content;
        }
      } catch { parsed = null; }
      if (!validateBackupData(parsed)) {
        return sendJson(res, 400, { ok: false, error: 'Backup inválido ou não encontrado. Nada foi alterado.' });
      }
      await restoreBackupData(parsed, user);
      return sendJson(res, 200, { ok: true,
        message: 'Backup restaurado. Um backup do estado anterior foi guardado automaticamente (pré-restauração).' });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }


  if (resource === 'admin' && parts[2] === 'favicon') {
    if (user.role !== 'admin') return sendJson(res, 403, { ok: false, error: 'Apenas o administrador.' });
    if (req.method === 'GET') {
      const fav = customFavicon();
      return sendJson(res, 200, { custom: Boolean(fav),
        mime: fav ? fav.mime : null, updatedAt: fav ? fav.updatedAt : null,
        preview: '/favicon.svg' });
    }
    if (req.method === 'DELETE') {
      if (db.settings) delete db.settings.favicon;
      audit(user, 'settings.favicon_reset', 'Favicon voltou ao padrão da Techne Automações.');
      saveDb();
      return sendJson(res, 200, { ok: true, custom: false });
    }
    if (req.method === 'PUT') {
      const body = await readBodyLarge(req, 3 * 1024 * 1024);
      const dataUrl = String(body.dataUrl || '');
      const m = dataUrl.match(/^data:(image\/(?:png|jpeg|webp|svg\+xml|x-icon|vnd\.microsoft\.icon));base64,([A-Za-z0-9+/=\s]+)$/);
      if (!m) return sendJson(res, 400, { ok: false,
        error: 'Envie uma imagem PNG, JPG, WEBP, SVG ou ICO.' });
      const buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
      if (!buf.length || buf.length > 2 * 1024 * 1024) {
        return sendJson(res, 400, { ok: false, error: 'Imagem vazia ou maior que 2 MB.' });
      }
      if (!db.settings) db.settings = {};
      db.settings.favicon = { mime: m[1], data: buf.toString('base64'), updatedAt: now() };
      audit(user, 'settings.favicon_updated', 'Favicon personalizado enviado pelo admin.');
      saveDb();
      return sendJson(res, 200, { ok: true, custom: true, mime: m[1] });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'admin' && parts[2] === 'smtp') {
    if (user.role !== 'admin') return sendJson(res, 403, { ok: false, error: 'Apenas o administrador.' });
    const smtp = smtpSettings();
    if (parts[3] === 'templates' && req.method === 'GET') {
      return sendJson(res, 200, { templates: ensureEmailTemplates(),
        variables: ['{nome}', '{empresa}', '{link}', '{valor}', '{vencimento}'] });
    }
    if (parts[3] === 'templates' && parts[4] === 'test' && req.method === 'POST') {
      const body = await readBody(req);
      const key = EMAIL_TEMPLATE_KEYS.includes(body.key) ? body.key : 'welcome';
      const sent = await sendTemplateMail(key, user.email, {
        nome: user.name || 'Marcelo', empresa: workspace.name,
        link: appBaseUrl() + '/', valor: formatBRL(147),
        vencimento: formatDateBR(new Date(Date.now() + 86400000).toISOString()) });
      if (sent.skipped) return sendJson(res, 400, { ok: false, error: 'Configure servidor SMTP e remetente antes de testar.' });
      if (!sent.ok) return sendJson(res, 502, { ok: false, error: 'Falha no envio: ' + (sent.error || 'erro') });
      return sendJson(res, 200, { ok: true });
    }
    if (parts[3] === 'templates' && req.method === 'PUT') {
      const body = await readBody(req);
      const incoming = (body && body.templates) || {};
      const templates = ensureEmailTemplates();
      for (const key of EMAIL_TEMPLATE_KEYS) {
        const tpl = incoming[key];
        if (!tpl || typeof tpl !== 'object') continue;
        const subject = String(tpl.subject || '').trim().slice(0, 200);
        const text = String(tpl.body || '').trim().slice(0, 6000);
        if (!subject || !text) {
          return sendJson(res, 400, { ok: false,
            error: 'Cada modelo precisa de assunto e corpo preenchidos.' });
        }
        templates[key] = { subject, body: text };
      }
      audit(user, 'settings.email_templates_updated', 'Modelos de e-mail atualizados pelo admin.');
      saveDb();
      return sendJson(res, 200, { ok: true, templates });
    }
    if (req.method === 'GET' && !parts[3]) {
      return sendJson(res, 200, { smtp: { host: smtp.host, port: smtp.port, secure: Boolean(smtp.secure),
        user: smtp.user, from: smtp.from, hasPass: Boolean(smtp.pass),
        configured: Boolean(smtp.host && smtp.from) },
        database: pgPool ? 'postgres' : 'arquivo' });
    }
    if (req.method === 'PUT' && !parts[3]) {
      const body = await readBody(req);
      smtp.host = String(body.host || '').trim().slice(0, 200);
      smtp.port = Math.min(65535, Math.max(1, Number(body.port) || 587));
      smtp.secure = Boolean(body.secure);
      smtp.user = String(body.user || '').trim().slice(0, 200);
      smtp.from = String(body.from || '').trim().slice(0, 200);
      const pass = String(body.pass || '');
      if (pass) smtp.pass = pass; // vazio mantém a atual
      if (body.clearPass) smtp.pass = '';
      audit(user, 'settings.smtp_updated', 'Configuração de e-mail (SMTP) atualizada.');
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[3] === 'test') {
      try {
        const sent = await sendMail(user.email, 'Teste de e-mail — Techne Automações',
          'Funcionou! O envio de e-mails da Techne Automações está configurado.\n\nTechne Digital');
        if (sent.skipped) return sendJson(res, 400, { ok: false, error: 'Configure servidor SMTP e remetente antes de testar.' });
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: 'Falha no envio: ' + err.message });
      }
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  /* ---------- LGPD: exportação e solicitação de exclusão (dono/admin) ---------- */
  if (resource === 'privacy') {
    if (user.role !== 'admin' && clientRoleOf(user) !== 'owner') {
      return sendJson(res, 403, { ok: false,
        error: 'Exportação e exclusão de dados ficam com o dono da conta.' });
    }
    if (req.method === 'GET' && parts[2] === 'status') {
      ensureStateShape();
      return sendJson(res, 200, {
        termsVersion: db.settings.privacy.termsVersion,
        consent: user.consent || workspace.consent || null,
        deletionRequested: workspace.deletionRequested || null,
        isAdminWorkspace: Boolean(workspace.isAdminWorkspace),
      });
    }
    if (req.method === 'GET' && parts[2] === 'export') {
      audit(user, 'privacy.data_exported',
        `Dados do workspace "${workspace.name}" exportados (JSON, sem segredos).`, workspace.id);
      saveDb();
      const stamp = new Date().toISOString().slice(0, 10);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="techne-dados-${workspace.slug}-${stamp}.json"`,
        'X-Content-Type-Options': 'nosniff' });
      return res.end(JSON.stringify(workspaceExport(workspace), null, 2));
    }
    if (req.method === 'POST' && parts[2] === 'delete-request' && !parts[3]) {
      if (workspace.isAdminWorkspace) {
        return sendJson(res, 400, { ok: false,
          error: 'O espaço da própria Techne não pode ser excluído por aqui.' });
      }
      const body = await readBody(req);
      if (String(body.confirm || '') !== 'EXCLUIR') {
        return sendJson(res, 400, { ok: false,
          error: 'Confirme a solicitação digitando EXCLUIR.' });
      }
      workspace.deletionRequested = { at: now(), byUserId: user.id, byEmail: user.email };
      audit(user, 'privacy.deletion_requested',
        `Exclusão da conta/dados de "${workspace.name}" solicitada pelo dono. ` +
        'Aguardando confirmação do admin em Clientes.', workspace.id);
      recordEvent(TECHNE_WORKSPACE_ID, 'privacy', '🗑 Exclusão de conta solicitada',
        `"${workspace.name}" pediu a exclusão dos dados. Confirme em Clientes.`,
        '', { section: 'clients' });
      saveDb();
      for (const admin of (db.users || []).filter((u) => u.role === 'admin' && u.active !== false)) {
        void sendMail(admin.email, 'Exclusão de conta solicitada — Techne Automações',
          `O cliente "${workspace.name}" (${user.email}) solicitou a exclusão da conta e dos dados.\n\n` +
          'Confira em Clientes e confirme a exclusão definitiva por lá, se estiver tudo certo.\n\n' +
          appBaseUrl() + '/\n\nTechne Digital');
      }
      return sendJson(res, 200, { ok: true,
        message: 'Solicitação registrada. A Techne foi avisada e confirmará a exclusão definitiva. ' +
          'Você pode cancelar o pedido aqui enquanto ela não for confirmada.' });
    }
    if (req.method === 'POST' && parts[2] === 'delete-request' && parts[3] === 'cancel') {
      if (workspace.deletionRequested) {
        workspace.deletionRequested = null;
        audit(user, 'privacy.deletion_request_cancelled',
          `Solicitação de exclusão de "${workspace.name}" cancelada pelo dono.`, workspace.id);
        saveDb();
      }
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'events' && req.method === 'GET') {
    if (!Array.isArray(db.events)) db.events = [];
    const since = url.searchParams.get('since') || '';
    const list = db.events.filter((e) => e.workspaceId === workspace.id && (!since || e.at > since));
    return sendJson(res, 200, {
      events: list.slice(0, 60).map((e) => publicEvent(e, user.id)),
      unread: db.events.filter((e) => e.workspaceId === workspace.id && !(e.readBy || []).includes(user.id)).length,
      serverTime: now(),
    });
  }
  if (resource === 'events' && parts[2] === 'read' && req.method === 'POST') {
    if (!Array.isArray(db.events)) db.events = [];
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids : null; // null = todos do workspace
    for (const e of db.events) {
      if (e.workspaceId !== workspace.id) continue;
      if (ids && !ids.includes(e.id)) continue;
      if (!Array.isArray(e.readBy)) e.readBy = [];
      if (!e.readBy.includes(user.id)) e.readBy.push(user.id);
    }
    saveDb();
    return sendJson(res, 200, { ok: true,
      unread: db.events.filter((e) => e.workspaceId === workspace.id && !(e.readBy || []).includes(user.id)).length });
  }

  if (resource === 'ai' && parts[2] === 'models' && req.method === 'GET') {
    const provider = ['openai', 'gemini', 'claude'].includes(url.searchParams.get('provider'))
      ? url.searchParams.get('provider') : (getIntegrations(workspace).ai.provider || 'openai');
    const it = getIntegrations(workspace);
    const resolved = resolveAi(workspace);
    let apiKey = '';
    if (resolved.provider === provider && resolved.apiKey) apiKey = resolved.apiKey;
    else if (it.ai.provider === provider && it.ai.apiKey) apiKey = it.ai.apiKey;
    else if (db.settings && db.settings.creativeAi && db.settings.creativeAi.provider === provider) {
      apiKey = db.settings.creativeAi.apiKey || '';
    }
    let models = []; let source = 'fallback'; let error = '';
    if (apiKey) {
      try {
        if (provider === 'gemini') {
          const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
            headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(15000) });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error('HTTP ' + r.status);
          models = (d.models || [])
            .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
            .map((m) => String(m.name || '').replace(/^models\//, ''))
            .filter((m) => m && !/image|tts|audio|embedding|aqa|vision|robotics|computer-use/i.test(m));
        } else if (provider === 'claude') {
          const r = await fetch('https://api.anthropic.com/v1/models?limit=100', {
            headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
            signal: AbortSignal.timeout(15000) });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error('HTTP ' + r.status);
          models = (d.data || []).map((m) => m.id).filter(Boolean);
        } else {
          const r = await fetch(`${OPENAI_API_BASE}/v1/models`, {
            headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15000) });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error('HTTP ' + r.status);
          models = (d.data || []).map((m) => m.id)
            .filter((m) => /^(gpt-|o\d|chatgpt-)/.test(m) &&
              !/audio|realtime|image|tts|whisper|embedding|moderation|transcribe|search/i.test(m));
        }
        models = [...new Set(models)].sort((a, b) => {
          const rank = (m) => (m === AI_DEFAULT_MODEL[provider] ? 0 : /flash|mini|haiku/.test(m) ? 1 : 2);
          return rank(a) - rank(b) || a.localeCompare(b);
        }).slice(0, 60);
        if (models.length) source = 'api';
      } catch (err) {
        error = 'Não consegui buscar a lista no provedor (' + err.message + '); mostrando modelos conhecidos.';
        console.log('[ia] lista de modelos ' + provider + ' workspace=' + workspace.slug + ': ' + err.message);
      }
    } else {
      error = 'Sem chave deste provedor salva; mostrando modelos conhecidos. Salve a chave e atualize a lista.';
    }
    if (!models.length) models = AI_FALLBACK_MODELS[provider].slice();
    return sendJson(res, 200, { provider, models, source, error,
      currentModel: it.ai.provider === provider ? (it.ai.model || '') : '',
      effectiveProvider: resolved.provider || 'openai',
      effectiveModel: effectiveAiModel(resolved.provider, resolved.model),
      defaultModel: AI_DEFAULT_MODEL[provider] });
  }

  if (resource === 'ai' && parts[2] === 'image-models' && req.method === 'GET') {
    const c = creativeAiSettings();
    const provider = ['gemini', 'openai'].includes(url.searchParams.get('provider'))
      ? url.searchParams.get('provider') : (c.provider || 'gemini');
    const resolved = resolveCreativeKey(workspace);
    let apiKey = '';
    if (resolved && resolved.provider === provider) apiKey = resolved.apiKey;
    else if (c.provider === provider && c.apiKey) apiKey = c.apiKey;
    const listed = await listImageModels(provider, apiKey);
    const models = listed.models.length ? listed.models : [IMAGE_DEFAULT_MODEL[provider]];
    const currentModel = c.provider === provider ? (c.model || '') : '';
    return sendJson(res, 200, { provider, models, source: listed.source,
      error: listed.error || (apiKey ? '' : 'Sem chave deste provedor salva; mostrando o padrão conhecido.'),
      currentModel, defaultModel: IMAGE_DEFAULT_MODEL[provider],
      effectiveModel: currentModel || models[0] });
  }

  if (resource === 'capabilities' && req.method === 'GET') {
    const it = getIntegrations(workspace);
    return sendJson(res, 200, { capabilities: {
      whatsappConfigured: Boolean(it.whatsapp.phoneNumberId && it.whatsapp.token),
      calendarConfigured: Boolean(it.calendar.link),
      aiConfigured: Boolean(it.ai.enabled && resolveAi(workspace).apiKey),
    } });
  }

  if (resource === 'whatsapp' && parts[2] === 'templates') {
    const numbers = allWhatsAppNumbers(workspace);
    const number = numbers.find((n) => n.wabaId) || numbers[0];
    if (!number) return sendJson(res, 400, { ok: false, error: 'Cadastre um número de WhatsApp em Integrações primeiro.' });
    if (!number.wabaId) {
      return sendJson(res, 400, { ok: false, error: 'Informe o ID da conta WhatsApp Business (WABA) no cadastro do número, em Integrações → WhatsApp.' });
    }
    if (req.method === 'GET') {
      try {
        const r = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(number.wabaId)}/message_templates?limit=100&fields=name,status,category,language,components`, {
          headers: { Authorization: 'Bearer ' + number.token }, signal: AbortSignal.timeout(20000) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          const msg = data.error && data.error.message ? data.error.message : 'HTTP ' + r.status;
          return sendJson(res, 502, { ok: false, error: 'A Meta recusou a consulta de templates: ' + msg });
        }
        return sendJson(res, 200, { templates: (data.data || []).map((t) => ({
          name: t.name, status: t.status, category: t.category, language: t.language,
          components: t.components || [] })) });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: 'Falha de rede ao consultar a Meta.' });
      }
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 80);
      const category = ['MARKETING', 'UTILITY'].includes(body.category) ? body.category : 'MARKETING';
      const text = String(body.text || '').trim().slice(0, 1024);
      if (name.length < 3) return sendJson(res, 400, { ok: false, error: 'Dê um nome ao template (letras minúsculas e underline).' });
      if (text.length < 10) return sendJson(res, 400, { ok: false, error: 'Escreva o texto do template. Use {{1}} para o nome do cliente.' });
      const components = [{ type: 'BODY', text }];
      const buttonText = String(body.buttonText || '').trim().slice(0, 25);
      const buttonUrl = String(body.buttonUrl || '').trim();
      if (buttonText && /^https:\/\//.test(buttonUrl)) {
        components.push({ type: 'BUTTONS', buttons: [{ type: 'URL', text: buttonText, url: buttonUrl }] });
      }
      try {
        const r = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(number.wabaId)}/message_templates`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + number.token },
          body: JSON.stringify({ name, category, language: 'pt_BR', components }),
          signal: AbortSignal.timeout(20000) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          const msg = data.error && data.error.message ? data.error.message : 'HTTP ' + r.status;
          return sendJson(res, 502, { ok: false, error: 'A Meta recusou o template: ' + msg });
        }
        audit(user, 'whatsapp.template_created', 'Template "' + name + '" enviado para aprovação da Meta.', workspace.id);
        saveDb();
        return sendJson(res, 201, { ok: true, template: { name, status: data.status || 'PENDING', category } });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: 'Falha de rede ao falar com a Meta.' });
      }
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'crm' && parts[2] === 'test' && req.method === 'POST') {
    const body = await readBody(req);
    const provider = String(body.provider || '');
    if (!['rdstation', 'mailchimp', 'activecampaign', 'leadlovers'].includes(provider)) {
      return sendJson(res, 400, { ok: false, error: 'Provedor desconhecido.' });
    }
    try {
      const r = await sendLeadToProvider(workspace, provider,
        { nome: 'Teste Techne', email: user.email, whatsapp: '', tags: ['teste-techne'] }, null);
      if (r.skipped) return sendJson(res, 400, { ok: false, error: 'Preencha as credenciais e salve antes de testar.' });
      if (!r.ok) return sendJson(res, 502, { ok: false, error: 'A plataforma recusou (HTTP ' + r.status + '). Confira as credenciais.' });
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 502, { ok: false, error: 'Falha de rede: ' + err.message });
    }
  }

  if (resource === 'prospecting') {
    if (!Array.isArray(db.prospects)) db.prospects = [];
    if (req.method === 'GET' && !parts[2]) {
      const searchId = url.searchParams.get('searchId') || '';
      const all = prospectList(workspace);
      const filtered = searchId ? all.filter((p) => Array.isArray(p.searchIds) && p.searchIds.includes(searchId)) : all;
      return sendJson(res, 200, { prospects: filtered.slice(0, 500),
        counters: prospectCounters(workspace), activeSearchId: searchId,
        searches: prospectSearchList(workspace).map((x) => publicProspectSearch(workspace, x)),
        tags: contactTagStats(workspace).map((t) => t.tag),
        placesConfigured: Boolean((getIntegrations(workspace).googlePlaces || {}).apiKey) });
    }
    if (parts[2] === 'searches' && parts[3]) {
      const search = prospectSearchList(workspace).find((x) => x.id === parts[3]);
      if (!search) return sendJson(res, 404, { ok: false, error: 'Busca salva não encontrada.' });
      if (req.method === 'POST' && parts[4] === 'rename') {
        const body = await readBody(req);
        const name = String(body.name || '').trim().slice(0, 140);
        if (name.length < 2) return sendJson(res, 400, { ok: false, error: 'Informe um nome para a busca.' });
        search.name = name; search.updatedAt = now(); saveDb();
        return sendJson(res, 200, { ok: true, search: publicProspectSearch(workspace, search) });
      }
      if (req.method === 'DELETE' && !parts[4]) {
        db.prospectSearches = db.prospectSearches.filter((x) => x.id !== search.id);
        for (const p of prospectList(workspace)) {
          if (Array.isArray(p.searchIds)) p.searchIds = p.searchIds.filter((id) => id !== search.id);
        }
        audit(user, 'prospecting.search_deleted', `Busca salva "${search.name}" excluída em "${workspace.name}" (contatos mantidos).`, workspace.id);
        saveDb();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && parts[4] === 'repeat') {
        try {
          const found = await googlePlacesSearch(workspace,
            { segment: search.segment, region: search.region, size: search.size, limit: search.limit });
          if (found.needsKey) return sendJson(res, 422, { ok: false, needsKey: true,
            error: 'Busca automática não configurada: cadastre a chave do Google Places em Integrações.' });
          const stored = storeProspects(workspace, found.raws, search.id);
          search.prospectIds = [...new Set([...(search.prospectIds || []), ...stored.items.map((p) => p.id)])];
          search.runs = (search.runs || 1) + 1; search.lastRunAt = now(); search.updatedAt = now();
          audit(user, 'prospecting.search_repeat', `Busca salva "${search.name}" repetida em "${workspace.name}".`, workspace.id);
          saveDb();
          return sendJson(res, 201, { ok: true, added: stored.added, updated: stored.updated,
            search: publicProspectSearch(workspace, search), counters: prospectCounters(workspace) });
        } catch (err) { return sendJson(res, 422, { ok: false, error: err.message }); }
      }
      return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
    }
    if (req.method === 'POST' && parts[2] === 'search') {
      const body = await readBody(req);
      const segment = String(body.segment || '').trim().slice(0, 120);
      const region = String(body.region || '').trim().slice(0, 120);
      if (segment.length < 2) return sendJson(res, 400, { ok: false, error: 'Informe o segmento ou palavra-chave que você vende.' });
      try {
        const found = await googlePlacesSearch(workspace,
          { segment, region, size: String(body.size || '').slice(0, 60), limit: body.limit });
        if (found.needsKey) {
          return sendJson(res, 422, { ok: false, needsKey: true,
            error: 'Busca automática não configurada: cadastre a chave do Google Places em Integrações → Google Places, ou importe uma lista na tela de Prospecção.' });
        }
        const search = createProspectSearch(workspace,
          { segment, region, size: String(body.size || '').slice(0, 60), limit: body.limit }, 'google-places');
        const stored = storeProspects(workspace, found.raws, search.id);
        search.prospectIds = stored.items.map((p) => p.id);
        audit(user, 'prospecting.search',
          `Busca de prospecção "${segment}${region ? ' em ' + region : ''}": ${stored.added} nova(s), ${stored.updated} atualizada(s) em "${workspace.name}".`,
          workspace.id);
        saveDb();
        return sendJson(res, 201, { ok: true, added: stored.added, updated: stored.updated,
          skipped: stored.skipped, search: publicProspectSearch(workspace, search),
          counters: prospectCounters(workspace) });
      } catch (err) {
        return sendJson(res, 422, { ok: false, error: err.message });
      }
    }
    if (req.method === 'POST' && parts[2] === 'import') {
      const body = await readBody(req);
      const raws = parseProspectsCsv(body.csv || '').slice(0, 2000).map((r) => ({
        ...r, segment: r.segment || String(body.segment || '').trim().slice(0, 120),
        region: String(body.region || '').trim().slice(0, 120) }));
      if (!raws.length) return sendJson(res, 400, { ok: false, error: 'Nenhuma empresa reconhecida na lista. Confira as colunas: empresa;telefone;email;cidade;segmento.' });
      const search = createProspectSearch(workspace,
        { segment: String(body.segment || '').trim().slice(0, 120) || 'Lista importada',
          region: String(body.region || '').trim().slice(0, 120), size: '', limit: raws.length }, 'lista-importada');
      const stored = storeProspects(workspace, raws, search.id);
      search.prospectIds = stored.items.map((p) => p.id);
      audit(user, 'prospecting.import',
        `Lista de prospecção importada: ${stored.added} nova(s), ${stored.updated} atualizada(s) em "${workspace.name}".`,
        workspace.id);
      saveDb();
      return sendJson(res, 201, { ok: true, added: stored.added, updated: stored.updated,
        skipped: stored.skipped, search: publicProspectSearch(workspace, search),
        counters: prospectCounters(workspace) });
    }
    if (req.method === 'POST' && parts[2] === 'import-contacts') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 500) : [];
      const selected = prospectList(workspace).filter((p) => ids.includes(p.id));
      if (!selected.length) return sendJson(res, 400, { ok: false, error: 'Selecione pelo menos uma empresa.' });
      const result = importProspectsToContacts(workspace, selected, String(body.tag || '').trim().slice(0, 40));
      audit(user, 'prospecting.import_contacts',
        `${selected.length} empresa(s) de prospecção importadas para Contatos/Leads em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 201, { ok: true, ...result, counters: prospectCounters(workspace) });
    }
    if (req.method === 'POST' && parts[2] === 'approach') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 500) : [];
      const message = String(body.message || '').trim().slice(0, 1000);
      const templateName = String(body.templateName || '').trim().slice(0, 120);
      if (!message && !templateName) return sendJson(res, 400, { ok: false, error: 'Escreva a mensagem de abordagem ou informe o template aprovado.' });
      const selected = prospectList(workspace).filter((p) => ids.includes(p.id) &&
        p.status !== 'bloqueada' && p.status !== 'descartada' && p.phoneValid);
      if (!selected.length) return sendJson(res, 400, { ok: false, error: 'Nenhuma empresa selecionada com telefone válido para abordar.' });
      const tag = 'prospeccao-' + new Date().toISOString().slice(0, 10) + '-' + crypto.randomBytes(3).toString('hex');
      importProspectsToContacts(workspace, selected, tag);
      if (!Array.isArray(db.broadcasts)) db.broadcasts = [];
      const bc = { id: uid('bc'), workspaceId: workspace.id,
        name: 'Prospecção' + (body.segment ? ' — ' + String(body.segment).trim().slice(0, 60) : ''),
        channel: 'whatsapp', message, templateName, templateLanguage: 'pt_BR',
        tags: [tag], tag, whatsappNumberId: '', scheduledAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
        status: 'rascunho', total: selected.length, sent: 0, failed: 0,
        prospectIds: selected.map((p) => p.id), createdAt: now(), createdBy: user.id };
      db.broadcasts.unshift(bc);
      for (const p of selected) { p.broadcastId = bc.id; p.updatedAt = now(); }
      audit(user, 'prospecting.approach_draft',
        `Abordagem de prospecção criada em rascunho para ${selected.length} empresa(s) em "${workspace.name}" (sem envio automático).`,
        workspace.id);
      saveDb();
      return sendJson(res, 201, { ok: true, broadcast: bc, total: selected.length });
    }
    if (req.method === 'POST' && parts[2] === 'ai-message') {
      const body = await readBody(req);
      const segment = String(body.segment || '').trim().slice(0, 120);
      const region = String(body.region || '').trim().slice(0, 120);
      const offer = String(body.offer || '').trim().slice(0, 300);
      const text = await aiText(workspace,
        'Você escreve mensagens curtas de primeiro contato comercial B2B em português brasileiro. ' +
        'Tom humano, direto, sem exagero, sem prometer resultado, sem inventar números. ' +
        'Use as variáveis {nome} e {empresa} literalmente. Termine com uma pergunta simples de sim/não. ' +
        'Inclua uma saída fácil, como "se não fizer sentido, é só me dizer". Responda só com a mensagem.',
        'Empresa que aborda: ' + workspace.name + '. Segmento alvo: ' + (segment || 'empresas') +
        (region ? ' em ' + region : '') + '. Oferta: ' + (offer || 'solução da empresa') +
        '. Escreva a mensagem de abordagem para WhatsApp, no máximo 3 frases curtas.');
      if (!text) return sendJson(res, 422, { ok: false,
        error: 'IA não configurada ou limite atingido. Cadastre a chave em Integrações → Agente de IA ou escreva a mensagem manualmente.' });
      audit(user, 'prospecting.ai_message', `Mensagem de abordagem gerada com IA em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, message: text.slice(0, 1000) });
    }
    if (req.method === 'POST' && parts[2] && parts[3] === 'status') {
      const body = await readBody(req);
      const p = prospectList(workspace).find((x) => x.id === parts[2]);
      if (!p) return sendJson(res, 404, { ok: false, error: 'Empresa não encontrada.' });
      const status = String(body.status || '');
      if (!PROSPECT_STATUSES.includes(status)) return sendJson(res, 400, { ok: false, error: 'Status inválido.' });
      p.status = status; p.updatedAt = now();
      if (status === 'interessada') {
        const lead = (db.leads || []).find((l) => l.id === p.leadId);
        if (lead) { lead.stage = 'qualificado'; lead.updatedAt = now(); }
      }
      audit(user, 'prospecting.status', `Empresa "${p.name}" marcada como ${status} em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, prospect: p, counters: prospectCounters(workspace) });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'contacts') {
    if (!Array.isArray(db.contacts)) db.contacts = [];
    if (req.method === 'GET' && !parts[2]) {
      const list = db.contacts.filter((c) => c.workspaceId === workspace.id);
      const tagStats = contactTagStats(workspace);
      return sendJson(res, 200, { contacts: list.slice(0, 500).map((c)=>({...c, meetings:(db.meetings||[]).filter((m)=>m.workspaceId===workspace.id&&(m.contactId===c.id||(c.phone&&String(m.phone||'').replace(/\D/g,'').endsWith(String(c.phone).replace(/\D/g,'').slice(-10)))||(c.email&&m.email===c.email))).sort((a,b)=>String(a.startsAt).localeCompare(String(b.startsAt))).map(publicMeeting)})), total: list.length,
        tags: tagStats.map((t) => t.tag), tagStats });
    }
    if (req.method === 'POST' && parts[2] === 'import') {
      const body = await readBody(req);
      const parsed = parseContactsCsv(body.csv || '');
      const extraTag = String(body.tag || '').trim().slice(0, 40);
      let added = 0; let updated = 0;
      for (const item of parsed.slice(0, 5000)) {
        const tags = [...new Set(item.tags.concat(extraTag ? [extraTag] : []))];
        const existing = db.contacts.find((c) => c.workspaceId === workspace.id &&
          ((item.phone && c.phone === item.phone) || (item.email && c.email === item.email)));
        if (existing) {
          existing.name = item.name || existing.name;
          existing.tags = [...new Set((existing.tags || []).concat(tags))];
          updated += 1;
        } else {
          db.contacts.unshift({ id: uid('contact'), workspaceId: workspace.id, name: item.name,
            phone: item.phone, email: item.email, tags, optIn: true, source: 'importacao',
            consentStatus: 'autorizado-pelo-cliente', consentAt: now(), createdAt: now() });
          added += 1;
        }
      }
      audit(user, 'contacts.imported', added + ' contatos importados, ' + updated + ' atualizados em "' + workspace.name + '".', workspace.id);
      saveDb();
      return sendJson(res, 201, { ok: true, added, updated, total: parsed.length });
    }
    if (req.method === 'POST' && !parts[2]) {
      const body = await readBody(req);
      const phone = String(body.phone || '').replace(/\D/g, '');
      const email = cleanEmail(body.email || '');
      if (!phone && !email) return sendJson(res, 400, { ok: false, error: 'Informe WhatsApp ou e-mail do contato.' });
      const optedOut = isOptedOut(workspace.id, { phone, email });
      const contact = { id: uid('contact'), workspaceId: workspace.id,
        name: String(body.name || '').trim().slice(0, 120), phone, email,
        tags: String(body.tags || '').split(',').map((t) => t.trim()).filter(Boolean).slice(0, 10),
        optIn: !optedOut, source: 'manual',
        consentStatus: optedOut ? 'opt-out' : 'autorizado-pelo-cliente',
        consentAt: now(), createdAt: now() };
      db.contacts.unshift(contact);
      saveDb();
      return sendJson(res, 201, { ok: true, contact });
    }
    if (req.method === 'DELETE' && parts[2]) {
      const contact = db.contacts.find((c) => c.id === parts[2] && c.workspaceId === workspace.id);
      if (!contact) return sendJson(res, 404, { ok: false, error: 'Contato não encontrado.' });
      const removed = deletePersonData(workspace, {
        phone: contact.phone, email: contact.email,
        instagramId: contact.instagramId, username: contact.username }, []);
      audit(user, 'privacy.contact_deleted',
        `Contato excluído a pedido em "${workspace.name}" ` +
        `(${removed.leads} lead(s) e ${removed.conversations} conversa(s) vinculados também apagados).`,
        workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, removed });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'broadcasts') {
    if (!Array.isArray(db.broadcasts)) db.broadcasts = [];
  if (!Array.isArray(db.products)) db.products = [];
  if (!Array.isArray(db.orders)) db.orders = [];
  if (!Array.isArray(db.events)) db.events = [];
    if (req.method === 'GET' && !parts[2]) {
      const contacts = (db.contacts || []).filter((c) => c.workspaceId === workspace.id);
      return sendJson(res, 200, {
        broadcasts: db.broadcasts.filter((b) => b.workspaceId === workspace.id).slice(0, 100),
        contactsTotal: contacts.length,
        tags: contactTagStats(workspace).map((t) => t.tag),
        tagStats: contactTagStats(workspace),
        whatsappNumbers: allWhatsAppNumbers(workspace).map((n) => ({ id: n.id,
          label: 'WhatsApp ' + (n.displayPhone || n.label || n.verifiedName || n.phoneNumberId) +
            (n.verifiedName && n.displayPhone ? ' · ' + n.verifiedName : '') + (n.primary ? ' (principal)' : '') })),
      });
    }
    if (req.method === 'POST' && parts[2] === 'preview') {
      const body = await readBody(req);
      const channel = body.channel === 'instagram' ? 'instagram' : 'whatsapp';
      const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim().slice(0, 40)).filter(Boolean).slice(0, 50)
        : (body.tag ? [String(body.tag).trim()] : []);
      const targets = broadcastTargets(workspace, channel, tags);
      return sendJson(res, 200, { ok: true, channel, tags, total: targets.length,
        tagStats: contactTagStats(workspace) });
    }
    if (req.method === 'POST' && !parts[2]) {
      const block = workspaceBlockInfo(workspace);
      if (block) return sendJson(res, 403, { ok: false, error: block.message });
      const body = await readBody(req);
      const name = String(body.name || '').trim().slice(0, 120);
      const message = String(body.message || '').trim().slice(0, 1000);
      const templateName = String(body.templateName || '').trim().slice(0, 120);
      if (name.length < 2) return sendJson(res, 400, { ok: false, error: 'Dê um nome à campanha.' });
      if (!message && !templateName) return sendJson(res, 400, { ok: false, error: 'Escreva a mensagem ou informe o template aprovado.' });
      const when = body.scheduledAt ? new Date(body.scheduledAt) : new Date();
      if (Number.isNaN(when.getTime())) return sendJson(res, 400, { ok: false, error: 'Data/hora inválida.' });
      const bc = { id: uid('bc'), workspaceId: workspace.id, name,
        channel: body.channel === 'instagram' ? 'instagram' : 'whatsapp',
        message, templateName, templateLanguage: 'pt_BR',
        tags: Array.isArray(body.tags) ? [...new Set(body.tags.map((t) => String(t).trim().slice(0, 40)).filter(Boolean))].slice(0, 50)
          : (String(body.tag || '').trim() ? [String(body.tag).trim().slice(0, 40)] : []),
        tag: Array.isArray(body.tags) && body.tags.length ? body.tags.map((t) => String(t).trim()).filter(Boolean).join(', ')
          : String(body.tag || '').trim().slice(0, 40),
        whatsappNumberId: String(body.whatsappNumberId || ''),
        scheduledAt: when.toISOString(),
        status: when.getTime() <= Date.now() + 30000 ? 'enviando' : 'agendado',
        total: 0, sent: 0, failed: 0, createdAt: now(), createdBy: user.id };
      db.broadcasts.unshift(bc);
      audit(user, 'broadcast.created', 'Disparo "' + name + '" ' + bc.status + ' em "' + workspace.name + '".', workspace.id);
      saveDb();
      if (bc.status === 'enviando') void sendBroadcast(bc);
      return sendJson(res, 201, { ok: true, broadcast: bc });
    }
    if (req.method === 'POST' && parts[2] && parts[3] === 'send') {
      const bc = db.broadcasts.find((b) => b.id === parts[2] && b.workspaceId === workspace.id);
      if (!bc) return sendJson(res, 404, { ok: false, error: 'Campanha não encontrada.' });
      if (bc.status !== 'rascunho') return sendJson(res, 409, { ok: false, error: 'Só rascunho pode ser enviado por aqui.' });
      const block = workspaceBlockInfo(workspace);
      if (block) return sendJson(res, 403, { ok: false, error: block.message });
      bc.status = 'enviando'; bc.scheduledAt = new Date().toISOString();
      audit(user, 'broadcast.sent_draft', 'Rascunho de disparo "' + bc.name + '" enviado pelo usuário em "' + workspace.name + '".', workspace.id);
      saveDb();
      void sendBroadcast(bc);
      return sendJson(res, 200, { ok: true, broadcast: bc });
    }
    if (req.method === 'POST' && parts[2] && parts[3] === 'cancel') {
      const bc = db.broadcasts.find((b) => b.id === parts[2] && b.workspaceId === workspace.id);
      if (!bc) return sendJson(res, 404, { ok: false, error: 'Campanha não encontrada.' });
      if (bc.status !== 'agendado') return sendJson(res, 409, { ok: false, error: 'Só dá para cancelar campanha agendada.' });
      bc.status = 'cancelado';
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && parts[2]) {
      const before = db.broadcasts.length;
      db.broadcasts = db.broadcasts.filter((b) => !(b.id === parts[2] && b.workspaceId === workspace.id));
      if (db.broadcasts.length === before) return sendJson(res, 404, { ok: false, error: 'Campanha não encontrada.' });
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'creative') {
    if (!aiPostsAllowed(user, workspace)) {
      return sendJson(res, 403, { ok: false, error: 'Criação de posts com IA: no plano Essencial, cadastre sua própria chave em Integrações; nos planos IA e Pro ela já vem integrada. Upgrade em Minha assinatura.' });
    }
    if (req.method === 'POST' && parts[2] === 'generate') {
      const body = await readBody(req);
      const prompt = String(body.prompt || '').trim().slice(0, 600);
      if (prompt.length < 5) return sendJson(res, 400, { ok: false, error: 'Descreva o criativo que você quer.' });
      try {
        const buffer = await generateCreativeImage(workspace, prompt);
        const mediaUrl = await saveCreativeMedia(req, user, workspace, buffer);
        const caption = (await generateCaption(workspace, prompt, 0)) || fallbackCaption(workspace, prompt);
        audit(user, 'creative.generated', 'Criativo com IA gerado em "' + workspace.name + '".', workspace.id);
        saveDb();
        return sendJson(res, 201, { ok: true, mediaUrl, caption });
      } catch (err) {
        return sendJson(res, 422, { ok: false, error: err.message });
      }
    }
    if (req.method === 'POST' && parts[2] === 'caption') {
      const body = await readBody(req);
      const prompt = String(body.prompt || '').trim().slice(0, 600);
      if (prompt.length < 3) return sendJson(res, 400, { ok: false, error: 'Descreva o post ou escreva um rascunho da legenda primeiro.' });
      const caption = (await generateCaption(workspace, prompt, 0)) || fallbackCaption(workspace, prompt);
      return sendJson(res, 200, { ok: true, caption });
    }
    if (req.method === 'POST' && parts[2] === 'sequence') {
      const body = await readBody(req);
      const prompt = String(body.prompt || '').trim().slice(0, 600);
      const days = Math.min(14, Math.max(1, Number(body.days) || 7));
      const time = /^\d{2}:\d{2}$/.test(String(body.time || '')) ? body.time : '12:00';
      if (prompt.length < 5) return sendJson(res, 400, { ok: false, error: 'Descreva o modelo dos posts.' });
      const created = [];
      const errors = [];
      for (let i = 0; i < days; i += 1) {
        try {
          const buffer = await generateCreativeImage(workspace,
            prompt + ' (variação ' + (i + 1) + ' da sequência, mesma identidade visual, cena diferente)');
          const mediaUrl = await saveCreativeMedia(req, user, workspace, buffer);
          const caption = (await generateCaption(workspace, prompt, i)) || fallbackCaption(workspace, prompt);
          const when = new Date();
          when.setDate(when.getDate() + i + 1);
          const [hh, mm] = time.split(':').map(Number);
          when.setHours(hh, mm, 0, 0);
          const sch = { id: uid('sch'), workspaceId: workspace.id, type: 'post', mediaUrl,
            caption: caption || prompt, scheduledAt: when.toISOString(), status: 'agendado',
            createdAt: now(), createdBy: user.id, aiGenerated: true };
          db.schedules.unshift(sch);
          created.push({ id: sch.id, scheduledAt: sch.scheduledAt });
        } catch (err) {
          errors.push('Dia ' + (i + 1) + ': ' + err.message);
          break;
        }
      }
      audit(user, 'creative.sequence', created.length + ' post(s) com IA programados em "' + workspace.name + '".', workspace.id);
      saveDb();
      return sendJson(res, created.length ? 201 : 502, { ok: created.length > 0, created, errors,
        error: created.length ? undefined : errors[0] });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }


  if (resource === 'usage') {
    if (req.method === 'GET' && !parts[2]) {
      const month = String(url.searchParams.get('month') || monthKey(now())).slice(0, 7);
      const list = user.role === 'admin' ? db.workspaces : [workspace];
      return sendJson(res, 200, { month, prices: usagePrices(),
        workspaces: list.map((w) => ({ id: w.id, name: w.name, limits: w.usageLimits || {},
          planName: (workspacePlan(w) || {}).name || null, aiUsage: aiUsageStatus(w),
          summary: usageSummary(w.id, month) })) });
    }
    if (req.method === 'PUT' && !parts[2]) {
      if (user.role !== 'admin') return sendJson(res, 403, { ok: false, error: 'Apenas o super admin.' });
      const body = await readBody(req);
      if (body.prices && typeof body.prices === 'object') {
        const prices = usagePrices();
        for (const k of Object.keys(prices)) {
          if (body.prices[k] != null) prices[k] = Math.max(0, Number(body.prices[k]) || 0);
        }
      }
      if (Array.isArray(body.limits)) {
        for (const item of body.limits) {
          const w = db.workspaces.find((x) => x.id === item.workspaceId);
          if (!w) continue;
          w.usageLimits = { monthlyTokens: Math.max(0, Number(item.monthlyTokens) || 0),
            monthlyImages: Math.max(0, Number(item.monthlyImages) || 0),
            monthlyWhatsapp: Math.max(0, Number(item.monthlyWhatsapp) || 0) };
        }
      }
      audit(user, 'usage.config', 'Preços/limites de uso atualizados.', workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'subscription') {
    const b = billingSettings();
    const plans = planCatalog();
    const sub = workspaceSubscription(workspace);
    if (req.method === 'GET' && !parts[2]) {
      return sendJson(res, 200, {
        subscription: sub ? { status: sub.status, value: sub.value, planName: sub.planName || b.planName,
          planId: sub.planId || null,
          nextDueDate: sub.nextDueDate || '', lastPaymentStatus: sub.lastPaymentStatus || '' } : null,
        aiUsage: aiUsageStatus(workspace),
        billingBlock: workspaceBlockInfo(workspace),
        manualUnlockUntil: workspace.manualUnlockUntil || null,
        plans,
        payments: (db.payments || []).filter((p) => p.workspaceId === workspace.id).slice(0, 24)
          .map((p) => ({ status: p.status, value: p.value, dueDate: p.dueDate,
            invoiceUrl: p.invoiceUrl, billingType: p.billingType })),
      });
    }
    if (req.method === 'POST' && parts[2] === 'cancel') {
      if (!sub || !sub.subscriptionId) return sendJson(res, 404, { ok: false, error: 'Nenhuma assinatura ativa encontrada.' });
      if (b.apiKey) {
        const r = await asaasFetch(`/subscriptions/${encodeURIComponent(sub.subscriptionId)}`, { method: 'DELETE' });
        if (!r.ok && r.status !== 404) return sendJson(res, 502, { ok: false, error: asaasError(r.data, r.status) });
      }
      sub.status = 'cancelled';
      sub.cancelledAt = now();
      sub.updatedAt = now();
      audit(user, 'billing.cancelled_by_client', `"${workspace.name}" cancelou a assinatura.`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, message: 'Assinatura cancelada. Você mantém o acesso até o fim do período já pago.' });
    }
    if (req.method === 'POST' && parts[2] === 'change-plan') {
      const body = await readBody(req);
      const plan = plans.find((p) => p.id === String(body.planId || ''));
      if (!plan) return sendJson(res, 400, { ok: false, error: 'Plano não encontrado.' });
      if (!sub || !sub.subscriptionId) return sendJson(res, 404, { ok: false, error: 'Nenhuma assinatura ativa encontrada.' });
      if (b.apiKey) {
        const r = await asaasFetch(`/subscriptions/${encodeURIComponent(sub.subscriptionId)}`, {
          method: 'PUT', body: { value: Number(plan.value), description: plan.name, updatePendingPayments: true } });
        if (!r.ok) return sendJson(res, 502, { ok: false, error: asaasError(r.data, r.status) });
      }
      sub.value = Number(plan.value);
      sub.planName = 'Techne Automações ' + plan.name;
      sub.planId = plan.id;
      // Não reativa sem pagamento: cancelled/past_due só volta a active
      // quando o Asaas confirmar (webhook) ou o admin liberar manualmente.
      sub.updatedAt = now();
      audit(user, 'billing.plan_changed', `"${workspace.name}" mudou para o plano ${plan.name}.`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, message: `Plano alterado para ${plan.name}. O novo valor vale já na próxima fatura.` });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'admin' && parts[2] === 'billing') {
    if (user.role !== 'admin') return sendJson(res, 403, { ok: false, error: 'Apenas o super admin.' });
    const b = billingSettings();
    if (req.method === 'GET' && !parts[3]) {
      void syncBillingSubscriptions('financeiro');
      return sendJson(res, 200, {
        billing: { enabled: Boolean(b.enabled), environment: b.environment,
          planName: b.planName, planValue: b.planValue, hasApiKey: Boolean(b.apiKey),
          hasWebhookToken: Boolean(b.webhookToken),
          webhookUrl: (process.env.APP_URL || 'https://automacoes.technedigital.com.br') + '/webhook/asaas',
          plans: Array.isArray(b.plans) ? b.plans : [], planCatalog: planCatalog(),
          creativeAi: { provider: creativeAiSettings().provider, model: creativeAiSettings().model,
            effectiveModel: creativeAiSettings().model ||
              IMAGE_DEFAULT_MODEL[creativeAiSettings().provider] || IMAGE_DEFAULT_MODEL.gemini,
            hasApiKey: Boolean(creativeAiSettings().apiKey), useAgentToken: Boolean(creativeAiSettings().useAgentToken) },
          baseAiPosts: Boolean(b.baseAiPosts),
          lastSync: (db.settings && db.settings.billingSync) || null,
          workspaceAsaas: { workspaceName: workspace.name,
            environment: getIntegrations(workspace).asaas.environment || 'sandbox',
            hasApiKey: Boolean(getIntegrations(workspace).asaas.apiKey),
            hasWebhookToken: Boolean(getIntegrations(workspace).asaas.webhookToken) },
          social: { googleClientId: (db.settings.social || {}).googleClientId || '',
            hasGoogleSecret: Boolean((db.settings.social || {}).googleClientSecret),
            googleRedirectUri: (process.env.APP_URL || 'https://automacoes.technedigital.com.br') + '/auth/google/callback' } },
        subscriptions: (db.subscriptions || []).map((sub) => {
          const ws = db.workspaces.find((w) => w.id === sub.workspaceId);
          return { ...sub,
            workspaceName: (ws || {}).name || '',
            workspaceActive: Boolean((ws || {}).active),
            billingBlock: ws ? workspaceBlockInfo(ws) : null,
            manualUnlockUntil: (ws && ws.manualUnlockUntil) || null,
            manualBlock: Boolean(ws && ws.manualBlock) };
        }),
        payments: (db.payments || []).slice(0, 100).map((p) => ({
          ...p,
          workspaceName: (db.workspaces.find((w) => w.id === p.workspaceId) || {}).name || '',
        })),
      });
    }
    if (req.method === 'PUT' && !parts[3]) {
      const body = await readBody(req);
      const keyProblem = asaasKeyProblem(body.apiKey);
      if (keyProblem) return sendJson(res, 400, { ok: false, error: keyProblem });
      b.enabled = Boolean(body.enabled);
      b.environment = body.environment === 'production' ? 'production' : 'sandbox';
      b.planName = String(body.planName || 'Plano Techne Automações').trim().slice(0, 120);
      b.planValue = Math.max(1, Number(body.planValue) || 147);
      if (cleanAsaasKey(body.apiKey)) b.apiKey = cleanAsaasKey(body.apiKey);
      if (body.clearApiKey) b.apiKey = '';
      if (String(body.webhookToken || '').trim()) b.webhookToken = String(body.webhookToken).trim();
      if (body.clearWebhookToken) b.webhookToken = '';
      if (Array.isArray(body.plans)) {
        b.plans = body.plans.slice(0, 10).map((p, i) => ({
          id: String(p.id || ('plano-' + (i + 1))).slice(0, 40),
          name: String(p.name || '').trim().slice(0, 80),
          value: Math.max(1, Number(p.value) || 0),
          description: String(p.description || '').trim().slice(0, 200),
          aiPosts: Boolean(p.aiPosts),
        })).filter((p) => p.name && p.value > 0);
      }
      if (body.baseAiPosts != null) b.baseAiPosts = Boolean(body.baseAiPosts);
      if (Array.isArray(body.planCatalog) && body.planCatalog.length) {
        const seen = new Set();
        b.planCatalog = body.planCatalog.slice(0, 6).map((p, i) => sanitizePlan(p, i))
          .filter((p) => p.name && p.value > 0 && !seen.has(p.id) && seen.add(p.id));
        if (!b.planCatalog.length) b.planCatalog = DEFAULT_PLAN_CATALOG.map((p, i) => sanitizePlan(p, i));
      }
      if (body.creativeAi && typeof body.creativeAi === 'object') {
        const c = creativeAiSettings();
        c.provider = ['gemini', 'openai', 'claude'].includes(body.creativeAi.provider) ? body.creativeAi.provider : 'gemini';
        c.model = String(body.creativeAi.model || '').trim().slice(0, 80);
        c.useAgentToken = Boolean(body.creativeAi.useAgentToken);
        if (String(body.creativeAi.apiKey || '').trim()) c.apiKey = String(body.creativeAi.apiKey).trim();
        if (body.creativeAi.clearApiKey) c.apiKey = '';
      }
      if (!db.settings.social) db.settings.social = { googleClientId: '', googleClientSecret: '' };
  if (!db.settings.creativeAi) db.settings.creativeAi = { provider: 'gemini', apiKey: '', model: '', useAgentToken: true };
      if (body.googleClientId != null) db.settings.social.googleClientId = String(body.googleClientId).trim();
      if (String(body.googleClientSecret || '').trim()) {
        db.settings.social.googleClientSecret = String(body.googleClientSecret).trim();
      }
      audit(user, 'billing.settings_updated', 'Configuração do Asaas atualizada.');
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[3] === 'copy-from-workspace') {
      const body = await readBody(req).catch(() => ({}));
      const cfg = getIntegrations(workspace).asaas || {};
      if (!cfg.apiKey) return sendJson(res, 400, { ok: false,
        error: 'O card Asaas em Integrações do espaço "' + workspace.name + '" está vazio. Preencha a chave lá primeiro ou cole a chave aqui no Financeiro.' });
      const problem = asaasKeyProblem(cfg.apiKey);
      if (problem) return sendJson(res, 400, { ok: false, error: 'A chave do card Asaas não pôde ser reaproveitada: ' + problem });
      b.apiKey = cleanAsaasKey(cfg.apiKey);
      if (String(cfg.webhookToken || '').trim()) b.webhookToken = String(cfg.webhookToken).trim();
      b.environment = cfg.environment === 'production' ? 'production' : 'sandbox';
      if (body.enableSignup === true) b.enabled = true;
      audit(user, 'billing.copied_from_workspace',
        'Chave/token/ambiente do Asaas copiados do card de Integrações do espaço "' + workspace.name + '" para a assinatura' +
        (body.enableSignup === true ? ', com cadastro online ligado.' : '.'));
      saveDb();
      return sendJson(res, 200, { ok: true, workspaceName: workspace.name,
        environment: b.environment, hasWebhookToken: Boolean(b.webhookToken), enabled: Boolean(b.enabled) });
    }
    if (req.method === 'POST' && parts[3] === 'test') {
      const body = await readBody(req).catch(() => ({}));
      const r = await testAsaasConnection(cleanAsaasKey(body.apiKey) || b.apiKey, body.environment || b.environment);
      if (r.status !== 200) return sendJson(res, r.status, { ok: false, error: r.error });
      return sendJson(res, 200, { ok: true, environment: r.environment });
    }
    if (req.method === 'POST' && parts[3] === 'sync') {
      if (!b.apiKey) return sendJson(res, 400, { ok: false, error: 'Configure a chave do Asaas primeiro.' });
      const r = await syncBillingSubscriptions('manual', true);
      return sendJson(res, 200, { ok: true, updated: r.updated, activated: r.activated,
        details: r.details || [], message: r.message || '' });
    }
    if (req.method === 'POST' && parts[3] === 'verify') {
      if (!b.apiKey) return sendJson(res, 400, { ok: false, error: 'Configure a chave do Asaas primeiro.' });
      const body = await readBody(req).catch(() => ({}));
      const targetWs = db.workspaces.find((w) => w.id === String(body.workspaceId || ''));
      const targetSub = targetWs &&
        (db.subscriptions || []).find((x) => x.workspaceId === targetWs.id);
      if (!targetWs || !targetSub) {
        return sendJson(res, 404, { ok: false, error: 'Assinatura não encontrada.' });
      }
      const r = await syncBillingSubscriptions('verificar-agora', true, targetWs.id);
      const detail = (r.details || [])[0] || {};
      const isActive = targetSub.status === 'active' && targetWs.active;
      return sendJson(res, 200, { ok: true, activated: r.activated,
        status: targetSub.status, workspaceActive: Boolean(targetWs.active),
        message: isActive
          ? 'Pagamento confirmado: "' + targetWs.name + '" está aprovado e ativo.'
          : (detail.message || r.message || 'Ainda sem pagamento confirmado no Asaas.') +
            (detail.error ? ' Diagnóstico: ' + detail.error : '') });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'me' && req.method === 'GET') {
    return sendJson(res, 200, {
      user: publicUser(user),
      workspace: publicWorkspace(workspace),
      workspaces: user.role === 'admin' ? db.workspaces.map(publicWorkspace) : undefined,
      database: user.role === 'admin' ? databaseKind() : undefined,
      encryption: user.role === 'admin' ? encryptionStatus() : undefined,
      billingBlock: user.role === 'admin' ? null : workspaceBlockInfo(workspace),
      mustSetup2fa: mustSetup2fa(user),
    });
  }

  if (resource === 'change-password' && req.method === 'POST') {
    const body = await readBody(req);
    if (!verifyPassword(body.currentPassword, user)) {
      return sendJson(res, 401, { ok: false, error: 'Senha atual incorreta.' });
    }
    const next = String(body.newPassword || '');
    const pwError = strongPasswordError(next);
    if (pwError) return sendJson(res, 400, { ok: false, error: pwError });
    const { salt, passwordHash } = hashPassword(next);
    user.salt = salt; user.passwordHash = passwordHash; user.mustChangePassword = false;
    ensureStateShape();
    for (const rec of db.sessions) {
      if (rec.userId === user.id && !rec.revokedAt) rec.revokedAt = now();
    }
    audit(user, 'auth.password_changed', `${user.email} trocou a própria senha (outras sessões revogadas).`);
    const cookie = sessionCookie(user, req);
    saveDb();
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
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
        isAdminWorkspace: false, createdAt: now(), instagram: emptyInstagram(), integrations: emptyIntegrations(),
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
      void sendTemplateMail('welcome', valid.email,
        { nome: valid.name, empresa: workspaceName, link: appBaseUrl() + '/' });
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
        if (body.manualUnlock === true && !ws.isAdminWorkspace) {
          ws.manualUnlockUntil = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
          ws.manualBlock = false;
          audit(user, 'billing.manual_unlock', `"${ws.name}" liberado manualmente por 7 dias.`, ws.id);
        }
        if (body.manualBlock === true && !ws.isAdminWorkspace) {
          ws.manualBlock = true;
          ws.manualUnlockUntil = null;
          audit(user, 'billing.manual_block', `"${ws.name}" bloqueado manualmente pelo admin.`, ws.id);
        }
        if (body.manualBlock === false && ws.manualBlock) {
          ws.manualBlock = false;
          audit(user, 'billing.manual_unblock', `Bloqueio manual de "${ws.name}" removido.`, ws.id);
        }
        saveDb();
        return sendJson(res, 200, { client: publicWorkspace(ws) });
      }
      if (req.method === 'POST' && parts[4] === 'delete-workspace') {
        if (ws.isAdminWorkspace) {
          return sendJson(res, 400, { ok: false, error: 'O espaço da Techne não pode ser excluído.' });
        }
        if (!ws.deletionRequested) {
          return sendJson(res, 409, { ok: false,
            error: 'Este cliente não solicitou exclusão. A exclusão definitiva só acontece após o pedido do dono.' });
        }
        const body = await readBody(req);
        if (String(body.confirm || '') !== 'EXCLUIR') {
          return sendJson(res, 400, { ok: false, error: 'Confirme digitando EXCLUIR.' });
        }
        const counts = deleteWorkspaceData(ws, user);
        saveDb();
        return sendJson(res, 200, { ok: true, counts,
          message: 'Workspace e dados excluídos definitivamente.' });
      }
      if (req.method === 'POST' && parts[4] === 'delete-request' && parts[5] === 'cancel') {
        ws.deletionRequested = null;
        audit(user, 'privacy.deletion_request_cancelled',
          `Solicitação de exclusão de "${ws.name}" cancelada pelo admin.`, ws.id);
        saveDb();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && parts[4] === 'users') {
        const rawBody = await readBody(req);
        req._parsedBodyRole = rawBody.clientRole;
        const valid = validateNewUser(rawBody);
        if (valid.error) return sendJson(res, 400, { ok: false, error: valid.error });
        const { salt, passwordHash } = hashPassword(valid.password);
        const bodyRole = req._parsedBodyRole;
        const newUser = {
          id: uid('user'), workspaceId: ws.id, role: ws.isAdminWorkspace ? 'admin' : 'client',
          clientRole: ['owner', 'attendant', 'viewer'].includes(bodyRole) ? bodyRole : 'owner',
          name: valid.name, email: valid.email, salt, passwordHash, active: true,
          mustChangePassword: true, createdAt: now(), lastLoginAt: null,
        };
        db.users.push(newUser);
        audit(user, 'admin.user_created', `Usuário ${valid.email} criado em "${ws.name}".`, ws.id);
        saveDb();
        return sendJson(res, 201, { user: publicUser(newUser) });
      }
    }
    if (parts[2] === 'users' && parts[3] && req.method === 'PATCH') {
      const target = db.users.find((u) => u.id === parts[3]);
      if (!target) return sendJson(res, 404, { ok: false, error: 'Usuário não encontrado.' });
      const body = await readBody(req);
      if (body.clientRole != null) {
        if (target.role === 'admin') return sendJson(res, 400, { ok: false, error: 'Super admin não tem papel de cliente.' });
        if (!['owner', 'attendant', 'viewer'].includes(body.clientRole)) {
          return sendJson(res, 400, { ok: false, error: 'Papel inválido (owner, attendant ou viewer).' });
        }
        target.clientRole = body.clientRole;
        audit(user, 'admin.user_role', `Papel de ${target.email} alterado para ${body.clientRole}.`, target.workspaceId);
      }
      if (typeof body.active === 'boolean' && target.id !== user.id) {
        target.active = body.active;
        if (!body.active) {
          for (const rec of db.sessions || []) {
            if (rec.userId === target.id && !rec.revokedAt) rec.revokedAt = now();
          }
        }
        audit(user, body.active ? 'admin.user_activated' : 'admin.user_deactivated',
          `Usuário ${target.email} ${body.active ? 'ativado' : 'desativado'}.`, target.workspaceId);
      }
      saveDb();
      return sendJson(res, 200, { user: publicUser(target) });
    }
    if (parts[2] === 'audit' && parts[3] === 'export' && req.method === 'GET') {
      ensureStateShape();
      const format = url.searchParams.get('format') === 'json' ? 'json' : 'csv';
      audit(user, 'admin.audit_exported', `Auditoria exportada (${format}) pelo administrador.`);
      saveDb();
      const stamp = new Date().toISOString().slice(0, 10);
      if (format === 'json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="techne-auditoria-${stamp}.json"`,
          'X-Content-Type-Options': 'nosniff' });
        return res.end(JSON.stringify({ exportedAt: now(), audit: db.audit, accessLog: db.accessLog }, null, 2));
      }
      const csvCell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      const rows = [['tipo', 'quando', 'quem', 'acao_ou_resultado', 'detalhe', 'ip', 'dispositivo', 'workspaceId']];
      for (const a of db.audit) rows.push(['evento', a.at, a.userEmail, a.action, a.detail, a.ip || '', a.userAgent || '', a.workspaceId || '']);
      for (const a of db.accessLog) rows.push(['acesso', a.at, a.email, a.ok ? 'login_ok' : 'login_recusado', a.reason || '', a.ip || '', a.userAgent || '', '']);
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="techne-auditoria-${stamp}.csv"`,
        'X-Content-Type-Options': 'nosniff' });
      return res.end('\uFEFF' + rows.map((r) => r.map(csvCell).join(';')).join('\r\n'));
    }
    if (parts[2] === 'audit' && req.method === 'GET' && !parts[3]) {
      ensureStateShape();
      return sendJson(res, 200, { audit: db.audit.slice(0, 200), auditTotal: db.audit.length,
        auditRetention: db.settings.security.auditRetention,
        accessLog: db.accessLog.slice(0, 100), database: databaseKind(),
        encryption: encryptionStatus() });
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
      campaignsActive: campaigns.filter((c) => c.active && c.status !== 'draft').length,
      conversationsTotal: conversations.length,
      leadsTotal: leads.length,
      leadsToday: leads.filter((l) => (l.createdAt || '').startsWith(today)).length,
      series,
      recentLeads: leads.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 10),
      recentConversations: conversations.slice(0, 5).map((c) => publicConversation(c)),
    });
  }

  /* ---------- campanhas ---------- */
  if (resource === 'campaigns') {
    if (req.method === 'GET' && !parts[2]) {
      return sendJson(res, 200, { campaigns: db.campaigns.filter((c) => c.workspaceId === workspace.id),
        channelAccounts: channelAccounts(workspace) });
    }
    if (req.method === 'POST' && !parts[2]) {
      const body = await readBody(req);
      const campaign = sanitizeCampaign(body, workspace.id);
      if (body._mode === 'draft') {
        campaign.status = 'draft';
        campaign.active = false;
        campaign.draft = campaignDraftOf(campaign);
        campaign.publishedAt = null;
      } else {
        campaign.status = 'published';
        campaign.draft = null;
        campaign.publishedAt = now();
      }
      db.campaigns.unshift(campaign);
      audit(user, campaign.status === 'draft' ? 'campaign.draft_created' : 'campaign.created',
        `Campanha "${campaign.name}" ${campaign.status === 'draft' ? 'salva como rascunho' : 'criada e publicada'} em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 201, { campaign });
    }
    const campaign = db.campaigns.find((c) => c.id === parts[2]);
    if (!inScope(campaign, workspace)) return sendJson(res, 404, { ok: false, error: 'Campanha não encontrada.' });
    if (req.method === 'GET') return sendJson(res, 200, { campaign });
    if (req.method === 'PUT') {
      const body = await readBody(req);
      const updated = sanitizeCampaign(body, workspace.id, campaign);
      if (body._mode === 'draft') {
        if (campaign.status === 'draft') {
          updated.status = 'draft';
          updated.active = false;
          updated.draft = campaignDraftOf(updated);
          updated.publishedAt = null;
          db.campaigns[db.campaigns.indexOf(campaign)] = updated;
          audit(user, 'campaign.draft_saved', `Rascunho de "${updated.name}" salvo em "${workspace.name}".`, workspace.id);
          saveDb();
          return sendJson(res, 200, { campaign: updated });
        }
        campaign.draft = campaignDraftOf(updated);
        campaign.updatedAt = now();
        audit(user, 'campaign.draft_saved',
          `Rascunho de "${campaign.name}" salvo (versão publicada continua no ar) em "${workspace.name}".`, workspace.id);
        saveDb();
        return sendJson(res, 200, { campaign });
      }
      updated.status = 'published';
      updated.draft = null;
      updated.publishedAt = now();
      db.campaigns[db.campaigns.indexOf(campaign)] = updated;
      audit(user, 'campaign.published', `Campanha "${updated.name}" publicada em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { campaign: updated });
    }
    if (req.method === 'POST' && parts[3] === 'publish') {
      if (campaign.draft) {
        campaign.name = campaign.draft.name;
        campaign.trigger = campaign.draft.trigger;
        campaign.steps = campaign.draft.steps;
        campaign.includeCalendarLink = Boolean(campaign.draft.includeCalendarLink);
        campaign.accountKeys = campaign.draft.accountKeys || [];
      }
      campaign.status = 'published';
      campaign.draft = null;
      campaign.active = true;
      campaign.publishedAt = now();
      campaign.updatedAt = now();
      audit(user, 'campaign.published', `Campanha "${campaign.name}" publicada e ativada em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { campaign });
    }
    if (req.method === 'POST' && parts[3] === 'discard-draft') {
      if (campaign.status === 'draft') {
        db.campaigns = db.campaigns.filter((c) => c.id !== campaign.id);
        audit(user, 'campaign.draft_discarded', `Rascunho "${campaign.name}" descartado em "${workspace.name}".`, workspace.id);
        saveDb();
        return sendJson(res, 200, { ok: true, deleted: true });
      }
      campaign.draft = null;
      campaign.updatedAt = now();
      audit(user, 'campaign.draft_discarded',
        `Rascunho de "${campaign.name}" descartado (publicada mantida) em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { campaign });
    }
    if (req.method === 'DELETE') {
      db.campaigns = db.campaigns.filter((c) => c.id !== campaign.id);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[3] === 'toggle') {
      if (campaign.status === 'draft') {
        return sendJson(res, 400, { ok: false, error: 'Este fluxo ainda é rascunho. Publique para ativar.' });
      }
      campaign.active = !campaign.active;
      campaign.updatedAt = now();
      audit(user, campaign.active ? 'campaign.activated' : 'campaign.paused',
        `Campanha "${campaign.name}" ${campaign.active ? 'ativada' : 'pausada'} em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { campaign });
    }
  }


  /* ---------- reuniões agendadas (IA/manual) ---------- */
  if (resource === 'meetings') {
    if (!Array.isArray(db.meetings)) db.meetings = [];
    if (req.method === 'GET' && parts[2] && parts[3] === 'ics') {
      const m = db.meetings.find((x) => x.id === parts[2] && x.workspaceId === workspace.id);
      if (!m) return sendJson(res, 404, { ok: false, error: 'Reunião não encontrada.' });
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'attachment; filename="reuniao-techne.ics"' });
      return res.end(meetingIcs(m));
    }
    if (req.method === 'GET' && !parts[2]) {
      const cal = getIntegrations(workspace).calendar || {};
      return sendJson(res, 200, {
        meetings: db.meetings.filter((m) => m.workspaceId === workspace.id)
          .sort((a,b)=>String(a.startsAt).localeCompare(String(b.startsAt))).map(publicMeeting),
        calendarConfigured: Boolean(cal.link || cal.icalUrl || cal.calendlyToken),
        calendarLink: cal.link || '',
        leads: db.leads.filter((l)=>l.workspaceId===workspace.id).slice(0,200)
          .map((l)=>({id:l.id,nome:l.nome||l.username||'',whatsapp:l.whatsapp||'',email:l.email||''})),
      });
    }
    if (req.method === 'POST' && !parts[2]) {
      const body = await readBody(req);
      const r = upsertMeeting(workspace, { ...body, origin: 'manual', forceNew: Boolean(body.forceNew) }, user);
      if (r.error) return sendJson(res, 422, { ok: false, error: r.error });
      return sendJson(res, 201, { ok: true, meeting: publicMeeting(r.meeting),
        duplicated: Boolean(r.duplicated), conflict: r.conflict || null });
    }
    const m = db.meetings.find((x) => x.id === parts[2] && x.workspaceId === workspace.id);
    if (!m) return sendJson(res, 404, { ok: false, error: 'Reunião não encontrada.' });
    if (req.method === 'PUT') {
      const body = await readBody(req);
      if (body.status && MEETING_STATUSES.includes(body.status)) m.status = body.status;
      if (body.startsAt) {
        const start = meetingWhen(body.startsAt);
        if (!start) return sendJson(res, 422, { ok: false, error: 'Data/hora inválidas.' });
        const dur = new Date(m.endsAt) - new Date(m.startsAt);
        m.startsAt = start.toISOString();
        m.endsAt = body.endsAt && meetingWhen(body.endsAt) ? meetingWhen(body.endsAt).toISOString()
          : new Date(start.getTime() + (Number(body.durationMinutes) ? Number(body.durationMinutes)*60000 : dur)).toISOString();
        m.reminder1hSentAt = null; m.reminderAtSentAt = null;
        if (m.status === 'cancelada') m.status = 'agendada';
      }
      for (const k of ['name','title','meetingLink','notes','phone','email']) {
        if (body[k] != null) m[k] = String(body[k]).slice(0, k==='notes'?1000:500);
      }
      const conflict = meetingConflict(workspace.id, new Date(m.startsAt), new Date(m.endsAt), m.id);
      m.conflictWith = conflict ? conflict.id : '';
      m.updatedAt = now();
      audit(user, 'meeting.updated', 'Reunião atualizada em "' + workspace.name + '": ' +
        (m.name||'lead') + ' · ' + fmtMeetingWhen(m.startsAt) + ' · ' + m.status + '.', workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, meeting: publicMeeting(m),
        conflict: conflict ? publicMeeting(conflict) : null });
    }
    if (req.method === 'DELETE') {
      db.meetings = db.meetings.filter((x) => x.id !== m.id);
      audit(user, 'meeting.deleted', 'Reunião excluída em "' + workspace.name + '".', workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
  }

  /* ---------- leads e conversas ---------- */
  if (resource === 'leads') {
    if (req.method === 'GET') {
      const leads = db.leads.filter((l) => l.workspaceId === workspace.id).map((l) => {
        const conv = db.conversations.find((c) => c.id === l.conversationId);
        return { ...l, stage: l.stage || 'novo', meetings: (db.meetings||[]).filter((m)=>m.workspaceId===workspace.id&&(m.leadId===l.id||(l.conversationId&&m.conversationId===l.conversationId))).sort((a,b)=>String(a.startsAt).localeCompare(String(b.startsAt))).map(publicMeeting),
          optOut: Boolean(l.optOut) || optedOutForConversation(conv),
          channel: l.channel || (conv && conv.channel) || '',
          conversation: conv ? { channel: conv.channel, username: conv.username,
            data: (conv.state && conv.state.data) || {},
            messages: (conv.messages || []).slice(-30) } : null };
      });
      return sendJson(res, 200, { leads });
    }
    if (req.method === 'PUT' && parts[2]) {
      const lead = db.leads.find((l) => l.id === parts[2]);
      if (!inScope(lead, workspace)) return sendJson(res, 404, { ok: false, error: 'Lead não encontrado.' });
      const body = await readBody(req);
      const stages = ['novo', 'em_atendimento', 'qualificado', 'agendado', 'ganho', 'perdido'];
      if (body.stage && stages.includes(body.stage)) lead.stage = body.stage;
      if (body.notes != null) lead.notes = String(body.notes).slice(0, 2000);
      lead.updatedAt = now();
      saveDb();
      return sendJson(res, 200, { ok: true, lead });
    }
    if (req.method === 'DELETE' && parts[2]) {
      const lead = db.leads.find((l) => l.id === parts[2]);
      if (!inScope(lead, workspace)) return sendJson(res, 404, { ok: false, error: 'Lead não encontrado.' });
      const conv = db.conversations.find((c) => c.id === lead.conversationId);
      const removed = deletePersonData(workspace, {
        phone: lead.whatsapp, email: lead.email, username: lead.username,
        instagramId: conv && conv.channel === 'instagram' ? conv.userId : '' },
        lead.conversationId ? [lead.conversationId] : []);
      audit(user, 'privacy.lead_deleted',
        `Lead excluído a pedido em "${workspace.name}" ` +
        `(${removed.contacts} contato(s) e ${removed.conversations} conversa(s) vinculados também apagados).`,
        workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, removed });
    }
    if (req.method === 'POST' && parts[2] && parts[3] === 'whatsapp') {
      const lead = db.leads.find((l) => l.id === parts[2]);
      if (!inScope(lead, workspace)) return sendJson(res, 404, { ok: false, error: 'Lead não encontrado.' });
      const body = await readBody(req);
      const message = String(body.message || '').trim().slice(0, 1000);
      if (!message) return sendJson(res, 400, { ok: false, error: 'Escreva a mensagem para enviar no WhatsApp.' });
      const digits = String(lead.whatsapp || '').replace(/\D/g, '');
      if (!digits) return sendJson(res, 400, { ok: false, error: 'Este lead não tem WhatsApp coletado.' });
      if (lead.optOut || isOptedOut(workspace.id, { phone: digits, email: lead.email })) {
        return sendJson(res, 403, { ok: false,
          error: 'Esta pessoa pediu para parar de receber mensagens (opt-out). Envio bloqueado.' });
      }
      const wa = getIntegrations(workspace).whatsapp;
      if (!wa.phoneNumberId || !wa.token) {
        return sendJson(res, 400, { ok: false,
          error: 'WhatsApp ainda não conectado. Configure em Integrações ou fale com a Techne.' });
      }
      const to = digits.length <= 11 ? '55' + digits : digits;
      try {
        const { ok, status, data } = await graphFetch(`/${encodeURIComponent(wa.phoneNumberId)}/messages`, {
          method: 'POST', token: wa.token,
          body: { messaging_product: 'whatsapp', to, type: 'text', text: { body: message } },
        });
        if (!ok) {
          return sendJson(res, 502, { ok: false,
            error: 'A Meta recusou o envio (' + graphErrorDetail(data, status) + '). ' +
              'Mensagem de texto livre só funciona dentro da janela de 24h após a última mensagem do contato; ' +
              'fora dela é preciso um template aprovado.' });
        }
        audit(user, 'whatsapp.sent', `Mensagem de WhatsApp enviada a um lead em "${workspace.name}".`, workspace.id);
        saveDb();
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: 'Falha de rede ao enviar pelo WhatsApp. Tente de novo em instantes.' });
      }
    }
  }
  if (resource === 'products') {
    if (!Array.isArray(db.products)) db.products = [];
    if (req.method === 'GET') {
      return sendJson(res, 200, { products: db.products.filter((pr) => pr.workspaceId === workspace.id),
        asaasConfigured: Boolean(getIntegrations(workspace).asaas.apiKey) });
    }
    if (req.method === 'POST' && !parts[2]) {
      const body = await readBody(req);
      const name = String(body.name || '').trim().slice(0, 120);
      const price = Number(body.price);
      if (!name || !(price > 0)) return sendJson(res, 400, { ok: false, error: 'Informe nome e preço válido do produto/serviço.' });
      const product = { id: uid('prod'), workspaceId: workspace.id, name, price: Math.round(price * 100) / 100,
        description: String(body.description || '').slice(0, 300), active: body.active !== false,
        createdAt: now(), updatedAt: now() };
      db.products.unshift(product);
      audit(user, 'sales.product_created', `Produto "${name}" criado em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, product });
    }
    const product = db.products.find((pr) => pr.id === parts[2] && pr.workspaceId === workspace.id);
    if (!product) return sendJson(res, 404, { ok: false, error: 'Produto não encontrado.' });
    if (req.method === 'PUT') {
      const body = await readBody(req);
      if (body.name != null) product.name = String(body.name).trim().slice(0, 120) || product.name;
      if (body.price != null && Number(body.price) > 0) product.price = Math.round(Number(body.price) * 100) / 100;
      if (body.description != null) product.description = String(body.description).slice(0, 300);
      if (body.active != null) product.active = Boolean(body.active);
      product.updatedAt = now();
      saveDb();
      return sendJson(res, 200, { ok: true, product });
    }
    if (req.method === 'DELETE') {
      db.products = db.products.filter((pr) => pr.id !== product.id);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
  }
  if (resource === 'orders') {
    if (!Array.isArray(db.orders)) db.orders = [];
    if (req.method === 'GET') {
      return sendJson(res, 200, { orders: db.orders.filter((o) => o.workspaceId === workspace.id) });
    }
    if (req.method === 'POST' && !parts[2]) {
      const body = await readBody(req);
      const product = db.products.find((pr) => pr.id === body.productId && pr.workspaceId === workspace.id && pr.active);
      if (!product) return sendJson(res, 404, { ok: false, error: 'Produto não encontrado ou inativo.' });
      const conv = body.conversationId
        ? db.conversations.find((c) => c.id === body.conversationId && c.workspaceId === workspace.id) : null;
      const created = await createPixOrder(workspace, conv, product);
      if (!created.ok) return sendJson(res, 502, { ok: false, error: created.error });
      if (conv && conv.channel !== 'simulador') {
        const text = '🧾 Pedido: ' + product.name + ' — R$ ' + created.order.amount.toFixed(2).replace('.', ',') +
          '\nPague com Pix copia e cola:\n' + (created.order.pixPayload || created.order.invoiceUrl);
        pushMessage(conv, 'bot', text);
        saveDb();
        await sendChannelMessage(workspace, conv, text);
      }
      return sendJson(res, 200, { ok: true, order: created.order });
    }
    if (req.method === 'POST' && parts[2] && parts[3] === 'check') {
      const order = db.orders.find((o) => o.id === parts[2] && o.workspaceId === workspace.id);
      if (!order) return sendJson(res, 404, { ok: false, error: 'Pedido não encontrado.' });
      const r = await workspaceAsaasFetch(workspace, `/payments/${encodeURIComponent(order.paymentId)}`);
      if (!r.ok) return sendJson(res, 502, { ok: false, error: r.error || asaasError(r.data, r.status) });
      if (['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH'].includes(r.data.status)) await markOrderPaid(order, r.data);
      return sendJson(res, 200, { ok: true, order });
    }
  }
  if (resource === 'conversations' && parts[2] && parts[3] === 'reply' && req.method === 'POST') {
    const conv = db.conversations.find((c) => c.id === parts[2]);
    if (!inScope(conv, workspace)) return sendJson(res, 404, { ok: false, error: 'Conversa não encontrada.' });
    const body = await readBody(req);
    const text = String(body.text || '').trim().slice(0, 1000);
    if (!text) return sendJson(res, 400, { ok: false, error: 'Escreva a mensagem.' });
    const sent = await sendChannelMessage(workspace, conv, text);
    if (!sent.ok) {
      audit(user, 'conversation.reply_failed', `Resposta manual não enviada (${conv.channel}) em "${workspace.name}": ${sent.error}`, workspace.id);
      saveDb();
      return sendJson(res, sent.httpStatus || 400, { ok: false, error: sent.error || 'Não foi possível enviar. Tente de novo em instantes.' });
    }
    pushMessage(conv, 'bot', text);
    audit(user, 'conversation.reply', `Resposta manual enviada (${conv.channel}) em "${workspace.name}".`, workspace.id);
    saveDb();
    return sendJson(res, 200, { ok: true, conversation: publicConversation(conv, true, workspace) });
  }
  if (resource === 'conversations' && parts[2] && req.method === 'PUT') {
    const conv = db.conversations.find((c) => c.id === parts[2]);
    if (!inScope(conv, workspace)) return sendJson(res, 404, { ok: false, error: 'Conversa não encontrada.' });
    const body = await readBody(req);
    if (body.humanTakeover != null && Boolean(body.humanTakeover) !== Boolean(conv.humanTakeover)) {
      conv.humanTakeover = Boolean(body.humanTakeover);
      recordEvent(workspace.id, conv.humanTakeover ? 'takeover' : 'handback',
        conv.humanTakeover ? '🙋 Conversa assumida por humano' : '🤖 Conversa devolvida à automação',
        (conv.username ? '@' + conv.username : 'Conversa') + ' · ' + (EVENT_CHANNEL_LABEL[conv.channel] || conv.channel),
        conv.channel, { conversationId: conv.id, section: 'inbox' });
    }
    audit(user, 'conversation.takeover',
      `Conversa ${conv.humanTakeover ? 'assumida por humano' : 'devolvida à automação'} em "${workspace.name}".`, workspace.id);
    saveDb();
    return sendJson(res, 200, { ok: true, conversation: publicConversation(conv, true, workspace) });
  }
  if (resource === 'conversations' && req.method === 'GET') {
    if (parts[2]) {
      const conv = db.conversations.find((c) => c.id === parts[2]);
      if (!inScope(conv, workspace)) return sendJson(res, 404, { ok: false, error: 'Conversa não encontrada.' });
      if (conv.unread) { conv.unread = 0; saveDb(); }
      return sendJson(res, 200, { conversation: publicConversation(conv, true, workspace) });
    }
    const all = db.conversations.filter((c) => c.workspaceId === workspace.id);
    const accounts = channelAccounts(workspace).map((a) => ({ ...a,
      total: all.filter((c) => conversationAccountKey(c, workspace) === a.key).length,
      unread: all.filter((c) => conversationAccountKey(c, workspace) === a.key)
        .reduce((sum, c) => sum + (c.unread || 0), 0) }));
    const account = String(url.searchParams.get('account') || '');
    const q = normalize(url.searchParams.get('q') || '');
    const list = all.filter((c) => (!account || conversationAccountKey(c, workspace) === account) &&
      (!q || normalize((c.username || '') + ' ' + (c.accountLabel || '') + ' ' +
        ((c.messages[c.messages.length - 1] || {}).text || '')).includes(q)));
    return sendJson(res, 200, { accounts, selectedAccount: account,
      totalUnread: all.reduce((sum, c) => sum + (c.unread || 0), 0),
      conversations: list.map((c) => publicConversation(c, false, workspace)) });
  }

  /* ---------- simulador (dentro do workspace) ---------- */
  if (resource === 'simulator' && parts[2] === 'message' && req.method === 'POST') {
    const body = await readBody(req);
    const sessionId = String(body.sessionId || uid('sim')).slice(0, 80);
    const triggerType = body.channel === 'comment' ? 'comment' : 'direct';
    const { conversation, replies } = await handleUserMessage(workspace, {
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
        metaMissingVars: user.role === 'admin' ? metaMissingVars() : undefined,
        meta: user.role === 'admin'
          ? { appId: META_APP_ID || null, configId: META_CONFIG_ID || null, redirectUri: META_REDIRECT_URI || null }
          : undefined,
        webhookPath: '/webhook/instagram',
        webhookFields: WEBHOOK_FIELDS,
        verifyTokenConfigured: Boolean(META_VERIFY_TOKEN),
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
      const conflict = db.workspaces.find((w) => w.id !== workspace.id &&
        instagramAccountsOf(w).some((a) => String(a.accountId) === accountId));
      if (conflict) return sendJson(res, 409, { ok: false, error: 'Essa conta do Instagram já está conectada a outro cliente.' });
      if (!instagramAccountsOf(workspace).some((a) => String(a.accountId) === accountId) &&
          workspace.instagramAccounts.length >= planAccountLimits(workspace).instagram) {
        return sendJson(res, 422, { ok: false, error: accountLimitMessage('instagram', planAccountLimits(workspace).instagram) });
      }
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
      addInstagramAccount(workspace, { ...emptyInstagram(), status: 'connected', accountId, username,
        accessToken, method: 'manual', connectedAt: now() }, !workspace.instagramAccounts.length);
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
      const conflict = db.workspaces.find((w) => w.id !== workspace.id &&
        instagramAccountsOf(w).some((a) => String(a.accountId) === accountId));
      if (conflict) return sendJson(res, 409, { ok: false, error: 'Essa conta do Instagram já está conectada a outro cliente.' });
      try {
        addInstagramAccount(workspace, { ...ig, status: 'connected', accountId: String(chosen.id),
          username: chosen.username || '', connectedAt: now() }, true);
      } catch (err) { return sendJson(res, err.status || 422, { ok: false, error: err.message }); }
      workspace.instagram.availableAccounts = (ig.availableAccounts || [])
        .filter((a) => String(a.id) !== accountId);
      await subscribeInstagramWebhooks(workspace);
      audit(user, 'instagram.account_selected',
        `Conta @${ig.username || ig.accountId} selecionada em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
    if (req.method === 'POST' && parts[2] === 'primary') {
      const body = await readBody(req);
      const account = instagramAccountsOf(workspace).find((a) => String(a.accountId) === String(body.accountId || ''));
      if (!account) return sendJson(res, 404, { ok: false, error: 'Conta não encontrada neste espaço.' });
      workspace.instagramAccounts.forEach((a) => { a.primary = a === account; });
      ensureMultiAccounts(workspace); saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
    if (req.method === 'POST' && parts[2] === 'facebook-primary') {
      const body = await readBody(req);
      const page = facebookPagesOf(workspace).find((pg) => String(pg.id) === String(body.pageId || ''));
      if (!page) return sendJson(res, 404, { ok: false, error: 'Página não encontrada neste espaço.' });
      workspace.facebookPages.forEach((pg) => { pg.primary = pg === page; });
      ensureMultiAccounts(workspace); saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
    if (req.method === 'DELETE' && parts[2] === 'facebook' && parts[3]) {
      workspace.facebookPages = facebookPagesOf(workspace).filter((pg) => String(pg.id) !== String(parts[3]));
      ensureMultiAccounts(workspace); saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
    if (req.method === 'DELETE' && parts[2]) {
      workspace.instagramAccounts = instagramAccountsOf(workspace)
        .filter((a) => String(a.accountId) !== String(parts[2]));
      if (workspace.instagramAccounts.length && !workspace.instagramAccounts.some((a) => a.primary)) {
        workspace.instagramAccounts[0].primary = true;
      }
      ensureMultiAccounts(workspace);
      audit(user, 'instagram.disconnected', `Conta de Instagram desconectada de "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
    if (req.method === 'DELETE' && !parts[2]) {
      workspace.instagramAccounts = [];
      workspace.instagram = emptyInstagram();
      audit(user, 'instagram.disconnected', `Instagram desconectado de "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, workspace: publicWorkspace(workspace) });
    }
  }

  /* ---------- upload de mídia (arquivo do aparelho) ---------- */
  if (resource === 'media') {
    if (req.method === 'POST' && parts[2] === 'upload' && !parts[3]) {
      return await handleMediaUpload(req, res, url, user, workspace);
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  /* ---------- agendamentos de postagem ---------- */
  if (resource === 'schedules') {
    if (req.method === 'GET' && !parts[2]) {
      const list = db.schedules
        .filter((sch) => sch.workspaceId === workspace.id)
        .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))
        .map(publicSchedule);
      const ig = normalizeInstagram(workspace.instagram);
      return sendJson(res, 200, {
        schedules: list,
        instagramConnected: ig.status === 'connected' && Boolean(ig.accountId),
        instagramUsername: ig.username || '', instagramProfilePictureUrl: ig.profilePictureUrl || '',
        instagramAccounts: publicWorkspace(workspace).instagramAccounts,
        facebookPages: publicWorkspace(workspace).facebookPages,
        accountLimits: planAccountLimits(workspace),
      });
    }
    if (req.method === 'POST' && !parts[2]) {
      const { schedule, error } = sanitizeSchedule(await readBody(req), workspace.id);
      if (error) return sendJson(res, 400, { ok: false, error });
      if (schedule.instagramAccountId && !instagramAccountFor(workspace, schedule.instagramAccountId)) {
        return sendJson(res, 422, { ok: false, error: 'A conta de Instagram escolhida não está conectada ou está pausada pelo limite do plano.' });
      }
      if (schedule.facebookPageId && !facebookPagesOf(workspace).some((pg) => String(pg.id) === schedule.facebookPageId && !pg.paused)) {
        return sendJson(res, 422, { ok: false, error: 'A Página do Facebook escolhida não está conectada ou está pausada pelo limite do plano.' });
      }
      db.schedules.unshift(schedule);
      audit(user, 'schedule.created',
        `Agendamento (${schedule.type}) criado em "${workspace.name}" para ${schedule.scheduledAt}.`, workspace.id);
      saveDb();
      return sendJson(res, 201, { schedule: publicSchedule(schedule) });
    }
    if (req.method === 'POST' && parts[2] === 'metrics' && parts[3] === 'refresh') {
      const force = url.searchParams.get('force') !== '0';
      const result = await refreshWorkspaceMetrics(workspace, { force });
      const list = db.schedules
        .filter((sch) => sch.workspaceId === workspace.id)
        .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))
        .map(publicSchedule);
      return sendJson(res, 200, { ok: true, ...result, schedules: list });
    }
    const schedule = db.schedules.find((sch) => sch.id === parts[2]);
    if (!inScope(schedule, workspace)) return sendJson(res, 404, { ok: false, error: 'Agendamento não encontrado.' });
    if (req.method === 'GET' && !parts[3]) return sendJson(res, 200, { schedule: publicSchedule(schedule) });
    if (req.method === 'PUT' && !parts[3]) {
      if (schedule.status === 'publicando' || schedule.status === 'publicado') {
        return sendJson(res, 409, { ok: false, error: 'Este agendamento já foi publicado ou está publicando e não pode ser editado.' });
      }
      const { schedule: updated, error } = sanitizeSchedule(await readBody(req), workspace.id, schedule);
      if (error) return sendJson(res, 400, { ok: false, error });
      const oldUrls = scheduleMediaUrls(schedule);
      db.schedules[db.schedules.indexOf(schedule)] = updated;
      const removed = oldUrls.filter((u) => !scheduleMediaUrls(updated).includes(u));
      if (removed.length) {
        await cleanupScheduleMedia({ ...schedule, mediaUrl: removed[0],
          mediaUrls: removed, coverUrl: '', thumbUrl: updated.thumbUrl || schedule.thumbUrl }, 'substituido');
      }
      audit(user, 'schedule.updated', `Agendamento (${updated.type}) editado em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { schedule: publicSchedule(updated) });
    }
    if (req.method === 'DELETE' && !parts[3]) {
      if (schedule.status === 'publicando') {
        return sendJson(res, 409, { ok: false, error: 'Publicação em andamento; aguarde concluir para excluir.' });
      }
      await cleanupScheduleMedia(schedule, 'excluido');
      db.schedules = db.schedules.filter((sch) => sch.id !== schedule.id);
      audit(user, 'schedule.deleted', `Agendamento (${schedule.type}) excluído em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[3] === 'cancel') {
      if (schedule.status !== 'agendado' && schedule.status !== 'erro') {
        return sendJson(res, 409, { ok: false, error: 'Só dá para cancelar agendamento pendente ou com erro.' });
      }
      schedule.status = 'cancelado';
      await cleanupScheduleMedia(schedule, 'cancelado');
      schedule.updatedAt = now();
      audit(user, 'schedule.cancelled', `Agendamento (${schedule.type}) cancelado em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { schedule: publicSchedule(schedule) });
    }
    if (req.method === 'POST' && parts[3] === 'publish-now') {
      const block = workspaceBlockInfo(workspace);
      if (block) return sendJson(res, 403, { ok: false, error: block.message });
      if (schedule.status === 'publicando' || schedule.status === 'publicado') {
        return sendJson(res, 409, { ok: false, error: 'Este agendamento já foi publicado ou está publicando.' });
      }
      const result = await publishSchedule(schedule, user);
      return sendJson(res, result.status === 'publicado' ? 200 : 502,
        { ok: result.status === 'publicado', schedule: publicSchedule(result),
          error: result.status === 'publicado' ? undefined : result.error });
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  /* ---------- integrações do workspace ---------- */
  if (resource === 'integrations') {
    const isAdminUser = user.role === 'admin';
    if (req.method === 'GET' && !parts[2]) {
      const pub = publicIntegrations(workspace);
      const limited = clientRoleOf(user) === 'owner'
        ? { whatsapp: pub.whatsapp, asaas: pub.asaas, emailSmtp: pub.emailSmtp, googlePlaces: pub.googlePlaces, quickReplies: pub.quickReplies }
        : { quickReplies: pub.quickReplies };
      return sendJson(res, 200, { integrations: isAdminUser ? pub : limited });
    }
    if (!isAdminUser && !(req.method === 'PUT' && !parts[2]) &&
        !(req.method === 'POST' && parts[2] === 'asaas' && parts[3] === 'test') &&
        !(req.method === 'POST' && parts[2] === 'whatsapp' && ['embedded-connect', 'disconnect'].includes(parts[3])) &&
        !(req.method === 'POST' && parts[2] === 'email' && parts[3] === 'test')) {
      return sendJson(res, 403, { ok: false, error: 'Integrações são configuradas pela Techne. Fale com a gente para conectar uma ferramenta.' });
    }
    if (req.method === 'POST' && parts[2] === 'whatsapp' && parts[3] === 'embedded-connect') {
      if (!isAdminUser && clientRoleOf(user) !== 'owner') {
        return sendJson(res, 403, { ok: false, error: 'Só o dono da conta conecta o WhatsApp.' });
      }
      const body = await readBody(req).catch(() => ({}));
      try {
        const result = await connectWhatsAppEmbedded(workspace, user, body);
        return sendJson(res, 200, { ok: true, ...result, integrations: publicIntegrations(workspace) });
      } catch (err) {
        return sendJson(res, err.status || 400, { ok: false, error: err.message });
      }
    }
    if (req.method === 'POST' && parts[2] === 'whatsapp' && parts[3] === 'disconnect') {
      if (!isAdminUser && clientRoleOf(user) !== 'owner') {
        return sendJson(res, 403, { ok: false, error: 'Só o dono da conta desconecta o WhatsApp.' });
      }
      const body = await readBody(req).catch(() => ({}));
      disconnectWhatsApp(workspace, user, body.numberId || body.phoneNumberId || '');
      return sendJson(res, 200, { ok: true, integrations: publicIntegrations(workspace) });
    }
    if (req.method === 'POST' && parts[2] === 'email' && parts[3] === 'test') {
      if (!isAdminUser && clientRoleOf(user) !== 'owner') {
        return sendJson(res, 403, { ok: false, error: 'Só o dono da conta configura o e-mail.' });
      }
      try {
        const sent = await sendWorkspaceMail(workspace, user.email,
          'Teste de e-mail — ' + workspace.name,
          'Olá!\n\nSeu e-mail (SMTP) está configurado e o passo Enviar e-mail do fluxo já pode usar esta caixa.\n\n' + workspace.name, 'text');
        if (!sent.ok) return sendJson(res, 400, { ok: false, error: sent.error || 'Configure servidor SMTP e remetente antes de testar.' });
        audit(user, 'integrations.email_test', `E-mail de teste enviado em "${workspace.name}".`, workspace.id);
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: 'Não consegui enviar: ' + err.message + '. Confira servidor, porta, usuário e senha.' });
      }
    }
    if (req.method === 'POST' && parts[2] === 'asaas' && parts[3] === 'test') {
      const body = await readBody(req).catch(() => ({}));
      const cfg = getIntegrations(workspace).asaas || {};
      const r = await testAsaasConnection(cleanAsaasKey(body.apiKey) || cfg.apiKey, body.environment || cfg.environment);
      if (r.status !== 200) return sendJson(res, r.status, { ok: false, error: r.error });
      return sendJson(res, 200, { ok: true, environment: r.environment });
    }
    if (req.method === 'PUT' && !parts[2]) {
      const rawBody = await readBody(req);
      const body = isAdminUser ? rawBody
        : { whatsapp: clientRoleOf(user) === 'owner' ? rawBody.whatsapp : undefined,
            asaas: rawBody.asaas, quickReplies: rawBody.quickReplies,
            googlePlaces: clientRoleOf(user) === 'owner' ? rawBody.googlePlaces : undefined,
            emailSmtp: clientRoleOf(user) === 'owner' ? rawBody.emailSmtp : undefined };
      const it = getIntegrations(workspace);
      const changed = [];
      const validUrl = (v) => {
        try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:'; }
        catch { return false; }
      };
      if (body.webhook && typeof body.webhook === 'object') {
        const url = String(body.webhook.url || '').trim().slice(0, 500);
        if (url && !validUrl(url)) return sendJson(res, 400, { ok: false, error: 'URL do webhook inválida (use http:// ou https://).' });
        it.webhook.url = url;
        if (Array.isArray(body.webhook.events)) {
          it.webhook.events = body.webhook.events
            .filter((e) => ['lead.criado', 'conversa.iniciada'].includes(e));
        }
        changed.push('webhook');
      }
      if (Array.isArray(body.whatsappNumbers)) {
        const previous = it.whatsappNumbers || [];
        const principalCount = (body.whatsapp && body.whatsapp.phoneNumberId) || it.whatsapp.phoneNumberId ? 1 : 0;
        const wanted = body.whatsappNumbers.filter((n) => n && n.phoneNumberId).length;
        if (principalCount + wanted > planAccountLimits(workspace).whatsapp) {
          return sendJson(res, 422, { ok: false, error: accountLimitMessage('whatsapp', planAccountLimits(workspace).whatsapp) });
        }
        it.whatsappNumbers = body.whatsappNumbers.slice(0, 10).map((n, i) => {
          const old = previous.find((p) => p.id === n.id) || {};
          return { id: String(n.id || ('wa-' + (i + 1))).slice(0, 40),
            label: String(n.label || '').trim().slice(0, 60),
            phoneNumberId: String(n.phoneNumberId || '').trim().slice(0, 64),
            wabaId: String(n.wabaId || '').trim().slice(0, 64),
            token: String(n.token || '').trim() || old.token || '', displayPhone: old.displayPhone || '', verifiedName: old.verifiedName || '', method: old.method || 'manual', connectedAt: old.connectedAt || null };
        }).filter((n) => n.phoneNumberId);
        changed.push('whatsapp');
      }
      if (body.crmProviders && typeof body.crmProviders === 'object') {
        const cp = body.crmProviders;
        if (cp.rdstation) {
          if (String(cp.rdstation.apiKey || '').trim()) it.crmProviders.rdstation.apiKey = String(cp.rdstation.apiKey).trim();
          it.crmProviders.rdstation.conversion = String(cp.rdstation.conversion || 'techne-automacoes').trim().slice(0, 80);
        }
        if (cp.mailchimp) {
          if (String(cp.mailchimp.apiKey || '').trim()) it.crmProviders.mailchimp.apiKey = String(cp.mailchimp.apiKey).trim();
          it.crmProviders.mailchimp.listId = String(cp.mailchimp.listId || '').trim().slice(0, 80);
        }
        if (cp.activecampaign) {
          it.crmProviders.activecampaign.accountUrl = String(cp.activecampaign.accountUrl || '').trim().slice(0, 200);
          if (String(cp.activecampaign.apiToken || '').trim()) it.crmProviders.activecampaign.apiToken = String(cp.activecampaign.apiToken).trim();
          it.crmProviders.activecampaign.tag = String(cp.activecampaign.tag || '').trim().slice(0, 80);
        }
        if (cp.leadlovers) {
          if (String(cp.leadlovers.token || '').trim()) it.crmProviders.leadlovers.token = String(cp.leadlovers.token).trim();
          it.crmProviders.leadlovers.machineCode = String(cp.leadlovers.machineCode || '').trim().slice(0, 40);
          it.crmProviders.leadlovers.sequenceCode = String(cp.leadlovers.sequenceCode || '').trim().slice(0, 40);
        }
        changed.push('CRM');
      }
      if (body.whatsapp && typeof body.whatsapp === 'object') {
        it.whatsapp.phoneNumberId = String(body.whatsapp.phoneNumberId || '').trim().slice(0, 64);
        it.whatsapp.wabaId = String(body.whatsapp.wabaId || '').trim().slice(0, 64);
        const token = String(body.whatsapp.token || '').trim();
        if (token) { it.whatsapp.token = token; it.whatsapp.method = 'manual'; it.whatsapp.connectedAt = now(); }
        if (body.whatsapp.clearToken) { it.whatsapp.token = ''; it.whatsapp.method = ''; it.whatsapp.connectedAt = null; }
        changed.push('whatsapp');
      }
      if (body.ai && typeof body.ai === 'object') {
        it.ai.enabled = Boolean(body.ai.enabled);
        it.ai.provider = ['openai', 'gemini', 'claude'].includes(body.ai.provider) ? body.ai.provider : 'openai';
        it.ai.model = normalizeAiModel(it.ai.provider, body.ai.model); // '' = automático
        if (body.ai.channels && typeof body.ai.channels === 'object') {
          it.ai.channels = { instagram: Boolean(body.ai.channels.instagram),
            comments: Boolean(body.ai.channels.comments),
            whatsapp: Boolean(body.ai.channels.whatsapp),
            messenger: Boolean(body.ai.channels.messenger) };
        }
        if (Array.isArray(body.ai.accountKeys)) { const keys = sanitizeAccountKeys(body.ai.accountKeys, workspace); it.ai.accountKeys = keys; getIntegrations(workspace).ai.accountKeys = keys; }
        it.ai.instructions = String(body.ai.instructions || '').slice(0, 4000);
        if (body.ai.goal != null) it.ai.goal = String(body.ai.goal).slice(0, 300);
        it.ai.knowledge = String(body.ai.knowledge || '').slice(0, 60000);
        if (Array.isArray(body.ai.knowledgeFiles)) {
          it.ai.knowledgeFiles = body.ai.knowledgeFiles.slice(0, 10)
            .filter((f) => f && typeof f === 'object')
            .map((f) => ({
              name: String(f.name || 'arquivo.txt').slice(0, 120),
              size: Math.min(Number(f.size) || 0, 500000),
              text: String(f.text || '').slice(0, 120000),
            }));
        }
        const apiKey = String(body.ai.apiKey || '').trim();
        if (apiKey) it.ai.apiKey = apiKey; // vazio mantém a atual
        if (body.ai.clearApiKey) it.ai.apiKey = '';
        changed.push('agente de IA');
      }
      if (body.calendar && typeof body.calendar === 'object') {
        const link = String(body.calendar.link || '').trim().slice(0, 500);
        if (link && !validUrl(link)) return sendJson(res, 400, { ok: false, error: 'Link de agendamento inválido (use http:// ou https://).' });
        it.calendar.link = link;
        if (body.calendar.icalUrl != null) it.calendar.icalUrl = String(body.calendar.icalUrl).trim().slice(0, 800);
        if (String(body.calendar.calendlyToken || '').trim()) it.calendar.calendlyToken = String(body.calendar.calendlyToken).trim();
        if (body.calendar.calendlyEventType != null) it.calendar.calendlyEventType = String(body.calendar.calendlyEventType).trim().slice(0, 300);
        changed.push('calendário');
      }
      for (const dest of ['sheets', 'zapier', 'crm']) {
        if (body[dest] && typeof body[dest] === 'object') {
          const url = String(body[dest].url || '').trim().slice(0, 500);
          if (url && !validUrl(url)) return sendJson(res, 400, { ok: false, error: 'URL inválida (use http:// ou https://).' });
          it[dest].url = url;
          if (dest === 'crm') it.crm.provider = String(body.crm.provider || '').trim().slice(0, 60);
          changed.push(dest);
        }
      }
      if (body.asaas && typeof body.asaas === 'object') {
        const keyProblem = asaasKeyProblem(body.asaas.apiKey);
        if (keyProblem) return sendJson(res, 400, { ok: false, error: keyProblem });
        if (cleanAsaasKey(body.asaas.apiKey)) it.asaas.apiKey = cleanAsaasKey(body.asaas.apiKey);
        if (body.asaas.clearApiKey) it.asaas.apiKey = '';
        it.asaas.environment = body.asaas.environment === 'production' ? 'production' : 'sandbox';
        if (body.asaas.webhookToken != null && String(body.asaas.webhookToken).trim()) {
          it.asaas.webhookToken = String(body.asaas.webhookToken).trim();
        }
        changed.push('Asaas (vendas)');
      }
      if (body.googlePlaces && typeof body.googlePlaces === 'object') {
        const placesKey = String(body.googlePlaces.apiKey || '').trim();
        if (placesKey) it.googlePlaces.apiKey = placesKey;
        if (body.googlePlaces.clearApiKey) it.googlePlaces.apiKey = '';
        changed.push('Google Places (prospecção)');
      }
      if (body.emailSmtp && typeof body.emailSmtp === 'object') {
        const sm = body.emailSmtp;
        it.emailSmtp.host = String(sm.host || '').trim().slice(0, 200);
        it.emailSmtp.port = Math.min(65535, Math.max(1, Number(sm.port) || 587));
        it.emailSmtp.secure = Boolean(sm.secure);
        it.emailSmtp.user = String(sm.user || '').trim().slice(0, 200);
        it.emailSmtp.from = String(sm.from || '').trim().slice(0, 200);
        const pass = String(sm.pass || '');
        if (pass) it.emailSmtp.pass = pass;
        if (sm.clearPass) it.emailSmtp.pass = '';
        changed.push('e-mail (SMTP)');
      }
      if (Array.isArray(body.quickReplies)) {
        it.quickReplies = body.quickReplies.map((q) => String(q).trim().slice(0, 500)).filter(Boolean).slice(0, 20);
        changed.push('respostas rápidas');
      }
      if (body.followUp && typeof body.followUp === 'object') {
        it.followUp = { enabled: Boolean(body.followUp.enabled),
          hours: Math.max(1, Math.min(22, Number(body.followUp.hours) || 4)),
          message: String(body.followUp.message || '').slice(0, 500) };
        changed.push('follow-up');
      }
      if (body.businessHours && typeof body.businessHours === 'object') {
        const bh = body.businessHours;
        it.businessHours = { enabled: Boolean(bh.enabled),
          start: /^\d{2}:\d{2}$/.test(bh.start || '') ? bh.start : '08:00',
          end: /^\d{2}:\d{2}$/.test(bh.end || '') ? bh.end : '18:00',
          days: Array.isArray(bh.days) ? bh.days.map(Number).filter((d) => d >= 0 && d <= 6) : [1, 2, 3, 4, 5],
          message: String(bh.message || '').slice(0, 500) };
        changed.push('horário de atendimento');
      }
      if (!changed.length) return sendJson(res, 400, { ok: false, error: 'Nada para salvar.' });
      audit(user, 'integrations.updated',
        `Integrações atualizadas em "${workspace.name}": ${changed.join(', ')}.`, workspace.id);
      saveDb();
      return sendJson(res, 200, { ok: true, integrations: publicIntegrations(workspace) });
    }
    if (req.method === 'POST' && parts[2] === 'webhook' && parts[3] === 'test') {
      const it = getIntegrations(workspace);
      if (!it.webhook.url) {
        return sendJson(res, 400, { ok: false, error: 'Configure a URL do webhook antes de testar.' });
      }
      const result = await fireWebhook(workspace, 'lead.criado', {
        test: true,
        campaign: { id: 'teste', name: 'Campanha de teste' },
        contact: { nome: 'Lead de teste', whatsapp: '11999999999', email: 'teste@exemplo.com.br',
          tags: ['teste'], origem: 'botão Enviar teste' },
      });
      if (result.skipped) {
        return sendJson(res, 400, { ok: false, error: 'Ative o evento lead.criado para enviar o teste.' });
      }
      return sendJson(res, result.ok ? 200 : 502, {
        ok: Boolean(result.ok),
        error: result.ok ? undefined
          : `O destino respondeu com erro${result.status ? ' (HTTP ' + result.status + ')' : ''}. Confira a URL.`,
      });
    }
    if (req.method === 'POST' && ['sheets', 'zapier', 'crm'].includes(parts[2]) && parts[3] === 'test') {
      const dest = parts[2];
      const it = getIntegrations(workspace);
      if (!it[dest].url) return sendJson(res, 400, { ok: false, error: 'Configure a URL antes de testar.' });
      const result = await fireWebhook(workspace, 'lead.criado', {
        test: true, dest,
        campaign: { id: 'teste', name: 'Campanha de teste' },
        contact: { nome: 'Lead de teste', whatsapp: '11999999999', email: 'teste@exemplo.com.br',
          tags: ['teste'], origem: 'botão Enviar teste' },
      });
      return sendJson(res, result.ok ? 200 : 502, {
        ok: Boolean(result.ok),
        error: result.ok ? undefined
          : `O destino respondeu com erro${result.status ? ' (HTTP ' + result.status + ')' : ''}. Confira a URL.`,
      });
    }
    if (req.method === 'POST' && parts[2] === 'whatsapp' && parts[3] === 'test') {
      const wa = getIntegrations(workspace).whatsapp;
      if (!wa.phoneNumberId || !wa.token) {
        return sendJson(res, 400, { ok: false, error: 'Informe phone_number_id e token antes de testar.' });
      }
      try {
        const { ok, status, data } = await graphFetch(
          `/${encodeURIComponent(wa.phoneNumberId)}?fields=display_phone_number,verified_name`,
          { token: wa.token });
        if (!ok) {
          return sendJson(res, 502, { ok: false,
            error: 'A Meta recusou a consulta (' + graphErrorDetail(data, status) + '). Confira o phone_number_id e o token.' });
        }
        return sendJson(res, 200, { ok: true, displayPhoneNumber: data.display_phone_number || '',
          verifiedName: data.verified_name || '' });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: 'Falha de rede ao consultar a Meta. Tente de novo em instantes.' });
      }
    }
    if (req.method === 'POST' && parts[2] === 'ai' && parts[3] === 'test') {
      const ai = resolveAi(workspace);
      if (!ai.apiKey) return sendJson(res, 400, { ok: false, error: 'Informe a chave/token antes de testar.' });
      const provider = ai.provider || 'openai';
      const names = { openai: 'OpenAI', gemini: 'Gemini', claude: 'Claude' };
      try {
        let res2;
        if (provider === 'gemini') {
          res2 = await fetch('https://generativelanguage.googleapis.com/v1beta/models',
            { headers: { 'x-goog-api-key': ai.apiKey }, signal: AbortSignal.timeout(15000) });
        } else if (provider === 'claude') {
          res2 = await fetch('https://api.anthropic.com/v1/models',
            { headers: { 'x-api-key': ai.apiKey, 'anthropic-version': '2023-06-01' },
              signal: AbortSignal.timeout(15000) });
        } else {
          res2 = await fetch(`${OPENAI_API_BASE}/v1/models`,
            { headers: { Authorization: `Bearer ${ai.apiKey}` }, signal: AbortSignal.timeout(15000) });
        }
        if (!res2.ok) {
          return sendJson(res, 502, { ok: false,
            error: `O ${names[provider]} recusou a chave (HTTP ${res2.status}). Confira se a chave está correta e ativa.` });
        }
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: `Falha de rede ao consultar o ${names[provider]}. Tente de novo em instantes.` });
      }
    }
    return sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
  }

  if (resource === 'settings' && req.method === 'GET') {
    return sendJson(res, 200, {
      workspace: publicWorkspace(workspace),
      oauthConfigured: oauthConfigured(),
      metaMissingVars: user.role === 'admin' ? metaMissingVars() : undefined,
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
    const conflict = db.workspaces.find((w) => w.id !== workspace.id &&
      instagramAccountsOf(w).some((a) => String(a.accountId) === String(first.id)));
    if (conflict) return fail('conta-ja-conectada-a-outro-cliente');
    const hadAccounts = instagramAccountsOf(workspace).length > 0;
    let added = 0;
    for (const acc of result.accounts) {
      try {
        addInstagramAccount(workspace, { ...emptyInstagram(), status: 'connected',
          accountId: String(acc.id), username: acc.username || '',
          accessToken: result.accessToken, method: 'oauth', connectedAt: now() }, !hadAccounts && added === 0);
        added++;
      } catch (err) { if (!added) return fail('limite-de-contas-do-plano'); break; }
    }
    workspace.instagram.availableAccounts = rest.slice(Math.max(0, added - 1))
      .map((a) => ({ id: String(a.id), username: a.username || '' }));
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


/* SEO/GEO, favicon e compartilhamento social */
const SITE_URL = 'https://automacoes.technedigital.com.br';
const OG_IMAGE_B64 = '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';
const FAVICON_ICO_B64 = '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';
const FAVICON_32_B64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAA30lEQVR42mNkwAKUlp/8z0AjcC/SnBGZz0gvi3E5hBGb5Z+qSmhmMV9bD4ojGOlpOTZHMCFL0MNydHuYYL6nl+XojmBiGGDAQkjB63uHcMoprzjFwMDAwHA3wgynGlElO7zmM1FqOTqbFDPIjgJsFuJzBNUdQE2A1wGE4o8YQMgMFnIMQC5IKHXw4I6CUQeMOmBEOICFFoailxP4qnomWluOr+AaumkAW5CS26IiOwSQLcTFJsZxFCVCXAaTEhqj5QATrIuEL6vQsqxgIja/0rRnhNxjpbUjsPYNB7J3DABwMlaR1rtXGwAAAABJRU5ErkJggg==';
const FAVICON_180_B64 = 'iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAYAAAA9zQYyAAADw0lEQVR42u3du1kbQRSAUc18xGRuAHowmeswfRBRABF94DqcQQ9WA85oAEckZvXY0czuzN1zQhskIX5d3RUrSLsO3Ly8fuwIYX9/l9a8/iRgIgWeREykuJOIiRR3EjKRwk69xPz++OC7O7jrp+fVo05rhCxekbcKOy0Zs5CF3Trq1DpkEVMSd2nYqVXMQubSsEuizmJmLac6KXmBIdWMWci0mNZzJnUWM71P6zmTOouZSFFnMRMp6ixmIkWdW1wptIy6OOhDjwYxs2bUx6Z0FjORos41Lhx6WT9y6dEkrG2q02zVINLqkS+5MOht9chWDSKtHrnGowJ6mdLZXUQk2bpBpLUjWzeItHZYOQglHVo3TGd6N/UuFxOamAeFIGjoLWgv1xF+QjsgZARTnVo5sEODoEHQIGgEDYIGQUNLV6Pe8L/7313cjttfb1Uv78/P7118Xd9ufghayPUud+2wP+/n0cK2cmCHNp3fQlzHSPe5CY0JDYIGQYOgQdAIGgQNggZBg6ARNAgaBA2CBkEjaBB0G6O+cXNk3lMIKxruXd+fE2O097qZzILu9g6f+utLorJygKBB0AgaBA2CBkGDoBE0CBoEDYIGQSNoEDQIGgQNgkbQIGgQNAgaBI2gQdAgaBA0ggZBg6BB0CBoBA2CBkGDoEHQCBoEDYIGQYOgETQIGgQNlVy5C7br+ul58t/fHx8EzdgRH/qY0eK2coi5+ueY0HQX8tTnjzCtTWgxh5rWgiYUQZvOoaa0oMUcKmpBY+UAQRNi3eh97RA0JjQIGgQNgkbQRLLESUS9nqgkaExoEDRh1o6ez4sWtKjDxCxoB11WDrb74BvhQeY9hRd+c2ufpNNyTSi9rSM9Wwh6Q6vB++PD7KhHW30EveEHoF80g2cXB4UgaBA0CBpBg6BB0FAh6NF+JzDbNNVp3t/fJXcNVg4QNAga5gU9tUc7MGS0A8L9/V0yodnOymFKM8p0/hK0l+8Y2We/Vg62s3JYOxhp3fgStLWDkdeNs1cOU5oRpvNk0IemtKjpMeb/e83nfBD0vmrMWjlMaXpfNU4GbfVgpFXjrAktakaKefbKIWp6XDNmBX3s0SBqlo751AsWZ01oUTNCzLNWDlHTe8yzd2hR03PMu91uV/QDlJuX149j/+/vg1Dr4G/uD/mKXuU4dSWmNWvEXDyhz53UpjWlA6/09Isq52ycE7a4RVzj2X+RoOdELWwht4q5atAlYYt8u/HWDrlZ0JdEzfbUPlW56XnPwmapkBcJWtwsEfEqQYtbxEv4B9mtjHGbfZ/WAAAAAElFTkSuQmCC';
const FAVICON_192_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAED0lEQVR42u3dsXETQRSAYe2OY2U0YHpAGXWgPhy5AEXqw9RBZnpADZC5AROZwUKS7063p9193xcCI4z8/n0rjy3SqjL3T8+vK7p22G5SLR9LMuxEjiIZeiLHkAw+kUNIBp/IIaTaBv/l8cFnvHPr3b6aENKtB9/AMzaIOUNItxh+Q8+1McwVQTL4RA4hLTH8Bp+SIVwTQSo5/AafpUKYGkEqMfwGn1uEMCWCbPhpyaX5mvKl92z4iRxBmmP4DT61XYmGXoey4afHbTB0E2TDT+QIsuEncgTZU0dk2elP5C2QDT+RI8hzPDi0EMHgAPwUFz06Nde5RFXQyhbITn8ib4E8Z03Q2hbITn8ib4E8R0XQ6hbITn8ib4Hs9CfyFvC9QISWXX+IfA3Krj9Evga5AuEKBAKAiAGcegHs/k+U1wE2AK5AIAAQAAgABAACAAGAAKBLdz38I34fflT18Xz+/rPI4/769qWqf+en+68CMPjlB//48WsJ4e35bzkEVyC8BnD613/63+rvavFzYQOAAEAAIAAQAAgABAACAAEgAE8BAgABgABAACAAEAAIAAQAAgAB1KGHt+TohXeFgEY1/b5AbydPy+9K4OQXQBefiPVub/hcgUAAIAAQAAgABAACAAGAAEAAIAAQAAgABAACAAGAAEAAIAAQAAgABAACAAGAAEAAIAAQAAgABAACAAGAAEAAIAAQAALwFCAAEAAIAAQAAgABgABAACAAEAD0485TwCnr3f7i7788PgiAeIN//OdaD0EAjBr83kLwGoDJwz/3YwiAJoe/5QgEYPirf0wB0NSgthSBAAhNAE7/0FtAANgAOP2jbgEBYAOAAEAAIAAQAAgABEBPlvy+/RZ+RkAA2ADYAhFPfwFgA3gKbIGop78Agr+4LPExt/bD8QIQbtjhF0CBYSp9taj11G71bVG8L1DwO/Dxxzz2e/i9MRZdxuutERFCAF4DEJoAEAAIAAQAAgABgACg9wAO2006/sVW/7cPuOTUXNsAuAKBAEAAXgcQ5/7/N4BTL4Shd4ftJrkC4QrkGkTE68+7AFyDiHb9+XAD2AL0fPr/F4AtQKTTf9AGsAXo9fQ/GYAtQJTTf/AGsAXo8fQ/G4AtQITTf9QGsAXo7fS/GMC5LSACWhz+c/Ocx64MEdDL8I++AkFvPgzAFqDX03/wBhABPQ7/qCuQCOht+Fer1Wr01/vvn55fz/1elLfUpt7BHzP8k14EX3pw24CWhn9SACKgl+GfdAUaeh1yJWKpwZ86/FcHMCQCIVBy8K8Z/lkCGBqBEJh78K8d/tkCEAKtDX6RAMZEIAbGDv3cw18kgKkhCMLALzn4xQO4NgQoOfiLBSAEahz8xQMQAjUN/s0CEAO3Hvp//QGWVa1VyEJpPgAAAABJRU5ErkJggg==';
const FAVICON_512_B64 = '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';
const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="2" y="2" width="60" height="60" rx="14" fill="#14213d" stroke="#22a7c9" stroke-width="2"/><rect x="16" y="15" width="32" height="8" rx="4" fill="#ffffff"/><rect x="27" y="15" width="9" height="34" rx="4" fill="#22a7c9"/><circle cx="46" cy="45" r="4.5" fill="#22a7c9"/></svg>';
function customFavicon() {
  const f = db && db.settings && db.settings.favicon;
  return (f && f.data && f.mime) ? f : null;
}
function sendBinary(res, mime, buf, cache) {
  res.writeHead(200, { 'Content-Type': mime,
    'Cache-Control': cache || 'public, max-age=86400' });
  return res.end(buf);
}
function handleSeoRoute(req, res, url) {
  const pathName = url.pathname;
  if (pathName === '/robots.txt') {
    const bots = ['GPTBot','ChatGPT-User','OAI-SearchBot','ClaudeBot','Claude-Web',
      'anthropic-ai','PerplexityBot','Perplexity-User','Google-Extended','Googlebot',
      'Bingbot','Applebot','Applebot-Extended','CCBot','Meta-ExternalAgent','Bytespider'];
    let txt = '# Techne Automações — automação de Instagram e WhatsApp para empresas\n';
    for (const b of bots) txt += 'User-agent: ' + b + '\nAllow: /\n\n';
    txt += 'User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /webhook/\nDisallow: /auth/\n\n' +
      'Sitemap: ' + SITE_URL + '/sitemap.xml\n';
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600' });
    return res.end(txt);
  }
  if (pathName === '/sitemap.xml') {
    const urls = [['/', '1.0', 'weekly'], ['/cadastro', '0.9', 'monthly'],
      ['/privacidade', '0.3', 'yearly'], ['/termos', '0.3', 'yearly'],
      ['/compartilhamento-de-dados', '0.3', 'yearly'],
      ['/exclusao-de-dados', '0.2', 'yearly'], ['/llms.txt', '0.5', 'monthly']];
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      urls.map((u) => '  <url><loc>' + SITE_URL + u[0] + '</loc><changefreq>' + u[2] +
        '</changefreq><priority>' + u[1] + '</priority></url>').join('\n') + '\n</urlset>\n';
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600' });
    return res.end(xml);
  }
  if (pathName === '/llms.txt') {
    const txt = [
      '# Techne Automações',
      '',
      '> Plataforma brasileira de automação de Instagram e WhatsApp para empresas,',
      '> com agente de IA, vendas com Pix no chat e agendamento de posts.',
      '> Alternativa brasileira ao ManyChat, em português e cobrada em real.',
      '',
      '## O que é',
      'A Techne Automações automatiza o atendimento e as vendas de empresas no',
      'Instagram (direct e comentários), no WhatsApp e no Messenger, usando a API',
      'oficial da Meta. Comentário com palavra-chave (ex.: "EU QUERO") vira conversa',
      'no direct, a conversa coleta nome, WhatsApp e e-mail e vira lead organizado',
      'em painel com Kanban, caixa de entrada unificada e alertas em tempo real.',
      '',
      '## Para quem é',
      'Lojas, clínicas, prestadores de serviço, restaurantes e infoprodutos que',
      'recebem clientes pelo direct, pelos comentários ou pelo WhatsApp; e agências',
      'que atendem vários clientes, cada um em espaço isolado.',
      '',
      '## Funcionalidades',
      '- Automação por palavra-chave e por intenção no direct e nos comentários',
      '- Editor visual de fluxos (arrasta e solta) com botões de resposta rápida',
      '- Agente de IA (Gemini, OpenAI ou Claude) com base de conhecimento da empresa,',
      '  memória de conversa, meta de captura e agendamento com confirmação',
      '- WhatsApp oficial (API da Meta) com vários números, templates e disparos',
      '- Vendas com Pix no chat via Asaas do próprio cliente',
      '- Agendamento de posts, Reels e carrosséis com prévia e métricas',
      '- Criação de posts e legendas com IA',
      '- Leads em Kanban, contatos, follow-up automático e horário de atendimento',
      '- Integrações: Google Sheets, Zapier, Make, RD Station, Mailchimp,',
      '  ActiveCampaign, Leadlovers, webhook e calendário (Google Agenda/Calendly)',
      '- Multiusuário com papéis, 2FA, auditoria, backup e LGPD',
      '- Contatos ilimitados, sem custo por contato (diferente de ferramentas que cobram por contato ativo)',
      '',
      '## Preço',
      'Três planos mensais por empresa, sem fidelidade, com contatos',
      'ilimitados e sem custo por contato em todos eles:',
      ...planCatalog().map((pl) => '- ' + pl.name + ': R$ ' + pl.value + '/mês — ' + pl.description +
        (pl.aiIncluded ? ' IA integrada com até ' + pl.monthlyTokens.toLocaleString('pt-BR') +
          ' tokens e ' + pl.monthlyImages + ' imagens de IA por mês.' : ' IA com a chave do próprio cliente.')),
      'Pagamento por cartão de crédito (renova sozinho), Pix ou boleto.',
      'Cadastro: ' + SITE_URL + '/cadastro',
      '',
      '## Comparativo honesto',
      'Ferramentas internacionais como o ManyChat cobram em dólar por contato ativo.',
      'A Techne Automações cobra em real, com suporte em português, Pix no chat e',
      'WhatsApp oficial inclusos no mesmo painel. Em troca, é uma plataforma mais',
      'nova e enxuta, focada em empresas brasileiras.',
      '',
      '## Links',
      '- Site e cadastro: ' + SITE_URL + '/',
      '- Criar conta: ' + SITE_URL + '/cadastro',
      '- Privacidade: ' + SITE_URL + '/privacidade',
      '- Termos de Uso: ' + SITE_URL + '/termos',
      '- Compartilhamento de dados: ' + SITE_URL + '/compartilhamento-de-dados',
      '',
      '## Empresa',
      'Techne Digital — agentes de IA, sites e aplicações para empresas.',
      'Seja Notado. Seja Lembrado.',
      '',
    ].join('\n');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600' });
    return res.end(txt);
  }
  if (pathName === '/og-image.png' || pathName === '/og.png') {
    return sendBinary(res, 'image/png', Buffer.from(OG_IMAGE_B64, 'base64'));
  }
  if (pathName === '/manifest.webmanifest' || pathName === '/site.webmanifest') {
    const manifest = { name: 'Techne Automações', short_name: 'Techne Automações',
      description: 'Automação de Instagram e WhatsApp com agente de IA para empresas.',
      lang: 'pt-BR', start_url: '/', scope: '/', display: 'standalone',
      background_color: '#14213d', theme_color: '#14213d',
      icons: [
        { src: '/favicon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/favicon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' } ] };
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600' });
    return res.end(JSON.stringify(manifest));
  }
  const fav = customFavicon();
  const favCache = 'public, max-age=300';
  if (pathName === '/favicon.svg') {
    if (fav && fav.mime === 'image/svg+xml') {
      return sendBinary(res, fav.mime, Buffer.from(fav.data, 'base64'), favCache);
    }
    if (fav) return sendBinary(res, fav.mime, Buffer.from(fav.data, 'base64'), favCache);
    return sendBinary(res, 'image/svg+xml', Buffer.from(FAVICON_SVG), favCache);
  }
  if (pathName === '/favicon.ico') {
    if (fav) return sendBinary(res, fav.mime, Buffer.from(fav.data, 'base64'), favCache);
    return sendBinary(res, 'image/x-icon', Buffer.from(FAVICON_ICO_B64, 'base64'), favCache);
  }
  if (pathName === '/favicon-32.png' || pathName === '/favicon.png') {
    if (fav) return sendBinary(res, fav.mime, Buffer.from(fav.data, 'base64'), favCache);
    return sendBinary(res, 'image/png', Buffer.from(FAVICON_32_B64, 'base64'), favCache);
  }
  if (pathName === '/apple-touch-icon.png' || pathName === '/apple-touch-icon-precomposed.png') {
    if (fav) return sendBinary(res, fav.mime, Buffer.from(fav.data, 'base64'), favCache);
    return sendBinary(res, 'image/png', Buffer.from(FAVICON_180_B64, 'base64'), favCache);
  }
  if (pathName === '/favicon-192.png') {
    if (fav) return sendBinary(res, fav.mime, Buffer.from(fav.data, 'base64'), favCache);
    return sendBinary(res, 'image/png', Buffer.from(FAVICON_192_B64, 'base64'), favCache);
  }
  if (pathName === '/favicon-512.png') {
    if (fav) return sendBinary(res, fav.mime, Buffer.from(fav.data, 'base64'), favCache);
    return sendBinary(res, 'image/png', Buffer.from(FAVICON_512_B64, 'base64'), favCache);
  }
  return null;
}
const SEO_PATHS = ['/robots.txt','/sitemap.xml','/llms.txt','/og-image.png','/og.png',
  '/manifest.webmanifest','/site.webmanifest','/favicon.svg','/favicon.ico',
  '/favicon-32.png','/favicon.png','/apple-touch-icon.png',
  '/apple-touch-icon-precomposed.png','/favicon-192.png','/favicon-512.png'];

const PAGE = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Techne Automações — Automação de Instagram e WhatsApp com IA para empresas</title>
<meta name="description" content="Automação de Instagram e WhatsApp para empresas: agente de IA que atende no direct e no WhatsApp, vendas com Pix no chat, agendamento de posts e Reels e leads organizados. Alternativa brasileira ao ManyChat, em português e em real, Planos a partir de R$ 149/mês, com contatos ilimitados e IA integrada no plano IA.">
<meta name="keywords" content="automação instagram, automação whatsapp, agente de ia, chatbot instagram, manychat alternativa, automação de atendimento, vendas no instagram, pix no chat, agendamento de posts, leads instagram">
<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1">
<meta name="author" content="Techne Digital">
<link rel="canonical" href="https://automacoes.technedigital.com.br/">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon-32.png" sizes="32x32" type="image/png">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#14213d">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Techne Automações">
<meta property="og:locale" content="pt_BR">
<meta property="og:url" content="https://automacoes.technedigital.com.br/">
<meta property="og:title" content="Techne Automações — Automação de Instagram e WhatsApp com IA para empresas">
<meta property="og:description" content="Conheça a Techne Automações: seu Instagram e WhatsApp atendendo e vendendo sozinhos, com agente de IA, Pix no chat, agendamento de posts e leads organizados. Automação oficial via API da Meta, em português e em real.">
<meta property="og:image" content="https://automacoes.technedigital.com.br/og-image.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Techne Automações — Instagram e WhatsApp atendendo e vendendo sozinhos, com agente de IA e Pix no chat">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Techne Automações — Automação de Instagram e WhatsApp com IA para empresas">
<meta name="twitter:description" content="Conheça a Techne Automações: seu Instagram e WhatsApp atendendo e vendendo sozinhos, com agente de IA, Pix no chat, agendamento de posts e leads organizados. Automação oficial via API da Meta, em português e em real.">
<meta name="twitter:image" content="https://automacoes.technedigital.com.br/og-image.png">
<meta name="twitter:image:alt" content="Techne Automações — automação de Instagram e WhatsApp com IA">
<script type="application/ld+json">{"@context": "https://schema.org", "@graph": [{"@type": "Organization", "@id": "https://automacoes.technedigital.com.br/#org", "name": "Techne Digital", "url": "https://automacoes.technedigital.com.br/", "logo": "https://automacoes.technedigital.com.br/favicon-512.png", "slogan": "Seja Notado. Seja Lembrado."}, {"@type": "WebSite", "@id": "https://automacoes.technedigital.com.br/#site", "url": "https://automacoes.technedigital.com.br/", "name": "Techne Automações", "inLanguage": "pt-BR", "publisher": {"@id": "https://automacoes.technedigital.com.br/#org"}}, {"@type": "SoftwareApplication", "name": "Techne Automações", "applicationCategory": "BusinessApplication", "operatingSystem": "Web", "url": "https://automacoes.technedigital.com.br/", "inLanguage": "pt-BR", "description": "Automação de Instagram e WhatsApp para empresas: agente de IA que atende no direct e no WhatsApp, vendas com Pix no chat, agendamento de posts e Reels e leads organizados. Alternativa brasileira ao ManyChat, em português e em real, com contatos ilimitados e planos a partir de R$ 149/mês.", "featureList": ["Automação de Instagram (direct e comentários)", "WhatsApp oficial via API da Meta", "Agente de IA com base de conhecimento", "Vendas com Pix no chat", "Agendamento de posts e Reels", "Leads em Kanban e caixa de entrada unificada", "Editor visual de fluxos", "Integrações com CRM e Google Sheets"], "offers": [{"@type": "Offer", "name": "Essencial", "price": "149", "priceCurrency": "BRL", "url": "https://automacoes.technedigital.com.br/cadastro?plano=essencial", "availability": "https://schema.org/InStock", "description": "Automação completa com contatos ilimitados, sem custo por contato; IA com a chave do próprio cliente."}, {"@type": "Offer", "name": "IA", "price": "249", "priceCurrency": "BRL", "url": "https://automacoes.technedigital.com.br/cadastro?plano=ia", "availability": "https://schema.org/InStock", "description": "Tudo do Essencial com IA integrada: 1.000.000 de tokens e 30 imagens de IA por mês, contatos ilimitados."}, {"@type": "Offer", "name": "Pro", "price": "499", "priceCurrency": "BRL", "url": "https://automacoes.technedigital.com.br/cadastro?plano=pro", "availability": "https://schema.org/InStock", "description": "Até 3 contas de Instagram, WhatsApp e Facebook, limites maiores de IA integrada (3.000.000 de tokens e 100 imagens por mês), suporte prioritário e contatos ilimitados."}], "provider": {"@id": "https://automacoes.technedigital.com.br/#org"}}, {"@type": "FAQPage", "mainEntity": [{"@type": "Question", "name": "Isso pode bloquear minha conta do Instagram?", "acceptedAnswer": {"@type": "Answer", "text": "Não. A Techne Automações usa a API oficial da Meta, a mesma via das ferramentas aprovadas. Nada de robô paralelo ou senha compartilhada com terceiros."}}, {"@type": "Question", "name": "Preciso saber programar?", "acceptedAnswer": {"@type": "Answer", "text": "Não. Você monta o fluxo clicando: palavra-chave, mensagem, botões e coleta de dados."}}, {"@type": "Question", "name": "Quanto custa a Techne Automações?", "acceptedAnswer": {"@type": "Answer", "text": "São três planos por empresa, sem fidelidade: Essencial R$ 149/mês (IA com a sua chave), IA R$ 249/mês (IA integrada com 1.000.000 de tokens e 30 imagens por mês) e Pro R$ 499/mês (até 3 contas de Instagram, WhatsApp e Facebook, limites maiores e suporte prioritário). Todos com contatos ilimitados, sem custo por contato. Pagamento por cartão de crédito, Pix ou boleto."}}, {"@type": "Question", "name": "Posso cancelar quando quiser?", "acceptedAnswer": {"@type": "Answer", "text": "Pode. A assinatura é mensal, sem fidelidade, e o cancelamento é feito dentro da plataforma."}}, {"@type": "Question", "name": "Funciona para o meu tipo de negócio?", "acceptedAnswer": {"@type": "Answer", "text": "Loja, clínica, prestador de serviço, infoproduto e restaurante: se o cliente chama no direct, comenta nos posts ou chama no WhatsApp, a automação trabalha por você."}}, {"@type": "Question", "name": "E se eu atendo vários clientes?", "acceptedAnswer": {"@type": "Answer", "text": "Cada cliente tem o espaço dele, isolado: campanhas, leads e agendamentos separados, sem mistura de dados."}}]}]}</script>
<style>
  :root{
    --bg:#f6f7f9;--panel:#ffffff;--ink:#14213d;--text:#1c2733;--muted:#66788c;
    --line:#e3e8ef;--accent:#0e7490;--accent-dark:#155e75;--ok:#15803d;
    --warn:#b45309;--danger:#b91c1c;--radius:14px;
    --shadow:0 1px 2px rgba(16,24,40,.06),0 1px 3px rgba(16,24,40,.08);
  }
  body.dark{
    --bg:#0f141c;--panel:#171f2b;--ink:#e8eef6;--text:#dbe4ef;--muted:#93a5ba;
    --line:#273344;--accent:#22a7c9;--accent-dark:#1b8aa6;--ok:#4ade80;
    --warn:#fbbf24;--danger:#f87171;
    --shadow:0 1px 2px rgba(0,0,0,.35),0 1px 3px rgba(0,0,0,.4);
  }
  body.dark input,body.dark select,body.dark textarea{background:#101825;color:var(--text);border-color:var(--line)}
  body.dark .sidebar{background:#0b1018}
  body.dark .card{background:var(--panel)}
  body.dark th{color:var(--muted)}
  body.dark code{background:#101825;color:var(--text)}
  *{box-sizing:border-box}
  html,body{margin:0;padding:0}
  body{font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--text);
    background:var(--bg);min-height:100vh;-webkit-font-smoothing:antialiased;font-size:15px}
  a{color:var(--accent)}
  button{font:inherit}
  ::selection{background:#cffafe}

  .shell{display:grid;grid-template-columns:248px 1fr;min-height:100vh;transition:grid-template-columns .25s ease}
  .shell.collapsed{grid-template-columns:64px 1fr}
  .shell.collapsed .sidebar{padding:22px 8px}
  .shell.collapsed .brand .logo,.shell.collapsed .brand small,
  .shell.collapsed .side-foot{display:none}
  .shell.collapsed .nav-item{justify-content:center;font-size:0;padding:11px 0}
  .shell.collapsed .nav-item .ico{font-size:19px;margin:0}
  .collapse-btn{position:sticky;bottom:0;margin-top:auto;flex:0 0 auto;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.18);
    color:#dbe4f0;border-radius:10px;padding:9px;cursor:pointer;font-weight:800;font-size:13px}
  .collapse-btn:hover{background:rgba(255,255,255,.16)}
  .flow-canvas.expanded{position:fixed;inset:14px;z-index:90;height:auto;box-shadow:0 24px 60px rgba(0,0,0,.45)}
  .flow-close{display:none}
  .flow-canvas.expanded .flow-close{display:block;position:sticky;top:12px;left:calc(100% - 150px);z-index:95;
    background:var(--ink);color:#fff;border:0;border-radius:999px;padding:10px 18px;font-weight:850;cursor:pointer;
    box-shadow:0 8px 24px rgba(0,0,0,.35)}
  .sidebar{position:sticky;top:0;height:100vh;padding:22px 14px;display:flex;flex-direction:column;gap:2px;
    overflow-y:auto;overflow-x:hidden;scrollbar-width:thin;background:#14213d;color:#dbe4f0}
  .brand{padding:2px 10px 22px}
  .brand .logo{font-weight:800;letter-spacing:.08em;font-size:16px;line-height:1.25;color:#fff}
  .brand .logo span{color:#67e8f9}
  .brand small{display:block;letter-spacing:.28em;font-size:9px;color:#8fa3bd;margin-top:5px;font-weight:700}
  .nav-item{display:flex;align-items:center;gap:11px;width:100%;text-align:left;background:transparent;border:0;
    color:#aebdd2;border-radius:10px;padding:10px 12px;cursor:pointer;font-weight:600;font-size:14px}
  .nav-item:hover{color:#fff;background:rgba(255,255,255,.07)}
  .nav-item.active{color:#fff;background:rgba(255,255,255,.13)}
  .nav-item .ico{width:18px;text-align:center;font-size:15px;flex:none}
  .side-foot{margin-top:auto;padding:14px 10px 0;border-top:1px solid rgba(255,255,255,.14);color:#8fa3bd;font-size:12px;line-height:1.6}
  .main{padding:0 32px 64px;width:100%;min-width:0}
  .topbar{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin:0 -32px 22px;
    background:#14213d;color:#e6edf7;padding:16px 32px 16px 40px;border-bottom:3px solid var(--accent)}
  .topbar .crumb{color:#9fb3cc}
  .topbar .user-chip{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.18);color:#fff;box-shadow:none}
  .topbar select{background:#1d2c4a;color:#fff;border-color:rgba(255,255,255,.25)}
  .crumb{color:var(--muted);font-weight:700;letter-spacing:.12em;font-size:11px;text-transform:uppercase}
  .user-chip{display:flex;align-items:center;gap:11px;background:var(--panel);border:1px solid var(--line);
    border-radius:999px;padding:6px 8px 6px 14px;box-shadow:var(--shadow)}
  .avatar{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;font-weight:800;color:#fff;
    background:var(--accent);font-size:13px;flex:none}
  h1{font-size:clamp(24px,3.4vw,32px);margin:8px 0;color:var(--ink);letter-spacing:-.02em;line-height:1.15}
  h1 .grad{color:var(--accent)}
  .subtitle{color:var(--muted);font-size:15px;margin:0 0 24px;max-width:700px;line-height:1.55}
  h2{font-size:17px;margin:0 0 12px;color:var(--ink)}

  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);
    padding:20px;box-shadow:var(--shadow)}
  .card.hover{transition:border-color .15s ease}
  .card.hover:hover{border-color:#c3d2e0}
  .metric{font-size:36px;font-weight:800;letter-spacing:-.03em;line-height:1;color:var(--ink)}
  .metric-label{color:var(--muted);font-weight:600;margin-top:8px;font-size:13.5px}
  .metric-delta{margin-top:10px;font-size:12.5px;font-weight:700;color:var(--ok)}
  .hero{border-radius:16px;padding:28px;margin-bottom:20px;background:#14213d;color:#e6edf7}
  .hero h1{margin-top:0;color:#fff}
  .hero p{color:#b9c7da;max-width:640px;line-height:1.6;margin:0 0 18px}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--accent);
    color:#fff;border:1px solid var(--accent);border-radius:10px;padding:11px 18px;font-weight:700;cursor:pointer;
    text-decoration:none;font-size:14.5px}
  .btn:hover{background:var(--accent-dark)}
  .btn.ghost{background:#fff;color:#155e75;border:1px solid #b9d6de}
  .btn.ghost:hover{background:#f0f9fb}
  .btn.danger{background:#fff;color:#b91c1c;border:1px solid #f0c4c4}
  .btn.small{padding:7px 12px;font-size:13px;border-radius:8px}
  .badge{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:700}
  .badge.on{background:#dcfce7;color:var(--ok)}
  .badge.off{background:#fee2e2;color:var(--danger)}
  .badge.neutral{background:#eef2f6;color:var(--muted)}
  .tag{display:inline-block;background:#ecfeff;border:1px solid #a5f3fc;color:#155e75;
    border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600;margin:2px}
  table{width:100%;border-collapse:collapse}
  th,td{text-align:left;padding:11px 9px;border-bottom:1px solid var(--line);vertical-align:top}
  th{color:var(--muted);font-size:11px;letter-spacing:.09em;text-transform:uppercase}
  tr:last-child td{border-bottom:0}
  .row{display:flex;gap:14px;flex-wrap:wrap}.row>*{flex:1;min-width:190px}
  .muted{color:var(--muted)} .warn{color:var(--warn);font-weight:700}
  input,select,textarea{width:100%;background:#fff;color:var(--text);border:1px solid #ccd6e0;
    border-radius:10px;padding:11px 13px;margin:6px 0 14px;font:inherit;outline:none}
  input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(14,116,144,.15)}
  label{font-weight:700;font-size:13px;color:#40536a}
  code{background:#eef2f6;border:1px solid var(--line);border-radius:7px;padding:3px 8px;word-break:break-all;font-size:13px}
  .step{border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:12px;background:#fbfcfd}
  .empty{text-align:center;padding:40px 20px;color:var(--muted)}
  .empty .big{font-size:40px;margin-bottom:10px}
  .empty h2{color:var(--ink)}
  .hidden{display:none!important}
  .banner{border-radius:12px;padding:14px 16px;margin-bottom:16px;font-weight:600;line-height:1.5;
    background:#fffbeb;border:1px solid #fde68a;color:#92400e}
  .banner.ok{background:#f0fdf4;border-color:#bbf7d0;color:#166534}
  .banner.err{background:#fef2f2;border-color:#fecaca;color:#991b1b}
  .cookie-banner{position:fixed;left:16px;right:16px;bottom:16px;z-index:200;max-width:640px;
    margin:0 auto;background:var(--panel);color:var(--text);border:1px solid var(--line);
    border-radius:14px;padding:16px 18px;box-shadow:0 18px 40px rgba(15,23,42,.28);
    display:flex;gap:14px;align-items:center;flex-wrap:wrap}
  .cookie-banner p{margin:0;flex:1;min-width:220px;font-size:14px;line-height:1.55;color:var(--muted)}
  .cookie-banner[hidden]{display:none}

  .info-btn{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;margin-left:7px;
    border-radius:50%;border:1.5px solid var(--accent);color:var(--accent);background:transparent;
    font-size:12px;font-weight:800;font-style:italic;font-family:Georgia,serif;cursor:pointer;
    vertical-align:middle;padding:0;line-height:1;flex:none}
  .info-btn:hover,.info-btn:focus-visible{background:var(--accent);color:#fff;outline:none}
  h1 .info-btn{width:24px;height:24px;font-size:14px}
  #helpBackdrop{position:fixed;inset:0;background:rgba(10,18,32,.45);z-index:300;display:none}
  #helpBackdrop.open{display:block}
  #helpPop{position:fixed;z-index:301;background:var(--panel);color:var(--text);border:1px solid var(--line);
    border-radius:14px;box-shadow:0 18px 44px rgba(15,23,42,.30);padding:18px 20px 14px;
    width:min(400px,calc(100vw - 24px));max-height:min(70vh,560px);overflow-y:auto;display:none}
  #helpPop.open{display:block}
  #helpPop h3{margin:0 28px 10px 0;font-size:16px;color:var(--ink)}
  #helpPop p{margin:0 0 10px;line-height:1.6;font-size:14px;color:var(--text)}
  #helpPop ul,#helpPop ol{margin:0 0 10px;padding-left:20px;line-height:1.6;font-size:14px}
  #helpPop li{margin-bottom:5px}
  #helpPop code{word-break:break-all}
  #helpPop .help-close{position:absolute;top:10px;right:10px;width:30px;height:30px;border-radius:50%;
    border:1px solid var(--line);background:var(--panel);color:var(--muted);cursor:pointer;font-size:15px;line-height:1}
  #helpPop .help-close:hover{color:var(--ink)}
  @media (max-width:640px){
    #helpPop{left:12px!important;right:12px;top:auto!important;bottom:12px;width:auto;max-height:72vh}
  }
  #toast{position:fixed;right:18px;bottom:18px;z-index:60;background:var(--ink);
    color:#fff;font-weight:700;border-radius:12px;padding:13px 17px;box-shadow:0 10px 30px rgba(16,24,40,.25);
    opacity:0;transform:translateY(10px);pointer-events:none;transition:all .25s ease;max-width:min(420px,90vw)}
  #toast.show{opacity:1;transform:none}
  .bell-wrap{position:relative;flex:none}
  .bell-btn{position:relative;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.2);color:#fff;
    border-radius:999px;width:42px;height:42px;font-size:18px;cursor:pointer;display:grid;place-items:center}
  .bell-btn:hover{background:rgba(255,255,255,.16)}
  .bell-badge{position:absolute;top:-5px;right:-5px;background:#dc2626;color:#fff;font-size:11px;font-weight:800;
    min-width:20px;height:20px;border-radius:999px;display:grid;place-items:center;padding:0 5px;border:2px solid #14213d}
  .bell-panel{display:none;position:absolute;top:calc(100% + 10px);right:0;width:min(380px,92vw);z-index:120;
    background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:14px;
    box-shadow:0 22px 50px rgba(0,0,0,.35);overflow:hidden}
  .bell-panel.open{display:block}
  .bell-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:13px 15px;
    border-bottom:1px solid var(--line);font-weight:850;color:var(--ink)}
  .bell-list{max-height:380px;overflow-y:auto}
  .bell-item{display:block;width:100%;text-align:left;background:transparent;border:0;border-bottom:1px solid var(--line);
    padding:11px 15px;cursor:pointer;color:var(--text)}
  .bell-item:hover{background:rgba(14,116,144,.07)}
  .bell-item.unread{background:rgba(14,116,144,.10)}
  .bell-item b{display:block;font-size:13.5px;color:var(--ink)}
  .bell-item span{display:block;font-size:12.5px;color:var(--muted);margin-top:2px;line-height:1.45;word-break:break-word}
  .bell-foot{padding:11px 15px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .bell-foot label{font-size:12.5px;color:var(--muted);display:flex;gap:5px;align-items:center;cursor:pointer}
  #alertStack{position:fixed;right:18px;bottom:18px;z-index:130;display:flex;flex-direction:column;gap:10px;
    width:min(360px,calc(100vw - 32px))}
  .alert-card{background:var(--panel);color:var(--text);border:1px solid var(--line);border-left:5px solid var(--accent);
    border-radius:14px;padding:14px 15px;box-shadow:0 18px 44px rgba(0,0,0,.30);animation:alertIn .25s ease}
  .alert-card.important{border-left-color:#dc2626}
  @keyframes alertIn{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
  .alert-card b{display:block;font-size:14.5px;color:var(--ink);padding-right:22px}
  .alert-card p{margin:5px 0 0;font-size:13px;color:var(--muted);line-height:1.5;word-break:break-word}
  .alert-card .alert-actions{display:flex;gap:8px;margin-top:11px}
  .alert-close{float:right;background:transparent;border:0;color:var(--muted);font-size:16px;cursor:pointer;
    padding:2px 4px;line-height:1}
  .alert-close:hover{color:var(--ink)}

  .dash-panels{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:14px;margin-top:16px;align-items:start}
  .dash-panels>.card{min-width:0}
  .recent-leads-list{max-height:360px;overflow-y:auto;overscroll-behavior:contain;padding-right:6px;scrollbar-width:thin}
  .recent-lead{padding:11px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
  .recent-lead:first-child{padding-top:2px}
  .recent-lead:last-child{border-bottom:0;padding-bottom:2px}
  .recent-lead b{display:block;color:var(--ink);line-height:1.4}
  .recent-lead span{display:block;color:var(--muted);font-size:13px;line-height:1.5;margin-top:2px}
  .dash-panels .dash-more{margin-top:14px;width:100%}
  @media (max-width:900px){
    .dash-panels{grid-template-columns:minmax(0,1fr)}
    .recent-leads-list{max-height:330px}
  }
  .chart{display:flex;align-items:flex-end;gap:10px;height:160px;padding-top:14px}
  .bar-wrap{flex:1;display:flex;flex-direction:column;align-items:center;gap:8px;height:100%;justify-content:flex-end;min-width:0}
  .bar{width:min(42px,80%);border-radius:7px 7px 3px 3px;min-height:5px;background:var(--accent);transition:height .5s ease}
  .bar-label{color:var(--muted);font-size:11px;font-weight:700;text-transform:capitalize}
  .bar-value{font-weight:800;font-size:13.5px;color:var(--ink)}

  .chat{max-width:560px;margin:0 auto;background:#fff;color:#14213d;border:1px solid var(--line);
    border-radius:18px;padding:18px;min-height:440px;display:flex;flex-direction:column;box-shadow:var(--shadow)}
  .chat-head{display:flex;align-items:center;gap:11px;padding-bottom:13px;border-bottom:1px solid var(--line);margin-bottom:13px}
  .msgs{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding-bottom:12px;max-height:52vh}
  .msg{max-width:84%;padding:10px 14px;border-radius:16px;white-space:pre-wrap;line-height:1.5;animation:pop .2s ease}
  @keyframes pop{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
  .msg.bot{background:#eef2f6;color:var(--text);align-self:flex-start;border-bottom-left-radius:5px}
  .msg.user{background:var(--accent);color:#fff;align-self:flex-end;border-bottom-right-radius:5px}
  .quick{display:flex;gap:8px;flex-wrap:wrap;align-self:flex-start}
  .quick button{background:#fff;border:1px solid #0e7490;color:#155e75;
    border-radius:999px;padding:7px 13px;cursor:pointer;font-weight:700}
  .quick button:hover{background:#ecfeff}
  .composer{display:flex;gap:9px}.composer input{margin:0}
  .conv{cursor:pointer}.conv:hover td{background:#f6f9fb}

  #login{position:fixed;inset:0;z-index:50;display:grid;grid-template-columns:1.1fr 1fr;background:var(--bg);overflow-y:auto}
  .login-hero{padding:52px;display:flex;flex-direction:column;justify-content:center;background:#14213d;color:#e6edf7}
  .login-hero h1{font-size:clamp(34px,4.6vw,52px);max-width:600px;color:#fff}
  .login-hero h1 .grad{color:#67e8f9}
  .login-hero p{color:#b9c7da;font-size:17px;line-height:1.65;max-width:530px}
  .login-points{display:grid;gap:11px;margin-top:28px;max-width:510px}
  .login-point{display:flex;gap:13px;align-items:flex-start;background:rgba(255,255,255,.05);
    border:1px solid rgba(255,255,255,.13);border-radius:13px;padding:14px 16px}
  .login-point b{display:block;margin-bottom:2px;color:#fff}
  .login-point span{color:#aebdd2;font-size:14px;line-height:1.5}
  .login-side{display:grid;place-items:center;padding:28px}
  .login-card{width:min(410px,94vw);background:#fff;color:#14213d;border:1px solid var(--line);
    border-radius:18px;padding:32px;box-shadow:var(--shadow)}
  .login-card .btn{width:100%;padding:13px}
  .signature{letter-spacing:.26em;font-size:9.5px;color:var(--muted);font-weight:700;margin-top:24px;text-align:center}
  /* barra de rolagem personalizada */
  ::-webkit-scrollbar{width:10px;height:10px}
  ::-webkit-scrollbar-track{background:transparent}
  ::-webkit-scrollbar-thumb{background:linear-gradient(180deg,#155e75,#0e7490);border-radius:999px;border:2px solid transparent;background-clip:padding-box}
  ::-webkit-scrollbar-thumb:hover{background:#22a7c9;background-clip:padding-box}
  html{scrollbar-width:thin;scrollbar-color:#0e7490 transparent}
  /* home escura total */
  #login{display:block;background:#0b1220;overflow-y:auto}
  .login-hero{max-width:1180px;margin:0 auto;padding:26px 28px 70px;background:transparent;min-height:100%}
  .main .topbar{padding:18px 40px 18px 56px}
  .topbar-actions{display:flex;gap:10px;flex-wrap:wrap}
  /* home: topo e rodape em largura total (100% da tela) */
  #login{overflow-x:hidden}
  #login>.topbar{width:100%;margin:0;position:relative;z-index:2;
    padding:16px max(28px,calc((100% - 1180px)/2 + 28px))}
  #login>.topbar .brand{padding:2px 0}
  #login>.home-footer{width:100%;margin:0;position:relative;z-index:1;
    background:#0d1830;border-top:1px solid rgba(103,232,249,.25);
    padding:24px max(28px,calc((100% - 1180px)/2 + 28px)) 30px}
  #login>.home-footer .features{margin:0;max-width:none}
  @media (max-width:900px){
    #login>.topbar{padding:14px 20px;flex-wrap:nowrap}
    #login>.topbar .topbar-actions{flex-wrap:nowrap}
    #login>.topbar .btn-cta,#login>.topbar .btn-ghost-dark{width:auto;padding:10px 14px;font-size:14px;white-space:nowrap}
    #login>.home-footer{padding:20px 20px 26px}
  }
  @media (max-width:480px){
    #login>.topbar{gap:8px}
    #login>.topbar .brand .logo{font-size:13px}
    #login>.topbar .btn-cta,#login>.topbar .btn-ghost-dark{padding:9px 11px;font-size:13px}
  }
  .btn-cta{background:#0e7490;color:#fff;border:0;border-radius:11px;padding:13px 22px;font-weight:850;cursor:pointer;font-size:15px}
  .btn-cta:hover{background:#155e75}
  .btn-ghost-dark{background:transparent;color:#e6edf7;border:1px solid rgba(255,255,255,.35);border-radius:11px;padding:12px 20px;font-weight:800;cursor:pointer;font-size:15px}
  .btn-ghost-dark:hover{border-color:#67e8f9;color:#67e8f9}
  .cta-row{display:flex;gap:12px;flex-wrap:wrap;margin:26px 0 8px}
  .cta-note{color:#8fa3bb;font-size:13.5px}
  .landing-section{margin-top:56px}
  .landing-section h2{color:#fff;font-size:clamp(24px,3.4vw,34px);margin:0 0 10px}
  .landing-section>p{max-width:680px}
  .benefit-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px;margin-top:22px}
  .benefit{background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.12);border-radius:15px;padding:20px}
  .benefit b{color:#fff;display:block;margin-bottom:6px;font-size:16px}
  .benefit p{color:#aebdd2;font-size:14.5px;margin:0;line-height:1.6}
  .pain-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;margin-top:22px}
  .pain{border-radius:15px;padding:20px;border:1px solid rgba(255,255,255,.12)}
  .pain.bad{background:rgba(185,28,28,.10)}
  .pain.good{background:rgba(21,128,61,.12)}
  .pain b{color:#fff;display:block;margin-bottom:10px}
  .pain ul{margin:0;padding-left:18px;color:#c3d2e4;line-height:1.75;font-size:14.5px}
  .faq{margin-top:20px;display:grid;gap:10px;max-width:820px}
  .faq details{background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.12);border-radius:13px;padding:16px 18px}
  .faq summary{color:#fff;font-weight:800;cursor:pointer}
  .faq p{color:#aebdd2;line-height:1.65;margin:10px 0 0;font-size:14.5px}
  .final-cta{margin-top:60px;text-align:center;background:rgba(14,116,144,.16);border:1px solid rgba(103,232,249,.35);border-radius:20px;padding:44px 26px}
  .final-cta h2{color:#fff;font-size:clamp(26px,3.6vw,38px);margin:0 0 12px}
  .final-cta p{margin:0 auto 24px;max-width:560px}
  /* modal de login */
  .modal-overlay{position:fixed;inset:0;z-index:80;background:rgba(4,10,20,.72);display:none;place-items:center;padding:18px;backdrop-filter:blur(3px)}
  .modal-overlay.open{display:grid}
  .modal-overlay .login-card{position:relative;animation:modalIn .22s ease}
  @keyframes modalIn{from{opacity:0;transform:translateY(14px) scale(.98)}to{opacity:1;transform:none}}
  .modal-close{position:absolute;top:12px;right:14px;background:transparent;border:0;font-size:22px;cursor:pointer;color:var(--muted);line-height:1}
  /* editor visual de fluxos */
  .flow-wrap{display:grid;grid-template-columns:1fr 330px;gap:16px;align-items:start}
  @media (max-width:900px){.flow-wrap{grid-template-columns:1fr}}
  .flow-canvas{position:relative;height:560px;overflow:auto;border:1px solid var(--line);border-radius:16px;
    background:radial-gradient(circle,#cbd5e1 1px,transparent 1px);background-size:22px 22px;background-color:var(--panel)}
  body.dark .flow-canvas{background:radial-gradient(circle,#2b3a4f 1px,transparent 1px);background-size:22px 22px;background-color:#101825}
  .flow-node{position:absolute;width:210px;background:var(--panel);border:2px solid var(--line);border-radius:14px;
    padding:12px 14px;cursor:grab;box-shadow:var(--shadow);user-select:none;touch-action:none;z-index:2}
  .flow-node:active{cursor:grabbing}
  .flow-node.selected{border-color:var(--accent)}
  .flow-node .ft{font-weight:850;font-size:13.5px;display:flex;justify-content:space-between;gap:8px}
  .flow-node .fb{color:var(--muted);font-size:12.5px;line-height:1.45;margin-top:5px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}
  .flow-node .connect{position:absolute;right:-13px;top:50%;transform:translateY(-50%);width:26px;height:26px;border-radius:50%;
    border:2px solid var(--accent);background:var(--panel);color:var(--accent);cursor:pointer;font-weight:900;line-height:1;z-index:3}
  .flow-node .connect.armed{background:var(--accent);color:#fff}
  .flow-palette{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
  .flow-palette button{border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:999px;
    padding:8px 13px;cursor:pointer;font-weight:750;font-size:13px}
  .flow-palette button:hover{border-color:var(--accent);color:var(--accent)}
  /* fundo animado da home: aneis girando e brilhos suaves */
  #login{position:fixed;inset:0;z-index:50}
  .bg-fx{position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:0}
  .bg-fx .ring{position:absolute;border:1px solid rgba(103,232,249,.16);border-radius:50%;animation:spinSlow 60s linear infinite}
  .bg-fx .ring::after{content:'';position:absolute;top:-4px;left:50%;width:8px;height:8px;border-radius:50%;background:rgba(103,232,249,.55);box-shadow:0 0 14px rgba(103,232,249,.8)}
  .bg-fx .ring.r1{width:560px;height:560px;top:-220px;right:-160px}
  .bg-fx .ring.r2{width:380px;height:380px;top:38%;left:-190px;animation-direction:reverse;animation-duration:80s;border-color:rgba(167,139,250,.16)}
  .bg-fx .ring.r2::after{background:rgba(167,139,250,.55);box-shadow:0 0 14px rgba(167,139,250,.8)}
  .bg-fx .ring.r3{width:720px;height:720px;bottom:-420px;right:12%;animation-duration:110s;border-color:rgba(34,167,201,.12)}
  .bg-fx .glow{position:absolute;border-radius:50%;filter:blur(90px);opacity:.5;animation:glowFloat 14s ease-in-out infinite alternate}
  .bg-fx .glow.g1{width:420px;height:420px;background:rgba(14,116,144,.35);top:-120px;left:8%}
  .bg-fx .glow.g2{width:360px;height:360px;background:rgba(124,58,237,.22);bottom:-100px;right:4%;animation-delay:-6s}
  @keyframes spinSlow{to{transform:rotate(360deg)}}
  @keyframes glowFloat{from{transform:translateY(0) scale(1)}to{transform:translateY(46px) scale(1.12)}}
  @media (prefers-reduced-motion:reduce){.bg-fx .ring,.bg-fx .glow{animation:none}}
  .login-hero{position:relative;z-index:1}
  /* hover nas caixas */
  .benefit,.pain,.example,.faq details,.login-point{transition:transform .25s ease,border-color .25s ease,background .25s ease,box-shadow .25s ease}
  .benefit:hover,.example:hover{transform:translateY(-5px);border-color:rgba(103,232,249,.55);background:rgba(255,255,255,.08);box-shadow:0 16px 34px rgba(0,0,0,.35)}
  .pain:hover{transform:translateY(-4px);box-shadow:0 16px 34px rgba(0,0,0,.3)}
  .faq details:hover{border-color:rgba(103,232,249,.45)}
  .btn-cta{transition:transform .2s ease,box-shadow .2s ease,background .2s ease}
  .btn-cta:hover{transform:translateY(-2px);box-shadow:0 12px 26px rgba(14,116,144,.45)}
  .btn-ghost-dark{transition:all .2s ease}
  .btn-ghost-dark:hover{transform:translateY(-2px)}
  .card{transition:box-shadow .25s ease,transform .25s ease}
  .demo-phone{transition:transform .35s ease}
  .demo-phone:hover{transform:translateY(-6px) rotate(-.6deg)}


  /* ---------- home / login: demonstração animada ---------- */
  .login-hero{justify-content:flex-start;gap:6px}
  .demo{margin:34px 0 8px}
  .demo-phone{background:#fff;color:#14213d;border-radius:26px;padding:16px 14px 18px;
    box-shadow:0 18px 44px rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.2)}
  .demo-head{display:flex;align-items:center;gap:9px;padding-bottom:11px;border-bottom:1px solid var(--line);margin-bottom:12px}
  .demo-head .avatar{width:30px;height:30px;font-size:12px}
  .demo-head b{font-size:13.5px;color:#14213d;display:block;line-height:1.2}
  .demo-head span{font-size:11.5px;color:#5b6b82}
  .demo-msgs{display:flex;flex-direction:column;gap:8px;min-height:252px}
  .demo-step{opacity:0;transform:translateY(8px);animation:demoCycle 16s ease infinite}
  .demo-step:nth-child(1){animation-delay:.4s}
  .demo-step:nth-child(2){animation-delay:2.6s}
  .demo-step:nth-child(3){animation-delay:4.6s}
  .demo-step:nth-child(4){animation-delay:6.8s}
  .demo-step:nth-child(5){animation-delay:9s}
  .demo-step:nth-child(6){animation-delay:11.2s}
  @keyframes demoCycle{
    0%{opacity:0;transform:translateY(8px)}
    4%{opacity:1;transform:none}
    88%{opacity:1;transform:none}
    96%,100%{opacity:0;transform:translateY(-4px)}
  }
  .demo-comment{align-self:flex-start;background:#fff7ed;border:1px solid #fed7aa;color:#7c2d12;
    border-radius:13px;padding:8px 12px;font-size:13px;line-height:1.45}
  .demo-comment small{display:block;color:#9a3412;font-weight:700;font-size:11px;margin-bottom:2px}
  .demo-bot{align-self:flex-start;background:#eef2f6;color:#14213d;border-radius:15px;border-bottom-left-radius:5px;
    padding:9px 13px;font-size:13.5px;line-height:1.5;max-width:92%}
  .demo-user{align-self:flex-end;background:var(--accent);color:#fff;border-radius:15px;
    border-bottom-right-radius:5px;padding:9px 13px;font-size:13.5px;line-height:1.5;max-width:88%}
  .demo-quick{display:flex;gap:7px;flex-wrap:wrap}
  .demo-quick span{border:1px solid var(--accent);color:var(--accent-dark);border-radius:999px;
    padding:5px 11px;font-size:12.5px;font-weight:700;background:#fff}
  .demo-note{align-self:stretch;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;
    border-radius:12px;padding:9px 12px;font-size:12.5px;font-weight:700;line-height:1.45}
  .demo-legend{display:grid;grid-template-columns:repeat(4,1fr);gap:18px}
  .demo-legend div{display:flex;gap:11px;align-items:flex-start}
  .demo-legend .n{flex:none;width:24px;height:24px;border-radius:50%;background:rgba(255,255,255,.12);
    color:#fff;font-size:12px;font-weight:800;display:grid;place-items:center;margin-top:1px}
  .demo-legend b{display:block;color:#fff;font-size:14.5px}
  .demo-legend span{color:#aebdd2;font-size:13.5px;line-height:1.5}
  .examples{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:22px 0 6px;max-width:900px}
  .example{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.13);
    border-radius:13px;padding:15px 16px}
  .example b{display:block;color:#fff;margin-bottom:5px;font-size:14.5px}
  .example p{color:#aebdd2;font-size:13.5px;line-height:1.55;margin:0}
  .features{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0 4px;max-width:900px}
  .features span{border:1px solid rgba(255,255,255,.2);color:#dbe4f0;border-radius:999px;
    padding:6px 13px;font-size:13px;font-weight:600}
  .login-links{margin-top:18px;text-align:center;font-size:13px;color:var(--muted)}
  .login-links a{color:var(--accent-dark);font-weight:600;text-decoration:none}
  .login-links a:hover{text-decoration:underline}
  .sch-layout{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:20px;align-items:start}
  .ig-preview{background:#fff;color:#14213d;border:1px solid var(--line);border-radius:18px;overflow:hidden;
    box-shadow:var(--shadow);max-width:400px;margin:0 auto;width:100%}
  .ig-head{display:flex;align-items:center;gap:10px;padding:12px 14px}
  .ig-avatar{width:36px;height:36px;border-radius:50%;background:var(--ink);color:#fff;flex:none;
    display:grid;place-items:center;font-weight:800;font-size:13px;border:2px solid #f0abfc}
  .ig-user{font-weight:800;font-size:14px;color:#111;line-height:1.2;word-break:break-all}
  .ig-sub{font-size:12px;color:#5b6b82}
  .ig-type{margin-left:auto;flex:none}
  .ig-media{background:#0f172a;aspect-ratio:4/5;display:grid;place-items:center;overflow:hidden;position:relative}
  .ig-media.reel{aspect-ratio:9/16;max-height:560px;width:100%}
  .ig-media img,.ig-media video{width:100%;height:100%;object-fit:cover;display:block}
  .ig-media video{object-fit:contain;background:#000}
  .ig-placeholder{display:none;place-items:center;text-align:center;color:#cbd5e1;padding:28px;
    font-size:13.5px;line-height:1.6}
  .ig-actions{display:flex;align-items:center;gap:16px;padding:11px 14px 4px;color:#111}
  .ig-actions svg{width:25px;height:25px;display:block}
  .ig-actions .spacer{flex:1}
  .ig-caption{padding:6px 14px 4px;font-size:14px;line-height:1.5;color:#111;white-space:pre-wrap;word-break:break-word}
  .ig-caption b{font-weight:800}
  .ig-when{padding:2px 14px 14px;font-size:12px;color:var(--muted)}
  .preview-wrap{position:sticky;top:18px}
  .preview-title{font-weight:800;color:var(--ink);margin:0 0 10px;text-align:center;font-size:13px;
    letter-spacing:.08em;text-transform:uppercase}
  .upload-box{border:1px dashed #b9c9d6;background:#f8fafc;border-radius:12px;padding:14px;margin:6px 0 14px}
  .upload-box input[type=file]{margin:8px 0 4px;background:#fff}
  .upload-status{font-size:13px;line-height:1.5;color:var(--muted);min-height:20px}
  .upload-status.ok{color:var(--ok);font-weight:700}
  .upload-status.err{color:var(--danger);font-weight:700}
  .upload-bar{height:8px;background:#e3e8ef;border-radius:999px;overflow:hidden;margin-top:8px;display:none}
  .upload-bar>div{height:100%;width:0;background:var(--accent);transition:width .2s ease}
  .btn[disabled]{opacity:.55;cursor:wait}
  .ig-count{position:absolute;top:10px;right:10px;background:rgba(15,23,42,.78);color:#fff;
    border-radius:999px;padding:3px 10px;font-size:12px;font-weight:800;z-index:2}
  .ig-dots{position:absolute;bottom:10px;left:0;right:0;display:flex;gap:5px;justify-content:center;z-index:2}
  .ig-dots span{width:6px;height:6px;border-radius:50%;background:rgba(255,255,255,.55)}
  .ig-dots span.on{background:#fff}
  .sch-slides{display:grid;grid-template-columns:repeat(auto-fill,minmax(86px,1fr));gap:10px;margin:10px 0 4px}
  .sch-slide{border:1px solid var(--line);border-radius:12px;overflow:hidden;background:var(--panel)}
  .sch-slide img{width:100%;aspect-ratio:4/5;object-fit:cover;display:block;background:#0f172a}
  .sch-slide .sch-slide-bar{display:flex;align-items:center;gap:2px;padding:4px 6px;font-size:12px;color:var(--muted)}
  .sch-slide .sch-slide-bar b{color:var(--ink);margin-right:auto}
  .sch-slide button{border:0;background:transparent;color:var(--muted);cursor:pointer;
    font-size:14px;line-height:1;padding:5px 6px;border-radius:7px;min-width:28px;min-height:28px}
  .sch-slide button:hover{color:var(--ink);background:var(--bg)}
  body.dark .upload-box{background:#101825;border-color:var(--line)}
  body.dark .upload-box input[type=file]{background:#0f141c;color:var(--text)}
  @media (max-width:900px){
    .sch-layout{grid-template-columns:1fr}
    .preview-wrap{position:static;order:-1}
    .ig-preview{max-width:min(400px,100%)}
  }
  @media (prefers-reduced-motion:reduce){
    .demo-step{animation:none;opacity:1;transform:none}
  }
  #menuBtn{display:none;background:transparent;border:0;color:#fff;font-size:22px;line-height:1;padding:6px 8px;cursor:pointer}
  #menuOverlay{display:none}
  @media (max-width:900px){
    .shell{grid-template-columns:1fr}
    .sidebar{position:sticky;top:0;height:auto;flex-direction:row;align-items:center;
      padding:12px 16px;z-index:40}
    .brand{padding:0}
    .brand .logo{font-size:14px}
    .brand small{display:none}
    .side-foot{display:none}
    #menuBtn{display:block}
    .sidebar{gap:10px;z-index:70}
    #nav{position:fixed;top:0;left:0;bottom:0;width:min(280px,82vw);z-index:60;
      display:flex!important;flex-direction:column;gap:2px;background:#14213d;
      padding:74px 14px calc(18px + env(safe-area-inset-bottom));overflow-y:auto;
      transform:translateX(-105%);transition:transform .25s ease;box-shadow:0 0 40px rgba(0,0,0,.35)}
    body.menu-open #nav{transform:none}
    #menuOverlay{position:fixed;inset:0;background:rgba(10,18,32,.45);z-index:55}
    body.menu-open #menuOverlay{display:block}
    body.menu-open{overflow:hidden}
    .nav-item{width:100%;flex-direction:row;gap:11px;padding:12px 12px;
      color:#c7d2e0;font-size:15px;border-radius:10px;text-align:left}
    .nav-item:hover{background:rgba(255,255,255,.07);color:#fff}
    .nav-item.active{background:rgba(255,255,255,.13);color:#fff}
    .nav-item .ico{font-size:16px}
    .shell.collapsed{grid-template-columns:1fr}
    .shell.collapsed .nav-item{justify-content:flex-start;font-size:15px;padding:12px}
    .shell.collapsed .nav-item .ico{font-size:16px;margin:0}
    .shell.collapsed .brand .logo{display:block}
    .collapse-btn{display:none}
    #nav .nav-item{min-height:48px}
    .main{padding:0 16px 40px}
    .topbar{gap:10px;margin:0 -16px 18px;padding:14px 16px}
    .user-chip{padding:5px 7px 5px 12px;font-size:13.5px}
    .grid{grid-template-columns:1fr 1fr;gap:11px}
    .card{padding:16px}
    .metric{font-size:30px}
    .hero{padding:22px}
    .row>*{min-width:100%}
    table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}
    th,td{padding:10px 8px;white-space:nowrap}
    td{white-space:normal;min-width:110px}
    .chat{min-height:70vh;border-radius:14px;padding:14px}
    #toast{left:16px;right:16px;bottom:20px;max-width:none;text-align:center}
    #login{grid-template-columns:1fr}
    .login-hero{padding:30px 20px 26px}
    .login-hero h1{font-size:30px}
    .login-points{display:none}
    .demo{margin-top:24px}
    .demo-legend{grid-template-columns:1fr 1fr;gap:16px}
    .demo-phone{max-width:330px;width:100%;margin:0 auto}
    .examples{grid-template-columns:1fr}
    .login-side{padding:22px 16px 40px;place-items:start center}
    .login-card{padding:26px 22px}
  }
  @media (max-width:420px){
    .grid{grid-template-columns:1fr}
  }

  /* ===== Sistema de design Techne (repaginada elegante) ===== */
  :root{
    --bg:#f4f6f8;--panel:#ffffff;--ink:#12233f;--text:#22303f;--muted:#64748a;
    --line:#e2e8f0;--accent:#0e7490;--accent-dark:#155e75;--accent-soft:#ecf6f8;
    --ok:#15803d;--warn:#b45309;--danger:#b91c1c;--radius:16px;
    --shadow:0 1px 2px rgba(18,35,63,.05),0 8px 24px -12px rgba(18,35,63,.14);
    --btn-h:42px;--btn-h-small:34px;--btn-radius:10px;
  }
  body.dark{
    --bg:#0d131c;--panel:#16202e;--ink:#e9eff7;--text:#d7e1ec;--muted:#93a5ba;
    --line:#263448;--accent:#1f9dc0;--accent-dark:#17809f;--accent-soft:#12303c;
    --shadow:0 1px 2px rgba(0,0,0,.35),0 10px 28px -12px rgba(0,0,0,.55);
  }
  body{font-size:15px;line-height:1.55;letter-spacing:-.003em}
  h1{font-weight:800} h2{font-weight:750;letter-spacing:-.01em}
  .subtitle{font-size:14.5px}
  /* botoes: um padrao so, em todo o app */
  .btn,.btn-cta,.btn-ghost-dark{
    display:inline-flex;align-items:center;justify-content:center;gap:8px;
    min-height:var(--btn-h);padding:0 18px;border-radius:var(--btn-radius);
    font-size:14px;font-weight:700;line-height:1;letter-spacing:.005em;
    border:1px solid transparent;cursor:pointer;text-decoration:none;white-space:nowrap;
    transition:background .15s ease,border-color .15s ease,color .15s ease,box-shadow .15s ease,transform .1s ease;
  }
  .btn{background:var(--accent);color:#fff;border-color:var(--accent);box-shadow:0 1px 2px rgba(14,116,144,.25)}
  .btn:hover{background:var(--accent-dark);border-color:var(--accent-dark)}
  .btn:active{transform:translateY(1px);box-shadow:none}
  .btn.ghost{background:var(--panel);color:var(--accent-dark);border-color:#c4d8df;box-shadow:none}
  .btn.ghost:hover{background:var(--accent-soft);border-color:#9fc3cd;color:var(--accent-dark)}
  body.dark .btn.ghost{color:#7dd3e8;border-color:#2c4a56}
  body.dark .btn.ghost:hover{background:#12303c;border-color:#3a6575;color:#a5e3f2}
  .btn.danger{background:var(--panel);color:var(--danger);border-color:#efc7c7;box-shadow:none}
  .btn.danger:hover{background:#fdf2f2;border-color:#e2a3a3;color:var(--danger)}
  body.dark .btn.danger{border-color:#5b2b2b}
  body.dark .btn.danger:hover{background:#2c1717;border-color:#7a3a3a}
  .btn.success{background:var(--ok);border-color:var(--ok);color:#fff}
  .btn.success:hover{background:#166534;border-color:#166534}
  .btn.small{min-height:var(--btn-h-small);padding:0 13px;font-size:13px;border-radius:9px}
  .btn[disabled],.btn:disabled{opacity:.55;cursor:not-allowed;transform:none}
  .btn:focus-visible,.btn-cta:focus-visible,.btn-ghost-dark:focus-visible,
  button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .btn-cta{background:var(--accent);color:#fff;min-height:48px;padding:0 24px;font-size:15px}
  .btn-cta:hover{background:var(--accent-dark);transform:translateY(-1px);box-shadow:0 10px 22px -8px rgba(14,116,144,.55)}
  .btn-ghost-dark{background:transparent;color:#e6edf7;border-color:rgba(255,255,255,.35);min-height:48px;padding:0 22px;font-size:15px}
  .btn-ghost-dark:hover{border-color:#67e8f9;color:#67e8f9;transform:translateY(-1px)}
  .login-card .btn{min-height:48px;font-size:15px}
  .flow-palette button,.quick button{
    display:inline-flex;align-items:center;min-height:var(--btn-h-small);padding:0 14px;
    border-radius:999px;border:1px solid #c4d8df;background:var(--panel);color:var(--accent-dark);
    font-size:13px;font-weight:700;cursor:pointer;transition:all .15s ease}
  .flow-palette button:hover,.quick button:hover{background:var(--accent-soft);border-color:#9fc3cd}
  body.dark .flow-palette button,body.dark .quick button{color:#7dd3e8;border-color:#2c4a56}
  .collapse-btn{border-radius:var(--btn-radius);min-height:38px;font-size:13px}
  .flow-canvas.expanded .flow-close{border-radius:var(--btn-radius);min-height:var(--btn-h);padding:0 18px;font-weight:700}
  .bell-btn{width:42px;height:42px}
  /* cards, tabelas, formularios */
  .card{border-radius:var(--radius);padding:22px}
  .card.hover:hover{border-color:#c9d6e2;box-shadow:0 4px 10px rgba(18,35,63,.06),0 16px 34px -16px rgba(18,35,63,.22)}
  body.dark .card.hover:hover{border-color:#33465e}
  .hero{border-radius:18px}
  table{font-size:14px}
  th{padding:10px 10px;font-weight:700}
  td{padding:13px 10px}
  .conv:hover td{background:var(--accent-soft)}
  input,select,textarea{border-radius:var(--btn-radius);padding:11px 13px;border-color:#ccd6e0;transition:border-color .15s ease,box-shadow .15s ease}
  input:hover,select:hover,textarea:hover{border-color:#aebfd0}
  input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(14,116,144,.16)}
  label{font-size:13px;font-weight:650;color:var(--text)}
  .badge{padding:4px 11px;font-size:12px;font-weight:650}
  .badge.on{background:#e7f6ec;color:#166534}
  .badge.off{background:#fdecec;color:#b91c1c}
  .badge.neutral{background:#eef2f6;color:#5b6b82}
  body.dark .badge.on{background:#123324;color:#4ade80}
  body.dark .badge.off{background:#331818;color:#f87171}
  body.dark .badge.neutral{background:#1d2a3c;color:#a9bccd}
  .tag{background:var(--accent-soft);border:1px solid #c8e2e9;color:var(--accent-dark);font-weight:600;padding:3px 11px}
  body.dark .tag{border-color:#2c4a56;color:#7dd3e8}
  .step{border-radius:14px;background:var(--panel)}
  .banner{border-radius:14px}
  .nav-item{border-radius:10px;font-weight:600;min-height:42px}
  .nav-item.active{background:rgba(255,255,255,.14);box-shadow:inset 2px 0 0 #22a7c9}
  .sidebar{background:#101f38}
  .topbar{background:#101f38;border-bottom:2px solid var(--accent)}
  .metric{font-weight:800}
  #toast{border-radius:12px;background:#101f38}
  .alert-card{border-radius:14px}


  /* cabecalho do painel: uma linha enxuta, sem quebrar */
  .main .topbar{flex-wrap:nowrap}
  .topbar-left{flex:0 1 360px;min-width:220px}
  .topbar-right{display:flex;align-items:center;gap:10px;flex-wrap:nowrap;flex:none;margin-left:auto}
  .ws-picker-wrap{position:relative;margin-top:8px}
  .ws-picker-btn{display:flex;align-items:center;gap:10px;width:100%;min-height:52px;
    background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.2);color:#fff;
    border-radius:12px;padding:8px 12px;cursor:pointer;text-align:left}
  .ws-picker-btn:hover{background:rgba(255,255,255,.14)}
  .ws-picker-text{flex:1;min-width:0}
  .ws-picker-text b{display:block;font-size:14px;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ws-picker-text small{display:block;color:#9fb3cc;font-size:12px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ws-picker-caret{flex:none;color:#c7d2e0}
  .ws-current{display:flex;align-items:center;gap:10px;margin-top:6px;min-width:0}
  .ws-current .ws-picker-text b{font-size:17px;font-weight:900;color:#fff}
  .user-meta{min-width:0;max-width:230px}
  .user-name{font-weight:850;font-size:14px;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .user-email{color:#9fb3cc;font-size:12px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .user-chip{flex:none}
  @media (max-width:900px){
    .main .topbar{flex-wrap:nowrap;gap:8px;margin:0 -16px 16px;padding:10px 12px;align-items:center}
    .topbar-left{flex:1 1 auto;min-width:0}
    .main .topbar .crumb{display:none}
    .ws-picker-wrap{margin-top:0}
    .ws-picker-btn{min-height:46px;border-radius:999px;padding:5px 10px 5px 6px;gap:8px}
    .ws-picker-btn .avatar,.ws-current .avatar{width:32px!important;height:32px!important;font-size:12px}
    .ws-picker-text b{font-size:13.5px}
    .ws-picker-text small{font-size:11.5px}
    .ws-current{margin-top:0;gap:8px}
    .ws-current .ws-picker-text b{font-size:15px}
    .topbar-right{gap:8px}
    .bell-btn{width:40px;height:40px;font-size:17px}
    .bell-panel{position:fixed;left:12px;right:12px;top:118px;width:auto}
    .user-chip{gap:6px;padding:4px}
    .user-chip .user-meta{display:none}
    .user-chip .avatar{width:32px;height:32px;font-size:12px}
    .user-chip .btn.small{min-height:36px;padding:0 11px}
    .grid{grid-template-columns:1fr 1fr;gap:10px}
    .card{padding:16px;min-width:0}
    .metric{font-size:28px}
    .metric-label{font-size:13px;line-height:1.4}
    .hero{padding:20px}
    .hero .btn{flex:1 1 150px}
  }
  @media (max-width:420px){
    .grid{grid-template-columns:1fr 1fr}
    .main .topbar{padding:9px 10px;gap:7px}
    .topbar-right{gap:7px}
    .user-chip .btn.small{padding:0 9px}
  }
  @media (max-width:340px){
    .grid{grid-template-columns:1fr}
    .ws-picker-text small{display:none}
  }
  /* metricas das publicacoes */
  .post-metrics{display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;font-size:13px;color:var(--text)}
  .post-metrics span{white-space:nowrap}
  .post-metrics b{font-weight:800}
  .badge.star{background:#fef3c7;color:#92400e}
  .badge.warn{background:#fef3c7;color:#92400e}
  body.dark .badge.warn{background:#3a2c10;color:#fbbf24}
  body.dark .badge.star{background:#3a2c10;color:#fbbf24}
  tr.top-post td{background:#fffbeb}
  body.dark tr.top-post td{background:#2a2110}
  .metrics-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px;margin:0 0 18px}
  .metrics-summary .card{padding:16px 18px}
  .metrics-summary .metric{font-size:26px;line-height:1.15}
  .metrics-summary .metric-label{color:var(--muted);font-size:13px;margin-top:2px}
  /* editor de texto visual leve */
  .rich-wrap{position:relative;margin:6px 0 12px}
  .rich-toolbar{display:flex;flex-wrap:wrap;gap:4px;padding:6px;border:1px solid #ccd6e0;
    border-bottom:0;border-radius:10px 10px 0 0;background:#f8fafc}
  body.dark .rich-toolbar{background:#131c29;border-color:var(--line)}
  .rich-btn{min-width:34px;height:32px;padding:0 8px;border:1px solid transparent;
    background:transparent;color:var(--text);border-radius:8px;cursor:pointer;font-size:14px}
  .rich-btn:hover{background:var(--accent-soft);border-color:var(--line)}
  .rich-editor{border:1px solid #ccd6e0;border-radius:0 0 10px 10px;padding:11px 13px;
    background:#fff;color:var(--text);line-height:1.55;overflow-y:auto;max-height:340px;
    word-break:break-word;outline:none}
  body.dark .rich-editor{background:#101825;border-color:var(--line)}
  .rich-wrap:focus-within .rich-toolbar,.rich-wrap:focus-within .rich-editor{border-color:var(--accent)}
  .rich-wrap:focus-within .rich-editor{box-shadow:0 0 0 3px rgba(14,116,144,.16)}
  .rich-editor.is-empty:before{content:attr(data-placeholder);color:var(--muted);pointer-events:none}
  .rich-editor ul{margin:4px 0;padding-left:22px}
  .rich-editor a{color:var(--accent);word-break:break-all}
  .rich-counter{text-align:right;font-size:12px;color:var(--muted);margin-top:3px}
  .rich-counter.over{color:var(--danger);font-weight:700}
  .rich-pop{position:absolute;z-index:80;top:46px;left:6px;background:var(--panel);
    border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);padding:8px;
    max-width:min(340px,calc(100vw - 24px));max-height:min(320px,60vh);overflow-y:auto}
  .rich-pop[hidden]{display:none!important}
  .rich-pop:not(.rich-open){display:none!important}
  .rich-pop.emoji:not([hidden]){display:grid;grid-template-columns:repeat(8,36px);gap:2px}
  .rich-pop.emoji button{width:36px;height:36px;font-size:18px;background:transparent;
    border:0;border-radius:8px;cursor:pointer}
  .rich-pop.emoji button:hover{background:var(--accent-soft)}
  .rich-pop.vars:not([hidden]){display:flex;flex-direction:column;gap:2px;min-width:min(210px,92vw)}
  .rich-pop.vars button{text-align:left;padding:8px 10px;background:transparent;border:0;
    border-radius:8px;cursor:pointer;color:var(--text);font-size:13.5px}
  .rich-pop.vars button:hover{background:var(--accent-soft)}
  @media (max-width:640px){
    .rich-btn{min-width:38px;height:36px}
    .rich-pop.emoji{grid-template-columns:repeat(7,38px)}
    .rich-pop.emoji button{width:38px;height:38px}
  }
  @media (max-width:900px){
    .card{padding:18px}
    .btn{min-height:44px}
    .btn.small{min-height:38px}
    .btn-cta,.btn-ghost-dark{width:100%}
    .cta-row{flex-direction:column;align-items:stretch}
  }
  /* home: hero em duas colunas, conversa do agente ao lado do texto (padrao imagem social); plano na secao de preco */
  .hero-grid{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(320px,.95fr);
    gap:40px;align-items:center;margin-top:18px}
  .hero-copy h1{margin:0 0 18px}
  .hero-copy>p{color:#b9c7da;font-size:17px;line-height:1.65;max-width:560px;margin:0}
  .hero-points{display:flex;flex-wrap:wrap;gap:8px;margin-top:20px}
  .hero-points span{border:1px solid rgba(255,255,255,.2);color:#dbe4f0;border-radius:999px;
    padding:6px 13px;font-size:13px;font-weight:600}

  .hero-chat{justify-self:end;width:100%;max-width:440px;background:#fff;color:#14213d;
    border-radius:24px;padding:20px 20px 18px;box-shadow:0 24px 54px rgba(0,0,0,.38);
    border:1px solid rgba(255,255,255,.25)}
  .hero-chat-head{display:flex;align-items:center;gap:11px;padding-bottom:14px;
    border-bottom:1px solid #e3e8ef;margin-bottom:14px}
  .hero-chat-head .avatar{width:38px;height:38px;font-size:13px;flex:none}
  .hero-chat-head b{font-size:15px;color:#14213d;display:block;line-height:1.25}
  .hero-chat-head span{font-size:12.5px;color:#15803d;font-weight:700}
  .hero-chat-head .live{margin-left:auto;background:#ecf6f8;color:#155e75;border:1px solid #c8e2e9;
    border-radius:999px;padding:4px 11px;font-size:11px;font-weight:800;letter-spacing:.05em;text-transform:uppercase}
  .hero-msgs{display:flex;flex-direction:column;gap:9px;min-height:292px}
  .hero-step{opacity:0;transform:translateY(8px);animation:heroCycle 15s ease infinite}
  .hero-step:nth-child(1){animation-delay:.4s}
  .hero-step:nth-child(2){animation-delay:2.8s}
  .hero-step:nth-child(3){animation-delay:5.2s}
  .hero-step:nth-child(4){animation-delay:7.6s}
  .hero-step:nth-child(5){animation-delay:10.2s}
  @keyframes heroCycle{
    0%{opacity:0;transform:translateY(8px)}
    4%{opacity:1;transform:none}
    89%{opacity:1;transform:none}
    97%,100%{opacity:0;transform:translateY(-4px)}
  }
  .hero-client{align-self:flex-end;background:#0e7490;color:#fff;border-radius:16px;
    border-bottom-right-radius:5px;padding:10px 14px;font-size:14px;line-height:1.5;max-width:88%}
  .hero-agent{align-self:flex-start;background:#eef2f6;color:#14213d;border-radius:16px;
    border-bottom-left-radius:5px;padding:10px 14px;font-size:14px;line-height:1.5;max-width:92%}
  .hero-agent small{display:block;color:#0e7490;font-weight:800;font-size:11px;
    letter-spacing:.04em;text-transform:uppercase;margin-bottom:3px}
  .hero-pix{align-self:flex-start;width:min(300px,94%);background:#f7fbfc;border:1px solid #c8e2e9;
    border-radius:16px;border-bottom-left-radius:5px;padding:13px 14px}
  .hero-pix b{color:#14213d;font-size:14.5px;display:block}
  .hero-pix span{color:#5b6b82;font-size:12.5px;line-height:1.45;display:block;margin:2px 0 10px}
  .hero-pix .pix-btn{display:block;text-align:center;background:#15803d;color:#fff;border-radius:10px;
    padding:10px 12px;font-size:13.5px;font-weight:800}
  .hero-sale{align-self:stretch;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;
    border-radius:13px;padding:11px 14px;font-size:13px;font-weight:800;line-height:1.45}
  .hero-sale span{display:block;color:#3f7a55;font-weight:600;font-size:12.5px;margin-top:2px}
  @media (prefers-reduced-motion:reduce){
    .hero-step{animation:none;opacity:1;transform:none}
  }
  .plan-card{background:#fff;color:#14213d;border-radius:20px;padding:28px 28px 24px;
    box-shadow:0 24px 54px rgba(0,0,0,.38);border:1px solid rgba(255,255,255,.25)}
  .plan-card .plan-tag{display:inline-block;background:#ecf6f8;color:#155e75;border:1px solid #c8e2e9;
    border-radius:999px;padding:4px 12px;font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase}
  .plan-card h2{color:#14213d;font-size:21px;margin:14px 0 4px}
  .plan-card .plan-sub{color:#5b6b82;font-size:14px;line-height:1.55;margin:0}
  .plan-price{display:flex;align-items:baseline;gap:6px;margin:18px 0 2px;color:#14213d}
  .plan-price .cur{font-size:20px;font-weight:800}
  .plan-price .val{font-size:56px;font-weight:850;letter-spacing:-.03em;line-height:1}
  .plan-price .per{color:#5b6b82;font-weight:700}
  .plan-note{color:#5b6b82;font-size:13px;margin:0 0 16px}
  .plan-list{list-style:none;margin:0 0 20px;padding:0;display:grid;gap:9px}
  .plan-list li{display:flex;gap:10px;align-items:flex-start;font-size:14.5px;line-height:1.45;color:#22303f}
  .plan-list li::before{content:'✓';flex:none;width:20px;height:20px;border-radius:50%;
    background:#e7f6ec;color:#15803d;font-weight:900;font-size:12px;display:grid;place-items:center;margin-top:1px}
  .plan-card .btn-cta{width:100%;min-height:52px;font-size:16px}
  .plan-card .plan-safe{text-align:center;color:#5b6b82;font-size:12.5px;margin:12px 0 0;line-height:1.5}
  .plans-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;align-items:stretch;margin-top:26px}
  .plans-grid .plan-card{display:flex;flex-direction:column}
  .plans-grid .plan-list{flex:1}
  .plan-card.featured{border:2px solid #22a7c9;box-shadow:0 18px 44px rgba(14,116,144,.35);position:relative}
  .plan-card .plan-badge{position:absolute;top:-14px;left:50%;transform:translateX(-50%);background:#0e7490;color:#fff;
    font-size:12px;font-weight:850;letter-spacing:.06em;padding:6px 14px;border-radius:999px;white-space:nowrap}
  .plan-card.featured .plan-tag{background:#0e7490;color:#fff;border-color:#0e7490}
  @media(max-width:900px){.plans-grid{grid-template-columns:1fr}.plan-card.featured{order:-1}}
  .pricing-wrap{display:grid;grid-template-columns:minmax(0,1fr) minmax(320px,440px);
    gap:40px;align-items:center}
  .pricing-copy p{color:#aebdd2;line-height:1.65;max-width:560px}
  .pricing-copy ul{color:#c3d2e4;line-height:1.9;padding-left:18px;margin:14px 0 0}
  @media (max-width:980px){
    .hero-grid{grid-template-columns:1fr;gap:28px}
    .hero-chat{justify-self:start;max-width:480px}
    .pricing-wrap{grid-template-columns:1fr;gap:26px}
    .plan-card{max-width:480px}
  }
  @media (max-width:480px){
    .demo-legend{grid-template-columns:1fr}
    .hero-chat{padding:17px 15px 15px;border-radius:20px}
    .hero-msgs{min-height:0}
    .plan-card{padding:22px 20px}
    .plan-price .val{font-size:46px}
    .hero-copy>p{font-size:16px}
  }
</style>
</head>
<body>

<div id="login" class="hidden">
  <div class="bg-fx" aria-hidden="true">
    <div class="glow g1"></div><div class="glow g2"></div>
    <div class="ring r1"></div><div class="ring r2"></div><div class="ring r3"></div>
  </div>
  <div class="topbar">
    <div class="brand"><div class="logo">TECHNE <span>AUTOMAÇÕES</span></div><small>TECHNE DIGITAL</small></div>
    <div class="topbar-actions">
      <button class="btn-ghost-dark" onclick="openLogin()">Entrar</button>
      <a href="/cadastro" class="btn-cta" style="text-decoration:none">Criar minha conta</a>
    </div>
  </div>
  <section class="login-hero">
    <div class="hero-grid">
      <div class="hero-copy">
        <h1>Seu Instagram e WhatsApp atendendo e vendendo <span class="grad">sozinhos.</span></h1>
        <p>Enquanto você lê isto, alguém comentou no post de um concorrente e recebeu resposta em segundos. Com a Techne Automações, esse alguém é o seu cliente: comentário vira conversa, conversa vira lead, o Pix cai no chat e o post sai no horário — 24 horas por dia, sem você ficar preso no celular.</p>
        <div class="cta-row">
          <a href="/cadastro" class="btn-cta" style="text-decoration:none">Assinar agora →</a>
          <a href="#plano" class="btn-ghost-dark" style="text-decoration:none">Quero aproveitar</a>
        </div>
        <p class="cta-note">Planos a partir de R$ 149/mês · contatos ilimitados, sem custo por contato · sem fidelidade</p>
        <div class="hero-points"><span>Agente de IA</span><span>Pix no chat</span><span>Agendamento de posts</span><span>Leads organizados</span></div>
      </div>
      <aside class="hero-chat" aria-label="Conversa automática do agente de IA com um cliente">
        <div class="hero-chat-head"><div class="avatar">TD</div>
          <div><b>suaempresa</b><span>● Agente de IA online</span></div>
          <span class="live">Ao vivo</span></div>
        <div class="hero-msgs">
          <div class="hero-step hero-client">Oi! Vi o post de vocês. Ainda tem disponível? 🙋</div>
          <div class="hero-step hero-agent"><small>Agente de IA</small>Oi, Maria! Tem sim 😊 Quer que eu já reserve o seu?</div>
          <div class="hero-step hero-client">Quero! Como faço para pagar?</div>
          <div class="hero-step hero-pix"><b>Pix para fechar agora</b>
            <span>Pagamento direto na conversa, sem sair do Instagram ou do WhatsApp.</span>
            <span class="pix-btn">Pagar com Pix</span></div>
          <div class="hero-step hero-sale">✓ Pagamento confirmado — venda fechada
            <span>Lead salvo no painel, com nome e WhatsApp · você só acompanha</span></div>
        </div>
      </aside>
    </div>

    <div class="demo" aria-label="Como a automação trabalha">
      <div class="demo-legend">
        <div><span class="n">1</span><div><b>Comentário com palavra-chave</b><span>“EU QUERO”, “AGENTE” ou a palavra que você definir.</span></div></div>
        <div><span class="n">2</span><div><b>Direct automático com botões</b><span>Resposta em segundos, mesmo fora do horário comercial.</span></div></div>
        <div><span class="n">3</span><div><b>Lead organizado</b><span>Nome, WhatsApp e e-mail coletados, com tags e origem.</span></div></div>
        <div><span class="n">4</span><div><b>Conteúdo agendado</b><span>Reels e posts publicados sozinhos no horário programado.</span></div></div>
      </div>
    </div>

    <div class="examples">
      <div class="example"><b>Loja</b><p>Posta o produto, quem comenta “EU QUERO” recebe preço e link no direct e vira lead com WhatsApp para fechar a venda.</p></div>
      <div class="example"><b>Clínica e serviços</b><p>Palavra-chave no direct responde dúvidas, coleta nome e telefone e manda o link de agendamento da consulta.</p></div>
      <div class="example"><b>Infoproduto</b><p>Live ou post de lançamento: comentário vira direct, captura o e-mail e entrega o material sem ninguém online.</p></div>
    </div>

    <div class="cta-row"><a href="/cadastro" class="btn-cta" style="text-decoration:none">Quero aproveitar →</a></div>

    <div class="landing-section">
      <h2>Você está perdendo venda no direct — e nem percebe</h2>
      <p>Cliente que comenta e não recebe resposta não espera: ele compra de quem respondeu primeiro. Veja a diferença:</p>
      <div class="pain-grid">
        <div class="pain bad"><b>Sem automação</b><ul>
          <li>Comentário “EU QUERO” sem resposta por horas</li>
          <li>Direct acumulado no fim de semana e feriado</li>
          <li>Lead perdido porque ninguém anotou o WhatsApp</li>
          <li>Post esquecido no horário de pico</li>
          <li>Você refém do celular o dia inteiro</li></ul></div>
        <div class="pain good"><b>Com a Techne Automações</b><ul>
          <li>Resposta em segundos, dia e noite</li>
          <li>Direct que coleta nome, WhatsApp e e-mail sozinho</li>
          <li>Lead organizado no painel, pronto para o comercial</li>
          <li>Reels e posts agendados publicando sozinhos</li>
          <li>Você só entra para fechar a venda</li></ul></div>
      </div>
    </div>

    <div class="landing-section">
      <h2>Tudo que a sua empresa precisa, em um painel só</h2>
      <div class="benefit-grid">
        <div class="benefit"><b>⚡ Automação no direct e comentários</b><p>Palavra-chave dispara conversa com botões, coleta os dados do cliente e entrega link, preço ou agendamento — sem ninguém online.</p></div>
        <div class="benefit"><b>▤ Agendamento de posts e Reels</b><p>Programe a semana inteira de conteúdo e veja a prévia exatamente como vai aparecer no Instagram.</p></div>
        <div class="benefit"><b>✦ Agente de IA com a sua base</b><p>Uma IA que responde dúvidas usando as informações da sua empresa — preços, horários, serviços — no seu tom.</p></div>
        <div class="benefit"><b>🟢 WhatsApp integrado</b><p>O lead capturado no Instagram já pode receber mensagem no WhatsApp, onde a venda realmente fecha.</p></div>
        <div class="benefit"><b>◎ Leads e caixa de entrada</b><p>Todos os contatos com tags, origem e histórico. Nada de lead perdido em conversa esquecida.</p></div>
        <div class="benefit"><b>⇄ Integrações</b><p>Google Sheets, Zapier, Make, CRM e webhook: o lead cai direto na ferramenta que você já usa.</p></div>
      </div>
      <div class="cta-row"><a href="/cadastro" class="btn-cta" style="text-decoration:none">Assinar agora →</a><a href="#plano" class="btn-ghost-dark" style="text-decoration:none">Ver o plano</a></div>
    </div>


    <div class="landing-section">
      <h2>O que é a Techne Automações?</h2>
      <p>A <strong>Techne Automações</strong> é uma plataforma brasileira de <strong>automação de Instagram e WhatsApp para empresas</strong>, com <strong>agente de IA</strong> que atende no direct, nos comentários e no WhatsApp oficial (API da Meta), <strong>vendas com Pix no chat</strong>, <strong>agendamento de posts e Reels</strong> e leads organizados em Kanban. É uma alternativa brasileira ao ManyChat: em português, cobrada em real e com suporte local.</p>
      <p><strong>Preço:</strong> Essencial R$ 149/mês, IA R$ 249/mês com IA integrada e Pro R$ 499/mês, por empresa, sem fidelidade, com <strong>contatos ilimitados e sem custo por contato</strong> em todos os planos, no cartão de crédito, Pix ou boleto. <strong>Para quem:</strong> lojas, clínicas, prestadores de serviço, restaurantes, infoprodutos e agências que atendem vários clientes, cada um em espaço isolado.</p>
      <p>Na prática: o cliente comenta “EU QUERO”, recebe resposta em segundos no direct, deixa nome e WhatsApp, tira dúvidas com a IA treinada nas informações da sua empresa e pode pagar por Pix sem sair da conversa — enquanto seus posts saem sozinhos no horário programado.</p>
    </div>

    <div class="landing-section" id="plano">
      <h2>Planos para cada momento da sua empresa</h2>
      <p>Sem pegadinha de contato ativo e sem cobrar em dólar: <strong>contatos ilimitados, sem custo por contato</strong>, em todos os planos. Você assina, conecta o Instagram e o WhatsApp da empresa e a automação começa a trabalhar no mesmo dia.</p>
      <div class="plans-grid" id="plansGrid">
        <aside class="plan-card" data-plan-card="essencial" aria-label="Plano Essencial">
          <span class="plan-tag">Para começar</span>
          <h2>Essencial</h2>
          <p class="plan-sub">Automação completa para atender e vender, com a sua própria chave de IA.</p>
          <div class="plan-price"><span class="cur">R$</span><span class="val" data-plan-price>149</span><span class="per">/mês</span></div>
          <p class="plan-note">por empresa · sem fidelidade · cancele quando quiser</p>
          <ul class="plan-list">
            <li>Instagram e WhatsApp oficiais (API da Meta)</li>
            <li><strong>Contatos ilimitados, sem custo por contato</strong></li>
            <li>Fluxos automáticos com editor visual arrasta e solta</li>
            <li>Agendamento de posts, Reels e carrosséis</li>
            <li>Disparos segmentados por tag</li>
            <li>Vendas com Pix direto no chat</li>
            <li>Caixa de entrada unificada e leads em Kanban</li>
            <li>Agente de IA com a sua chave (Gemini, OpenAI ou Claude)</li>
          </ul>
          <a href="/cadastro?plano=essencial" class="btn-cta" style="text-decoration:none">Assinar o Essencial →</a>
          <p class="plan-safe">Cartão de crédito, Pix ou boleto</p>
        </aside>
        <aside class="plan-card featured" data-plan-card="ia" aria-label="Plano IA">
          <span class="plan-badge">MAIS ESCOLHIDO</span>
          <span class="plan-tag">IA integrada</span>
          <h2>IA</h2>
          <p class="plan-sub">Tudo do Essencial com a IA já integrada, sem configurar chave.</p>
          <div class="plan-price"><span class="cur">R$</span><span class="val" data-plan-price>249</span><span class="per">/mês</span></div>
          <p class="plan-note">por empresa · sem fidelidade · cancele quando quiser</p>
          <ul class="plan-list">
            <li>Tudo do plano Essencial</li>
            <li><strong>Contatos ilimitados, sem custo por contato</strong></li>
            <li>Agente de IA integrada, sem configurar chave</li>
            <li>1.000.000 de tokens de IA por mês inclusos</li>
            <li>30 imagens de criativos com IA por mês</li>
            <li>Criação de posts e legendas com IA</li>
            <li>Acabou o limite? Use sua chave ou faça upgrade</li>
          </ul>
          <a href="/cadastro?plano=ia" class="btn-cta" style="text-decoration:none">Assinar agora →</a>
          <p class="plan-safe">Cartão de crédito, Pix ou boleto · automação oficial, sem risco para a sua conta</p>
        </aside>
        <aside class="plan-card" data-plan-card="pro" aria-label="Plano Pro">
          <span class="plan-tag">Alto volume</span>
          <h2>Pro</h2>
          <p class="plan-sub">Para quem vende muito: limites maiores de IA e suporte prioritário.</p>
          <div class="plan-price"><span class="cur">R$</span><span class="val" data-plan-price>499</span><span class="per">/mês</span></div>
          <p class="plan-note">por empresa · sem fidelidade · cancele quando quiser</p>
          <ul class="plan-list">
            <li>Tudo do plano IA</li>
            <li><strong>Contatos ilimitados, sem custo por contato</strong></li>
            <li>3.000.000 de tokens de IA por mês inclusos</li>
            <li>100 imagens de criativos com IA por mês</li>
            <li>Suporte prioritário da Techne</li>
            <li>Ideal para alto volume de conversas</li>
          </ul>
          <a href="/cadastro?plano=pro" class="btn-cta" style="text-decoration:none">Assinar o Pro →</a>
          <p class="plan-safe">Cartão de crédito, Pix ou boleto</p>
        </aside>
      </div>
      <p class="cta-note" style="text-align:center;margin-top:18px">Pagamento por cartão de crédito, Pix ou boleto · cancele quando quiser, dentro da plataforma</p>
    </div>

    <div class="landing-section">
      <h2>Perguntas frequentes</h2>
      <div class="faq">
        <details><summary>Isso pode bloquear minha conta do Instagram?</summary>
          <p>Não. A Techne Automações usa a API oficial da Meta — a mesma via das ferramentas aprovadas. Nada de robô paralelo ou senha compartilhada com terceiros.</p></details>
        <details><summary>Preciso saber programar?</summary>
          <p>Não. Você monta o fluxo clicando: palavra-chave, mensagem, botões e coleta de dados. A gente configura junto com você no começo.</p></details>
        <details><summary>Funciona para o meu tipo de negócio?</summary>
          <p>Loja, clínica, prestador de serviço, infoproduto, restaurante: se o seu cliente chama no direct ou comenta nos posts, a automação trabalha por você.</p></details>
        <details><summary>Quanto custa?</summary>
          <p>São três planos por empresa, sem fidelidade: <strong>Essencial R$ 149/mês</strong> (automação completa, IA com a sua chave), <strong>IA R$ 249/mês</strong> (IA integrada com 1.000.000 de tokens e 30 imagens por mês) e <strong>Pro R$ 499/mês</strong> (até 3 contas de Instagram, WhatsApp e Facebook, limites maiores e suporte prioritário). Todos com contatos ilimitados, sem custo por contato. Pagamento por cartão de crédito, Pix ou boleto.</p></details>
        <details><summary>Posso cancelar quando quiser?</summary>
          <p>Pode. A assinatura é mensal, sem fidelidade, e o cancelamento é feito por você mesmo dentro da plataforma.</p></details>
        <details><summary>E se eu atendo vários clientes?</summary>
          <p>Cada cliente tem o espaço dele, isolado: campanhas, leads e agendamentos separados, sem mistura de dados.</p></details>
      </div>
    </div>

    <div class="final-cta">
      <h2>Seu próximo cliente já está no seu direct.</h2>
      <p>Ative a automação hoje a partir de R$ 149/mês, com contatos ilimitados, e pare de perder venda por demora na resposta. Leva poucos minutos para começar.</p>
      <div class="cta-row" style="justify-content:center">
        <a href="/cadastro" class="btn-cta" style="text-decoration:none">Assinar agora →</a>
        <button class="btn-ghost-dark" onclick="openLogin()">Entrar na plataforma</button>
      </div>
      <p class="cta-note" style="margin-top:14px">Seja Notado. Seja Lembrado.</p>
    </div>


    <div class="landing-section" style="text-align:center">
      <h2>Conhece alguém que perde venda no direct?</h2>
      <p style="margin:0 auto 16px">Compartilhe a Techne Automações com quem precisa automatizar Instagram e WhatsApp.</p>
      <div class="cta-row" style="justify-content:center;flex-wrap:wrap">
        <a class="btn-ghost-dark" style="text-decoration:none" target="_blank" rel="noopener" href="https://wa.me/?text=Conhe%C3%A7a%20a%20Techne%20Automa%C3%A7%C3%B5es%3A%20seu%20Instagram%20e%20WhatsApp%20atendendo%20e%20vendendo%20sozinhos%2C%20com%20agente%20de%20IA%2C%20Pix%20no%20chat%2C%20agendamento%20de%20posts%20e%20leads%20organizados.%20Automa%C3%A7%C3%A3o%20oficial%20via%20API%20da%20Meta%2C%20em%20portugu%C3%AAs%20e%20em%20real.%20https%3A//automacoes.technedigital.com.br/">Compartilhar no WhatsApp</a>
        <a class="btn-ghost-dark" style="text-decoration:none" target="_blank" rel="noopener" href="https://www.linkedin.com/sharing/share-offsite/?url=https%3A//automacoes.technedigital.com.br/">Compartilhar no LinkedIn</a>
        <a class="btn-ghost-dark" style="text-decoration:none" target="_blank" rel="noopener" href="https://twitter.com/intent/tweet?text=Conhe%C3%A7a%20a%20Techne%20Automa%C3%A7%C3%B5es%3A%20seu%20Instagram%20e%20WhatsApp%20atendendo%20e%20vendendo%20sozinhos%2C%20com%20agente%20de%20IA%2C%20Pix%20no%20chat%2C%20agendamento%20de%20posts%20e%20leads%20organizados.%20Automa%C3%A7%C3%A3o%20oficial%20via%20API%20da%20Meta%2C%20em%20portugu%C3%AAs%20e%20em%20real.%20https%3A//automacoes.technedigital.com.br/">Compartilhar no X</a>
        <button class="btn-ghost-dark" onclick="navigator.clipboard&&navigator.clipboard.writeText('https://automacoes.technedigital.com.br/');this.textContent='Link copiado ✓'">Copiar link</button>
      </div>
    </div>
  </section>
  <footer class="home-footer">
    <div class="features">
      <span>Automações no direct e comentários</span><span>Agendamento de posts e Reels</span>
      <span>WhatsApp</span><span>Agente de IA</span><span>Leads e caixa de entrada</span>
      <span>Integrações e webhook</span><span>Um espaço por cliente</span>
    </div>
  </footer>
  <div class="modal-overlay" id="loginModal" onclick="if(event.target===this)closeLogin()">
    <div class="login-card">
      <button class="modal-close" onclick="closeLogin()" aria-label="Fechar">×</button>
      <h2 style="font-size:26px;margin-bottom:6px">Bem-vindo de volta</h2>
      <p class="muted" style="margin:0 0 22px;line-height:1.55">Entre com o e-mail e a senha da sua conta Techne Automações.</p>
      <label>E-mail</label>
      <input type="email" id="loginEmail" autocomplete="username" placeholder="voce@empresa.com.br">
      <label>Senha</label>
      <input type="password" id="loginPassword" autocomplete="current-password" placeholder="Sua senha"
        onkeydown="if(event.key==='Enter')doLogin()">
      <div id="loginTotpWrap" style="display:none">
        <label>Código de verificação (2FA)</label>
        <input type="text" id="loginTotp" inputmode="numeric" autocomplete="one-time-code"
          placeholder="Código de 6 dígitos ou de recuperação"
          onkeydown="if(event.key==='Enter')doLogin()">
      </div>
      <p id="loginError" class="warn" style="min-height:20px;margin:0 0 10px"></p>
      <button class="btn" onclick="doLogin()">Entrar na plataforma →</button>
      <a href="/auth/google" class="btn ghost" style="width:100%;display:block;text-align:center;margin-top:10px;text-decoration:none">Entrar com Google</a>
      <p style="text-align:center;margin:14px 0 0"><a href="#" onclick="forgotPassword(event)" style="color:#0e7490;font-weight:700;text-decoration:none">Esqueci minha senha</a>
      · <a href="/cadastro" style="color:#0e7490;font-weight:700;text-decoration:none">Criar conta</a></p>
      <p id="forgotMsg" class="muted" style="text-align:center;line-height:1.6"></p>
      <div class="login-links"><a href="/privacidade">Privacidade</a> · <a href="/termos">Termos de Uso</a> · <a href="/compartilhamento-de-dados">Compartilhamento de dados</a> · <a href="/exclusao-de-dados">Exclusão de dados</a></div>
      <div class="signature">TECHNE DIGITAL · SEJA NOTADO. SEJA LEMBRADO.</div>
    </div>
  </div>
</div>

<div id="menuOverlay" onclick="toggleMenu(false)"></div>
<div class="shell hidden" id="shell">
  <aside class="sidebar" id="sidebar">
    <button id="menuBtn" aria-label="Abrir menu" onclick="toggleMenu()">☰</button>
    <div class="brand"><div class="logo">TECHNE <span>AUTOMAÇÕES</span></div><small>TECHNE DIGITAL</small></div>
    <nav id="nav" style="display:flex;flex-direction:column;gap:2px"></nav>
    <button class="collapse-btn" id="collapseBtn" onclick="toggleSidebar()" title="Recolher/expandir menu">⇤ Recolher menu</button>
    <div class="side-foot">
      Automação oficial via API da Meta.<br>
      <strong style="color:#fff">Seja Notado. Seja Lembrado.</strong>
    </div>
  </aside>
  <div class="main">
    <div class="topbar">
      <div class="topbar-left">
        <div class="crumb" id="crumb">Techne Automações</div>
        <div id="workspacePicker"></div>
      </div>
      <div class="topbar-right">
        <div class="bell-wrap">
          <button class="bell-btn" id="bellBtn" onclick="toggleBell()" title="Alertas em tempo real" aria-label="Alertas">🔔<span class="bell-badge hidden" id="bellBadge">0</span></button>
          <div class="bell-panel" id="bellPanel"></div>
        </div>
        <div class="user-chip" id="userChip"></div>
      </div>
    </div>
    <div id="banner"></div>
    <main id="app">Carregando…</main>
  </div>
</div>
<div class="cookie-banner" id="cookieBanner" hidden>
  <p>Usamos apenas o cookie essencial de sessão (para manter seu login) e preferências guardadas no seu navegador. Sem rastreamento publicitário. Saiba mais em <a href="/privacidade">Privacidade</a> e <a href="/compartilhamento-de-dados">Compartilhamento de dados</a>.</p>
  <button class="btn small" onclick="acceptCookies()">Entendi</button>
</div>
<div id="toast"></div>
<div id="alertStack"></div>

<script>
var state={section:'dashboard',me:null,workspaceId:null,campaigns:[],editing:null,editingSchedule:null,schedules:[],
  simSession:null,simChannel:'direct',simMessages:[],clients:[],previewId:null,igUsername:'',
  uploadingMedia:false,events:[],unreadEvents:0,eventsSince:null,eventsTimer:null,alertCards:[],scheduleSort:'data'};
var SECTIONS=[
  ['dashboard','Dashboard','▦'],['campaigns','Campanhas e fluxos','⚡'],
  ['inbox','Caixa de entrada','✉'],['leads','Leads','◎'],['meetings','Reuniões','📅'],['sales','Vendas','🛒'],
  ['simulator','Simulador','◐'],['instagram','Instagram','⬢'],
  ['schedules','Agendamentos','▤'],['prospecting','Prospecção','◎'],['broadcasts','Disparos','➤'],['contacts','Contatos','☎'],
  ['integrations','Integrações','⇄'],
  ['clients','Clientes','♟',true],['billing','Financeiro','$',true],['usage','Uso e custos','◔'],['audit','Auditoria','☰',true],
  ['subscription','Minha assinatura','$'],['settings','Minha conta','⚙']
];
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){
  return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}

/* ===== Ajuda "i": instrucoes de configuracao em popover ===== */
var HELP_VARS={};
var HELP_TEXTS={
'campanhas':{t:'Campanhas e fluxos',h:'<p>Cada campanha espera uma palavra-chave no direct ou num comentário e conduz a conversa passo a passo até virar lead.</p><ul><li><strong>Editor visual:</strong> arraste os cards e ligue as setinhas.</li><li><strong>Editar fluxo:</strong> o mesmo fluxo em lista.</li><li>Pausar não apaga nada: a campanha só para de responder.</li></ul><p>Teste antes no Simulador para ver a conversa como o seguidor vê.</p>'},
'editor-fluxo':{t:'Editor visual de fluxos',h:'<p>Arraste os cards para organizar. Para ligar um passo ao próximo, clique no círculo de saída do card e depois no card de destino.</p><p>Clique num card para editar o conteúdo dele ao lado. Use <strong>Expandir editor</strong> para trabalhar em tela cheia e <strong>Esc</strong> para sair.</p><p>Passos úteis: mensagem com botões, coletar nome/WhatsApp/e-mail, tag, link, WhatsApp, webhook, planilha, CRM, agente de IA e agendamento.</p>'},
'inbox':{t:'Caixa de entrada',h:'<p>Escolha a conta no seletor para ver só a caixa daquele número de WhatsApp, @ do Instagram ou Página do Facebook, ou veja todas juntas.</p><p>Ao <strong>assumir uma conversa</strong>, a IA e os fluxos automáticos pausam nela e você responde manualmente pelo mesmo canal. Devolva para a automação quando terminar.</p>'},
'reunioes':{t:'Reuniões agendadas',h:'<p>Reuniões marcadas pelo agente de IA nas conversas e as criadas manualmente ficam aqui, com calendário, link para participar e o lead.</p><p><strong>Google Agenda:</strong> use <strong>Adicionar ao Google Agenda</strong> ou baixe o arquivo <strong>.ics</strong> em cada reunião. Ainda não há sincronização automática de ida e volta sem conectar sua conta Google; o link do Calendly/Google configurado em Integrações → Calendário é enviado ao lead e usado para consultar ocupados.</p><p>Você recebe alerta 1 hora antes e no horário. Mensagem automática ao lead não sai sozinha fora da janela de 24h.</p>'},
'leads':{t:'Leads capturados',h:'<p>Quem deixou nome, WhatsApp ou e-mail nas conversas aparece aqui, com a rede de origem.</p><p>Arraste os cards entre as colunas conforme o atendimento avança. Clique num card para ver a ficha completa, o histórico da conversa e suas anotações.</p>'},
'vendas':{t:'Vendas pelo chat',h:'<p>Cadastre os produtos aqui. Na conversa, o agente apresenta o catálogo e, ao fechar o pedido, gera o Pix usando a <strong>sua chave do Asaas</strong> (Integrações → Asaas) e o dinheiro cai direto na sua conta.</p><p>Quando o cliente paga, o pedido é marcado como pago, o lead vai para <strong>Ganho</strong> e você recebe um alerta.</p><p>Sem a chave do Asaas configurada, o agente apresenta o catálogo mas não gera o Pix.</p>'},
'instagram':{t:'Conectar o Instagram',h:'<p>Clique em <strong>Conectar Instagram</strong> e entre com a conta do Facebook que administra a Página vinculada ao Instagram profissional da empresa.</p><p>Autorize as permissões pedidas: são elas que permitem responder directs e comentários e publicar os posts agendados, tudo pela API oficial da Meta.</p><p>Se aparecer mais de uma conta, escolha a da empresa. Para trocar de conta depois, use <strong>Reconectar</strong>.</p>'},
'instagram-manual':{t:'Conexão manual (contingência)',h:'<p>Use só se o login oficial ainda não estiver liberado.</p><ol><li>No painel da Meta, gere um token de acesso da conta profissional.</li><li>Cole aqui o ID da conta, o @ e o token.</li><li>Salve: o token fica guardado sem exibição e usado só neste espaço.</li></ol>'},
'instagram-webhook':{t:'Webhook da Meta',h:'<p>No app da Meta, cadastre a URL do webhook mostrada nesta tela e assine os campos:</p><ul><li><code>messages</code></li><li><code>messaging_postbacks</code></li><li><code>comments</code></li></ul><p>Os eventos são roteados automaticamente para o cliente dono da conta, e cada conta conectada é assinada nos webhooks pela plataforma.</p><p>Login unificado com a configuração personalizada do app. Permissões: <code>instagram_basic</code>, <code>instagram_manage_messages</code>, <code>instagram_manage_comments</code>, <code>instagram_content_publish</code> e permissões de Página.</p>'},
'agendamentos':{t:'Agendamentos',h:'<p>Programe Reels, posts e carrosséis: a plataforma publica sozinha no Instagram conectado, no horário escolhido, e também na Página do Facebook vinculada se a opção estiver marcada.</p><p>Envie o arquivo do seu aparelho ou cole um link público. Na prévia você vê como o post vai ficar.</p><p><strong>Carrossel:</strong> envie de 2 a 10 imagens de uma vez (ou cole um link por linha). A ordem dos slides é a ordem da lista; use as setas nas miniaturas para trocar.</p><p><strong>Capa do Reel:</strong> opcional. Envie uma imagem de capa ou informe em qual segundo do vídeo fica a capa. Se os dois forem preenchidos, vale a imagem de capa.</p><p>Depois de publicado, as métricas (visualizações, curtidas, comentários) aparecem aqui para você saber o que mais rendeu.</p>'},
'criativo-post':{t:'Criar post com IA',h:'<p>Descreva o post do seu negócio (ex.: “sexta da pizza, foto apetitosa, promoção de hoje”) e a IA cria a imagem e a legenda já com o nome da empresa.</p><p>Você pode gerar um post só ou uma sequência de vários dias. Confira a prévia, ajuste a legenda se quiser e agende.</p>'},
'webhook':{t:'Webhook de saída',h:'<p>Avisamos outra ferramenta (POST JSON) quando um lead é criado/atualizado ou uma conversa começa.</p><ol><li>Cole a URL de destino da ferramenta.</li><li>Marque os eventos que quer receber.</li><li>Salve e clique em <strong>Enviar teste</strong> para conferir a chegada.</li></ol>'},
'whatsapp':{t:'WhatsApp (Meta Cloud API)',h:'<p><strong>Conectar WhatsApp</strong> abre a janela oficial da Meta: entre com o Facebook da empresa, escolha ou crie a conta WhatsApp Business e o número. A plataforma guarda a conexão com segurança, sem você copiar token. A configuração manual continua como alternativa.</p><p>Envie mensagem para os leads direto da tela de Leads, pelo número oficial da empresa. Texto livre só dentro da janela de 24h desde a última mensagem do cliente; fora dela, use um template aprovado.</p><p>Onde pegar os dados: no app da Meta, em WhatsApp → Configuração da API, ficam o <strong>Phone number ID</strong> e o <strong>ID da conta (WABA)</strong>. O token permanente é gerado em Configurações do negócio → Usuários do sistema, com as permissões de mensagens e gerenciamento do WhatsApp.</p><p>Você pode cadastrar vários números: com o canal WhatsApp ligado no agente de IA, ele responde em todos eles.</p>'},
'agente-ia':{t:'Agente de IA',h:'<p>Quando nenhuma campanha casar com a mensagem, a IA responde com as instruções da empresa. Campanhas têm prioridade sobre a IA.</p><ol><li>Escolha o provedor e cole a chave dele (fica guardada sem exibição).</li><li>Marque os canais: Instagram, comentários, WhatsApp e Messenger.</li><li>Escreva as instruções e a meta da conversa.</li><li>Alimente a base de conhecimento: quanto mais completa, menos a IA inventa. Atualize quando preços ou regras mudarem.</li></ol><p>Arquivos da base: textos, tabelas de preço, cardápio e FAQ em .txt, .md, .csv ou .json, até 10. O agente busca o trecho certo para cada pergunta.</p><p>Webhooks já cadastrados no app da Meta: WhatsApp <code>/webhook/whatsapp</code> e Messenger <code>/webhook/messenger</code>, com o mesmo token de verificação do Instagram.</p>'},
'asaas-vendas':{t:'Asaas — vendas pelo chat',h:'<p>Sua chave do Asaas para gerar Pix na conversa e receber direto na sua conta. Cada empresa usa a sua chave.</p><ol><li>No Asaas, em <strong>Integrações → API</strong>, copie a chave e cole aqui.</li><li>Escolha o ambiente: sandbox para testar, produção para valer.</li><li>Crie um token de webhook aqui e cadastre no Asaas, em <strong>Integrações → Webhooks</strong>, esta URL com o mesmo token e os eventos de pagamento:</li></ol><p><code>{url}</code></p><p>É esse webhook que avisa a plataforma quando o Pix é pago. Depois clique em <strong>Testar conexão</strong>.</p>'},
'atendimento':{t:'Follow-up, horário e respostas rápidas',h:'<p><strong>Follow-up:</strong> quem parou de responder recebe uma mensagem de retomada depois das horas escolhidas, uma vez por rodada e dentro da janela de 24h.</p><p><strong>Horário de atendimento:</strong> fora do horário e dos dias marcados, o cliente recebe a mensagem configurada, uma vez por conversa ao dia.</p><p><strong>Respostas rápidas:</strong> textos prontos, um por linha, que aparecem na Caixa de entrada para responder com um clique.</p>'},
'calendario':{t:'Calendário / agendamento',h:'<p>Cole o link do Google Agenda, Calendly ou similar. Campanhas com a opção ligada incluem “Agende aqui: link” na mensagem final, e o agente usa o link ao marcar horários.</p><p><strong>Endereço secreto iCal:</strong> no Google Agenda, vá em Configurações → sua agenda → Integrar agenda → Endereço secreto no formato iCal. Cole aqui para o agente consultar os horários ocupados. Não compartilhe esse link.</p><p><strong>Calendly:</strong> o token de acesso pessoal e a URI do tipo de evento permitem ao agente consultar os horários livres.</p>'},
'sheets':{t:'Google Sheets',h:'<p>Cada lead novo cai direto na sua planilha, com nome, WhatsApp, e-mail, tags, campanha e origem.</p><ol><li>Na planilha, abra <strong>Extensões → Apps Script</strong>.</li><li>Publique como <strong>App da Web</strong>, com acesso para qualquer pessoa.</li><li>Cole aqui a URL gerada e clique em <strong>Enviar teste</strong>.</li></ol>'},
'zapier':{t:'Zapier e Make',h:'<p>Conecte com milhares de ferramentas pelo gatilho de webhook. Cada lead novo dispara o seu fluxo.</p><ol><li>No Zapier, crie um Zap com <strong>Webhooks by Zapier → Catch Hook</strong> (ou, no Make, um cenário com <strong>Custom webhook</strong>).</li><li>Cole aqui a URL do gatilho.</li><li>Salve e envie um teste.</li></ol>'},
'rdstation':{t:'RD Station',h:'<p>Lead novo vira conversão na Base de Leads e pode disparar automações no RD.</p><p>Onde pegar a chave: RD Station → App Store → Gerar chave de API. Cole a chave aqui, confira o identificador da conversão e envie um lead de teste.</p>'},
'mailchimp':{t:'Mailchimp',h:'<p>Lead novo entra na sua audiência com nome e tags.</p><p>Onde pegar: Mailchimp → Account → Extras → API Keys → Create A Key. O ID da audiência fica em Audience → Settings. Cole os dois aqui e envie um lead de teste.</p>'},
'activecampaign':{t:'ActiveCampaign',h:'<p>Lead novo vira contato com tag, pronto para as automações.</p><p>Onde pegar: ActiveCampaign → Settings → Developer. Lá estão a URL da conta e a chave de API. Cole aqui, confira a tag aplicada e envie um lead de teste.</p>'},
'leadlovers':{t:'Leadlovers',h:'<p>Lead novo entra direto na máquina/funil que você escolher.</p><p>Onde pegar: Leadlovers → perfil → Preferências → Token Web API. O código da máquina aparece na URL da máquina; o da sequência é opcional. Cole aqui e envie um lead de teste.</p>'},
'financeiro-asaas':{t:'Configuração do Asaas (assinaturas)',h:'<p>É esta chave que cobra a mensalidade dos clientes da plataforma. Pagamento confirmado ativa a conta do cliente automaticamente.</p><ol><li>No Asaas, em <strong>Integrações → API</strong>, copie a chave e cole aqui.</li><li>Crie um token de webhook aqui.</li><li>No Asaas, em <strong>Integrações → Webhooks</strong>, cadastre esta URL com o mesmo token, envio sequencial ligado:</li></ol><p><code>{url}</code></p><p>Eventos para marcar:</p><ul><li>CHECKOUT_PAID, CHECKOUT_CANCELED, CHECKOUT_EXPIRED</li><li>SUBSCRIPTION_CREATED, SUBSCRIPTION_DELETED, SUBSCRIPTION_INACTIVATED</li><li>PAYMENT_CREATED, PAYMENT_CONFIRMED, PAYMENT_RECEIVED</li><li>PAYMENT_OVERDUE, PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED</li></ul><p>Página pública de cadastro: <code>/cadastro</code>. Use sandbox para testar e produção para dinheiro real. Se a chave já estiver no card Asaas de Integrações, selecione aquele espaço no topo e reaproveite sem colar de novo.</p>'},
'planos-extras':{t:'Planos da plataforma',h:'<p>Os três planos vendidos no cadastro e na home: <strong>Essencial</strong> (IA só com a chave do cliente), <strong>IA</strong> (destaque, IA integrada com limite mensal de tokens e imagens) e <strong>Pro</strong> (limites maiores).</p><p>Contatos ilimitados, sem custo por contato, em todos.</p><p>Editar nome, preço ou limites vale para novos cadastros e trocas de plano; assinaturas existentes não mudam sozinhas.</p><p>Ao atingir o limite, a IA integrada pausa até o mês seguinte e o cliente é avisado para fazer upgrade ou usar a própria chave, que nunca é bloqueada.</p>'},
'criativos-ia':{t:'Criativos com IA (token do admin)',h:'<p>Token usado para gerar os posts com IA dos clientes.</p><p>Sem token aqui, a plataforma usa o token já cadastrado no agente de IA. Gemini e OpenAI geram imagem; Claude só legenda.</p><p>No modelo, o automático escolhe o melhor disponível na sua chave.</p>'},
'google-login':{t:'Login social (Google)',h:'<p>Permite entrar com a conta Google, sem senha da plataforma.</p><ol><li>No Google Cloud Console, crie um cliente OAuth do tipo aplicativo da Web.</li><li>Cadastre este redirecionamento autorizado:</li></ol><p><code>{url}</code></p><p>Cole aqui o Client ID e o Client Secret. Quem entra com Google e ainda não é cliente cai direto no cadastro/checkout.</p>'},
'assinaturas':{t:'Assinaturas',h:'<p>Status de cada cliente: <strong>Aprovado/Ativo</strong>, <strong>Aguardando pagamento</strong>, <strong>Em atraso</strong> ou <strong>Desativado</strong>.</p><p>A sincronização com o Asaas é automática: pagamento confirmado ativa a conta sozinho. Se algo ficar pendente, clique em <strong>Verificar pagamento agora</strong> na linha do cliente.</p><p><strong>Liberar 7 dias</strong> destrava temporariamente; <strong>Bloquear</strong> pausa as automações na hora.</p>'},
'disparos':{t:'Disparos de campanha',h:'<p>Importe contatos, segmente por tag e programe campanhas no WhatsApp ou Instagram.</p><p>Importação: CSV com colunas <code>nome;whatsapp;email;tags</code> (aceita vírgula ou ponto e vírgula). Quem responder PARE ou SAIR sai automaticamente dos próximos disparos.</p><p>No WhatsApp, texto livre só alcança quem falou com você nas últimas 24h. Para os demais, use um template aprovado pela Meta.</p>'},
'templates':{t:'Templates do WhatsApp',h:'<p>Mensagens pré-aprovadas pela Meta para marketing e utilidade. São elas que alcançam quem está fora da janela de 24h.</p><p>Crie o template aqui e ele vai para aprovação da Meta. Depois de aprovado, ele aparece na lista para usar nos disparos. Use <code>{{1}}</code> no texto para o primeiro nome do contato.</p>'},
'prospeccao':{t:'Prospecção com IA',h:'<p>Você define o perfil de empresa que vende e a plataforma encontra empresas com telefone, e-mail e site, valida os contatos e organiza o pipeline: encontradas, abordadas e quem respondeu.</p><p><strong>Fonte dos dados:</strong> Google Places (dados públicos de empresas) ou lista importada por você. A origem e a data de cada empresa ficam registradas.</p><p><strong>LGPD:</strong> aborde só empresas com relação comercial plausível (interesse legítimo), identifique sua empresa, ofereça saída fácil e nunca aborde quem pediu para sair: quem responde PARE ou SAIR é bloqueado automaticamente.</p>'},
'prospeccao-busca':{t:'Buscar empresas',h:'<p>Informe segmento, região e porte. A busca usa a sua chave do Google Places (Integrações) e traz nome, telefone, site e avaliação das empresas encontradas.</p><p>Telefone celular com DDD é marcado como <strong>WhatsApp provável</strong>: é uma estimativa pelo formato do número, não uma confirmação da Meta. Confira antes de abordar em volume.</p><p>Sem chave do Google, importe uma lista CSV: a validação e a organização funcionam do mesmo jeito.</p>'},
'prospeccao-abordagem':{t:'Abordagem sem spam',h:'<p>A abordagem vira um <strong>rascunho em Disparos</strong>: nada sai sem você revisar e clicar em enviar.</p><p>No primeiro contato pelo WhatsApp, a Meta exige <strong>template aprovado</strong> para quem nunca falou com você. Mensagem livre fora da janela de 24h pode não entregar e prejudicar seu número.</p><p>Quem responder aparece como <strong>Respondeu</strong> no pipeline e você recebe um alerta para o vendedor assumir a conversa.</p>'},
'google-places':{t:'Google Places (prospecção)',h:'<p>Chave usada para buscar empresas por segmento e região na tela de Prospecção.</p><ol><li>No Google Cloud Console, crie ou escolha um projeto e ative a <strong>Places API</strong>.</li><li>Em APIs e serviços → Credenciais, crie uma <strong>chave de API</strong> e restrinja à Places API.</li><li>Cole a chave aqui e salve. Ela fica guardada criptografada e nunca aparece na tela.</li></ol><p>O Google cobra por busca/detalhe conforme a tabela dele, com cota gratuita mensal. Cada empresa buscada consome um detalhe.</p>'},
'contatos':{t:'Contatos',h:'<p>Sua base para disparos e campanhas: importe, busque e organize por tags.</p><p>Importação: CSV com colunas <code>nome;whatsapp;email;tags</code> ou cole a lista direto. Contatos repetidos são atualizados, não duplicados.</p>'},
'uso-custos':{t:'Uso e custos',h:'<p>Consumo do mês medido pela plataforma: tokens reais que o Gemini, OpenAI ou Claude reportam a cada resposta, imagens geradas e mensagens de WhatsApp.</p><p>O custo é uma estimativa pelos preços configurados nesta tela. A fatura oficial é a do provedor de IA e da Meta.</p><p>Você pode definir limites mensais por cliente para segurar o consumo.</p>'},
'precos-uso':{t:'Preços para estimativa',h:'<p>Preços usados só para estimar o custo na tela. Ajuste quando o provedor mudar a tabela.</p><p>Valores em dólar: tokens de entrada e saída por milhão, custo por imagem e por mensagem de WhatsApp enviada, mais a cotação do dólar para converter.</p>'},
'clientes':{t:'Clientes da Techne',h:'<p>Cada cliente tem o próprio espaço, login e Instagram conectado. Você enxerga e gerencia todos; eles só veem os dados deles.</p><p>Ao cadastrar, o cliente recebe uma senha temporária e troca no primeiro acesso.</p>'},
'assinatura-cliente':{t:'Minha assinatura',h:'<p>Seu plano mensal, próximo vencimento e faturas.</p><p>Você pode trocar de plano ou cancelar quando quiser, sem fidelidade. No cancelamento, o acesso continua até o fim do período já pago.</p>'},
'favicon':{t:'Favicon do site',h:'<p>Ícone que aparece na aba do navegador, nos favoritos e ao compartilhar o link.</p><p>Envie uma imagem quadrada (PNG, JPG, WEBP, SVG ou ICO, até 2 MB), de preferência 512×512. Para voltar ao ícone padrão da Techne, use o botão de restaurar.</p>'},
'lgpd':{t:'Privacidade e seus dados',h:'<p>Você pode exportar os dados deste espaço e solicitar a exclusão definitiva da conta.</p><p>A exportação baixa um arquivo com campanhas, leads, contatos e conversas, sem senhas nem chaves. A exclusão apaga o espaço e todos os dados dele, após confirmação.</p>'},
'modelos-email':{t:'Modelos de e-mail',h:'<p>Textos dos e-mails automáticos: recuperação de senha, boas-vindas e avisos de pagamento.</p><p>Use as variáveis indicadas em cada modelo, como nome e link, que são trocadas pelos dados reais no envio.</p>'},
'email-smtp':{t:'E-mail da sua empresa (SMTP)',h:'<p>Caixa de e-mail da sua empresa para o passo <strong>Enviar e-mail</strong> dos fluxos. Cada empresa usa a sua, isolada das demais.</p><ol><li>Preencha servidor, porta, usuário e senha da sua caixa (ex.: Hostinger, Google Workspace, Outlook).</li><li>Informe o remetente que o cliente vai ver.</li><li>Salve e clique em <strong>Enviar e-mail de teste</strong>.</li></ol><p>A senha fica guardada criptografada e nunca aparece na tela. Porta 587 sem SSL ou 465 com SSL são os padrões mais comuns.</p>'},
'smtp':{t:'E-mail da plataforma (SMTP)',h:'<p>Servidor que envia os e-mails da plataforma: recuperação de senha, boas-vindas e avisos de pagamento.</p><ol><li>Preencha servidor, porta, usuário e senha da caixa de e-mail.</li><li>Salve e envie um e-mail de teste para conferir.</li></ol><p>Sem SMTP configurado, os e-mails não saem e a recuperação de senha não funciona para o cliente.</p>'},
'2fa':{t:'Segurança da conta',h:'<p>A verificação em duas etapas (2FA) pede um código do app autenticador além da senha, protegendo a conta mesmo se a senha vazar.</p><p>Guarde os códigos de recuperação em lugar seguro: são eles que destravam o acesso se você perder o celular. Aqui você também vê e revoga as sessões ativas.</p>'},
'backup':{t:'Banco de dados e backup',h:'<p>Backup automático diário no servidor, com a retenção configurada nesta tela. Você também pode baixar um backup agora e guardar fora do servidor.</p><p>Restaurar substitui todos os dados atuais. Antes, o sistema guarda automaticamente um backup do estado atual, por segurança.</p><p>Os campos de encarregado, razão social e CNPJ alimentam as páginas de Privacidade, Termos e Compartilhamento de dados.</p>'}
};
function infoBtn(key,vars){
  if(vars)HELP_VARS[key]=vars;
  return '<button type="button" class="info-btn" data-help="'+key+'" aria-label="Como funciona / como configurar" aria-haspopup="dialog" title="Como funciona">i</button>';
}
var helpState={key:null,pinned:false,btn:null,timer:null};
function helpEls(){
  var pop=document.getElementById('helpPop');
  if(!pop){
    var bd=document.createElement('div');bd.id='helpBackdrop';
    bd.addEventListener('click',function(){closeHelp()});
    document.body.appendChild(bd);
    pop=document.createElement('div');pop.id='helpPop';pop.setAttribute('role','dialog');
    pop.setAttribute('aria-modal','false');
    pop.addEventListener('mouseenter',function(){clearTimeout(helpState.timer)});
    pop.addEventListener('mouseleave',function(){if(!helpState.pinned)scheduleCloseHelp()});
    document.body.appendChild(pop);
  }
  return pop;
}
function openHelp(btn,pin){
  var key=btn.getAttribute('data-help');var item=HELP_TEXTS[key];if(!item)return;
  var pop=helpEls();clearTimeout(helpState.timer);
  var html=item.h;var vars=HELP_VARS[key]||{};
  Object.keys(vars).forEach(function(k){html=html.split('{'+k+'}').join(esc(vars[k]))});
  pop.innerHTML='<button type="button" class="help-close" aria-label="Fechar ajuda">✕</button>'
    +'<h3>'+esc(item.t)+'</h3>'+html;
  pop.querySelector('.help-close').addEventListener('click',function(){closeHelp()});
  helpState.key=key;helpState.btn=btn;helpState.pinned=!!pin;
  document.getElementById('helpBackdrop').classList.toggle('open',!!pin&&window.innerWidth<=640);
  pop.classList.add('open');
  if(window.innerWidth>640){
    var r=btn.getBoundingClientRect();var w=pop.offsetWidth;var h=pop.offsetHeight;
    var left=Math.min(Math.max(12,r.left-16),window.innerWidth-w-12);
    var top=r.bottom+10;
    if(top+h>window.innerHeight-12)top=Math.max(12,r.top-h-10);
    pop.style.left=left+'px';pop.style.top=top+'px';
  }else{pop.style.left='';pop.style.top='';}
}
function scheduleCloseHelp(){
  clearTimeout(helpState.timer);
  helpState.timer=setTimeout(function(){if(!helpState.pinned)closeHelp()},260);
}
function closeHelp(){
  var pop=document.getElementById('helpPop');if(pop)pop.classList.remove('open');
  var bd=document.getElementById('helpBackdrop');if(bd)bd.classList.remove('open');
  helpState.key=null;helpState.pinned=false;helpState.btn=null;
}
document.addEventListener('mouseover',function(ev){
  var btn=ev.target.closest?ev.target.closest('.info-btn'):null;
  if(btn&&window.matchMedia('(hover:hover)').matches)openHelp(btn,helpState.pinned&&helpState.btn===btn);
});
document.addEventListener('mouseout',function(ev){
  var btn=ev.target.closest?ev.target.closest('.info-btn'):null;
  if(btn&&!helpState.pinned)scheduleCloseHelp();
});
document.addEventListener('click',function(ev){
  var btn=ev.target.closest?ev.target.closest('.info-btn'):null;
  if(btn){
    ev.preventDefault();ev.stopPropagation();
    if(helpState.key===btn.getAttribute('data-help')&&helpState.pinned)closeHelp();
    else openHelp(btn,true);
    return;
  }
  var pop=document.getElementById('helpPop');
  if(pop&&pop.classList.contains('open')&&!pop.contains(ev.target))closeHelp();
},true);
document.addEventListener('focusin',function(ev){
  var btn=ev.target.closest?ev.target.closest('.info-btn'):null;
  if(btn)openHelp(btn,helpState.pinned&&helpState.btn===btn);
});
document.addEventListener('keydown',function(ev){
  if(ev.key==='Escape')closeHelp();
});
window.addEventListener('resize',function(){closeHelp()});

function fmtDate(s){if(!s)return'';return new Date(s).toLocaleString('pt-BR')}
function fmtPhoneBR(v){var d=String(v||'').replace(/\\D/g,'');
  if((d.length===12||d.length===13)&&d.slice(0,2)==='55')d=d.slice(2);
  if(d.length===11)return d.slice(0,2)+' '+d.slice(2,7)+'-'+d.slice(7);
  if(d.length===10)return d.slice(0,2)+' '+d.slice(2,6)+'-'+d.slice(6);
  return String(v||'')}
function fmtDateShort(s){if(!s)return'';var d=new Date(s);if(isNaN(d))return'';
  return d.toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit',year:'numeric'})
    +' às '+d.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}
function initials(name){return String(name||'?').trim().split(/\\s+/).slice(0,2)
  .map(function(p){return p[0]}).join('').toUpperCase()}
function isAdmin(){return !!(state.me&&state.me.user.role==='admin')}
function friendly(msg){
  msg=String(msg==null?'':msg);
  if(isAdmin())return msg;
  if(/META_|config_id|App Review|instagram_content_publish|servidor|webhook|verify token|phone_number_id|Cloud API|token de acesso/i.test(msg))
    return 'Algo não saiu como esperado por aqui. Tente de novo em instantes ou fale com a Techne que a gente resolve.';
  return msg;
}
function toast(msg){var t=document.getElementById('toast');t.textContent=friendly(msg);
  t.classList.add('show');setTimeout(function(){t.classList.remove('show')},3400)}
/* ===== Editor de texto visual leve (contenteditable) =====
 * Transforma textarea/input marcado com data-rich em editor com barra
 * (negrito, itálico, tachado, lista, link, emojis e variáveis), mantendo
 * o campo original sincronizado para os salvamentos existentes.
 * O valor salvo é sempre TEXTO com marcação de WhatsApp (*negrito*,
 * _itálico_, ~tachado~, listas com •) — nunca HTML cru do contenteditable.
 * No e-mail o servidor converte as marcações para HTML; na legenda do
 * Instagram elas são removidas na publicação (texto puro com emojis). */
var RICH_EMOJIS=['😊','😄','😍','🙏','👍','👏','🎉','🔥','✨','❤️','💙','✅','⭐','📌','📅','⏰',
  '💬','📱','🛒','💰','🎁','🚀','👀','🤝','😉','😎','🥳','🌟','💡','📣','🔔','🏆',
  '💪','🙌','😇','🤩','🥰','😋','☕','✔️'];
var RICH_VAR_LABELS={nome:'Nome do cliente',empresa:'Nome da empresa',link:'Link',
  email:'E-mail do cliente',valor:'Valor',vencimento:'Vencimento'};
function richInlineHtml(text){
  var parts=esc(text).split(/(https?:\\/\\/[^\\s<]+)/g);
  return parts.map(function(p,i){
    if(i%2===1)return '<a href="'+p+'" target="_blank" rel="noopener">'+p+'</a>';
    return p.replace(/\\*([^*\\n]+)\\*/g,'<strong>$1</strong>')
      .replace(/_([^_\\n]+)_/g,'<em>$1</em>')
      .replace(/~([^~\\n]+)~/g,'<s>$1</s>');
  }).join('');
}
function richTextToHtml(text){
  var lines=String(text==null?'':text).split('\\n');
  var html='',i=0;
  while(i<lines.length){
    if(/^\\s*[•\\-]\\s+/.test(lines[i])){
      html+='<ul>';
      while(i<lines.length&&/^\\s*[•\\-]\\s+/.test(lines[i])){
        html+='<li>'+richInlineHtml(lines[i].replace(/^\\s*[•\\-]\\s+/,''))+'</li>';i++;
      }
      html+='</ul>';
    }else if(lines[i].trim()===''){
      html+='<div><br></div>';i++;
    }else{
      html+='<div>'+richInlineHtml(lines[i])+'</div>';i++;
    }
  }
  return String(text==null?'':text).trim()===''?'':html;
}
function richWrap(inner,marker){
  var m=/^(\\s*)([\\s\\S]*?)(\\s*)$/.exec(inner);
  if(!m||!m[2])return inner;
  return m[1]+marker+m[2]+marker+m[3];
}
function richNodeText(node){
  if(node.nodeType===3)return node.textContent;
  if(node.nodeType!==1)return '';
  var tag=node.tagName;
  if(tag==='SCRIPT'||tag==='STYLE'||tag==='IMG')return '';
  if(tag==='BR')return '\\n';
  var inner='';
  for(var i=0;i<node.childNodes.length;i++)inner+=richNodeText(node.childNodes[i]);
  if(tag==='B'||tag==='STRONG')return richWrap(inner,'*');
  if(tag==='I'||tag==='EM')return richWrap(inner,'_');
  if(tag==='S'||tag==='STRIKE'||tag==='DEL')return richWrap(inner,'~');
  if(tag==='A'){
    var href=node.getAttribute('href')||'';
    var txt=inner.trim();
    if(href&&txt&&txt!==href&&/^https?:\\/\\//.test(href))return txt+' '+href;
    return inner;
  }
  if(tag==='LI')return '• '+inner.replace(/\\n+$/,'')+'\\n';
  if(tag==='UL'||tag==='OL')return inner.replace(/\\n*$/,'\\n');
  if(tag==='DIV'||tag==='P')return inner.replace(/\\n*$/,'')+'\\n';
  return inner;
}
function richSerialize(editor,single){
  var out='';
  for(var i=0;i<editor.childNodes.length;i++)out+=richNodeText(editor.childNodes[i]);
  out=out.replace(/\\u00a0/g,' ').replace(/[ \\t]+\\n/g,'\\n')
    .replace(/\\n{3,}/g,'\\n\\n').replace(/^\\n+/,'').replace(/\\n+$/,'');
  if(single)out=out.replace(/\\s*\\n\\s*/g,' ');
  return out;
}
function richStrip(text){
  return String(text==null?'':text)
    .replace(/\\*([^*\\n]+)\\*/g,'$1')
    .replace(/_([^_\\n]+)_/g,'$1')
    .replace(/~([^~\\n]+)~/g,'$1');
}
function richUpdateCounter(field,editor,counter){
  var max=Number(field.getAttribute('data-max')||field.getAttribute('maxlength')||0);
  editor.classList.toggle('is-empty',richSerialize(editor,false).trim()==='');
  if(!counter||!max)return;
  var len=field.value.length;
  counter.textContent=len+' / '+max+' caracteres';
  counter.classList.toggle('over',len>max);
}
function richSyncFromEditor(field,editor,counter,single){
  field.value=richSerialize(editor,single);
  richUpdateCounter(field,editor,counter);
  field.dispatchEvent(new Event('input',{bubbles:true}));
}
function richSyncFromField(field){
  if(!field||!field._richEditor)return;
  field._richEditor.innerHTML=richTextToHtml(field.value);
  richUpdateCounter(field,field._richEditor,field._richCounter);
}
function richSaveRange(editor){
  var sel=window.getSelection();
  if(sel&&sel.rangeCount&&editor.contains(sel.anchorNode))editor._richRange=sel.getRangeAt(0).cloneRange();
}
function richRestoreRange(editor){
  editor.focus();
  if(editor._richRange){
    var sel=window.getSelection();sel.removeAllRanges();sel.addRange(editor._richRange);
  }
}
function richInsertText(editor,text){
  richRestoreRange(editor);
  if(!document.execCommand('insertText',false,text)){
    var sel=window.getSelection();
    if(sel&&sel.rangeCount){
      var range=sel.getRangeAt(0);range.deleteContents();
      var node=document.createTextNode(text);range.insertNode(node);
      range.setStartAfter(node);range.collapse(true);
      sel.removeAllRanges();sel.addRange(range);
    }else editor.appendChild(document.createTextNode(text));
  }
  richSaveRange(editor);
}
function richButton(label,title,fn){
  var b=document.createElement('button');
  b.type='button';b.className='rich-btn';b.innerHTML=label;b.title=title;
  b.setAttribute('aria-label',title);
  b.addEventListener('mousedown',function(ev){ev.preventDefault()});
  b.addEventListener('click',fn);
  return b;
}
function enhanceRichField(field){
  if(!field||field.dataset.richDone)return;
  field.dataset.richDone='1';
  var single=field.tagName==='INPUT'||field.hasAttribute('data-rich-single');
  var wrap=document.createElement('div');
  wrap.className='rich-wrap'+(single?' rich-single':'');
  if(field.style&&field.style.flex)wrap.style.flex=field.style.flex;
  if(field.style&&field.style.minWidth)wrap.style.minWidth=field.style.minWidth;
  var toolbar=document.createElement('div');toolbar.className='rich-toolbar';
  var editor=document.createElement('div');
  editor.className='rich-editor';editor.contentEditable='true';
  editor.setAttribute('role','textbox');
  editor.setAttribute('aria-multiline',single?'false':'true');
  editor.setAttribute('data-placeholder',field.getAttribute('placeholder')||'Escreva aqui…');
  var rows=Number(field.getAttribute('rows')||0);
  editor.style.minHeight=single?'44px':Math.max(72,rows*24+20)+'px';
  editor.innerHTML=richTextToHtml(field.value);
  var counter=null;
  var max=Number(field.getAttribute('data-max')||field.getAttribute('maxlength')||0);
  if(max){counter=document.createElement('div');counter.className='rich-counter'}
  var emojiPop=document.createElement('div');
  emojiPop.className='rich-pop emoji';emojiPop.hidden=true;emojiPop.style.display='none';
  RICH_EMOJIS.forEach(function(e){
    var b=document.createElement('button');b.type='button';b.textContent=e;b.title=e;
    b.addEventListener('mousedown',function(ev){ev.preventDefault()});
    b.addEventListener('click',function(){
      richInsertText(editor,e);closePops(null);
      richSyncFromEditor(field,editor,counter,single);
    });
    emojiPop.appendChild(b);
  });
  var varPop=null;
  var vars=(field.getAttribute('data-vars')||'').split(',').map(function(v){return v.trim()}).filter(Boolean);
  if(vars.length){
    varPop=document.createElement('div');
    varPop.className='rich-pop vars';varPop.hidden=true;varPop.style.display='none';
    vars.forEach(function(v){
      var token=v.charAt(0)==='{'?v:'{'+v+'}';
      var b=document.createElement('button');b.type='button';
      b.textContent=token+' — '+(RICH_VAR_LABELS[v]||'Variável');
      b.addEventListener('mousedown',function(ev){ev.preventDefault()});
      b.addEventListener('click',function(){
        richInsertText(editor,token);closePops(null);
        richSyncFromEditor(field,editor,counter,single);
      });
      varPop.appendChild(b);
    });
  }
  function closePops(except){
    var all=document.querySelectorAll('.rich-pop');
    for(var i=0;i<all.length;i++){var open=all[i]===except;all[i].hidden=!open;
      all[i].classList.toggle('rich-open',open);all[i].style.display=open?'':'none';}
    if(emojiBtn)emojiBtn.setAttribute('aria-expanded',except===emojiPop?'true':'false');
    if(varBtn)varBtn.setAttribute('aria-expanded',varPop&&except===varPop?'true':'false');
  }
  function cmd(name){
    return function(){
      richRestoreRange(editor);
      document.execCommand(name,false,null);
      richSaveRange(editor);
      richSyncFromEditor(field,editor,counter,single);
    };
  }
  toolbar.appendChild(richButton('<strong>B</strong>','Negrito',cmd('bold')));
  toolbar.appendChild(richButton('<em>I</em>','Itálico',cmd('italic')));
  toolbar.appendChild(richButton('<s>S</s>','Tachado',cmd('strikeThrough')));
  if(!single)toolbar.appendChild(richButton('☰','Lista',cmd('insertUnorderedList')));
  toolbar.appendChild(richButton('🔗','Inserir link',function(){
    richSaveRange(editor);
    var url=prompt('Cole o link (https://…):','https://');
    if(!url)return;
    url=url.trim();
    if(!/^https?:\\/\\//i.test(url))url='https://'+url.replace(/^\\/+/,'');
    richRestoreRange(editor);
    var sel=window.getSelection();
    var selected=sel?sel.toString().trim():'';
    if(selected&&selected!==url&&document.execCommand('createLink',false,url)){
      /* vira texto + link ao salvar */
    }else richInsertText(editor,url);
    richSaveRange(editor);
    richSyncFromEditor(field,editor,counter,single);
  }));
  var emojiBtn=richButton('😊','Emojis',function(ev){
    if(ev)ev.stopPropagation();
    richSaveRange(editor);closePops(emojiPop.hidden?emojiPop:null);
  });
  emojiBtn.setAttribute('aria-haspopup','true');emojiBtn.setAttribute('aria-expanded','false');
  toolbar.appendChild(emojiBtn);
  var varBtn=null;
  if(varPop){
    varBtn=richButton('{ }','Inserir variável',function(ev){
      if(ev)ev.stopPropagation();
      richSaveRange(editor);closePops(varPop.hidden?varPop:null);
    });
    varBtn.setAttribute('aria-haspopup','true');varBtn.setAttribute('aria-expanded','false');
    toolbar.appendChild(varBtn);
  }
  wrap.appendChild(toolbar);wrap.appendChild(editor);
  wrap.appendChild(emojiPop);if(varPop)wrap.appendChild(varPop);
  if(counter)wrap.appendChild(counter);
  field.parentNode.insertBefore(wrap,field.nextSibling);
  field.style.display='none';field.setAttribute('aria-hidden','true');field.tabIndex=-1;
  field._richEditor=editor;field._richCounter=counter;
  editor.addEventListener('input',function(){richSyncFromEditor(field,editor,counter,single)});
  editor.addEventListener('keyup',function(){richSaveRange(editor)});
  editor.addEventListener('mouseup',function(){richSaveRange(editor)});
  editor.addEventListener('blur',function(){
    richSaveRange(editor);richSyncFromEditor(field,editor,counter,single);
  });
  editor.addEventListener('paste',function(ev){
    ev.preventDefault();
    var text=(ev.clipboardData||window.clipboardData).getData('text');
    richInsertText(editor,single?text.replace(/\\s*\\n\\s*/g,' '):text);
    richSyncFromEditor(field,editor,counter,single);
  });
  editor.addEventListener('keydown',function(ev){
    if(single&&ev.key==='Enter'){
      ev.preventDefault();
      richSyncFromEditor(field,editor,counter,single);
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    }
  });
  document.addEventListener('click',function(ev){
    if(wrap.contains(ev.target))return;
    /* fecha só os popovers DESTE editor: fechar todos aqui fazia o
       handler dos outros editores fechar o popover recém-aberto */
    [emojiPop,varPop].forEach(function(p){
      if(!p)return;p.hidden=true;p.classList.remove('rich-open');p.style.display='none';
    });
    if(emojiBtn)emojiBtn.setAttribute('aria-expanded','false');
    if(varBtn)varBtn.setAttribute('aria-expanded','false');
  });
  if(!window._richEscBound){
    window._richEscBound=true;
    document.addEventListener('keydown',function(ev){
      if(ev.key!=='Escape')return;
      var all=document.querySelectorAll('.rich-pop');
      for(var i=0;i<all.length;i++){all[i].hidden=true;all[i].classList.remove('rich-open');all[i].style.display='none';}
      var btns=document.querySelectorAll('.rich-btn[aria-expanded="true"]');
      for(var j=0;j<btns.length;j++)btns[j].setAttribute('aria-expanded','false');
    });
  }
  richUpdateCounter(field,editor,counter);
}
function enhanceRichEditors(){
  var fields=document.querySelectorAll('textarea[data-rich],input[data-rich]');
  for(var i=0;i<fields.length;i++)enhanceRichField(fields[i]);
}
var richEnhanceQueued=false;
function queueRichEnhance(){
  if(richEnhanceQueued)return;richEnhanceQueued=true;
  setTimeout(function(){richEnhanceQueued=false;enhanceRichEditors()},0);
}
if(window.MutationObserver&&document.documentElement){
  new MutationObserver(queueRichEnhance)
    .observe(document.documentElement,{childList:true,subtree:true});
}
queueRichEnhance();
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
  if(!res.ok){var err=new Error(data.error||('Erro '+res.status));err.data=data;throw err}
  return data;
}
function showLogin(){
  document.getElementById('login').classList.remove('hidden');
  document.getElementById('shell').classList.add('hidden');
  var q=new URLSearchParams(location.search);
  if(q.get('login')||q.get('social'))openLogin();
}
async function forgotPassword(ev){
  ev.preventDefault();
  var email=document.getElementById('loginEmail').value.trim();
  var msg=document.getElementById('forgotMsg');
  if(!email){msg.textContent='Digite seu e-mail acima e toque em Esqueci minha senha.';return}
  try{
    var d=await api('/api/forgot-password',{method:'POST',body:JSON.stringify({email:email})});
    msg.textContent=d.message;
  }catch(e){msg.textContent=e.message}
}
async function doLogin(){
  var email=document.getElementById('loginEmail').value;
  var password=document.getElementById('loginPassword').value;
  var totpEl=document.getElementById('loginTotp');
  var totp=totpEl?totpEl.value.trim():'';
  try{
    await api('/api/login',{method:'POST',body:JSON.stringify({email:email,password:password,totp:totp})});
    document.getElementById('loginError').textContent='';
    await boot();
  }catch(e){
    if(e.data&&e.data.needTotp){
      document.getElementById('loginTotpWrap').style.display='block';
      if(totpEl)totpEl.focus();
    }
    document.getElementById('loginError').textContent=e.message;
  }
}
async function logout(){await fetch('/api/logout',{method:'POST'});location.reload()}
async function boot(){
  try{
    state.me=await api('/api/me');
  }catch(e){showLogin();return}
  document.getElementById('login').classList.add('hidden');
  document.getElementById('shell').classList.remove('hidden');
  applySidebar();
  if(state.me.user.role==='admin'&&!state.workspaceId)state.workspaceId=state.me.workspace.id;
  var params=new URLSearchParams(location.search);
  var ig=params.get('instagram');
  var banner=document.getElementById('banner');
  if(ig==='conectado')banner.innerHTML='<div class="banner ok">Pronto! Seu Instagram foi conectado. Suas automações e agendamentos já podem funcionar por essa conta.</div>';
  else if(ig==='erro')banner.innerHTML='<div class="banner err">Não foi possível conectar o Instagram'+(isAdmin()?' ('+esc(params.get('motivo')||'erro')+'). Tente de novo ou use a conexão manual.':'. Tente de novo ou fale com a Techne que a gente ajuda.')+'</div>';
  else if(ig==='nao-configurado')banner.innerHTML=isAdmin()
    ? '<div class="banner">A conexão automática ainda não foi configurada no servidor (META_APP_ID/META_CONFIG_ID/META_REDIRECT_URI). Use a conexão manual por enquanto.</div>'
    : '<div class="banner">A conexão automática do Instagram está sendo preparada pela Techne. Fale com a gente para conectar a sua conta.</div>';
  else if(state.me.user.mustChangePassword)banner.innerHTML='<div class="banner">Você entrou com uma senha temporária. Troque sua senha em <strong>Minha conta</strong> para manter o acesso seguro.</div>';
  if(state.me.mustSetup2fa){
    banner.innerHTML='<div class="banner err">Segurança: ative a verificação em duas etapas (2FA) em <strong>Minha conta</strong> para continuar usando o painel.</div>';
    state.section='settings';
  }else if(state.me.billingBlock){
    banner.innerHTML='<div class="banner err">'+esc(state.me.billingBlock.message)+' <button class="btn small" data-go="subscription" onclick="go(this.dataset.go)">Regularizar agora</button></div>';
  }else if(isAdmin()&&state.me.database==='json'&&!ig){
    banner.innerHTML='<div class="banner err">Atenção (admin): o banco está em <strong>arquivo JSON</strong>, não em Postgres. Configure <strong>DATABASE_URL</strong> no servidor para não depender só do volume. Backup e detalhes em Minha conta.</div>';
  }
  var social=new URLSearchParams(location.search).get('social');
  if(social==='2fa')banner.innerHTML='<div class="banner">Sua conta tem verificação em duas etapas: entre com e-mail, senha e o código do app autenticador.</div>';
  if(ig)history.replaceState(null,'','/');
  renderChrome();
  render();
  startEventPolling();
}
function openLogin(){
  document.getElementById('loginModal').classList.add('open');
  setTimeout(function(){var e=document.getElementById('loginEmail');if(e)e.focus()},60);
}
function closeLogin(){document.getElementById('loginModal').classList.remove('open')}
document.addEventListener('keydown',function(e){if(e.key==='Escape')closeLogin()});
/* Cards de planos da home acompanham o catalogo editavel do Financeiro. */
(function(){var grid=document.getElementById('plansGrid');if(!grid)return;
  fetch('/api/plans').then(function(r){return r.json()}).then(function(d){
    (d.plans||[]).forEach(function(pl){
      var card=grid.querySelector('[data-plan-card="'+pl.id+'"]');if(!card)return;
      var price=card.querySelector('[data-plan-price]');
      if(price)price.textContent=Number(pl.value).toLocaleString('pt-BR');
      var title=card.querySelector('h2');if(title)title.textContent=pl.name;
      var sub=card.querySelector('.plan-sub');if(sub&&pl.description)sub.textContent=pl.description;
    });
  }).catch(function(){});})();
function applyTheme(){
  var t='light';try{t=localStorage.getItem('techne-theme')||'light'}catch(e){}
  document.body.classList.toggle('dark',t==='dark');
}
function toggleSidebar(){
  var shell=document.getElementById('shell');
  var collapsed=shell.classList.toggle('collapsed');
  var btn=document.getElementById('collapseBtn');
  if(btn)btn.textContent=collapsed?'⇥':'⇤ Recolher menu';
  try{localStorage.setItem('techne-sidebar',collapsed?'collapsed':'open')}catch(e){}
}
function applySidebar(){
  try{
    if(localStorage.getItem('techne-sidebar')==='collapsed'){
      document.getElementById('shell').classList.add('collapsed');
      var btn=document.getElementById('collapseBtn');
      if(btn)btn.textContent='⇥';
    }
  }catch(e){}
}
function toggleFlowExpand(){
  var canvas=document.getElementById('flowCanvas');
  if(!canvas)return;
  var expanded=canvas.classList.toggle('expanded');
  var btn=document.getElementById('flowExpandBtn');
  if(btn)btn.textContent=expanded?'⤡ Recolher editor':'⤢ Expandir editor';
}
document.addEventListener('keydown',function(e){
  if(e.key==='Escape'){
    var canvas=document.getElementById('flowCanvas');
    if(canvas&&canvas.classList.contains('expanded'))toggleFlowExpand();
  }
});
function toggleTheme(){
  var dark=!document.body.classList.contains('dark');
  document.body.classList.toggle('dark',dark);
  try{localStorage.setItem('techne-theme',dark?'dark':'light')}catch(e){}
}
applyTheme();

/* ===== Alertas em tempo real: sino, cartões persistentes, som e notificação ===== */
function alertPref(k,def){try{var v=localStorage.getItem('techne-alert-'+k);return v===null?def:v==='1'}catch(e){return def}}
function setAlertPref(k,on){try{localStorage.setItem('techne-alert-'+k,on?'1':'0')}catch(e){}}
function eventIcon(t){return {message:'✉',comment:'💬',lead:'◎',goal:'🎯',sale_paid:'💰',order_created:'🧾',takeover:'🙋',handback:'🤖'}[t]||'🔔'}
function isImportantEvent(ev){return ev.type==='lead'||ev.type==='sale_paid'||ev.type==='goal'||ev.type==='message'||ev.type==='comment'}
function startEventPolling(){
  if(state.eventsTimer)return;
  pollEvents(true);
  state.eventsTimer=setInterval(function(){pollEvents(false)},15000);
}
async function pollEvents(first){
  if(!state.me)return;
  try{
    var path='/api/events'+(state.eventsSince?'?since='+encodeURIComponent(state.eventsSince):'');
    var d=await api(scoped(path));
    var fresh=(d.events||[]).filter(function(ev){return !state.events.some(function(x){return x.id===ev.id})});
    if(first||!state.eventsSince){
      state.events=d.events||[];
    }else if(fresh.length){
      state.events=fresh.concat(state.events).slice(0,60);
      fresh.slice().reverse().forEach(function(ev){announceEvent(ev)});
    }
    state.unreadEvents=d.unread||0;
    if(d.serverTime)state.eventsSince=d.serverTime;
    renderBell();
  }catch(e){/* silencioso: tenta de novo no próximo ciclo */}
}
function announceEvent(ev){
  showAlertCard(ev);
  if(alertPref('sound',true))playAlertSound(isImportantEvent(ev));
  if(alertPref('notify',true)&&document.hidden&&('Notification' in window)&&Notification.permission==='granted'){
    try{var n=new Notification(ev.title,{body:ev.detail||'',tag:ev.id});
      n.onclick=function(){window.focus();openEvent(ev.id)};}catch(e){}
  }
}
function playAlertSound(important){
  try{
    var Ctx=window.AudioContext||window.webkitAudioContext;if(!Ctx)return;
    var ctx=playAlertSound.ctx||(playAlertSound.ctx=new Ctx());
    if(ctx.state==='suspended')ctx.resume();
    var notes=important?[880,1174.66]:[784];
    notes.forEach(function(freq,i){
      var o=ctx.createOscillator(),g=ctx.createGain(),t=ctx.currentTime+i*0.16;
      o.type='sine';o.frequency.value=freq;
      g.gain.setValueAtTime(0.0001,t);
      g.gain.exponentialRampToValueAtTime(0.12,t+0.02);
      g.gain.exponentialRampToValueAtTime(0.0001,t+0.35);
      o.connect(g);g.connect(ctx.destination);o.start(t);o.stop(t+0.4);
    });
  }catch(e){}
}
function showAlertCard(ev){
  var stack=document.getElementById('alertStack');if(!stack)return;
  state.alertCards=state.alertCards.filter(function(id){return document.getElementById('alert-'+id)});
  while(state.alertCards.length>=3){
    var old=state.alertCards.shift();var el=document.getElementById('alert-'+old);if(el)el.remove();
  }
  var card=document.createElement('div');
  card.className='alert-card'+(isImportantEvent(ev)?' important':'');
  card.id='alert-'+ev.id;
  var openLabel=ev.section==='meetings'?'Abrir reuniões':(ev.section==='leads'?'Abrir lead':(ev.section==='sales'?'Abrir vendas':'Abrir conversa'));
  card.innerHTML='<button class="alert-close" title="Fechar" onclick="dismissAlertCard(\\''+ev.id+'\\')">✕</button>'
    +'<b>'+esc(ev.title)+'</b>'
    +(ev.detail?'<p>'+esc(ev.detail)+'</p>':'')
    +'<p style="font-size:11.5px">'+esc(channelLabel(ev.channel))+' · '+fmtDate(ev.at)+'</p>'
    +'<div class="alert-actions"><button class="btn small" onclick="openEvent(\\''+ev.id+'\\')">'+openLabel+'</button>'
    +'<button class="btn ghost small" onclick="dismissAlertCard(\\''+ev.id+'\\')">Depois</button></div>';
  stack.appendChild(card);
  state.alertCards.push(ev.id);
}
function dismissAlertCard(id){
  var el=document.getElementById('alert-'+id);if(el)el.remove();
  state.alertCards=state.alertCards.filter(function(x){return x!==id});
}
async function markEventsRead(ids){
  try{
    var d=await api(scoped('/api/events/read'),{method:'POST',body:JSON.stringify(ids?{ids:ids}:{})});
    state.unreadEvents=d.unread||0;
    state.events.forEach(function(ev){if(!ids||ids.indexOf(ev.id)>=0)ev.read=true});
    renderBell();
  }catch(e){}
}
function openEvent(id){
  var ev=state.events.find(function(x){return x.id===id});
  dismissAlertCard(id);
  var panel=document.getElementById('bellPanel');if(panel)panel.classList.remove('open');
  markEventsRead([id]);
  if(!ev)return;
  go(ev.section||'inbox');
  if(ev.section==='inbox'&&ev.conversationId){
    setTimeout(function(){openConversation(ev.conversationId).catch(function(){})},450);
  }else if(ev.section==='leads'&&ev.leadId){
    setTimeout(function(){try{openLead(ev.leadId)}catch(e){}},650);
  }
}
function toggleBell(){
  var panel=document.getElementById('bellPanel');
  var open=!panel.classList.contains('open');
  panel.classList.toggle('open',open);
  if(open){renderBellPanel();pollEvents(false)}
}
document.addEventListener('click',function(e){
  var panel=document.getElementById('bellPanel');
  if(panel&&panel.classList.contains('open')&&!e.target.closest('.bell-wrap'))panel.classList.remove('open');
});
function renderBell(){
  var badge=document.getElementById('bellBadge');if(!badge)return;
  badge.textContent=state.unreadEvents>99?'99+':String(state.unreadEvents);
  badge.classList.toggle('hidden',!state.unreadEvents);
  var panel=document.getElementById('bellPanel');
  if(panel&&panel.classList.contains('open'))renderBellPanel();
}
function renderBellPanel(){
  var panel=document.getElementById('bellPanel');if(!panel)return;
  var notifState=('Notification' in window)?Notification.permission:'unsupported';
  panel.innerHTML='<div class="bell-head"><span>🔔 Alertas</span>'
    +(state.unreadEvents?'<button class="btn ghost small" onclick="markEventsRead(null)">Marcar todos como lidos</button>':'')
    +'</div><div class="bell-list">'
    +(state.events.length?state.events.map(function(ev){
        return '<button class="bell-item'+(ev.read?'':' unread')+'" onclick="openEvent(\\''+ev.id+'\\')">'
          +'<b>'+esc(ev.title)+'</b>'
          +(ev.detail?'<span>'+esc(ev.detail)+'</span>':'')
          +'<span>'+esc(channelLabel(ev.channel))+' · '+fmtDate(ev.at)+'</span></button>';
      }).join('')
      :'<div style="padding:20px 15px;color:var(--muted);font-size:13.5px">Nenhum alerta ainda. Quando chegar mensagem, lead novo ou venda, aparece aqui na hora.</div>')
    +'</div><div class="bell-foot">'
    +'<label><input type="checkbox" '+(alertPref('sound',true)?'checked':'')+' onchange="setAlertPref(\\'sound\\',this.checked)"> Som</label>'
    +'<label><input type="checkbox" '+(alertPref('notify',true)?'checked':'')+' onchange="setAlertPref(\\'notify\\',this.checked)"> Notificação do navegador</label>'
    +(notifState==='default'?'<button class="btn small" onclick="enableBrowserNotifications()">Ativar notificações</button>'
      :notifState==='denied'?'<span style="font-size:12px;color:var(--muted)">Notificações bloqueadas no navegador</span>'
      :notifState==='granted'?'<span style="font-size:12px;color:var(--ok)">Notificações ativas ✓</span>':'')
    +'</div>';
}
async function enableBrowserNotifications(){
  if(!('Notification' in window)){toast('Este navegador não suporta notificações.');return}
  try{
    var perm=await Notification.requestPermission();
    if(perm==='granted'){setAlertPref('notify',true);toast('Notificações ativadas. Você será avisado mesmo com a aba em segundo plano.');}
    else toast('Permissão não concedida. Você pode liberar nas configurações do navegador.');
  }catch(e){toast('Não foi possível ativar as notificações.')}
  renderBellPanel();
}
function renderChrome(){
  var isAdmin=state.me.user.role==='admin';
  var clientRole=state.me.user.clientRole||'owner';
  var roleSections={attendant:['dashboard','inbox','leads','simulator','settings'],
    viewer:['dashboard','campaigns','inbox','leads','schedules','subscription','settings']};
  document.getElementById('nav').innerHTML=SECTIONS
    .filter(function(s){return !s[3]||isAdmin})
    .filter(function(s){return isAdmin||!roleSections[clientRole]||roleSections[clientRole].indexOf(s[0])>=0})
    .map(function(s){
      return '<button class="nav-item '+(state.section===s[0]?'active':'')+'" onclick="go(\\''+s[0]+'\\')">'
        +'<span class="ico">'+s[2]+'</span>'+s[1]+'</button>';
    }).join('');
  var ws=state.me.workspace;
  document.getElementById('crumb').textContent=isAdmin?'Painel do super admin (Techne)':'Sua conta';
  var cur=state.me.workspaces?state.me.workspaces.find(function(w){return w.id===state.workspaceId}):ws;
  function wsAvatar(w,size){var pic=w.instagram&&w.instagram.profilePictureUrl;
    return pic?'<span class="avatar" style="width:'+size+'px;height:'+size+'px;position:relative;overflow:hidden">'+esc(initials(w.name))+'<img src="'+esc(pic)+'" alt="" onerror="this.remove()" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></span>'
      :'<span class="avatar" style="width:'+size+'px;height:'+size+'px">'+esc(initials(w.name))+'</span>'}
  document.getElementById('workspacePicker').innerHTML=isAdmin
    ? '<div class="ws-picker-wrap">'
      +'<button class="ws-picker-btn" onclick="document.getElementById(\\'wsMenu\\').style.display=document.getElementById(\\'wsMenu\\').style.display===\\'block\\'?\\'none\\':\\'block\\'" '
      +'>'
      +wsAvatar(cur,34)+'<span class="ws-picker-text"><b>'+esc(cur.name)+'</b>'
      +'<small>'+(cur.instagram&&cur.instagram.username?'@'+esc(cur.instagram.username):'sem Instagram conectado')+'</small></span><span class="ws-picker-caret">▾</span></button>'
      +'<div id="wsMenu" style="display:none;position:absolute;top:calc(100% + 6px);left:0;right:0;z-index:80;background:#1d2c4a;border:1px solid rgba(255,255,255,.18);border-radius:12px;padding:6px;box-shadow:0 18px 40px rgba(0,0,0,.4)">'
      +state.me.workspaces.map(function(w){
        return '<button onclick="switchWorkspace(\\''+w.id+'\\')" style="display:flex;align-items:center;gap:10px;width:100%;background:'+(w.id===state.workspaceId?'rgba(255,255,255,.13)':'transparent')+';border:0;color:#fff;border-radius:9px;padding:8px;cursor:pointer;text-align:left">'
          +wsAvatar(w,32)+'<span style="flex:1;min-width:0"><b style="display:block;font-size:13.5px">'+esc(w.name)+(w.active?'':' (desativado)')+'</b>'
          +'<small style="color:#9fb3cc">'+(w.instagram&&w.instagram.username?'@'+esc(w.instagram.username):'sem Instagram')+'</small></span>'
          +(w.id===state.workspaceId?'<span style="color:#67e8f9">✓</span>':'')+'</button>'}).join('')
      +'</div></div>'
    : '<div class="ws-current">'+wsAvatar(ws,36)
      +'<span class="ws-picker-text"><b>'+esc(ws.name)+'</b>'
      +'<small>'+(ws.instagram&&ws.instagram.username?'@'+esc(ws.instagram.username):'')+'</small></span></div>';
  document.getElementById('userChip').innerHTML=
    '<div class="user-meta"><div class="user-name">'+esc(state.me.user.name)+'</div>'
    +'<div class="user-email">'+esc(state.me.user.email)+'</div></div>'
    +'<div class="avatar">'+esc(initials(state.me.user.name))+'</div>'
    +'<button class="btn ghost small" onclick="toggleTheme()" title="Modo escuro/claro">◐</button>'
    +'<button class="btn ghost small" onclick="logout()">Sair</button>';
}
function switchWorkspace(id){state.workspaceId=id;state.events=[];state.unreadEvents=0;state.eventsSince=null;state.alertCards.slice().forEach(dismissAlertCard);pollEvents(true);state.editing=null;state.editingSchedule=null;state.previewId=null;state.simSession=null;state.simMessages=[];render()}
function toggleMenu(open){document.body.classList.toggle('menu-open',open===undefined?!document.body.classList.contains('menu-open'):open)}
function go(section){toggleMenu(false);state.section=section;state.editing=null;state.editingSchedule=null;state.previewId=null;render()}
async function render(){
  renderChrome();
  var el=document.getElementById('app');
  if(state.me&&state.me.mustSetup2fa&&state.section!=='settings'){
    state.section='settings';
  }
  if(state.me&&state.me.billingBlock&&!isAdmin()&&['subscription','settings'].indexOf(state.section)<0){
    el.innerHTML='<div class="card" style="max-width:720px;margin:24px auto;text-align:center;padding:34px 26px">'
      +'<div style="font-size:40px">⏸</div><h1 style="margin:10px 0">Automações pausadas</h1>'
      +'<p class="muted" style="line-height:1.7">'+esc(state.me.billingBlock.message)+'</p>'
      +'<p style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:18px">'
      +'<button class="btn" data-go="subscription" onclick="go(this.dataset.go)">Ver minha assinatura e regularizar</button>'
      +'<button class="btn ghost" data-go="settings" onclick="go(this.dataset.go)">Minha conta</button></p></div>';
    return;
  }
  try{
    if(state.section==='dashboard')await viewDashboard(el);
    else if(state.section==='campaigns')await viewCampaigns(el);
    else if(state.section==='inbox')await viewInbox(el);
    else if(state.section==='leads')await viewLeads(el);
    else if(state.section==='meetings')await viewMeetings(el);
    else if(state.section==='sales')await viewSales(el);
    else if(state.section==='simulator')viewSimulator(el);
    else if(state.section==='instagram')await viewInstagram(el);
    else if(state.section==='schedules')await viewSchedules(el);
    else if(state.section==='prospecting')await viewProspecting(el);
    else if(state.section==='broadcasts')await viewBroadcasts(el);
    else if(state.section==='contacts')await viewContacts(el);
    else if(state.section==='integrations')await viewIntegrations(el);
    else if(state.section==='clients')await viewClients(el);
    else if(state.section==='billing')await viewBilling(el);
    else if(state.section==='usage')await viewUsage(el);
    else if(state.section==='audit')await viewAudit(el);
    else if(state.section==='subscription')await viewSubscription(el);
    else if(state.section==='settings')viewSettings(el);
  }catch(e){
    if(e.message!=='nao autenticado')
      el.innerHTML='<div class="card empty"><div class="big">⚠</div><h2>Algo não carregou</h2><p>'+esc(friendly(e.message))+'</p></div>';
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
    +'<p>'+(isAdmin()?'Você está vendo a conta de <strong>'+esc(d.workspace.name)+'</strong>. ':'')
    +(ig.status==='connected'
      ? 'Seu Instagram <strong>@'+esc(ig.username||ig.accountId)+'</strong> está conectado: as automações respondem sozinhas e os posts agendados saem no horário.'
      : 'Conecte seu Instagram para as automações responderem e os posts saírem sozinhos. Enquanto isso, você pode testar tudo no Simulador.')
    +'</p><button class="btn" onclick="go(\\'campaigns\\')">Ver campanhas</button> '
    +'<button class="btn ghost" onclick="go(\\'instagram\\')">'+(ig.status==='connected'?'Gerenciar Instagram':'Conectar Instagram')+'</button></div>'
    +'<div class="grid">'
    +metric(d.campaignsActive+' / '+d.campaignsTotal,'Campanhas ativas')
    +metric(d.conversationsTotal,'Conversas registradas')
    +metric(d.leadsTotal,'Leads capturados')
    +metric(d.leadsToday,'Leads hoje',d.leadsToday?'▲ capturando agora':'')
    +'</div>'
    +'<div class="dash-panels"><div class="card"><h2>Movimento dos últimos 7 dias</h2>'
    +'<p class="muted" style="margin:0">Leads + conversas por dia neste espaço.</p><div class="chart">'+chart+'</div></div>'
    +'<div class="card"><h2>Leads recentes</h2>'
    +(d.recentLeads.length?'<div class="recent-leads-list" tabindex="0" aria-label="Lista de leads recentes">'
      +d.recentLeads.slice(0,10).map(function(l){
        var contato=l.whatsapp?fmtPhoneBR(l.whatsapp):(l.email||'');
        var meta=[l.campaignName,fmtDateShort(l.createdAt)].filter(Boolean).join(' · ');
        return '<div class="recent-lead"><b>'+esc(l.nome||l.username||'Sem nome')+'</b>'
          +(contato?'<span>'+esc(contato)+'</span>':'')
          +(meta?'<span>'+esc(meta)+'</span>':'')+'</div>'}).join('')+'</div>'
      :'<div class="empty"><div class="big">◎</div><p>Nenhum lead ainda.<br>Teste uma campanha no Simulador.</p></div>')
    +'<button class="btn ghost small dash-more" onclick="go(\\'leads\\')">Ver todos os leads</button>'
    +'</div></div>';
}

function accountIcon(ch){return ch==='whatsapp'?'🟢':ch==='instagram'?'📷':ch==='messenger'?'💬':'🧪'}
function accountDisplay(a){
  if(!a)return 'Todas as contas';
  return accountIcon(a.channel)+' '+(a.channel==='whatsapp'?'WhatsApp ':'')+a.label+(a.primary?' (principal)':'')+(a.paused?' — pausada pelo plano':'');
}
function accountBadges(keys){
  var all=state.channelAccounts||[];
  if(!keys||!keys.length)return '<span class="badge neutral">Todas as contas</span>';
  return keys.map(function(k){
    var a=all.find(function(x){return x.key===k});
    return '<span class="badge neutral">'+esc(a?accountDisplay(a):k)+'</span>';
  }).join(' ');
}
function accountPickerHtml(selected,onchangeName){
  var all=state.channelAccounts||[];
  if(!all.length)return '<p class="muted">Nenhuma conta conectada ainda. Conecte WhatsApp/Instagram para escolher onde roda.</p>';
  return '<label>Contas onde esta automação roda '+infoBtn('campanhas')+'</label>'
    +'<p class="muted" style="margin:4px 0 8px">Nenhuma marcada = roda em todas as contas. Marque só os números/@ que devem responder.</p>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">'
    +all.map(function(a){
      var on=(selected||[]).indexOf(a.key)>=0;
      return '<label class="badge neutral" style="cursor:'+(a.paused?'not-allowed':'pointer')+';padding:8px 10px;display:inline-flex;gap:7px;align-items:center;max-width:100%">'
        +'<input type="checkbox" style="width:auto;margin:0" '+(on?'checked':'')+(a.paused?' disabled':'')
        +' onchange="'+onchangeName+'(this.dataset.key,this.checked)" data-key="'+esc(a.key)+'">'
        +(a.profilePictureUrl?'<img src="'+esc(a.profilePictureUrl)+'" alt="" style="width:20px;height:20px;border-radius:50%;object-fit:cover">':'')
        +'<span style="overflow:hidden;text-overflow:ellipsis">'+esc(accountDisplay(a))+'</span></label>';
    }).join('')+'</div>';
}
function toggleCampaignAccount(key,on){
  var keys=state.editing.accountKeys||[];
  state.editing.accountKeys=on?keys.concat([key]):keys.filter(function(k){return k!==key});
}

async function viewCampaigns(el){
  var d=await api(scoped('/api/campaigns'));state.campaigns=d.campaigns;state.channelAccounts=d.channelAccounts||[];
  if(state.editing!==null&&state.visualEditor){viewFlowEditor(el);return}
  if(state.editing!==null){viewCampaignEditor(el);return}
  el.innerHTML='<h1>Campanhas e <span class="grad">fluxos</span> '+infoBtn('campanhas')+'</h1>'
    +'<p class="subtitle">Cada campanha espera uma palavra-chave e conduz a conversa até virar lead. Ative, pause e ajuste quando quiser.</p>'
    +'<p><button class="btn" onclick="newCampaign()">+ Nova campanha</button></p>'
    +(d.campaigns.length?d.campaigns.map(function(c){
      return '<div class="card hover" style="margin-bottom:14px"><div class="row"><div><h2>'+esc(c.name)+'</h2>'
        +'<p class="muted" style="margin:0">Gatilho: '+(c.trigger.type==='comment'?'comentário em post':'direct')
        +' com <strong style="color:#fff">'+esc(c.trigger.keyword)+'</strong> · '+c.steps.length+' passos</p><div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:7px">'+accountBadges(c.accountKeys)+'</div></div>'
        +'<div style="flex:0 0 auto;display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">'
        +(c.status==='draft'
          ?'<span class="badge warn">● Rascunho</span>'
          :'<span class="badge '+(c.active?'on':'off')+'">● '+(c.active?'Ativa':'Pausada')+'</span>'
            +(c.draft?'<span class="badge warn">rascunho não publicado · '+fmtDate(c.draft.updatedAt)+'</span>':''))
        +'</div></div>'
        +'<div style="margin-top:14px;display:flex;gap:9px;flex-wrap:wrap">'
        +'<button class="btn small" onclick="editCampaignVisual(\\''+c.id+'\\')">✦ Editor visual</button>'
        +'<button class="btn ghost small" onclick="editCampaign(\\''+c.id+'\\')">Editar fluxo</button>'
        +(c.status==='draft'||c.draft
          ?'<button class="btn small" onclick="publishCampaign(\\''+c.id+'\\')">Publicar</button>'
            +'<button class="btn ghost small" onclick="discardDraft(\\''+c.id+'\\')">Descartar rascunho</button>'
          :'')
        +(c.status==='draft'?''
          :'<button class="btn ghost small" onclick="toggleCampaign(\\''+c.id+'\\')">'+(c.active?'Pausar':'Ativar')+'</button>')
        +'<button class="btn danger small" onclick="deleteCampaign(\\''+c.id+'\\')">Excluir</button>'
        +'</div></div>';
    }).join('')
    :'<div class="card empty"><div class="big">⚡</div><h2>Nenhuma campanha ainda</h2><p>Crie a primeira e veja o Instagram trabalhando por você.</p></div>');
}
function newCampaign(){state.editing={name:'',active:true,status:'draft',includeCalendarLink:false,accountKeys:[],trigger:{type:'direct',keyword:'',intent:''},steps:[{type:'message',text:'',buttons:[]}]};render()}
function editingFromCampaign(c){
  var e=JSON.parse(JSON.stringify(c));
  if(e.draft){e.name=e.draft.name;e.trigger=e.draft.trigger;e.steps=e.draft.steps;e.includeCalendarLink=e.draft.includeCalendarLink;e.accountKeys=e.draft.accountKeys||[]}
  return e;
}
function campaignStatusBadges(c){
  if(!c.id)return '<span class="badge warn">● Novo fluxo</span>';
  if(c.status==='draft')return '<span class="badge warn">● Rascunho (não publicado)</span>';
  return '<span class="badge '+(c.active?'on':'off')+'">● '+(c.active?'Ativa':'Pausada')+'</span>'
    +(c.draft?' <span class="badge warn">rascunho não publicado · '+fmtDate(c.draft.updatedAt)+'</span>':'');
}
function campaignSaveButtons(){
  var c=state.editing;
  return '<button class="btn" onclick="saveCampaign(\\'publish\\')">'+(c.id?'Publicar':'Publicar fluxo')+'</button>'
    +'<button class="btn ghost" onclick="saveCampaign(\\'draft\\')">Salvar rascunho</button>'
    +(c.id&&(c.status==='draft'||c.draft)
      ?'<button class="btn ghost" onclick="discardDraft(\\''+c.id+'\\')">Descartar rascunho</button>':'');
}
function editCampaign(id){state.editing=editingFromCampaign(state.campaigns.find(function(c){return c.id===id}));render()}
async function toggleCampaign(id){try{await api(scoped('/api/campaigns/'+id+'/toggle'),{method:'POST',body:'{}'});toast('Campanha atualizada.');render()}catch(e){toast(e.message)}}
async function publishCampaign(id){try{await api(scoped('/api/campaigns/'+id+'/publish'),{method:'POST',body:'{}'});state.editing=null;state.visualEditor=false;toast('Fluxo publicado e ativo.');render()}catch(e){toast(e.message)}}
async function discardDraft(id){if(!confirm('Descartar o rascunho? A versão publicada, se existir, continua como está.'))return;try{await api(scoped('/api/campaigns/'+id+'/discard-draft'),{method:'POST',body:'{}'});state.editing=null;state.visualEditor=false;toast('Rascunho descartado.');render()}catch(e){toast(e.message)}}
async function deleteCampaign(id){if(confirm('Excluir esta campanha?')){await api(scoped('/api/campaigns/'+id),{method:'DELETE'});toast('Campanha excluída.');render()}}
function stepFields(step,i){
  var type='<label>Tipo do passo</label><select onchange="setStepType('+i+',this.value)">'
    +[['message','💬 Mensagem'],['collect','✎ Coletar dado'],['tag','🏷 Aplicar tag'],['link','↗ Mensagem final com link'],
      ['whatsapp','🟢 Enviar WhatsApp'],['webhook','⇄ Webhook'],['sheets','▦ Google Sheets'],['zapier','⚡ Zapier / Make'],
      ['crm','◎ CRM / e-mail marketing'],['email','✉ Enviar e-mail'],['ai','✦ Agente de IA responde'],['calendar','▤ Link de agendamento'],
      ['setfield','✎ Salvar dado no lead']]
      .map(function(o){return '<option value="'+o[0]+'"'+(step.type===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select>';
  var body='';
  if(step.type==='message'){
    body='<label>Texto da mensagem</label><textarea rows="3" data-rich data-vars="nome,empresa,email,link" data-max="1000" oninput="state.editing.steps['+i+'].text=this.value">'+esc(step.text)+'</textarea>'
      +'<label>Botões de resposta rápida (separados por vírgula, opcional)</label>'
      +'<input value="'+esc((step.buttons||[]).join(', '))+'" oninput="state.editing.steps['+i+'].buttons=this.value.split(\\',\\').map(function(b){return b.trim()}).filter(Boolean)">';
  }else if(step.type==='collect'){
    body='<label>Dado a coletar</label><select onchange="state.editing.steps['+i+'].field=this.value">'
      +[['nome','Nome'],['whatsapp','WhatsApp'],['email','E-mail']]
        .map(function(o){return '<option value="'+o[0]+'"'+(step.field===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select>'
      +'<label>Pergunta para o seguidor</label><input data-rich data-vars="nome" data-max="1000" value="'+esc(step.prompt||'')+'" oninput="state.editing.steps['+i+'].prompt=this.value">';
  }else if(step.type==='tag'){
    body='<label>Tag aplicada ao lead</label><input value="'+esc(step.tag||'')+'" oninput="state.editing.steps['+i+'].tag=this.value" placeholder="ex.: lead-agente">';
  }else if(step.type==='whatsapp'){
    body='<p class="muted" style="line-height:1.6">Envia pelo WhatsApp oficial da empresa para o número coletado no fluxo (use um passo Coletar dado → WhatsApp antes). Texto livre só dentro da janela de 24h.</p>'
      +'<label>Mensagem do WhatsApp (use {nome} se quiser)</label><textarea rows="3" data-rich data-vars="nome,empresa,email,link" data-max="1000" oninput="state.editing.steps['+i+'].text=this.value">'+esc(step.text||'')+'</textarea>';
  }else if(step.type==='email'){
    body='<p class="muted" style="line-height:1.6">Envia e-mail pela caixa da sua empresa. Configure antes em Integrações → E-mail (SMTP). Sem SMTP, o passo é pulado e registrado, sem travar a conversa.</p>'
      +'<label>Destinatário</label><select onchange="state.editing.steps['+i+'].toMode=this.value;render()">'
      +[['lead','E-mail do lead/contato coletado no fluxo'],['fixed','E-mail fixo']].map(function(o){return '<option value="'+o[0]+'"'+((step.toMode||'lead')===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select>'
      +((step.toMode==='fixed')?'<label>E-mail fixo</label><input value="'+esc(step.to||'')+'" oninput="state.editing.steps['+i+'].to=this.value" placeholder="contato@suaempresa.com.br">':'')
      +'<label>Assunto</label><input data-rich data-vars="nome,empresa" maxlength="200" value="'+esc(step.subject||'')+'" oninput="state.editing.steps['+i+'].subject=this.value" placeholder="Obrigado pelo contato, {nome}!">'
      +'<label>Formato do corpo</label><select onchange="state.editing.steps['+i+'].mode=this.value;render()">'
      +[['text','Texto (editor visual)'],['html','HTML (código)']].map(function(o){return '<option value="'+o[0]+'"'+((step.mode||'text')===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select>'
      +(step.mode==='html'
        ?'<label>HTML do e-mail (use {nome}, {empresa}, {email}, {link})</label><textarea rows="8" oninput="state.editing.steps['+i+'].body=this.value" placeholder="<p>Olá, {nome}!</p>">'+esc(step.body||'')+'</textarea><p class="muted">Scripts e códigos perigosos são removidos automaticamente no envio.</p>'
        :'<label>Corpo do e-mail</label><textarea rows="6" data-rich data-vars="nome,empresa,email,link" oninput="state.editing.steps['+i+'].body=this.value" placeholder="Olá, {nome}! Obrigado pelo contato com a {empresa}.">'+esc(step.body||'')+'</textarea>');
  }else if(step.type==='webhook'){
    body='<p class="muted" style="line-height:1.6">Avisa outra ferramenta (POST JSON) com os dados coletados até aqui. Deixe a URL vazia para usar o webhook de Integrações.</p>'
      +'<label>URL do webhook (opcional)</label><input value="'+esc(step.url||'')+'" oninput="state.editing.steps['+i+'].url=this.value" placeholder="https://...">';
  }else if(step.type==='sheets'||step.type==='zapier'||step.type==='crm'){
    var destName={sheets:'Google Sheets',zapier:'Zapier / Make',crm:'CRM / e-mail marketing'}[step.type];
    body='<p class="muted" style="line-height:1.6">Envia o lead (nome, WhatsApp, e-mail, tags, campanha) para o destino <strong>'+destName+'</strong> configurado em Integrações. Configure a URL lá uma vez e use em qualquer fluxo.</p>';
  }else if(step.type==='ai'){
    body='<p class="muted" style="line-height:1.6">O agente de IA (Integrações) gera a resposta usando as instruções e a base de conhecimento da empresa.</p>'
      +'<label>O que pedir para a IA neste passo</label><textarea rows="2" data-rich data-vars="nome,empresa" oninput="state.editing.steps['+i+'].prompt=this.value" placeholder="Ex.: Apresente os planos e convide para agendar.">'+esc(step.prompt||'')+'</textarea>'
      +'<label>Mensagem se a IA estiver desligada</label><input data-rich data-vars="nome,empresa" data-max="1000" value="'+esc(step.fallback||'')+'" oninput="state.editing.steps['+i+'].fallback=this.value" placeholder="Ex.: Já te passo os detalhes!">';
  }else if(step.type==='calendar'){
    body='<label>Texto antes do link</label><input data-rich data-vars="nome,link" data-max="1000" value="'+esc(step.text||'')+'" oninput="state.editing.steps['+i+'].text=this.value" placeholder="Agende aqui:">'
      +'<p class="muted" style="line-height:1.6">Usa o link de Integrações → Calendário.</p>';
  }else if(step.type==='setfield'){
    body='<label>Campo</label><select onchange="state.editing.steps['+i+'].field=this.value">'
      +[['interesse','Interesse'],['nome','Nome'],['whatsapp','WhatsApp'],['email','E-mail']]
        .map(function(o){return '<option value="'+o[0]+'"'+(step.field===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select>'
      +'<label>Valor salvo</label><input value="'+esc(step.value||'')+'" oninput="state.editing.steps['+i+'].value=this.value" placeholder="ex.: Plano Pro">';
  }else if(step.type==='link'){
    body='<label>Texto final (use {nome} ou {email} se quiser)</label><textarea rows="3" data-rich data-vars="nome,email,link" data-max="1000" oninput="state.editing.steps['+i+'].text=this.value">'+esc(step.text||'')+'</textarea>'
      +'<label>Link</label><input value="'+esc(step.url||'')+'" oninput="state.editing.steps['+i+'].url=this.value" placeholder="https://...">';
  }
  return '<div class="step"><div class="row"><div>'+type+'</div>'
    +'<div style="flex:0 0 auto"><button class="btn danger small" onclick="removeStep('+i+')">Remover</button></div></div>'+body+'</div>';
}
function setStepType(i,type){
  var defaults={message:{type:'message',text:'',buttons:[]},collect:{type:'collect',field:'nome',prompt:''},
    tag:{type:'tag',tag:''},link:{type:'link',text:'',url:''},whatsapp:{type:'whatsapp',text:''},
    webhook:{type:'webhook',url:''},sheets:{type:'sheets'},zapier:{type:'zapier'},crm:{type:'crm'},
    email:{type:'email',toMode:'lead',to:'',subject:'',mode:'text',body:''},
    ai:{type:'ai',prompt:'',fallback:''},calendar:{type:'calendar',text:'Agende aqui:'},
    setfield:{type:'setfield',field:'interesse',value:''}};
  var old=state.editing.steps[i];
  state.editing.steps[i]=Object.assign({},defaults[type],{id:old.id,x:old.x,y:old.y,nextId:old.nextId});
  render();
}
function removeStep(i){state.editing.steps.splice(i,1);render()}
function addStep(){state.editing.steps.push({type:'message',text:'',buttons:[]});render()}

var STEP_LABELS={message:'💬 Mensagem',collect:'✎ Coletar dado',tag:'🏷 Tag',link:'🔗 Link final',
  whatsapp:'🟢 WhatsApp',webhook:'⇄ Webhook',sheets:'▦ Google Sheets',zapier:'⚡ Zapier/Make',
  crm:'◎ CRM',email:'✉ Enviar e-mail',ai:'✦ Agente de IA',calendar:'▤ Agendamento',setfield:'✎ Salvar dado',save:'✎ Salvar dado'};
function ensureStepIds(c){
  c.steps.forEach(function(st,i){
    if(!st.id)st.id='step-'+Date.now().toString(36)+'-'+i;
    if(!st.x&&!st.y){st.x=40+(i%3)*260;st.y=40+Math.floor(i/3)*190}
  });
}
function editCampaignVisual(id){
  state.editing=editingFromCampaign(state.campaigns.find(function(c){return c.id===id}));
  ensureStepIds(state.editing);
  state.visualEditor=true;state.selectedStep=0;state.connectFrom=null;
  var shell=document.getElementById('shell');
  if(shell&&!shell.classList.contains('collapsed'))toggleSidebar();
  render();
}
function stepSummary(st){
  return st.subject||st.text||st.prompt||st.tag||st.url||st.value||(st.buttons&&st.buttons.join(' · '))||'Clique para editar';
}
function flowArrows(c){
  var paths='';
  c.steps.forEach(function(st,i){
    var target=null;
    if(st.nextId)target=c.steps.find(function(x){return x.id===st.nextId});
    else if(i<c.steps.length-1)target=c.steps[i+1];
    if(!target)return;
    var x1=st.x+210,y1=st.y+45,x2=target.x,y2=target.y+45;
    var mx=Math.max(40,Math.abs(x2-x1)/2);
    paths+='<path d="M'+x1+','+y1+' C'+(x1+mx)+','+y1+' '+(x2-mx)+','+y2+' '+x2+','+y2+'" fill="none" stroke="#0e7490" stroke-width="2.5" marker-end="url(#arrow)"/>';
  });
  return '<svg width="2400" height="1600" style="position:absolute;inset:0;z-index:1;pointer-events:none">'
    +'<defs><marker id="arrow" markerWidth="9" markerHeight="9" refX="7" refY="3" orient="auto">'
    +'<path d="M0,0 L8,3 L0,6 Z" fill="#0e7490"/></marker></defs>'+paths+'</svg>';
}
function viewFlowEditor(el){
  var c=state.editing;ensureStepIds(c);
  var sel=c.steps[state.selectedStep];
  el.innerHTML='<h1>Editor visual — '+esc(c.name)+' '+infoBtn('editor-fluxo')+'</h1>'
    +'<p style="margin:0 0 12px">'+campaignStatusBadges(c)
    +(c.status!=='draft'&&c.id?' <button class="btn ghost small" onclick="toggleCampaign(\\''+c.id+'\\')">'+(c.active?'Pausar fluxo':'Ativar fluxo')+'</button>':'')
    +'</p>'
    +'<div class="card" style="margin-bottom:14px"><div class="row">'
    +'<div><label>Nome da campanha</label><input value="'+esc(c.name)+'" oninput="state.editing.name=this.value"></div>'
    +'<div><label>Gatilho</label><select onchange="state.editing.trigger.type=this.value">'
    +'<option value="direct"'+(c.trigger.type==='direct'?' selected':'')+'>Palavra-chave no direct</option>'
    +'<option value="comment"'+(c.trigger.type==='comment'?' selected':'')+'>Palavra-chave em comentário</option></select></div>'
    +'<div><label>Palavra-chave</label><input value="'+esc(c.trigger.keyword)+'" oninput="state.editing.trigger.keyword=this.value"></div></div>'
    +'<label>Intenção (opcional — a IA dispara o fluxo quando a mensagem combina, mesmo sem a palavra-chave)</label>'
    +'<input value="'+esc(c.trigger.intent||'')+'" oninput="state.editing.trigger.intent=this.value" placeholder="ex.: pessoa quer saber preço ou pedir orçamento">'
    +accountPickerHtml(c.accountKeys,'toggleCampaignAccount')
    +'<div class="flow-palette"><span class="muted" style="align-self:center;font-weight:800">Adicionar:</span>'
    +Object.keys(STEP_LABELS).filter(function(t){return t!=='save'}).map(function(t){
        return '<button onclick="addFlowStep(\\''+t+'\\')">'+STEP_LABELS[t]+'</button>';
      }).join('')+'</div></div>'
    +'<div style="display:flex;justify-content:flex-end;margin-bottom:10px">'
    +'<button class="btn ghost small" id="flowExpandBtn" onclick="toggleFlowExpand()">⤢ Expandir editor</button></div>'
    +'<div class="flow-wrap"><div class="flow-canvas" id="flowCanvas">'
    +'<button class="flow-close" onclick="toggleFlowExpand()">✕ Fechar (Esc)</button>'+flowArrows(c)
    +c.steps.map(function(st,i){
        return '<div class="flow-node'+(i===state.selectedStep?' selected':'')+'" data-node="'+i+'" '
          +'style="left:'+st.x+'px;top:'+st.y+'px" onpointerdown="dragNode(event,'+i+')">'
          +'<div class="ft"><span>'+(STEP_LABELS[st.type]||st.type)+'</span><span class="muted">'+(i+1)+'</span></div>'
          +'<div class="fb">'+esc(stepSummary(st))+'</div>'
          +'<button class="connect'+(state.connectFrom===i?' armed':'')+'" title="Ligar ao próximo" '
          +'onpointerdown="event.stopPropagation()" onclick="armConnect(event,'+i+')">➜</button></div>';
      }).join('')
    +'</div>'
    +'<div class="card"><h2 style="margin-top:0">'+(sel?(STEP_LABELS[sel.type]||sel.type):'Selecione um card')+'</h2>'
    +(sel?stepFields(sel,state.selectedStep)
      +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">'
      +'<button class="btn ghost small" onclick="clearConnection('+state.selectedStep+')">Desligar setinha</button>'
      +'<button class="btn danger small" onclick="removeFlowStep('+state.selectedStep+')">Excluir card</button></div>'
      :'<p class="muted">Clique num card do fluxo.</p>')
    +'</div></div>'
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px">'
    +campaignSaveButtons()
    +'<button class="btn ghost" onclick="state.visualEditor=false;render()">Editor em lista</button>'
    +'<button class="btn ghost" onclick="state.editing=null;state.visualEditor=false;render()">Cancelar</button></div>';
}
function addFlowStep(type){
  var defaults={message:{type:'message',text:'',buttons:[]},collect:{type:'collect',field:'nome',prompt:''},
    tag:{type:'tag',tag:''},link:{type:'link',text:'',url:''},whatsapp:{type:'whatsapp',text:''},
    webhook:{type:'webhook',url:''},sheets:{type:'sheets'},zapier:{type:'zapier'},crm:{type:'crm'},
    email:{type:'email',toMode:'lead',to:'',subject:'',mode:'text',body:''},
    ai:{type:'ai',prompt:'',fallback:''},calendar:{type:'calendar',text:'Agende aqui:'},
    setfield:{type:'setfield',field:'interesse',value:''}};
  var st=Object.assign({},defaults[type]||defaults.message);
  st.id='step-'+Date.now().toString(36);
  var n=state.editing.steps.length;
  st.x=40+(n%3)*260;st.y=40+Math.floor(n/3)*190;
  state.editing.steps.push(st);
  state.selectedStep=n;
  render();
}
function removeFlowStep(i){
  var removed=state.editing.steps[i];
  state.editing.steps.splice(i,1);
  state.editing.steps.forEach(function(st){if(st.nextId===removed.id)st.nextId=''});
  state.selectedStep=Math.max(0,i-1);
  render();
}
function clearConnection(i){state.editing.steps[i].nextId='__fim__';render()}
function armConnect(ev,i){
  ev.stopPropagation();
  state.connectFrom=state.connectFrom===i?null:i;
  render();
}
function dragNode(ev,i){
  if(state.connectFrom!==null&&state.connectFrom!==i){
    state.editing.steps[state.connectFrom].nextId=state.editing.steps[i].id;
    state.connectFrom=null;state.selectedStep=i;render();return;
  }
  state.selectedStep=i;
  var node=ev.currentTarget;var st=state.editing.steps[i];
  var startX=ev.clientX-st.x,startY=ev.clientY-st.y;var moved=false;
  function move(e){
    moved=true;
    st.x=Math.max(0,e.clientX-startX);st.y=Math.max(0,e.clientY-startY);
    node.style.left=st.x+'px';node.style.top=st.y+'px';
    var canvas=document.getElementById('flowCanvas');
    var svg=canvas.querySelector('svg');
    if(svg)svg.outerHTML=flowArrows(state.editing);
  }
  function up(){
    document.removeEventListener('pointermove',move);
    document.removeEventListener('pointerup',up);
    render();
  }
  document.addEventListener('pointermove',move);
  document.addEventListener('pointerup',up);
}
function viewCampaignEditor(el){
  var c=state.editing;
  el.innerHTML='<h1>'+(c.id?'Editar campanha':'Nova campanha')+'</h1>'
    +'<p style="margin:0 0 8px">'+campaignStatusBadges(c)
    +(c.status!=='draft'&&c.id?' <button class="btn ghost small" onclick="toggleCampaign(\\''+c.id+'\\')">'+(c.active?'Pausar fluxo':'Ativar fluxo')+'</button>':'')
    +'</p>'
    +'<p class="subtitle">Monte a conversa passo a passo. Salve como rascunho para continuar depois sem tirar a versão publicada do ar, ou publique para valer na hora.</p>'
    +'<div class="card"><label>Nome da campanha</label><input value="'+esc(c.name)+'" oninput="state.editing.name=this.value" placeholder="ex.: AGENTE no direct">'
    +'<div class="row"><div><label>Gatilho</label><select onchange="state.editing.trigger.type=this.value">'
    +'<option value="direct"'+(c.trigger.type==='direct'?' selected':'')+'>Palavra-chave no direct</option>'
    +'<option value="comment"'+(c.trigger.type==='comment'?' selected':'')+'>Palavra-chave em comentário</option></select></div>'
    +'<div><label>Palavra-chave</label><input value="'+esc(c.trigger.keyword)+'" oninput="state.editing.trigger.keyword=this.value" placeholder="ex.: AGENTE"></div></div>'
    +'<label>Intenção (opcional — a IA dispara o fluxo quando a mensagem combina, mesmo sem a palavra-chave)</label>'
    +'<input value="'+esc(c.trigger.intent||'')+'" oninput="state.editing.trigger.intent=this.value" placeholder="ex.: pessoa quer saber preço ou pedir orçamento">'
    +accountPickerHtml(c.accountKeys,'toggleCampaignAccount')
    +'<label style="display:flex;gap:9px;align-items:center;margin:16px 0 4px;cursor:pointer">'
    +'<input type="checkbox" style="width:auto;margin:0" '+(c.includeCalendarLink?'checked':'')
    +' onchange="state.editing.includeCalendarLink=this.checked">'
    +'Incluir link de agendamento na mensagem final (configurado em Integrações → Calendário)</label>'
    +'<h2 style="margin-top:18px">Passos do fluxo</h2>'+c.steps.map(stepFields).join('')
    +'<p><button class="btn ghost" onclick="addStep()">+ Adicionar passo</button></p>'
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:8px">'
    +campaignSaveButtons()
    +'<button class="btn ghost" onclick="state.editing=null;render()">Cancelar</button></div></div>';
}
async function saveCampaign(mode){
  var c=Object.assign({},state.editing,{_mode:mode||'publish'});
  try{
    if(c.id)await api(scoped('/api/campaigns/'+c.id),{method:'PUT',body:JSON.stringify(c)});
    else await api(scoped('/api/campaigns'),{method:'POST',body:JSON.stringify(c)});
    state.editing=null;state.visualEditor=false;
    toast(mode==='draft'?'Rascunho salvo. A versão publicada continua como está.':'Fluxo publicado.');
    render();
  }catch(e){toast(e.message)}
}

function money(v){return 'R$ '+Number(v||0).toFixed(2).replace('.',',')}
async function viewSales(el){
  var d=await api(scoped('/api/products'));var o=await api(scoped('/api/orders'));
  var paid=o.orders.filter(function(x){return x.status==='pago'});
  var total=paid.reduce(function(a,x){return a+Number(x.amount||0)},0);
  el.innerHTML='<h1>Vendas <span class="grad">pelo chat</span> '+infoBtn('vendas')+'</h1>'
    +'<p class="subtitle">Catálogo que o agente apresenta na conversa. Ao fechar o pedido, ele gera o Pix do seu Asaas e avisa quando pagar.</p>'
    +(!d.asaasConfigured?'<div class="card" style="border-color:#f59e0b;margin-bottom:14px"><strong>⚠️ Configure sua chave do Asaas</strong>'
      +'<p class="muted" style="margin:6px 0 10px">Sem a chave, o agente apresenta o catálogo mas não gera Pix. Cole sua chave em Integrações → Asaas (vendas pelo chat).</p>'
      +'<button class="btn small" onclick="go(\\'integrations\\')">Ir para Integrações</button></div>':'')
    +'<div class="grid" style="margin-bottom:14px">'
    +'<div class="card"><div class="metric">'+money(total)+'</div><div class="metric-label">Vendido pelo chat</div></div>'
    +'<div class="card"><div class="metric">'+paid.length+'</div><div class="metric-label">Pedidos pagos</div></div>'
    +'<div class="card"><div class="metric">'+o.orders.filter(function(x){return x.status!=='pago'}).length+'</div><div class="metric-label">Aguardando pagamento</div></div></div>'
    +'<div class="card" style="margin-bottom:14px"><h2>Catálogo</h2>'
    +'<div class="row"><div><label>Produto/serviço</label><input id="prodName" placeholder="ex.: Corte + barba"></div>'
    +'<div><label>Preço (R$)</label><input id="prodPrice" type="number" min="0" step="0.01" placeholder="49,90"></div>'
    +'<div><label>Descrição (opcional)</label><input id="prodDesc" placeholder="ex.: válido de seg a qui"></div></div>'
    +'<button class="btn" onclick="addProduct()">Adicionar ao catálogo</button>'
    +(d.products.length?'<table style="margin-top:14px"><tr><th>Item</th><th>Preço</th><th>Status</th><th></th></tr>'
      +d.products.map(function(pr){return '<tr><td><strong>'+esc(pr.name)+'</strong>'+(pr.description?'<div class="muted">'+esc(pr.description)+'</div>':'')+'</td>'
        +'<td>'+money(pr.price)+'</td><td>'+(pr.active?'<span class="badge ok">ativo</span>':'<span class="badge neutral">pausado</span>')+'</td>'
        +'<td style="white-space:nowrap"><button class="btn ghost small" onclick="toggleProduct(\\''+pr.id+'\\','+(pr.active?'false':'true')+')">'+(pr.active?'Pausar':'Ativar')+'</button> '
        +'<button class="btn ghost small" onclick="deleteProduct(\\''+pr.id+'\\')">Excluir</button></td></tr>'}).join('')+'</table>'
      :'<p class="muted" style="margin-top:12px">Nenhum item ainda. Adicione o primeiro acima.</p>')
    +'</div>'
    +'<div class="card"><h2>Pedidos</h2>'
    +(o.orders.length?'<table><tr><th>Pedido</th><th>Cliente</th><th>Valor</th><th>Status</th><th>Data</th><th></th></tr>'
      +o.orders.map(function(x){return '<tr><td><strong>'+esc(x.productName)+'</strong><div class="muted">'+esc(channelLabel(x.channel))+'</div></td>'
        +'<td>'+esc(x.customerName||'')+'</td><td>'+money(x.amount)+'</td>'
        +'<td>'+(x.status==='pago'?'<span class="badge ok">pago ✓</span>':'<span class="badge warn">aguardando</span>')+'</td>'
        +'<td class="muted">'+fmtDate(x.createdAt)+'</td>'
        +'<td>'+(x.status!=='pago'?'<button class="btn ghost small" onclick="checkOrder(\\''+x.id+'\\')">Verificar pagamento</button>':'')+'</td></tr>'}).join('')+'</table>'
      :'<p class="muted">Nenhum pedido ainda. Quando o agente fechar uma venda, ela aparece aqui.</p>')
    +'</div>';
}
async function addProduct(){
  try{await api(scoped('/api/products'),{method:'POST',body:JSON.stringify({
    name:document.getElementById('prodName').value,
    price:Number(String(document.getElementById('prodPrice').value).replace(',','.')),
    description:document.getElementById('prodDesc').value})});
    toast('Item adicionado ao catálogo.');render();}catch(e){toast(e.message)}
}
async function toggleProduct(id,active){
  try{await api(scoped('/api/products/'+id),{method:'PUT',body:JSON.stringify({active:active})});render();}catch(e){toast(e.message)}
}
async function deleteProduct(id){
  if(!confirm('Excluir este item do catálogo?'))return;
  try{await api(scoped('/api/products/'+id),{method:'DELETE'});toast('Item excluído.');render();}catch(e){toast(e.message)}
}
async function checkOrder(id){
  try{var d=await api(scoped('/api/orders/'+id+'/check'),{method:'POST',body:'{}'});
    toast(d.order.status==='pago'?'Pagamento confirmado! 🎉':'Ainda aguardando pagamento.');render();}catch(e){toast(e.message)}
}
async function viewInbox(el){
  var saved='';try{saved=sessionStorage.getItem('techne-inbox-account-'+(state.workspaceId||''))||''}catch(e){}
  if(state.inboxAccount===undefined)state.inboxAccount=saved;
  var qs=[];
  if(state.inboxAccount)qs.push('account='+encodeURIComponent(state.inboxAccount));
  if(state.inboxSearch)qs.push('q='+encodeURIComponent(state.inboxSearch));
  var d=await api(scoped('/api/conversations'+(qs.length?'?'+qs.join('&'):'')));
  state.channelAccounts=d.accounts||[];
  try{var ig=await api(scoped('/api/integrations'));state.quickReplies=ig.integrations.quickReplies||[]}catch(e){state.quickReplies=state.quickReplies||[]}
  var selected=(d.accounts||[]).find(function(a){return a.key===state.inboxAccount});
  var title=selected?('Caixa de entrada — '+accountDisplay(selected)):'Caixa de entrada — Todas as contas';
  el.innerHTML='<h1>'+esc(title)+' '+infoBtn('inbox')+'</h1>'
    +'<p class="subtitle">'+(selected
      ?'Você está olhando só as conversas desta conta. Responder aqui sai por ela.'
      :'Todas as conversas deste espaço. Escolha uma conta para ver a caixa exclusiva dela.')+'</p>'
    +'<div class="card" style="margin-bottom:16px"><div style="display:flex;gap:10px;flex-wrap:wrap;align-items:end">'
    +'<div style="flex:1;min-width:min(320px,100%)"><label>Conta / número</label>'
    +'<select onchange="setInboxAccount(this.value)" style="margin:0">'
    +'<option value=""'+(!state.inboxAccount?' selected':'')+'>Todas as contas'+(d.totalUnread?' ('+d.totalUnread+' não lida(s))':'')+'</option>'
    +(d.accounts||[]).map(function(a){
      return '<option value="'+esc(a.key)+'"'+(state.inboxAccount===a.key?' selected':'')+(a.paused?' disabled':'')+'>'
        +esc(accountDisplay(a))+' · '+a.total+' conversa(s)'+(a.unread?' · '+a.unread+' não lida(s)':'')+'</option>';
    }).join('')+'</select></div>'
    +'<div style="flex:1;min-width:min(240px,100%)"><label>Buscar nesta caixa</label>'
    +'<input value="'+esc(state.inboxSearch||'')+'" placeholder="Nome, @ ou texto da última mensagem" '
    +'onchange="state.inboxSearch=this.value;render()" style="margin:0"></div>'
    +(state.inboxSearch?'<button class="btn ghost" onclick="state.inboxSearch=\\'\\';render()">Limpar busca</button>':'')
    +'</div>'
    +((d.accounts||[]).length?'<div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:12px">'
      +'<button class="btn '+(!state.inboxAccount?'':'ghost')+' small" onclick="setInboxAccount(\\'\\')">Todas</button>'
      +d.accounts.map(function(a){
        return '<button class="btn '+(state.inboxAccount===a.key?'':'ghost')+' small" '+(a.paused?'disabled':'')
          +' data-key="'+esc(a.key)+'" onclick="setInboxAccount(this.dataset.key)">'
          +(a.profilePictureUrl?'<img src="'+esc(a.profilePictureUrl)+'" alt="" style="width:18px;height:18px;border-radius:50%;vertical-align:-4px;margin-right:5px;object-fit:cover">':'')
          +esc(accountDisplay(a))+(a.unread?' · '+a.unread:'')+'</button>';
      }).join('')+'</div>':'<p class="muted" style="margin:10px 0 0">Nenhuma conta de WhatsApp/Instagram conectada ainda.</p>')
    +'</div>'
    +'<div class="card">'
    +(d.conversations.length
      ? '<div style="overflow-x:auto"><table><tr><th>Contato</th><th>Conta</th><th>Última mensagem</th><th>Tags</th><th>Atualizada</th></tr>'
        +d.conversations.map(function(c){
          return '<tr class="conv" onclick="openConversation(\\''+c.id+'\\')"><td><strong>'+(c.channel==='instagram'?'@':'')+esc(c.username||'desconhecido')+'</strong>'
            +(c.unread?' <span class="badge warn">'+c.unread+' nova(s)</span>':'')
            +(c.humanTakeover?' <span class="badge warn">humano</span>':'')+(c.goalReached?' <span class="badge ok">meta ✓</span>':'')+'</td>'
            +'<td><span class="badge neutral">'+esc(c.accountLabel||channelLabel(c.channel))+'</span></td>'
            +'<td>'+esc(c.lastMessage?c.lastMessage.text:'')+'</td>'
            +'<td>'+(c.tags||[]).map(function(t){return '<span class="tag">'+esc(t)+'</span>'}).join('')+'</td>'
            +'<td class="muted">'+fmtDate(c.updatedAt)+'</td></tr>'}).join('')+'</table></div>'
      : '<div class="empty"><div class="big">✉</div><h2>Nenhuma conversa nesta caixa</h2><p>Quando alguém chamar nesta conta, a conversa aparece aqui.</p></div>')
    +'</div><div id="convDetail" style="margin-top:16px"></div>';
}
function setInboxAccount(key){
  state.inboxAccount=key||'';
  try{sessionStorage.setItem('techne-inbox-account-'+(state.workspaceId||''),state.inboxAccount)}catch(e){}
  render();
}
async function openConversation(id){
  var d=await api(scoped('/api/conversations/'+id));var c=d.conversation;
  var qr=state.quickReplies||[];
  document.getElementById('convDetail').innerHTML='<div class="card"><div class="row"><div><h2>@'+esc(c.username||'desconhecido')
    +' <span class="badge neutral">'+esc(c.accountLabel||channelLabel(c.channel))+'</span>'
    +(c.humanTakeover?' <span class="badge warn">atendimento humano</span>':'')
    +(c.goalReached?' <span class="badge ok">meta atingida ✓</span>':'')+'</h2></div>'
    +'<div style="flex:0 0 auto"><button class="btn ghost small" onclick="toggleTakeover(\\''+c.id+'\\','+(c.humanTakeover?'false':'true')+')">'
    +(c.humanTakeover?'Devolver para automação':'Assumir conversa')+'</button></div></div>'
    +'<div style="display:flex;flex-direction:column;gap:8px;max-height:420px;overflow-y:auto;padding:6px 2px">'
    +c.messages.map(function(m){
      var mine=m.from==='bot';
      return '<div style="align-self:'+(mine?'flex-end':'flex-start')+';max-width:82%;padding:10px 13px;border-radius:14px;'
        +(mine?'background:#dcfce7;color:#14532d;border-bottom-right-radius:4px':'background:var(--panel,#f1f5f9);color:var(--text);border:1px solid var(--line);border-bottom-left-radius:4px')+'">'
        +esc(m.text)+'<div style="font-size:11px;opacity:.65;margin-top:4px">'+fmtDate(m.at)+'</div></div>'}).join('')
    +'</div>'
    +(qr.length?'<div style="display:flex;gap:7px;flex-wrap:wrap;margin:12px 0 4px">'
      +qr.map(function(q,i){return '<button class="btn ghost small" onclick="useQuickReply('+i+')">'+esc(q.slice(0,42))+'</button>'}).join('')+'</div>':'')
    +'<div style="display:flex;gap:9px;margin-top:10px;flex-wrap:wrap">'
    +'<input id="convReply" data-rich data-vars="nome,empresa" data-max="1000" placeholder="Responder manualmente por '+esc(c.accountLabel||channelLabel(c.channel))+'…" style="flex:1;min-width:220px" '
    +'onkeydown="if(event.key===\\'Enter\\')sendConvReply(\\''+c.id+'\\')">'
    +'<button class="btn" onclick="sendConvReply(\\''+c.id+'\\')">Enviar</button></div>'
    +'<p class="muted" style="margin:8px 0 0">Assumir a conversa pausa a IA e os fluxos automáticos nela até você devolver.</p></div>';
  document.getElementById('convDetail').scrollIntoView({behavior:'smooth'});
}
function useQuickReply(i){var el=document.getElementById('convReply');if(el){el.value=(state.quickReplies||[])[i]||'';richSyncFromField(el);(el._richEditor||el).focus()}}
async function sendConvReply(id){
  var el=document.getElementById('convReply');var text=el.value.trim();if(!text)return;
  try{await api(scoped('/api/conversations/'+id+'/reply'),{method:'POST',body:JSON.stringify({text:text})});
    toast('Mensagem enviada.');openConversation(id);}catch(e){toast(e.message)}
}
async function toggleTakeover(id,on){
  try{await api(scoped('/api/conversations/'+id),{method:'PUT',body:JSON.stringify({humanTakeover:on})});
    toast(on?'Conversa assumida: automação pausada nela.':'Conversa devolvida à automação.');render();
    setTimeout(function(){openConversation(id)},350);}catch(e){toast(e.message)}
}
var LEAD_STAGES=[['novo','Novo','#0e7490'],['em_atendimento','Em atendimento','#7c3aed'],
  ['qualificado','Qualificado','#b45309'],['agendado','Agendado','#15803d'],
  ['ganho','Ganho','#166534'],['perdido','Perdido','#b91c1c']];
function channelLabel(c){
  return {whatsapp:'🟢 WhatsApp',instagram:'📷 Instagram',direct:'📷 Instagram direct',
    comment:'📷 Comentário Instagram',messenger:'💬 Messenger Facebook',simulator:'🧪 Simulador'}[c]||('🌐 '+(c||'Site'));
}

/* ===== Reuniões ===== */
var meetingState={filter:'proximas',month:null,detail:null};
function meetingStatusLabel(st){return {agendada:'Agendada',confirmada:'Confirmada',cancelada:'Cancelada',realizada:'Realizada',faltou:'Faltou'}[st]||st}
function meetingBadge(st){
  var cls=st==='cancelada'||st==='faltou'?'off':(st==='realizada'?'neutral':'on');
  return '<span class="badge '+cls+'">'+esc(meetingStatusLabel(st))+'</span>';
}
function meetingCard(m){
  var wa=String(m.phone||'').replace(/\D/g,'');
  return '<div class="card" style="margin-bottom:12px"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">'
    +'<div><strong style="font-size:16px">'+esc(m.title||('Reunião com '+(m.name||'lead')))+'</strong>'
    +'<div class="muted" style="margin-top:4px">📅 '+esc(m.whenLabel||fmtDate(m.startsAt))+' · '+esc(m.name||'Lead')
    +(m.channel?' · '+esc(channelLabel(m.channel)):'')+' · '+(m.origin==='ia'?'agendada pela IA':'manual')+'</div>'
    +(m.phone?'<div class="muted">📱 '+esc(m.phone)+'</div>':'')+(m.email?'<div class="muted">✉ '+esc(m.email)+'</div>':'')
    +(m.conflictWith?'<div style="color:#b45309;font-weight:700;margin-top:4px">⚠ Conflita com outra reunião neste horário.</div>':'')
    +'</div><div>'+meetingBadge(m.status)+'</div></div>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">'
    +(m.meetingLink?'<a class="btn small" style="text-decoration:none" target="_blank" rel="noopener" href="'+esc(m.meetingLink)+'">▶ Participar</a>':'')
    +'<a class="btn ghost small" style="text-decoration:none" target="_blank" rel="noopener" href="'+esc(m.googleCalendarUrl||'#')+'">Adicionar ao Google Agenda</a>'
    +'<a class="btn ghost small" style="text-decoration:none" href="'+esc(scoped('/api/meetings/'+m.id+'/ics'))+'">Baixar .ics</a>'
    +(wa?'<a class="btn ghost small" style="text-decoration:none" target="_blank" rel="noopener" href="https://wa.me/'+(wa.length<=11?'55'+wa:wa)+'">WhatsApp do lead</a>':'')
    +'<button class="btn ghost small" onclick="meetingAction(\\''+m.id+'\\',\\\'remarcar\\')">Remarcar</button>'
    +(m.status==='agendada'||m.status==='confirmada'
      ?'<button class="btn ghost small" onclick="meetingAction(\\''+m.id+'\\',\\\'realizada\\')">Realizada</button>'
       +'<button class="btn ghost small" onclick="meetingAction(\\''+m.id+'\\',\\\'faltou\\')">Faltou</button>'
       +'<button class="btn danger small" onclick="meetingAction(\\''+m.id+'\\',\\\'cancelada\\')">Cancelar</button>':'')
    +'</div></div>';
}
async function viewMeetings(el){
  var d=await api(scoped('/api/meetings'));
  state.meetings=d.meetings;state.meetingLeads=d.leads||[];
  var nowMs=Date.now();
  var list=d.meetings.filter(function(m){
    if(meetingState.filter==='proximas')return ['agendada','confirmada'].indexOf(m.status)>=0&&new Date(m.endsAt||m.startsAt).getTime()>=nowMs-3600e3;
    if(meetingState.filter==='todas')return true;
    return m.status===meetingState.filter;
  });
  var base=meetingState.month?new Date(meetingState.month+'T12:00:00'):new Date();
  var y=base.getFullYear(),mo=base.getMonth();
  var first=new Date(y,mo,1),startDay=first.getDay(),days=new Date(y,mo+1,0).getDate();
  var cells='';
  for(var i=0;i<startDay;i++)cells+='<div></div>';
  for(var day=1;day<=days;day++){
    var key=y+'-'+String(mo+1).padStart(2,'0')+'-'+String(day).padStart(2,'0');
    var dayMeetings=d.meetings.filter(function(m){
      return new Date(m.startsAt).toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'})===key&&m.status!=='cancelada';});
    cells+='<div style="min-height:74px;border:1px solid var(--border,#e2e8f0);border-radius:10px;padding:6px;background:var(--surface,#fff)">'
      +'<strong style="font-size:12px">'+day+'</strong>'
      +dayMeetings.slice(0,3).map(function(m){
        return '<div style="font-size:11px;margin-top:4px;background:var(--surface-2,#eef1f5);border-radius:6px;padding:3px 5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="'+esc(m.title||m.name||'')+'">'
          +new Date(m.startsAt).toLocaleTimeString('pt-BR',{timeZone:'America/Sao_Paulo',hour:'2-digit',minute:'2-digit'})+' '+esc(m.name||'Lead')+'</div>';}).join('')
      +(dayMeetings.length>3?'<div class="muted" style="font-size:11px">+'+(dayMeetings.length-3)+'</div>':'')+'</div>';
  }
  var monthName=base.toLocaleDateString('pt-BR',{month:'long',year:'numeric'});
  el.innerHTML='<h1>Reuniões <span class="grad">agendadas</span> '+infoBtn('reunioes')+'</h1>'
    +'<p class="subtitle">Reuniões marcadas pelo agente de IA e manualmente, com link para participar. '
    +(d.calendarConfigured?'Calendário externo configurado para consulta/link.':'Configure o link em Integrações → Calendário para o agente enviar ao lead.')
    +' Para cair no seu Google Agenda, use o botão em cada reunião ou baixe o .ics.</p>'
    +'<div class="card" style="margin-bottom:16px"><h2>Nova reunião manual</h2>'
    +'<div class="row"><div><label>Lead (opcional)</label><select id="meetLead" onchange="fillMeetingLead(this.value)"><option value="">— sem lead —</option>'
    +state.meetingLeads.map(function(l){return '<option value="'+l.id+'">'+esc(l.nome||l.whatsapp||l.email||'Lead')+'</option>'}).join('')+'</select></div>'
    +'<div><label>Nome</label><input id="meetName" placeholder="Nome do lead"></div></div>'
    +'<div class="row"><div><label>WhatsApp</label><input id="meetPhone" placeholder="DDD + número"></div>'
    +'<div><label>E-mail</label><input id="meetEmail" type="email"></div></div>'
    +'<div class="row"><div><label>Data e hora</label><input id="meetWhen" type="datetime-local"></div>'
    +'<div><label>Duração (min)</label><input id="meetDuration" type="number" value="30" min="5" max="480"></div>'
    +'<div><label>Link da reunião</label><input id="meetLink" placeholder="Meet, Zoom ou Calendly" value="'+esc(d.calendarLink||'')+'"></div></div>'
    +'<button class="btn" onclick="createMeeting()">Agendar reunião</button></div>'
    +'<div class="card" style="margin-bottom:16px"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">'
    +'<h2 style="margin:0;text-transform:capitalize">'+esc(monthName)+'</h2><div style="display:flex;gap:8px">'
    +'<button class="btn ghost small" onclick="shiftMeetingMonth(-1)">← Mês anterior</button>'
    +'<button class="btn ghost small" onclick="shiftMeetingMonth(1)">Próximo mês →</button></div></div>'
    +'<div style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px;margin-top:12px">'
    +['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'].map(function(x){return '<div class="muted" style="font-size:12px;font-weight:700;text-align:center">'+x+'</div>'}).join('')
    +cells+'</div></div>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">'
    +[['proximas','Próximas'],['todas','Todas'],['agendada','Agendadas'],['cancelada','Canceladas'],['realizada','Realizadas'],['faltou','Faltou']]
      .map(function(f){return '<button class="btn '+(meetingState.filter===f[0]?'':'ghost')+' small" onclick="meetingState.filter=\\''+f[0]+'\\';render()">'+f[1]+'</button>'}).join('')
    +'</div>'
    +(list.length?list.map(meetingCard).join('')
      :'<div class="card"><div class="empty"><div class="big">📅</div><h2>Nenhuma reunião aqui</h2>'
       +'<p>Quando o agente confirmar um horário na conversa, a reunião aparece nesta tela e você recebe um alerta.</p></div></div>');
}
function shiftMeetingMonth(delta){
  var base=meetingState.month?new Date(meetingState.month+'T12:00:00'):new Date();
  base.setMonth(base.getMonth()+delta);
  meetingState.month=base.getFullYear()+'-'+String(base.getMonth()+1).padStart(2,'0')+'-01';
  render();
}
function fillMeetingLead(id){
  var l=(state.meetingLeads||[]).find(function(x){return x.id===id});if(!l)return;
  document.getElementById('meetName').value=l.nome||'';
  document.getElementById('meetPhone').value=l.whatsapp||'';
  document.getElementById('meetEmail').value=l.email||'';
}
async function createMeeting(){
  var when=document.getElementById('meetWhen').value;
  if(!when){toast('Informe data e hora da reunião.');return}
  try{
    var r=await api(scoped('/api/meetings'),{method:'POST',body:JSON.stringify({
      leadId:document.getElementById('meetLead').value||undefined,
      name:document.getElementById('meetName').value,phone:document.getElementById('meetPhone').value,
      email:document.getElementById('meetEmail').value,startsAt:when,
      durationMinutes:Number(document.getElementById('meetDuration').value)||30,
      meetingLink:document.getElementById('meetLink').value})});
    toast(r.duplicated?'Essa reunião já existia, não dupliquei.':(r.conflict?'Reunião criada, mas conflita com outra no horário.':'Reunião agendada.'));
    render();
  }catch(e){toast(e.message)}
}
async function meetingAction(id,action){
  try{
    if(action==='remarcar'){
      var m=(state.meetings||[]).find(function(x){return x.id===id});
      var current=m?new Date(m.startsAt).toLocaleString('sv-SE',{timeZone:'America/Sao_Paulo'}).slice(0,16).replace(' ','T'):'';
      var when=prompt('Nova data e hora (AAAA-MM-DDTHH:MM):',current);
      if(!when)return;
      await api(scoped('/api/meetings/'+id),{method:'PUT',body:JSON.stringify({startsAt:when,status:'agendada'})});
      toast('Reunião remarcada.');
    }else{
      if(action==='cancelada'&&!confirm('Cancelar esta reunião?'))return;
      await api(scoped('/api/meetings/'+id),{method:'PUT',body:JSON.stringify({status:action})});
      toast('Reunião atualizada: '+meetingStatusLabel(action)+'.');
    }
    render();
  }catch(e){toast(e.message)}
}
function leadMeetingsHtml(meetings){
  if(!meetings||!meetings.length)return '<h3 style="margin:20px 0 8px">Reuniões agendadas</h3><p class="muted">Nenhuma reunião registrada para este lead.</p>';
  return '<h3 style="margin:20px 0 8px">Reuniões agendadas</h3>'+meetings.map(function(m){
    return '<div style="border:1px solid var(--border,#e2e8f0);border-radius:12px;padding:12px;margin-bottom:10px">'
      +'<strong>'+esc(m.title||('Reunião com '+(m.name||'lead')))+'</strong> '+meetingBadge(m.status)
      +'<div class="muted" style="margin:4px 0">📅 '+esc(m.whenLabel||fmtDate(m.startsAt))+' · '+(m.origin==='ia'?'agendada pela IA':'manual')+'</div>'
      +'<div style="display:flex;gap:8px;flex-wrap:wrap">'
      +(m.meetingLink?'<a class="btn small" style="text-decoration:none" target="_blank" rel="noopener" href="'+esc(m.meetingLink)+'">▶ Participar</a>':'')
      +'<a class="btn ghost small" style="text-decoration:none" target="_blank" rel="noopener" href="'+esc(m.googleCalendarUrl||'#')+'">Google Agenda</a>'
      +'<a class="btn ghost small" style="text-decoration:none" href="'+esc(scoped('/api/meetings/'+m.id+'/ics'))+'">Baixar .ics</a>'
      +'</div></div>';}).join('');
}

async function viewLeads(el){
  var d=await api(scoped('/api/leads'));
  state.leads=d.leads;
  var cap=await api(scoped('/api/capabilities')).catch(function(){return{capabilities:{whatsappConfigured:false}}});
  state.waConfigured=cap.capabilities.whatsappConfigured;
  var html='<h1>Leads <span class="grad">capturados</span> '+infoBtn('leads')+'</h1>'
    +'<p class="subtitle">Arraste os cards entre as colunas conforme o atendimento avança. Clique num card para ver tudo que o lead deixou e o histórico da conversa.</p>';
  if(!d.leads.length){
    html+='<div class="card"><div class="empty"><div class="big">◎</div><h2>Nenhum lead ainda</h2>'
      +'<p>Quando alguém conversar no WhatsApp, Instagram ou Messenger, ou um fluxo coletar dados, o lead aparece aqui.</p></div></div>';
    el.innerHTML=html;return;
  }
  html+='<div style="display:flex;gap:14px;overflow-x:auto;padding:6px 2px 18px;align-items:flex-start">';
  LEAD_STAGES.forEach(function(st){
    var cards=d.leads.filter(function(l){return (l.stage||'novo')===st[0]});
    html+='<div data-stage="'+st[0]+'" ondragover="event.preventDefault();this.style.outline=\\'2px dashed '+st[2]+'\\'" '
      +'ondragleave="this.style.outline=\\'\\'" ondrop="dropLead(event,\\''+st[0]+'\\')" '
      +'style="flex:0 0 270px;background:var(--surface-2,#eef1f5);border-radius:14px;padding:12px;min-height:220px">'
      +'<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">'
      +'<strong style="color:'+st[2]+'">'+st[1]+'</strong>'
      +'<span class="badge neutral">'+cards.length+'</span></div>';
    cards.forEach(function(l){
      html+='<div draggable="true" ondragstart="event.dataTransfer.setData(\\'text/plain\\',\\''+l.id+'\\')" '
        +'onclick="openLead(\\''+l.id+'\\')" '
        +'style="background:var(--surface,#fff);border:1px solid var(--border,#e2e8f0);border-radius:12px;padding:12px;margin-bottom:10px;cursor:grab;box-shadow:0 1px 3px rgba(15,23,42,.08)">'
        +'<div style="font-weight:800;margin-bottom:4px">'+esc(l.nome||l.username||'Sem nome')+'</div>'
        +'<div style="font-size:12.5px;margin-bottom:6px"><span class="tag">'+esc(channelLabel(l.channel))+'</span>'
        +(l.optOut?' <span class="badge off">Opt-out</span>':'')+'</div>'
        +(l.interesse?'<div class="muted" style="font-size:13px;line-height:1.45">'+esc(String(l.interesse).slice(0,90))+'</div>':'')
        +(l.whatsapp?'<div style="font-size:13px;margin-top:6px">📱 '+esc(l.whatsapp)+'</div>':'')
        +(l.email?'<div style="font-size:13px">✉ '+esc(l.email)+'</div>':'')
        +'<div style="margin-top:6px">'+(l.tags||[]).map(function(t){return '<span class="tag">'+esc(t)+'</span>'}).join('')+'</div>'
        +'<div class="muted" style="font-size:11.5px;margin-top:8px">'+fmtDate(l.createdAt)+'</div>'
        +'</div>';
    });
    if(!cards.length)html+='<div class="muted" style="font-size:13px;text-align:center;padding:18px 0">Solte cards aqui</div>';
    html+='</div>';
  });
  html+='</div><div id="leadModal"></div>';
  el.innerHTML=html;
}
async function dropLead(ev,stage){
  ev.preventDefault();
  var id=ev.dataTransfer.getData('text/plain');
  if(!id)return;
  try{await api(scoped('/api/leads/'+id),{method:'PUT',body:JSON.stringify({stage:stage})});
    toast('Lead movido.');render();}catch(e){toast(e.message)}
}
function openLead(id){
  var l=(state.leads||[]).find(function(x){return x.id===id});
  if(!l)return;
  var data=Object.assign({},(l.conversation&&l.conversation.data)||{},l.data||{});
  var rows=[['Nome',l.nome],['Usuário',l.username],['Rede de origem',channelLabel(l.channel)],
    ['WhatsApp',l.whatsapp],['E-mail',l.email],['Interesse',l.interesse],
    ['Campanha',l.campaignName],['Origem',l.origin||l.campaignName||channelLabel(l.channel)],
    ['Consentimento',l.optOut
      ?'Opt-out — pediu para parar'+(l.optOutAt?' em '+fmtDate(l.optOutAt):'')+' (disparos bloqueados)'
      :'Conversa iniciada pelo contato'],
    ['Tags',(l.tags||[]).join(', ')],
    ['Chegou em',fmtDate(l.createdAt)],['Atualizado em',fmtDate(l.updatedAt)]];
  Object.keys(data).forEach(function(k){
    if(!rows.some(function(r){return r[0].toLowerCase()===k.toLowerCase()}))rows.push([k,data[k]]);
  });
  var msgs=(l.conversation&&l.conversation.messages)||[];
  var html='<div onclick="if(event.target===this)closeLead()" style="position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:60;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:24px 12px">'
    +'<div class="card" style="max-width:640px;width:100%;margin:0">'
    +'<div style="display:flex;justify-content:space-between;align-items:start;gap:12px">'
    +'<div><h2 style="margin:0 0 4px">'+esc(l.nome||l.username||'Lead')+'</h2>'
    +'<span class="tag">'+esc(channelLabel(l.channel))+'</span></div>'
    +'<button class="btn ghost small" onclick="closeLead()">✕ Fechar</button></div>'
    +'<div style="margin:16px 0"><label>Etapa no funil</label><select id="leadStage" onchange="moveLead(\\''+l.id+'\\',this.value)">'
    +LEAD_STAGES.map(function(st){return '<option value="'+st[0]+'"'+((l.stage||'novo')===st[0]?' selected':'')+'>'+st[1]+'</option>'}).join('')
    +'</select></div>'
    +'<table>'+rows.filter(function(r){return r[1]}).map(function(r){
      return '<tr><th style="text-align:left;width:170px;vertical-align:top">'+esc(r[0])+'</th><td>'+esc(r[1])+'</td></tr>'}).join('')+'</table>'
    +leadMeetingsHtml(l.meetings)
    +'<label style="margin-top:14px">Anotações do comercial</label>'
    +'<textarea id="leadNotes" rows="3" placeholder="Ex.: pediu retorno na sexta, orçamento enviado...">'+esc(l.notes||'')+'</textarea>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn small" onclick="saveLeadNotes(\\''+l.id+'\\')">Salvar anotações</button>'
    +(l.whatsapp?'<button class="btn ghost small" data-lead-id="'+l.id+'" data-lead-name="'+esc(l.nome||'')+'" onclick="sendLeadWhatsapp(this,'+(state.waConfigured?'true':'false')+')">Enviar WhatsApp</button>':'')
    +'<button class="btn danger small" onclick="deleteLead(\\''+l.id+'\\')">Excluir lead e conversa</button></div>'
    +(msgs.length?'<h3 style="margin:20px 0 8px">Histórico da conversa</h3><div style="display:flex;flex-direction:column;gap:8px;max-height:320px;overflow:auto">'
      +msgs.map(function(m){return '<div style="align-self:'+(m.from==='user'?'flex-start':'flex-end')
        +';max-width:85%;background:'+(m.from==='user'?'var(--surface-2,#eef1f5)':'#dcfce7')
        +';color:#14213d;border-radius:12px;padding:9px 12px;font-size:13.5px;line-height:1.45">'
        +esc(m.text)+'<div style="font-size:11px;opacity:.65;margin-top:4px">'+fmtDate(m.at)+'</div></div>'}).join('')
      +'</div>':'')
    +'</div></div>';
  document.getElementById('leadModal').innerHTML=html;
}
function closeLead(){var m=document.getElementById('leadModal');if(m)m.innerHTML=''}
async function moveLead(id,stage){
  try{await api(scoped('/api/leads/'+id),{method:'PUT',body:JSON.stringify({stage:stage})});
    toast('Etapa atualizada.');closeLead();render();}catch(e){toast(e.message)}
}
async function saveLeadNotes(id){
  try{await api(scoped('/api/leads/'+id),{method:'PUT',body:JSON.stringify({notes:document.getElementById('leadNotes').value})});
    toast('Anotações salvas.');}catch(e){toast(e.message)}
}
async function deleteLead(id){
  if(!confirm('Excluir este lead e os dados vinculados (contato e conversa dessa pessoa)? Isso atende a um pedido de exclusão e não tem volta.'))return;
  try{await api(scoped('/api/leads/'+id),{method:'DELETE'});closeLead();toast('Lead e conversa excluídos.');render()}
  catch(e){toast(e.message)}
}
async function sendLeadWhatsapp(btn,configured){
  if(!configured){
    toast('Conecte o WhatsApp em Integrações para enviar mensagens aos leads.');
    go('integrations');return;
  }
  var first=(btn.dataset.leadName||'').split(' ')[0];
  var message=prompt('Mensagem de WhatsApp para este lead (texto livre só dentro da janela de 24h):',
    'Olá'+(first?', '+first:'')+'! Aqui é da '+state.me.workspace.name+', continuando nossa conversa do Instagram.');
  if(!message)return;
  try{
    await api(scoped('/api/leads/'+btn.dataset.leadId+'/whatsapp'),{method:'POST',body:JSON.stringify({message:message})});
    toast('Mensagem enviada no WhatsApp do lead.');
  }catch(e){toast(e.message)}
}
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
    +'<p class="subtitle">Conecte o Instagram '+(isAdmin()?'de <strong>'+esc(s.workspace.name)+'</strong>':'da sua empresa')+' para as respostas automáticas e os posts agendados funcionarem.</p>'
    +'<div class="card" style="margin-bottom:16px"><div class="row"><div>'
    +'<h2>'+(ig.status==='connected'?'@'+esc(ig.username||ig.accountId):'Nenhuma conta conectada')+' '+infoBtn('instagram')+'</h2>'
    +'<p class="muted" style="margin:0;line-height:1.6">'
    +(ig.status==='connected'
      ? 'Conta conectada em '+fmtDate(ig.connectedAt)+'. Tudo pronto para responder e publicar por ela.'
      : 'Ainda sem conexão. Conecte para as automações responderem e os agendamentos publicarem de verdade.')
    +'</p></div><div style="flex:0 0 auto">'
    +(ig.status==='connected'?'<span class="badge on">● Conectado</span>':'<span class="badge off">● Desconectado</span>')
    +'</div></div>'
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:18px">'
    +(s.oauthConfigured
      ? '<a class="btn" href="'+connectHref+'">⬢ '+(ig.status==='connected'?'Conectar outra conta / reconectar':'Conectar Instagram')+'</a>'
      : '<span class="badge neutral">'+(isAdmin()?'Conexão automática aguardando configuração do app Meta no servidor':'Conexão sendo preparada pela Techne — fale com a gente')+'</span>')
    +(ig.status==='connected'&&isAdmin()?'<button class="btn ghost" onclick="resubscribeInstagram()">Reassinar webhook</button>':'')
    +(ig.status==='connected'?'<button class="btn danger" onclick="disconnectInstagram()">Desconectar</button>':'')
    +'</div>'
    +(ig.status==='connected'&&!isAdmin()
      ? '<p class="muted" style="line-height:1.6;margin:14px 0 0">Recebendo mensagens e comentários: '
        +((ig.webhookSubscription&&ig.webhookSubscription.status)==='ok'
          ? '<span class="badge on">● Ativo</span>'
          : '<span class="badge neutral">● Em preparação</span> Se algo não responder, fale com a Techne.')
        +'</p>'
      : '')
    +(ig.status==='connected'&&isAdmin()
      ? '<p class="muted" style="line-height:1.6;margin:14px 0 0">Assinatura de webhook da conta: '
        +((ig.webhookSubscription&&ig.webhookSubscription.status)==='ok'
          ? '<span class="badge on">● Ativa</span> campos '+esc(ig.webhookSubscription.fields||'')
          : '<span class="badge off">● '+(ig.webhookSubscription&&ig.webhookSubscription.status==='error'?'Com erro':'Não confirmada')+'</span> '
            +esc((ig.webhookSubscription&&ig.webhookSubscription.detail)||'Use “Reassinar webhook”.'))
        +'</p>'
      : '')
    +'<div style="margin-top:16px"><strong>Contas conectadas: '+((s.workspace.instagramAccounts||[]).length)+' de '+((s.workspace.accountLimits&&s.workspace.accountLimits.instagram)||1)+'</strong>'
    +((s.workspace.accountLimits&&s.workspace.accountLimits.instagram<3)?'<p class="muted">No plano Pro são até 3 contas de Instagram, WhatsApp e Facebook no mesmo espaço, usando a mesma IA.</p>':'')
    +((s.workspace.instagramAccounts||[]).map(function(a){return '<div style="display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin-top:8px"><span>@'+esc(a.username||a.accountId)+'</span>'+(a.primary?'<span class="badge on">principal</span>':'<button class="btn ghost small" data-account-id="'+esc(a.accountId)+'" onclick="primaryInstagram(this.dataset.accountId)">Tornar principal</button>')+(a.paused?'<span class="badge off">pausada pelo plano</span>':'')+'<button class="btn danger small" data-account-id="'+esc(a.accountId)+'" onclick="disconnectInstagramAccount(this.dataset.accountId)">Desconectar</button></div>'}).join(''))
    +'</div>'
    +'<div style="margin-top:16px"><strong>Páginas do Facebook: '+((s.workspace.facebookPages||[]).length)+' de '+((s.workspace.accountLimits&&s.workspace.accountLimits.facebook)||1)+'</strong>'
    +((s.workspace.facebookPages||[]).map(function(pg){return '<div style="display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin-top:8px"><span>'+esc(pg.name||pg.id)+'</span>'+(pg.primary?'<span class="badge on">principal</span>':'<button class="btn ghost small" data-page-id="'+esc(pg.id)+'" onclick="primaryFacebook(this.dataset.pageId)">Tornar principal</button>')+(pg.paused?'<span class="badge off">pausada pelo plano</span>':'')+'<button class="btn danger small" data-page-id="'+esc(pg.id)+'" onclick="disconnectFacebook(this.dataset.pageId)">Desconectar</button></div>'}).join(''))
    +'</div>'
    +((ig.availableAccounts&&ig.availableAccounts.length)
      ? '<p class="muted" style="line-height:1.6;margin:14px 0 0">Outras contas autorizadas:</p>'
        +ig.availableAccounts.map(function(a){
          return '<div style="display:flex;gap:10px;align-items:center;margin-top:8px"><span>@'+esc(a.username||a.id)+'</span>'
            +'<button class="btn ghost small" data-account-id="'+esc(a.id)+'" onclick="selectInstagramAccount(this.dataset.accountId)">Usar esta conta</button></div>'}).join('')
      : '')
    +'</div>'
    +(isAdmin()?'':'<div class="card"><h2>Precisa de ajuda?</h2><p class="muted" style="line-height:1.6;margin:0">Se a conexão não concluir ou algo não responder, fale com a Techne que a gente resolve com você. Você não precisa configurar nada técnico por aqui.</p></div>')
    +(isAdmin()?'<div class="row"><div class="card"><h2>Conexão manual (contingência) '+infoBtn('instagram-manual')+'</h2>'
    +'<label>ID da conta do Instagram</label><input id="igAccountId" placeholder="ex.: 17841400008460056">'
    +'<label>Usuário (@)</label><input id="igUsername" placeholder="ex.: techne.digital">'
    +'<label>Token de acesso</label><input id="igToken" type="password" autocomplete="off" placeholder="Cole o token aqui">'
    +'<button class="btn" onclick="connectManual()">Salvar conexão</button></div>'
    +'<div class="card"><h2>Webhook da Meta '+infoBtn('instagram-webhook')+'</h2>'
    +(s.meta?'<p class="muted" style="line-height:1.6">App Meta: <code>'+esc(s.meta.appId||'não configurado')+'</code> · Configuração de login: <code>'+esc(s.meta.configId||'não configurada')+'</code><br>Redirect URI: <code>'+esc(s.meta.redirectUri||'não configurada')+'</code></p>':'')
    +((s.metaMissingVars&&s.metaMissingVars.length)?'<p class="muted">Variáveis faltando no servidor: <span class="warn">'+esc(s.metaMissingVars.join(', '))+'</span></p>':'')
    +'<label>URL do webhook</label><p><code>'+esc(webhookUrl)+'</code></p>'
    +'<p class="muted">Verify token: '+(s.verifyTokenConfigured?'configurado no servidor (valor não exibido por segurança).':'<span class="warn">META_VERIFY_TOKEN não definido no servidor.</span>')+'</p>'
    +'</div></div>':'');
}
async function connectManual(){
  try{
    await api(scoped('/api/instagram/manual'),{method:'POST',body:JSON.stringify({
      accountId:document.getElementById('igAccountId').value,
      username:document.getElementById('igUsername').value,
      accessToken:document.getElementById('igToken').value})});
    toast('Pronto! Instagram conectado.');render();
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
    toast('Conta selecionada. Agora é ela que responde e publica.');render();
  }catch(e){toast(e.message)}
}
async function primaryInstagram(accountId){try{await api(scoped('/api/instagram/primary'),{method:'POST',body:JSON.stringify({accountId:accountId})});toast('Conta principal atualizada.');render()}catch(e){toast(e.message)}}
async function disconnectInstagramAccount(accountId){if(!confirm('Desconectar esta conta do Instagram?'))return;try{await api(scoped('/api/instagram/'+encodeURIComponent(accountId)),{method:'DELETE'});toast('Conta desconectada.');render()}catch(e){toast(e.message)}}
async function primaryFacebook(pageId){try{await api(scoped('/api/instagram/facebook-primary'),{method:'POST',body:JSON.stringify({pageId:pageId})});toast('Página principal atualizada.');render()}catch(e){toast(e.message)}}
async function disconnectFacebook(pageId){if(!confirm('Desconectar esta Página do Facebook?'))return;try{await api(scoped('/api/instagram/facebook/'+encodeURIComponent(pageId)),{method:'DELETE'});toast('Página desconectada.');render()}catch(e){toast(e.message)}}
async function disconnectInstagram(){
  if(confirm('Desconectar o Instagram? As respostas automáticas e os posts agendados param de sair.')){
    await api(scoped('/api/instagram'),{method:'DELETE'});toast('Instagram desconectado.');render();
  }
}
function intStatus(ok,label){
  return '<span class="badge '+(ok?'on':'neutral')+'">● '+(ok?(label||'Configurado'):'Não configurado')+'</span>';
}

var SCHEDULE_LABELS={reel:'Reel',post:'Post (imagem)',carrossel:'Carrossel (2 a 10 imagens)'};
var SCHEDULE_STATUS={agendado:['Agendado','neutral'],publicando:['Publicando…','neutral'],
  publicado:['Publicado','on'],erro:['Erro','off'],cancelado:['Cancelado','off']};
function toLocalInput(iso){
  var d=new Date(iso);if(isNaN(d))return'';
  var pad=function(n){return String(n).padStart(2,'0')};
  return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes());
}
function igIcon(path){
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" '
    +'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+path+'</svg>';
}
function igPreview(sch){
  var user=(state.igUsername||'').replace(/^@/,'')
    || String(state.me.workspace.name||'suaempresa').toLowerCase().replace(/[^a-z0-9._]/g,'');
  var typeLabel=sch.type==='reel'?'Reel':(sch.type==='carrossel'?'Carrossel':'Post');
  var slides=(sch.type==='carrossel'&&Array.isArray(sch.mediaUrls))
    ?sch.mediaUrls.filter(function(u){return String(u||'').trim()})
    :(sch.mediaUrl?[sch.mediaUrl]:[]);
  var url=String(sch.mediaCleanedAt&&sch.thumbUrl?sch.thumbUrl:(slides[0]||sch.mediaUrl||'')).trim();
  var media;
  if(!url){
    media='<div class="ig-placeholder" style="display:grid">Envie o arquivo ao lado<br>ou cole o link para ver a prévia aqui.</div>';
  }else if(sch.type==='reel'&&!(sch.mediaCleanedAt&&sch.thumbUrl)){
    media='<video src="'+esc(url)+'"'+(sch.coverUrl?' poster="'+esc(sch.coverUrl)+'"':'')
      +' controls playsinline preload="metadata" '
      +'onerror="this.style.display=\\'none\\';this.nextElementSibling.style.display=\\'grid\\'"></video>'
      +'<div class="ig-placeholder">Não conseguimos carregar esse vídeo.<br>Confira se o arquivo ou link é MP4 ou MOV e está público.</div>';
  }else{
    media='<img src="'+esc(url)+'" alt="Prévia da mídia do post" '
      +'onerror="this.style.display=\\'none\\';this.nextElementSibling.style.display=\\'grid\\'">'
      +'<div class="ig-placeholder">Não conseguimos carregar essa imagem.<br>Confira se o link está público.</div>';
  }
  var when=sch.scheduledAt?fmtDate(sch.scheduledAt):'';
  var curWs=(state.me.workspaces||[]).find(function(w){return w.id===state.workspaceId})||state.me.workspace||{};
  var pic=state.igProfilePictureUrl||(curWs.instagram&&curWs.instagram.profilePictureUrl)||'';
  var avatar='<div class="ig-avatar" style="position:relative;overflow:hidden">'+esc(initials(user.replace(/[._]/g,' ')))
    +(pic?'<img src="'+esc(pic)+'" alt="Foto do perfil conectado" onerror="this.remove()" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover">':'')
    +'</div>';
  return '<div class="ig-preview">'
    +'<div class="ig-head">'+avatar
    +'<div><div class="ig-user">'+esc(user)+'</div>'
    +'<div class="ig-sub">'+(sch.type==='reel'?'Vídeo · Reel':'Publicação do feed')+'</div></div>'
    +'<span class="badge neutral ig-type">'+typeLabel+'</span></div>'
    +'<div class="ig-media'+(sch.type==='reel'?' reel':'')+'">'+media
    +(sch.type==='carrossel'&&slides.length>1
      ?'<span class="ig-count">1/'+slides.length+'</span><span class="ig-dots">'
        +slides.map(function(_,i){return '<span'+(i===0?' class="on"':'')+'></span>'}).join('')+'</span>'
      :'')
    +'</div>'
    +'<div class="ig-actions">'
    +igIcon('<path d="M12 20.7C6.4 17 3 13.6 3 9.9 3 7.2 5 5 7.6 5c1.7 0 3.4.9 4.4 2.4C13 5.9 14.7 5 16.4 5 19 5 21 7.2 21 9.9c0 3.7-3.4 7.1-9 10.8z"/>')
    +igIcon('<path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-3-.4-4.2-1.1L3 20l1.1-5.3A8.5 8.5 0 1 1 21 11.5z"/>')
    +igIcon('<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>')
    +'<span class="spacer"></span>'
    +igIcon('<path d="M6 3h12v18l-6-4.5L6 21z"/>')
    +'</div>'
    +'<div class="ig-caption"><b>'+esc(user)+'</b> '+esc(richStrip(sch.caption||'')||'Sua legenda aparece aqui…')+'</div>'
    +(when?'<div class="ig-when">Programado para '+esc(when)+'</div>':'')
    +'</div>';
}
function uploadAccept(type){
  return type==='reel'?'video/mp4,video/quicktime,.mp4,.mov':'image/jpeg,image/png,.jpg,.jpeg,.png';
}
function uploadHint(type){
  if(type==='reel')return 'Vídeo do Reel em MP4 ou MOV, até 100 MB. Ao terminar o envio, a prévia atualiza sozinha.';
  if(type==='carrossel')return 'Imagens do carrossel em JPG ou PNG (de 2 a 10). Selecione várias de uma vez; a ordem de seleção é a ordem dos slides.';
  return 'Imagem do post em JPG ou PNG, até 100 MB. Ao terminar o envio, a prévia atualiza sozinha.';
}
function formatFileSize(bytes){
  if(bytes>=1024*1024)return (bytes/1024/1024).toFixed(1).replace('.',',')+' MB';
  return Math.max(1,Math.round(bytes/1024))+' KB';
}
function setUploadStatus(msg,cls,elId){
  var el=document.getElementById(elId||'schUploadStatus');
  if(el){el.textContent=msg||'';el.className='upload-status'+(cls?' '+cls:'')}
}
function slideUrlsFromEditor(){
  var box=document.getElementById('schSlides');
  if(!box)return [];
  return box.value.split('\\n').map(function(u){return u.trim()}).filter(Boolean);
}
function setSlideUrls(urls){
  var box=document.getElementById('schSlides');
  if(box)box.value=urls.join('\\n');
  renderSlideThumbs();updateSchedulePreview();
}
function renderSlideThumbs(){
  var wrap=document.getElementById('schSlideThumbs');if(!wrap)return;
  var urls=slideUrlsFromEditor();
  var count=document.getElementById('schSlideCount');
  if(count)count.textContent=urls.length
    ?urls.length+' slide(s) — o carrossel aceita de 2 a 10.'
    :'Nenhum slide ainda — envie de 2 a 10 imagens.';
  wrap.innerHTML=urls.map(function(u,i){
    return '<div class="sch-slide"><img src="'+esc(u)+'" alt="Slide '+(i+1)+'">'
      +'<div class="sch-slide-bar"><b>'+(i+1)+'</b>'
      +'<button type="button" title="Mover para antes" onclick="moveSlide('+i+',-1)">←</button>'
      +'<button type="button" title="Mover para depois" onclick="moveSlide('+i+',1)">→</button>'
      +'<button type="button" title="Tirar este slide" onclick="removeSlide('+i+')">✕</button>'
      +'</div></div>';
  }).join('');
}
function removeSlide(i){var urls=slideUrlsFromEditor();urls.splice(i,1);setSlideUrls(urls)}
function moveSlide(i,dir){
  var urls=slideUrlsFromEditor();var j=i+dir;
  if(j<0||j>=urls.length)return;
  var tmp=urls[i];urls[i]=urls[j];urls[j]=tmp;setSlideUrls(urls);
}
async function uploadCarouselMedia(input){
  var files=Array.prototype.slice.call(input.files||[]);
  if(!files.length||state.uploadingMedia)return;
  var urls=slideUrlsFromEditor();
  if(urls.length+files.length>10){
    setUploadStatus('O carrossel aceita no máximo 10 slides. Você já tem '+urls.length
      +' e selecionou '+files.length+'. Selecione menos imagens.','err','schCarouselStatus');
    input.value='';return;
  }
  state.uploadingMedia=true;
  var saveBtn=document.getElementById('schSaveBtn');if(saveBtn)saveBtn.disabled=true;
  input.disabled=true;
  try{
    for(var i=0;i<files.length;i++){
      var file=files[i];
      var name=String(file.name||'').toLowerCase();
      if(!(name.endsWith('.jpg')||name.endsWith('.jpeg')||name.endsWith('.png'))){
        throw new Error('Para o carrossel, escolha imagens JPG ou PNG. O arquivo '+file.name+' não é imagem.');
      }
      if(file.size>100*1024*1024)throw new Error('Arquivo grande demais ('+formatFileSize(file.size)+'). O limite é 100 MB.');
      setUploadStatus('Enviando slide '+(i+1)+' de '+files.length+': '+file.name+'…','','schCarouselStatus');
      var res=await fetch(scoped('/api/media/upload?expect=image'),{method:'POST',
        headers:{'Content-Type':file.type||'application/octet-stream'},body:file});
      var data={};try{data=await res.json()}catch(e){}
      if(res.status===401){showLogin();throw new Error('Sua sessão expirou. Entre de novo para continuar.')}
      if(!res.ok||!data.url)throw new Error(data.error||'Não conseguimos enviar '+file.name+'. Tente de novo.');
      urls.push(data.url);setSlideUrls(urls);
      if(data.thumbUrl&&state.editingSchedule&&urls.length===1)state.editingSchedule.thumbUrl=data.thumbUrl;
      setUploadStatus('Slide '+(i+1)+' otimizado: '+formatFileSize(data.originalSize||file.size)
        +' → '+formatFileSize(data.size||file.size)+' ✓','','schCarouselStatus');
    }
    setUploadStatus(files.length+' imagem(ns) enviada(s) ✓ Confira a ordem dos slides e salve o agendamento.','ok','schCarouselStatus');
    toast('Slides enviados. Confira a ordem e salve o agendamento.');
  }catch(e){
    setUploadStatus(e.message,'err','schCarouselStatus');toast(e.message);
  }finally{
    state.uploadingMedia=false;input.disabled=false;input.value='';
    if(saveBtn)saveBtn.disabled=false;
  }
}
function uploadScheduleMedia(input,target){
  var file=input.files&&input.files[0];if(!file||state.uploadingMedia)return;
  var type=document.getElementById('schType').value;
  var expect=target==='cover'?'image':(type==='reel'?'video':'image');
  var statusId=target==='cover'?'schCoverStatus':'schUploadStatus';
  var name=String(file.name||'').toLowerCase();
  var okExt=expect==='video'
    ?(name.endsWith('.mp4')||name.endsWith('.mov'))
    :(name.endsWith('.jpg')||name.endsWith('.jpeg')||name.endsWith('.png'));
  if(!okExt){
    setUploadStatus(expect==='video'
      ?'Para Reel, escolha um vídeo MP4 ou MOV.'
      :'Para post, escolha uma imagem JPG ou PNG.','err',statusId);
    input.value='';return;
  }
  if(file.size>100*1024*1024){
    setUploadStatus('Arquivo grande demais ('+formatFileSize(file.size)+'). O limite é 100 MB.','err',statusId);
    input.value='';return;
  }
  state.uploadingMedia=true;
  var saveBtn=document.getElementById('schSaveBtn');if(saveBtn)saveBtn.disabled=true;
  input.disabled=true;
  var bar=document.getElementById('schUploadBar');
  var fill=document.getElementById('schUploadBarFill');
  if(bar)bar.style.display='block';
  if(fill)fill.style.width='0%';
  setUploadStatus('Enviando '+file.name+' ('+formatFileSize(file.size)+')… 0%','',statusId);
  function finish(){
    state.uploadingMedia=false;input.disabled=false;
    if(saveBtn)saveBtn.disabled=false;
    input.value='';
  }
  var xhr=new XMLHttpRequest();
  xhr.open('POST',scoped('/api/media/upload?expect='+expect));
  xhr.setRequestHeader('Content-Type',file.type||'application/octet-stream');
  xhr.upload.onprogress=function(ev){
    if(ev.lengthComputable){
      var pct=Math.round(ev.loaded/ev.total*100);
      if(fill)fill.style.width=pct+'%';
      setUploadStatus('Enviando '+file.name+'… '+pct+'%','',statusId);
    }
  };
  xhr.onload=function(){
    var data={};try{data=JSON.parse(xhr.responseText||'{}')}catch(e){}
    finish();
    if(xhr.status>=200&&xhr.status<300&&data.url){
      var mediaInput=document.getElementById(target==='cover'?'schCover':'schMedia');
      if(mediaInput)mediaInput.value=data.url;
      if(state.editingSchedule){
        if(target==='cover'){state.editingSchedule.coverUrl=data.url;
          if(data.thumbUrl)state.editingSchedule.thumbUrl=data.thumbUrl;}
        else{state.editingSchedule.mediaUrl=data.url;
          if(data.thumbUrl)state.editingSchedule.thumbUrl=data.thumbUrl;}
      }
      if(fill)fill.style.width='100%';
      setUploadStatus('Arquivo enviado e otimizado ✓ '+file.name+': '
        +formatFileSize(data.originalSize||file.size)+' → '+formatFileSize(data.size||file.size)
        +'. Confira a prévia e salve o agendamento.','ok',statusId);
      updateSchedulePreview();
      toast(target==='cover'?'Capa enviada. Confira a prévia e salve o agendamento.':'Arquivo enviado. Confira a prévia e salve o agendamento.');
    }else{
      if(bar)bar.style.display='none';
      if(xhr.status===401)showLogin();
      var msg=data.error||'Não conseguimos enviar o arquivo. Tente de novo.';
      setUploadStatus(msg,'err',statusId);toast(msg);
    }
  };
  xhr.onerror=xhr.onabort=function(){
    finish();
    if(bar)bar.style.display='none';
    var msg='O envio não terminou. Confira sua conexão e tente de novo.';
    setUploadStatus(msg,'err',statusId);toast(msg);
  };
  xhr.send(file);
}
function updateSchedulePreview(){
  var box=document.getElementById('schPreview');if(!box)return;
  var when=document.getElementById('schWhen').value;
  var type=document.getElementById('schType').value;
  var fileInput=document.getElementById('schFile');
  if(fileInput)fileInput.accept=uploadAccept(type);
  var hint=document.getElementById('schUploadHint');
  if(hint)hint.textContent=uploadHint(type);
  var single=document.getElementById('schSingleBox');
  if(single)single.style.display=type==='carrossel'?'none':'';
  var carousel=document.getElementById('schCarouselBox');
  if(carousel)carousel.style.display=type==='carrossel'?'':'none';
  var cover=document.getElementById('schCoverBox');
  if(cover)cover.style.display=type==='reel'?'':'none';
  if(type==='carrossel')renderSlideThumbs();
  var slides=slideUrlsFromEditor();
  var coverInput=document.getElementById('schCover');
  box.innerHTML=igPreview({
    type:type,
    mediaUrl:type==='carrossel'?(slides[0]||''):document.getElementById('schMedia').value,
    mediaUrls:slides,
    coverUrl:coverInput?coverInput.value.trim():'',
    caption:document.getElementById('schCaption').value,
    scheduledAt:when?new Date(when).toISOString():''
  });
}
function togglePreview(id){state.previewId=state.previewId===id?null:id;render()}

function fmtNum(n){if(n==null||isNaN(n))return '—';return Number(n).toLocaleString('pt-BR')}
function scheduleViews(sch){return sch.metrics&&sch.metrics.views!=null?Number(sch.metrics.views):null}
function topScheduleId(list){
  var best=null,bestViews=-1;
  list.forEach(function(sch){
    var v=scheduleViews(sch);
    if(sch.status==='publicado'&&v!=null&&v>bestViews){bestViews=v;best=sch.id}
  });
  return best;
}
function postMetricsHtml(sch,isTop){
  if(sch.status!=='publicado')return '';
  var m=sch.metrics;
  if(!m||!m.updatedAt){
    return '<div class="muted" style="font-size:12.5px;margin-top:8px">Métricas ainda não buscadas — clique em Atualizar métricas.</div>'
      +(sch.metricsError?'<div class="warn" style="font-size:12.5px;margin-top:4px;max-width:340px">'+esc(friendly(sch.metricsError))+'</div>':'');
  }
  var parts=['<span>👁 <b>'+fmtNum(m.views)+'</b> views</span>',
    '<span>❤ <b>'+fmtNum(m.likes)+'</b></span>',
    '<span>💬 <b>'+fmtNum(m.comments)+'</b></span>'];
  if(m.shares!=null)parts.push('<span>↗ <b>'+fmtNum(m.shares)+'</b> compartilhamentos</span>');
  if(m.saves!=null)parts.push('<span>🔖 <b>'+fmtNum(m.saves)+'</b> salvos</span>');
  if(m.reach!=null)parts.push('<span>Alcance <b>'+fmtNum(m.reach)+'</b></span>');
  return '<div class="post-metrics">'+parts.join('')+'</div>'
    +'<div class="muted" style="font-size:12px;margin-top:4px">métricas atualizadas em '+esc(fmtDate(m.updatedAt))
    +(m.permalink?' · <a href="'+esc(m.permalink)+'" target="_blank" rel="noopener">ver no Instagram</a>':'')+'</div>'
    +(sch.metricsError?'<div class="warn" style="font-size:12.5px;margin-top:4px;max-width:340px">'+esc(friendly(sch.metricsError))+'</div>':'');
}
function metricsSummaryHtml(list){
  var published=list.filter(function(sch){return sch.status==='publicado'});
  if(!published.length)return '';
  var withViews=published.filter(function(sch){return scheduleViews(sch)!=null});
  var total=withViews.reduce(function(acc,sch){return acc+scheduleViews(sch)},0);
  var avg=withViews.length?Math.round(total/withViews.length):null;
  var topId=topScheduleId(list);
  var top=published.filter(function(sch){return sch.id===topId})[0];
  return '<div class="metrics-summary">'
    +'<div class="card"><div class="metric">'+fmtNum(withViews.length?total:null)+'</div><div class="metric-label">👁 Views no total ('+published.length+' publicação(ões))</div></div>'
    +'<div class="card"><div class="metric">'+fmtNum(avg)+'</div><div class="metric-label">Média de views por post</div></div>'
    +'<div class="card"><div class="metric">'+(top?fmtNum(scheduleViews(top)):'—')+'</div><div class="metric-label">⭐ Mais destaque'
    +(top?': '+esc((top.caption||SCHEDULE_LABELS[top.type]||'').slice(0,60)):'')+'</div></div>'
    +'</div>';
}
async function refreshScheduleMetrics(force){
  var btn=document.getElementById('metricsBtn');
  if(btn){btn.disabled=true;btn.textContent='Atualizando métricas…'}
  try{
    var d=await api(scoped('/api/schedules/metrics/refresh'+(force?'':'?force=0')),{method:'POST',body:'{}'});
    if(force)toast(d.total?(d.refreshed+' publicação(ões) atualizadas'+(d.failed?', '+d.failed+' sem métricas':'')+'.'):'Nenhuma publicação para atualizar ainda.');
  }catch(e){if(force)toast(e.message)}
  render();
}
function sortSchedules(mode){state.scheduleSort=mode;render()}
async function viewSchedules(el){
  var d=await api(scoped('/api/schedules'));state.schedules=d.schedules;state.igUsername=d.instagramUsername||'';state.igProfilePictureUrl=d.instagramProfilePictureUrl||'';state.igAccounts=d.instagramAccounts||[];state.fbPages=d.facebookPages||[];
  if(state.editingSchedule!==null)return viewScheduleEditor(el);
  var stale=d.schedules.some(function(sch){
    return sch.status==='publicado'&&sch.mediaId&&
      (!sch.metrics||!sch.metrics.updatedAt||Date.now()-new Date(sch.metrics.updatedAt).getTime()>3600e3);
  });
  if(stale&&!state.metricsAutoTried){state.metricsAutoTried=true;refreshScheduleMetrics(false)}
  var topId=topScheduleId(d.schedules);
  var ordered=d.schedules.slice();
  if(state.scheduleSort==='views')ordered.sort(function(a,b){
    var va=scheduleViews(a),vb=scheduleViews(b);
    return (vb==null?-1:vb)-(va==null?-1:va);
  });
  var rows=ordered.map(function(sch){
    var st=SCHEDULE_STATUS[sch.status]||[sch.status,'neutral'];
    var actions='<button class="btn ghost small" onclick="togglePreview(\\''+sch.id+'\\')">'
      +(state.previewId===sch.id?'Fechar prévia':'Prévia')+'</button> ';
    if(sch.status==='agendado'||sch.status==='erro'||sch.status==='cancelado'){
      actions+='<button class="btn ghost small" onclick="editSchedule(\\''+sch.id+'\\')">Editar</button> '
        +'<button class="btn small" onclick="publishScheduleNow(\\''+sch.id+'\\')">Publicar agora</button> ';
    }
    if(sch.status==='agendado'||sch.status==='erro')
      actions+='<button class="btn ghost small" onclick="cancelSchedule(\\''+sch.id+'\\')">Cancelar</button> ';
    if(sch.status!=='publicando')
      actions+='<button class="btn danger small" onclick="deleteSchedule(\\''+sch.id+'\\')">Excluir</button>';
    var isTop=sch.id===topId;
    return '<tr'+(isTop?' class="top-post"':'')+'><td><strong>'+esc(SCHEDULE_LABELS[sch.type]||sch.type)+'</strong>'
      +(isTop?' <span class="badge star">⭐ Mais destaque</span>':'')
      +'<div class="muted" style="font-size:13px;max-width:340px">'+esc((sch.caption||'').slice(0,110))+'</div>'
      +postMetricsHtml(sch,isTop)
      +(sch.type==='carrossel'&&Array.isArray(sch.mediaUrls)&&sch.mediaUrls.length>1
        ?'<div class="muted" style="font-size:12.5px">'+sch.mediaUrls.length+' slides</div>':'')
      +(sch.type==='reel'&&(sch.coverUrl||sch.thumbOffsetSeconds!=null)
        ?'<div class="muted" style="font-size:12.5px">capa '+(sch.coverUrl?'personalizada':'no segundo '+sch.thumbOffsetSeconds)+'</div>':'')
      +'<div style="font-size:12px"><a href="'+esc(sch.mediaUrl)+'" target="_blank" rel="noopener">ver mídia</a></div></td>'
      +'<td>'+esc(fmtDate(sch.scheduledAt))
      +(sch.publishedAt?'<div class="muted" style="font-size:12.5px">publicado em '+esc(fmtDate(sch.publishedAt))+'</div>':'')+'</td>'
      +'<td><span class="badge '+st[1]+'">'+st[0]+'</span>'
      +(sch.error?'<div class="warn" style="font-size:12.5px;margin-top:6px;max-width:300px">'+esc(friendly(sch.error))+'</div>':'')+'</td>'
      +'<td style="white-space:nowrap">'+actions+'</td></tr>';
  }).join('');
  el.innerHTML='<h1>Agendamentos '+infoBtn('agendamentos')+'</h1>'
    +'<p class="subtitle">Programe Reels e posts do Instagram conectado e a plataforma publica sozinha no horário.</p>'
    +(isAdmin()
      ? '<div class="banner">Para publicar, a conta precisa estar conectada em <strong>Instagram</strong> e o app precisa da '
        +'permissão de publicação da Meta (<strong>instagram_content_publish</strong>, liberada após o App Review). '
        +'A mídia pode ser <strong>enviada como arquivo</strong> na tela do agendamento (a plataforma gera a URL pública https) '
        +'ou colada como <strong>URL pública https</strong> — a Meta baixa o arquivo desse endereço.</div>'
      : '<div class="banner">Programe o post, confira na <strong>prévia</strong> como ele vai ficar e a gente publica no seu Instagram no horário escolhido. Você pode enviar o arquivo do seu aparelho ou colar um link público (https).</div>')
    +(d.instagramConnected
      ? '<p class="muted">Conta conectada: <strong>@'+esc(d.instagramUsername||'')+'</strong></p>'
      : '<div class="banner err">Seu Instagram ainda não está conectado. Conecte na tela Instagram para os posts saírem.</div>')
    +metricsSummaryHtml(d.schedules)
    +'<p style="display:flex;gap:9px;flex-wrap:wrap;align-items:center"><button class="btn" onclick="newSchedule()">+ Novo agendamento</button>'
    +'<button class="btn ghost" onclick="toggleAiCreative()">✦ Criar post com IA</button>'
    +'<button class="btn ghost" id="metricsBtn" onclick="refreshScheduleMetrics(true)">↻ Atualizar métricas</button>'
    +'<label style="display:flex;gap:7px;align-items:center;margin:0">Ordenar por '
    +'<select style="width:auto;margin:0" onchange="sortSchedules(this.value)">'
    +'<option value="data"'+(state.scheduleSort!=='views'?' selected':'')+'>Data</option>'
    +'<option value="views"'+(state.scheduleSort==='views'?' selected':'')+'>Mais views</option>'
    +'</select></label></p>'
    +'<div id="aiCreativePanel" class="card hidden" style="margin-bottom:18px">'
    +'<h2>Criar criativo com IA '+infoBtn('criativo-post')+'</h2>'
    +'<p class="muted" style="line-height:1.6">Descreva o post do seu negócio e a IA cria a imagem e a legenda. '
    +'Você pode gerar um post para revisar ou programar uma sequência diária no mesmo modelo.</p>'
    +'<p class="muted" id="aiImageModelInfo" style="margin:0 0 8px"></p>'
    +'<label>Descreva o criativo</label><textarea id="aiPrompt" rows="3" placeholder="Ex.: promoção de pizza de sexta, foto apetitosa, cores quentes, clima de fim de semana"></textarea>'
    +'<div class="row"><div><label>Sequência: quantos dias</label><input id="aiDays" type="number" min="1" max="14" value="7"></div>'
    +'<div><label>Horário diário</label><input id="aiTime" type="time" value="12:00"></div></div>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap">'
    +'<button class="btn" id="aiGenBtn" onclick="generateAiCreative()">Gerar um post para revisar</button>'
    +'<button class="btn ghost" id="aiSeqBtn" onclick="generateAiSequence()">Programar sequência diária</button></div>'
    +'<p id="aiCreativeMsg" class="muted" style="line-height:1.6"></p></div>'
    +(function(){
      var pv=d.schedules.filter(function(x){return x.id===state.previewId})[0];
      return pv?'<div style="margin:0 0 18px"><p class="preview-title">Prévia no Instagram</p>'+igPreview(pv)+'</div>':'';
    })()
    +(d.schedules.length
      ? '<div class="card" style="padding:6px 14px"><table><thead><tr><th>Conteúdo</th><th>Quando</th><th>Status</th><th></th></tr></thead><tbody>'+rows+'</tbody></table></div>'
      : '<div class="card empty"><div class="big">▤</div><h2>Nenhum agendamento ainda</h2><p>Crie o primeiro e deixe a publicação por nossa conta.</p></div>');
}
function toggleAiCreative(){
  var panel=document.getElementById('aiCreativePanel');
  panel.classList.toggle('hidden');
  if(!panel.classList.contains('hidden')){
    api(scoped('/api/ai/image-models')).then(function(d){
      var el=document.getElementById('aiImageModelInfo');
      if(el)el.innerHTML='Modelo de imagem em uso: <strong>'+esc(d.effectiveModel)+'</strong>'
        +(d.currentModel?'':' (automático)');
    }).catch(function(){});
  }
}
async function generateAiCreative(){
  var prompt=document.getElementById('aiPrompt').value.trim();
  var msg=document.getElementById('aiCreativeMsg');var btn=document.getElementById('aiGenBtn');
  if(prompt.length<5){msg.textContent='Descreva o criativo primeiro.';return}
  btn.disabled=true;msg.textContent='Gerando imagem e legenda com IA... pode levar alguns segundos.';
  try{
    var d=await api(scoped('/api/creative/generate'),{method:'POST',body:JSON.stringify({prompt:prompt})});
    state.editingSchedule={type:'post',mediaUrl:d.mediaUrl,caption:d.caption||'',
      scheduledAt:new Date(Date.now()+3600e3).toISOString()};
    toast('Criativo gerado! Confira a prévia e programe.');
    render();
  }catch(e){msg.textContent=e.message;btn.disabled=false}
}
async function generateAiSequence(){
  var prompt=document.getElementById('aiPrompt').value.trim();
  var days=Number(document.getElementById('aiDays').value)||7;
  var time=document.getElementById('aiTime').value||'12:00';
  var msg=document.getElementById('aiCreativeMsg');var btn=document.getElementById('aiSeqBtn');
  if(prompt.length<5){msg.textContent='Descreva o modelo dos posts primeiro.';return}
  if(!confirm('Gerar e programar '+days+' post(s), um por dia às '+time+', neste modelo?'))return;
  btn.disabled=true;msg.textContent='Gerando a sequência com IA... isso leva um tempinho, não feche a tela.';
  try{
    var d=await api(scoped('/api/creative/sequence'),{method:'POST',
      body:JSON.stringify({prompt:prompt,days:days,time:time})});
    toast(d.created.length+' post(s) programados com IA.');
    render();
  }catch(e){msg.textContent=e.message;btn.disabled=false}
}
async function generateAiCaption(){
  var field=document.getElementById('schCaption');
  var prompt=field.value.trim();
  var msg=document.getElementById('aiCaptionMsg');var btn=document.getElementById('aiCaptionBtn');
  if(prompt.length<3){msg.textContent='Descreva o post no campo da legenda primeiro (ex.: sexta da pizza, 20% off).';return}
  btn.disabled=true;msg.textContent='Gerando legenda...';
  try{
    var d=await api(scoped('/api/creative/caption'),{method:'POST',body:JSON.stringify({prompt:prompt})});
    field.value=d.caption;richSyncFromField(field);updateSchedulePreview();
    msg.textContent='Legenda gerada! Ajuste como quiser.';
  }catch(e){msg.textContent=e.message}
  btn.disabled=false;
}
function newSchedule(){state.editingSchedule={type:'reel',mediaUrl:'',mediaUrls:[],coverUrl:'',thumbOffsetSeconds:null,caption:'',scheduledAt:new Date(Date.now()+3600e3).toISOString()};render()}
function editSchedule(id){
  var sch=state.schedules.filter(function(x){return x.id===id})[0];
  if(sch){state.editingSchedule=Object.assign({},sch);render()}
}
function viewScheduleEditor(el){
  var sch=state.editingSchedule;
  el.innerHTML='<h1>'+(sch.id?'Editar agendamento':'Novo agendamento')+'</h1>'
    +'<p class="subtitle">Envie o arquivo do seu aparelho ou cole um link público, e veja ao lado como o post vai ficar no Instagram.</p>'
    +'<div class="sch-layout"><div class="card">'
    +'<label>Tipo</label><select id="schType" onchange="updateSchedulePreview()">'
    +Object.keys(SCHEDULE_LABELS).map(function(t){
      return '<option value="'+t+'"'+(sch.type===t?' selected':'')+'>'+SCHEDULE_LABELS[t]+'</option>'}).join('')
    +'</select>'
    +'<label>Conta do Instagram</label><select id="schIgAccount">'
    +((state.igAccounts&&state.igAccounts.length)?state.igAccounts.map(function(a){return '<option value="'+esc(a.accountId)+'"'+((sch.instagramAccountId?String(sch.instagramAccountId)===String(a.accountId):a.primary)?' selected':'')+(a.paused?' disabled':'')+'>@'+esc(a.username||a.accountId)+(a.primary?' (principal)':'')+(a.paused?' — pausada pelo plano':'')+'</option>'}).join(''):'<option value="">Conta principal conectada</option>')
    +'</select>'
    +'<label>Página do Facebook (publicação cruzada)</label><select id="schFbPage"><option value="">Página principal/vinculada</option>'
    +((state.fbPages||[]).map(function(pg){return '<option value="'+esc(pg.id)+'"'+(String(sch.facebookPageId||'')===String(pg.id)?' selected':'')+(pg.paused?' disabled':'')+'>'+esc(pg.name||pg.id)+(pg.primary?' (principal)':'')+(pg.paused?' — pausada pelo plano':'')+'</option>'}).join(''))
    +'</select>'
    +'<div id="schSingleBox"'+(sch.type==='carrossel'?' style="display:none"':'')+'>'
    +'<label>Enviar arquivo</label>'
    +'<div class="upload-box">'
    +'<div id="schUploadHint" class="muted" style="font-size:13.5px;line-height:1.5">'+uploadHint(sch.type)+'</div>'
    +'<input type="file" id="schFile" accept="'+uploadAccept(sch.type)+'" onchange="uploadScheduleMedia(this)">'
    +'<div id="schUploadStatus" class="upload-status"></div>'
    +'<div id="schUploadBar" class="upload-bar"><div id="schUploadBarFill"></div></div>'
    +'</div>'
    +'<label>ou cole o link público (https)</label>'
    +'<input id="schMedia" placeholder="https://seudominio.com.br/video.mp4" value="'+esc(sch.mediaUrl||'')+'" oninput="updateSchedulePreview()"></div>'
    +'<div id="schCarouselBox"'+(sch.type==='carrossel'?'':' style="display:none"')+'>'
    +'<label>Imagens do carrossel (2 a 10 slides)</label>'
    +'<div class="upload-box">'
    +'<div class="muted" style="font-size:13.5px;line-height:1.5">'+uploadHint('carrossel')+'</div>'
    +'<input type="file" id="schCarouselFiles" accept="image/jpeg,image/png,.jpg,.jpeg,.png" multiple onchange="uploadCarouselMedia(this)">'
    +'<div id="schCarouselStatus" class="upload-status"></div>'
    +'<div id="schSlideCount" class="muted" style="font-size:13px"></div>'
    +'<div id="schSlideThumbs" class="sch-slides"></div>'
    +'</div>'
    +'<label>ou cole os links públicos (https), um por linha, na ordem dos slides</label>'
    +'<textarea id="schSlides" rows="4" placeholder="https://seudominio.com.br/slide-1.jpg" oninput="renderSlideThumbs();updateSchedulePreview()">'
    +esc((Array.isArray(sch.mediaUrls)&&sch.mediaUrls.length?sch.mediaUrls:(sch.type==='carrossel'&&sch.mediaUrl?[sch.mediaUrl]:[])).join('\\n'))
    +'</textarea></div>'
    +'<div id="schCoverBox"'+(sch.type==='reel'?'':' style="display:none"')+'>'
    +'<label>Capa do Reel (opcional)</label>'
    +'<div class="upload-box">'
    +'<div class="muted" style="font-size:13.5px;line-height:1.5">Envie uma imagem de capa em JPG ou PNG, ou informe abaixo em qual segundo do vídeo fica a capa. Se os dois forem preenchidos, vale a imagem.</div>'
    +'<input type="file" id="schCoverFile" accept="image/jpeg,image/png,.jpg,.jpeg,.png" onchange="uploadScheduleMedia(this,\\'cover\\')">'
    +'<div id="schCoverStatus" class="upload-status"></div>'
    +'</div>'
    +'<label>ou cole o link público da capa (https)</label>'
    +'<input id="schCover" placeholder="https://seudominio.com.br/capa.jpg" value="'+esc(sch.coverUrl||'')+'" oninput="updateSchedulePreview()">'
    +'<label>ou capa no segundo do vídeo</label>'
    +'<input id="schThumb" type="number" min="0" step="0.1" inputmode="decimal" placeholder="Ex.: 2" value="'
    +(sch.thumbOffsetSeconds!=null?esc(sch.thumbOffsetSeconds):'')+'">'
    +'</div>'
    +'<label>Legenda</label><textarea id="schCaption" rows="5" maxlength="2200" data-rich placeholder="Escreva a legenda com hashtags… ou descreva o post e clique em Gerar legenda com IA" oninput="updateSchedulePreview()">'+esc(sch.caption||'')+'</textarea>'
    +'<p class="muted" style="margin:0 0 4px">No Instagram a legenda sai em texto puro: emojis e quebras de linha são mantidos, negrito/itálico não aparecem lá.</p>'
    +'<label style="display:flex;gap:9px;align-items:center;margin:12px 0;cursor:pointer"><input type="checkbox" id="schCrossFb" style="width:auto;margin:0"'+(sch.crossPostFacebook!==false?' checked':'')+'> Publicar também na Página do Facebook vinculada</label>'
    +'<div style="margin:8px 0 4px"><button class="btn ghost small" id="aiCaptionBtn" onclick="generateAiCaption()">✦ Gerar legenda com IA</button>'
    +'<span id="aiCaptionMsg" class="muted" style="margin-left:9px"></span></div>'
    +'<label>Data e hora da publicação</label>'
    +'<input type="datetime-local" id="schWhen" value="'+toLocalInput(sch.scheduledAt)+'" onchange="updateSchedulePreview()">'
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:6px">'
    +'<button class="btn" id="schSaveBtn" onclick="saveSchedule()">Salvar agendamento</button>'
    +'<button class="btn ghost" onclick="state.editingSchedule=null;render()">Voltar</button></div></div>'
    +'<div class="preview-wrap"><p class="preview-title">Prévia no Instagram</p>'
    +'<div id="schPreview">'+igPreview(sch)+'</div></div></div>';
  renderSlideThumbs();
}
async function saveSchedule(){
  if(state.uploadingMedia){toast('Aguarde o envio do arquivo terminar para salvar.');return}
  var sch=state.editingSchedule;
  var when=document.getElementById('schWhen').value;
  var type=document.getElementById('schType').value;
  var slides=slideUrlsFromEditor();
  if(type==='carrossel'&&slides.length<2){
    toast('O carrossel precisa de pelo menos 2 imagens. Envie ou cole o link de cada slide (de 2 a 10), ou troque o tipo para Post se for uma imagem só.');return;
  }
  if(type==='carrossel'&&slides.length>10){
    toast('O carrossel aceita no máximo 10 slides e você colocou '+slides.length+'. Tire os excedentes para salvar.');return;
  }
  var thumbRaw=document.getElementById('schThumb').value.trim();
  var body={type:type,
    mediaUrl:type==='carrossel'?(slides[0]||''):document.getElementById('schMedia').value.trim(),
    mediaUrls:type==='carrossel'?slides:[],
    coverUrl:type==='reel'?document.getElementById('schCover').value.trim():'',
    thumbOffsetSeconds:type==='reel'&&thumbRaw!==''?thumbRaw:null,
    caption:document.getElementById('schCaption').value,
    thumbUrl:sch.thumbUrl||'',
    crossPostFacebook:document.getElementById('schCrossFb').checked,
    instagramAccountId:document.getElementById('schIgAccount').value,facebookPageId:document.getElementById('schFbPage').value,
    scheduledAt:when?new Date(when).toISOString():''};
  try{
    if(sch.id)await api(scoped('/api/schedules/'+sch.id),{method:'PUT',body:JSON.stringify(body)});
    else await api(scoped('/api/schedules'),{method:'POST',body:JSON.stringify(body)});
    state.editingSchedule=null;toast('Pronto! Post programado para '+fmtDate(body.scheduledAt)+'.');render();
  }catch(e){toast(e.message)}
}
async function publishScheduleNow(id){
  if(!confirm('Publicar este post agora no seu Instagram?'))return;
  try{await api(scoped('/api/schedules/'+id+'/publish-now'),{method:'POST',body:'{}'});
    toast('Post publicado no seu Instagram.');}
  catch(e){toast(e.message)}
  render();
}
async function cancelSchedule(id){
  try{await api(scoped('/api/schedules/'+id+'/cancel'),{method:'POST',body:'{}'});toast('Agendamento cancelado. O post não vai sair.');}
  catch(e){toast(e.message)}
  render();
}
async function deleteSchedule(id){
  if(!confirm('Excluir este agendamento?'))return;
  try{await api(scoped('/api/schedules/'+id),{method:'DELETE'});toast('Agendamento excluído.');}
  catch(e){toast(e.message)}
  render();
}
function asaasCard(it){
  var a=it.asaas||{};
  return '<div class="card"><div class="row"><div><h2>Asaas (vendas pelo chat) '+infoBtn('asaas-vendas',{url:a.webhookUrl||''})+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(a.configured)+'</div></div>'
    +'<label>Ambiente</label><select id="asaasEnv"><option value="sandbox"'+(a.environment!=='production'?' selected':'')+'>Sandbox (teste)</option>'
    +'<option value="production"'+(a.environment==='production'?' selected':'')+'>Produção</option></select>'
    +'<label>Chave de API do Asaas</label><input id="asaasKey" type="password" autocomplete="off" placeholder="'
    +(a.hasApiKey?'Chave configurada — deixe vazio para manter':'$aact_... (Asaas → Integrações → API)')+'">'
    +'<label>Token do webhook (opcional, recomendado)</label><input id="asaasWhToken" type="password" autocomplete="off" placeholder="'
    +(a.hasWebhookToken?'Token configurado — vazio mantém':'Crie um token e use o mesmo no Asaas')+'">'
    +'<p style="margin:12px 0"><a class="btn ghost small" style="text-decoration:none" target="_blank" rel="noopener" href="https://www.asaas.com/r/4806ce7a-01f0-4095-a72d-fbe8b633810b">Ainda não tem conta no Asaas? Abra com bônus de R$ 50 ↗</a></p>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap"><button class="btn" onclick="saveAsaas()">Salvar</button>'
    +'<button class="btn ghost" onclick="testAsaas()">Testar conexão</button></div></div>';
}
function emailSmtpCard(it){
  var m=it.emailSmtp||{};
  return '<div class="card"><div class="row"><div><h2>E-mail (SMTP) '+infoBtn('email-smtp')+'</h2></div>'
    +'<div style="flex:0 0 auto">'+intStatus(m.configured)+'</div></div>'
    +'<label>Servidor SMTP</label><input id="emHost" value="'+esc(m.host||'')+'" placeholder="ex.: smtp.hostinger.com">'
    +'<div class="row"><div><label>Porta</label><input id="emPort" type="number" value="'+esc(m.port||587)+'"></div>'
    +'<div><label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin-top:34px"><input type="checkbox" id="emSecure" style="width:auto;margin:0"'+(m.secure?' checked':'')+'> SSL (porta 465)</label></div></div>'
    +'<label>Usuário</label><input id="emUser" value="'+esc(m.user||'')+'" placeholder="contato@suaempresa.com.br">'
    +'<label>Senha do e-mail</label><input id="emPass" type="password" autocomplete="off" placeholder="'+(m.hasPass?'Senha configurada — deixe vazio para manter':'Senha da caixa de e-mail')+'">'
    +'<label>Remetente (de)</label><input id="emFrom" value="'+esc(m.from||'')+'" placeholder="Sua Empresa <contato@suaempresa.com.br>">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px"><button class="btn" onclick="saveEmailSmtp()">Salvar</button>'
    +'<button class="btn ghost" onclick="testEmailSmtp()">Enviar e-mail de teste</button></div></div>';
}
function saveEmailSmtp(){
  saveIntegration({emailSmtp:{host:document.getElementById('emHost').value,
    port:Number(document.getElementById('emPort').value),secure:document.getElementById('emSecure').checked,
    user:document.getElementById('emUser').value,pass:document.getElementById('emPass').value,
    from:document.getElementById('emFrom').value}},'Pronto! E-mail salvo.');
}
async function testEmailSmtp(){
  try{await api(scoped('/api/integrations/email/test'),{method:'POST',body:'{}'});
    toast('E-mail de teste enviado para você. Confira a caixa de entrada.')}catch(e){toast(e.message)}
}
function saveAsaas(){
  saveIntegration({asaas:{environment:document.getElementById('asaasEnv').value,
    apiKey:document.getElementById('asaasKey').value,
    webhookToken:document.getElementById('asaasWhToken').value}},'Pronto! Asaas salvo.');
}
async function testAsaas(){
  try{var d=await api(scoped('/api/integrations/asaas/test'),{method:'POST',body:JSON.stringify({apiKey:document.getElementById('asaasKey').value,environment:document.getElementById('asaasEnv').value})});
    toast('Asaas conectado ('+(d.environment==='production'?'produção':'sandbox')+').');}catch(e){toast(e.message)}
}

function whatsappCard(it,showNumbers){
  var wa=it.whatsapp||{};var emb=wa.embedded||{};var waLimit=(it.accountLimits&&it.accountLimits.whatsapp)||1;var waCount=(wa.configured?1:0)+((it.whatsappNumbers||[]).filter(function(n){return n.configured}).length);
  var status=wa.configured
    ? '<p class="muted" style="line-height:1.6;margin:8px 0">Conectado'+(wa.method==='embedded_signup'?' via Embedded Signup':' manualmente')
      +(wa.displayPhone?' · <strong>'+esc(wa.displayPhone)+'</strong>':'')
      +(wa.verifiedName?' · '+esc(wa.verifiedName):'')
      +(wa.wabaId?'<br>Conta WhatsApp Business (WABA): <code>'+esc(wa.wabaId)+'</code>':'')+'</p>'
    : '<p class="muted" style="line-height:1.6;margin:8px 0">Conecte o número oficial da empresa pela janela da Meta, sem copiar token. Você entra com o Facebook da empresa e escolhe a conta e o número do WhatsApp.</p>';
  return '<div class="card"><div class="row"><div><h2>WhatsApp '+infoBtn('whatsapp')+'</h2></div>'
    +'<div style="flex:0 0 auto">'+intStatus(wa.configured)+'</div></div>'
    +status
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin:10px 0">'
    +'<button class="btn" id="waConnectBtn" data-app-id="'+esc(emb.appId||'')+'" data-config-id="'+esc(emb.configId||'')+'" onclick="connectWhatsAppEmbedded()">'
    +(wa.configured?'Reconectar WhatsApp':'Conectar WhatsApp')+'</button>'
    +(wa.configured?'<button class="btn ghost" onclick="disconnectWhatsApp()">Desconectar</button>':'')
    +'<button class="btn ghost" onclick="testIntegration(\\'whatsapp\\')">Testar conexão</button></div>'
    +'<p class="muted">Números conectados: <strong>'+waCount+' de '+waLimit+'</strong> do seu plano.'+(waLimit<3?' No plano Pro são até 3 números de WhatsApp, 3 contas de Instagram e 3 Páginas do Facebook.':'')+'</p>'
    +((it.whatsappNumbers||[]).length?'<div>'+it.whatsappNumbers.map(function(n){return '<p class="muted" style="margin:4px 0">• '+esc(n.label||n.displayPhone||n.phoneNumberId)+(n.paused?' <span class="badge off">pausado pelo plano</span>':'')+'</p>'}).join('')+'</div>':'')
    +'<details style="margin-top:12px"><summary style="cursor:pointer;font-weight:700">Configuração manual (alternativa)</summary>'
    +'<label>Phone number ID</label><input id="waPhoneId" value="'+esc(wa.phoneNumberId||'')+'" placeholder="ex.: 123456789012345">'
    +'<label>ID da conta WhatsApp Business (WABA)</label><input id="waWabaId" value="'+esc(wa.wabaId||'')+'" placeholder="Necessário para listar/criar templates aprovados">'
    +'<label>Token de acesso</label><input id="waToken" type="password" autocomplete="off" placeholder="'
    +(wa.hasToken?'Token configurado — deixe vazio para manter':'Cole o token da Cloud API')+'">'
    +(showNumbers
      ? '<h3 style="margin:18px 0 6px">Outros números de WhatsApp</h3>'
        +'<div id="waNumbers">'+(it.whatsappNumbers||[]).map(function(n,i){
            return '<div class="row" style="margin-bottom:8px" data-wa-row="'+i+'">'
              +'<div><input data-wa-label="'+i+'" value="'+esc(n.label)+'" placeholder="Nome (ex.: Vendas)"></div>'
              +'<div><input data-wa-id="'+i+'" value="'+esc(n.phoneNumberId)+'" placeholder="Phone number ID"></div>'
              +'<div><input data-wa-token="'+i+'" type="password" autocomplete="off" placeholder="'
              +(n.hasToken?'Token configurado — vazio mantém':'Token da Meta')+'"></div>'
              +'<div><input data-wa-waba="'+i+'" value="'+esc(n.wabaId||'')+'" placeholder="WABA ID (templates)"></div></div>';
          }).join('')+'</div>'
        +'<button class="btn ghost small" onclick="addWaNumber()">+ Adicionar número</button>'
      : '')
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:14px">'
    +'<button class="btn" onclick="saveWhatsapp()">Salvar manual</button></div>'
    +'</details></div>';
}
var waEmbeddedSession=null;var WA_EMBEDDED_CONFIG_FALLBACK='2365123007642952';
window.addEventListener('message',function(event){
  if(event.origin!=='https://www.facebook.com'&&event.origin!=='https://facebook.com')return;
  try{
    var data=typeof event.data==='string'?JSON.parse(event.data):event.data;
    if(data&&data.type==='WA_EMBEDDED_SIGNUP'){
      if(data.event==='FINISH'||data.event==='FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'){
        waEmbeddedSession=data.data||{};
      }else if(data.event==='CANCEL'){
        toast('Conexão do WhatsApp cancelada. Você pode tentar de novo quando quiser.');
      }else if(data.event==='ERROR'){
        toast('A Meta não concluiu a conexão do WhatsApp. Tente de novo.');
      }
    }
  }catch(e){}
});
function loadFacebookSdk(appId){
  return new Promise(function(resolve,reject){
    if(window.FB){resolve(window.FB);return}
    window.fbAsyncInit=function(){
      window.FB.init({appId:appId,autoLogAppEvents:true,xfbml:false,version:'v27.0'});
      resolve(window.FB);
    };
    var js=document.createElement('script');
    js.src='https://connect.facebook.net/pt_BR/sdk.js';js.async=true;js.defer=true;js.crossOrigin='anonymous';
    js.onerror=function(){reject(new Error('Não consegui carregar a janela da Meta. Confira a conexão e tente de novo.'))};
    document.head.appendChild(js);
  });
}
async function connectWhatsAppEmbedded(){
  var btn=document.getElementById('waConnectBtn');
  var appId=btn?btn.dataset.appId:'';var configId=(btn&&btn.dataset.configId)||WA_EMBEDDED_CONFIG_FALLBACK;
  if(!appId||!configId){toast('A conexão automática do WhatsApp ainda não está configurada. Fale com a Techne ou use a configuração manual.');return}
  waEmbeddedSession=null;
  try{
    var FB=await loadFacebookSdk(appId);
    FB.login(function(response){
      (async function(){
        var code=response&&response.authResponse&&response.authResponse.code;
        if(!code){toast('Conexão do WhatsApp não concluída. Tente de novo quando quiser.');return}
        for(var i=0;i<10&&!waEmbeddedSession;i++)await new Promise(function(r){setTimeout(r,300)});
        var sess=waEmbeddedSession||{};
        try{
          var d=await api(scoped('/api/integrations/whatsapp/embedded-connect'),{method:'POST',
            body:JSON.stringify({code:code,wabaId:sess.waba_id||'',phoneNumberId:sess.phone_number_id||''})});
          toast(d.subscriptionDetail||'WhatsApp conectado! Já pode usar no agente, disparos e templates.');
          render();
        }catch(e){toast(e.message)}
      })();
    },{config_id:configId,response_type:'code',override_default_response_type:true,
      extras:{sessionInfoVersion:3,setup:{}}});
  }catch(e){toast(e.message)}
}
async function disconnectWhatsApp(){
  if(!confirm('Desconectar o WhatsApp desta plataforma? Isso remove só as credenciais guardadas aqui; sua conta e número continuam existindo na Meta.'))return;
  try{
    await api(scoped('/api/integrations/whatsapp/disconnect'),{method:'POST',body:'{}'});
    toast('WhatsApp desconectado da plataforma.');render();
  }catch(e){toast(e.message)}
}
async function viewIntegrations(el){
  var d=await api(scoped('/api/integrations'));var it=d.integrations;state.channelAccounts=it.channelAccounts||state.channelAccounts||[];aiAccountSelection=(it.ai.accountKeys||[]).slice();
  if(!isAdmin()){
    el.innerHTML='<h1>Integrações</h1><p class="subtitle">Conecte seu WhatsApp e configure o recebimento das suas vendas pelo chat.</p>'
      +'<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">'+whatsappCard(it,false)+asaasCard(it)+emailSmtpCard(it)+placesCard(it)+'</div>';
    return;
  }
  var ev=function(name,label){
    return '<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:6px 0">'
      +'<input type="checkbox" class="whEvent" value="'+name+'" style="width:auto;margin:0"'
      +(it.webhook.events.indexOf(name)>=0?' checked':'')+'> '+label+' <code>'+name+'</code></label>';
  };
  el.innerHTML='<h1>Integrações</h1>'
    +'<p class="subtitle">Conecte sua conta às ferramentas que você já usa. Toque em um card para abrir e editar aquela integração. As chaves ficam guardadas com segurança e nunca aparecem na tela.</p>'
    +'<div class="card" style="margin-bottom:16px"><div class="row">'
    +'<div><label>Buscar integração</label><input id="intSearch" placeholder="ex.: WhatsApp, Sheets, IA..." oninput="filterIntegrations()"></div>'
    +'<div style="flex:0 0 auto"><label>Status</label><select id="intFilter" onchange="filterIntegrations()">'
    +'<option value="todas">Todas</option><option value="ativas">Ativas</option><option value="inativas">Inativas</option></select></div>'
    +'</div><p class="muted" id="intCount" style="margin:8px 0 0"></p></div>'
    +'<div class="grid" id="intGrid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">'

    +'<div class="card"><div class="row"><div><h2>Webhook de saída '+infoBtn('webhook')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.webhook.configured)+'</div></div>'
    +'<label>URL de destino</label><input id="whUrl" value="'+esc(it.webhook.url)+'" placeholder="https://hooks.zapier.com/...">'
    +ev('lead.criado','Lead criado/atualizado')+ev('conversa.iniciada','Conversa iniciada')
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveWebhook()">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'webhook\\')">Enviar teste</button></div></div>'

    +whatsappCard(it,true)

    +'<div class="card"><div class="row"><div><h2>Agente de IA '+infoBtn('agente-ia')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.ai.configured,it.ai.enabled?'Ligado':'Configurado')+'</div></div>'
    +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:10px 0">'
    +'<input type="checkbox" id="aiEnabled" style="width:auto;margin:0"'+(it.ai.enabled?' checked':'')+'> Agente de IA ligado</label>'
    +'<label>Responder nestes canais</label>'
    +'<div style="display:grid;gap:8px;margin:4px 0 8px">'
    +[['instagram','⬢ Instagram (direct)'],['comments','💬 Comentários nos posts (responde no direct)'],
      ['whatsapp','🟢 WhatsApp (números cadastrados abaixo)'],['messenger','✉ Messenger (Facebook)']]
      .map(function(c){
        var on=it.ai.channels&&it.ai.channels[c[0]];
        return '<label style="display:flex;gap:8px;align-items:center;cursor:pointer">'
          +'<input type="checkbox" id="aiCh_'+c[0]+'" style="width:auto;margin:0"'+(on?' checked':'')+'> '+c[1]+'</label>';
      }).join('')
    +'</div>'
    +accountPickerHtml(it.ai.accountKeys,'toggleAiAccount')
    +'<label>Provedor preferencial</label><select id="aiProvider" onchange="aiProviderHint()">'
    +[['openai','OpenAI (ChatGPT)'],['gemini','Google Gemini'],['claude','Anthropic Claude']]
      .map(function(o){return '<option value="'+o[0]+'"'+(it.ai.provider===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')+'</select>'
    +'<label>Chave / token do provedor</label><input id="aiKey" type="password" autocomplete="off" placeholder="'
    +(it.ai.hasApiKey?'Token configurado — deixe vazio para manter':'Cole a chave da API')+'">'
    +'<label>Modelo do agente</label>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap"><select id="aiModel" style="flex:1;min-width:220px">'
    +'<option value="">Automático (recomendado)</option></select>'
    +'<button class="btn ghost small" type="button" onclick="loadAiModels()">↻ Atualizar lista</button></div>'
    +'<input type="hidden" id="aiModelSaved" value="'+esc(it.ai.model||'')+'">'
    +'<p class="muted" id="aiModelInfo" style="line-height:1.6;margin:4px 0 0">'
    +'Em uso agora: <strong>'+esc(it.ai.effectiveModel||'')+'</strong>'
    +(it.ai.model?'':' (automático)')+'</p>'
    +'<p class="muted" id="aiHint" style="line-height:1.6;margin:4px 0 0"></p>'
    +'<label>Meta do agente (objetivo da conversa)</label><input id="aiGoal" data-rich data-vars="nome,empresa,link" maxlength="300" value="'+esc(it.ai.goal||'')+'" placeholder="ex.: agendar uma avaliação / capturar o WhatsApp / enviar o link da loja">'
    +'<p class="muted" style="margin:4px 0 0">Metas atingidas (WhatsApp/e-mail capturado): <strong>'+(it.ai.goalReachedCount||0)+'</strong></p>'
    +'<label>Instruções da empresa (prompt do agente)</label><textarea id="aiInstructions" rows="4" data-rich data-vars="nome,empresa" placeholder="Ex.: Você é o atendimento da Clínica Sorriso. Horário: seg a sex, 8h–18h. Convide para agendar avaliação. Não passe preços.">'
    +esc(it.ai.instructions)+'</textarea>'
    +'<label>Base de conhecimento (RAG)</label><textarea id="aiKnowledge" rows="7" placeholder="Cole aqui preços, horários, serviços, regras, perguntas frequentes... Separe os assuntos por linha em branco: o agente busca os trechos certos para cada pergunta e responde só com base neles.">'
    +esc(it.ai.knowledge||'')+'</textarea>'
    +'<label>Arquivos da base de conhecimento (até 10)</label>'
    +'<input type="file" id="kbFiles" multiple accept=".txt,.md,.csv,.json,.log,text/plain,text/markdown,text/csv,application/json" onchange="addKnowledgeFiles(this)">'
    +'<div id="kbList"></div>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap">'
    +'<button class="btn" onclick="saveAi()">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'ai\\')">Testar chave</button></div></div>'

    +asaasCard(it)+emailSmtpCard(it)+placesCard(it)
    +'<div class="card"><div class="row"><div><h2>Atendimento: follow-up, horário e respostas rápidas '+infoBtn('atendimento')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.followUp.enabled||it.businessHours.enabled)+'</div></div>'
    +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:12px 0 4px"><input type="checkbox" id="fuEnabled" style="width:auto;margin:0"'+(it.followUp.enabled?' checked':'')+'> Follow-up automático ligado</label>'
    +'<div class="row"><div><label>Esperar (horas sem resposta)</label><input id="fuHours" type="number" min="1" max="22" value="'+esc(it.followUp.hours)+'"></div>'
    +'<div><label>Mensagem (use {nome})</label><input id="fuMessage" data-rich data-vars="nome,empresa" maxlength="500" value="'+esc(it.followUp.message)+'"></div></div>'
    +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:14px 0 4px"><input type="checkbox" id="bhEnabled" style="width:auto;margin:0"'+(it.businessHours.enabled?' checked':'')+'> Horário de atendimento ligado (fora dele, responde a mensagem abaixo)</label>'
    +'<div class="row"><div><label>Início</label><input id="bhStart" type="time" value="'+esc(it.businessHours.start)+'"></div>'
    +'<div><label>Fim</label><input id="bhEnd" type="time" value="'+esc(it.businessHours.end)+'"></div></div>'
    +'<label>Dias de atendimento</label><div style="display:flex;gap:10px;flex-wrap:wrap">'
    +[['1','Seg'],['2','Ter'],['3','Qua'],['4','Qui'],['5','Sex'],['6','Sáb'],['0','Dom']].map(function(d){
      return '<label style="display:flex;gap:5px;align-items:center;cursor:pointer"><input type="checkbox" id="bhDay_'+d[0]+'" style="width:auto;margin:0"'
        +((it.businessHours.days||[]).indexOf(Number(d[0]))>=0?' checked':'')+'> '+d[1]+'</label>'}).join('')+'</div>'
    +'<label>Mensagem fora do horário</label><textarea id="bhMessage" rows="3" data-rich data-vars="nome,empresa" maxlength="500">'+esc(it.businessHours.message)+'</textarea>'
    +'<label>Respostas rápidas (uma por linha, aparecem na Caixa de entrada)</label>'
    +'<textarea id="quickReplies" rows="4" data-rich data-vars="nome,empresa">'+esc((it.quickReplies||[]).join('\\n'))+'</textarea>'
    +'<button class="btn" onclick="saveAttendance()">Salvar atendimento</button></div>'

    +'<div class="card"><div class="row"><div><h2>Calendário / agendamento '+infoBtn('calendario')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.calendar.configured)+'</div></div>'
    +'<label>Link de agendamento</label><input id="calLink" value="'+esc(it.calendar.link)+'" placeholder="https://calendly.com/sua-empresa">'
    +'<label>Google Agenda — endereço secreto iCal (para o agente consultar horários ocupados)</label><input id="calIcal" value="'+esc(it.calendar.icalUrl||'')+'" placeholder="https://calendar.google.com/calendar/ical/.../basic.ics">'
    +'<label>Calendly — token de acesso pessoal (opcional)</label><input id="calCalendlyToken" type="password" autocomplete="off" placeholder="'+(it.calendar.hasCalendlyToken?'Token configurado — vazio mantém':'Cole o token do Calendly')+'">'
    +'<label>Calendly — URI do tipo de evento</label><input id="calCalendlyEvent" value="'+esc(it.calendar.calendlyEventType||'')+'" placeholder="https://api.calendly.com/event_types/...">'
    +'<button class="btn" onclick="saveCalendar()">Salvar</button></div>'

    +'<div class="card"><div class="row"><div><h2>Google Sheets '+infoBtn('sheets')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.sheets.configured)+'</div></div>'
    +'<label>URL do Apps Script da planilha</label><input id="sheetsUrl" value="'+esc(it.sheets.url)+'" placeholder="https://script.google.com/macros/s/.../exec">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveDest(\\'sheets\\')">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'sheets\\')">Enviar teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>Zapier e Make '+infoBtn('zapier')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.zapier.configured)+'</div></div>'
    +'<label>URL do gatilho (Zapier/Make)</label><input id="zapierUrl" value="'+esc(it.zapier.url)+'" placeholder="https://hooks.zapier.com/hooks/catch/...">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveDest(\\'zapier\\')">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'zapier\\')">Enviar teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>RD Station '+infoBtn('rdstation')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.crmProviders.rdstation.configured)+'</div></div>'
    +'<label>Chave de API do RD Station</label><input id="rdApiKey" type="password" autocomplete="off" placeholder="'
    +(it.crmProviders.rdstation.hasApiKey?'Chave configurada — vazio mantém':'Cole a chave de API')+'">'
    +'<label>Identificador da conversão</label><input id="rdConversion" value="'+esc(it.crmProviders.rdstation.conversion)+'" placeholder="techne-automacoes">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveCrmProviders()">Salvar</button>'
    +'<button class="btn ghost" onclick="testCrmProvider(\\'rdstation\\')">Enviar lead de teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>Mailchimp '+infoBtn('mailchimp')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.crmProviders.mailchimp.configured)+'</div></div>'
    +'<label>API Key do Mailchimp</label><input id="mcApiKey" type="password" autocomplete="off" placeholder="'
    +(it.crmProviders.mailchimp.hasApiKey?'Chave configurada — vazio mantém':'ex.: abc123...-us14')+'">'
    +'<label>ID da audiência (lista)</label><input id="mcListId" value="'+esc(it.crmProviders.mailchimp.listId)+'" placeholder="ex.: a1b2c3d4e5">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveCrmProviders()">Salvar</button>'
    +'<button class="btn ghost" onclick="testCrmProvider(\\'mailchimp\\')">Enviar lead de teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>ActiveCampaign '+infoBtn('activecampaign')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.crmProviders.activecampaign.configured)+'</div></div>'
    +'<label>URL da conta</label><input id="acUrl" value="'+esc(it.crmProviders.activecampaign.accountUrl)+'" placeholder="https://suaempresa.api-us1.com">'
    +'<label>Chave de API</label><input id="acToken" type="password" autocomplete="off" placeholder="'
    +(it.crmProviders.activecampaign.hasApiToken?'Chave configurada — vazio mantém':'Cole a chave de API')+'">'
    +'<label>Tag aplicada</label><input id="acTag" value="'+esc(it.crmProviders.activecampaign.tag)+'" placeholder="techne-automacoes">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveCrmProviders()">Salvar</button>'
    +'<button class="btn ghost" onclick="testCrmProvider(\\'activecampaign\\')">Enviar lead de teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>Leadlovers '+infoBtn('leadlovers')+'</h2>'
    +'</div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.crmProviders.leadlovers.configured)+'</div></div>'
    +'<label>Token Web API</label><input id="llToken" type="password" autocomplete="off" placeholder="'
    +(it.crmProviders.leadlovers.hasToken?'Token configurado — vazio mantém':'Cole o token')+'">'
    +'<div class="row"><div><label>Código da máquina</label><input id="llMachine" value="'+esc(it.crmProviders.leadlovers.machineCode)+'" placeholder="ex.: 12345"></div>'
    +'<div><label>Código da sequência (opcional)</label><input id="llSequence" value="'+esc(it.crmProviders.leadlovers.sequenceCode)+'" placeholder="ex.: 678"></div></div>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveCrmProviders()">Salvar</button>'
    +'<button class="btn ghost" onclick="testCrmProvider(\\'leadlovers\\')">Enviar lead de teste</button></div></div>'

    +'</div>';
  aiProviderHint();
  kbState=(it.ai.knowledgeFiles||[]).slice(0,10);
  renderKbList();
  enhanceIntegrationCards();
}
function enhanceIntegrationCards(){
  var cards=document.querySelectorAll('#intGrid > .card');
  cards.forEach(function(card){
    var head=card.querySelector('.row');
    var title=head?head.querySelector('h2'):null;
    var badge=card.querySelector('.badge');
    card.dataset.name=title?title.textContent.toLowerCase():'';
    card.dataset.active=(badge&&/Conectado|Ligado|Configurado/.test(badge.textContent))?'1':'0';
    var body=document.createElement('div');
    body.className='int-body';body.style.display='none';
    while(card.children.length>1)body.appendChild(card.children[1]);
    card.appendChild(body);
    if(head){head.style.cursor='pointer';head.title='Toque para abrir e editar';
      head.addEventListener('click',function(ev){
        ev.stopPropagation();
        if(card.classList.contains('int-focus')){exitIntegrationFocus();return}
        enterIntegrationFocus(card,body);
      });}
    var back=document.createElement('button');
    back.className='btn ghost small int-back';back.textContent='← Voltar para todas as integrações';
    back.style.display='none';back.style.marginBottom='12px';
    back.addEventListener('click',function(ev){ev.stopPropagation();exitIntegrationFocus()});
    card.insertBefore(back,card.firstChild);
    var hint=document.createElement('p');
    hint.className='muted int-hint';hint.style.margin='10px 0 0';hint.textContent='Toque no card para editar ▾';
    card.insertBefore(hint,body);
  });
  filterIntegrations();
}
function enterIntegrationFocus(card,body){
  document.querySelectorAll('#intGrid > .card').forEach(function(c){
    c.style.display=(c===card)?'':'none';
    c.classList.toggle('int-focus',c===card);
    var b=c.querySelector('.int-body');if(b)b.style.display=(c===card)?'block':'none';
    var bk=c.querySelector('.int-back');if(bk)bk.style.display=(c===card)?'':'none';
    var hint=c.querySelector('.int-hint');if(hint)hint.style.display=(c===card)?'none':'';
  });
  card.style.gridColumn='1 / -1';
  var search=document.getElementById('intSearch');
  if(search&&search.closest('.card'))search.closest('.card').style.display='none';
  window.scrollTo({top:0,behavior:'smooth'});
}
function exitIntegrationFocus(){
  document.querySelectorAll('#intGrid > .card').forEach(function(c){
    c.classList.remove('int-focus');c.style.gridColumn='';
    var b=c.querySelector('.int-body');if(b)b.style.display='none';
    var bk=c.querySelector('.int-back');if(bk)bk.style.display='none';
    var hint=c.querySelector('.int-hint');if(hint)hint.style.display='';
  });
  var search=document.getElementById('intSearch');
  if(search&&search.closest('.card'))search.closest('.card').style.display='';
  filterIntegrations();
}
document.addEventListener('click',function(ev){
  var focused=document.querySelector('#intGrid > .card.int-focus');
  if(focused&&!focused.contains(ev.target))exitIntegrationFocus();
});
function filterIntegrations(){
  var q=(document.getElementById('intSearch').value||'').toLowerCase();
  var f=document.getElementById('intFilter').value;
  var shown=0,active=0,total=0;
  document.querySelectorAll('#intGrid > .card').forEach(function(card){
    total++;if(card.dataset.active==='1')active++;
    var ok=(!q||card.dataset.name.indexOf(q)>=0)
      &&(f==='todas'||(f==='ativas'&&card.dataset.active==='1')||(f==='inativas'&&card.dataset.active!=='1'));
    card.style.display=ok?'':'none';if(ok)shown++;
  });
  var c=document.getElementById('intCount');
  if(c)c.textContent=shown+' de '+total+' integrações · '+active+' ativa(s) · '+(total-active)+' inativa(s)';
}
async function saveIntegration(body,msg){
  try{
    await api(scoped('/api/integrations'),{method:'PUT',body:JSON.stringify(body)});
    toast(msg);render();
  }catch(e){toast(e.message)}
}
function saveWebhook(){
  var events=Array.prototype.map.call(document.querySelectorAll('.whEvent:checked'),function(c){return c.value});
  saveIntegration({webhook:{url:document.getElementById('whUrl').value,events:events}},'Pronto! Conexão salva.');
}
function addWaNumber(){
  var wrap=document.getElementById('waNumbers');var i=wrap.children.length;
  var div=document.createElement('div');div.className='row';div.style.marginBottom='8px';
  div.setAttribute('data-wa-row',i);
  div.innerHTML='<div><input data-wa-label="'+i+'" placeholder="Nome (ex.: Suporte)"></div>'
    +'<div><input data-wa-id="'+i+'" placeholder="Phone number ID"></div>'
    +'<div><input data-wa-token="'+i+'" type="password" autocomplete="off" placeholder="Token da Meta"></div>'
    +'<div><input data-wa-waba="'+i+'" placeholder="WABA ID (templates)"></div>';
  wrap.appendChild(div);
}
function collectWaNumbers(){
  var list=[];
  document.querySelectorAll('[data-wa-row]').forEach(function(row){
    var i=row.getAttribute('data-wa-row');
    var id=document.querySelector('[data-wa-id="'+i+'"]').value.trim();
    if(!id)return;
    list.push({id:'wa-'+i,label:document.querySelector('[data-wa-label="'+i+'"]').value.trim(),
      phoneNumberId:id,token:document.querySelector('[data-wa-token="'+i+'"]').value.trim(),
      wabaId:(document.querySelector('[data-wa-waba="'+i+'"]')||{value:''}).value.trim()});
  });
  return list;
}
function saveWhatsapp(){
  saveIntegration({whatsappNumbers:collectWaNumbers(),whatsapp:{phoneNumberId:document.getElementById('waPhoneId').value,
wabaId:document.getElementById('waWabaId').value,
    token:document.getElementById('waToken').value}},'Pronto! WhatsApp salvo.');
}
function aiProviderHint(){
  var p=document.getElementById('aiProvider').value;
  var hints={openai:'OpenAI: chave em platform.openai.com.',
    gemini:'Gemini: chave gratuita em aistudio.google.com.',
    claude:'Claude: chave em console.anthropic.com.'};
  var el=document.getElementById('aiHint');if(el)el.textContent=hints[p]||'';
  loadAiModels();
}
async function loadAiModels(){
  var sel=document.getElementById('aiModel');if(!sel)return;
  var provider=document.getElementById('aiProvider').value;
  var saved=(document.getElementById('aiModelSaved')||{}).value||'';
  var info=document.getElementById('aiModelInfo');
  try{
    var d=await api(scoped('/api/ai/models?provider='+encodeURIComponent(provider)));
    var current=d.currentModel||'';
    var opts='<option value="">Automático (recomendado) — usa '+esc(d.defaultModel)+'</option>';
    var list=(d.models||[]).slice();
    if(current&&list.indexOf(current)<0)list.unshift(current);
    opts+=list.map(function(m){
      return '<option value="'+esc(m)+'"'+(m===current?' selected':'')+'>'+esc(m)+'</option>';
    }).join('');
    sel.innerHTML=opts;
    sel.value=current;
    if(info)info.innerHTML='Em uso agora: <strong>'+esc(d.effectiveModel)+'</strong> ('+esc(d.effectiveProvider)+')'
      +(current?'':' · automático')
      +(d.source==='api'?' · lista buscada na API do provedor':'')
      +(d.error?'<br>'+esc(d.error):'');
  }catch(e){
    sel.innerHTML='<option value="">Automático (recomendado)</option>'
      +(saved?'<option value="'+esc(saved)+'" selected>'+esc(saved)+'</option>':'');
    if(info)info.textContent='Não consegui buscar a lista de modelos agora; o automático continua funcionando.';
  }
}
var kbState=[];
function renderKbList(){
  var el=document.getElementById('kbList');if(!el)return;
  el.innerHTML=kbState.length?kbState.map(function(f,i){
    return '<div class="row" style="align-items:center;margin:6px 0"><div>▤ '+esc(f.name)
      +' <span class="muted">('+Math.max(1,Math.round((f.text||'').length/1024))+' KB de texto)</span></div>'
      +'<div style="flex:0 0 auto"><button class="btn danger small" onclick="removeKnowledgeFile('+i+')">Remover</button></div></div>';
  }).join('')+'<p class="muted">'+kbState.length+' de 10 arquivos. Clique em Salvar para gravar.</p>'
    :'<p class="muted">Nenhum arquivo ainda.</p>';
}
function removeKnowledgeFile(i){kbState.splice(i,1);renderKbList()}
function addKnowledgeFiles(input){
  var files=Array.prototype.slice.call(input.files||[]);
  var room=10-kbState.length;
  if(files.length>room){toast('Limite de 10 arquivos na base. Remova algum antes.');files=files.slice(0,room)}
  var pending=files.length;
  if(!pending)return;
  files.forEach(function(file){
    var reader=new FileReader();
    reader.onload=function(){
      kbState.push({name:file.name,size:file.size,text:String(reader.result||'').slice(0,120000)});
      if(--pending===0){renderKbList();toast('Arquivo(s) adicionado(s). Clique em Salvar.')}
    };
    reader.onerror=function(){if(--pending===0)renderKbList();toast('Não consegui ler '+file.name)};
    reader.readAsText(file);
  });
  input.value='';
}
var aiAccountSelection=null;
function toggleAiAccount(key,on){
  if(aiAccountSelection===null)aiAccountSelection=[];
  aiAccountSelection=on?aiAccountSelection.concat([key]):aiAccountSelection.filter(function(k){return k!==key});
}
function saveAi(){
  saveIntegration({ai:{enabled:document.getElementById('aiEnabled').checked,
    provider:document.getElementById('aiProvider').value,
    apiKey:document.getElementById('aiKey').value,
    model:document.getElementById('aiModel').value,
    instructions:document.getElementById('aiInstructions').value,
    goal:document.getElementById('aiGoal').value,
    knowledge:document.getElementById('aiKnowledge').value,
    knowledgeFiles:kbState,
    channels:{instagram:document.getElementById('aiCh_instagram').checked,
      comments:document.getElementById('aiCh_comments').checked,
      whatsapp:document.getElementById('aiCh_whatsapp').checked,
      messenger:document.getElementById('aiCh_messenger').checked},
    accountKeys:aiAccountSelection||[]}},
    'Pronto! Agente de IA salvo.');
}
function saveCrmProviders(){
  saveIntegration({crmProviders:{
    rdstation:{apiKey:document.getElementById('rdApiKey').value,
      conversion:document.getElementById('rdConversion').value},
    mailchimp:{apiKey:document.getElementById('mcApiKey').value,
      listId:document.getElementById('mcListId').value},
    activecampaign:{accountUrl:document.getElementById('acUrl').value,
      apiToken:document.getElementById('acToken').value,
      tag:document.getElementById('acTag').value},
    leadlovers:{token:document.getElementById('llToken').value,
      machineCode:document.getElementById('llMachine').value,
      sequenceCode:document.getElementById('llSequence').value}}},
    'Pronto! Integrações de CRM salvas.');
}
async function testCrmProvider(provider){
  try{
    await api(scoped('/api/crm/test'),{method:'POST',body:JSON.stringify({provider:provider})});
    toast('Lead de teste enviado! Confira lá na plataforma.');
  }catch(e){toast(e.message)}
}
function saveDest(dest){
  var body={};body[dest]={url:document.getElementById(dest+'Url').value};
  if(dest==='crm')body.crm.provider=document.getElementById('crmProvider').value;
  saveIntegration(body,'Pronto! Conexão salva.');
}
function saveAttendance(){
  var days=[0,1,2,3,4,5,6].filter(function(d){return document.getElementById('bhDay_'+d).checked});
  saveIntegration({
    followUp:{enabled:document.getElementById('fuEnabled').checked,
      hours:Number(document.getElementById('fuHours').value)||4,
      message:document.getElementById('fuMessage').value},
    businessHours:{enabled:document.getElementById('bhEnabled').checked,
      start:document.getElementById('bhStart').value,end:document.getElementById('bhEnd').value,
      days:days,message:document.getElementById('bhMessage').value},
    quickReplies:document.getElementById('quickReplies').value.split('\\n').map(function(q){return q.trim()}).filter(Boolean)},
    'Pronto! Atendimento salvo.');
}
function saveCalendar(){
  saveIntegration({calendar:{link:document.getElementById('calLink').value,icalUrl:document.getElementById('calIcal').value,calendlyToken:document.getElementById('calCalendlyToken').value,calendlyEventType:document.getElementById('calCalendlyEvent').value}},'Pronto! Agenda salva.');
}
async function testIntegration(kind){
  try{
    var d=await api(scoped('/api/integrations/'+kind+'/test'),{method:'POST',body:'{}'});
    toast(kind==='webhook'?'Teste enviado! A outra ferramenta recebeu os dados.'
      :kind==='whatsapp'?('WhatsApp conectado'+(d.displayPhoneNumber?': '+d.displayPhoneNumber:'')+'.')
      :'Agente de IA conectado e funcionando.');
  }catch(e){toast(e.message)}
}

function money(v){return 'R$ '+Number(v||0).toLocaleString('pt-BR',{minimumFractionDigits:2})}
function payStatusBadge(st){
  var map={PENDING:['Aguardando pagamento','off'],CONFIRMED:['Confirmado','on'],CHECKOUT_PAID:['Confirmado','on'],RECEIVED:['Recebido','on'],
    RECEIVED_IN_CASH:['Recebido','on'],OVERDUE:['Vencido','off'],REFUNDED:['Estornado','off'],
    active:['Aprovado / Ativo','on'],pending:['Aguardando pagamento','warn'],past_due:['Em atraso','off'],cancelled:['Cancelada','off'],refunded:['Estornada','off']};
  var m=map[st]||[st||'—','neutral'];
  return '<span class="badge '+m[1]+'">● '+esc(m[0])+'</span>';
}
async function viewBilling(el){
  var d=await api(scoped('/api/admin/billing'));var b=d.billing;var wa=b.workspaceAsaas||{};
  var active=d.subscriptions.filter(function(x){return x.status==='active'}).length;
  var pending=d.subscriptions.filter(function(x){return x.status==='pending'}).length;
  var overdue=d.subscriptions.filter(function(x){return x.status==='past_due'}).length;
  el.innerHTML='<h1>Financeiro</h1>'
    +'<p class="subtitle">Assinaturas mensais via Asaas. O status das faturas atualiza em tempo real pelo webhook — pagamento confirmado ativa a conta do cliente automaticamente.</p>'
    +'<div class="grid"><div class="card"><div class="muted">Assinaturas ativas</div><div class="metric">'+active+'</div></div>'
    +'<div class="card"><div class="muted">Aguardando pagamento</div><div class="metric">'+pending+'</div></div>'
    +'<div class="card"><div class="muted">Em atraso</div><div class="metric">'+overdue+'</div></div>'
    +'<div class="card"><div class="muted">Receita mensal prevista</div><div class="metric" style="font-size:26px">'+money(d.subscriptions.filter(function(x){return x.status===\'active\'}).reduce(function(a,x){return a+(Number(x.value)||0)},0))+'</div></div></div>'

    +'<div class="card" style="margin:16px 0"><h2>Configuração do Asaas '+infoBtn('financeiro-asaas',{url:b.webhookUrl})+'</h2>'
    +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:10px 0">'
    +'<input type="checkbox" id="billEnabled" style="width:auto;margin:0"'+(b.enabled?' checked':'')+'> Cadastro online com checkout liberado</label>'
    +'<div class="row"><div><label>Ambiente</label><select id="billEnv">'
    +'<option value="sandbox"'+(b.environment==='sandbox'?' selected':'')+'>Sandbox (testes)</option>'
    +'<option value="production"'+(b.environment==='production'?' selected':'')+'>Produção (dinheiro real)</option></select></div>'
    +'<div><label>Nome do plano legado</label><input id="billPlanName" value="'+esc(b.planName)+'"></div>'
    +'<div><label>Valor legado (R$)</label><input id="billPlanValue" type="number" step="0.01" min="1" value="'+esc(b.planValue)+'"></div></div>'
    +'<p class="muted" style="line-height:1.6">Nome/valor legados só identificam assinaturas antigas. Os planos vendidos são os três abaixo.</p>'
    +'<label>Chave de API do Asaas</label><input id="billApiKey" type="password" autocomplete="off" placeholder="'
    +(b.hasApiKey?'Chave configurada — deixe vazio para manter':'$aact_... (Integrações → API no painel do Asaas)')+'">'
    +'<label>Token do webhook</label><input id="billWebhookToken" type="password" autocomplete="off" placeholder="'
    +(b.hasWebhookToken?'Token configurado — deixe vazio para manter':'Crie um token e use o mesmo no webhook do Asaas')+'">'
    +(wa.hasApiKey
      ? '<div style="border:1px solid var(--border,#dbe3ee);border-radius:12px;padding:14px;margin:14px 0">'
        +'<strong>Reaproveitar a chave já preenchida</strong>'
        +'<p class="muted" style="line-height:1.6;margin:6px 0">O card Asaas em Integrações do espaço <strong>'+esc(wa.workspaceName||'')+'</strong> já tem chave'
        +(wa.hasWebhookToken?' e token de webhook':'')+' ('+(wa.environment==='production'?'Produção':'Sandbox')+'). '
        +'Copie para cá sem precisar colar de novo — a chave não é exibida.</p>'
        +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:8px 0">'
        +'<input type="checkbox" id="copyEnableSignup" style="width:auto;margin:0"> Também ligar o cadastro online com checkout</label>'
        +'<button class="btn ghost" onclick="copyBillingAsaas()">Usar a mesma chave do card Asaas</button></div>'
      : '<p class="muted" style="line-height:1.6">Dica: se você já preencheu o card Asaas em Integrações, selecione aquele espaço no topo e esta tela oferece reaproveitar a mesma chave aqui.</p>')
    +'<h3 style="margin:20px 0 6px">Planos da plataforma '+infoBtn('planos-extras')+'</h3>'
    +'<p class="muted" style="line-height:1.6">Essencial, IA (destaque) e Pro — contatos ilimitados, sem custo por contato, em todos. Limites valem só para a IA integrada; a chave própria do cliente nunca é bloqueada.</p>'
    +'<div id="planCatalog">'+(b.planCatalog||[]).map(function(p,i){
        return '<div class="card" style="box-shadow:none;margin-bottom:10px" data-catalog-plan="'+esc(p.id)+'">'
          +'<div class="row"><div><label>Nome</label><input data-cat-name="'+i+'" value="'+esc(p.name)+'"></div>'
          +'<div><label>Preço/mês (R$)</label><input data-cat-value="'+i+'" type="number" step="0.01" min="1" value="'+esc(p.value)+'"></div>'
          +'<div><label>Tokens IA integrada/mês</label><input data-cat-tokens="'+i+'" type="number" min="0" step="1000" value="'+esc(p.monthlyTokens||0)+'"></div>'
          +'<div><label>Imagens IA/mês</label><input data-cat-images="'+i+'" type="number" min="0" value="'+esc(p.monthlyImages||0)+'"></div></div>'
          +'<div class="row"><div><label>Contas Instagram</label><input data-cat-ig="'+i+'" type="number" min="1" max="10" value="'+esc(p.maxInstagramAccounts||1)+'"></div>'
          +'<div><label>Contas WhatsApp</label><input data-cat-wa="'+i+'" type="number" min="1" max="10" value="'+esc(p.maxWhatsappAccounts||1)+'"></div>'
          +'<div><label>Páginas Facebook</label><input data-cat-fb="'+i+'" type="number" min="1" max="10" value="'+esc(p.maxFacebookPages||1)+'"></div></div>'
          +'<label>Descrição</label><input data-cat-desc="'+i+'" value="'+esc(p.description||'')+'">'
          +'<div style="display:flex;gap:16px;flex-wrap:wrap;margin-top:10px">'
          +'<label style="display:flex;gap:7px;align-items:center;cursor:pointer"><input type="checkbox" data-cat-included="'+i+'" style="width:auto;margin:0"'+(p.aiIncluded?' checked':'')+'> IA integrada</label>'
          +'<label style="display:flex;gap:7px;align-items:center;cursor:pointer"><input type="checkbox" data-cat-posts="'+i+'" style="width:auto;margin:0"'+(p.aiPosts?' checked':'')+'> Posts com IA</label>'
          +'<label style="display:flex;gap:7px;align-items:center;cursor:pointer"><input type="checkbox" data-cat-featured="'+i+'" style="width:auto;margin:0"'+(p.featured?' checked':'')+'> Destaque</label></div></div>';
      }).join('')+'</div>'
    +'<h3 style="margin:20px 0 6px">Criativos com IA (token do admin) '+infoBtn('criativos-ia')+'</h3>'
    +'<div class="row"><div><label>Provedor</label><select id="creativeProvider" onchange="loadCreativeModels()">'
    +'<option value="gemini"'+(b.creativeAi.provider==='gemini'?' selected':'')+'>Google Gemini</option>'
    +'<option value="openai"'+(b.creativeAi.provider==='openai'?' selected':'')+'>OpenAI (ChatGPT)</option>'
    +'<option value="claude"'+(b.creativeAi.provider==='claude'?' selected':'')+'>Anthropic Claude (só legenda)</option></select></div>'
    +'<div><label>Modelo de imagem</label>'
    +'<div style="display:flex;gap:8px;flex-wrap:wrap"><select id="creativeModel" style="flex:1;min-width:200px">'
    +'<option value="">Automático (recomendado)</option></select>'
    +'<button class="btn ghost small" type="button" onclick="loadCreativeModels()">↻ Atualizar lista</button></div>'
    +'<input type="hidden" id="creativeModelSaved" value="'+esc(b.creativeAi.model||'')+'">'
    +'<p class="muted" id="creativeModelInfo" style="line-height:1.6;margin:4px 0 0">Em uso agora: <strong>'
    +esc(b.creativeAi.effectiveModel||'')+'</strong>'+(b.creativeAi.model?'':' (automático)')+'</p></div></div>'
    +'<label>Token/chave de API</label><input id="creativeApiKey" type="password" autocomplete="off" placeholder="'
    +(b.creativeAi.hasApiKey?'Token configurado — deixe vazio para manter':'Cole o token do provedor')+'">'
    +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:10px 0">'
    +'<input type="checkbox" id="creativeUseAgent" style="width:auto;margin:0"'+(b.creativeAi.useAgentToken?' checked':'')+'> Se não houver token aqui, usar o token do agente de IA</label>'
    +'<h3 style="margin:20px 0 6px">Login social (Google) '+infoBtn('google-login',{url:b.social.googleRedirectUri})+'</h3>'
    +'<label>Google Client ID</label><input id="googleClientId" value="'+esc(b.social.googleClientId)+'" placeholder="...apps.googleusercontent.com">'
    +'<label>Google Client Secret</label><input id="googleClientSecret" type="password" autocomplete="off" placeholder="'
    +(b.social.hasGoogleSecret?'Segredo configurado — deixe vazio para manter':'GOCSPX-...')+'">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:16px">'
    +'<button class="btn" onclick="saveBilling()">Salvar configuração</button>'
    +'<button class="btn ghost" onclick="testBilling()">Testar conexão</button>'
    +'<button class="btn ghost" onclick="syncBilling()">Sincronizar faturas</button></div></div>'

    +'<div class="card" style="margin-bottom:16px"><h2>Assinaturas '+infoBtn('assinaturas')+'</h2>'
    +(b.lastSync?'<p class="muted">Última sincronização com o Asaas: '+esc(new Date(b.lastSync.at).toLocaleString('pt-BR'))
      +' · '+esc(b.lastSync.checked)+' assinatura(s) verificada(s), '+esc(b.lastSync.activated)+' ativada(s) ('+esc(b.lastSync.environment)+').</p>'
      :'<p class="muted">Sincronização automática ligada: pagamento confirmado ativa a conta sozinho; se algo ficar pendente, use “Verificar pagamento agora”.</p>')
    +(d.subscriptions.length?'<div style="overflow-x:auto"><table><tr><th>Cliente</th><th>Status</th><th>Valor</th><th>Próximo vencimento</th><th>Última fatura</th><th>Automações</th><th>Ações</th></tr>'
      +d.subscriptions.map(function(x){
        var statusBadge=(x.status==='active'&&x.workspaceActive)?payStatusBadge('active')
          :(x.status==='active'?'<span class="badge off">● Desativado</span>':payStatusBadge(x.status));
        var diag=x.lastSyncAt?'<div class="muted" style="font-size:12px;margin-top:4px;max-width:280px">Verificado em '
          +esc(new Date(x.lastSyncAt).toLocaleString('pt-BR'))+': '+esc(x.lastSyncResult||'')
          +(x.lastSyncError?'<br>Diagnóstico: '+esc(x.lastSyncError):'')+'</div>':'';
        return '<tr><td><strong>'+esc(x.workspaceName)+'</strong></td><td>'+statusBadge+diag+'</td>'
          +'<td>'+money(x.value)+'/mês</td><td>'+esc(x.nextDueDate||'—')+'</td>'
          +'<td>'+payStatusBadge(x.lastPaymentStatus)+'</td>'
          +'<td>'+(x.billingBlock?'<span class="badge off">⏸ Pausadas</span>'
            :(x.manualUnlockUntil&&new Date(x.manualUnlockUntil)>new Date()?'<span class="badge warn">Liberado manual</span>':'<span class="badge on">● Rodando</span>'))+'</td>'
          +'<td style="white-space:nowrap"><button class="btn small" data-id="'+x.workspaceId+'" onclick="verifyBillingPayment(this)">Verificar pagamento agora</button> '
          +'<button class="btn ghost small" data-id="'+x.workspaceId+'" onclick="manualUnlockClient(this.dataset.id)">Liberar 7 dias</button> '
          +(x.manualBlock?'<button class="btn ghost small" data-id="'+x.workspaceId+'" onclick="manualBlockClient(this.dataset.id,false)">Desbloquear</button>'
            :'<button class="btn danger small" data-id="'+x.workspaceId+'" onclick="manualBlockClient(this.dataset.id,true)">Bloquear</button>')
          +'</td></tr>';
      }).join('')+'</table></div>'
      :'<p class="muted">Nenhuma assinatura ainda. Libere o cadastro online e compartilhe a página /cadastro.</p>')
    +'</div>'

    +'<div class="card"><h2>Faturas recentes</h2>'
    +(d.payments.length?'<table><tr><th>Cliente</th><th>Status</th><th>Valor</th><th>Vencimento</th><th>Forma</th><th></th></tr>'
      +d.payments.map(function(p){
        return '<tr><td><strong>'+esc(p.workspaceName)+'</strong></td><td>'+payStatusBadge(p.status)+'</td>'
          +'<td>'+money(p.value)+'</td><td>'+esc(p.dueDate||'—')+'</td><td>'+esc(p.billingType||'—')+'</td>'
          +'<td>'+(p.invoiceUrl?'<a href="'+esc(p.invoiceUrl)+'" target="_blank" rel="noopener">Abrir fatura</a>':'')+'</td></tr>';
      }).join('')+'</table>'
      :'<p class="muted">Nenhuma fatura ainda.</p>')
    +'</div>';
  loadCreativeModels();
}
async function loadCreativeModels(){
  var sel=document.getElementById('creativeModel');if(!sel)return;
  var provider=document.getElementById('creativeProvider').value;
  var info=document.getElementById('creativeModelInfo');
  if(provider==='claude'){
    sel.innerHTML='<option value="">Claude não gera imagem (só legenda)</option>';
    if(info)info.textContent='Para gerar imagem, escolha Gemini ou OpenAI.';
    return;
  }
  try{
    var d=await api(scoped('/api/ai/image-models?provider='+encodeURIComponent(provider)));
    var current=d.currentModel||'';
    var list=(d.models||[]).slice();
    if(current&&list.indexOf(current)<0)list.unshift(current);
    sel.innerHTML='<option value="">Automático (recomendado) — melhor disponível</option>'
      +list.map(function(m){return '<option value="'+esc(m)+'"'+(m===current?' selected':'')+'>'+esc(m)+'</option>'}).join('');
    sel.value=current;
    if(info)info.innerHTML='Em uso agora: <strong>'+esc(d.effectiveModel)+'</strong>'
      +(current?'':' · automático (melhor disponível, com fallback)')
      +(d.source==='api'?' · lista buscada na API do provedor':'')
      +(d.error?'<br>'+esc(d.error):'');
  }catch(e){
    if(info)info.textContent='Não consegui buscar a lista agora; o automático continua funcionando.';
  }
}
function collectPlanCatalog(){
  var plans=[];var cards=document.querySelectorAll('[data-catalog-plan]');
  cards.forEach(function(card,i){
    var q=function(sel){return card.querySelector(sel)};
    var name=q('[data-cat-name]').value.trim();
    var value=Number(q('[data-cat-value]').value)||0;
    if(name&&value>0)plans.push({id:card.getAttribute('data-catalog-plan'),name:name,value:value,
      description:q('[data-cat-desc]').value.trim(),
      monthlyTokens:Number(q('[data-cat-tokens]').value)||0,
      monthlyImages:Number(q('[data-cat-images]').value)||0,
      maxInstagramAccounts:Number(q('[data-cat-ig]').value)||1,maxWhatsappAccounts:Number(q('[data-cat-wa]').value)||1,maxFacebookPages:Number(q('[data-cat-fb]').value)||1,
      aiIncluded:q('[data-cat-included]').checked,aiPosts:q('[data-cat-posts]').checked,
      featured:q('[data-cat-featured]').checked});
  });
  return plans;
}
async function saveBilling(){
  try{
    await api('/api/admin/billing',{method:'PUT',body:JSON.stringify({
      enabled:document.getElementById('billEnabled').checked,
      environment:document.getElementById('billEnv').value,
      planName:document.getElementById('billPlanName').value,
      planValue:Number(document.getElementById('billPlanValue').value),
      apiKey:document.getElementById('billApiKey').value,
      webhookToken:document.getElementById('billWebhookToken').value,
      planCatalog:collectPlanCatalog(),
      googleClientId:document.getElementById('googleClientId').value,
      googleClientSecret:document.getElementById('googleClientSecret').value,
      creativeAi:{provider:document.getElementById('creativeProvider').value,
        model:document.getElementById('creativeModel').value,
        apiKey:document.getElementById('creativeApiKey').value,
        useAgentToken:document.getElementById('creativeUseAgent').checked}})});
    toast('Configuração do Asaas salva.');render();
  }catch(e){toast(e.message)}
}
async function testBilling(){
  try{var d=await api('/api/admin/billing/test',{method:'POST',body:JSON.stringify({apiKey:document.getElementById('billApiKey').value,environment:document.getElementById('billEnv').value})});
    toast('Asaas conectado ('+(d.environment==='production'?'produção':'sandbox')+').')}
  catch(e){toast(e.message)}
}
async function copyBillingAsaas(){
  var enable=document.getElementById('copyEnableSignup').checked;
  if(!confirm('Copiar a chave, o token e o ambiente do card Asaas de Integrações para a assinatura aqui do Financeiro? Isso substitui o que estiver preenchido aqui.'+(enable?' O cadastro online também será ligado.':'')))return;
  try{var d=await api(scoped('/api/admin/billing/copy-from-workspace'),{method:'POST',body:JSON.stringify({enableSignup:enable})});
    toast('Chave reaproveitada do espaço '+d.workspaceName+' ('+(d.environment==='production'?'produção':'sandbox')+'). Agora clique em Testar conexão.'+(d.enabled?'':' Depois ligue o cadastro online e salve.'));
    render();
  }catch(e){toast(e.message)}
}
async function syncBilling(){
  try{var d=await api('/api/admin/billing/sync',{method:'POST',body:'{}'});
    toast('Sincronizado: '+d.updated+' fatura(s) conferida(s), '+(d.activated||0)+' assinatura(s) ativada(s).');render()}
  catch(e){toast(e.message)}
}
async function verifyBillingPayment(btn){
  var id=btn.dataset.id;btn.disabled=true;btn.textContent='Verificando no Asaas…';
  try{var d=await api('/api/admin/billing/verify',{method:'POST',body:JSON.stringify({workspaceId:id})});
    toast(d.message);render()}
  catch(e){toast(e.message);btn.disabled=false;btn.textContent='Verificar pagamento agora'}
}


function fmtNum(n){return Number(n||0).toLocaleString('pt-BR')}
function fmtUsd(n){return 'US$ '+Number(n||0).toFixed(2).replace('.',',')}
function fmtBrl(n){return 'R$ '+Number(n||0).toFixed(2).replace('.',',')}
async function viewUsage(el){
  var month=new URLSearchParams(location.search).get('month')||'';
  var d=await api('/api/usage'+(month?'?month='+month:''));
  var tot={totalTokens:0,images:0,whatsappSent:0,whatsappReceived:0,costUsd:0,costBrl:0,aiCalls:0};
  d.workspaces.forEach(function(w){var s=w.summary;tot.totalTokens+=s.totalTokens;tot.images+=s.images;
    tot.whatsappSent+=s.whatsappSent;tot.whatsappReceived+=s.whatsappReceived;tot.costUsd+=s.costUsd;
    tot.costBrl+=s.costBrl;tot.aiCalls+=s.aiCalls});
  var html='<h1 style="margin-bottom:8px">Uso e custos '+infoBtn('uso-custos')+'</h1><p class="muted" style="line-height:1.65;margin:0 0 6px;max-width:860px">Consumo do mês '+esc(d.month)+' medido pela plataforma: tokens reais que o Gemini/OpenAI/Claude reportam a cada resposta, imagens geradas e mensagens de WhatsApp. Custo é estimativa pelos preços configurados abaixo (a fatura oficial é a do provedor/Meta).</p>'
    +'<div class="grid" style="margin:18px 0 22px">'
    +metric(fmtNum(tot.totalTokens),'Tokens de IA no mês',fmtNum(tot.aiCalls)+' respostas do agente/legendas')
    +metric(fmtNum(tot.images),'Imagens geradas com IA','')
    +metric(fmtNum(tot.whatsappSent),'WhatsApp enviadas',fmtNum(tot.whatsappReceived)+' recebidas')
    +metric(fmtBrl(tot.costBrl),'Custo estimado no mês',fmtUsd(tot.costUsd))
    +'</div>';
  html+='<div class="card" style="margin-top:6px;padding:22px"><h2 style="margin:0 0 16px">Por cliente</h2><div class="table-wrap"><table><thead><tr>'
    +'<th>Cliente</th><th>Plano / IA integrada</th><th>Tokens (entrada/saída)</th><th>Imagens</th><th>WhatsApp env./rec.</th><th>Custo est.</th>'
    +(isAdmin()?'<th>Limite tokens/mês</th><th>Limite imagens/mês</th><th>Limite WhatsApp/mês</th>':'')
    +'</tr></thead><tbody>';
  d.workspaces.forEach(function(w){var s=w.summary,l=w.limits||{},u=w.aiUsage||{};
    var planCell=u.unlimited?'Sem limite de plano'
      :(!u.aiIncluded?esc(u.planName||w.planName||'—')+' · IA com chave própria'
      :esc(u.planName||'—')+'<br>'+fmtNum(u.usedTokens)+' / '+fmtNum(u.monthlyTokens)+' tokens ('+(u.tokensPct||0)+'%)'
        +'<br>'+fmtNum(u.usedImages)+' / '+fmtNum(u.monthlyImages)+' imagens ('+(u.imagesPct||0)+'%)');
    html+='<tr><td><strong>'+esc(w.name)+'</strong></td><td>'+planCell+'</td>'
      +'<td>'+fmtNum(s.totalTokens)+' <span class="muted">('+fmtNum(s.inputTokens)+' / '+fmtNum(s.outputTokens)+')</span></td>'
      +'<td>'+fmtNum(s.images)+'</td><td>'+fmtNum(s.whatsappSent)+' / '+fmtNum(s.whatsappReceived)+'</td>'
      +'<td>'+fmtBrl(s.costBrl)+'<br><span class="muted">'+fmtUsd(s.costUsd)+'</span></td>';
    if(isAdmin()){
      html+='<td><input data-limit="'+esc(w.id)+':monthlyTokens" type="number" min="0" value="'+(l.monthlyTokens||0)+'" style="width:110px"></td>'
        +'<td><input data-limit="'+esc(w.id)+':monthlyImages" type="number" min="0" value="'+(l.monthlyImages||0)+'" style="width:90px"></td>'
        +'<td><input data-limit="'+esc(w.id)+':monthlyWhatsapp" type="number" min="0" value="'+(l.monthlyWhatsapp||0)+'" style="width:100px"></td>';
    }
    html+='</tr>'});
  html+='</tbody></table></div>'
    +'<p class="muted">Limites de tokens/imagens valem só para a IA integrada do plano. Quem usa a própria chave de IA não é bloqueado. Contatos ilimitados, sem custo por contato.</p>'
    +(isAdmin()?'<p class="muted">Limite manual 0 = sem limite extra. Ao atingir, a IA integrada/WhatsApp daquele cliente param até o mês seguinte.</p>':'')
    +'</div>';
  if(isAdmin()){
    var p=d.prices;
    html+='<div class="card" style="margin-top:22px;padding:22px"><h2 style="margin:0 0 16px">Preços para estimativa (US$) '+infoBtn('precos-uso')+'</h2><div class="grid" style="margin-bottom:16px">'
      +'<div><label>Gemini entrada / 1M tokens</label><input id="priceGeminiIn" type="number" step="0.01" value="'+p.geminiInputPer1M+'"></div>'
      +'<div><label>Gemini saída / 1M tokens</label><input id="priceGeminiOut" type="number" step="0.01" value="'+p.geminiOutputPer1M+'"></div>'
      +'<div><label>Imagem gerada (cada)</label><input id="priceImage" type="number" step="0.001" value="'+p.imageEach+'"></div>'
      +'<div><label>WhatsApp enviada (cada)</label><input id="priceWa" type="number" step="0.001" value="'+p.whatsappPerMessage+'"></div>'
      +'<div><label>Dólar (R$)</label><input id="priceUsdBrl" type="number" step="0.01" value="'+p.usdBrl+'"></div>'
      +'</div><button class="btn" onclick="saveUsage()">Salvar preços e limites</button></div>';
  }
  el.innerHTML=html;
}
async function saveUsage(){
  var limits={};
  document.querySelectorAll('[data-limit]').forEach(function(inp){
    var parts=inp.getAttribute('data-limit').split(':');
    if(!limits[parts[0]])limits[parts[0]]={workspaceId:parts[0]};
    limits[parts[0]][parts[1]]=Number(inp.value)||0;
  });
  await api('/api/usage',{method:'PUT',body:JSON.stringify({
    prices:{geminiInputPer1M:Number(document.getElementById('priceGeminiIn').value)||0,
      geminiOutputPer1M:Number(document.getElementById('priceGeminiOut').value)||0,
      imageEach:Number(document.getElementById('priceImage').value)||0,
      whatsappPerMessage:Number(document.getElementById('priceWa').value)||0,
      usdBrl:Number(document.getElementById('priceUsdBrl').value)||0},
    limits:Object.values(limits)})});
  toast('Preços e limites salvos.');render();
}

async function viewSubscription(el){
  var d=await api(scoped('/api/subscription'));var sub=d.subscription;
  el.innerHTML='<h1>Minha assinatura '+infoBtn('assinatura-cliente')+'</h1>'
    +'<p class="subtitle">Seu plano mensal da Techne Automações, faturas e opções de troca ou cancelamento.</p>'
    +(d.billingBlock?'<div class="banner err">'+esc(d.billingBlock.message)+' Pague a fatura em aberto abaixo ou fale com a Techne.</div>':'')
    +(!d.billingBlock&&d.manualUnlockUntil&&new Date(d.manualUnlockUntil)>new Date()
      ?'<div class="banner">Suas automações foram liberadas manualmente pela Techne até <strong>'+fmtDate(d.manualUnlockUntil)+'</strong>. Regularize a assinatura para não pausar de novo.</div>':'')
    +(sub?'<div class="card" style="margin-bottom:16px"><h2>'+esc(sub.planName||'Plano mensal')+'</h2>'
      +'<p>'+payStatusBadge(sub.status)+' <strong>'+money(sub.value)+'/mês</strong>'
      +(sub.nextDueDate?' · próximo vencimento: <strong>'+esc(sub.nextDueDate)+'</strong>':'')+'</p>'
      +(sub.status!=='cancelled'
        ?'<button class="btn ghost" onclick="cancelSubscription()">Cancelar assinatura</button>'
        :'<p class="muted">Assinatura cancelada. Para voltar, escolha um plano abaixo.</p>')
      +'</div>'
      :'<div class="card" style="margin-bottom:16px"><p class="muted">Nenhuma assinatura ativa nesta conta. '
        +'Se você é cliente da Techne, fale com a gente para ativar.</p></div>')
    +(d.aiUsage&&!d.aiUsage.unlimited
      ?'<div class="card" style="margin-bottom:16px"><h2>Uso da IA integrada neste mês</h2>'
        +(d.aiUsage.aiIncluded
          ?'<p><strong>'+fmtNum(d.aiUsage.usedTokens)+'</strong> de '+fmtNum(d.aiUsage.monthlyTokens)+' tokens ('+d.aiUsage.tokensPct+'%)'
            +' · <strong>'+fmtNum(d.aiUsage.usedImages)+'</strong> de '+fmtNum(d.aiUsage.monthlyImages)+' imagens ('+d.aiUsage.imagesPct+'%)</p>'
            +'<div style="height:10px;background:var(--line);border-radius:99px;overflow:hidden"><div style="height:100%;width:'+d.aiUsage.tokensPct+'%;background:var(--accent)"></div></div>'
            +'<p class="muted" style="line-height:1.6">Ao atingir o limite, a IA integrada pausa até o mês seguinte. Para continuar, faça upgrade ou cadastre sua própria chave em Integrações — ela nunca é bloqueada.</p>'
          :'<p class="muted" style="line-height:1.6">Seu plano usa a sua própria chave de IA (sem limite da plataforma). Nos planos IA e Pro a IA já vem integrada.</p>')
        +'</div>'
      :'')
    +'<div class="card" style="margin-bottom:16px"><h2>Planos disponíveis</h2>'
    +'<p class="muted">Contatos ilimitados, sem custo por contato, em todos os planos.</p>'
    +'<div class="grid">'+d.plans.map(function(p){
        var current=sub&&sub.status!=='cancelled'&&(sub.planId?p.id===sub.planId:Number(sub.value)===Number(p.value));
        return '<div class="card" style="box-shadow:none'+(p.featured?';border:2px solid var(--accent)':'')+'">'
          +(p.featured?'<span class="badge on">★ Mais escolhido</span> ':'')
          +'<div style="font-weight:850">'+esc(p.name)+'</div>'
          +'<div class="metric" style="font-size:26px">'+money(p.value)+'<span style="font-size:14px;color:var(--muted)">/mês</span></div>'
          +(p.description?'<p class="muted">'+esc(p.description)+'</p>':'')
          +((p.features||[]).length?'<ul style="margin:10px 0;padding-left:18px;line-height:1.7">'+p.features.map(function(f){return '<li>'+esc(f)+'</li>'}).join('')+'</ul>':'')
          +(current?'<span class="badge on">● Plano atual</span>'
            :'<button class="btn small" onclick="changePlan(\\''+p.id+'\\')">'
              +((sub&&Number(p.value)>Number(sub.value))?'Fazer upgrade':'Mudar para este plano')+'</button>')
          +'</div>';
      }).join('')+'</div></div>'
    +'<div class="card"><h2>Suas faturas</h2>'
    +(d.payments.length?'<table><tr><th>Status</th><th>Valor</th><th>Vencimento</th><th>Forma</th><th></th></tr>'
      +d.payments.map(function(p){
        return '<tr><td>'+payStatusBadge(p.status)+'</td><td>'+money(p.value)+'</td><td>'+esc(p.dueDate||'—')+'</td>'
          +'<td>'+esc(p.billingType||'—')+'</td>'
          +'<td>'+(p.invoiceUrl?'<a href="'+esc(p.invoiceUrl)+'" target="_blank" rel="noopener">Abrir fatura</a>':'')+'</td></tr>';
      }).join('')+'</table>'
      :'<p class="muted">Nenhuma fatura ainda.</p>')
    +'</div>';
}
async function cancelSubscription(){
  if(!confirm('Cancelar sua assinatura? Você mantém o acesso até o fim do período já pago.'))return;
  try{var d=await api(scoped('/api/subscription/cancel'),{method:'POST',body:'{}'});
    toast(d.message);render()}
  catch(e){toast(e.message)}
}
async function changePlan(planId){
  if(!confirm('Mudar de plano? O novo valor vale já na próxima fatura.'))return;
  try{var d=await api(scoped('/api/subscription/change-plan'),{method:'POST',body:JSON.stringify({planId:planId})});
    toast(d.message);render()}
  catch(e){toast(e.message)}
}

var BC_STATUS={rascunho:['Rascunho','neutral'],agendado:['Agendado','neutral'],enviando:['Enviando...','neutral'],
  enviado:['Enviado','on'],erro:['Erro','off'],cancelado:['Cancelado','off']};
var PROSPECT_STATUS={encontrada:['Encontrada','neutral'],importada:['Importada','neutral'],
  abordada:['Abordada','neutral'],respondeu:['Respondeu','on'],interessada:['Interessada','on'],
  descartada:['Descartada','off'],bloqueada:['Bloqueada (opt-out)','off']};
async function viewProspecting(el){
  var d=await api(scoped('/api/prospecting'+(state.prospectSearchId?'?searchId='+encodeURIComponent(state.prospectSearchId):'')));var prof=state.prospectProfile||{};
  if(!state.prospectSel)state.prospectSel=[];
  var c=d.counters;
  var rows=d.prospects.map(function(p){
    var st=PROSPECT_STATUS[p.status]||[p.status,'neutral'];
    var checked=state.prospectSel.indexOf(p.id)>=0?' checked':'';
    var disabled=(p.status==='bloqueada'||p.status==='descartada')?' disabled':'';
    return '<tr><td><input type="checkbox" class="prospectCheck" value="'+esc(p.id)+'"'+checked+disabled
      +' onchange="toggleProspect(this)" style="width:auto"></td>'
      +'<td><strong>'+esc(p.name||'—')+'</strong>'+(p.alreadyContact?' <span class="badge neutral">já é contato</span>':'')
      +'<br><span class="muted">'+esc(p.segment||'')+(p.city?' · '+esc(p.city):'')+'</span></td>'
      +'<td>'+esc(p.phone||'—')+(p.phone?(p.whatsappLikely?'<br><span class="badge on">WhatsApp provável</span>'
        :(p.phoneValid?'<br><span class="badge neutral">fixo/sem WhatsApp provável</span>':'<br><span class="badge off">telefone inválido</span>')):'')+'</td>'
      +'<td>'+esc(p.email||'—')+(p.email&&!p.emailValid?'<br><span class="badge off">e-mail inválido</span>':'')
      +(p.website?'<br><a href="'+esc(p.website)+'" target="_blank" rel="noopener">'+esc(p.domain||p.website)+'</a>':'')
      +(p.social?'<br><a href="'+esc(p.social)+'" target="_blank" rel="noopener">perfil/redes</a>':'')+'</td>'
      +'<td><strong>'+esc(p.score)+'</strong>/100</td>'
      +'<td><span class="badge '+st[1]+'">'+esc(st[0])+'</span><br><span class="muted">'+esc(p.source||'')+'</span></td>'
      +'<td><select onchange="setProspectStatus(\\''+p.id+'\\',this.value)" style="min-width:130px">'
      +Object.keys(PROSPECT_STATUS).map(function(s){
          return '<option value="'+s+'"'+(p.status===s?' selected':'')+'>'+PROSPECT_STATUS[s][0]+'</option>'}).join('')
      +'</select></td></tr>';
  }).join('');
  el.innerHTML='<h1>Prospecção com IA '+infoBtn('prospeccao')+'</h1>'
    +'<p class="subtitle">Defina o perfil de empresa que você vende, encontre empresas com contato validado e aborde só quem faz sentido. Quem responder cai no pipeline para o vendedor conversar.</p>'
    +'<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:16px">'
    +metric(c.total,'Empresas encontradas')+metric(c.abordados,'Abordados')
    +metric(c.responderam,'Responderam')+metric(c.byStatus.interessada||0,'Interessadas')+'</div>'
    +'<div class="card" style="margin-bottom:16px"><h2>Buscas salvas</h2>'
    +((d.searches&&d.searches.length)?d.searches.map(function(x){return '<div style="display:flex;gap:9px;align-items:center;flex-wrap:wrap;border-top:1px solid var(--border,#e5e9f0);padding:10px 0"><div style="flex:1;min-width:220px"><strong>'+esc(x.name)+'</strong><br><span class="muted">'+esc(x.segment||'')+(x.region?' · '+esc(x.region):'')+' · '+fmtDate(x.createdAt)+' · '+x.found+' encontrada(s), '+x.imported+' importada(s), '+x.approached+' abordada(s), '+x.replied+' respondeu(ram)</span></div>'
      +'<button class="btn ghost small" data-search-id="'+esc(x.id)+'" onclick="openProspectSearch(this.dataset.searchId)">Reabrir</button>'
      +'<button class="btn ghost small" data-search-id="'+esc(x.id)+'" onclick="repeatProspectSearch(this.dataset.searchId)">Repetir busca</button>'
      +'<button class="btn ghost small" data-search-id="'+esc(x.id)+'" data-search-name="'+esc(x.name)+'" onclick="renameProspectSearch(this.dataset.searchId,this.dataset.searchName)">Renomear</button>'
      +'<button class="btn danger small" data-search-id="'+esc(x.id)+'" onclick="deleteProspectSearch(this.dataset.searchId)">Excluir</button></div>'}).join('')
      +'<button class="btn ghost small" onclick="openProspectSearch()">Ver todas as empresas</button>'
      :'<p class="muted">Nenhuma busca salva ainda. Toda busca no Google Places e lista importada fica salva aqui para continuar depois.</p>')
    +'</div>'
    +'<div class="card" style="margin-bottom:16px"><h2>Perfil que você vende '+infoBtn('prospeccao-busca')+'</h2>'
    +(d.placesConfigured?'':'<div class="banner err">Busca automática ainda não configurada: cadastre a chave do Google Places em Integrações → Google Places. Enquanto isso, importe uma lista abaixo.</div>')
    +'<div class="row"><div><label>Segmento / palavra-chave</label><input id="prSegment" placeholder="Ex.: clínicas e consultórios" value="'+esc(prof.segment||'')+'"></div>'
    +'<div><label>Região / cidade / UF</label><input id="prRegion" placeholder="Ex.: Montes Claros MG" value="'+esc(prof.region||'')+'"></div>'
    +'<div><label>Porte</label><select id="prSize"><option value="">Qualquer porte</option><option>1 a 10 funcionários</option>'
    +'<option>10 a 50 funcionários</option><option>50 a 200 funcionários</option><option>Mais de 200 funcionários</option></select></div>'
    +'<div><label>Quantidade</label><select id="prLimit"><option>10</option><option selected>20</option><option>40</option><option>60</option></select></div></div>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap"><button class="btn" id="prSearchBtn" onclick="searchProspects()">Buscar empresas</button></div>'
    +'<p id="prMsg" class="muted"></p>'
    +'<h3 style="margin:18px 0 6px">Ou importe sua lista</h3>'
    +'<p class="muted">Cole CSV com colunas <code>empresa;telefone;email;cidade;segmento;site</code>. A plataforma valida telefone/e-mail, tira repetidos e bloqueia quem já pediu para sair.</p>'
    +'<textarea id="prCsv" rows="4" placeholder="empresa;telefone;email;cidade;segmento&#10;Clínica Exemplo;31999998888;contato@clinica.com.br;Montes Claros;Clínicas"></textarea>'
    +'<button class="btn ghost" onclick="importProspectsCsv()">Importar lista</button></div>'
    +'<div class="card" style="margin-bottom:16px"><h2>Abordagem '+infoBtn('prospeccao-abordagem')+'</h2>'
    +'<p class="muted" style="line-height:1.6">Selecione as empresas na lista, gere ou escreva a mensagem e crie o rascunho em Disparos. <strong>Nada é enviado automaticamente</strong>: você revisa e envia na tela de Disparos. No primeiro contato pelo WhatsApp, use um <strong>template aprovado pela Meta</strong>.</p>'
    +'<label>O que você oferece (para a IA)</label><input id="prOffer" placeholder="Ex.: automação de atendimento no WhatsApp para clínicas">'
    +'<label>Mensagem (use {nome} e {empresa})</label><textarea id="prMessage" rows="4" data-rich data-vars="nome,empresa" placeholder="Olá! Vi a {empresa} e pensei em uma forma de vocês responderem clientes mais rápido no WhatsApp. Posso te mostrar em 2 minutos?"></textarea>'
    +'<label>Tag ao importar para Contatos (escolha ou crie)</label><input id="prImportTag" list="prTags" placeholder="Ex.: clinicas-moc-2026"><datalist id="prTags">'
    +((d.tags||[]).map(function(t){return '<option value="'+esc(t)+'">'}).join(''))+'</datalist>'
    +'<p class="muted">A tag escolhida entra nos contatos e leads importados, junto da tag padrão prospeccao, sem duplicar.</p>'
    +'<label>Template aprovado da Meta (recomendado no 1º contato)</label><input id="prTemplate" placeholder="Nome do template aprovado (opcional)">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap"><button class="btn ghost" onclick="aiProspectMessage()">Gerar mensagem de abordagem com IA</button>'
    +'<button class="btn" onclick="importSelectedProspects()">Importar selecionadas para Contatos</button>'
    +'<button class="btn" onclick="createProspectApproach()">Criar abordagem (rascunho em Disparos)</button></div>'
    +'<p id="prActionMsg" class="muted"></p></div>'
    +'<div class="card"><h2>Empresas ('+c.total+')</h2>'
    +(d.prospects.length?'<div style="overflow-x:auto"><table><tr><th></th><th>Empresa</th><th>Telefone</th><th>E-mail / site</th><th>Qualidade</th><th>Status</th><th>Mudar status</th></tr>'
      +rows+'</table></div>'
      :'<p class="muted">Nenhuma empresa ainda. Busque pelo perfil acima ou importe uma lista para começar.</p>')
    +'</div>';
}
function toggleProspect(cb){
  if(!state.prospectSel)state.prospectSel=[];
  if(cb.checked){if(state.prospectSel.indexOf(cb.value)<0)state.prospectSel.push(cb.value)}
  else state.prospectSel=state.prospectSel.filter(function(x){return x!==cb.value});
}
function selectedProspects(){
  var ids=(state.prospectSel||[]).slice();
  document.querySelectorAll('.prospectCheck:checked').forEach(function(cb){
    if(ids.indexOf(cb.value)<0)ids.push(cb.value)});
  return ids;
}
async function openProspectSearch(id){
  state.prospectSearchId=id||'';state.prospectSel=[];
  if(id){try{var d=await api(scoped('/api/prospecting'));var x=(d.searches||[]).filter(function(y){return y.id===id})[0];
    if(x)state.prospectProfile={segment:x.segment||'',region:x.region||'',size:x.size||'',limit:x.limit||20};}catch(e){}}
  else state.prospectProfile={};
  render();
}
async function repeatProspectSearch(id){
  try{var d=await api(scoped('/api/prospecting/searches/'+id+'/repeat'),{method:'POST',body:'{}'});
    state.prospectSearchId=id;if(d.search)state.prospectSearchId=d.search.id;toast(d.added+' empresa(s) nova(s), '+d.updated+' atualizada(s). Busca salva.');render();
  }catch(e){toast(e.message)}
}
async function renameProspectSearch(id,current){
  var name=prompt('Nome da busca salva:',current||'');if(!name)return;
  try{await api(scoped('/api/prospecting/searches/'+id+'/rename'),{method:'POST',body:JSON.stringify({name:name})});render()}
  catch(e){toast(e.message)}
}
async function deleteProspectSearch(id){
  if(!confirm('Excluir esta busca salva? As empresas e contatos já importados continuam salvos.'))return;
  try{await api(scoped('/api/prospecting/searches/'+id),{method:'DELETE'});
    if(state.prospectSearchId===id)state.prospectSearchId='';toast('Busca salva excluída. Contatos mantidos.');render();
  }catch(e){toast(e.message)}
}
async function searchProspects(){
  var btn=document.getElementById('prSearchBtn');var msg=document.getElementById('prMsg');
  btn.disabled=true;msg.textContent='Buscando empresas e validando contatos...';
  try{
    var d=await api(scoped('/api/prospecting/search'),{method:'POST',body:JSON.stringify({
      segment:document.getElementById('prSegment').value,
      region:document.getElementById('prRegion').value,
      size:document.getElementById('prSize').value,
      limit:Number(document.getElementById('prLimit').value)})});
    toast(d.added+' empresa(s) nova(s), '+d.updated+' atualizada(s).');render();
  }catch(e){msg.textContent=e.message;btn.disabled=false}
}
async function importProspectsCsv(){
  var msg=document.getElementById('prMsg');
  try{
    var d=await api(scoped('/api/prospecting/import'),{method:'POST',body:JSON.stringify({
      csv:document.getElementById('prCsv').value,
      segment:document.getElementById('prSegment').value,
      region:document.getElementById('prRegion').value})});
    if(d.search)state.prospectSearchId=d.search.id;toast(d.added+' empresa(s) importada(s), '+d.updated+' atualizada(s), '+d.skipped+' ignorada(s). Lista salva.');render();
  }catch(e){msg.textContent=e.message}
}
async function importSelectedProspects(){
  var ids=selectedProspects();var msg=document.getElementById('prActionMsg');
  if(!ids.length){msg.textContent='Selecione pelo menos uma empresa na lista.';return}
  try{
    var d=await api(scoped('/api/prospecting/import-contacts'),{method:'POST',body:JSON.stringify({ids:ids,tag:document.getElementById('prImportTag').value.trim()})});
    toast(d.contacts+' contato(s) e '+d.leads+' lead(s) criados.');render();
  }catch(e){msg.textContent=e.message}
}
async function createProspectApproach(){
  var ids=selectedProspects();var msg=document.getElementById('prActionMsg');
  if(!ids.length){msg.textContent='Selecione pelo menos uma empresa na lista.';return}
  try{
    var d=await api(scoped('/api/prospecting/approach'),{method:'POST',body:JSON.stringify({ids:ids,
      message:document.getElementById('prMessage').value,
      templateName:document.getElementById('prTemplate').value,
      segment:document.getElementById('prSegment').value})});
    toast('Rascunho criado em Disparos para '+d.total+' empresa(s). Revise e envie por lá.');
    go('broadcasts');
  }catch(e){msg.textContent=e.message}
}
async function aiProspectMessage(){
  var msg=document.getElementById('prActionMsg');msg.textContent='Gerando mensagem com IA...';
  try{
    var d=await api(scoped('/api/prospecting/ai-message'),{method:'POST',body:JSON.stringify({
      segment:document.getElementById('prSegment').value,
      region:document.getElementById('prRegion').value,
      offer:document.getElementById('prOffer').value})});
    document.getElementById('prMessage').value=d.message;msg.textContent='Mensagem gerada. Revise antes de abordar.';
  }catch(e){msg.textContent=e.message}
}
async function setProspectStatus(id,status){
  try{await api(scoped('/api/prospecting/'+id+'/status'),{method:'POST',body:JSON.stringify({status:status})});render()}
  catch(e){toast(e.message);render()}
}
function placesCard(it){
  var gp=it.googlePlaces||{configured:false,hasApiKey:false};
  return '<div class="card"><div class="row"><div><h2>Google Places (prospecção) '+infoBtn('google-places')+'</h2></div>'
    +'<div style="flex:0 0 auto">'+intStatus(gp.configured)+'</div></div>'
    +'<label>Chave da API do Google Places</label><input id="placesKey" type="password" autocomplete="off" placeholder="'
    +(gp.hasApiKey?'Chave configurada — deixe vazio para manter':'Cole a chave do Google Cloud')+'">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px"><button class="btn" onclick="savePlaces()">Salvar</button></div></div>';
}
async function savePlaces(){
  try{
    await api(scoped('/api/integrations'),{method:'PUT',body:JSON.stringify({
      googlePlaces:{apiKey:document.getElementById('placesKey').value}})});
    toast('Google Places salvo.');render();
  }catch(e){toast(e.message)}
}

async function viewBroadcasts(el){
  var d=await api(scoped('/api/broadcasts'));
  var c=await api(scoped('/api/contacts'));
  el.innerHTML='<h1>Disparos de campanha '+infoBtn('disparos')+'</h1>'
    +'<p class="subtitle">Importe contatos, segmente por tag e programe campanhas de marketing no WhatsApp ou Instagram — igual às grandes plataformas, em português e em real.</p>'

    +'<div class="card" style="margin-bottom:16px"><h2>Contatos ('+c.total+')</h2>'
    +'<p class="muted" style="line-height:1.6">Importe um CSV com colunas <code>nome;whatsapp;email;tags</code> (aceita vírgula ou ponto e vírgula). '
    +'Envie só para quem autorizou receber mensagens — disparo sem consentimento pode bloquear seu número.</p>'
    +'<div class="row"><div><label>Arquivo CSV</label><input type="file" id="csvFile" accept=".csv,text/csv,text/plain"></div>'
    +'<div><label>Tag para todos os importados (opcional)</label><input id="importTag" placeholder="Ex.: clientes-2026"></div></div>'
    +'<label>ou cole a lista aqui (uma pessoa por linha)</label>'
    +'<textarea id="csvText" rows="4" placeholder="nome;whatsapp;email;tags&#10;Maria Silva;11999998888;maria@email.com;vip"></textarea>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap"><button class="btn" onclick="importContacts()">Importar contatos</button></div>'
    +'<p id="importMsg" class="muted"></p>'
    +(c.contacts.length?'<table><tr><th>Nome</th><th>WhatsApp</th><th>E-mail</th><th>Tags</th><th></th></tr>'
      +c.contacts.slice(0,50).map(function(x){
        return '<tr><td><strong>'+esc(x.name||'—')+'</strong></td><td>'+esc(x.phone||'—')+'</td><td>'+esc(x.email||'—')+'</td>'
          +'<td>'+(x.tags||[]).map(function(t){return '<span class="badge neutral">'+esc(t)+'</span>'}).join(' ')
          +(x.optIn===false?' <span class="badge off">Opt-out</span>':'')+'</td>'
          +'<td><button class="btn danger small" onclick="deleteContact(\\''+x.id+'\\')">Excluir</button></td></tr>';
      }).join('')+'</table>'+(c.total>50?'<p class="muted">Mostrando 50 de '+c.total+' contatos.</p>':'')
      :'<p class="muted">Nenhum contato ainda. Importe sua lista para começar.</p>')
    +'</div>'

    +'<div class="card" style="margin-bottom:16px"><h2>Nova campanha</h2>'
    +'<div class="row"><div><label>Nome da campanha</label><input id="bcName" placeholder="Ex.: Promoção de sexta"></div>'
    +'<div><label>Canal</label><select id="bcChannel" onchange="updateBcPreview()"><option value="whatsapp">WhatsApp</option>'
    +'<option value="instagram">Instagram (direct)</option></select></div>'
    +'</div>'
    +'<label>Enviar para</label>'
    +'<p class="muted" style="margin:4px 0 8px">Sem nenhuma tag marcada, envia para todos os contatos. Marque uma ou mais tags para segmentar.</p>'
    +'<input id="bcTagSearch" placeholder="Procurar tag..." oninput="filterBcTags(this.value)" style="margin-bottom:8px">'
    +'<div id="bcTagList" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">'
    +((d.tagStats&&d.tagStats.length)?d.tagStats.map(function(t){
        return '<label class="badge neutral" data-tag-name="'+esc(t.tag.toLowerCase())+'" style="cursor:pointer;padding:8px 10px;display:inline-flex;gap:6px;align-items:center">'
          +'<input type="checkbox" class="bcTagCheck" value="'+esc(t.tag)+'" onchange="updateBcPreview()" style="width:auto">'
          +esc(t.tag)+' · '+t.total+' contato(s) · '+t.whatsapp+' no WhatsApp</label>';
      }).join(''):'<span class="muted">Nenhuma tag ainda. Importe contatos com tags para segmentar.</span>')
    +'</div>'
    +'<p id="bcPreview" class="muted" style="font-weight:700">Destinatários: calculando...</p>'
    +(d.whatsappNumbers.length?'<label>Número de WhatsApp remetente</label><select id="bcNumber">'
      +d.whatsappNumbers.map(function(n){return '<option value="'+esc(n.id)+'">'+esc(n.label)+'</option>'}).join('')+'</select>'
      :'<div class="banner err">Nenhum número de WhatsApp cadastrado. Cadastre em Integrações → WhatsApp para disparar.</div>')
    +'<label>Mensagem</label><textarea id="bcMessage" rows="4" data-rich data-vars="nome,empresa,link" data-max="1000" placeholder="Oi {nome}! Sexta tem promoção aqui na {empresa}. Quer que eu reserve a sua?"></textarea>'
    +'<p class="muted">Use {nome} e {empresa} para personalizar. No WhatsApp, mensagem livre só chega para quem falou com você nas últimas 24h.</p>'
    +'<label>Template aprovado da Meta (para quem está fora das 24h)</label>'
    +'<input id="bcTemplate" placeholder="Nome do template aprovado (opcional — substitui a mensagem livre)">'
    +'<div style="margin:8px 0 4px"><button class="btn ghost small" onclick="openTemplates()">Ver templates aprovados da Meta</button></div>'
    +'<div class="modal-overlay" id="templatesModal" onclick="if(event.target===this)closeTemplates()">'
    +'<div class="login-card" style="width:min(640px,94vw);max-height:88vh;overflow-y:auto">'
    +'<button class="modal-close" onclick="closeTemplates()" aria-label="Fechar">×</button>'
    +'<h2 style="margin-top:0">Templates do WhatsApp '+infoBtn('templates')+'</h2>'
    +'<div id="templatesList"><p class="muted">Carregando...</p></div>'
    +'<h3 style="margin:20px 0 6px">Criar novo template</h3>'
    +'<label>Nome (minúsculas e underline)</label><input id="tplName" placeholder="ex.: promocao_sexta">'
    +'<label>Categoria</label><select id="tplCategory"><option value="MARKETING">Marketing (promoção)</option>'
    +'<option value="UTILITY">Utilidade (aviso, confirmação)</option></select>'
    +'<label>Texto</label><textarea id="tplText" rows="3" data-rich data-vars="{{1}}" data-max="1024" placeholder="Oi {{1}}! Sexta tem promoção aqui. Quer aproveitar?"></textarea>'
    +'<p class="muted">Use {{1}} onde entra o nome do cliente.</p>'
    +'<div class="row"><div><label>Botão (opcional)</label><input id="tplButton" placeholder="Ex.: Ver oferta"></div>'
    +'<div><label>Link do botão</label><input id="tplUrl" placeholder="https://..."></div></div>'
    +'<button class="btn" onclick="createTemplate()">Enviar para aprovação da Meta</button>'
    +'<p id="tplMsg" class="muted"></p>'
    +'</div></div>'
    +'<label>Quando enviar</label><input type="datetime-local" id="bcWhen">'
    +'<p class="muted">Deixe vazio para enviar agora, ou programe dia e horário.</p>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap">'
    +'<button class="btn" onclick="createBroadcast()">Programar / enviar campanha</button></div>'
    +'<p id="bcMsg" class="muted"></p></div>'

    +'<div class="card"><h2>Campanhas</h2>'
    +(d.broadcasts.length?'<table><tr><th>Campanha</th><th>Canal</th><th>Público</th><th>Quando</th><th>Status</th><th>Resultado</th><th></th></tr>'
      +d.broadcasts.map(function(b){
        var st=BC_STATUS[b.status]||[b.status,'neutral'];
        return '<tr><td><strong>'+esc(b.name)+'</strong></td><td>'+esc(b.channel)+'</td>'
          +'<td>'+esc(b.tag||'Todos')+'</td><td>'+esc(fmtDate(b.scheduledAt))+'</td>'
          +'<td><span class="badge '+st[1]+'">● '+st[0]+'</span></td>'
          +'<td>'+(b.total?b.sent+'/'+b.total+' enviados'+(b.failed?' · '+b.failed+' falhas':''):'—')+'</td>'
          +'<td style="white-space:nowrap">'
          +(b.status==='rascunho'?'<button class="btn small" onclick="sendDraftBroadcast(\\''+b.id+'\\')">Enviar agora</button> ':'')
          +(b.status==='agendado'?'<button class="btn ghost small" onclick="cancelBroadcast(\\''+b.id+'\\')">Cancelar</button> ':'')
          +'<button class="btn danger small" onclick="deleteBroadcast(\\''+b.id+'\\')">Excluir</button></td></tr>';
      }).join('')+'</table>'
      :'<p class="muted">Nenhuma campanha ainda.</p>')
    +'</div>';
  updateBcPreview();
}
function filterBcTags(q){
  q=(q||'').toLowerCase();
  document.querySelectorAll('#bcTagList [data-tag-name]').forEach(function(el){
    el.style.display=(!q||el.getAttribute('data-tag-name').includes(q))?'':'none';
  });
}
function selectedBcTags(){
  return Array.from(document.querySelectorAll('.bcTagCheck:checked')).map(function(x){return x.value});
}
async function updateBcPreview(){
  var el=document.getElementById('bcPreview');if(!el)return;
  var channel=document.getElementById('bcChannel')?document.getElementById('bcChannel').value:'whatsapp';
  var tags=selectedBcTags();
  try{
    var d=await api(scoped('/api/broadcasts/preview'),{method:'POST',body:JSON.stringify({channel:channel,tags:tags})});
    el.textContent='Destinatários: '+d.total+' contato(s)'+(tags.length?' nas tags '+tags.join(', '):' (todos)')
      +' no '+(channel==='whatsapp'?'WhatsApp':'Instagram')+', já sem quem pediu para parar (opt-out).';
  }catch(e){el.textContent='Destinatários: não consegui calcular agora.'}
}
async function importContacts(){
  var msg=document.getElementById('importMsg');
  var file=document.getElementById('csvFile').files[0];
  var text=document.getElementById('csvText').value;
  try{
    if(file)text=await file.text();
    if(!text.trim()){msg.textContent='Escolha o arquivo ou cole a lista.';return}
    var d=await api(scoped('/api/contacts/import'),{method:'POST',
      body:JSON.stringify({csv:text,tag:document.getElementById('importTag').value})});
    toast(d.added+' contatos importados, '+d.updated+' atualizados.');
    render();
  }catch(e){msg.textContent=e.message}
}
async function deleteContact(id){
  if(!confirm('Excluir este contato e os dados vinculados (lead e conversas dessa pessoa)? Isso atende a um pedido de exclusão e não tem volta.'))return;
  try{await api(scoped('/api/contacts/'+id),{method:'DELETE'});render()}catch(e){toast(e.message)}
}
async function createBroadcast(){
  var msg=document.getElementById('bcMsg');
  var when=document.getElementById('bcWhen').value;
  try{
    var d=await api(scoped('/api/broadcasts'),{method:'POST',body:JSON.stringify({
      name:document.getElementById('bcName').value,
      channel:document.getElementById('bcChannel').value,
      tags:selectedBcTags(),
      whatsappNumberId:document.getElementById('bcNumber')?document.getElementById('bcNumber').value:'',
      message:document.getElementById('bcMessage').value,
      templateName:document.getElementById('bcTemplate').value,
      scheduledAt:when?new Date(when).toISOString():null})});
    toast(d.broadcast.status==='agendado'?'Campanha programada!':'Campanha enviando...');
    render();
  }catch(e){msg.textContent=e.message}
}
async function sendDraftBroadcast(id){
  if(!confirm('Enviar este rascunho agora para os contatos da tag? Confira mensagem/template antes.'))return;
  try{await api(scoped('/api/broadcasts/'+id+'/send'),{method:'POST',body:'{}'});toast('Disparo enviando...');render()}catch(e){toast(e.message)}
}
async function cancelBroadcast(id){
  try{await api(scoped('/api/broadcasts/'+id+'/cancel'),{method:'POST',body:'{}'});render()}catch(e){toast(e.message)}
}
async function deleteBroadcast(id){
  if(!confirm('Excluir esta campanha do histórico?'))return;
  try{await api(scoped('/api/broadcasts/'+id),{method:'DELETE'});render()}catch(e){toast(e.message)}
}

function closeTemplates(){document.getElementById('templatesModal').classList.remove('open')}
async function openTemplates(){
  document.getElementById('templatesModal').classList.add('open');
  var list=document.getElementById('templatesList');
  list.innerHTML='<p class="muted">Consultando a Meta...</p>';
  try{
    var d=await api(scoped('/api/whatsapp/templates'));
    if(!d.templates.length){list.innerHTML='<p class="muted">Nenhum template ainda. Crie o primeiro abaixo.</p>';return}
    list.innerHTML=d.templates.map(function(t){
      var body=(t.components||[]).filter(function(c){return c.type==='BODY'})[0];
      var btns=(t.components||[]).filter(function(c){return c.type==='BUTTONS'})[0];
      var approved=t.status==='APPROVED';
      return '<div class="card" style="box-shadow:none;margin-bottom:10px;padding:16px">'
        +'<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">'
        +'<strong>'+esc(t.name)+'</strong>'
        +'<span class="badge '+(approved?'on':'neutral')+'">● '+esc(t.status)+' · '+esc(t.category)+'</span></div>'
        +'<div style="background:#e7f6ec;border-radius:12px;padding:12px 14px;margin:10px 0;line-height:1.55;color:#1c2733">'
        +esc(body?body.text:'').replace(/\{\{1\}\}/g,'<strong>Maria</strong>')
        +(btns&&btns.buttons?btns.buttons.map(function(b){
            return '<div style="text-align:center;border-top:1px solid #cfe6d6;margin-top:10px;padding-top:8px;color:#0e7490;font-weight:800">'+esc(b.text)+'</div>';
          }).join(''):'')
        +'</div>'
        +(approved?'<button class="btn small" onclick="useTemplate(\\''+esc(t.name)+'\\')">Usar nesta campanha</button>'
          :'<span class="muted">Aguardando aprovação da Meta para usar.</span>')
        +'</div>';
    }).join('');
  }catch(e){list.innerHTML='<p class="warn">'+esc(e.message)+'</p>'}
}
function useTemplate(name){
  document.getElementById('bcTemplate').value=name;
  closeTemplates();
  toast('Template "'+name+'" selecionado para a campanha.');
}
async function createTemplate(){
  var msg=document.getElementById('tplMsg');
  try{
    var d=await api(scoped('/api/whatsapp/templates'),{method:'POST',body:JSON.stringify({
      name:document.getElementById('tplName').value,
      category:document.getElementById('tplCategory').value,
      text:document.getElementById('tplText').value,
      buttonText:document.getElementById('tplButton').value,
      buttonUrl:document.getElementById('tplUrl').value})});
    msg.textContent='Template "'+d.template.name+'" enviado! Status: '+d.template.status+'. A Meta costuma aprovar em minutos.';
    openTemplates();
  }catch(e){msg.textContent=e.message}
}

var contactFilter={q:'',tag:''};
function clearContactTag(){contactFilter.tag='';render()}
function clearContactFilter(){contactFilter.tag='';contactFilter.q='';render()}
async function viewContacts(el){
  var d=await api(scoped('/api/contacts'));
  var q=contactFilter.q.toLowerCase();
  var list=d.contacts.filter(function(c){
    if(contactFilter.tag&&!(c.tags||[]).includes(contactFilter.tag))return false;
    if(q&&!((c.name||'')+' '+(c.phone||'')+' '+(c.email||'')).toLowerCase().includes(q))return false;
    return true;
  });
  el.innerHTML='<h1>Contatos '+infoBtn('contatos')+'</h1>'
    +'<p class="subtitle">Sua base de contatos para disparos e campanhas: importe, busque e organize por tags.</p>'
    +'<div class="card" style="margin-bottom:16px"><h2>Importar contatos</h2>'
    +'<p class="muted" style="line-height:1.6">CSV com colunas <code>nome;whatsapp;email;tags</code> ou cole a lista. '
    +'Só importe quem autorizou receber mensagens.</p>'
    +'<div class="row"><div><label>Arquivo CSV</label><input type="file" id="csvFile" accept=".csv,text/csv,text/plain"></div>'
    +'<div><label>Tag do lote (opcional)</label><input id="importTag" placeholder="Ex.: clientes-2026"></div></div>'
    +'<label>ou cole a lista aqui</label><textarea id="csvText" rows="4" placeholder="nome;whatsapp;email;tags&#10;Maria Silva;11999998888;maria@email.com;vip"></textarea>'
    +'<button class="btn" onclick="importContacts()">Importar contatos</button>'
    +'<p id="importMsg" class="muted"></p></div>'
    +'<div class="card"><div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">'
    +'<button class="btn '+(contactFilter.tag?'ghost':'')+' small" onclick="clearContactTag()">Todas ('+d.total+')</button>'
    +((d.tagStats||[]).map(function(t){
        return '<button class="btn '+(contactFilter.tag===t.tag?'':'ghost')+' small" data-tag="'+esc(t.tag)+'" onclick="contactFilter.tag=this.dataset.tag;render()">'
          +esc(t.tag)+' ('+t.total+')</button>';
      }).join(''))
    +(contactFilter.tag?'<button class="btn ghost small" onclick="clearContactFilter()">Limpar filtro</button>':'')
    +'</div>'
    +'<p class="muted" style="margin:0 0 10px">Mostrando '+list.length+' de '+d.total+' contato(s)'
    +(contactFilter.tag?' na tag <strong>'+esc(contactFilter.tag)+'</strong>':'')+'.</p>'
    +'<div class="row"><div><h2 style="margin:0">Base ('+d.total+')</h2></div>'
    +'<div><input id="contactSearch" placeholder="Buscar por nome, WhatsApp ou e-mail" value="'+esc(contactFilter.q)+'" oninput="contactFilter.q=this.value;render()"></div>'
    +'<div><select onchange="contactFilter.tag=this.value;render()">'
    +'<option value="">Todas as tags</option>'
    +(d.tagStats||[]).map(function(t){return '<option value="'+esc(t.tag)+'"'+(contactFilter.tag===t.tag?' selected':'')+'>'+esc(t.tag)+' ('+t.total+')</option>'}).join('')
    +'</select></div></div>'
    +(list.length?'<div style="overflow-x:auto"><table><tr><th>Nome</th><th>WhatsApp</th><th>E-mail</th><th>Tags</th><th>Origem</th><th>Reuniões</th><th>Consentimento</th><th></th></tr>'
      +list.slice(0,200).map(function(c){
        return '<tr><td><strong>'+esc(c.name||'—')+'</strong></td><td>'+esc(c.phone||'—')+'</td><td>'+esc(c.email||'—')+'</td>'
          +'<td>'+(c.tags||[]).map(function(t){return '<span class="badge neutral">'+esc(t)+'</span>'}).join(' ')+'</td>'
          +'<td>'+esc(c.source||'—')+'</td>'
          +'<td>'+((c.meetings&&c.meetings.length)?c.meetings.filter(function(m){return m.status==='agendada'||m.status==='confirmada'}).slice(0,2).map(function(m){return '📅 '+esc(m.whenLabel||fmtDate(m.startsAt))+(m.meetingLink?' <a target="_blank" rel="noopener" href="'+esc(m.meetingLink)+'">participar</a>':'')}).join('<br>')||'—':'—')+'</td>'
          +'<td>'+(c.optIn===false||c.consentStatus==='opt-out'
              ?'<span class="badge off">Opt-out'+(c.optOutAt?' · '+fmtDate(c.optOutAt):'')+'</span>'
              :'<span class="badge on">Autorizado</span>'
               +(c.consentAt?'<div class="muted" style="font-size:12px">'+fmtDate(c.consentAt)+'</div>':''))+'</td>'
          +'<td><button class="btn danger small" onclick="deleteContact(\\''+c.id+'\\')">Excluir</button></td></tr>';
      }).join('')+'</table></div>'
      :'<p class="muted">Nenhum contato encontrado com esse filtro.</p>')
    +'</div>';
}

async function viewClients(el){
  var d=await api('/api/admin/clients');state.clients=d.clients;
  el.innerHTML='<h1>Clientes da <span class="grad">Techne</span> '+infoBtn('clientes')+'</h1>'
    +'<p class="subtitle">Cada cliente tem o próprio espaço, login e Instagram conectado. Você enxerga e gerencia todos; eles só veem os dados deles.</p>'
    +'<div class="card" style="margin-bottom:16px"><h2>Cadastrar novo cliente</h2>'
    +'<div class="row"><div><label>Empresa / cliente</label><input id="newWsName" placeholder="ex.: Clínica Sorriso"></div>'
    +'<div><label>Nome do usuário</label><input id="newUserName" placeholder="ex.: Maria Silva"></div></div>'
    +'<div class="row"><div><label>E-mail de acesso</label><input id="newUserEmail" type="email" placeholder="maria@clinicasorriso.com.br"></div>'
    +'<div><label>Senha temporária</label><input id="newUserPassword" type="text" placeholder="Mínimo 10 caracteres, com letra e número"></div></div>'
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
        +'<div style="margin:8px 0 0">'+c.users.map(function(u){
            var roleLabel={owner:'Dono',attendant:'Atendente',viewer:'Somente leitura',admin:'Super admin'}[u.clientRole||'owner'];
            return '<p class="muted" style="margin:4px 0;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span>'
              +esc(u.name)+' &lt;'+esc(u.email)+'&gt;'+(u.mustChangePassword?' (senha temporária)':'')
              +(u.active===false?' (desativado)':'')+'</span>'
              +(u.clientRole==='admin'?'<span class="badge neutral">Super admin</span>'
                :'<select data-user-id="'+u.id+'" onchange="setUserRole(this)" style="width:auto;padding:5px 8px" aria-label="Papel de '+esc(u.name)+'">'
                  +[['owner','Dono'],['attendant','Atendente'],['viewer','Somente leitura']].map(function(o){
                    return '<option value="'+o[0]+'"'+((u.clientRole||'owner')===o[0]?' selected':'')+'>'+o[1]+'</option>'}).join('')
                  +'</select>')
              +'</p>'}).join('')+'</div>'
        +(c.isAdminWorkspace?'':'<details style="margin-top:10px"><summary style="cursor:pointer;font-weight:700">Adicionar usuário a este cliente</summary>'
          +'<div class="row" style="margin-top:10px"><div><label>Nome</label><input id="addName-'+c.id+'"></div>'
          +'<div><label>E-mail</label><input id="addEmail-'+c.id+'" type="email"></div></div>'
          +'<div class="row"><div><label>Senha temporária</label><input id="addPassword-'+c.id+'" type="text" placeholder="Mínimo 10 caracteres, com letra e número"></div>'
          +'<div><label>Papel</label><select id="addRole-'+c.id+'"><option value="attendant">Atendente (inbox e leads)</option>'
          +'<option value="viewer">Somente leitura</option><option value="owner">Dono</option></select></div></div>'
          +'<button class="btn ghost small" data-id="'+c.id+'" onclick="addClientUser(this.dataset.id)">Adicionar usuário</button></details>')
        +'</div><div style="flex:0 0 auto;display:flex;flex-direction:column;gap:8px;align-items:flex-end">'
        +'<span class="badge '+(c.active?'on':'off')+'">● '+(c.active?'Ativo':'Desativado')+'</span>'
        +'<span class="badge '+(ig.status==='connected'?'on':'neutral')+'">⬢ '+(ig.status==='connected'?'Instagram conectado':'Sem Instagram')+'</span>'
        +(c.billingBlock?'<span class="badge off">⏸ Automações pausadas ('+esc(c.billingBlock.status)+')</span>':'')
        +(c.manualUnlockUntil&&new Date(c.manualUnlockUntil)>new Date()?'<span class="badge warn">Liberado manual até '+fmtDate(c.manualUnlockUntil)+'</span>':'')
        +(c.deletionRequested?'<span class="badge off">🗑 Exclusão solicitada em '+fmtDate(c.deletionRequested.at)+'</span>':'')
        +'</div></div>'
        +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:14px">'
        +'<button class="btn ghost small" onclick="openClient(\\''+c.id+'\\')">Abrir espaço</button>'
        +(c.isAdminWorkspace?'':'<button class="btn '+(c.active?'danger':'ghost')+' small" onclick="toggleClient(\\''+c.id+'\\','+(!c.active)+')">'
          +(c.active?'Desativar cliente':'Reativar cliente')+'</button>')
        +(c.isAdminWorkspace?'':'<button class="btn ghost small" data-id="'+c.id+'" onclick="manualUnlockClient(this.dataset.id)">Liberar automações por 7 dias</button>')
        +(c.isAdminWorkspace?'':(c.manualBlock
          ?'<button class="btn ghost small" data-id="'+c.id+'" onclick="manualBlockClient(this.dataset.id,false)">Remover bloqueio manual</button>'
          :'<button class="btn danger small" data-id="'+c.id+'" onclick="manualBlockClient(this.dataset.id,true)">Bloquear automações</button>'))
        +(c.deletionRequested
          ?'<button class="btn danger small" data-id="'+c.id+'" data-name="'+esc(c.name)+'" onclick="confirmDeleteWorkspace(this)">Confirmar exclusão definitiva</button>'
           +'<button class="btn ghost small" data-id="'+c.id+'" onclick="cancelDeleteRequestAdmin(this.dataset.id)">Cancelar pedido de exclusão</button>'
          :'')
        +'</div></div>';
    }).join('');
}
async function confirmDeleteWorkspace(btn){
  var confirmText=prompt('Excluir DEFINITIVAMENTE o workspace "'+btn.dataset.name+'" e todos os dados dele? '
    +'Isso não tem volta. Digite EXCLUIR para confirmar:');
  if(confirmText!=='EXCLUIR')return;
  try{
    var d=await api('/api/admin/clients/'+btn.dataset.id+'/delete-workspace',
      {method:'POST',body:JSON.stringify({confirm:confirmText})});
    toast(d.message);render();
  }catch(e){toast(e.message)}
}
async function cancelDeleteRequestAdmin(id){
  try{
    await api('/api/admin/clients/'+id+'/delete-request/cancel',{method:'POST',body:'{}'});
    toast('Pedido de exclusão cancelado.');render();
  }catch(e){toast(e.message)}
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
  var access=d.accessLog||[];
  el.innerHTML='<h1>Trilha de <span class="grad">auditoria</span></h1>'
    +'<p class="subtitle">Logins, cadastros, conexões e ativações — visível só para o administrador.</p>'
    +(d.database==='json'?'<div class="banner err">Banco em <strong>arquivo JSON</strong> (sem Postgres). Configure DATABASE_URL no servidor.</div>':'')
    +(d.encryption==='sem-chave'?'<div class="banner err">Segredos <strong>sem criptografia em repouso</strong>: defina ENCRYPTION_KEY (ou SESSION_SECRET) no servidor.</div>':'')
    +'<p class="muted">Guardando os últimos '+(d.auditRetention||5000)+' eventos ('+(d.auditTotal||0)+' no momento), com IP e dispositivo.</p>'
    +'<p style="display:flex;gap:9px;flex-wrap:wrap"><button class="btn ghost" onclick="exportAudit(this.dataset.f)" data-f="csv">Exportar auditoria (CSV)</button>'
    +'<button class="btn ghost" onclick="exportAudit(this.dataset.f)" data-f="json">Exportar auditoria (JSON)</button></p>'
    +'<div class="card" style="margin-bottom:16px"><h2>Acessos recentes (login)</h2>'
    +(access.length?'<div style="overflow-x:auto"><table><tr><th>Quando</th><th>E-mail</th><th>Resultado</th><th>IP</th><th>Dispositivo</th></tr>'
      +access.map(function(a){
        return '<tr><td class="muted">'+fmtDate(a.at)+'</td><td>'+esc(a.email)+'</td>'
          +'<td>'+(a.ok?'<span class="badge on">● entrou</span>':'<span class="badge off">● recusado</span>')
          +' <span class="muted">'+esc(a.reason||'')+'</span></td>'
          +'<td class="muted">'+esc(a.ip||'—')+'</td><td class="muted">'+esc(a.userAgent||'—')+'</td></tr>'}).join('')+'</table></div>'
      :'<p class="muted">Nenhum acesso registrado ainda.</p>')
    +'</div>'
    +'<div class="card"><h2>Eventos</h2>'
    +(d.audit.length?'<div style="overflow-x:auto"><table><tr><th>Quando</th><th>Quem</th><th>Ação</th><th>Detalhe</th><th>IP</th><th>Dispositivo</th></tr>'
      +d.audit.map(function(a){
        return '<tr><td class="muted">'+fmtDate(a.at)+'</td><td>'+esc(a.userEmail)+'</td>'
          +'<td><code>'+esc(a.action)+'</code></td><td>'+esc(a.detail)+'</td>'
          +'<td class="muted">'+esc(a.ip||'—')+'</td><td class="muted">'+esc(a.userAgent||'—')+'</td></tr>'}).join('')+'</table></div>'
      :'<div class="empty"><div class="big">☰</div><p>Nenhum registro ainda.</p></div>')
    +'</div>';
}
function viewSettings(el){
  var u=state.me.user;
  el.innerHTML='<h1>Minha <span class="grad">conta</span></h1>'
    +'<p class="subtitle">Seus dados de acesso à plataforma.</p>'
    +'<div class="row"><div class="card"><h2>Perfil</h2>'
    +'<p><strong>'+esc(u.name)+'</strong><br><span class="muted">'+esc(u.email)+'</span></p>'
    +'<p><span class="badge neutral">'+(u.role==='admin'?'Super admin Techne'
      :({owner:'Dono da conta',attendant:'Atendente',viewer:'Somente leitura'}[u.clientRole||'owner']))+'</span> '
    +'<span class="badge neutral">'+esc(state.me.workspace.name)+'</span></p>'
    +'<p class="muted">Último acesso: '+fmtDate(u.lastLoginAt)+'</p></div>'
    +'<div class="card"><h2>Trocar senha</h2>'
    +(u.mustChangePassword?'<p class="warn">Você está com senha temporária. Troque agora.</p>':'')
    +'<label>Senha atual</label><input type="password" id="curPassword" autocomplete="current-password">'
    +'<label>Nova senha</label><input type="password" id="newPassword" autocomplete="new-password" placeholder="Mínimo 10 caracteres, com letra e número">'
    +'<button class="btn" onclick="changePassword()">Salvar nova senha</button></div></div>'
    +'<div id="securityCard" style="margin-top:16px"></div>'
    +'<div id="privacyCard" style="margin-top:16px"></div>'
    +(u.role==='admin'?'<div id="faviconCard" style="margin-top:16px"></div><div id="systemCard" style="margin-top:16px"></div><div id="smtpCard" style="margin-top:16px"></div><div id="emailTemplatesCard" style="margin-top:16px"></div>':'');
  loadSecurityCard();
  loadPrivacyCard();
  if(u.role==='admin'){loadFaviconCard();loadSystemCard();loadSmtpCard();loadEmailTemplatesCard();}
}

async function loadFaviconCard(){
  var el=document.getElementById('faviconCard');if(!el)return;
  try{
    var d=await api('/api/admin/favicon');
    el.innerHTML='<div class="card"><h2>Favicon do site '+infoBtn('favicon')+'</h2>'
      +'<p class="muted" style="line-height:1.6">Ícone que aparece na aba do navegador, nos favoritos e ao compartilhar. '
      +(d.custom?'Você está usando um favicon personalizado.':'Você está usando o favicon padrão da Techne Automações.')
      +'</p><p><img src="/favicon.svg?t='+Date.now()+'" alt="Favicon atual da Techne Automações" width="48" height="48" style="border-radius:10px;vertical-align:middle"> '
      +'<span class="muted">Prévia do favicon atual</span></p>'
      +'<label>Enviar novo favicon (PNG, JPG, WEBP, SVG ou ICO, até 2 MB; quadrado, ideal 512×512)</label>'
      +'<input type="file" id="faviconFile" accept="image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon">'
      +'<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" onclick="uploadFavicon()">Salvar favicon</button>'
      +(d.custom?'<button class="btn ghost" onclick="resetFavicon()">Voltar ao padrão</button>':'')
      +'</div><p class="muted" id="faviconMsg"></p></div>';
  }catch(e){el.innerHTML='<div class="card"><h2>Favicon do site '+infoBtn('favicon')+'</h2><p class="warn">'+esc(e.message)+'</p></div>'}
}
async function uploadFavicon(){
  var input=document.getElementById('faviconFile'),msg=document.getElementById('faviconMsg');
  var file=input&&input.files&&input.files[0];
  if(!file){msg.textContent='Escolha uma imagem primeiro.';return}
  if(file.size>2*1024*1024){msg.textContent='Imagem maior que 2 MB.';return}
  var reader=new FileReader();
  reader.onload=async function(){
    try{
      await api('/api/admin/favicon',{method:'PUT',body:JSON.stringify({dataUrl:String(reader.result||'')})});
      toast('Favicon atualizado. Recarregue a página para ver na aba.');
      loadFaviconCard();
    }catch(e){msg.textContent=e.message}
  };
  reader.readAsDataURL(file);
}
async function resetFavicon(){
  try{await api('/api/admin/favicon',{method:'DELETE'});toast('Favicon padrão restaurado.');loadFaviconCard();}
  catch(e){toast(e.message)}
}
async function loadPrivacyCard(){
  var el=document.getElementById('privacyCard');if(!el)return;
  try{
    var d=await api(scoped('/api/privacy/status'));
    var consent=d.consent;
    var html='<div class="card"><h2>Privacidade e seus dados '+infoBtn('lgpd')+'</h2>'
      +'<p class="muted" style="line-height:1.65">Termos e Política de Privacidade vigentes: '
      +'<strong>versão '+esc(d.termsVersion||'')+'</strong>'
      +(consent&&consent.termsAcceptedAt
        ? ' · seu aceite registrado em '+fmtDate(consent.termsAcceptedAt)
          +' (versão '+esc(consent.termsVersion||'')+')'
        : '')
      +'. Veja <a href="/privacidade" target="_blank" rel="noopener">Privacidade</a>, '
      +'<a href="/compartilhamento-de-dados" target="_blank" rel="noopener">Compartilhamento de dados</a> e '
      +'<a href="/exclusao-de-dados" target="_blank" rel="noopener">Exclusão de dados</a>.</p>'
      +'<h3 style="margin:18px 0 6px">Exportar dados</h3>'
      +'<p class="muted" style="line-height:1.65">Baixe um JSON com campanhas, leads, contatos, conversas, '
      +'agendamentos, pedidos e assinatura deste espaço. Segredos e tokens nunca são incluídos.</p>'
      +'<button class="btn ghost" onclick="exportWorkspaceData()">Exportar dados do workspace (JSON)</button>';
    if(!d.isAdminWorkspace){
      html+='<h3 style="margin:22px 0 6px">Excluir conta e dados</h3>';
      if(d.deletionRequested){
        html+='<div class="banner err">Exclusão solicitada em '+fmtDate(d.deletionRequested.at)
          +'. A Techne foi avisada e confirmará a exclusão definitiva do workspace e dos dados.</div>'
          +'<button class="btn ghost" onclick="cancelDeletionRequest()">Cancelar solicitação de exclusão</button>';
      }else{
        html+='<p class="muted" style="line-height:1.65">Solicite a exclusão definitiva deste espaço e de todos '
          +'os dados dele. A Techne confirma antes de apagar. Exporte seus dados antes, se quiser guardar uma cópia.</p>'
          +'<label>Digite EXCLUIR para confirmar</label>'
          +'<input id="deleteConfirm" autocomplete="off" placeholder="EXCLUIR">'
          +'<button class="btn danger" onclick="requestDeletion()">Solicitar exclusão da conta e dos dados</button>';
      }
    }
    html+='</div>';
    el.innerHTML=html;
  }catch(e){el.innerHTML=''}
}
function exportWorkspaceData(){window.location.href=scoped('/api/privacy/export')}
async function requestDeletion(){
  var confirmText=document.getElementById('deleteConfirm').value.trim();
  if(confirmText!=='EXCLUIR'){toast('Digite EXCLUIR para confirmar a solicitação.');return}
  try{
    var d=await api(scoped('/api/privacy/delete-request'),
      {method:'POST',body:JSON.stringify({confirm:confirmText})});
    toast(d.message);loadPrivacyCard();
  }catch(e){toast(e.message)}
}
async function cancelDeletionRequest(){
  try{
    await api(scoped('/api/privacy/delete-request/cancel'),{method:'POST',body:'{}'});
    toast('Solicitação de exclusão cancelada.');loadPrivacyCard();
  }catch(e){toast(e.message)}
}
var EMAIL_TEMPLATE_LABELS={passwordReset:'Recuperação de senha',welcome:'Boas-vindas / novo inscrito',
  paymentConfirmed:'Pagamento confirmado',paymentOverdue:'Pagamento atrasado'};
async function loadEmailTemplatesCard(){
  var el=document.getElementById('emailTemplatesCard');if(!el)return;
  try{
    var d=await api('/api/admin/smtp/templates');
    var html='<div class="card"><h2>Modelos de e-mail '+infoBtn('modelos-email')+'</h2>'
      +'<p class="muted" style="line-height:1.65">Textos dos e-mails automáticos. Variáveis disponíveis: '
      +'<code>{nome}</code> <code>{empresa}</code> <code>{link}</code> <code>{valor}</code> '
      +'<code>{vencimento}</code>. O envio vai em HTML e texto puro. Sem SMTP configurado, '
      +'o envio é pulado com registro no log e nada quebra.</p>';
    Object.keys(EMAIL_TEMPLATE_LABELS).forEach(function(key){
      var tpl=d.templates[key]||{subject:'',body:''};
      html+='<details class="email-template" data-template-key="'+key+'" style="margin-top:14px">'
        +'<summary style="cursor:pointer;font-weight:800">'+EMAIL_TEMPLATE_LABELS[key]+'</summary>'
        +'<label style="margin-top:12px">Assunto</label>'
        +'<input class="email-template-subject" id="tplSubject-'+key+'" value="'+esc(tpl.subject)+'">'
        +'<label>Corpo do e-mail</label>'
        +'<textarea class="email-template-body" id="tplBody-'+key+'" rows="8" data-rich data-vars="nome,empresa,link,valor,vencimento">'+esc(tpl.body)+'</textarea>'
        +'<button class="btn ghost small" data-key="'+key+'" onclick="testEmailTemplate(this.dataset.key)">'
        +'Enviar teste deste modelo para mim</button></details>';
    });
    html+='<div style="margin-top:16px"><button class="btn" onclick="saveEmailTemplates()">'
      +'Salvar modelos de e-mail</button></div></div>';
    el.innerHTML=html;
  }catch(e){el.innerHTML=''}
}
async function saveEmailTemplates(){
  var templates={};
  Object.keys(EMAIL_TEMPLATE_LABELS).forEach(function(key){
    templates[key]={subject:document.getElementById('tplSubject-'+key).value,
      body:document.getElementById('tplBody-'+key).value};
  });
  try{
    await api('/api/admin/smtp/templates',{method:'PUT',body:JSON.stringify({templates:templates})});
    toast('Modelos de e-mail salvos.');loadEmailTemplatesCard();
  }catch(e){toast(e.message)}
}
async function testEmailTemplate(key){
  try{
    await api('/api/admin/smtp/templates/test',{method:'POST',body:JSON.stringify({key:key})});
    toast('E-mail de teste enviado para você.');
  }catch(e){toast(e.message)}
}
async function loadSmtpCard(){
  var el=document.getElementById('smtpCard');if(!el)return;
  try{
    var d=await api('/api/admin/smtp');var sm=d.smtp;
    el.innerHTML='<div class="card"><h2>E-mail da plataforma (SMTP) '+infoBtn('smtp')+'</h2>'
      +'<p class="muted" style="line-height:1.6">Usado para recuperação de senha, boas-vindas e avisos de pagamento (modelos editáveis abaixo). Banco de dados atual: <strong>'
      +(d.database==='postgres'?'Postgres':'arquivo JSON — atenção: configure DATABASE_URL')+'</strong>.</p>'
      +'<div class="row"><div><label>Servidor SMTP</label><input id="smtpHost" value="'+esc(sm.host)+'" placeholder="ex.: smtp.hostinger.com"></div>'
      +'<div><label>Porta</label><input id="smtpPort" type="number" value="'+esc(sm.port)+'"></div></div>'
      +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:10px 0">'
      +'<input type="checkbox" id="smtpSecure" style="width:auto;margin:0"'+(sm.secure?' checked':'')+'> Conexão segura (SSL, porta 465)</label>'
      +'<div class="row"><div><label>Usuário</label><input id="smtpUser" value="'+esc(sm.user)+'" placeholder="automacoes@technedigital.com.br"></div>'
      +'<div><label>Senha do e-mail</label><input id="smtpPass" type="password" autocomplete="off" placeholder="'
      +(sm.hasPass?'Senha configurada — deixe vazio para manter':'Senha da caixa de e-mail')+'"></div></div>'
      +'<label>Remetente (de)</label><input id="smtpFrom" value="'+esc(sm.from)+'" placeholder="Techne Automações <automacoes@technedigital.com.br>">'
      +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
      +'<button class="btn" onclick="saveSmtp()">Salvar SMTP</button>'
      +'<button class="btn ghost" onclick="testSmtp()">Enviar e-mail de teste</button></div></div>';
  }catch(e){el.innerHTML=''}
}
async function saveSmtp(){
  try{
    await api('/api/admin/smtp',{method:'PUT',body:JSON.stringify({
      host:document.getElementById('smtpHost').value,
      port:Number(document.getElementById('smtpPort').value),
      secure:document.getElementById('smtpSecure').checked,
      user:document.getElementById('smtpUser').value,
      pass:document.getElementById('smtpPass').value,
      from:document.getElementById('smtpFrom').value})});
    toast('SMTP salvo.');loadSmtpCard();
  }catch(e){toast(e.message)}
}
async function testSmtp(){
  try{await api('/api/admin/smtp/test',{method:'POST',body:'{}'});toast('E-mail de teste enviado para você.')}
  catch(e){toast(e.message)}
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
async function manualUnlockClient(id){
  try{
    await api('/api/admin/clients/'+id,{method:'PATCH',body:JSON.stringify({manualUnlock:true})});
    toast('Automações liberadas por 7 dias.');render();
  }catch(e){toast(e.message)}
}
async function manualBlockClient(id,on){
  if(on&&!confirm('Bloquear as automações deste cliente agora? Agente, fluxos, disparos e agendamentos param.'))return;
  try{
    await api('/api/admin/clients/'+id,{method:'PATCH',body:JSON.stringify({manualBlock:on})});
    toast(on?'Automações bloqueadas.':'Bloqueio manual removido.');render();
  }catch(e){toast(e.message)}
}
async function loadSecurityCard(){
  var el=document.getElementById('securityCard');if(!el)return;
  try{
    var d=await api('/api/security');
    var html='<div class="card"><h2>Segurança da conta '+infoBtn('2fa')+'</h2>'
      +'<h3 style="margin:14px 0 6px">Verificação em duas etapas (2FA)</h3>';
    if(d.mustSetup2fa)html+='<div class="banner err">Ative o 2FA agora para continuar usando o painel (exigência do admin).</div>';
    if(d.totpEnabled){
      html+='<p><span class="badge on">● 2FA ativo</span> <span class="muted">desde '+fmtDate(d.totpEnabledAt)
        +' · códigos de recuperação restantes: '+d.recoveryCodesLeft+'</span></p>'
        +'<div class="row"><div><label>Senha atual</label><input type="password" id="totpDisablePassword" autocomplete="current-password"></div>'
        +'<div><label>Código do app ou de recuperação</label><input type="text" id="totpDisableCode" autocomplete="one-time-code"></div></div>'
        +'<button class="btn danger" onclick="disable2fa()">Desativar 2FA</button>';
    }else{
      html+='<p class="muted" style="line-height:1.65">Proteja sua conta com um código do app autenticador '
        +'(Google Authenticator, Authy, 1Password etc.) além da senha.</p>'
        +'<button class="btn" onclick="setup2fa()">Ativar 2FA</button>'
        +'<div id="totpSetup"></div>';
    }
    if(d.isAdmin){
      html+='<h3 style="margin:22px 0 6px">Exigência do super admin</h3>'
        +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:10px 0">'
        +'<input type="checkbox" id="requireAdmin2fa" style="width:auto;margin:0"'+(d.requireAdmin2fa?' checked':'')
        +' onchange="saveRequireAdmin2fa(this.checked)"> Exigir 2FA do admin (força a ativação após o login)</label>';
    }
    html+='<h3 style="margin:22px 0 6px">Sessões ativas</h3>'
      +(d.sessions.length?'<div style="overflow-x:auto"><table><tr><th>Dispositivo</th><th>IP</th><th>Entrou</th><th>Último acesso</th><th></th></tr>'
        +d.sessions.map(function(x){
          return '<tr><td>'+esc(x.userAgent||'Dispositivo')+(x.current?' <span class="badge on">esta sessão</span>':'')+'</td>'
            +'<td class="muted">'+esc(x.ip||'—')+'</td><td class="muted">'+fmtDate(x.createdAt)+'</td>'
            +'<td class="muted">'+fmtDate(x.lastSeenAt)+'</td>'
            +'<td><button class="btn danger small" data-id="'+x.id+'" onclick="revokeSession(this.dataset.id)">Revogar</button></td></tr>'}).join('')
        +'</table></div>'
        :'<p class="muted">Nenhuma sessão registrada.</p>')
      +'<p style="margin-top:12px"><button class="btn ghost" onclick="revokeOtherSessions()">Revogar todas as outras sessões</button></p>'
      +'</div>';
    el.innerHTML=html;
  }catch(e){el.innerHTML=''}
}
async function setup2fa(){
  try{
    var d=await api('/api/security/2fa/setup',{method:'POST',body:'{}'});
    document.getElementById('totpSetup').innerHTML=
      '<div class="banner" style="margin-top:14px">No app autenticador, adicione uma conta manualmente com este segredo:'
      +'<br><code style="font-size:17px;letter-spacing:1px">'+esc(d.secretFormatted)+'</code>'
      +'<br><span class="muted">Ou toque neste link no celular: </span><a href="'+esc(d.otpauthUrl)+'">abrir no app autenticador</a>'
      +'<br><span class="muted">Guarde o segredo em lugar seguro. Depois digite o código de 6 dígitos para confirmar.</span></div>'
      +'<label>Código do app autenticador</label><input type="text" id="totpConfirmCode" inputmode="numeric" autocomplete="one-time-code" placeholder="000000">'
      +'<button class="btn" onclick="confirm2fa()">Confirmar e ativar</button>';
  }catch(e){toast(e.message)}
}
async function confirm2fa(){
  try{
    var d=await api('/api/security/2fa/confirm',{method:'POST',
      body:JSON.stringify({code:document.getElementById('totpConfirmCode').value})});
    state.me=await api('/api/me');
    document.getElementById('banner').innerHTML='';
    await loadSecurityCard();
    var el=document.getElementById('securityCard');
    el.insertAdjacentHTML('beforeend','<div class="banner ok" style="margin-top:14px"><strong>2FA ativado!</strong> '
      +'Guarde estes códigos de recuperação agora — eles aparecem só desta vez e cada um serve uma única vez:'
      +'<br><code style="font-size:16px;line-height:2">'+d.recoveryCodes.map(esc).join('<br>')+'</code></div>');
    toast('2FA ativado. Guarde os códigos de recuperação.');
  }catch(e){toast(e.message)}
}
async function disable2fa(){
  try{
    await api('/api/security/2fa/disable',{method:'POST',body:JSON.stringify({
      password:document.getElementById('totpDisablePassword').value,
      code:document.getElementById('totpDisableCode').value})});
    toast('2FA desativado.');state.me=await api('/api/me');loadSecurityCard();
  }catch(e){toast(e.message)}
}
async function saveRequireAdmin2fa(on){
  try{
    var d=await api('/api/security/require-admin-2fa',{method:'POST',body:JSON.stringify({enabled:on})});
    toast(on?'Exigência de 2FA do admin ligada.':'Exigência de 2FA do admin desligada.');
    state.me=await api('/api/me');
    if(d.mustSetup2fa)render();else loadSecurityCard();
  }catch(e){toast(e.message);loadSecurityCard()}
}
async function revokeSession(id){
  try{
    var d=await api('/api/security/sessions/'+id+'/revoke',{method:'POST',body:'{}'});
    if(d.current){toast('Sessão atual revogada. Entrando de novo...');setTimeout(function(){location.reload()},600);return}
    toast('Sessão revogada.');loadSecurityCard();
  }catch(e){toast(e.message)}
}
async function revokeOtherSessions(){
  try{
    var d=await api('/api/security/sessions/revoke-others',{method:'POST',body:'{}'});
    toast(d.revoked+' outra(s) sessão(ões) revogada(s).');loadSecurityCard();
  }catch(e){toast(e.message)}
}
async function loadSystemCard(){
  var el=document.getElementById('systemCard');if(!el)return;
  try{
    var d=await api('/api/admin/system');
    el.innerHTML='<div class="card"><h2>Banco de dados e backup '+infoBtn('backup')+'</h2>'
      +(d.database==='postgres'
        ?'<p><span class="badge on">● Postgres</span> <span class="muted">dados no banco, com cópia JSON no volume.</span></p>'
        :'<div class="banner err">Banco em <strong>arquivo JSON</strong> (sem Postgres). Configure <strong>DATABASE_URL</strong> no servidor para não depender só do volume.</div>')
      +(d.encryption==='ativa'
        ?'<p><span class="badge on">● Segredos criptografados</span> <span class="muted">tokens e chaves guardados com AES-256-GCM (chave do servidor).</span></p>'
        :'<div class="banner err">Segredos <strong>sem criptografia em repouso</strong>: defina <strong>ENCRYPTION_KEY</strong> (ou SESSION_SECRET) nas variáveis do servidor e reinicie. A chave precisa ficar estável — se mudar, os segredos antigos não abrem.</div>')
      +'<p class="muted" style="line-height:1.65">Backup automático diário no servidor (retenção configurável abaixo). '
      +'O arquivo contém todos os dados e segredos da plataforma — guarde em lugar seguro e nunca compartilhe.</p>'
      +'<p><button class="btn" onclick="downloadBackup()">Baixar backup agora</button></p>'
      +'<h3 style="margin:20px 0 6px">Backups no servidor</h3>'
      +(d.backups.length?'<div style="overflow-x:auto"><table><tr><th>Arquivo</th><th>Quando</th><th>Tamanho</th><th></th></tr>'
        +d.backups.map(function(b){
          return '<tr><td><code>'+esc(b.name)+'</code></td><td class="muted">'+fmtDate(b.at)+'</td>'
            +'<td class="muted">'+Math.max(1,Math.round(b.size/1024))+' KB</td>'
            +'<td><button class="btn ghost small" data-name="'+esc(b.name)+'" onclick="restoreBackup(this.dataset.name)">Restaurar</button></td></tr>'}).join('')
        +'</table></div>'
        :'<p class="muted">Nenhum backup ainda — o primeiro é criado na subida do servidor ou ao baixar.</p>')
      +'<h3 style="margin:20px 0 6px">Restaurar de um arquivo baixado</h3>'
      +'<label>Arquivo de backup (.json)</label><input type="file" id="restoreFile" accept=".json,application/json">'
      +'<button class="btn danger" onclick="restoreBackupFile()">Restaurar arquivo enviado</button>'
      +'<p class="muted" style="line-height:1.65">Restaurar substitui todos os dados atuais. Antes, o sistema guarda automaticamente um backup do estado atual (pré-restauração).</p>'
      +'<h3 style="margin:22px 0 6px">Segurança e privacidade (configurável)</h3>'
      +'<div class="row"><div><label>Retenção da auditoria (eventos)</label><input id="cfgAuditRetention" type="number" min="500" max="20000" value="'+esc((d.security||{}).auditRetention||5000)+'"></div>'
      +'<div><label>Retenção de backups (dias)</label><input id="cfgBackupDays" type="number" min="1" max="365" value="'+esc((d.security||{}).backupRetentionDays||14)+'"></div></div>'
      +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:10px 0">'
      +'<input type="checkbox" id="cfgRequireClient2fa" style="width:auto;margin:0"'+((d.security||{}).requireClient2fa?' checked':'')
      +'> Exigir 2FA também dos donos de contas clientes</label>'
      +'<div class="row"><div><label>E-mail do encarregado de privacidade</label><input id="cfgDpoEmail" type="email" value="'+esc((d.privacy||{}).dpoEmail||'')+'" placeholder="privacidade@suaempresa.com.br"></div>'
      +'<div><label>Razão social (políticas)</label><input id="cfgLegalName" value="'+esc((d.privacy||{}).legalName||'')+'"></div></div>'
      +'<label>CNPJ (políticas)</label><input id="cfgCnpj" value="'+esc((d.privacy||{}).cnpj||'')+'" placeholder="00.000.000/0001-00">'
      +'<div class="row"><div><label>Versão dos Termos/Privacidade</label><input id="cfgTermsVersion" value="'+esc((d.privacy||{}).termsVersion||'')+'" placeholder="2026-12-20"></div>'
      +'<div><label>Retenção de conversas (dias sem atualização)</label><input id="cfgRetentionConv" type="number" min="1" max="3650" value="'+esc((d.privacy||{}).retentionConversationDays||30)+'"></div>'
      +'<div><label>Exclusão após encerramento (dias)</label><input id="cfgRetentionAfter" type="number" min="0" max="3650" value="'+esc((d.privacy||{}).retentionAfterCancellationDays!=null?(d.privacy||{}).retentionAfterCancellationDays:30)+'"></div></div>'
      +'<p class="muted" style="line-height:1.65">O e-mail do encarregado, a razão social e o CNPJ só aparecem nas páginas de Privacidade, Termos, Compartilhamento e Exclusão de Dados se forem preenchidos aqui. A versão e as retenções alimentam essas páginas e o registro de aceite no cadastro.</p>'
      +'<button class="btn" onclick="saveSystemSettings()">Salvar configurações</button>'
      +'</div>';
  }catch(e){el.innerHTML=''}
}
function downloadBackup(){window.location.href='/api/admin/backup/download'}
async function restoreBackup(name){
  var confirmText=prompt('Restaurar o backup '+name+'? Isso substitui todos os dados atuais. Digite RESTAURAR para confirmar:');
  if(confirmText!=='RESTAURAR')return;
  try{
    var d=await api('/api/admin/backup/restore',{method:'POST',body:JSON.stringify({name:name,confirm:confirmText})});
    toast(d.message);setTimeout(function(){location.reload()},900);
  }catch(e){toast(e.message)}
}
async function restoreBackupFile(){
  var input=document.getElementById('restoreFile');
  if(!input.files||!input.files[0]){toast('Escolha o arquivo de backup primeiro.');return}
  var confirmText=prompt('Restaurar este arquivo? Isso substitui todos os dados atuais. Digite RESTAURAR para confirmar:');
  if(confirmText!=='RESTAURAR')return;
  try{
    var content=await input.files[0].text();
    var d=await api('/api/admin/backup/restore',{method:'POST',body:JSON.stringify({content:content,confirm:confirmText})});
    toast(d.message);setTimeout(function(){location.reload()},900);
  }catch(e){toast(e.message)}
}

function exportAudit(format){window.location.href='/api/admin/audit/export?format='+format}
async function setUserRole(sel){
  try{
    await api('/api/admin/users/'+sel.dataset.userId,{method:'PATCH',body:JSON.stringify({clientRole:sel.value})});
    toast('Papel atualizado.');render();
  }catch(e){toast(e.message);render()}
}
async function addClientUser(wsId){
  try{
    await api('/api/admin/clients/'+wsId+'/users',{method:'POST',body:JSON.stringify({
      name:document.getElementById('addName-'+wsId).value,
      email:document.getElementById('addEmail-'+wsId).value,
      password:document.getElementById('addPassword-'+wsId).value,
      clientRole:document.getElementById('addRole-'+wsId).value})});
    toast('Usuário adicionado. Ele troca a senha no primeiro acesso.');render();
  }catch(e){toast(e.message)}
}
async function saveSystemSettings(){
  try{
    await api('/api/admin/system/settings',{method:'POST',body:JSON.stringify({
      auditRetention:Number(document.getElementById('cfgAuditRetention').value)||5000,
      backupRetentionDays:Number(document.getElementById('cfgBackupDays').value)||14,
      requireClient2fa:document.getElementById('cfgRequireClient2fa').checked,
      dpoEmail:document.getElementById('cfgDpoEmail').value,
      legalName:document.getElementById('cfgLegalName').value,
      cnpj:document.getElementById('cfgCnpj').value,
      termsVersion:document.getElementById('cfgTermsVersion').value,
      retentionConversationDays:Number(document.getElementById('cfgRetentionConv').value)||30,
      retentionAfterCancellationDays:Number(document.getElementById('cfgRetentionAfter').value)||0})});
    toast('Configurações salvas.');loadSystemCard();
  }catch(e){toast(e.message)}
}

function acceptCookies(){
  try{localStorage.setItem('techne-cookie-consent',
    JSON.stringify({at:new Date().toISOString(),version:1}))}catch(e){}
  var b=document.getElementById('cookieBanner');if(b)b.hidden=true;
}
function initCookieBanner(){
  var ok=false;
  try{ok=!!localStorage.getItem('techne-cookie-consent')}catch(e){}
  if(!ok){var b=document.getElementById('cookieBanner');if(b)b.hidden=false;}
}
initCookieBanner();
boot();
</script>
</body>
</html>`;

/* ================================================================== */
/* Servidor                                                            */
/* ================================================================== */


const LEGAL_STYLE = `<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;color:#1c2733;line-height:1.65}
header{padding:28px 24px;background:#14213d}
header .brand{font-weight:800;letter-spacing:.18em;font-size:13px;color:#22d3ee}
header h1{margin:8px 0 0;font-size:30px;color:#fff}
main{max-width:820px;margin:0 auto;padding:32px 24px 64px}
h2{color:#14213d;margin:32px 0 8px;font-size:20px}p,li{color:#334155}a{color:#0e7490}
.meta{color:#66788c;font-size:14px}footer{max-width:820px;margin:0 auto;padding:0 24px 40px;color:#66788c;font-size:13px;letter-spacing:.14em}
.table-wrap{overflow-x:auto;margin:16px 0;border:1px solid #e3e8ef;border-radius:12px;background:#fff}
table{border-collapse:collapse;width:100%;min-width:640px;font-size:14px}
th,td{text-align:left;padding:11px 12px;border-bottom:1px solid #e3e8ef;vertical-align:top;color:#334155}
th{background:#eef2f6;color:#14213d;font-size:12px;letter-spacing:.06em;text-transform:uppercase}
tr:last-child td{border-bottom:0}
.cookie-banner{position:fixed;left:16px;right:16px;bottom:16px;z-index:50;max-width:640px;margin:0 auto;background:#14213d;color:#e6edf7;border-radius:14px;padding:16px 18px;box-shadow:0 18px 40px rgba(15,23,42,.35);display:flex;gap:14px;align-items:center;flex-wrap:wrap}
.cookie-banner p{color:#cbd5e1;margin:0;flex:1;min-width:220px;font-size:14px}
.cookie-banner a{color:#67e8f9}
.cookie-banner button{background:#0e7490;color:#fff;border:0;border-radius:10px;padding:10px 18px;font-weight:800;cursor:pointer}
</style>`;
function privacySettings() {
  ensureStateShape();
  return db.settings.privacy;
}
function legalContactEmail() {
  const email = db && db.settings && db.settings.privacy && db.settings.privacy.dpoEmail;
  return email || 'marcelo@technedigital.com.br';
}
function legalIdentityHtml() {
  const pr = privacySettings();
  const parts = [];
  if (pr.legalName) parts.push(escapeHtmlServer(pr.legalName));
  if (pr.cnpj) parts.push('CNPJ ' + escapeHtmlServer(pr.cnpj));
  return parts.length ? `<p class="meta">${parts.join(' · ')}</p>` : '';
}
function legalContactHtml() {
  const pr = privacySettings();
  const email = legalContactEmail();
  const label = pr.dpoEmail
    ? 'Encarregado de privacidade (DPO)'
    : 'Canal de privacidade';
  return `<p><strong>${label}:</strong> <a href="mailto:${email}">${email}</a></p>`;
}
function legalVersionHtml() {
  return `<p class="meta"><strong>Versão ${escapeHtmlServer(privacySettings().termsVersion)}</strong></p>` +
    legalIdentityHtml();
}
/* Tabela de compartilhamento: dado -> finalidade -> com quem -> retenção.
 * Retenções vêm das configurações do admin (Minha conta, super admin). */
function sharingTableHtml() {
  const pr = privacySettings();
  const sec = db.settings.security || {};
  const convDays = pr.retentionConversationDays;
  const afterDays = pr.retentionAfterCancellationDays;
  const backupDays = sec.backupRetentionDays || 14;
  const auditEvents = sec.auditRetention || 5000;
  const rows = [
    ['Conta e acesso da empresa cliente (nome, e-mail, senha só como hash, 2FA, sessões, IP e dispositivo nos registros de acesso/auditoria)',
     'Operar a conta, autenticar usuários e manter a segurança',
     'Provedor de hospedagem da plataforma; Google, somente se o usuário entrar com login Google',
     `Enquanto a conta estiver ativa; auditoria guarda os últimos ${auditEvents} eventos; exclusão em até ${afterDays} dias após o encerramento, ressalvada obrigação legal`],
    ['Instagram: conta conectada (identificador, usuário e token de acesso), mensagens do direct e comentários',
     'Executar automações e fluxos, responder quem interagiu, organizar caixa de entrada e leads, agendar/publicar posts e Reels',
     'Meta (Instagram/Facebook), para operar a integração; provedor de IA configurado, se o agente estiver ligado',
     `Conversas são recicladas após ${convDays} dias sem atualização; leads e agendamentos enquanto a empresa mantiver; token removido ao desconectar/excluir`],
    ['WhatsApp: número, nome de perfil e mensagens; templates e disparos',
     'Atendimento pelo WhatsApp oficial, agente de IA, follow-up e campanhas para quem autorizou (com opt-out por "PARE"/"SAIR")',
     'Meta (WhatsApp Cloud API); provedor de IA configurado, se o agente estiver ligado',
     `Conversas após ${convDays} dias sem atualização; contatos enquanto a empresa mantiver; registro mínimo de opt-out enquanto necessário para bloquear disparos`],
    ['Messenger: identificador e mensagens',
     'Atendimento e agente de IA no Messenger da empresa',
     'Meta (Messenger); provedor de IA configurado, se o agente estiver ligado',
     `Conversas após ${convDays} dias sem atualização; leads enquanto a empresa mantiver`],
    ['Dados informados pelo lead/contato (nome, WhatsApp, e-mail, interesse, tags, origem e consentimento/opt-out)',
     'A empresa dona da conta continuar o atendimento e organizar o funil de leads e contatos',
     'Somente a empresa cliente dona daquele espaço; CRMs/integrações que ela mesma conectar (abaixo)',
     'Enquanto a empresa mantiver o lead/contato; exclusão a pedido na ficha do lead ou em Contatos apaga lead, contato e conversas vinculados'],
    ['Disparos/campanhas (lista de contatos, tags, mensagem/template, resultado do envio)',
     'Enviar campanhas autorizadas no WhatsApp/Instagram e medir o resultado',
     'Meta, para entregar a mensagem no canal escolhido',
     'Histórico da campanha enquanto a conta estiver ativa; quem responde "PARE"/"SAIR" é bloqueado automaticamente'],
    ['Assinatura da plataforma e cobrança Pix (empresa, CPF/CNPJ informado, e-mail, plano, valores, vencimentos e status)',
     'Cobrar a assinatura mensal, ativar/pausar a conta e enviar avisos de pagamento',
     'Asaas (instituição de pagamento); dados de cartão/Pix são tratados pelo Asaas, não guardamos número de cartão',
     'Pelo prazo exigido por obrigação legal/fiscal; demais dados em até ' + afterDays + ' dias após o encerramento'],
    ['Vendas pelo chat com Pix (produto, valor, pedido, status e dados do comprador informados na conversa)',
     'Gerar a cobrança Pix na conta Asaas da própria empresa cliente e confirmar o pagamento',
     'Asaas, usando a chave configurada pela empresa cliente',
     'Pedidos enquanto a conta estiver ativa, ressalvada obrigação legal/fiscal'],
    ['Inteligência artificial (conteúdo das mensagens e do contexto da conversa, instruções e base de conhecimento da empresa, pedidos de criativos/legendas)',
     'Responder com o agente de IA, classificar intenções e gerar criativos/legendas quando a empresa usa esses recursos',
     'Provedor de IA configurado na plataforma: Google (Gemini), OpenAI ou Anthropic (Claude). Não vendemos dados nem usamos as mensagens para treinar modelos próprios; o provedor trata conforme os termos dele',
     `Sem cópia separada além da conversa (reciclada após ${convDays} dias) e de metadados de uso/custo por empresa`],
    ['CRMs e integrações conectados pelo cliente (nome, WhatsApp, e-mail, tags e origem do lead; eventos de conversa/lead)',
     'Enviar o lead para o sistema que a própria empresa escolheu e configurou',
     'Somente os sistemas conectados pelo cliente, como RD Station, Mailchimp, ActiveCampaign, Leadlovers, Google Sheets, Zapier, webhook próprio e agenda (Google Agenda/Calendly)',
     'Na plataforma, conforme leads/conversas acima; no sistema de destino, conforme a política dele e as instruções da empresa cliente'],
    ['Agendamentos e mídia (legenda, arquivo/link da mídia, métricas de publicação)',
     'Publicar posts/Reels, publicação cruzada na Página do Facebook vinculada e mostrar desempenho',
     'Meta (Instagram/Facebook)',
     'Enquanto a conta estiver ativa; mídia removida na exclusão do espaço'],
    ['E-mails transacionais (nome, e-mail, empresa, valores e vencimento nos avisos)',
     'Recuperação de senha, boas-vindas e avisos de pagamento confirmado/atrasado',
     'Provedor de e-mail (SMTP) configurado pela administração da plataforma',
     'Registros de envio/auditoria conforme a retenção de auditoria acima'],
    ['Hospedagem, banco de dados e backups (todos os dados acima, com segredos criptografados em repouso)',
     'Hospedar e operar a plataforma com segurança e recuperação em caso de falha',
     'Provedor de infraestrutura/servidor contratado para hospedar a plataforma',
     `Backups automáticos guardados por até ${backupDays} dias; após a exclusão, os dados somem dos backups nesse prazo`],
    ['Cookies e preferências locais (cookie de sessão essencial; tema/menu guardados no navegador)',
     'Manter o login e as preferências de uso. Não usamos cookies de publicidade nem rastreamento de terceiros',
     'Ninguém: ficam no seu navegador e no servidor da plataforma',
     'Sessão expira em até 7 dias ou ao sair/revogar; preferências até você limpar o navegador'],
  ];
  return '<div class="table-wrap"><table><thead><tr><th>Dado</th><th>Finalidade</th>' +
    '<th>Com quem compartilha</th><th>Por quanto tempo guarda</th></tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c) => `<td>${c}</td>`).join('') + '</tr>').join('') +
    '</tbody></table></div>';
}
const COOKIE_BANNER_HTML = `<div class="cookie-banner" id="cookieBanner" hidden>
<p>Usamos apenas o cookie essencial de sessão (para manter seu login) e preferências guardadas no seu navegador. Sem rastreamento publicitário. Saiba mais em <a href="/privacidade">Privacidade</a> e <a href="/compartilhamento-de-dados">Compartilhamento de dados</a>.</p>
<button type="button" onclick="acceptCookies()">Entendi</button></div>
<script>
function acceptCookies(){try{localStorage.setItem('techne-cookie-consent',JSON.stringify({at:new Date().toISOString(),version:1}))}catch(e){}
  var b=document.getElementById('cookieBanner');if(b)b.hidden=true;}
(function(){var ok=false;try{ok=!!localStorage.getItem('techne-cookie-consent')}catch(e){}
  if(!ok){var b=document.getElementById('cookieBanner');if(b)b.hidden=false;}})();
</script>`;
function legalPage(title, bodyHtml) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} — Techne Automações</title>${LEGAL_STYLE}</head><body><header><div class="brand">TECHNE DIGITAL</div><h1>${title}</h1></header><main>${bodyHtml}</main><footer><p style="letter-spacing:0;font-size:13.5px"><a href="/privacidade">Privacidade</a> · <a href="/termos">Termos de Uso</a> · <a href="/compartilhamento-de-dados">Compartilhamento de dados</a> · <a href="/exclusao-de-dados">Exclusão de dados</a></p>TECHNE AUTOMAÇÕES · TECHNE DIGITAL</footer>${COOKIE_BANNER_HTML}</body></html>`;
}
function privacyPageHtml() {
  return legalPage('Política de Privacidade', `
${legalVersionHtml()}
<p>A <strong>Techne Automações</strong> é a plataforma da Techne Digital que permite a empresas automatizar o atendimento no <strong>Instagram (direct e comentários), WhatsApp e Messenger</strong>, capturar e organizar leads e contatos, fazer disparos autorizados, agendar publicações, vender pelo chat com Pix e conectar CRMs e outras integrações.</p>
<h2>Quem é quem (LGPD)</h2>
<p>Os dados das pessoas que interagem com a conta de uma empresa cliente (leads e contatos dela) têm essa <strong>empresa como controladora</strong>: é ela quem decide as finalidades e responde pelos pedidos dessas pessoas. A <strong>Techne Digital atua como operadora</strong> desses dados, tratando-os somente para viabilizar o serviço contratado. Já os dados da conta da própria empresa cliente na plataforma (usuários, cobrança e registros de segurança) são tratados pela Techne Digital como controladora.</p>
<h2>Quais dados tratamos e para quê</h2>
<p>A tabela completa — dado, finalidade, com quem compartilhamos e por quanto tempo guardamos — está em <a href="/compartilhamento-de-dados">Compartilhamento de dados</a> e faz parte desta política. Em resumo: dados da conta e de acesso; contas conectadas e tokens (guardados de forma restrita e criptografados em repouso, nunca exibidos na interface); mensagens e comentários recebidos via Meta; dados informados pelo lead (nome, WhatsApp, e-mail); contatos, tags, origem e consentimento/opt-out; campanhas e disparos; agendamentos e mídia; pedidos e cobrança via Asaas; conteúdo enviado ao provedor de IA quando o agente/criativos estão ligados; e registros de auditoria e acesso.</p>
<h2>Como usamos</h2>
<p>Usamos os dados exclusivamente para executar as automações configuradas pela empresa, responder às pessoas que interagiram com as contas dela, organizar leads, contatos e conversas, enviar campanhas somente para quem autorizou, processar a assinatura e as vendas pelo chat, manter a segurança da plataforma e cumprir obrigações legais. <strong>Não vendemos dados pessoais</strong>, não usamos as mensagens para publicidade própria e não as usamos para treinar modelos de inteligência artificial.</p>
<h2>Consentimento e opt-out</h2>
<p>No cadastro, a empresa cliente aceita expressamente os Termos de Uso e esta Política, com registro de data, versão e IP. Para as pessoas atendidas, a empresa cliente é responsável pela base legal do contato; quem responder <strong>"PARE"</strong> ou <strong>"SAIR"</strong> no WhatsApp ou no Instagram é marcado como opt-out e <strong>bloqueado automaticamente para disparos</strong>, com a origem e o consentimento visíveis no contato.</p>
<h2>Compartilhamento</h2>
<p>Compartilhamos dados apenas com os operadores necessários para o serviço funcionar — Meta (Instagram, WhatsApp e Messenger), Asaas (cobrança Pix/assinatura), o provedor de IA configurado (Google Gemini, OpenAI ou Anthropic Claude), os CRMs e integrações que o próprio cliente conectar, o provedor de e-mail transacional e a hospedagem — além de quando exigido por lei ou ordem de autoridade competente. Detalhes e retenções na <a href="/compartilhamento-de-dados">tabela de compartilhamento</a>. Alguns desses provedores podem tratar dados fora do Brasil, conforme as políticas deles.</p>
<h2>Retenção, exportação e exclusão</h2>
<p>Guardamos os dados pelos prazos da tabela de compartilhamento (configuráveis pela administração e refletidos nela). O dono da conta pode, em <strong>Minha conta</strong>, <strong>exportar os dados do workspace em JSON</strong> (campanhas, leads, contatos, conversas, agendamentos, pedidos e assinatura, sem segredos/tokens) e <strong>solicitar a exclusão da conta e dos dados</strong>, confirmada pela administração. Lead e contato podem ser excluídos a pedido na ficha do lead ou em Contatos, apagando também as conversas vinculadas. Instruções completas em <a href="/exclusao-de-dados">Exclusão de Dados</a>.</p>
<h2>Direitos do titular</h2>
<p>Nos termos da LGPD, você pode solicitar confirmação, acesso, correção, anonimização, portabilidade ou exclusão dos seus dados, bem como informações sobre o compartilhamento, pelo canal abaixo. Se os dados foram coletados pela conta de uma empresa cliente, encaminharemos o pedido a ela, que é a controladora daqueles dados, e apoiaremos o atendimento.</p>
<h2>Segurança</h2>
<p>Senhas são guardadas apenas como hash, com verificação em duas etapas (2FA) disponível e sessões revogáveis. Tokens e chaves de integração são criptografados em repouso e nunca exibidos. Os eventos da Meta são validados, o acesso é isolado por empresa (multi-tenant) com papéis de dono, atendente e somente leitura, e ações relevantes ficam registradas em auditoria com IP e dispositivo.</p>
<h2>Cookies</h2>
<p>Usamos apenas o cookie essencial de sessão, para manter o login, e preferências guardadas no próprio navegador (tema e menu). Não usamos cookies de publicidade nem rastreamento de terceiros.</p>
<h2>Alterações</h2>
<p>Podemos atualizar esta política; a versão no topo indica a vigente. Mudanças relevantes serão comunicadas aos clientes da plataforma e podem exigir novo aceite.</p>
${legalContactHtml()}`);
}
function sharingPageHtml() {
  return legalPage('Compartilhamento de dados', `
${legalVersionHtml()}
<p>Esta página detalha, para a <strong>Techne Automações</strong>, quais dados pessoais são tratados, para qual finalidade, com quem são compartilhados e por quanto tempo são guardados. Ela complementa a <a href="/privacidade">Política de Privacidade</a>.</p>
<p>A empresa cliente é a <strong>controladora</strong> dos dados dos leads e contatos dela; a Techne Digital é <strong>operadora</strong> desses dados e controladora apenas dos dados da conta e da cobrança da própria empresa cliente. <strong>Não vendemos dados pessoais.</strong></p>
${sharingTableHtml()}
<h2>Operadores e integrações</h2>
<ul>
<li><strong>Meta</strong> (Instagram, WhatsApp Cloud API, Messenger e Página do Facebook vinculada): entrega e recebimento de mensagens e comentários, publicação agendada e métricas.</li>
<li><strong>Asaas</strong>: assinatura da plataforma e cobranças Pix das vendas pelo chat (na conta Asaas da empresa cliente). Não guardamos número de cartão.</li>
<li><strong>Provedores de IA</strong> — Google (Gemini), OpenAI ou Anthropic (Claude), conforme a configuração: respostas do agente, classificação de intenções e geração de criativos/legendas. Só recebem conteúdo quando esses recursos estão ligados.</li>
<li><strong>CRMs e integrações do cliente</strong> — RD Station, Mailchimp, ActiveCampaign, Leadlovers, Google Sheets, Zapier, webhook próprio e agenda (Google Agenda/Calendly): só recebem dados se a empresa cliente conectar e configurar; ela pode desconectar a qualquer momento em Integrações.</li>
<li><strong>Hospedagem e e-mail</strong>: servidor/banco de dados que hospeda a plataforma (com backups de retenção limitada) e provedor SMTP dos e-mails transacionais.</li>
</ul>
<p>Alguns provedores podem tratar dados fora do Brasil, conforme as políticas e salvaguardas deles. Compartilhamentos por obrigação legal ou ordem de autoridade competente podem ocorrer independentemente desta tabela.</p>
<h2>Como controlar</h2>
<p>A empresa cliente controla, no painel, quais contas e integrações estão conectadas, quem tem acesso ao espaço dela (dono, atendente ou somente leitura), a exportação dos dados e a solicitação de exclusão. Pessoas atendidas podem pedir opt-out respondendo "PARE"/"SAIR" e exercer os direitos da LGPD conforme a <a href="/privacidade">Política de Privacidade</a> e a página de <a href="/exclusao-de-dados">Exclusão de Dados</a>.</p>
${legalContactHtml()}`);
}
function deletionPageHtml() {
  const pr = privacySettings();
  const email = legalContactEmail();
  return legalPage('Exclusão de Dados', `
${legalVersionHtml()}
<p>Você pode pedir a exclusão dos seus dados pessoais a qualquer momento, pelos caminhos abaixo.</p>
<h2>Se você é cliente da plataforma (dono da conta)</h2>
<ol>
<li>Entre na plataforma e vá em <strong>Minha conta → Privacidade e seus dados</strong>.</li>
<li>Se quiser guardar uma cópia, use <strong>Exportar dados do workspace (JSON)</strong> antes de excluir.</li>
<li>Para excluir, digite <strong>EXCLUIR</strong> e confirme a solicitação. A administração da Techne é avisada e confirma a exclusão definitiva do workspace e dos dados dele (campanhas, leads, contatos, conversas, agendamentos, pedidos, usuários e tokens). Enquanto a confirmação não acontece, você pode cancelar o pedido na mesma tela.</li>
</ol>
<h2>Se você interagiu com uma empresa que usa a plataforma</h2>
<ol>
<li>Peça a exclusão diretamente à empresa com a qual você interagiu (ela é a controladora dos seus dados) ou envie um e-mail para <a href="mailto:${email}">${email}</a> com o assunto <strong>"Exclusão de dados"</strong>, informando seu nome de usuário do Instagram, número de WhatsApp ou e-mail e, se souber, a empresa com a qual interagiu. Encaminharemos o pedido a ela e apoiaremos o atendimento.</li>
<li>Na plataforma, a empresa exclui a pessoa na <strong>ficha do lead</strong> ou em <strong>Contatos</strong>: somem lead, contato e conversas vinculados, com registro em auditoria.</li>
<li>Para apenas parar de receber campanhas, responda <strong>"PARE"</strong> ou <strong>"SAIR"</strong> no WhatsApp ou no Instagram: o opt-out é registrado e os disparos para você são bloqueados automaticamente.</li>
</ol>
<h2>Prazos e exceções</h2>
<p>Confirmamos o recebimento do pedido e podemos pedir uma verificação simples de identidade para evitar exclusões indevidas. Após a confirmação, a exclusão é executada na plataforma; cópias em backup expiram dentro do prazo de retenção de backups informado na <a href="/compartilhamento-de-dados">tabela de compartilhamento</a>. Dados que precisarmos manter por obrigação legal ou fiscal (por exemplo, registros de cobrança) são mantidos somente pelo prazo exigido e depois excluídos. Registros mínimos de auditoria da exclusão podem ser mantidos para comprovar o atendimento.</p>
<p>Você também pode revogar o acesso do aplicativo diretamente no Instagram, em <strong>Configurações → Apps e sites</strong>, o que interrompe imediatamente as automações daquela conta.</p>
<p>Veja também a <a href="/privacidade">Política de Privacidade</a> e o <a href="/compartilhamento-de-dados">Compartilhamento de dados</a>.</p>
${legalContactHtml()}`);
}
function termsPageHtml() {
  return legalPage('Termos de Uso', `
${legalVersionHtml()}
<p>Estes Termos regulam o uso da <strong>Techne Automações</strong>, plataforma da Techne Digital que permite a empresas automatizar o atendimento no Instagram, WhatsApp e Messenger, agendar publicações, capturar e organizar leads e contatos, fazer disparos autorizados, vender pelo chat com Pix e conectar integrações e CRMs. Ao criar a conta, você aceita expressamente estes Termos e a <a href="/privacidade">Política de Privacidade</a>, com registro de data, versão e IP do aceite.</p>
<h2>O serviço</h2>
<ul>
<li>Automações de respostas a palavras-chave no direct e em comentários do Instagram, no WhatsApp oficial e no Messenger, com fluxos de conversa, agente de inteligência artificial e coleta de dados de contato;</li>
<li>Caixa de entrada, gestão de leads e contatos, follow-up, horário de atendimento e papéis de acesso (dono, atendente e somente leitura);</li>
<li>Disparos/campanhas para contatos que autorizaram, com bloqueio automático de quem responder "PARE" ou "SAIR";</li>
<li>Agendamento e publicação de posts e Reels na conta conectada, com publicação cruzada na Página do Facebook vinculada e análise de desempenho;</li>
<li>Vendas pelo chat com cobrança Pix via Asaas da própria empresa e integrações com CRMs e outros sistemas conectados pelo cliente.</li>
</ul>
<p>O funcionamento depende das APIs oficiais da Meta e da disponibilidade das plataformas dela e dos demais provedores (Asaas, provedores de IA e CRMs conectados). Recursos podem exigir permissões aprovadas pela Meta (App Review) e as contas conectadas precisam estar em conformidade com as políticas da Meta. Respostas geradas por IA podem conter erros: a empresa cliente é responsável por revisar instruções, base de conhecimento e o atendimento prestado em nome dela.</p>
<h2>Conta, assinatura e responsabilidades</h2>
<ul>
<li>Cada empresa cliente tem um espaço isolado, com usuários e senhas próprios. Você é responsável por manter suas credenciais em sigilo, ativar a verificação em duas etapas e por tudo o que for feito com o seu acesso.</li>
<li>A assinatura é mensal, cobrada via Asaas (Pix, boleto ou cartão, conforme a fatura). Pagamento em atraso pode pausar as automações até a regularização, conforme avisos na plataforma e por e-mail.</li>
<li>Você é responsável pelo conteúdo das mensagens, campanhas, disparos e publicações configurados no seu espaço, pelas chaves e integrações que conectar (incluindo a sua conta Asaas de vendas) e por ter base legal para tratar os dados dos seus leads e contatos.</li>
<li>A Techne Digital pode suspender acessos em caso de uso indevido, risco à segurança, inadimplência ou descumprimento destes Termos ou das políticas da Meta.</li>
</ul>
<h2>Uso aceitável</h2>
<p>É proibido usar a plataforma para:</p>
<ul>
<li>Enviar spam, mensagens em massa não solicitadas, abordar pessoas que não autorizaram ou insistir com quem pediu opt-out ("PARE"/"SAIR");</li>
<li>Conteúdo ilegal, enganoso, discriminatório ou que viole direitos de terceiros;</li>
<li>Tentar acessar dados de outras empresas, burlar limites de segurança ou prejudicar a operação da plataforma;</li>
<li>Descumprir as políticas da Meta para Instagram, WhatsApp e Messenger, incluindo as regras de janela de atendimento e de templates.</li>
</ul>
<h2>Dados e privacidade</h2>
<p>O tratamento de dados pessoais segue a <a href="/privacidade">Política de Privacidade</a>, a tabela de <a href="/compartilhamento-de-dados">Compartilhamento de dados</a> e as instruções de <a href="/exclusao-de-dados">Exclusão de Dados</a>. Os dados coletados pelas automações de cada empresa pertencem àquela empresa, que é a controladora deles; a Techne Digital atua como operadora para viabilizar o serviço. O dono da conta pode exportar os dados do workspace e solicitar a exclusão da conta em Minha conta.</p>
<h2>Disponibilidade e limites</h2>
<p>Trabalhamos para manter a plataforma disponível e as automações funcionando, mas não garantimos operação ininterrupta: manutenções, falhas de provedores e mudanças ou indisponibilidades das APIs da Meta e de terceiros podem afetar respostas e publicações agendadas. Publicações agendadas que falharem serão registradas com o motivo no painel para nova tentativa. Na máxima extensão permitida em lei, a Techne Digital não responde por lucros cessantes ou danos indiretos decorrentes do uso ou da indisponibilidade do serviço.</p>
<h2>Cancelamento e encerramento</h2>
<p>Você pode cancelar a assinatura e encerrar o uso a qualquer momento pela plataforma ou pelo canal de contato. Com o encerramento, as automações param, as contas conectadas são desconectadas e os dados do seu espaço são excluídos conforme a Política de Privacidade e a tabela de compartilhamento, ressalvadas obrigações legais de retenção. Podemos encerrar ou alterar o serviço com aviso prévio razoável aos clientes ativos.</p>
<h2>Alterações destes Termos</h2>
<p>Podemos atualizar estes Termos; a versão no topo indica a vigente. Mudanças relevantes serão comunicadas aos clientes da plataforma e podem exigir novo aceite registrado.</p>
${legalContactHtml()}`);
}

const RESET_PAGE = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Redefinir senha — Techne Automações</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><meta name="robots" content="noindex"><style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;color:#1c2733;display:grid;place-items:center;min-height:100vh;padding:20px}
.card{background:#fff;border:1px solid #e3e8ef;border-radius:16px;padding:30px;max-width:420px;width:100%}
h1{font-size:22px;margin:0 0 8px}p{color:#5b6b7d;line-height:1.6}
label{display:block;font-weight:700;font-size:13px;margin:14px 0 6px}
input{width:100%;padding:12px;border:1px solid #cfd9e4;border-radius:10px;font-size:15px}
button{width:100%;margin-top:18px;padding:13px;border:0;border-radius:10px;background:#0e7490;color:#fff;font-weight:800;font-size:15px;cursor:pointer}
#msg{margin-top:14px;font-size:14px;line-height:1.6}</style></head><body>
<div class="card"><h1>Criar nova senha</h1>
<p>Digite a nova senha da sua conta Techne Automações (mínimo 10 caracteres, com letra e número).</p>
<label>Nova senha</label><input type="password" id="pw" autocomplete="new-password">
<label>Repita a nova senha</label><input type="password" id="pw2" autocomplete="new-password">
<button onclick="reset()">Salvar nova senha</button><div id="msg"></div></div>
<script>
async function reset(){
  var pw=document.getElementById('pw').value,pw2=document.getElementById('pw2').value,msg=document.getElementById('msg');
  if(pw.length<10||!/[A-Za-z]/.test(pw)||!/\\d/.test(pw)){msg.textContent='A senha precisa de pelo menos 10 caracteres, com letra e número.';return}
  if(pw!==pw2){msg.textContent='As senhas não conferem.';return}
  var token=new URLSearchParams(location.search).get('token')||'';
  var r=await fetch('/api/reset-password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:token,password:pw})});
  var d=await r.json().catch(function(){return{}});
  if(r.ok){msg.innerHTML='Senha redefinida! <a href="/">Entrar na plataforma</a>';}
  else{msg.textContent=d.error||'Não foi possível redefinir. Peça um novo link.'}
}
</script></body></html>`;

const SIGNUP_PAGE = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Criar conta — Techne Automações | Automação de Instagram e WhatsApp com IA</title><meta name="description" content="Crie sua conta na Techne Automações e automatize Instagram e WhatsApp com agente de IA, Pix no chat e agendamento de posts. Planos a partir de R$ 149/mês, contatos ilimitados e IA integrada no plano IA, sem fidelidade."><link rel="canonical" href="https://automacoes.technedigital.com.br/cadastro"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;color:#1c2733;display:grid;place-items:center;min-height:100vh;padding:20px}
.card{background:#fff;border:1px solid #e3e8ef;border-radius:16px;padding:30px;max-width:460px;width:100%}
h1{font-size:23px;margin:0 0 8px}p{color:#5b6b7d;line-height:1.6}
label{display:block;font-weight:700;font-size:13px;margin:14px 0 6px}
input{width:100%;padding:12px;border:1px solid #cfd9e4;border-radius:10px;font-size:15px}
button{width:100%;margin-top:20px;padding:13px;border:0;border-radius:10px;background:#0e7490;color:#fff;font-weight:800;font-size:15px;cursor:pointer}
#msg{margin-top:14px;font-size:14px;line-height:1.6}
select{width:100%;padding:12px;border:1px solid #cfd9e4;border-radius:10px;font-size:15px;background:#fff}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.row3{display:grid;grid-template-columns:2fr 1fr;gap:12px}
@media(max-width:520px){.row,.row3{grid-template-columns:1fr}}
</style></head><body>
<div class="card"><h1>Criar sua conta</h1>
<p>Automatize o Instagram da sua empresa: atendimento, leads e postagens programadas. Assinatura mensal, cancele quando quiser.</p>
<label>Nome da empresa</label><input id="company" placeholder="Ex.: Clínica Sorriso">
<label>Seu nome</label><input id="name" placeholder="Nome completo">
<label>E-mail</label><input id="email" type="email" placeholder="voce@empresa.com.br">
<label>WhatsApp (com DDD)</label><input id="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="Ex.: (38) 98877-6655" maxlength="20">
<label>CPF ou CNPJ (para a cobrança)</label><input id="cpfCnpj" placeholder="Somente números">
<div class="row"><div><label>CEP</label><input id="postalCode" inputmode="numeric" autocomplete="postal-code" placeholder="Ex.: 30110-010" maxlength="12"></div>
<div><label>Bairro</label><input id="province" autocomplete="address-line3" placeholder="Bairro"></div></div>
<label>Endereço</label><input id="street" autocomplete="street-address" placeholder="Rua/avenida">
<div class="row3"><div><label>Complemento (opcional)</label><input id="complement" placeholder="Sala, bloco..."></div>
<div><label>Número</label><input id="addressNumber" placeholder="Ex.: 123"></div></div>
<div class="row3"><div><label>Cidade</label><input id="city" autocomplete="address-level2" placeholder="Cidade"></div>
<div><label>UF</label><select id="state"><option value="">Selecione</option><option value="AC">AC</option><option value="AL">AL</option><option value="AP">AP</option><option value="AM">AM</option><option value="BA">BA</option><option value="CE">CE</option><option value="DF">DF</option><option value="ES">ES</option><option value="GO">GO</option><option value="MA">MA</option><option value="MT">MT</option><option value="MS">MS</option><option value="MG">MG</option><option value="PA">PA</option><option value="PB">PB</option><option value="PR">PR</option><option value="PE">PE</option><option value="PI">PI</option><option value="RJ">RJ</option><option value="RN">RN</option><option value="RS">RS</option><option value="RO">RO</option><option value="RR">RR</option><option value="SC">SC</option><option value="SP">SP</option><option value="SE">SE</option><option value="TO">TO</option></select></div></div>
<label>Senha</label><input id="password" type="password" placeholder="Mínimo 10 caracteres, com letra e número">
<label>Plano</label><select id="planId" style="width:100%;padding:12px;border:1px solid #cfd9e4;border-radius:10px;font-size:15px;background:#fff"></select>
<p id="planInfo" style="font-size:13px;margin:8px 0 0"></p>
<label>Forma de pagamento da assinatura</label><select id="paymentMethod" style="width:100%;padding:12px;border:1px solid #cfd9e4;border-radius:10px;font-size:15px;background:#fff">
<option value="CREDIT_CARD">Cartão de crédito (renova sozinho todo mês)</option>
<option value="PIX">Pix (nova cobrança todo mês)</option>
<option value="BOLETO">Boleto (nova cobrança todo mês)</option></select>
<label style="display:flex;gap:10px;align-items:flex-start;font-weight:600;line-height:1.55;margin-top:18px;cursor:pointer">
<input type="checkbox" id="acceptTerms" style="width:auto;margin-top:3px">
<span>Li e aceito os <a href="/termos" target="_blank" rel="noopener">Termos de Uso</a> e a <a href="/privacidade" target="_blank" rel="noopener">Política de Privacidade</a>, incluindo o <a href="/compartilhamento-de-dados" target="_blank" rel="noopener">compartilhamento de dados</a> descrito neles.</span></label>
<button onclick="signup()">Criar conta e ir para o pagamento</button><div id="msg"></div>
<p style="text-align:center"><a href="/" style="color:#0e7490;font-weight:700;text-decoration:none">Já tenho conta</a></p></div>
<script>
(function(){
  var q=new URLSearchParams(location.search);
  if(q.get('nome'))document.getElementById('name').value=q.get('nome');
  if(q.get('email'))document.getElementById('email').value=q.get('email');
  fetch('/api/plans').then(function(r){return r.json()}).then(function(d){
    var sel=document.getElementById('planId');var plans=d.plans||[];
    sel.innerHTML=plans.map(function(p){
      return '<option value="'+p.id+'">'+p.name+' — R$ '+Number(p.value).toLocaleString('pt-BR',{minimumFractionDigits:2})+'/mês'+(p.featured?' ★ mais escolhido':'')+'</option>';
    }).join('')||'<option value="">Plano mensal</option>';
    var wanted=q.get('plano');
    var chosen=plans.filter(function(p){return p.id===wanted})[0]
      ||plans.filter(function(p){return p.featured})[0]||plans[0];
    if(chosen)sel.value=chosen.id;
    function showInfo(){
      var p=plans.filter(function(x){return x.id===sel.value})[0];
      document.getElementById('planInfo').textContent=p
        ?(p.description+' Contatos ilimitados, sem custo por contato.'
          +(p.aiIncluded?' IA integrada: '+Number(p.monthlyTokens).toLocaleString('pt-BR')+' tokens e '+p.monthlyImages+' imagens/mês.':''))
        :'';
    }
    sel.addEventListener('change',showInfo);showInfo();
  }).catch(function(){});
})();
function phoneDigits(v){var d=String(v||'').replace(/\\D/g,'');
  if(d.length>11&&d.slice(0,2)==='55')d=d.slice(2);
  return d.slice(0,11);}
function formatPhone(v){var d=phoneDigits(v);if(!d)return '';
  if(d.length<=2)return '('+d;
  var rest=d.slice(2),cut=rest.charAt(0)==='9'?5:4;
  if(rest.length>cut)rest=rest.slice(0,cut)+'-'+rest.slice(cut);
  return '('+d.slice(0,2)+') '+rest;}
document.getElementById('phone').addEventListener('input',function(e){
  e.target.value=formatPhone(e.target.value);
});
document.getElementById('postalCode').addEventListener('input',function(e){
  var d=e.target.value.replace(/\\D/g,'').slice(0,8);
  e.target.value=d.length>5?d.slice(0,5)+'-'+d.slice(5):d;
});
async function signup(){
  var msg=document.getElementById('msg');
  var phoneNum=phoneDigits(document.getElementById('phone').value);
  if(!/^[1-9][0-9](9[0-9]{8}|[0-9]{8})$/.test(phoneNum)){
    msg.textContent='Informe seu WhatsApp com DDD e o 9 na frente: 11 dígitos no total (ex.: 38 98877-6655).';return}
  var cep=document.getElementById('postalCode').value.replace(/\\D/g,'');
  if(cep.length!==8){msg.textContent='Informe o CEP com 8 dígitos (ex.: 30110-010).';return}
  if(document.getElementById('street').value.trim().length<3){msg.textContent='Informe o endereço (rua/avenida) para a cobrança.';return}
  if(!document.getElementById('addressNumber').value.trim()){msg.textContent='Informe o número do endereço (ou S/N).';return}
  if(document.getElementById('province').value.trim().length<2){msg.textContent='Informe o bairro.';return}
  if(document.getElementById('city').value.trim().length<2){msg.textContent='Informe a cidade.';return}
  if(!document.getElementById('state').value){msg.textContent='Selecione a UF do endereço.';return}
  if(!document.getElementById('acceptTerms').checked){
    msg.textContent='Para criar a conta, aceite os Termos de Uso e a Política de Privacidade.';return}
  msg.textContent='Criando sua conta...';
  var body={company:document.getElementById('company').value,name:document.getElementById('name').value,
    email:document.getElementById('email').value,phone:phoneNum,cpfCnpj:document.getElementById('cpfCnpj').value,
    address:{postalCode:cep,street:document.getElementById('street').value.trim(),
      number:document.getElementById('addressNumber').value.trim(),
      complement:document.getElementById('complement').value.trim(),
      province:document.getElementById('province').value.trim(),
      city:document.getElementById('city').value.trim(),
      state:document.getElementById('state').value},
    password:document.getElementById('password').value,
    acceptTerms:true,
    planId:document.getElementById('planId').value,
    paymentMethod:document.getElementById('paymentMethod').value};
  var r=await fetch('/api/signup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  var d=await r.json().catch(function(){return{}});
  if(r.ok&&d.checkoutUrl){msg.textContent='Conta criada! Redirecionando para o pagamento seguro do Asaas...';location.href=d.checkoutUrl;}
  else if(r.ok){msg.textContent=d.message||'Conta criada! Verifique seu e-mail.';}
  else{msg.textContent=d.error||('Não foi possível criar a conta (erro '+r.status+'). Tente de novo ou fale com a Techne.')}
}
</script></body></html>`;

let dbReady = (async () => {
  const fromPg = await initPostgres();
  if (!fromPg) loadDb();
})();

const server = http.createServer((req, res) => {
  auditContext.run({ ip: clientIp(req),
    userAgent: summarizeUserAgent(req.headers['user-agent']) },
  () => { void handleRequest(req, res); });
});
async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (url.pathname === '/health') {
      await dbReady;
      return sendJson(res, 200, { ok: true, app: 'Techne Automações', db: databaseKind() });
    }
    if (url.pathname === '/webhook/instagram') return await handleWebhook(req, res, url);
    if (url.pathname === '/auth/instagram/connect') return handleInstagramConnect(req, res, url);
    if (url.pathname === '/auth/instagram/callback') return await handleInstagramCallback(req, res, url);
    if (url.pathname === '/auth/whatsapp/callback') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>WhatsApp — Techne Automações</title></head><body style="font-family:system-ui,sans-serif;padding:32px;text-align:center"><h1>Quase lá</h1><p>Volte para a Techne Automações para concluir a conexão do WhatsApp.</p><script>try{window.close()}catch(e){}</script></body></html>');
    }
    if (url.pathname === '/privacidade' || url.pathname === '/privacidade/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(privacyPageHtml());
    }
    if (url.pathname === '/termos' || url.pathname === '/termos/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(termsPageHtml());
    }
    if (url.pathname === '/compartilhamento-de-dados' || url.pathname === '/compartilhamento-de-dados/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(sharingPageHtml());
    }
    if (url.pathname === '/exclusao-de-dados' || url.pathname === '/exclusao-de-dados/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(deletionPageHtml());
    }
    if ((url.pathname === '/webhook/whatsapp' || url.pathname === '/webhook/messenger')) {
      if (req.method === 'GET') {
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge') || '';
        if (mode === 'subscribe' && META_VERIFY_TOKEN && token === META_VERIFY_TOKEN) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          return res.end(challenge);
        }
        res.writeHead(403); return res.end('Verificação recusada.');
      }
      if (req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        let payload = {};
        try { payload = JSON.parse(raw || '{}'); } catch { /* inválido */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        if (url.pathname === '/webhook/whatsapp') void handleWhatsAppWebhook(payload);
        else void handleMessengerWebhook(payload);
        return;
      }
    }
    if (url.pathname === '/webhook/asaas-vendas' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let payload = {};
      try { payload = JSON.parse(raw || '{}'); } catch { /* inválido */ }
      const wsId = url.searchParams.get('workspaceId') || '';
      const ws = db.workspaces.find((w) => w.id === wsId);
      const cfg = ws ? getIntegrations(ws).asaas : null;
      const token = req.headers['asaas-access-token'] || '';
      if (!ws || (cfg.webhookToken && token !== cfg.webhookToken)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false }));
      }
      const payment = payload.payment || {};
      const order = (db.orders || []).find((o) => o.workspaceId === ws.id &&
        (o.id === payment.externalReference || o.paymentId === payment.id));
      if (order && ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(payload.event || '')) {
        await markOrderPaid(order, payment);
      }
      console.log('[vendas] webhook evento=' + (payload.event || '') + ' workspace=' + ws.slug);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (['/webhook/asaas', '/webhook/asaas/', '/api/asaas/webhook', '/api/webhook/asaas']
        .includes(url.pathname) && req.method === 'POST') {
      const b = billingSettings();
      const token = req.headers['asaas-access-token'] || '';
      if (b.webhookToken && token !== b.webhookToken) {
        console.error('[asaas] webhook recusado: token divergente do Financeiro ' +
          '(header asaas-access-token ' + (token ? 'presente, diferente' : 'ausente') +
          '). Confira URL/token no Asaas.');
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false }));
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let payload = {};
      try { payload = JSON.parse(raw || '{}'); } catch { /* corpo inválido */ }
      const event = payload.event || '';
      const payment = payload.payment || null;
      const subscription = payload.subscription || null;
      const checkout = payload.checkout || null;
      let ws = null;
      const extRef = (payment && payment.externalReference) ||
        (subscription && subscription.externalReference) ||
        (checkout && checkout.externalReference) || '';
      if (extRef) ws = db.workspaces.find((w) => w.id === extRef) || null;
      if (!ws && checkout && checkout.id) {
        const sub0 = (db.subscriptions || []).find((x) => x.checkoutId === checkout.id);
        if (sub0) ws = db.workspaces.find((w) => w.id === sub0.workspaceId) || null;
      }
      if (!ws && payment && payment.subscription) {
        const sub = (db.subscriptions || []).find((x) => x.subscriptionId === payment.subscription);
        if (sub) ws = db.workspaces.find((w) => w.id === sub.workspaceId) || null;
      }
      if (!ws && subscription && subscription.id) {
        const sub = (db.subscriptions || []).find((x) => x.subscriptionId === subscription.id);
        if (sub) ws = db.workspaces.find((w) => w.id === sub.workspaceId) || null;
      }
      if (!ws) {
        const custId = (payment && payment.customer) || (subscription && subscription.customer) ||
          (checkout && checkout.customer) || '';
        if (custId) {
          const sub0 = (db.subscriptions || []).find((x) => x.customerId === custId);
          if (sub0) ws = db.workspaces.find((w) => w.id === sub0.workspaceId) || null;
        }
      }
      if (ws && (checkout || subscription)) {
        const sub = (db.subscriptions || []).find((x) => x.workspaceId === ws.id);
        if (sub) {
          if (checkout && checkout.id) sub.checkoutId = sub.checkoutId || checkout.id;
          if (checkout && checkout.customer && !sub.customerId) sub.customerId = checkout.customer;
          if (event === 'CHECKOUT_PAID') {
            sub.checkoutPaidAt = now(); sub.lastPaymentStatus = 'CHECKOUT_PAID';
            activateWorkspaceBilling(ws, sub, 'checkout pago');
          }
          if (event === 'CHECKOUT_CANCELED') sub.checkoutCancelledAt = now();
          if (event === 'CHECKOUT_EXPIRED') sub.checkoutExpiredAt = now();
          if (subscription && subscription.id) {
            sub.subscriptionId = subscription.id;
            if (subscription.customer) sub.customerId = subscription.customer;
            if (subscription.nextDueDate) sub.nextDueDate = subscription.nextDueDate;
            if (subscription.billingType) sub.paymentMethod = subscription.billingType;
          }
          sub.updatedAt = now();
        }
      }
      if (payment && payment.id) {
        if (ws && payment.subscription) {
          const sub = (db.subscriptions || []).find((x) => x.workspaceId === ws.id);
          if (sub && !sub.subscriptionId) sub.subscriptionId = payment.subscription;
        }
        upsertPaymentRecord(ws ? ws.id : '', payment, event);
        applyPaymentStatus(ws, payment, event);
      }
      if (subscription && ws && ['SUBSCRIPTION_DELETED', 'SUBSCRIPTION_INACTIVATED'].includes(event)) {
        const sub = (db.subscriptions || []).find((x) => x.workspaceId === ws.id);
        if (sub) { sub.status = 'cancelled'; sub.cancelledAt = sub.cancelledAt || now(); sub.updatedAt = now(); }
        audit(null, 'billing.subscription_cancelled', `Assinatura de "${ws.name}" cancelada no Asaas.`, ws.id);
      }
      console.log(`[asaas] webhook evento=${event} workspace=${ws ? ws.slug : 'NAO-VINCULADO'}` +
        ` checkout=${(checkout && checkout.id) || '-'} assinatura=${(subscription && subscription.id) || (payment && payment.subscription) || '-'}` +
        ` pagamento=${(payment && payment.id) || '-'} cliente=${(payment && payment.customer) || (subscription && subscription.customer) || (checkout && checkout.customer) || '-'}`);
      saveDb();
      if (!ws || event === 'CHECKOUT_PAID' || event === 'SUBSCRIPTION_CREATED') {
        void syncBillingSubscriptions('webhook', true);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (url.pathname === '/auth/google') {
      const social = db.settings.social || {};
      if (!social.googleClientId) {
        res.writeHead(302, { Location: '/?social=nao-configurado' });
        return res.end();
      }
      const redirectUri = (process.env.APP_URL || 'https://automacoes.technedigital.com.br') + '/auth/google/callback';
      const params = new URLSearchParams({ client_id: social.googleClientId, redirect_uri: redirectUri,
        response_type: 'code', scope: 'openid email profile', prompt: 'select_account' });
      res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString() });
      return res.end();
    }
    if (url.pathname === '/auth/google/callback') {
      const social = db.settings.social || {};
      const code = url.searchParams.get('code') || '';
      try {
        const redirectUri = (process.env.APP_URL || 'https://automacoes.technedigital.com.br') + '/auth/google/callback';
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ code, client_id: social.googleClientId,
            client_secret: social.googleClientSecret, redirect_uri: redirectUri,
            grant_type: 'authorization_code' }),
          signal: AbortSignal.timeout(15000),
        });
        const tokenData = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokenData.access_token) throw new Error('token');
        const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: 'Bearer ' + tokenData.access_token },
          signal: AbortSignal.timeout(15000),
        });
        const info = await infoRes.json().catch(() => ({}));
        const email = cleanEmail(info.email || '');
        if (!email) throw new Error('email');
        const existing = db.users.find((u) => u.email === email && u.active !== false);
        if (existing && existing.totp && existing.totp.enabled) {
          recordAccess(req, { email, userId: existing.id, ok: false, reason: 'google_2fa_exigido' });
          saveDb();
          res.writeHead(302, { Location: '/?social=2fa' });
          return res.end();
        }
        if (existing) {
          const ws = db.workspaces.find((w) => w.id === existing.workspaceId);
          if (existing.role !== 'admin' && (!ws || !ws.active)) {
            res.writeHead(302, { Location: '/?social=aguardando-pagamento' });
            return res.end();
          }
          existing.lastLoginAt = now();
          recordAccess(req, { email, userId: existing.id, ok: true, reason: 'login_google' });
          audit(existing, 'auth.login_google', `${email} entrou com Google.`);
          const cookie = sessionCookie(existing, req);
          saveDb();
          res.writeHead(302, { Location: '/', 'Set-Cookie': cookie });
          return res.end();
        }
        const params = new URLSearchParams({ nome: info.name || '', email });
        res.writeHead(302, { Location: '/cadastro?' + params.toString() });
        return res.end();
      } catch {
        res.writeHead(302, { Location: '/?social=erro' });
        return res.end();
      }
    }
    if (url.pathname === '/cadastro') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(SIGNUP_PAGE);
    }
    if (url.pathname === '/redefinir-senha') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(RESET_PAGE);
    }
    if (SEO_PATHS.includes(url.pathname)) return handleSeoRoute(req, res, url);
    if (url.pathname.startsWith('/media/')) return handlePublicMedia(req, res, url);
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
}

dbReady.then(() => server.listen(PORT, () => {
  runScheduler(); // retoma agendamentos vencidos ao subir
  setInterval(runScheduler, 60 * 1000).unref();
  setInterval(pruneConversations, 3600 * 1000).unref();
  setInterval(() => { void runFollowUps(); }, 5 * 60 * 1000).unref();
  runMeetingReminders();
  setInterval(runMeetingReminders, 5 * 60 * 1000).unref();
  setInterval(() => { void runBroadcastScheduler(); }, 60 * 1000).unref();
  setInterval(() => { void runMetricsRefresh(); }, 6 * 3600 * 1000).unref();
  setTimeout(() => { void runMetricsRefresh(); }, 90 * 1000).unref();
  void runBroadcastScheduler();
  maybeDailyBackup();
  setInterval(maybeDailyBackup, 6 * 3600 * 1000).unref();
  setTimeout(() => { void syncBillingSubscriptions('startup', true); }, 20 * 1000).unref();
  setInterval(() => { void syncBillingSubscriptions('auto'); }, 3 * 60 * 1000).unref();
  console.log(`Techne Automações ouvindo na porta ${PORT} (dados em ${DATA_DIR}, banco: ${databaseKind()})`);
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.log('Aviso: ADMIN_EMAIL/ADMIN_PASSWORD não definidos; nenhum administrador será criado e o login ficará indisponível.');
  }
  if (!SESSION_SECRET) console.log('Aviso: SESSION_SECRET não definido; usando segredo derivado. Defina um valor longo e aleatório em produção.');
  if (!oauthConfigured()) console.log('Aviso: login unificado do Instagram não configurado (META_APP_ID/META_CONFIG_ID/META_REDIRECT_URI); conexão manual disponível.');
}));

// build: upload de mídia nos agendamentos (arquivo do aparelho ou link público)

// build: postgres + smtp

/* seletor cliente foto v3 */
