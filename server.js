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
const { AsyncLocalStorage } = require('async_hooks');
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
    whatsapp: { phoneNumberId: '', token: '', wabaId: '' },
    whatsappNumbers: [],
    ai: { enabled: false, provider: 'openai', apiKey: '', model: '', instructions: '', goal: '', knowledge: '', knowledgeFiles: [],
      channels: { instagram: true, comments: false, whatsapp: false, messenger: false } },
    calendar: { link: '', icalUrl: '', calendlyToken: '', calendlyEventType: '' },
    sheets: { url: '' },
    zapier: { url: '' },
    crm: { url: '', provider: '' },
    asaas: { apiKey: '', environment: 'sandbox', webhookToken: '' },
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
      channels: { ...base.ai.channels, ...((raw.ai && raw.ai.channels) || {}) } },
    calendar: { ...base.calendar, ...(raw.calendar || {}) },
    asaas: { ...base.asaas, ...(raw.asaas || {}) },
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
      configured: Boolean(it.whatsapp.phoneNumberId && it.whatsapp.token) },
    whatsappNumbers: (it.whatsappNumbers || []).map((n) => ({ id: n.id, label: n.label || '',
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
      hasApiKey: Boolean(it.ai.apiKey || (db.settings && db.settings.creativeAi && db.settings.creativeAi.apiKey)),
      channels: { instagram: true, comments: false, whatsapp: false, messenger: false, ...(it.ai.channels || {}) },
      configured: Boolean(it.ai.enabled && (it.ai.apiKey || (db.settings && db.settings.creativeAi && db.settings.creativeAi.apiKey))) },
    quickReplies: it.quickReplies || [], followUp: it.followUp, businessHours: it.businessHours,
    asaas: { environment: it.asaas.environment || 'sandbox', hasApiKey: Boolean(it.asaas.apiKey),
      hasWebhookToken: Boolean(it.asaas.webhookToken), configured: Boolean(it.asaas.apiKey),
      webhookUrl: (process.env.APP_URL || 'https://automacoes.technedigital.com.br') + '/webhook/asaas-vendas?workspaceId=' + workspace.id },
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
  const ig = ws.instagram || emptyInstagram();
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

function resolveAi(workspace) {
  const ai = getIntegrations(workspace).ai;
  if (ai.apiKey) return ai;
  const c = db.settings && db.settings.creativeAi;
  if (c && c.apiKey) return { ...ai, provider: c.provider || 'gemini', apiKey: c.apiKey, model: ai.model && ai.provider === c.provider ? ai.model : '' };
  return ai;
}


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
    count: Number(extra.count) || 1, at: now() });
  db.usage = db.usage.slice(0, 20000);
  saveDb();
}
function monthKey(d) { return String(d || '').slice(0, 7); }
function usageSummary(workspaceId, month) {
  const m = month || monthKey(now());
  const rows = (db.usage || []).filter((u) => u.workspaceId === workspaceId && monthKey(u.at) === m);
  const sum = { month: m, aiCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
    images: 0, captions: 0, whatsappSent: 0, whatsappReceived: 0, costUsd: 0 };
  const prices = usagePrices();
  for (const u of rows) {
    if (u.kind === 'ai_text' || u.kind === 'ai_caption') {
      sum.aiCalls += 1; sum.inputTokens += u.inputTokens; sum.outputTokens += u.outputTokens;
      sum.totalTokens += u.totalTokens;
      if (u.kind === 'ai_caption') sum.captions += 1;
      const inp = prices[(u.provider || 'gemini') + 'InputPer1M'] || 0;
      const out = prices[(u.provider || 'gemini') + 'OutputPer1M'] || 0;
      sum.costUsd += (u.inputTokens / 1e6) * inp + (u.outputTokens / 1e6) * out;
    } else if (u.kind === 'ai_image') { sum.images += u.count; sum.costUsd += u.count * (prices.imageEach || 0); }
    else if (u.kind === 'whatsapp_sent') { sum.whatsappSent += u.count; sum.costUsd += u.count * (prices.whatsappPerMessage || 0); }
    else if (u.kind === 'whatsapp_received') { sum.whatsappReceived += u.count; }
  }
  sum.costUsd = Math.round(sum.costUsd * 10000) / 10000;
  sum.costBrl = Math.round(sum.costUsd * (prices.usdBrl || 5.4) * 100) / 100;
  return sum;
}
function usageLimitHit(workspace, kind) {
  const limits = workspace.usageLimits || {};
  const sum = usageSummary(workspace.id);
  if (kind === 'tokens' && limits.monthlyTokens > 0 && sum.totalTokens >= limits.monthlyTokens) return true;
  if (kind === 'images' && limits.monthlyImages > 0 && sum.images >= limits.monthlyImages) return true;
  if (kind === 'whatsapp' && limits.monthlyWhatsapp > 0 && sum.whatsappSent >= limits.monthlyWhatsapp) return true;
  return false;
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
      const number = allWhatsAppNumbers(workspace)[0];
      if (!number) return { ok: false, httpStatus: 400, error: 'Nenhum número de WhatsApp configurado neste espaço. Configure em Integrações antes de responder.' };
      if (!recipientId) return { ok: false, httpStatus: 400, error: 'Esta conversa não tem um número de WhatsApp válido para responder.' };
      const r = await sendWhatsAppDetailed(number, recipientId, text, workspace);
      return r.ok ? { ok: true }
        : { ok: false, httpStatus: 400, error: friendlyMetaError('whatsapp', r.data, r.status) };
    }
    if (conv.channel === 'messenger') {
      const token = workspace.instagram && workspace.instagram.accessToken;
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
    const ig = normalizeInstagram(workspace.instagram);
    if (!ig.accessToken || !ig.accountId) {
      return { ok: false, httpStatus: 400, error: 'Instagram não conectado neste espaço. Conecte a conta na tela Instagram antes de responder.' };
    }
    if (!recipientId) return { ok: false, httpStatus: 400, error: 'Esta conversa não tem um destinatário válido no Instagram.' };
    const data = await sendInstagramMessage(workspace, { id: recipientId }, { text, buttons: [] });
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

async function aiReply(workspace, userText, extraInstructions = '', conv = null) {
  if (automationsBlocked(workspace)) return null;
  const ai = resolveAi(workspace);
  if (!ai.enabled || !ai.apiKey) return null;
  if (usageLimitHit(workspace, 'tokens')) { console.log('[uso] limite mensal de tokens atingido workspace=' + workspace.slug); return null; }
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
      recordUsage(workspace, 'ai_text', { provider: 'gemini', model: usedModel,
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
      recordUsage(workspace, 'ai_text', { provider: 'claude', model: effectiveAiModel('claude', ai.model),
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
      recordUsage(workspace, 'ai_text', { provider: 'openai', model: effectiveAiModel('openai', ai.model),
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
function allWhatsAppNumbers(workspace) {
  const it = getIntegrations(workspace);
  const list = [];
  if (it.whatsapp.phoneNumberId && it.whatsapp.token) {
    list.push({ id: 'principal', label: 'Principal', phoneNumberId: it.whatsapp.phoneNumberId,
      wabaId: it.whatsapp.wabaId || '', token: it.whatsapp.token });
  }
  for (const n of it.whatsappNumbers || []) {
    if (n.phoneNumberId && n.token) list.push(n);
  }
  return list;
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
  return upsertLead(conv);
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
    } else if (step.type === 'ai') {
      const ws = db.workspaces.find((w) => w.id === conv.workspaceId);
      const d = conv.state.data || {};
      const aiText = ws ? await aiReply(ws, renderText(step.prompt || 'Cumprimente e ajude o cliente.', d),
        step.instructions || '') : null;
      if (aiText) replies.push({ text: aiText, buttons: [] });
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
    const workspace = db.workspaces.find((w) => w.id === workspaceId);
    if (workspace) {
      fireIntegrations(workspace, 'conversa.iniciada', {
        contact: { username: username || '', origem: channel },
      });
    }
  }
  if (username) conv.username = username;
  return conv;
}
function pushMessage(conv, from, text, buttons) {
  conv.messages.push({ from, text, buttons: buttons || [], at: now() });
  conv.updatedAt = now();
  if (from === 'user') conv.followUpSentAt = null;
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
  let campaign = findCampaign(workspace.id, triggerType, text);
  if (!campaign) {
    const intentCampaigns = db.campaigns.filter((c) => c.workspaceId === workspace.id && c.active &&
      c.trigger.type === triggerType && c.trigger.intent);
    if (intentCampaigns.length) campaign = await classifyIntent(workspace, intentCampaigns, text);
  }
  if (!campaign) {
    const channels = getIntegrations(workspace).ai.channels || {};
    if (triggerType === 'comment') {
      if (!channels.comments) return [];
      const aiComment = await aiReply(workspace, text,
        'A pessoa comentou num post. Responda convidando para continuar no direct.');
      return aiComment ? [{ text: aiComment, buttons: [] }] : [];
    }
    if (channels.instagram === false) return [];
    const aiText = await aiReply(workspace, text, '', conv);
    if (aiText) return [{ text: await processAiSale(workspace, conv, aiText), buttons: [] }];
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
async function handleUserMessage(workspace, { userId, username, channel, triggerType, text }) {
  const conv = getOrCreateConversation(workspace.id, { userId, username, channel });
  pushMessage(conv, 'user', text);
  if (channel !== 'simulador') {
    recordEvent(workspace.id, triggerType === 'comment' ? 'comment' : 'message',
      triggerType === 'comment' ? '💬 Novo comentário no Instagram' : '✉ Nova mensagem no Instagram',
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
    if (!chosen && triggerType === 'direct' && !findCampaign(workspace.id, 'direct', text)) {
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
        const { replies } = await handleUserMessage(workspace, {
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
        const { replies } = await handleUserMessage(workspace, {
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
  let fileName;
  let finalPath;
  do {
    fileName = crypto.randomBytes(24).toString('hex') + detected.ext;
    finalPath = path.join(MEDIA_DIR, fileName);
  } while (fs.existsSync(finalPath));
  try {
    await fs.promises.rename(tmpPath, finalPath);
    await fs.promises.chmod(finalPath, 0o644).catch(() => {});
  } catch (err) {
    await discard();
    console.error('[media] falha ao gravar arquivo:', err.message);
    return sendJson(res, 500, { ok: false, error: 'Não conseguimos guardar o arquivo. Tente de novo em instantes.' });
  }
  if (!Array.isArray(db.media)) db.media = [];
  db.media.unshift({
    id: uid('media'), workspaceId: workspace.id, fileName,
    kind: detected.kind, contentType: detected.contentType, size: total,
    createdAt: now(), createdBy: user.id,
  });
  // Auditoria sem nome original e sem o nome aleatório (a URL é a chave).
  audit(user, 'media.uploaded',
    'Arquivo de ' + (detected.kind === 'video' ? 'vídeo' : 'imagem') + ' (' +
    detected.ext.slice(1).toUpperCase() + ', ' + formatMediaSize(total) +
    ') enviado em "' + workspace.name + '".', workspace.id);
  try { saveDb(); } catch (err) { console.error('[media] falha ao salvar registro:', err.message); }
  const mediaPath = '/media/' + fileName;
  return sendJson(res, 201, {
    ok: true, url: publicBaseUrl(req) + mediaPath, path: mediaPath,
    kind: detected.kind, contentType: detected.contentType, size: total,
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

function sanitizeSchedule(input, workspaceId, existing) {
  const type = SCHEDULE_TYPES.includes(input.type) ? input.type : 'post';
  const mediaUrl = String(input.mediaUrl || '').trim().slice(0, 1000);
  let parsed = null;
  try { parsed = new URL(mediaUrl); } catch { /* inválida */ }
  if (!parsed || parsed.protocol !== 'https:') {
    return { error: 'Envie o arquivo ou cole o link público da mídia começando com https://.' };
  }
  const when = new Date(input.scheduledAt || '');
  if (Number.isNaN(when.getTime())) return { error: 'Informe a data e a hora da publicação.' };
  return {
    schedule: {
      id: existing ? existing.id : uid('post'),
      workspaceId, type, mediaUrl,
      caption: String(input.caption || '').slice(0, 2200),
        crossPostFacebook: input.crossPostFacebook !== false,
      scheduledAt: when.toISOString(),
      status: 'agendado',
      containerId: null, mediaId: null, error: '',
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
  const ig = normalizeInstagram(workspace.instagram);
  const pages = await graphFetch('/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}', { token: ig.accessToken });
  const list = (pages.data && pages.data.data) || [];
  const page = list.find((pg) => pg.instagram_business_account &&
    String(pg.instagram_business_account.id) === String(ig.accountId)) || list[0];
  if (!page) return { ok: false, error: 'Nenhuma Página do Facebook vinculada encontrada.' };
  const token = page.access_token || ig.accessToken;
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
  const ig = normalizeInstagram(workspace.instagram);
  if (ig.status !== 'connected' || !ig.accountId || !ig.accessToken) {
    return fail('Instagram não conectado neste espaço. Conecte a conta antes de publicar.');
  }
  schedule.status = 'publicando';
  schedule.error = '';
  schedule.updatedAt = now();
  saveDb();
  console.log(`[agendamentos] publicando workspace=${workspace.slug} tipo=${schedule.type} id=${schedule.id}`);
  try {
    const plainCaption = stripRichMarkup(schedule.caption);
    const form = schedule.type === 'reel'
      ? { media_type: 'REELS', video_url: schedule.mediaUrl, caption: plainCaption, share_to_feed: 'true' }
      : { image_url: schedule.mediaUrl, caption: plainCaption };
    const created = await graphFetch(`/${encodeURIComponent(ig.accountId)}/media`, {
      method: 'POST', token: ig.accessToken, form,
    });
    if (!created.ok || !created.data.id) return fail(publishErrorMessage(created.data, created.status));
    schedule.containerId = String(created.data.id);
    schedule.updatedAt = now();
    saveDb();
    let ready = false;
    for (let i = 0; i < SCHEDULE_POLL_MAX; i++) {
      const st = await graphFetch(
        `/${encodeURIComponent(schedule.containerId)}?fields=status_code`, { token: ig.accessToken });
      const code = st.data && st.data.status_code;
      if (code === 'FINISHED') { ready = true; break; }
      if (code === 'ERROR' || code === 'EXPIRED') {
        return fail('A Meta não conseguiu processar a mídia (status ' + code + '). ' +
          'Confira formato, tamanho e se a URL é pública.');
      }
      if (i < SCHEDULE_POLL_MAX - 1) await new Promise((r) => setTimeout(r, SCHEDULE_POLL_MS));
    }
    if (!ready) return fail('A mídia demorou demais para processar na Meta. Tente publicar de novo em alguns minutos.');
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
  const ig = normalizeInstagram(workspace.instagram);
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
    'zapier', 'crm', 'ai', 'calendar', 'save', 'setfield'];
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
function upsertPaymentRecord(workspaceId, payment, event) {
  if (!Array.isArray(db.payments)) db.payments = [];
  if (!Array.isArray(db.contacts)) db.contacts = [];
  if (!Array.isArray(db.broadcasts)) db.broadcasts = [];
  if (!Array.isArray(db.products)) db.products = [];
  if (!Array.isArray(db.orders)) db.orders = [];
  if (!Array.isArray(db.events)) db.events = [];
  if (!db.settings.social) db.settings.social = { googleClientId: '', googleClientSecret: '' };
  if (!db.settings.creativeAi) db.settings.creativeAi = { provider: 'gemini', apiKey: '', model: '', useAgentToken: true };
  let rec = db.payments.find((p) => p.id === payment.id);
  if (!rec) { rec = { id: payment.id, workspaceId }; db.payments.unshift(rec); }
  rec.workspaceId = workspaceId || rec.workspaceId;
  rec.subscriptionId = payment.subscription || rec.subscriptionId || '';
  rec.status = payment.status || rec.status || '';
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
function applyPaymentStatus(workspace, payment, event) {
  if (!workspace) return;
  if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
  let sub = db.subscriptions.find((x) => x.workspaceId === workspace.id);
  if (!sub) { sub = { workspaceId: workspace.id }; db.subscriptions.unshift(sub); }
  sub.lastPaymentStatus = payment.status || sub.lastPaymentStatus || '';
  sub.updatedAt = now();
  const paid = ['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH'].includes(payment.status) ||
    ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(event);
  if (paid) {
    sub.status = 'active';
    sub.pastDueSince = null;
    if (!workspace.active) {
      workspace.active = true;
      audit(null, 'billing.activated', `Pagamento confirmado: "${workspace.name}" ativado.`, workspace.id);
    }
  } else if (payment.status === 'OVERDUE' || event === 'PAYMENT_OVERDUE') {
    if (sub.status !== 'past_due' || !sub.pastDueSince) sub.pastDueSince = now();
    sub.status = 'past_due';
    if (payment.dueDate) sub.nextDueDate = payment.dueDate;
    audit(null, 'billing.overdue', `Fatura vencida de "${workspace.name}".`, workspace.id);
  } else if (['REFUNDED', 'CHARGEBACK_REQUESTED'].includes(payment.status)) {
    sub.status = 'refunded';
  }
  const overdue = payment.status === 'OVERDUE' || event === 'PAYMENT_OVERDUE';
  if (paid || overdue) {
    const rec = (db.payments || []).find((x) => x.id === payment.id);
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


function activateWorkspaceBilling(workspace, sub, reason) {
  if (!workspace) return false;
  if (!Array.isArray(db.subscriptions)) db.subscriptions = [];
  const rec = sub || db.subscriptions.find((x) => x.workspaceId === workspace.id);
  if (rec) {
    rec.status = 'active';
    rec.pastDueSince = null;
    rec.updatedAt = now();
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
 * ou chegar sem vínculo completo (checkout cria cliente/assinatura novos).
 * Consulta só assinaturas não ativas, no máximo a cada 2 min no automático. */
async function syncBillingSubscriptions(reason, force) {
  const b = billingSettings();
  if (!b.apiKey || billingSyncRunning) return { updated: 0, activated: 0, skipped: true };
  const nowMs = Date.now();
  if (!force && nowMs - billingSyncLastAt < 2 * 60 * 1000) {
    return { updated: 0, activated: 0, skipped: true };
  }
  const pending = (db.subscriptions || []).filter((sub) =>
    sub && sub.status !== 'active' && sub.status !== 'cancelled' &&
    (sub.checkoutId || sub.subscriptionId || sub.customerId)).slice(0, 50);
  if (!pending.length) { billingSyncLastAt = nowMs; return { updated: 0, activated: 0 }; }
  billingSyncRunning = true;
  billingSyncLastAt = nowMs;
  let updated = 0; let activated = 0;
  try {
    for (const sub of pending) {
      const ws = db.workspaces.find((w) => w.id === sub.workspaceId);
      if (!ws) continue;
      const wasActive = sub.status === 'active' && ws.active;
      try {
        if (sub.checkoutPaidAt && sub.status !== 'active') {
          activateWorkspaceBilling(ws, sub, 'checkout pago');
        }
        if (sub.checkoutId) {
          const co = await asaasFetch(`/checkouts/${encodeURIComponent(sub.checkoutId)}`);
          if (co.ok && co.data) {
            const d = co.data;
            const sid = d.subscription || (d.subscriptionData || {}).id ||
              (d.subscription && d.subscription.id) || '';
            if (sid && typeof sid === 'string') sub.subscriptionId = sid;
            const cid = d.customer || (d.customerData || {}).id || '';
            if (cid && typeof cid === 'string' && !sub.customerId) sub.customerId = cid;
            if (String(d.status || '').toUpperCase() === 'PAID') {
              sub.checkoutPaidAt = sub.checkoutPaidAt || now();
              sub.lastPaymentStatus = 'CHECKOUT_PAID';
              activateWorkspaceBilling(ws, sub, 'checkout pago');
            }
          } else {
            console.log(`[asaas] sync checkout http=${co.status} workspace=${ws.slug}`);
          }
        }
        if (!sub.subscriptionId && sub.customerId) {
          const r = await asaasFetch(
            `/subscriptions?customer=${encodeURIComponent(sub.customerId)}&limit=20`);
          const list = r.ok && Array.isArray(r.data.data) ? r.data.data : [];
          const match = list.find((x) => x.externalReference === ws.id) || list[0];
          if (match && match.id) {
            sub.subscriptionId = match.id;
            if (match.customer) sub.customerId = match.customer;
            if (match.nextDueDate) sub.nextDueDate = match.nextDueDate;
          }
        }
        const payments = new Map();
        const collect = (list) => {
          for (const pay of list || []) if (pay && pay.id) payments.set(pay.id, pay);
        };
        if (sub.subscriptionId) {
          const r = await asaasFetch(
            `/subscriptions/${encodeURIComponent(sub.subscriptionId)}/payments`);
          if (r.ok) collect(r.data.data);
        }
        if (sub.customerId) {
          const r = await asaasFetch(
            `/payments?customer=${encodeURIComponent(sub.customerId)}&limit=20`);
          if (r.ok) collect(r.data.data);
        }
        {
          const r = await asaasFetch(
            `/payments?externalReference=${encodeURIComponent(ws.id)}&limit=20`);
          if (r.ok) collect(r.data.data);
        }
        for (const payment of payments.values()) {
          if (payment.subscription && sub.subscriptionId &&
              payment.subscription !== sub.subscriptionId &&
              payment.externalReference !== ws.id) continue;
          if (payment.subscription && !sub.subscriptionId) {
            sub.subscriptionId = payment.subscription;
          }
          if (payment.customer && !sub.customerId) sub.customerId = payment.customer;
          upsertPaymentRecord(ws.id, payment, 'SYNC');
          applyPaymentStatus(ws, payment, '');
          updated += 1;
        }
        if (sub.checkoutPaidAt && sub.status !== 'active') {
          activateWorkspaceBilling(ws, sub, 'checkout pago');
        }
        sub.updatedAt = now();
        if (!wasActive && sub.status === 'active' && ws.active) activated += 1;
      } catch (err) {
        console.error(`[asaas] sync workspace=${ws.slug}:`, err.message);
      }
    }
    saveDb();
    console.log(`[asaas] sync (${reason || 'auto'}) pendentes=${pending.length} faturas=${updated} ativadas=${activated}`);
  } finally {
    billingSyncRunning = false;
  }
  return { updated, activated };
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
  if (c.apiKey) return { provider: c.provider || 'gemini', apiKey: c.apiKey, model: c.model || '' };
  if (c.useAgentToken) {
    const ai = getIntegrations(workspace).ai;
    if (ai.apiKey) return { provider: ai.provider || 'openai', apiKey: ai.apiKey, model: '' };
    const techne = db.workspaces.find((w) => w.id === TECHNE_WORKSPACE_ID);
    if (techne && techne.id !== workspace.id) {
      const tai = getIntegrations(techne).ai;
      if (tai.apiKey) return { provider: tai.provider || 'openai', apiKey: tai.apiKey, model: '' };
    }
  }
  return null;
}
function aiPostsAllowed(user, workspace) {
  if (user.role === 'admin') return true;
  const b = billingSettings();
  const sub = (db.subscriptions || []).find((x) => x.workspaceId === workspace.id);
  if (!sub || (sub.status !== 'active' && automationsBlocked(workspace))) return false;
  if (sub.status !== 'active' && workspaceBlockInfo(workspace)) return false;
  if (sub.planName && sub.planName === b.planName) return Boolean(b.baseAiPosts);
  const plan = (Array.isArray(b.plans) ? b.plans : []).find((p) => p.name === sub.planName);
  return Boolean(plan && plan.aiPosts);
}
async function generateCreativeImage(workspace, prompt) {
  if (usageLimitHit(workspace, 'images')) throw new Error('Limite mensal de imagens com IA atingido para este cliente. Fale com a Techne para ampliar.');
  const cfg = resolveCreativeKey(workspace);
  if (!cfg) throw new Error('Token de IA não configurado. O admin precisa cadastrar em Financeiro → Criativos com IA.');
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
    recordUsage(workspace, 'ai_image', { provider: 'openai', model: cfg.model || IMAGE_DEFAULT_MODEL.openai });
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
        recordUsage(workspace, 'ai_image', { provider: 'gemini', model,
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
  if (!cfg) return '';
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
            recordUsage(workspace, 'ai_caption', { provider: 'gemini', model,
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
  const fileName = crypto.randomBytes(24).toString('hex') + '.png';
  await fs.promises.writeFile(path.join(MEDIA_DIR, fileName), buffer);
  if (!Array.isArray(db.media)) db.media = [];
  db.media.unshift({ id: uid('media'), workspaceId: workspace.id, fileName, kind: 'image',
    contentType: 'image/png', size: buffer.length, createdAt: now(), createdBy: user.id, aiGenerated: true });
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
          const conv = getOrCreateConversation(found.ws.id, { userId: msg.from, username: contactName, channel: 'whatsapp' });
          pushMessage(conv, 'user', msg.text.body);
          recordEvent(found.ws.id, 'message', '✉ Nova mensagem no WhatsApp',
            (contactName ? contactName + ': ' : '') + String(msg.text.body).slice(0, 140),
            'whatsapp', { conversationId: conv.id, section: 'inbox' });
          if (isOptOutText(msg.text.body)) {
            conv.optOut = true;
            markOptOut(found.ws, { channel: 'whatsapp', userId: msg.from, username: contactName });
            pushMessage(conv, 'bot', OPT_OUT_CONFIRMATION);
            saveDb();
            await sendWhatsAppFromNumber(found.number, msg.from, OPT_OUT_CONFIRMATION, found.ws);
            continue;
          }
          captureLeadFromConversation(found.ws, conv, msg.text.body);
          if (automationsBlocked(found.ws)) { saveDb(); continue; }
          const ai = getIntegrations(found.ws).ai;
          if (!ai.enabled || !(ai.channels && ai.channels.whatsapp)) { saveDb(); continue; }
          if (conv.humanTakeover) { saveDb(); continue; }
          const offWa = offHoursReply(found.ws, conv);
          if (offWa) {
            pushMessage(conv, 'bot', offWa); saveDb();
            await sendWhatsAppFromNumber(found.number, msg.from, offWa, found.ws);
            continue;
          }
          let reply = await aiReply(found.ws, msg.text.body,
            'Você está respondendo no WhatsApp da empresa. Seja breve e acolhedor.', conv);
          if (reply) reply = await processAiSale(found.ws, conv, reply);
          if (reply) {
            pushMessage(conv, 'bot', reply);
            saveDb();
            const ok = await sendWhatsAppFromNumber(found.number, msg.from, reply, found.ws);
            console.log('[whatsapp] agente respondeu workspace=' + found.ws.slug + ': ' + (ok ? 'ok' : 'erro'));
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
        const ws = db.workspaces.find((w) => {
          const ai = getIntegrations(w).ai;
          return ai.enabled && ai.channels && ai.channels.messenger &&
            w.instagram && w.instagram.accessToken;
        });
        if (!ws) continue;
        const conv = getOrCreateConversation(ws.id, { userId: senderId, username: '', channel: 'messenger' });
        pushMessage(conv, 'user', text);
        recordEvent(ws.id, 'message', '✉ Nova mensagem no Messenger',
          String(text).slice(0, 140), 'messenger', { conversationId: conv.id, section: 'inbox' });
        const optOut = isOptOutText(text);
        if (optOut) {
          conv.optOut = true;
          markOptOut(ws, { channel: 'messenger', userId: senderId, username: '' });
        } else {
          captureLeadFromConversation(ws, conv, text);
        }
        if (!optOut && automationsBlocked(ws)) { saveDb(); continue; }
        if (!optOut && conv.humanTakeover) { saveDb(); continue; }
        const offMs = optOut ? null : offHoursReply(ws, conv);
        let reply = optOut ? OPT_OUT_CONFIRMATION : (offMs || await aiReply(ws, text,
          'Você está respondendo no Messenger da empresa. Seja breve e acolhedor.', conv));
        if (reply && !offMs && !optOut) reply = await processAiSale(ws, conv, reply);
        if (reply) { pushMessage(conv, 'bot', reply); saveDb(); }
        if (!reply) continue;
        const res = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json',
            Authorization: 'Bearer ' + ws.instagram.accessToken },
          body: JSON.stringify({ recipient: { id: senderId }, message: { text: reply.slice(0, 1000) } }),
          signal: AbortSignal.timeout(15000),
        });
        console.log('[messenger] agente respondeu workspace=' + ws.slug + ': HTTP ' + res.status);
      }
    }
  } catch (err) { console.error('[messenger] webhook:', err.message); }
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
async function sendBroadcast(bc) {
  const workspace = db.workspaces.find((w) => w.id === bc.workspaceId);
  if (!workspace) { bc.status = 'erro'; bc.error = 'Workspace não encontrado.'; return; }
  const block = workspaceBlockInfo(workspace);
  if (block) { bc.status = 'erro'; bc.error = block.message; saveDb(); return; }
  bc.status = 'enviando';
  saveDb();
  let targets = (db.contacts || []).filter((c) => c.workspaceId === workspace.id &&
    c.optIn !== false && !isOptedOut(workspace.id, c));
  if (bc.tag) targets = targets.filter((c) => (c.tags || []).includes(bc.tag));
  if (bc.channel === 'whatsapp') targets = targets.filter((c) => c.phone);
  bc.total = targets.length;
  bc.sent = 0; bc.failed = 0;
  const numbers = allWhatsAppNumbers(workspace);
  for (const contact of targets) {
    const text = String(bc.message || '')
      .replace(/\{nome\}/g, (contact.name || '').split(' ')[0] || '')
      .replace(/\{empresa\}/g, workspace.name);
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
  for (const key of ['campaigns', 'leads', 'conversations', 'contacts', 'broadcasts',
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
    const b = billingSettings();
    return sendJson(res, 200, { plans: [{ id: 'base', name: b.planName, value: Number(b.planValue) || 147 }]
      .concat(Array.isArray(b.plans) ? b.plans : []) });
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
      const chosenPlan = (Array.isArray(b.plans) ? b.plans : [])
        .find((p) => p.id === String(body.planId || ''));
      const planValue = chosenPlan ? Number(chosenPlan.value) : (Number(b.planValue) || 147);
      const planName = chosenPlan ? chosenPlan.name : (b.planName || 'Techne Automações');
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
        value: planValue, planName, cycle: 'MONTHLY', nextDueDate: due,
        lastPaymentStatus: first ? first.status : '', createdAt: now(), updatedAt: now() });
      if (first) upsertPaymentRecord(ws.id, first, 'PAYMENT_CREATED');
      audit(null, 'billing.signup', `Cadastro de "${company}" aguardando pagamento (assinatura mensal).`, ws.id);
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
        schedules: ['GET'], instagram: ['GET'],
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
      aiConfigured: Boolean(it.ai.enabled && (it.ai.apiKey || (db.settings && db.settings.creativeAi && db.settings.creativeAi.apiKey))),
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

  if (resource === 'contacts') {
    if (!Array.isArray(db.contacts)) db.contacts = [];
    if (req.method === 'GET' && !parts[2]) {
      const list = db.contacts.filter((c) => c.workspaceId === workspace.id);
      const tags = [...new Set(list.flatMap((c) => c.tags || []))];
      return sendJson(res, 200, { contacts: list.slice(0, 500), total: list.length, tags });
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
        tags: [...new Set(contacts.flatMap((c) => c.tags || []))],
        whatsappNumbers: allWhatsAppNumbers(workspace).map((n) => ({ id: n.id, label: n.label || n.phoneNumberId })),
      });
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
        tag: String(body.tag || '').trim().slice(0, 40),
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
      return sendJson(res, 403, { ok: false, error: 'Criação automática de posts é um recurso do plano com IA. Faça upgrade em Minha assinatura ou fale com a Techne.' });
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
        return sendJson(res, 502, { ok: false, error: err.message });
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
    const plans = [{ id: 'base', name: b.planName, value: Number(b.planValue) || 147, description: 'Plano principal' }]
      .concat(Array.isArray(b.plans) ? b.plans : []);
    const sub = (db.subscriptions || []).find((x) => x.workspaceId === workspace.id) || null;
    if (req.method === 'GET' && !parts[2]) {
      return sendJson(res, 200, {
        subscription: sub ? { status: sub.status, value: sub.value, planName: sub.planName || b.planName,
          nextDueDate: sub.nextDueDate || '', lastPaymentStatus: sub.lastPaymentStatus || '' } : null,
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
      sub.planName = plan.name;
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
          plans: Array.isArray(b.plans) ? b.plans : [],
          creativeAi: { provider: creativeAiSettings().provider, model: creativeAiSettings().model,
            effectiveModel: creativeAiSettings().model ||
              IMAGE_DEFAULT_MODEL[creativeAiSettings().provider] || IMAGE_DEFAULT_MODEL.gemini,
            hasApiKey: Boolean(creativeAiSettings().apiKey), useAgentToken: Boolean(creativeAiSettings().useAgentToken) },
          baseAiPosts: Boolean(b.baseAiPosts),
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
      return sendJson(res, 200, { ok: true, updated: r.updated, activated: r.activated });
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
      const leads = db.leads.filter((l) => l.workspaceId === workspace.id).map((l) => {
        const conv = db.conversations.find((c) => c.id === l.conversationId);
        return { ...l, stage: l.stage || 'novo',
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
    return sendJson(res, 200, { ok: true, conversation: publicConversation(conv, true) });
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
    return sendJson(res, 200, { ok: true, conversation: publicConversation(conv, true) });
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
        instagramUsername: ig.username || '',
      });
    }
    if (req.method === 'POST' && !parts[2]) {
      const { schedule, error } = sanitizeSchedule(await readBody(req), workspace.id);
      if (error) return sendJson(res, 400, { ok: false, error });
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
      db.schedules[db.schedules.indexOf(schedule)] = updated;
      audit(user, 'schedule.updated', `Agendamento (${updated.type}) editado em "${workspace.name}".`, workspace.id);
      saveDb();
      return sendJson(res, 200, { schedule: publicSchedule(updated) });
    }
    if (req.method === 'DELETE' && !parts[3]) {
      if (schedule.status === 'publicando') {
        return sendJson(res, 409, { ok: false, error: 'Publicação em andamento; aguarde concluir para excluir.' });
      }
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
        ? { asaas: pub.asaas, quickReplies: pub.quickReplies }
        : { quickReplies: pub.quickReplies };
      return sendJson(res, 200, { integrations: isAdminUser ? pub : limited });
    }
    if (!isAdminUser && !(req.method === 'PUT' && !parts[2]) &&
        !(req.method === 'POST' && parts[2] === 'asaas' && parts[3] === 'test')) {
      return sendJson(res, 403, { ok: false, error: 'Integrações são configuradas pela Techne. Fale com a gente para conectar uma ferramenta.' });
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
      const body = isAdminUser ? rawBody : { asaas: rawBody.asaas, quickReplies: rawBody.quickReplies };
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
        it.whatsappNumbers = body.whatsappNumbers.slice(0, 10).map((n, i) => {
          const old = previous.find((p) => p.id === n.id) || {};
          return { id: String(n.id || ('wa-' + (i + 1))).slice(0, 40),
            label: String(n.label || '').trim().slice(0, 60),
            phoneNumberId: String(n.phoneNumberId || '').trim().slice(0, 64),
            wabaId: String(n.wabaId || '').trim().slice(0, 64),
            token: String(n.token || '').trim() || old.token || '' };
        }).filter((n) => n.phoneNumberId);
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
        if (token) it.whatsapp.token = token; // vazio mantém o atual
        if (body.whatsapp.clearToken) it.whatsapp.token = '';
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
  .demo{display:grid;grid-template-columns:300px 1fr;gap:26px;align-items:center;margin:26px 0 8px;max-width:760px}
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
  .demo-legend{display:grid;gap:13px}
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
  .ig-media{background:#0f172a;aspect-ratio:4/5;display:grid;place-items:center;overflow:hidden}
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
    .demo{grid-template-columns:1fr;gap:18px;margin-top:20px}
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

  /* metricas das publicacoes */
  .post-metrics{display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;font-size:13px;color:var(--text)}
  .post-metrics span{white-space:nowrap}
  .post-metrics b{font-weight:800}
  .badge.star{background:#fef3c7;color:#92400e}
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
    max-width:min(340px,92vw)}
  .rich-pop[hidden]{display:none}
  .rich-pop.emoji{display:grid;grid-template-columns:repeat(8,36px);gap:2px}
  .rich-pop.emoji button{width:36px;height:36px;font-size:18px;background:transparent;
    border:0;border-radius:8px;cursor:pointer}
  .rich-pop.emoji button:hover{background:var(--accent-soft)}
  .rich-pop.vars{display:flex;flex-direction:column;gap:2px;min-width:210px}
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
</style>
</head>
<body>

<div id="login" class="hidden">
  <div class="bg-fx" aria-hidden="true">
    <div class="glow g1"></div><div class="glow g2"></div>
    <div class="ring r1"></div><div class="ring r2"></div><div class="ring r3"></div>
  </div>
  <section class="login-hero">
    <div class="topbar">
      <div class="brand"><div class="logo">TECHNE <span>AUTOMAÇÕES</span></div><small>TECHNE DIGITAL</small></div>
      <div class="topbar-actions">
        <button class="btn-ghost-dark" onclick="openLogin()">Entrar</button>
        <a href="/cadastro" class="btn-cta" style="text-decoration:none">Criar minha conta</a>
      </div>
    </div>
    <h1>Seu Instagram atendendo, vendendo e postando <span class="grad">sozinho.</span></h1>
    <p>Enquanto você lê isto, alguém comentou no post de um concorrente e recebeu resposta em segundos. Com a Techne Automações, esse alguém é o seu cliente: comentário vira conversa, conversa vira lead e o post sai no horário — 24 horas por dia, sem você ficar preso no celular.</p>
    <div class="cta-row">
      <a href="/cadastro" class="btn-cta" style="text-decoration:none">Começar agora →</a>
      <button class="btn-ghost-dark" onclick="openLogin()">Já sou cliente, entrar</button>
    </div>
    <p class="cta-note">Assinatura mensal em real · cancele quando quiser · automação oficial via API da Meta, sem risco para a sua conta</p>

    <div class="demo" aria-label="Demonstração animada de uma conversa automática">
      <div class="demo-phone">
        <div class="demo-head"><div class="avatar">TD</div>
          <div><b>suaempresa</b><span>Direct do Instagram</span></div></div>
        <div class="demo-msgs">
          <div class="demo-step demo-comment"><small>Comentário no post</small>EU QUERO 🙋</div>
          <div class="demo-step demo-bot">Oi! Vi seu comentário 😊 Quer receber os detalhes por aqui mesmo?</div>
          <div class="demo-step demo-quick"><span>Quero saber mais</span><span>Falar com atendente</span></div>
          <div class="demo-step demo-user">Quero saber mais</div>
          <div class="demo-step demo-bot">Perfeito! Me passa seu WhatsApp com DDD que já te chamo por lá.</div>
          <div class="demo-step demo-note">Lead capturado e salvo no painel · próximo post agendado para as 12h ✓</div>
        </div>
      </div>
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
      <div class="cta-row"><a href="/cadastro" class="btn-cta" style="text-decoration:none">Quero automatizar meu Instagram →</a></div>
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
        <details><summary>Posso cancelar quando quiser?</summary>
          <p>Pode. A assinatura é mensal, sem fidelidade, e o cancelamento é feito por você mesmo dentro da plataforma.</p></details>
        <details><summary>E se eu atendo vários clientes?</summary>
          <p>Cada cliente tem o espaço dele, isolado: campanhas, leads e agendamentos separados, sem mistura de dados.</p></details>
      </div>
    </div>

    <div class="final-cta">
      <h2>Seu próximo cliente já está no seu direct.</h2>
      <p>Ative a automação hoje e pare de perder venda por demora na resposta. Leva poucos minutos para começar.</p>
      <div class="cta-row" style="justify-content:center">
        <a href="/cadastro" class="btn-cta" style="text-decoration:none">Criar minha conta agora →</a>
        <button class="btn-ghost-dark" onclick="openLogin()">Entrar na plataforma</button>
      </div>
      <p class="cta-note" style="margin-top:14px">Seja Notado. Seja Lembrado.</p>
    </div>

    <div class="features">
      <span>Automações no direct e comentários</span><span>Agendamento de posts e Reels</span>
      <span>WhatsApp</span><span>Agente de IA</span><span>Leads e caixa de entrada</span>
      <span>Integrações e webhook</span><span>Um espaço por cliente</span>
    </div>
  </section>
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
      <div>
        <div class="crumb" id="crumb">Techne Automações</div>
        <div id="workspacePicker"></div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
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
  ['inbox','Caixa de entrada','✉'],['leads','Leads','◎'],['sales','Vendas','🛒'],
  ['simulator','Simulador','◐'],['instagram','Instagram','⬢'],
  ['schedules','Agendamentos','▤'],['broadcasts','Disparos','➤'],['contacts','Contatos','☎'],
  ['integrations','Integrações','⇄'],
  ['clients','Clientes','♟',true],['billing','Financeiro','$',true],['usage','Uso e custos','◔'],['audit','Auditoria','☰',true],
  ['subscription','Minha assinatura','$'],['settings','Minha conta','⚙']
];
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){
  return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function fmtDate(s){if(!s)return'';return new Date(s).toLocaleString('pt-BR')}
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
  emojiPop.className='rich-pop emoji';emojiPop.hidden=true;
  RICH_EMOJIS.forEach(function(e){
    var b=document.createElement('button');b.type='button';b.textContent=e;b.title=e;
    b.addEventListener('mousedown',function(ev){ev.preventDefault()});
    b.addEventListener('click',function(){
      richInsertText(editor,e);emojiPop.hidden=true;
      richSyncFromEditor(field,editor,counter,single);
    });
    emojiPop.appendChild(b);
  });
  var varPop=null;
  var vars=(field.getAttribute('data-vars')||'').split(',').map(function(v){return v.trim()}).filter(Boolean);
  if(vars.length){
    varPop=document.createElement('div');
    varPop.className='rich-pop vars';varPop.hidden=true;
    vars.forEach(function(v){
      var token=v.charAt(0)==='{'?v:'{'+v+'}';
      var b=document.createElement('button');b.type='button';
      b.textContent=token+' — '+(RICH_VAR_LABELS[v]||'Variável');
      b.addEventListener('mousedown',function(ev){ev.preventDefault()});
      b.addEventListener('click',function(){
        richInsertText(editor,token);varPop.hidden=true;
        richSyncFromEditor(field,editor,counter,single);
      });
      varPop.appendChild(b);
    });
  }
  function closePops(except){
    emojiPop.hidden=except!==emojiPop;
    if(varPop)varPop.hidden=except!==varPop;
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
  toolbar.appendChild(richButton('😊','Emojis',function(){
    richSaveRange(editor);closePops(emojiPop.hidden?emojiPop:null);
  }));
  if(varPop)toolbar.appendChild(richButton('{ }','Inserir variável',function(){
    richSaveRange(editor);closePops(varPop.hidden?varPop:null);
  }));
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
    if(!wrap.contains(ev.target))closePops(null);
  });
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
  var openLabel=ev.section==='leads'?'Abrir lead':(ev.section==='sales'?'Abrir vendas':'Abrir conversa');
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
    ? '<div style="position:relative;margin-top:8px">'
      +'<button onclick="document.getElementById(\\'wsMenu\\').style.display=document.getElementById(\\'wsMenu\\').style.display===\\'block\\'?\\'none\\':\\'block\\'" '
      +'style="display:flex;align-items:center;gap:10px;width:100%;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.2);color:#fff;border-radius:12px;padding:8px 12px;cursor:pointer;text-align:left">'
      +wsAvatar(cur,34)+'<span style="flex:1;min-width:0"><b style="display:block;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">'+esc(cur.name)+'</b>'
      +'<small style="color:#9fb3cc">'+(cur.instagram&&cur.instagram.username?'@'+esc(cur.instagram.username):'sem Instagram conectado')+'</small></span><span>▾</span></button>'
      +'<div id="wsMenu" style="display:none;position:absolute;top:calc(100% + 6px);left:0;right:0;z-index:80;background:#1d2c4a;border:1px solid rgba(255,255,255,.18);border-radius:12px;padding:6px;box-shadow:0 18px 40px rgba(0,0,0,.4)">'
      +state.me.workspaces.map(function(w){
        return '<button onclick="switchWorkspace(\\''+w.id+'\\')" style="display:flex;align-items:center;gap:10px;width:100%;background:'+(w.id===state.workspaceId?'rgba(255,255,255,.13)':'transparent')+';border:0;color:#fff;border-radius:9px;padding:8px;cursor:pointer;text-align:left">'
          +wsAvatar(w,32)+'<span style="flex:1;min-width:0"><b style="display:block;font-size:13.5px">'+esc(w.name)+(w.active?'':' (desativado)')+'</b>'
          +'<small style="color:#9fb3cc">'+(w.instagram&&w.instagram.username?'@'+esc(w.instagram.username):'sem Instagram')+'</small></span>'
          +(w.id===state.workspaceId?'<span style="color:#67e8f9">✓</span>':'')+'</button>'}).join('')
      +'</div></div>'
    : '<div style="display:flex;align-items:center;gap:10px;margin-top:6px">'+wsAvatar(ws,36)
      +'<div><div style="font-weight:900;font-size:17px;color:#fff">'+esc(ws.name)+'</div>'
      +'<small style="color:#9fb3cc">'+(ws.instagram&&ws.instagram.username?'@'+esc(ws.instagram.username):'')+'</small></div></div>';
  document.getElementById('userChip').innerHTML=
    '<div><div style="font-weight:850;font-size:14px">'+esc(state.me.user.name)+'</div>'
    +'<div class="muted" style="font-size:12px">'+esc(state.me.user.email)+'</div></div>'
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
    else if(state.section==='sales')await viewSales(el);
    else if(state.section==='simulator')viewSimulator(el);
    else if(state.section==='instagram')await viewInstagram(el);
    else if(state.section==='schedules')await viewSchedules(el);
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
  if(state.editing!==null&&state.visualEditor){viewFlowEditor(el);return}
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
        +'<button class="btn small" onclick="editCampaignVisual(\\''+c.id+'\\')">✦ Editor visual</button>'
        +'<button class="btn ghost small" onclick="editCampaign(\\''+c.id+'\\')">Editar fluxo</button>'
        +'<button class="btn ghost small" onclick="toggleCampaign(\\''+c.id+'\\')">'+(c.active?'Pausar':'Ativar')+'</button>'
        +'<button class="btn danger small" onclick="deleteCampaign(\\''+c.id+'\\')">Excluir</button>'
        +'</div></div>';
    }).join('')
    :'<div class="card empty"><div class="big">⚡</div><h2>Nenhuma campanha ainda</h2><p>Crie a primeira e veja o Instagram trabalhando por você.</p></div>');
}
function newCampaign(){state.editing={name:'',active:true,includeCalendarLink:false,trigger:{type:'direct',keyword:'',intent:''},steps:[{type:'message',text:'',buttons:[]}]};render()}
function editCampaign(id){state.editing=JSON.parse(JSON.stringify(state.campaigns.find(function(c){return c.id===id})));render()}
async function toggleCampaign(id){await api(scoped('/api/campaigns/'+id+'/toggle'),{method:'POST'});toast('Campanha atualizada.');render()}
async function deleteCampaign(id){if(confirm('Excluir esta campanha?')){await api(scoped('/api/campaigns/'+id),{method:'DELETE'});toast('Campanha excluída.');render()}}
function stepFields(step,i){
  var type='<label>Tipo do passo</label><select onchange="setStepType('+i+',this.value)">'
    +[['message','💬 Mensagem'],['collect','✎ Coletar dado'],['tag','🏷 Aplicar tag'],['link','↗ Mensagem final com link'],
      ['whatsapp','🟢 Enviar WhatsApp'],['webhook','⇄ Webhook'],['sheets','▦ Google Sheets'],['zapier','⚡ Zapier / Make'],
      ['crm','◎ CRM / e-mail marketing'],['ai','✦ Agente de IA responde'],['calendar','▤ Link de agendamento'],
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
  crm:'◎ CRM',ai:'✦ Agente de IA',calendar:'▤ Agendamento',setfield:'✎ Salvar dado',save:'✎ Salvar dado'};
function ensureStepIds(c){
  c.steps.forEach(function(st,i){
    if(!st.id)st.id='step-'+Date.now().toString(36)+'-'+i;
    if(!st.x&&!st.y){st.x=40+(i%3)*260;st.y=40+Math.floor(i/3)*190}
  });
}
function editCampaignVisual(id){
  state.editing=JSON.parse(JSON.stringify(state.campaigns.find(function(c){return c.id===id})));
  ensureStepIds(state.editing);
  state.visualEditor=true;state.selectedStep=0;state.connectFrom=null;
  var shell=document.getElementById('shell');
  if(shell&&!shell.classList.contains('collapsed'))toggleSidebar();
  render();
}
function stepSummary(st){
  return st.text||st.prompt||st.tag||st.url||st.value||(st.buttons&&st.buttons.join(' · '))||'Clique para editar';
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
  el.innerHTML='<h1>Editor visual — '+esc(c.name)+'</h1>'
    +'<p class="subtitle">Arraste os cards, clique no círculo ➜ de um card e depois no card de destino para ligar a setinha. Clique num card para editar ao lado.</p>'
    +'<div class="card" style="margin-bottom:14px"><div class="row">'
    +'<div><label>Nome da campanha</label><input value="'+esc(c.name)+'" oninput="state.editing.name=this.value"></div>'
    +'<div><label>Gatilho</label><select onchange="state.editing.trigger.type=this.value">'
    +'<option value="direct"'+(c.trigger.type==='direct'?' selected':'')+'>Palavra-chave no direct</option>'
    +'<option value="comment"'+(c.trigger.type==='comment'?' selected':'')+'>Palavra-chave em comentário</option></select></div>'
    +'<div><label>Palavra-chave</label><input value="'+esc(c.trigger.keyword)+'" oninput="state.editing.trigger.keyword=this.value"></div></div>'
    +'<label>Intenção (opcional — a IA dispara o fluxo quando a mensagem combina, mesmo sem a palavra-chave)</label>'
    +'<input value="'+esc(c.trigger.intent||'')+'" oninput="state.editing.trigger.intent=this.value" placeholder="ex.: pessoa quer saber preço ou pedir orçamento">'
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
    +'<button class="btn" onclick="saveCampaign()">Salvar campanha</button>'
    +'<button class="btn ghost" onclick="state.visualEditor=false;render()">Editor em lista</button>'
    +'<button class="btn ghost" onclick="state.editing=null;state.visualEditor=false;render()">Cancelar</button></div>';
}
function addFlowStep(type){
  var defaults={message:{type:'message',text:'',buttons:[]},collect:{type:'collect',field:'nome',prompt:''},
    tag:{type:'tag',tag:''},link:{type:'link',text:'',url:''},whatsapp:{type:'whatsapp',text:''},
    webhook:{type:'webhook',url:''},sheets:{type:'sheets'},zapier:{type:'zapier'},crm:{type:'crm'},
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
    +'<p class="subtitle">Monte a conversa passo a passo. O seguidor só vê mensagens naturais, com botões quando você quiser.</p>'
    +'<div class="card"><label>Nome da campanha</label><input value="'+esc(c.name)+'" oninput="state.editing.name=this.value" placeholder="ex.: AGENTE no direct">'
    +'<div class="row"><div><label>Gatilho</label><select onchange="state.editing.trigger.type=this.value">'
    +'<option value="direct"'+(c.trigger.type==='direct'?' selected':'')+'>Palavra-chave no direct</option>'
    +'<option value="comment"'+(c.trigger.type==='comment'?' selected':'')+'>Palavra-chave em comentário</option></select></div>'
    +'<div><label>Palavra-chave</label><input value="'+esc(c.trigger.keyword)+'" oninput="state.editing.trigger.keyword=this.value" placeholder="ex.: AGENTE"></div></div>'
    +'<label>Intenção (opcional — a IA dispara o fluxo quando a mensagem combina, mesmo sem a palavra-chave)</label>'
    +'<input value="'+esc(c.trigger.intent||'')+'" oninput="state.editing.trigger.intent=this.value" placeholder="ex.: pessoa quer saber preço ou pedir orçamento">'
    +'<label style="display:flex;gap:9px;align-items:center;margin:16px 0 4px;cursor:pointer">'
    +'<input type="checkbox" style="width:auto;margin:0" '+(c.includeCalendarLink?'checked':'')
    +' onchange="state.editing.includeCalendarLink=this.checked">'
    +'Incluir link de agendamento na mensagem final (configurado em Integrações → Calendário)</label>'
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
    state.editing=null;state.visualEditor=false;toast('Campanha salva.');render();
  }catch(e){toast(e.message)}
}

function money(v){return 'R$ '+Number(v||0).toFixed(2).replace('.',',')}
async function viewSales(el){
  var d=await api(scoped('/api/products'));var o=await api(scoped('/api/orders'));
  var paid=o.orders.filter(function(x){return x.status==='pago'});
  var total=paid.reduce(function(a,x){return a+Number(x.amount||0)},0);
  el.innerHTML='<h1>Vendas <span class="grad">pelo chat</span></h1>'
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
  var d=await api(scoped('/api/conversations'));
  try{var ig=await api(scoped('/api/integrations'));state.quickReplies=ig.integrations.quickReplies||[]}catch(e){state.quickReplies=state.quickReplies||[]}
  el.innerHTML='<h1>Caixa de <span class="grad">entrada</span></h1>'
    +'<p class="subtitle">Todas as conversas deste espaço, do simulador e do Instagram conectado.</p>'
    +'<div class="card">'
    +(d.conversations.length
      ? '<table><tr><th>Seguidor</th><th>Canal</th><th>Última mensagem</th><th>Tags</th><th>Atualizada</th></tr>'
        +d.conversations.map(function(c){
          return '<tr class="conv" onclick="openConversation(\\''+c.id+'\\')"><td><strong>@'+esc(c.username||'desconhecido')+'</strong>'
            +(c.humanTakeover?' <span class="badge warn">humano</span>':'')+(c.goalReached?' <span class="badge ok">meta ✓</span>':'')+'</td>'
            +'<td><span class="badge neutral">'+esc(c.channel)+'</span></td>'
            +'<td>'+esc(c.lastMessage?c.lastMessage.text:'')+'</td>'
            +'<td>'+(c.tags||[]).map(function(t){return '<span class="tag">'+esc(t)+'</span>'}).join('')+'</td>'
            +'<td class="muted">'+fmtDate(c.updatedAt)+'</td></tr>'}).join('')+'</table>'
      : '<div class="empty"><div class="big">✉</div><h2>Nenhuma conversa ainda</h2><p>As conversas do simulador e do Instagram aparecem aqui.</p></div>')
    +'</div><div id="convDetail" style="margin-top:16px"></div>';
}
async function openConversation(id){
  var d=await api(scoped('/api/conversations/'+id));var c=d.conversation;
  var qr=state.quickReplies||[];
  document.getElementById('convDetail').innerHTML='<div class="card"><div class="row"><div><h2>@'+esc(c.username||'desconhecido')
    +' <span class="badge neutral">'+esc(channelLabel(c.channel))+'</span>'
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
    +'<input id="convReply" data-rich data-vars="nome,empresa" data-max="1000" placeholder="Responder manualmente pelo '+esc(channelLabel(c.channel))+'…" style="flex:1;min-width:220px" '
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
async function viewLeads(el){
  var d=await api(scoped('/api/leads'));
  state.leads=d.leads;
  var cap=await api(scoped('/api/capabilities')).catch(function(){return{capabilities:{whatsappConfigured:false}}});
  state.waConfigured=cap.capabilities.whatsappConfigured;
  var html='<h1>Leads <span class="grad">capturados</span></h1>'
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
    +'<h2>'+(ig.status==='connected'?'@'+esc(ig.username||ig.accountId):'Nenhuma conta conectada')+'</h2>'
    +'<p class="muted" style="margin:0;line-height:1.6">'
    +(ig.status==='connected'
      ? 'Conta conectada em '+fmtDate(ig.connectedAt)+'. Tudo pronto para responder e publicar por ela.'
      : 'Ainda sem conexão. Conecte para as automações responderem e os agendamentos publicarem de verdade.')
    +'</p></div><div style="flex:0 0 auto">'
    +(ig.status==='connected'?'<span class="badge on">● Conectado</span>':'<span class="badge off">● Desconectado</span>')
    +'</div></div>'
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:18px">'
    +(s.oauthConfigured
      ? '<a class="btn" href="'+connectHref+'">⬢ '+(ig.status==='connected'?'Reconectar Instagram':'Conectar Instagram')+'</a>'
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
    +((ig.availableAccounts&&ig.availableAccounts.length)
      ? '<p class="muted" style="line-height:1.6;margin:14px 0 0">Outras contas autorizadas:</p>'
        +ig.availableAccounts.map(function(a){
          return '<div style="display:flex;gap:10px;align-items:center;margin-top:8px"><span>@'+esc(a.username||a.id)+'</span>'
            +'<button class="btn ghost small" data-account-id="'+esc(a.id)+'" onclick="selectInstagramAccount(this.dataset.accountId)">Usar esta conta</button></div>'}).join('')
      : '')
    +'</div>'
    +(isAdmin()?'':'<div class="card"><h2>Precisa de ajuda?</h2><p class="muted" style="line-height:1.6;margin:0">Se a conexão não concluir ou algo não responder, fale com a Techne que a gente resolve com você. Você não precisa configurar nada técnico por aqui.</p></div>')
    +(isAdmin()?'<div class="row"><div class="card"><h2>Conexão manual (contingência)</h2>'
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
    +'<p class="muted">Verify token: '+(s.verifyTokenConfigured?'configurado no servidor (valor não exibido por segurança).':'<span class="warn">META_VERIFY_TOKEN não definido no servidor.</span>')+'</p>'
    +'<p class="muted" style="line-height:1.6">Login unificado da Meta com a configuração personalizada do app. Permissões: <code>instagram_basic</code>, <code>instagram_manage_messages</code> e <code>instagram_manage_comments</code>.</p>'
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
async function disconnectInstagram(){
  if(confirm('Desconectar o Instagram? As respostas automáticas e os posts agendados param de sair.')){
    await api(scoped('/api/instagram'),{method:'DELETE'});toast('Instagram desconectado.');render();
  }
}
function intStatus(ok,label){
  return '<span class="badge '+(ok?'on':'neutral')+'">● '+(ok?(label||'Configurado'):'Não configurado')+'</span>';
}

var SCHEDULE_LABELS={reel:'Reel',post:'Post (imagem)',carrossel:'Carrossel (1 mídia)'};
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
  var url=String(sch.mediaUrl||'').trim();
  var media;
  if(!url){
    media='<div class="ig-placeholder" style="display:grid">Envie o arquivo ao lado<br>ou cole o link para ver a prévia aqui.</div>';
  }else if(sch.type==='reel'){
    media='<video src="'+esc(url)+'" controls playsinline preload="metadata" '
      +'onerror="this.style.display=\\'none\\';this.nextElementSibling.style.display=\\'grid\\'"></video>'
      +'<div class="ig-placeholder">Não conseguimos carregar esse vídeo.<br>Confira se o arquivo ou link é MP4 ou MOV e está público.</div>';
  }else{
    media='<img src="'+esc(url)+'" alt="Prévia da mídia do post" '
      +'onerror="this.style.display=\\'none\\';this.nextElementSibling.style.display=\\'grid\\'">'
      +'<div class="ig-placeholder">Não conseguimos carregar essa imagem.<br>Confira se o link está público.</div>';
  }
  var when=sch.scheduledAt?fmtDate(sch.scheduledAt):'';
  return '<div class="ig-preview">'
    +'<div class="ig-head"><div class="ig-avatar">'+esc(initials(user.replace(/[._]/g,' ')))+'</div>'
    +'<div><div class="ig-user">'+esc(user)+'</div>'
    +'<div class="ig-sub">'+(sch.type==='reel'?'Vídeo · Reel':'Publicação do feed')+'</div></div>'
    +'<span class="badge neutral ig-type">'+typeLabel+'</span></div>'
    +'<div class="ig-media'+(sch.type==='reel'?' reel':'')+'">'+media+'</div>'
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
  return type==='reel'
    ?'Vídeo do Reel em MP4 ou MOV, até 100 MB. Ao terminar o envio, a prévia atualiza sozinha.'
    :'Imagem do post em JPG ou PNG, até 100 MB. Ao terminar o envio, a prévia atualiza sozinha.';
}
function formatFileSize(bytes){
  if(bytes>=1024*1024)return (bytes/1024/1024).toFixed(1).replace('.',',')+' MB';
  return Math.max(1,Math.round(bytes/1024))+' KB';
}
function setUploadStatus(msg,cls){
  var el=document.getElementById('schUploadStatus');
  if(el){el.textContent=msg||'';el.className='upload-status'+(cls?' '+cls:'')}
}
function uploadScheduleMedia(input){
  var file=input.files&&input.files[0];if(!file||state.uploadingMedia)return;
  var type=document.getElementById('schType').value;
  var expect=type==='reel'?'video':'image';
  var name=String(file.name||'').toLowerCase();
  var okExt=expect==='video'
    ?(name.endsWith('.mp4')||name.endsWith('.mov'))
    :(name.endsWith('.jpg')||name.endsWith('.jpeg')||name.endsWith('.png'));
  if(!okExt){
    setUploadStatus(expect==='video'
      ?'Para Reel, escolha um vídeo MP4 ou MOV.'
      :'Para post, escolha uma imagem JPG ou PNG.','err');
    input.value='';return;
  }
  if(file.size>100*1024*1024){
    setUploadStatus('Arquivo grande demais ('+formatFileSize(file.size)+'). O limite é 100 MB.','err');
    input.value='';return;
  }
  state.uploadingMedia=true;
  var saveBtn=document.getElementById('schSaveBtn');if(saveBtn)saveBtn.disabled=true;
  input.disabled=true;
  var bar=document.getElementById('schUploadBar');
  var fill=document.getElementById('schUploadBarFill');
  if(bar)bar.style.display='block';
  if(fill)fill.style.width='0%';
  setUploadStatus('Enviando '+file.name+' ('+formatFileSize(file.size)+')… 0%');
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
      setUploadStatus('Enviando '+file.name+'… '+pct+'%');
    }
  };
  xhr.onload=function(){
    var data={};try{data=JSON.parse(xhr.responseText||'{}')}catch(e){}
    finish();
    if(xhr.status>=200&&xhr.status<300&&data.url){
      var mediaInput=document.getElementById('schMedia');
      if(mediaInput)mediaInput.value=data.url;
      if(state.editingSchedule)state.editingSchedule.mediaUrl=data.url;
      if(fill)fill.style.width='100%';
      setUploadStatus('Arquivo enviado ✓ '+file.name+' ('+formatFileSize(file.size)
        +'). Confira a prévia e salve o agendamento.','ok');
      updateSchedulePreview();
      toast('Arquivo enviado. Confira a prévia e salve o agendamento.');
    }else{
      if(bar)bar.style.display='none';
      if(xhr.status===401)showLogin();
      var msg=data.error||'Não conseguimos enviar o arquivo. Tente de novo.';
      setUploadStatus(msg,'err');toast(msg);
    }
  };
  xhr.onerror=xhr.onabort=function(){
    finish();
    if(bar)bar.style.display='none';
    var msg='O envio não terminou. Confira sua conexão e tente de novo.';
    setUploadStatus(msg,'err');toast(msg);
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
  box.innerHTML=igPreview({
    type:type,
    mediaUrl:document.getElementById('schMedia').value,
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
  var d=await api(scoped('/api/schedules'));state.schedules=d.schedules;state.igUsername=d.instagramUsername||'';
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
      +'<div style="font-size:12px"><a href="'+esc(sch.mediaUrl)+'" target="_blank" rel="noopener">ver mídia</a></div></td>'
      +'<td>'+esc(fmtDate(sch.scheduledAt))
      +(sch.publishedAt?'<div class="muted" style="font-size:12.5px">publicado em '+esc(fmtDate(sch.publishedAt))+'</div>':'')+'</td>'
      +'<td><span class="badge '+st[1]+'">'+st[0]+'</span>'
      +(sch.error?'<div class="warn" style="font-size:12.5px;margin-top:6px;max-width:300px">'+esc(friendly(sch.error))+'</div>':'')+'</td>'
      +'<td style="white-space:nowrap">'+actions+'</td></tr>';
  }).join('');
  el.innerHTML='<h1>Agendamentos</h1>'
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
    +'<h2>Criar criativo com IA</h2>'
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
function newSchedule(){state.editingSchedule={type:'reel',mediaUrl:'',caption:'',scheduledAt:new Date(Date.now()+3600e3).toISOString()};render()}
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
    +'<label>Enviar arquivo</label>'
    +'<div class="upload-box">'
    +'<div id="schUploadHint" class="muted" style="font-size:13.5px;line-height:1.5">'+uploadHint(sch.type)+'</div>'
    +'<input type="file" id="schFile" accept="'+uploadAccept(sch.type)+'" onchange="uploadScheduleMedia(this)">'
    +'<div id="schUploadStatus" class="upload-status"></div>'
    +'<div id="schUploadBar" class="upload-bar"><div id="schUploadBarFill"></div></div>'
    +'</div>'
    +'<label>ou cole o link público (https)</label>'
    +'<input id="schMedia" placeholder="https://seudominio.com.br/video.mp4" value="'+esc(sch.mediaUrl||'')+'" oninput="updateSchedulePreview()">'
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
}
async function saveSchedule(){
  if(state.uploadingMedia){toast('Aguarde o envio do arquivo terminar para salvar.');return}
  var sch=state.editingSchedule;
  var when=document.getElementById('schWhen').value;
  var body={type:document.getElementById('schType').value,
    mediaUrl:document.getElementById('schMedia').value.trim(),
    caption:document.getElementById('schCaption').value,
    crossPostFacebook:document.getElementById('schCrossFb').checked,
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
  return '<div class="card"><div class="row"><div><h2>Asaas (vendas pelo chat)</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Sua chave do Asaas para gerar Pix na conversa e receber direto na sua conta. Cada empresa usa a sua chave.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(a.configured)+'</div></div>'
    +'<label>Ambiente</label><select id="asaasEnv"><option value="sandbox"'+(a.environment!=='production'?' selected':'')+'>Sandbox (teste)</option>'
    +'<option value="production"'+(a.environment==='production'?' selected':'')+'>Produção</option></select>'
    +'<label>Chave de API do Asaas</label><input id="asaasKey" type="password" autocomplete="off" placeholder="'
    +(a.hasApiKey?'Chave configurada — deixe vazio para manter':'$aact_... (Asaas → Integrações → API)')+'">'
    +'<label>Token do webhook (opcional, recomendado)</label><input id="asaasWhToken" type="password" autocomplete="off" placeholder="'
    +(a.hasWebhookToken?'Token configurado — vazio mantém':'Crie um token e use o mesmo no Asaas')+'">'
    +'<p class="muted" style="line-height:1.6">No Asaas, em <strong>Integrações → Webhooks</strong>, cadastre esta URL (eventos de pagamento) com o mesmo token:<br><code>'+esc(a.webhookUrl||'')+'</code></p>'
    +'<p style="margin:12px 0"><a class="btn ghost small" style="text-decoration:none" target="_blank" rel="noopener" href="https://www.asaas.com/r/4806ce7a-01f0-4095-a72d-fbe8b633810b">Ainda não tem conta no Asaas? Abra com bônus de R$ 50 ↗</a></p>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap"><button class="btn" onclick="saveAsaas()">Salvar</button>'
    +'<button class="btn ghost" onclick="testAsaas()">Testar conexão</button></div></div>';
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
async function viewIntegrations(el){
  var d=await api(scoped('/api/integrations'));var it=d.integrations;
  if(!isAdmin()){
    el.innerHTML='<h1>Integrações</h1><p class="subtitle">Configure aqui o recebimento das suas vendas pelo chat.</p>'
      +'<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">'+asaasCard(it)+'</div>';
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

    +'<div class="card"><div class="row"><div><h2>Webhook de saída</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Avisamos outra ferramenta (POST JSON) quando um lead é criado/atualizado ou uma conversa começa.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.webhook.configured)+'</div></div>'
    +'<label>URL de destino</label><input id="whUrl" value="'+esc(it.webhook.url)+'" placeholder="https://hooks.zapier.com/...">'
    +ev('lead.criado','Lead criado/atualizado')+ev('conversa.iniciada','Conversa iniciada')
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveWebhook()">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'webhook\\')">Enviar teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>WhatsApp (Meta Cloud API)</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Envie mensagem para os leads direto da tela de Leads, pelo número oficial da empresa. Texto livre só dentro da janela de 24h.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.whatsapp.configured)+'</div></div>'
    +'<label>Phone number ID</label><input id="waPhoneId" value="'+esc(it.whatsapp.phoneNumberId)+'" placeholder="ex.: 123456789012345">'
    +'<label>ID da conta WhatsApp Business (WABA)</label><input id="waWabaId" value="'+esc(it.whatsapp.wabaId||'')+'" placeholder="Necessário para listar/criar templates aprovados">'
    +'<label>Token de acesso</label><input id="waToken" type="password" autocomplete="off" placeholder="'
    +(it.whatsapp.hasToken?'Token configurado — deixe vazio para manter':'Cole o token da Cloud API')+'">'
    +'<h3 style="margin:18px 0 6px">Outros números de WhatsApp</h3>'
    +'<p class="muted" style="line-height:1.6">Cadastre quantos números da API da Meta quiser. Com o canal WhatsApp ligado no agente de IA, ele responde em todos eles.</p>'
    +'<div id="waNumbers">'+(it.whatsappNumbers||[]).map(function(n,i){
        return '<div class="row" style="margin-bottom:8px" data-wa-row="'+i+'">'
          +'<div><input data-wa-label="'+i+'" value="'+esc(n.label)+'" placeholder="Nome (ex.: Vendas)"></div>'
          +'<div><input data-wa-id="'+i+'" value="'+esc(n.phoneNumberId)+'" placeholder="Phone number ID"></div>'
          +'<div><input data-wa-token="'+i+'" type="password" autocomplete="off" placeholder="'
          +(n.hasToken?'Token configurado — vazio mantém':'Token da Meta')+'"></div>'
          +'<div><input data-wa-waba="'+i+'" value="'+esc(n.wabaId||'')+'" placeholder="WABA ID (templates)"></div></div>';
      }).join('')+'</div>'
    +'<button class="btn ghost small" onclick="addWaNumber()">+ Adicionar número</button>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:14px">'
    +'<button class="btn" onclick="saveWhatsapp()">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'whatsapp\\')">Testar conexão</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>Agente de IA</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Quando nenhuma campanha casar com a mensagem do direct, a IA responde com as instruções da empresa. Campanhas têm prioridade.</p></div>'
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
    +'<p class="muted" style="line-height:1.6">Webhooks: WhatsApp <code>/webhook/whatsapp</code> · Messenger <code>/webhook/messenger</code> (mesmo token de verificação do Instagram, cadastrados no app da Meta).</p>'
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
    +'<p class="muted" style="line-height:1.6">Quanto mais completa a base, menos a IA inventa. Atualize quando preços ou regras mudarem.</p>'
    +'<label>Arquivos da base de conhecimento (até 10)</label>'
    +'<input type="file" id="kbFiles" multiple accept=".txt,.md,.csv,.json,.log,text/plain,text/markdown,text/csv,application/json" onchange="addKnowledgeFiles(this)">'
    +'<div id="kbList"></div>'
    +'<p class="muted" style="line-height:1.6">Envie textos, tabelas de preço, cardápio, FAQ (arquivos .txt, .md, .csv ou .json, até 10). O agente busca nos arquivos o trecho certo para cada pergunta.</p>'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap">'
    +'<button class="btn" onclick="saveAi()">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'ai\\')">Testar chave</button></div></div>'

    +asaasCard(it)
    +'<div class="card"><div class="row"><div><h2>Atendimento: follow-up, horário e respostas rápidas</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Recupere quem parou de responder, avise fora do horário e responda rápido na Caixa de entrada.</p></div>'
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

    +'<div class="card"><div class="row"><div><h2>Calendário / agendamento</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Link do Google Agenda, Calendly ou similar. Campanhas com a opção ligada incluem “Agende aqui: link” na mensagem final.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.calendar.configured)+'</div></div>'
    +'<label>Link de agendamento</label><input id="calLink" value="'+esc(it.calendar.link)+'" placeholder="https://calendly.com/sua-empresa">'
    +'<label>Google Agenda — endereço secreto iCal (para o agente consultar horários ocupados)</label><input id="calIcal" value="'+esc(it.calendar.icalUrl||'')+'" placeholder="https://calendar.google.com/calendar/ical/.../basic.ics">'
    +'<p class="muted" style="line-height:1.6">No Google Agenda: Configurações → sua agenda → Integrar agenda → Endereço secreto no formato iCal. Cole aqui (não compartilhe esse link).</p>'
    +'<label>Calendly — token de acesso pessoal (opcional)</label><input id="calCalendlyToken" type="password" autocomplete="off" placeholder="'+(it.calendar.hasCalendlyToken?'Token configurado — vazio mantém':'Cole o token do Calendly')+'">'
    +'<label>Calendly — URI do tipo de evento</label><input id="calCalendlyEvent" value="'+esc(it.calendar.calendlyEventType||'')+'" placeholder="https://api.calendly.com/event_types/...">'
    +'<button class="btn" onclick="saveCalendar()">Salvar</button></div>'

    +'<div class="card"><div class="row"><div><h2>Google Sheets</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Cada lead novo cai direto na sua planilha.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.sheets.configured)+'</div></div>'
    +'<p class="muted" style="line-height:1.6">Como conectar: na planilha, abra <strong>Extensões → Apps Script</strong>, publique como <strong>App da Web</strong> (acesso: qualquer pessoa) e cole aqui a URL gerada. O lead chega em JSON com nome, WhatsApp, e-mail, tags, campanha e origem.</p>'
    +'<label>URL do Apps Script da planilha</label><input id="sheetsUrl" value="'+esc(it.sheets.url)+'" placeholder="https://script.google.com/macros/s/.../exec">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveDest(\\'sheets\\')">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'sheets\\')">Enviar teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>Zapier e Make</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Conecte com milhares de ferramentas pelo gatilho de webhook.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.zapier.configured)+'</div></div>'
    +'<p class="muted" style="line-height:1.6">Como conectar: no Zapier crie um Zap com <strong>Webhooks by Zapier → Catch Hook</strong> (ou no Make, um cenário com <strong>Custom webhook</strong>) e cole aqui a URL do gatilho. Cada lead novo dispara o seu fluxo.</p>'
    +'<label>URL do gatilho (Zapier/Make)</label><input id="zapierUrl" value="'+esc(it.zapier.url)+'" placeholder="https://hooks.zapier.com/hooks/catch/...">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveDest(\\'zapier\\')">Salvar</button>'
    +'<button class="btn ghost" onclick="testIntegration(\\'zapier\\')">Enviar teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>RD Station</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Lead novo vira conversão na Base de Leads e pode disparar automações no RD.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.crmProviders.rdstation.configured)+'</div></div>'
    +'<p class="muted" style="line-height:1.6">Onde pegar: RD Station → App Store → Gerar chave de API. Cole a chave aqui.</p>'
    +'<label>Chave de API do RD Station</label><input id="rdApiKey" type="password" autocomplete="off" placeholder="'
    +(it.crmProviders.rdstation.hasApiKey?'Chave configurada — vazio mantém':'Cole a chave de API')+'">'
    +'<label>Identificador da conversão</label><input id="rdConversion" value="'+esc(it.crmProviders.rdstation.conversion)+'" placeholder="techne-automacoes">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveCrmProviders()">Salvar</button>'
    +'<button class="btn ghost" onclick="testCrmProvider(\\'rdstation\\')">Enviar lead de teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>Mailchimp</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Lead novo entra na sua audiência com nome e tags.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.crmProviders.mailchimp.configured)+'</div></div>'
    +'<p class="muted" style="line-height:1.6">Onde pegar: Mailchimp → Account → Extras → API Keys → Create A Key. O ID da audiência fica em Audience → Settings.</p>'
    +'<label>API Key do Mailchimp</label><input id="mcApiKey" type="password" autocomplete="off" placeholder="'
    +(it.crmProviders.mailchimp.hasApiKey?'Chave configurada — vazio mantém':'ex.: abc123...-us14')+'">'
    +'<label>ID da audiência (lista)</label><input id="mcListId" value="'+esc(it.crmProviders.mailchimp.listId)+'" placeholder="ex.: a1b2c3d4e5">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveCrmProviders()">Salvar</button>'
    +'<button class="btn ghost" onclick="testCrmProvider(\\'mailchimp\\')">Enviar lead de teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>ActiveCampaign</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Lead novo vira contato com tag, pronto para as automações.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.crmProviders.activecampaign.configured)+'</div></div>'
    +'<p class="muted" style="line-height:1.6">Onde pegar: ActiveCampaign → Settings → Developer: lá estão a URL da conta e a chave de API.</p>'
    +'<label>URL da conta</label><input id="acUrl" value="'+esc(it.crmProviders.activecampaign.accountUrl)+'" placeholder="https://suaempresa.api-us1.com">'
    +'<label>Chave de API</label><input id="acToken" type="password" autocomplete="off" placeholder="'
    +(it.crmProviders.activecampaign.hasApiToken?'Chave configurada — vazio mantém':'Cole a chave de API')+'">'
    +'<label>Tag aplicada</label><input id="acTag" value="'+esc(it.crmProviders.activecampaign.tag)+'" placeholder="techne-automacoes">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:10px">'
    +'<button class="btn" onclick="saveCrmProviders()">Salvar</button>'
    +'<button class="btn ghost" onclick="testCrmProvider(\\'activecampaign\\')">Enviar lead de teste</button></div></div>'

    +'<div class="card"><div class="row"><div><h2>Leadlovers</h2>'
    +'<p class="muted" style="line-height:1.6;margin:0">Lead novo entra direto na máquina/funil que você escolher.</p></div>'
    +'<div style="flex:0 0 auto">'+intStatus(it.crmProviders.leadlovers.configured)+'</div></div>'
    +'<p class="muted" style="line-height:1.6">Onde pegar: Leadlovers → perfil → Preferências → Token Web API. O código da máquina aparece na URL da máquina.</p>'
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
      messenger:document.getElementById('aiCh_messenger').checked}}},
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
  var map={PENDING:['Aguardando pagamento','off'],CONFIRMED:['Confirmado','on'],RECEIVED:['Recebido','on'],
    RECEIVED_IN_CASH:['Recebido','on'],OVERDUE:['Vencido','off'],REFUNDED:['Estornado','off'],
    active:['Ativa','on'],pending:['Aguardando pagamento','off'],past_due:['Em atraso','off'],cancelled:['Cancelada','off']};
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
    +'<div class="card"><div class="muted">Receita mensal prevista</div><div class="metric" style="font-size:26px">'+money(active*b.planValue)+'</div></div></div>'

    +'<div class="card" style="margin:16px 0"><h2>Configuração do Asaas</h2>'
    +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:10px 0">'
    +'<input type="checkbox" id="billEnabled" style="width:auto;margin:0"'+(b.enabled?' checked':'')+'> Cadastro online com checkout liberado</label>'
    +'<div class="row"><div><label>Ambiente</label><select id="billEnv">'
    +'<option value="sandbox"'+(b.environment==='sandbox'?' selected':'')+'>Sandbox (testes)</option>'
    +'<option value="production"'+(b.environment==='production'?' selected':'')+'>Produção (dinheiro real)</option></select></div>'
    +'<div><label>Nome do plano</label><input id="billPlanName" value="'+esc(b.planName)+'"></div>'
    +'<div><label>Valor mensal (R$)</label><input id="billPlanValue" type="number" step="0.01" min="1" value="'+esc(b.planValue)+'"></div></div>'
    +'<label>Chave de API do Asaas</label><input id="billApiKey" type="password" autocomplete="off" placeholder="'
    +(b.hasApiKey?'Chave configurada — deixe vazio para manter':'$aact_... (Integrações → API no painel do Asaas)')+'">'
    +'<label>Token do webhook</label><input id="billWebhookToken" type="password" autocomplete="off" placeholder="'
    +(b.hasWebhookToken?'Token configurado — deixe vazio para manter':'Crie um token e use o mesmo no webhook do Asaas')+'">'
    +'<p class="muted" style="line-height:1.6">No painel do Asaas, em <strong>Integrações → Webhooks</strong>, cadastre esta URL com o mesmo token:<br><code>'+esc(b.webhookUrl)+'</code><br>'
    +'Eventos: CHECKOUT_PAID, CHECKOUT_CANCELED, CHECKOUT_EXPIRED, SUBSCRIPTION_CREATED, SUBSCRIPTION_DELETED, SUBSCRIPTION_INACTIVATED, PAYMENT_CREATED, PAYMENT_CONFIRMED, PAYMENT_RECEIVED, PAYMENT_OVERDUE, PAYMENT_REFUNDED. Página de cadastro: <code>/cadastro</code></p>'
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
    +'<h3 style="margin:20px 0 6px">Planos extras (upgrade)</h3>'
    +'<p class="muted">Além do plano principal, cadastre planos maiores para o cliente fazer upgrade em Minha assinatura.</p>'
    +'<div id="extraPlans">'+(b.plans||[]).map(function(p,i){
        return '<div class="row" style="margin-bottom:8px"><div><input data-plan-name="'+i+'" value="'+esc(p.name)+'" placeholder="Nome do plano"></div>'
          +'<div><input data-plan-value="'+i+'" type="number" step="0.01" min="1" value="'+esc(p.value)+'" placeholder="Valor/mês"></div>'
          +'<div><input data-plan-desc="'+i+'" value="'+esc(p.description||'')+'" placeholder="Descrição curta"></div>'
          +'<label style="display:flex;gap:7px;align-items:center;cursor:pointer;white-space:nowrap">'
          +'<input type="checkbox" data-plan-ai="'+i+'" style="width:auto;margin:0"'+(p.aiPosts?' checked':'')+'> Posts com IA</label></div>';
      }).join('')+'</div>'
    +'<button class="btn ghost small" onclick="addExtraPlan()">+ Adicionar plano</button>'
    +'<h3 style="margin:20px 0 6px">Criativos com IA (token do admin)</h3>'
    +'<p class="muted" style="line-height:1.6">Token usado para gerar os posts com IA dos clientes. '
    +'Sem token aqui, a plataforma usa o token já cadastrado no agente de IA. Gemini e OpenAI geram imagem; Claude só legenda.</p>'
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
    +'<label style="display:flex;gap:8px;align-items:center;cursor:pointer;margin:10px 0">'
    +'<input type="checkbox" id="baseAiPosts" style="width:auto;margin:0"'+(b.baseAiPosts?' checked':'')+'> Plano principal inclui criação automática de posts com IA</label>'
    +'<h3 style="margin:20px 0 6px">Login social (Google)</h3>'
    +'<p class="muted" style="line-height:1.6">Crie um cliente OAuth no Google Cloud Console e cadastre este redirecionamento:<br><code>'+esc(b.social.googleRedirectUri)+'</code><br>'
    +'Quem entra com Google e ainda não é cliente cai direto no cadastro/checkout.</p>'
    +'<label>Google Client ID</label><input id="googleClientId" value="'+esc(b.social.googleClientId)+'" placeholder="...apps.googleusercontent.com">'
    +'<label>Google Client Secret</label><input id="googleClientSecret" type="password" autocomplete="off" placeholder="'
    +(b.social.hasGoogleSecret?'Segredo configurado — deixe vazio para manter':'GOCSPX-...')+'">'
    +'<div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:16px">'
    +'<button class="btn" onclick="saveBilling()">Salvar configuração</button>'
    +'<button class="btn ghost" onclick="testBilling()">Testar conexão</button>'
    +'<button class="btn ghost" onclick="syncBilling()">Sincronizar faturas</button></div></div>'

    +'<div class="card" style="margin-bottom:16px"><h2>Assinaturas</h2>'
    +(d.subscriptions.length?'<div style="overflow-x:auto"><table><tr><th>Cliente</th><th>Status</th><th>Valor</th><th>Próximo vencimento</th><th>Última fatura</th><th>Automações</th><th>Ações</th></tr>'
      +d.subscriptions.map(function(x){
        return '<tr><td><strong>'+esc(x.workspaceName)+'</strong></td><td>'+payStatusBadge(x.status)+'</td>'
          +'<td>'+money(x.value)+'/mês</td><td>'+esc(x.nextDueDate||'—')+'</td>'
          +'<td>'+payStatusBadge(x.lastPaymentStatus)+'</td>'
          +'<td>'+(x.billingBlock?'<span class="badge off">⏸ Pausadas</span>'
            :(x.manualUnlockUntil&&new Date(x.manualUnlockUntil)>new Date()?'<span class="badge warn">Liberado manual</span>':'<span class="badge on">● Rodando</span>'))+'</td>'
          +'<td style="white-space:nowrap"><button class="btn ghost small" data-id="'+x.workspaceId+'" onclick="manualUnlockClient(this.dataset.id)">Liberar 7 dias</button> '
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
function addExtraPlan(){
  var wrap=document.getElementById('extraPlans');var i=wrap.children.length;
  var div=document.createElement('div');div.className='row';div.style.marginBottom='8px';
  div.innerHTML='<div><input data-plan-name="'+i+'" placeholder="Nome do plano"></div>'
    +'<div><input data-plan-value="'+i+'" type="number" step="0.01" min="1" placeholder="Valor/mês"></div>'
    +'<div><input data-plan-desc="'+i+'" placeholder="Descrição curta"></div>'
    +'<label style="display:flex;gap:7px;align-items:center;cursor:pointer;white-space:nowrap">'
    +'<input type="checkbox" data-plan-ai="'+i+'" style="width:auto;margin:0"> Posts com IA</label>';
  wrap.appendChild(div);
}
function collectExtraPlans(){
  var plans=[];var names=document.querySelectorAll('[data-plan-name]');
  names.forEach(function(input){
    var i=input.getAttribute('data-plan-name');
    var value=document.querySelector('[data-plan-value="'+i+'"]').value;
    var desc=document.querySelector('[data-plan-desc="'+i+'"]').value;
    var ai=document.querySelector('[data-plan-ai="'+i+'"]');
    if(input.value.trim()&&Number(value)>0)plans.push({id:'plano-'+i,name:input.value.trim(),value:Number(value),description:desc.trim(),aiPosts:Boolean(ai&&ai.checked)});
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
      plans:collectExtraPlans(),
      googleClientId:document.getElementById('googleClientId').value,
      googleClientSecret:document.getElementById('googleClientSecret').value,
      baseAiPosts:document.getElementById('baseAiPosts').checked,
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
    toast('Sincronizado: '+d.updated+' fatura(s) conferida(s).');render()}
  catch(e){toast(e.message)}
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
  var html='<h1 style="margin-bottom:8px">Uso e custos</h1><p class="muted" style="line-height:1.65;margin:0 0 6px;max-width:860px">Consumo do mês '+esc(d.month)+' medido pela plataforma: tokens reais que o Gemini/OpenAI/Claude reportam a cada resposta, imagens geradas e mensagens de WhatsApp. Custo é estimativa pelos preços configurados abaixo (a fatura oficial é a do provedor/Meta).</p>'
    +'<div class="grid" style="margin:18px 0 22px">'
    +metric(fmtNum(tot.totalTokens),'Tokens de IA no mês',fmtNum(tot.aiCalls)+' respostas do agente/legendas')
    +metric(fmtNum(tot.images),'Imagens geradas com IA','')
    +metric(fmtNum(tot.whatsappSent),'WhatsApp enviadas',fmtNum(tot.whatsappReceived)+' recebidas')
    +metric(fmtBrl(tot.costBrl),'Custo estimado no mês',fmtUsd(tot.costUsd))
    +'</div>';
  html+='<div class="card" style="margin-top:6px;padding:22px"><h2 style="margin:0 0 16px">Por cliente</h2><div class="table-wrap"><table><thead><tr>'
    +'<th>Cliente</th><th>Tokens (entrada/saída)</th><th>Imagens</th><th>WhatsApp env./rec.</th><th>Custo est.</th>'
    +(isAdmin()?'<th>Limite tokens/mês</th><th>Limite imagens/mês</th><th>Limite WhatsApp/mês</th>':'')
    +'</tr></thead><tbody>';
  d.workspaces.forEach(function(w){var s=w.summary,l=w.limits||{};
    html+='<tr><td><strong>'+esc(w.name)+'</strong></td>'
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
    +(isAdmin()?'<p class="muted">Limite 0 = sem limite. Ao atingir, o agente/imagens/WhatsApp daquele cliente param até o mês seguinte.</p>':'')
    +'</div>';
  if(isAdmin()){
    var p=d.prices;
    html+='<div class="card" style="margin-top:22px;padding:22px"><h2 style="margin:0 0 16px">Preços para estimativa (US$)</h2><div class="grid" style="margin-bottom:16px">'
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
  el.innerHTML='<h1>Minha assinatura</h1>'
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
    +'<div class="card" style="margin-bottom:16px"><h2>Planos disponíveis</h2>'
    +'<div class="grid">'+d.plans.map(function(p){
        var current=sub&&Number(sub.value)===Number(p.value)&&sub.status!=='cancelled';
        return '<div class="card" style="box-shadow:none"><div style="font-weight:850">'+esc(p.name)+'</div>'
          +'<div class="metric" style="font-size:26px">'+money(p.value)+'<span style="font-size:14px;color:var(--muted)">/mês</span></div>'
          +(p.description?'<p class="muted">'+esc(p.description)+'</p>':'')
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

var BC_STATUS={agendado:['Agendado','neutral'],enviando:['Enviando...','neutral'],
  enviado:['Enviado','on'],erro:['Erro','off'],cancelado:['Cancelado','off']};
async function viewBroadcasts(el){
  var d=await api(scoped('/api/broadcasts'));
  var c=await api(scoped('/api/contacts'));
  el.innerHTML='<h1>Disparos de campanha</h1>'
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
    +'<div><label>Canal</label><select id="bcChannel"><option value="whatsapp">WhatsApp</option>'
    +'<option value="instagram">Instagram (direct)</option></select></div>'
    +'<div><label>Enviar para</label><select id="bcTag"><option value="">Todos os contatos ('+d.contactsTotal+')</option>'
    +d.tags.map(function(t){return '<option value="'+esc(t)+'">Tag: '+esc(t)+'</option>'}).join('')+'</select></div></div>'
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
    +'<h2 style="margin-top:0">Templates do WhatsApp</h2>'
    +'<p class="muted" style="line-height:1.6">Mensagens pré-aprovadas pela Meta para marketing e utilidade — são elas que alcançam quem está fora da janela de 24h.</p>'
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
          +(b.status==='agendado'?'<button class="btn ghost small" onclick="cancelBroadcast(\\''+b.id+'\\')">Cancelar</button> ':'')
          +'<button class="btn danger small" onclick="deleteBroadcast(\\''+b.id+'\\')">Excluir</button></td></tr>';
      }).join('')+'</table>'
      :'<p class="muted">Nenhuma campanha ainda.</p>')
    +'</div>';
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
      tag:document.getElementById('bcTag').value,
      whatsappNumberId:document.getElementById('bcNumber')?document.getElementById('bcNumber').value:'',
      message:document.getElementById('bcMessage').value,
      templateName:document.getElementById('bcTemplate').value,
      scheduledAt:when?new Date(when).toISOString():null})});
    toast(d.broadcast.status==='agendado'?'Campanha programada!':'Campanha enviando...');
    render();
  }catch(e){msg.textContent=e.message}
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
async function viewContacts(el){
  var d=await api(scoped('/api/contacts'));
  var q=contactFilter.q.toLowerCase();
  var list=d.contacts.filter(function(c){
    if(contactFilter.tag&&!(c.tags||[]).includes(contactFilter.tag))return false;
    if(q&&!((c.name||'')+' '+(c.phone||'')+' '+(c.email||'')).toLowerCase().includes(q))return false;
    return true;
  });
  el.innerHTML='<h1>Contatos</h1>'
    +'<p class="subtitle">Sua base de contatos para disparos e campanhas: importe, busque e organize por tags.</p>'
    +'<div class="card" style="margin-bottom:16px"><h2>Importar contatos</h2>'
    +'<p class="muted" style="line-height:1.6">CSV com colunas <code>nome;whatsapp;email;tags</code> ou cole a lista. '
    +'Só importe quem autorizou receber mensagens.</p>'
    +'<div class="row"><div><label>Arquivo CSV</label><input type="file" id="csvFile" accept=".csv,text/csv,text/plain"></div>'
    +'<div><label>Tag do lote (opcional)</label><input id="importTag" placeholder="Ex.: clientes-2026"></div></div>'
    +'<label>ou cole a lista aqui</label><textarea id="csvText" rows="4" placeholder="nome;whatsapp;email;tags&#10;Maria Silva;11999998888;maria@email.com;vip"></textarea>'
    +'<button class="btn" onclick="importContacts()">Importar contatos</button>'
    +'<p id="importMsg" class="muted"></p></div>'
    +'<div class="card"><div class="row"><div><h2 style="margin:0">Base ('+d.total+')</h2></div>'
    +'<div><input id="contactSearch" placeholder="Buscar por nome, WhatsApp ou e-mail" value="'+esc(contactFilter.q)+'" oninput="contactFilter.q=this.value;render()"></div>'
    +'<div><select onchange="contactFilter.tag=this.value;render()">'
    +'<option value="">Todas as tags</option>'
    +d.tags.map(function(t){return '<option value="'+esc(t)+'"'+(contactFilter.tag===t?' selected':'')+'>'+esc(t)+'</option>'}).join('')
    +'</select></div></div>'
    +(list.length?'<div style="overflow-x:auto"><table><tr><th>Nome</th><th>WhatsApp</th><th>E-mail</th><th>Tags</th><th>Origem</th><th>Consentimento</th><th></th></tr>'
      +list.slice(0,200).map(function(c){
        return '<tr><td><strong>'+esc(c.name||'—')+'</strong></td><td>'+esc(c.phone||'—')+'</td><td>'+esc(c.email||'—')+'</td>'
          +'<td>'+(c.tags||[]).map(function(t){return '<span class="badge neutral">'+esc(t)+'</span>'}).join(' ')+'</td>'
          +'<td>'+esc(c.source||'—')+'</td>'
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
  el.innerHTML='<h1>Clientes da <span class="grad">Techne</span></h1>'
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
    +(u.role==='admin'?'<div id="systemCard" style="margin-top:16px"></div><div id="smtpCard" style="margin-top:16px"></div><div id="emailTemplatesCard" style="margin-top:16px"></div>':'');
  loadSecurityCard();
  loadPrivacyCard();
  if(u.role==='admin'){loadSystemCard();loadSmtpCard();loadEmailTemplatesCard();}
}
async function loadPrivacyCard(){
  var el=document.getElementById('privacyCard');if(!el)return;
  try{
    var d=await api(scoped('/api/privacy/status'));
    var consent=d.consent;
    var html='<div class="card"><h2>Privacidade e seus dados</h2>'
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
    var html='<div class="card"><h2>Modelos de e-mail</h2>'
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
    el.innerHTML='<div class="card"><h2>E-mail da plataforma (SMTP)</h2>'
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
    var html='<div class="card"><h2>Segurança da conta</h2>'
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
    el.innerHTML='<div class="card"><h2>Banco de dados e backup</h2>'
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
<title>Redefinir senha — Techne Automações</title><style>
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
<title>Criar conta — Techne Automações</title><style>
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
    var sel=document.getElementById('planId');
    sel.innerHTML=(d.plans||[]).map(function(p){
      return '<option value="'+p.id+'">'+p.name+' — R$ '+Number(p.value).toLocaleString('pt-BR',{minimumFractionDigits:2})+'/mês</option>';
    }).join('')||'<option value="">Plano mensal</option>';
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
