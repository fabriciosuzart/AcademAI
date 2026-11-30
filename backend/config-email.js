// Conta de e-mail do sistema = o e-mail do próprio administrador.
//
// Os e-mails do AcademAI saem do e-mail cadastrado do administrador, que também
// recebe as notificações de administrador e o formulário de contato. No painel
// (Perfil → Configurações → E-mail de envio) ele informa só a senha de app
// desse e-mail. Se o admin trocar o próprio e-mail, a conta de envio acompanha
// (e pede a senha de app da nova conta). O servidor SMTP é
// descoberto sozinho pelo domínio (Gmail, Yahoo, iCloud, Zoho...) ou pelo
// registro MX do domínio (contas institucionais no Google Workspace ou no
// Microsoft 365); se não der, o admin preenche em "Configuração avançada".
// Nada de SMTP precisa existir no backend/.env.
//
// Onde fica: backend/config-email.json (fora do git, incluído no backup).
// A senha é gravada cifrada (AES-256-GCM) com uma chave aleatória da máquina,
// em backend/.email-key (fora do git, criada na primeira vez) — mesmo padrão
// do backend/.jwt-secret. A senha nunca volta pela API, não vai para log e só
// é decifrada na hora de montar a conexão.
//
// Compatibilidade: se o painel não tiver conta, valem as variáveis SMTP_* do
// .env, como antes. O remetente é sempre a própria conta (é o que os
// provedores aceitam).

