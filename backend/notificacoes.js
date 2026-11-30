// Notificações em tela + e-mail opcional (RF12/RF13).
//
// Antes, as reservas feitas pela tela passavam por createNotification (tela +
// e-mail) e as feitas pelo chat gravavam a notificação direto no banco, sem
// e-mail. Agora as duas pontas usam `notificar`.
//
// Conta de envio: a cadastrada pelo administrador no painel (config-email.js);
// a troca vale no envio seguinte, sem reiniciar.
// Layout: todos os e-mails passam pelo template-base de email-template.js
// (HTML responsivo + versão em texto simples).

import path from 'path';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import { conexaoEfetiva, versaoConfigEmail, urlDoSistema } from './config-email.js';
import { montarEmail, formatarData, formatarHorario } from './email-template.js';

// Variáveis SMTP_* do backend/.env continuam aceitas (modo antigo), mas não são
// mais necessárias: a conta de envio é cadastrada no painel do administrador.
// Nos testes (Jest define NODE_ENV=test) o .env não é carregado, para não enviar e-mail real.
if (process.env.NODE_ENV !== 'test') {
    try {
        process.loadEnvFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '.env'));
    } catch {
        // sem backend/.env: segue com a conta do painel (ou sem e-mail)
    }
}

// Transporte SMTP montado a partir da conta que vale agora (painel ou .env) e
// recriado quando o admin muda a configuração — sem reiniciar o servidor.
let transporteFixo = null; // só para testes (usarTransporte)
let emCache = { chave: null, transporte: null };

function transporteAtual() {
    if (transporteFixo) return transporteFixo;
    const conexao = conexaoEfetiva();
    if (!conexao.opcoes) return null;
    const chave = `${versaoConfigEmail()}|${conexao.origem}|${process.env.SMTP_HOST || ''}`;
    if (emCache.chave !== chave) {
        emCache.transporte?.close?.();
        emCache = {
            chave,
            transporte: nodemailer.createTransport({
                ...conexao.opcoes,
                // Sem rede, o padrão do nodemailer espera até 2 min por conexão — e as
                // rotas aguardam o envio. Com estes limites, a falha vem em segundos.
                connectionTimeout: 10000,
                greetingTimeout: 10000,
                socketTimeout: 20000,
            }),
        };
    }
    return emCache.transporte;
}

{
    const inicial = conexaoEfetiva();
    if (inicial.origem === 'painel') console.log(`📧 E-mail: conta do painel (${inicial.from.address}).`);
    else if (inicial.origem === 'env') console.log('📧 E-mail: usando SMTP do backend/.env (cadastre a conta no painel para não depender dele).');
    else console.log('⚠️ Nenhuma conta de e-mail cadastrada. E-mails serão apenas logados no console.');
}

/** Troca o transporte (testes usam um transporte falso; nunca SMTP real). `null` volta ao normal. */
export function usarTransporte(novo) {
    transporteFixo = novo;
}

/** true quando há conta de envio (senão os e-mails só vão para o console). */
export function smtpDisponivel() {
    return Boolean(transporteAtual());
}

const ASSUNTOS = {
    RESERVA_APROVADA: '✅ Reserva Aprovada',
    RESERVA_REJEITADA: '❌ Reserva Rejeitada',
    NOVA_PENDENTE: '⏳ Nova Reserva Pendente',
    RESERVA_CANCELADA: '🚫 Reserva Cancelada',
};

/** Apresentação de cada tipo de notificação no e-mail, por público. */
const APRESENTACAO = {
    RESERVA_APROVADA: { variante: 'aprovada', titulo: 'Reserva aprovada' },
    RESERVA_REJEITADA: { variante: 'rejeitada', titulo: 'Reserva rejeitada' },
    RESERVA_CANCELADA: { variante: 'cancelada', titulo: 'Reserva cancelada' },
    NOVA_PENDENTE: {
        variante: 'pendente',
        titulo: 'Solicitação de reserva recebida',
        tituloAvaliador: 'Nova reserva aguardando aprovação',
    },
};