import crypto from 'crypto';
import dns from 'dns/promises';
import fs from 'fs';
import path from 'path';
import { setTimeout } from 'timers';
import { fileURLToPath, URL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ARQUIVO_CONFIG_EMAIL = process.env.CONFIG_EMAIL_ARQUIVO || path.join(__dirname, 'config-email.json');
let caminhoChave = process.env.CONFIG_EMAIL_CHAVE || path.join(__dirname, '.email-key');
/** Troca o arquivo da chave (testes usam uma pasta temporária). */
export function definirArquivoChave(caminho) { caminhoChave = caminho; }

export const CONFIG_EMAIL_PADRAO = Object.freeze({
    adminId: 0,         // administrador dono da conta de envio
    conta: '',          // e-mail desse administrador (login no servidor e remetente)
    senhaCifrada: '',   // senha de app, cifrada — nunca sai pela API
    remetenteNome: 'AcademAI',
    servidor: '',       // ex.: smtp.gmail.com
    porta: 0,           // 465 (SSL) ou 587 (STARTTLS)
    seguranca: '',      // 'ssl' | 'starttls'
    urlSistema: '',     // links dos botões; vazio = FRONTEND_ORIGIN ou localhost
    verificadoEm: '',   // última conexão + login bem-sucedidos (ISO)
});

/** Objeto vivo: quem importa enxerga a alteração feita pelo administrador. */
export const CONFIG_EMAIL = { ...CONFIG_EMAIL_PADRAO };

/** Remetente usado só quando não há conta nenhuma (os e-mails ficam no console). */
export const REMETENTE_LOCAL = 'noreply@academai.local';

// ── Provedores conhecidos ────────────────────────────────────────────────
// Senha de app: a conta precisa de verificação em duas etapas; a senha normal
// não é aceita por esses provedores em aplicativos de terceiros.
const GOOGLE = { provedor: 'Gmail / Google Workspace', servidor: 'smtp.gmail.com', porta: 587, seguranca: 'starttls', ajuda: 'Use uma senha de app de 16 letras (Conta Google → Segurança → Verificação em duas etapas → Senhas de app). A senha normal da conta não funciona.' };
const M365 = { provedor: 'Microsoft 365 (conta institucional)', servidor: 'smtp.office365.com', porta: 587, seguranca: 'starttls', ajuda: 'O "SMTP autenticado" precisa estar liberado para a conta pelo TI. A Microsoft desliga o login por senha no SMTP por padrão a partir do fim de dezembro de 2026; prefira uma conta Gmail/Google Workspace.' };
const PROVEDORES = [
    { dominios: ['gmail.com', 'googlemail.com'], ...GOOGLE, provedor: 'Gmail' },
    { dominios: ['yahoo.com', 'yahoo.com.br', 'ymail.com'], provedor: 'Yahoo', servidor: 'smtp.mail.yahoo.com', porta: 465, seguranca: 'ssl', ajuda: 'Gere uma senha de app em Segurança da conta Yahoo.' },
    { dominios: ['icloud.com', 'me.com', 'mac.com'], provedor: 'iCloud', servidor: 'smtp.mail.me.com', porta: 587, seguranca: 'starttls', ajuda: 'Gere uma senha específica de app em appleid.apple.com.' },
    { dominios: ['zoho.com', 'zohomail.com'], provedor: 'Zoho', servidor: 'smtp.zoho.com', porta: 465, seguranca: 'ssl', ajuda: 'Use uma senha específica de aplicativo do Zoho.' },
];
// Contas pessoais da Microsoft não aceitam mais login por senha (nem senha de
// app) no SMTP desde set/2024 — só OAuth. Recusamos com explicação.
const DOMINIOS_MICROSOFT_PESSOAL = ['outlook.com', 'outlook.com.br', 'hotmail.com', 'hotmail.com.br', 'live.com', 'msn.com'];

// Endereço de e-mail: parte local comum + domínio com rótulos válidos e TLD de letras.
const RE_EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const RE_HOST = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$|^(?:\d{1,3}\.){3}\d{1,3}$|^localhost$/;

// Domínios reservados (RFC 2606/6761) ou usados pelo próprio sistema para
// contas fictícias/anonimizadas: nunca entregam e-mail.
const DOMINIOS_RESERVADOS = ['invalid', 'local', 'localhost', 'test', 'example', 'example.com', 'example.net', 'example.org', 'anonimizado.invalid'];

const dominioDe = (email) => String(email).split('@')[1]?.toLowerCase() || '';

/** true quando o domínio é reservado/fictício e não entrega e-mail. */
export function dominioReservado(email) {
    const dominio = dominioDe(email);
    return DOMINIOS_RESERVADOS.some((d) => dominio === d || dominio.endsWith('.' + d));
}

/** Valida um endereço (conta de envio ou destinatário de teste). Devolve erro (string) ou null. */
export function erroDeEndereco(email) {
    if (typeof email !== 'string' || !email.trim()) return 'Informe um endereço de e-mail.';
    const e = email.trim();
    if (e.length > 254 || !RE_EMAIL.test(e) || e.includes('..')) return 'Endereço de e-mail inválido.';
    if (dominioReservado(e)) return 'Esse domínio é reservado/fictício e não recebe nem envia e-mails.';
    return null;
}

/** true para Outlook/Hotmail/Live pessoais, que não aceitam senha no SMTP. */
export function contaMicrosoftPessoal(email) {
    return DOMINIOS_MICROSOFT_PESSOAL.includes(dominioDe(email));
}

/** Provedor conhecido pelo domínio do e-mail, ou null. */
export function provedorPorDominio(email) {
    const d = dominioDe(email);
    const p = PROVEDORES.find((x) => x.dominios.includes(d));
    if (!p) return null;
    return { provedor: p.provedor, servidor: p.servidor, porta: p.porta, seguranca: p.seguranca, ajuda: p.ajuda, origem: 'dominio' };
}

/**
 * Descobre o servidor SMTP da conta: primeiro pelo domínio, depois pelo MX
 * (Google Workspace ou Microsoft 365). Sem rede ou sem pista, devolve null
 * e o admin preenche à mão. `resolverMx` é injetável para teste.
 */
export async function detectarServidor(email, { resolverMx = dns.resolveMx, limiteMs = 4000 } = {}) {
    if (erroDeEndereco(email)) return null;
    if (contaMicrosoftPessoal(email)) return null;
    const conhecido = provedorPorDominio(email);
    if (conhecido) return conhecido;
    try {
        const mx = await Promise.race([
            resolverMx(dominioDe(email)),
            new Promise((_, rej) => setTimeout(() => rej(new Error('tempo esgotado')), limiteMs)),
        ]);
        const hosts = (mx || []).map((r) => String(r.exchange || '').toLowerCase());
        if (hosts.some((h) => h.endsWith('google.com') || h.endsWith('googlemail.com'))) return { ...GOOGLE, origem: 'mx' };
        if (hosts.some((h) => h.endsWith('outlook.com'))) return { ...M365, origem: 'mx' };
    } catch {
        // sem rede ou domínio sem MX: segue para o preenchimento manual
    }
    return null;
}

// ── Cifra da senha ───────────────────────────────────────────────────────
function chave(arquivo = caminhoChave) {
    try {
        const lida = Buffer.from(fs.readFileSync(arquivo, 'utf8').trim(), 'hex');
        if (lida.length === 32) return lida;
    } catch { /* ainda não existe: cria abaixo */ }
    const nova = crypto.randomBytes(32);
    fs.writeFileSync(arquivo, nova.toString('hex'), { mode: 0o600 });
    return nova;
}

/** Cifra com AES-256-GCM. Formato: v1:iv:tag:dados (base64). */
export function cifrarSenha(senha, arquivoChave = caminhoChave) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', chave(arquivoChave), iv);
    const dados = Buffer.concat([c.update(String(senha), 'utf8'), c.final()]);
    return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), dados.toString('base64')].join(':');
}

/** Decifra; devolve null se a chave mudou ou o texto foi adulterado. */
export function decifrarSenha(cifrada, arquivoChave = caminhoChave) {
    try {
        const [versao, iv, tag, dados] = String(cifrada).split(':');
        if (versao !== 'v1') return null;
        const d = crypto.createDecipheriv('aes-256-gcm', chave(arquivoChave), Buffer.from(iv, 'base64'));
        d.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([d.update(Buffer.from(dados, 'base64')), d.final()]).toString('utf8');
    } catch {
        return null;
    }
}

// ── Validação, gravação e carga ──────────────────────────────────────────
const CAMPOS_EDITAVEIS = ['conta', 'senha', 'remetenteNome', 'servidor', 'porta', 'seguranca', 'urlSistema'];

/**
 * Confere uma alteração (completa ou parcial) vinda do painel e devolve
 * { ok: true, config } já mesclada à atual, ou { ok: false, erro }.
 * `senha`: texto puro; ausente ou vazia = mantém a atual. Trocar a conta sem
 * mandar senha nova apaga a senha antiga (ela era de outra conta).
 */
export function validarConfigEmail(entrada, atuais = CONFIG_EMAIL, { arquivoChave = caminhoChave } = {}) {
    if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) return { ok: false, erro: 'Envie a configuração em JSON.' };
    for (const chaveCampo of Object.keys(entrada)) {
        if (!CAMPOS_EDITAVEIS.includes(chaveCampo)) return { ok: false, erro: `Campo desconhecido: ${chaveCampo}.` };
    }
    const config = { ...atuais };
    const texto = (v) => (v === null || v === undefined ? '' : String(v)).trim();

    if ('conta' in entrada) {
        if (entrada.conta !== null && typeof entrada.conta !== 'string') return { ok: false, erro: 'conta deve ser texto.' };
        const conta = texto(entrada.conta);
        if (conta) {
            const erro = erroDeEndereco(conta);
            if (erro) return { ok: false, erro: `E-mail de envio: ${erro}` };
            if (contaMicrosoftPessoal(conta)) {
                return { ok: false, erro: 'Contas pessoais Outlook/Hotmail/Live não aceitam mais login por senha (nem senha de app) para envio de e-mails. Use uma conta Gmail ou a conta institucional.' };
            }
        }
        if (conta.toLowerCase() !== String(config.conta).toLowerCase()) {
            config.senhaCifrada = '';
            config.verificadoEm = '';
            // Conta nova: o servidor da anterior não vale mais (a menos que venha junto).
            if (!('servidor' in entrada)) Object.assign(config, { servidor: '', porta: 0, seguranca: '' });
        }
        config.conta = conta;
    }

    if ('senha' in entrada) {
        if (entrada.senha !== null && typeof entrada.senha !== 'string') return { ok: false, erro: 'senha deve ser texto.' };
        // Senha de app do Google vem em grupos com espaço ("abcd efgh ijkl mnop").
        const senha = String(entrada.senha ?? '').replace(/\s+/g, '');
        if (senha) {
            if (senha.length > 200) return { ok: false, erro: 'Senha longa demais.' };
            config.senhaCifrada = cifrarSenha(senha, arquivoChave);
            config.verificadoEm = '';
        }
    }

    if ('remetenteNome' in entrada) {
        const nome = texto(entrada.remetenteNome);
        // Vai para o cabeçalho "From": sem quebra de linha nem caracteres de controle.
        if (/[\p{Cc}<>"\\]/u.test(nome)) return { ok: false, erro: 'O nome do remetente não pode ter quebras de linha nem os caracteres < > " \\.' };
        if (nome.length > 80) return { ok: false, erro: 'O nome do remetente pode ter no máximo 80 caracteres.' };
        config.remetenteNome = nome || CONFIG_EMAIL_PADRAO.remetenteNome;
    }

    if ('servidor' in entrada) {
        const servidor = texto(entrada.servidor).toLowerCase();
        if (servidor && !RE_HOST.test(servidor)) return { ok: false, erro: 'Servidor SMTP inválido. Exemplo: smtp.gmail.com' };
        if (servidor !== config.servidor) config.verificadoEm = '';
        config.servidor = servidor;
    }
    if ('porta' in entrada) {
        const porta = entrada.porta === '' || entrada.porta === null ? 0 : Number(entrada.porta);
        if (!Number.isInteger(porta) || porta < 0 || porta > 65535) return { ok: false, erro: 'Porta inválida (use 465 ou 587).' };
        if (porta !== config.porta) config.verificadoEm = '';
        config.porta = porta;
    }
    if ('seguranca' in entrada) {
        const seg = texto(entrada.seguranca).toLowerCase();
        if (seg && !['ssl', 'starttls'].includes(seg)) return { ok: false, erro: 'Segurança deve ser "ssl" (porta 465) ou "starttls" (porta 587).' };
        if (seg !== config.seguranca) config.verificadoEm = '';
        config.seguranca = seg;
    }

    if ('urlSistema' in entrada) {
        const t = texto(entrada.urlSistema);
        if (t) {
            let u;
            try { u = new URL(t); } catch { return { ok: false, erro: 'URL do sistema inválida. Exemplo: http://localhost:5173' }; }
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, erro: 'A URL do sistema deve começar com http:// ou https://.' };
            if (u.username || u.password) return { ok: false, erro: 'A URL do sistema não pode conter usuário ou senha.' };
            if (t.length > 200) return { ok: false, erro: 'A URL do sistema pode ter no máximo 200 caracteres.' };
            config.urlSistema = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
        } else {
            config.urlSistema = '';
        }
    }
    return { ok: true, config };
}