/** Escapa texto para entrar no HTML do e-mail (nomes e motivos vêm de usuários). */
export function escaparHtml(texto) {
    return String(texto ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Mensagem amigável para falhas de SMTP — nunca repassa a resposta crua do servidor. */
export function descreverFalhaSmtp(erro) {
    const codigo = erro?.code || '';
    if (codigo === 'EAUTH') return 'O servidor recusou o login: confira o e-mail e a senha de app (a senha normal da conta não funciona).';
    if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(codigo)) {
        return 'Não foi possível conectar ao servidor SMTP (sem rede ou servidor indisponível).';
    }
    if (codigo === 'EENVELOPE') return 'O servidor SMTP recusou o remetente ou o destinatário.';
    if (codigo === 'EMESSAGE') return 'O servidor SMTP recusou a mensagem.';
    return 'Falha ao enviar pelo servidor SMTP.';
}

/**
 * Envia e-mail e devolve { ok, motivo?, erro? }. `corpoHtml` já deve estar
 * escapado. `opcoes` vão para o template (variante, titulo, detalhes, acao...).
 * Sem SMTP, só registra no console (motivo: 'SEM_SMTP').
 */
export async function enviarEmailDetalhado(para, assunto, corpoHtml, opcoes = {}) {
    const transporte = transporteAtual();
    if (!transporte) {
        console.log(`📧 [LOG] E-mail para ${para} | Assunto: ${assunto}`);
        return { ok: false, motivo: 'SEM_SMTP' };
    }
    try {
        const { html, text } = montarEmail({ urlSistema: urlDoSistema(), ...opcoes, assunto, mensagemHtml: corpoHtml });
        await transporte.sendMail({
            from: conexaoEfetiva().from,
            to: para,
            subject: assunto,
            html,
            text,
        });
        console.log(`📧 E-mail enviado para ${para}`);
        return { ok: true };
    } catch (e) {
        console.error(`❌ Erro ao enviar e-mail${e?.code ? ` (${e.code})` : ''}:`, e?.message);
        return { ok: false, motivo: 'FALHA_SMTP', erro: descreverFalhaSmtp(e), codigo: e?.code || null };
    }
}

/** Envia e-mail; `corpoHtml` já deve estar escapado. Sem SMTP, só registra no console. */
export async function enviarEmail(para, assunto, corpoHtml, opcoes = {}) {
    return (await enviarEmailDetalhado(para, assunto, corpoHtml, opcoes)).ok;
}

/** Testa uma conta ainda não salva (conexão + login), sem enviar nada. */
export async function verificarOpcoes(opcoes) {
    const t = transporteFixo || nodemailer.createTransport({ ...opcoes, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000 });
    try {
        await t.verify();
        return { ok: true };
    } catch (e) {
        console.error(`❌ Verificação SMTP falhou${e?.code ? ` (${e.code})` : ''}:`, e?.message);
        return { ok: false, motivo: 'FALHA_SMTP', erro: descreverFalhaSmtp(e), codigo: e?.code || null };
    } finally {
        if (!transporteFixo) t.close?.();
    }
}

/** Testa conexão e autenticação no SMTP, sem enviar nada. */
export async function verificarSmtp() {
    const transporte = transporteAtual();
    if (!transporte) return { ok: false, motivo: 'SEM_SMTP' };
    try {
        await transporte.verify();
        return { ok: true };
    } catch (e) {
        console.error(`❌ Verificação SMTP falhou${e?.code ? ` (${e.code})` : ''}:`, e?.message);
        return { ok: false, motivo: 'FALHA_SMTP', erro: descreverFalhaSmtp(e), codigo: e?.code || null };
    }
}

/**
 * Linhas de detalhe padronizadas para e-mails de reserva. Todos os campos são
 * opcionais; os vazios não aparecem.
 */
export function detalhesDaReserva({ equipamento, data, inicio, fim, solicitante, justificativa, motivo } = {}) {
    return [
        { rotulo: 'Solicitante', valor: solicitante },
        { rotulo: 'Equipamento', valor: equipamento },
        { rotulo: 'Data', valor: data ? formatarData(data) : '' },
        { rotulo: 'Horário', valor: formatarHorario(inicio, fim) },
        { rotulo: 'Justificativa', valor: justificativa },
        { rotulo: 'Motivo da rejeição', valor: motivo },
    ];
}

/**
 * Cria a notificação em tela e tenta o e-mail. Nunca lança erro.
 * `email` (opcional) só muda a apresentação do e-mail:
 *   { publico: 'solicitante' | 'avaliador', detalhes: [{ rotulo, valor }] }.
 * O texto da notificação em tela é sempre `mensagem`, igual ao do e-mail.
 */
export async function notificar(prisma, userId, tipo, mensagem, relatedId = null, email = {}) {
    try {
        const notificacao = await prisma.notification.create({
            data: { userId: parseInt(userId), type: tipo, message: mensagem, relatedId },
        });
        const usuario = await prisma.user.findUnique({ where: { id: parseInt(userId) }, select: { email: true, isActive: true, name: true } });
        if (usuario?.isActive) {
            const ap = APRESENTACAO[tipo] || { variante: 'info' };
            const avaliador = email.publico === 'avaliador';
            const primeiroNome = String(usuario.name || '').trim().split(/\s+/)[0];
            await enviarEmail(usuario.email, ASSUNTOS[tipo] || tipo, escaparHtml(mensagem), {
                variante: ap.variante,
                titulo: (avaliador && ap.tituloAvaliador) || ap.titulo,
                saudacao: primeiroNome ? `Olá, ${primeiroNome},` : undefined,
                detalhes: email.detalhes,
                acao: {
                    texto: avaliador ? (tipo === 'NOVA_PENDENTE' ? 'Analisar solicitação' : 'Abrir o painel') : 'Ver minhas reservas',
                    url: `${urlDoSistema()}/perfil`,
                },
            });
        }
        return notificacao;
    } catch (e) {
        console.error('❌ Erro ao criar notificação:', e.message);
        return null;
    }
}