/** Confere um objeto já gravado (arquivo), sem cifrar nada de novo. */
function validarGravado(lido) {
    if (!lido || typeof lido !== 'object') return null;
    const { senhaCifrada = '', verificadoEm = '', adminId = 0, ...resto } = lido;
    const v = validarConfigEmail(
        Object.fromEntries(Object.entries(resto).filter(([k]) => CAMPOS_EDITAVEIS.includes(k))),
        CONFIG_EMAIL_PADRAO,
    );
    if (!v.ok) return null;
    return {
        ...v.config,
        adminId: Number.isInteger(adminId) && adminId > 0 ? adminId : 0,
        senhaCifrada: typeof senhaCifrada === 'string' ? senhaCifrada : '',
        verificadoEm: typeof verificadoEm === 'string' ? verificadoEm : '',
    };
}

let versao = 0;
/** Muda a cada alteração: o transporte SMTP é recriado quando muda. */
export const versaoConfigEmail = () => versao;

let arquivoAtual = ARQUIVO_CONFIG_EMAIL;
const ARQUIVO_CONFIG_EMAIL_ATUAL = () => arquivoAtual;

/** Lê o arquivo (se existir) e aplica sobre os padrões. */
export function carregarConfigEmail(arquivo = ARQUIVO_CONFIG_EMAIL) {
    arquivoAtual = arquivo;
    Object.assign(CONFIG_EMAIL, CONFIG_EMAIL_PADRAO);
    versao++;
    try {
        if (!fs.existsSync(arquivo)) return CONFIG_EMAIL;
        const valido = validarGravado(JSON.parse(fs.readFileSync(arquivo, 'utf-8')));
        if (valido) Object.assign(CONFIG_EMAIL, valido);
        else console.warn(`⚠️ ${path.basename(arquivo)} ignorado: conteúdo inválido.`);
    } catch (e) {
        console.warn(`⚠️ Não consegui ler ${path.basename(arquivo)}: ${e.message}.`);
    }
    return CONFIG_EMAIL;
}

/** Grava a configuração (já validada) e aplica na hora. */
export function gravarConfigEmail(config, arquivo = arquivoAtual) {
    const final = { ...CONFIG_EMAIL_PADRAO, ...config };
    const temporario = `${arquivo}.tmp`;
    fs.writeFileSync(temporario, JSON.stringify(final, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(temporario, arquivo);
    Object.assign(CONFIG_EMAIL, final);
    versao++;
    return CONFIG_EMAIL;
}

/** Valida, grava e aplica. Devolve o mesmo formato de validarConfigEmail. */
export function salvarConfigEmail(entrada, arquivo = arquivoAtual, opcoes = {}) {
    const v = validarConfigEmail(entrada, CONFIG_EMAIL, opcoes);
    if (!v.ok) return v;
    gravarConfigEmail(v.config, arquivo);
    return v;
}

carregarConfigEmail();

/** Remove a conta de envio (mantém nome do remetente e URL do sistema). */
export function removerContaDeEnvio(arquivo = ARQUIVO_CONFIG_EMAIL_ATUAL()) {
    return gravarConfigEmail({ ...CONFIG_EMAIL, adminId: 0, conta: '', senhaCifrada: '', servidor: '', porta: 0, seguranca: '', verificadoEm: '' }, arquivo);
}

/**
 * Mantém a conta de envio igual ao e-mail atual do administrador dono dela.
 * `admin`: { id, email, role } do banco, ou null se não existe mais.
 * - deixou de ser ADMIN, sumiu ou foi anonimizado → remove a conta;
 * - trocou de e-mail → passa a usar o novo e apaga a senha (era de outra conta).
 * Devolve 'sem-mudanca' | 'removida' | 'trocada'.
 */
export function sincronizarComAdmin(admin, arquivo = ARQUIVO_CONFIG_EMAIL_ATUAL()) {
    if (!CONFIG_EMAIL.adminId) return 'sem-mudanca';
    if (!admin || admin.role !== 'ADMIN' || erroDeEndereco(admin.email)) {
        removerContaDeEnvio(arquivo);
        return 'removida';
    }
    if (String(admin.email).toLowerCase() === String(CONFIG_EMAIL.conta).toLowerCase()) return 'sem-mudanca';
    gravarConfigEmail({ ...CONFIG_EMAIL, conta: admin.email, senhaCifrada: '', servidor: '', porta: 0, seguranca: '', verificadoEm: '' }, arquivo);
    return 'trocada';
}

// ── O que vale agora ─────────────────────────────────────────────────────
const nomePadrao = () => CONFIG_EMAIL.remetenteNome || CONFIG_EMAIL_PADRAO.remetenteNome;

/** Extrai o endereço de "Nome <end@dominio>" ou devolve o próprio texto. */
function enderecoDe(valor) {
    const t = String(valor || '').trim();
    const m = /<([^>]+)>/.exec(t);
    return (m ? m[1] : t).trim();
}

/** Opções de conexão de uma configuração do painel (null se estiver incompleta). */
export function opcoesDoPainel(c = CONFIG_EMAIL, arquivoChave = caminhoChave) {
    if (!c.conta || !c.senhaCifrada || !c.servidor) return null;
    const senha = decifrarSenha(c.senhaCifrada, arquivoChave);
    if (!senha) return null;
    const seguranca = c.seguranca || (c.porta === 465 ? 'ssl' : 'starttls');
    const porta = c.porta || (seguranca === 'ssl' ? 465 : 587);
    return {
        host: c.servidor,
        port: porta,
        secure: seguranca === 'ssl',
        requireTLS: seguranca === 'starttls',
        auth: { user: c.conta, pass: senha },
    };
}

/** Opções vindas do .env (modo antigo), ou null. */
function opcoesDoEnv() {
    if (!process.env.SMTP_HOST) return null;
    return {
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587'),
        secure: process.env.SMTP_SECURE === 'true',
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    };
}

/**
 * Conexão que vale agora: { origem: 'painel'|'env'|'nenhuma', opcoes, from }.
 * `from` vai direto para o nodemailer ({ name, address }, protegido contra
 * injeção de cabeçalho). Painel incompleto ou senha ilegível → cai no .env.
 */
export function conexaoEfetiva(arquivoChave = caminhoChave) {
    const doPainel = opcoesDoPainel(CONFIG_EMAIL, arquivoChave);
    if (doPainel) {
        return { origem: 'painel', opcoes: doPainel, from: { name: nomePadrao(), address: CONFIG_EMAIL.conta } };
    }
    const doEnv = opcoesDoEnv();
    if (doEnv) {
        const candidato = enderecoDe(process.env.SMTP_FROM);
        const endereco = RE_EMAIL.test(candidato) ? candidato : (RE_EMAIL.test(String(process.env.SMTP_USER || '')) ? process.env.SMTP_USER : REMETENTE_LOCAL);
        const nome = /^\s*"?([^"<]*?)"?\s*</.exec(String(process.env.SMTP_FROM || ''))?.[1]?.trim();
        const nomeFinal = CONFIG_EMAIL.remetenteNome !== CONFIG_EMAIL_PADRAO.remetenteNome ? nomePadrao() : (nome || nomePadrao());
        return { origem: 'env', opcoes: doEnv, from: { name: nomeFinal, address: endereco } };
    }
    return { origem: 'nenhuma', opcoes: null, from: { name: nomePadrao(), address: CONFIG_EMAIL.conta || REMETENTE_LOCAL } };
}

/** Remetente que vale agora (compatível com a versão anterior). */
export function remetenteEfetivo() {
    const c = conexaoEfetiva();
    return { nome: c.from.name, endereco: c.from.address, origem: c.origem, from: c.from };
}

/** Endereço do sistema para os links dos e-mails, sem barra no fim. */
export function urlDoSistema() {
    return (CONFIG_EMAIL.urlSistema || process.env.FRONTEND_ORIGIN || 'http://localhost:5173').replace(/\/+$/, '');
}

/** "ab***@gmail.com" — para mostrar uma conta sem expô-la inteira. */
export function mascararEmail(email) {
    const [local, dominio] = String(email || '').split('@');
    if (!dominio) return email ? '***' : '';
    return `${local.slice(0, 2)}${'*'.repeat(Math.max(3, local.length - 2))}@${dominio}`;
}

/** Situação da conexão sem nenhuma credencial (o que a tela do admin pode ver). */
export function resumoSmtp() {
    const c = conexaoEfetiva();
    return {
        configurado: c.origem !== 'nenhuma',
        origem: c.origem,
        servidor: c.opcoes?.host || null,
        porta: c.opcoes?.port || null,
        seguro: Boolean(c.opcoes?.secure),
        conta: c.origem === 'painel' ? CONFIG_EMAIL.conta : mascararEmail(c.opcoes?.auth?.user),
        senhaDefinida: c.origem === 'painel' ? true : Boolean(c.opcoes?.auth?.pass),
        verificadoEm: c.origem === 'painel' ? CONFIG_EMAIL.verificadoEm || null : null,
    };
}

/** Avisos para o painel. Não bloqueiam nada. */
export function avisosDaConfig() {
    const avisos = [];
    const c = CONFIG_EMAIL;
    if (c.conta && c.senhaCifrada && !decifrarSenha(c.senhaCifrada)) {
        avisos.push('A senha salva não pôde ser lida (a chave backend/.email-key mudou ou o arquivo foi copiado de outra máquina). Informe a senha de app de novo.');
    }
    if (c.conta && !c.senhaCifrada) avisos.push(`Falta a senha de app de ${c.conta}. Sem ela, os e-mails não saem.`);
    if (c.conta && !c.servidor && !provedorPorDominio(c.conta)) avisos.push('Não foi possível descobrir o servidor dessa conta. Preencha em "Configuração avançada".');
    if (c.servidor === M365.servidor) avisos.push(M365.ajuda);
    const efetiva = conexaoEfetiva();
    if (efetiva.origem === 'env') avisos.push('Usando a conta SMTP antiga do arquivo backend/.env. Cadastre a conta aqui para não depender mais dele.');
    if (efetiva.origem === 'nenhuma' && !c.conta) avisos.push('Envio de e-mails desligado: as mensagens ficam apenas registradas no console do servidor (modo offline). As notificações em tela continuam funcionando.');
    return avisos;
}
