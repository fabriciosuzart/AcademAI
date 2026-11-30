/* backend/server.js - API do AcademAI: autenticação, reservas, RAG e chat (Ollama local) */
import express from 'express';
import crypto from 'crypto';
import cors from 'cors';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { authMiddleware, optionalAuthMiddleware, roleMiddleware } from './middlewares/auth.js';
import { STATUS, ehManutencao } from './status.js';
import { HORA_ABERTURA, HORA_FECHAMENTO, horarioValido, paraMinutos } from './horarios.js';
import { buscarBloqueioQueImpede, criarBloqueioSeNovo, motivoDoBloqueio, normalizarEquipmentId } from './bloqueios.js';
import { validarRegrasTemporais, podeCancelar, REGRAS_RESERVA, REGRAS_PADRAO, FAIXAS_REGRAS, salvarRegras } from './config-reservas.js';
import { JWT_SECRET } from './config-jwt.js';
import { contaBloqueada, aposSenhaErrada, senhaTemporariaExpirada, validadeSenhaTemporaria, gerarSenhaTemporaria } from './auth-regras.js';
import { validarEmailInstitucional, validarSenha } from './validacao-cadastro.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import multer from 'multer';
import { executarConsultaEquipamentos, executarConsultaReservas, executarSolicitacaoReserva } from './acoes_chat.js';
import { registrarAuditoria as gravarAuditoria, detalhe, ACOES } from './auditoria.js';
import { notificar, enviarEmail, enviarEmailDetalhado, escaparHtml, detalhesDaReserva, verificarSmtp, verificarOpcoes, smtpDisponivel } from './notificacoes.js';
import {
    CONFIG_EMAIL, CONFIG_EMAIL_PADRAO, validarConfigEmail, gravarConfigEmail, remetenteEfetivo, urlDoSistema, resumoSmtp,
    avisosDaConfig, erroDeEndereco, detectarServidor, contaMicrosoftPessoal, opcoesDoPainel,
    removerContaDeEnvio, sincronizarComAdmin,
} from './config-email.js';
import { gravarReserva, horariosAlternativos, notificarAvaliadores, textoAlternativas } from './reservas.js';
import { podeAvaliar, gravarEscopo } from './escopo.js';
import {
    lerAcervo, salvarAcervo, normalizarAcesso, filtrarPorAcesso, rotuloDoArquivo, versaoVigente, acessoDoArquivo,
    NIVEIS_ACESSO, ROTULOS_ACESSO,
} from './acervo.js';
import {
    precisaDeFerramentas, promptClassificador, schemaClassificador, sanitizar, classificarLocal,
    validarEntrada, hojeISO, dataValida, TEXTOS, textoFaltamDados, textoLista, listarParaCard, textoReserva, resumoParaHistorico,
    textoPrevia, textoReservas,
} from './chat_intent.js';
import {
    FORMATOS_ACEITOS, FORMATOS_DOCLING, MIN_CARACTERES_UTEIS, TOP_K,
    sourceDoArquivo, nomeDoSource, carregarDocumentos, caracteresUteis,
    criarEmbedder, embedding, vetorizar as vetorizarBlocos, buscar, converterComDocling, VERSAO_INDICE,
    modeloEmbeddingsInstalado
} from './rag.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DOCUMENTS_PATH = path.join(__dirname, 'documents');
const VECTOR_CACHE_PATH = path.join(__dirname, 'vector_cache.json');

const app = express();
const PORT = 3000;
const JWT_EXPIRATION = '15m'; // RNF04 — access token 15 min (política definitiva)
// Hash de uma senha qualquer, só para o login de e-mail inexistente gastar o mesmo tempo.
const HASH_FICTICIO = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12);
// RF14 — únicas decisões que professor/admin podem gravar numa reserva pendente.
const DECISOES_DE_AVALIACAO = ['APROVADA', 'REJEITADA'];

async function invalidarSessoesDoUsuario(userId) {
    await prisma.$transaction([
        prisma.user.update({
            where: { id: userId },
            data: { sessionVersion: { increment: 1 } },
        }),
        prisma.refreshToken.deleteMany({ where: { userId } }),
    ]);
}
const REFRESH_COOKIE = 'academai_refresh';
const REFRESH_MAX_AGE = 7 * 24 * 60 * 60;
const refreshCookieOptions = [
    `Max-Age=${REFRESH_MAX_AGE}`,
    'HttpOnly',
    'Path=/api/auth',
    'SameSite=Lax',
    ...(process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true' ? ['Secure'] : []),
];

function refreshTokenFromCookie(req) {
    const cookies = req.headers.cookie?.split(';').map((part) => part.trim()) || [];
    const cookie = cookies.find((part) => part.startsWith(`${REFRESH_COOKIE}=`));
    return cookie ? decodeURIComponent(cookie.slice(REFRESH_COOKIE.length + 1)) : null;
}

function setRefreshCookie(res, token) {
    res.setHeader('Set-Cookie', `${REFRESH_COOKIE}=${encodeURIComponent(token)}; ${refreshCookieOptions.join('; ')}`);
}

function clearRefreshCookie(res) {
    res.setHeader('Set-Cookie', `${REFRESH_COOKIE}=; Max-Age=0; HttpOnly; Path=/api/auth; SameSite=Lax${process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true' ? '; Secure' : ''}`);
}

app.use(cors({
    origin: process.env.FRONTEND_ORIGIN || 'http://localhost:5173',
    credentials: true,
}));
app.use(express.json());

// --- CONFIGURAÇÃO DE UPLOAD DE IMAGENS/ÁUDIOS (MULTER) ---
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, 'uploads/'),
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, uniqueSuffix + path.extname(file.originalname));
    }
});
const upload = multer({
    storage,
    limits: { fileSize: 50 * 1024 * 1024 } // 50 MB — conforme especificação (Seção 3.1)
});
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// --- BANCO DE DADOS (PRISMA) ---
const prisma = new PrismaClient();
console.log('✅ Prisma ORM conectado ao banco SQLite.');

// --- NOTIFICAÇÕES (RF12/RF13) ---
// Tela + e-mail opcional, no módulo notificacoes.js (o chat usa o mesmo caminho).
const createNotification = (userId, type, message, relatedId = null, email = {}) => notificar(prisma, userId, type, message, relatedId, email);

// Registro de auditoria (RF07, RF17, RNF17, RNF30) — módulo auditoria.js.
// Nunca derruba a operação principal: falha ao logar vira aviso no console.
const registrarAuditoria = (evento) => gravarAuditoria(prisma, evento);

/** IP da requisição, para a trilha de auditoria. */
function ipDaRequisicao(req) {
    return (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString().split(',')[0].trim() || null;
}

// RF09 — reservas APROVADAS cujo horario de termino ja passou viram CONCLUIDA.
// O enum de status previa CONCLUIDA (schema + telas), mas nada nunca atribuia:
// uma reserva aprovada que ja aconteceu ficava eternamente "APROVADA".
// Nao ha job/cron no ambiente local (o projeto roda tudo na maquina), entao a
// transicao e preguicosa: acontece no backend ao servir as telas que exibem
// status. E idempotente e barata — poucas linhas de reserva — e persiste o
// novo status (importante para os relatorios do RF30).
async function concluirReservasVencidas() {
    try {
        const agora = new Date();
        const aprovadas = await prisma.appointment.findMany({ where: { status: 'APROVADA' } });
        const vencidas = aprovadas.filter((a) => {
            const fim = a.endTime || a.time; // sem endTime, usa o inicio como termino
            if (!a.date || !fim) return false;
            const dt = new Date(`${a.date}T${fim}:00`);
            return !isNaN(dt.getTime()) && dt < agora;
        }).map((a) => a.id);
        if (vencidas.length) {
            await prisma.appointment.updateMany({
                where: { id: { in: vencidas } },
                data: { status: 'CONCLUIDA' },
            });
        }
        return vencidas.length;
    } catch (e) {
        console.error('⚠️ Falha ao concluir reservas vencidas:', e.message);
        return 0;
    }
}

// --- BASE DE CONHECIMENTO (RAG) ---
let knowledgeBase = [];
let vectorStore = [];
let embedder = null;

// --- ROTEADOR DE INTENÇÃO ---
// O pré-filtro por palavra-chave (precisaDeFerramentas) e a classificação moram em
// chat_intent.js, que é testável sem subir o servidor.

// --- REPASSA O STREAM DO OLLAMA PARA O CLIENTE ---
// Usado pelas respostas de dúvida (RAG). `rodape(textoCompleto)` pode devolver um
// trecho escrito ao final, antes de encerrar (as fontes consultadas).
//
// O Ollama responde em NDJSON: um objeto JSON por linha. Um chunk da rede NÃO
// corresponde a uma linha — pode trazer várias coladas ou cortar uma no meio.
// Por isso acumulamos num buffer e só processamos linhas completas, guardando o
// resto para o próximo chunk. Fazer JSON.parse direto no chunk estourava, o erro
// era engolido, e quando a linha perdida era a do 'done' o res.end() nunca
// acontecia: o cliente ficava preso esperando um fim que não vinha.
async function repassarStreamOllama(res, ollamaResponse, rodape = null) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');

    let buffer = '';
    let completo = '';

    const processarLinha = (linha) => {
        const texto = linha.trim();
        if (!texto) return;
        try {
            const json = JSON.parse(texto);
            if (json.message?.content) {
                completo += json.message.content;
                res.write(json.message.content);
            }
        } catch {
            console.warn('⚠️ Linha NDJSON ilegível descartada:', texto.slice(0, 120));
        }
    };

    // fetch nativo do Node: o corpo chega em pedaços binários (Uint8Array).
    // O TextDecoder em modo stream também não quebra um acento dividido entre dois pedaços.
    const decoder = new TextDecoder();
    try {
        for await (const chunk of ollamaResponse.body) {
            buffer += decoder.decode(chunk, { stream: true });

            let quebra;
            while ((quebra = buffer.indexOf('\n')) !== -1) {
                processarLinha(buffer.slice(0, quebra));
                buffer = buffer.slice(quebra + 1);
            }
        }
        // Resto sem quebra de linha ao final do stream
        processarLinha(buffer);
        const extra = rodape?.(completo);
        if (extra && !res.writableEnded) res.write(extra);
    } finally {
        // Encerra ao término do stream, tenha ou não chegado um 'done'.
        if (!res.writableEnded) res.end();
    }
}

// Resolve o nome vindo da URL para um caminho seguro dentro de documents/.
// Sem isso, um ".." no parametro viraria caminho para fora da pasta e o unlink
// apagaria outro arquivo do projeto. Devolve null quando o nome nao serve.
function caminhoSeguroDoDocumento(nomeBruto) {
    const nome = String(nomeBruto || '');
    if (!nome || nome === '.' || nome === '..') return null;

    // Recusa em vez de "consertar": um nome com barra ou ".." nunca e legitimo
    // aqui, e reduzi-lo silenciosamente ao basename devolveria 404 em vez de
    // dizer que o pedido estava errado.
    if (nome !== path.basename(nome)) return null;
    if (nome.includes('/') || nome.includes('\\') || nome.includes('\0')) return null;

    const raiz = path.resolve(DOCUMENTS_PATH);
    const destino = path.resolve(raiz, nome);
    if (destino !== path.join(raiz, nome)) return null;
    if (!destino.startsWith(raiz + path.sep)) return null;

    return { nome, caminho: destino };
}

// Lê os documentos da pasta e devolve os blocos (rag.js faz a leitura e o corte).
// Quando `apenas` é informado, lê só aquele arquivo — usado após um upload,
// para não reprocessar o corpus inteiro a cada treino.
function loadDocuments(apenas = null) {
    return carregarDocumentos(DOCUMENTS_PATH, { apenas });
}

// Carrega o modelo de embeddings uma única vez por processo.
// Antes cada upload chamava initAI(), que recriava o pipeline do zero.
// Motivo de o RAG estar indisponível (ex.: modelo não instalado), ou null.
// O chat avisa o usuário em vez de responder sem os documentos em silêncio.
let ragIndisponivel = null;

async function garantirEmbedder() {
    if (embedder) return true;
    if (!modeloEmbeddingsInstalado()) {
        ragIndisponivel = 'o modelo de embeddings não está instalado';
        console.error('❌ Modelo de embeddings não encontrado em backend/models. Rode "npm run baixar-modelos" na raiz do projeto.');
        return false;
    }
    console.log("\n🧠 Inicializando Motor de IA...");
    try {
        embedder = await criarEmbedder();
        ragIndisponivel = null;
        console.log("✅ Modelo de Embeddings carregado na memória.");
        return true;
    } catch (e) {
        ragIndisponivel = 'o modelo de embeddings não pôde ser carregado';
        console.error("❌ Erro fatal ao carregar o modelo de embeddings:", e);
        return false;
    }
}

function vetorizar(blocos) {
    return vetorizarBlocos(embedder, blocos);
}

// O cache guarda os vetores e com que modelo/biblioteca foram gerados
// (VERSAO_INDICE). O formato antigo era só a lista de vetores.
function salvarCache() {
    try {
        fs.writeFileSync(VECTOR_CACHE_PATH, JSON.stringify({ versao: VERSAO_INDICE, vetores: vectorStore }));
        console.log("💾 Cache salvo no disco.");
    } catch (e) {
        console.error("Erro ao salvar cache:", e);
    }
}

/** Vetores do cache, ou null se o arquivo é de outro modelo/biblioteca (ou do formato antigo). */
function lerVetoresDoCache() {
    const bruto = JSON.parse(fs.readFileSync(VECTOR_CACHE_PATH, 'utf-8'));
    if (!bruto || Array.isArray(bruto) || bruto.versao !== VERSAO_INDICE || !Array.isArray(bruto.vetores)) {
        return null;
    }
    return bruto.vetores;
}

// O cache só vale se for do mesmo modelo/biblioteca e mais novo que todos os documentos indexados.
function cacheEstaAtualizado() {
    if (!fs.existsSync(VECTOR_CACHE_PATH)) return false;
    if (!fs.existsSync(DOCUMENTS_PATH)) return false;

    const cacheMtime = fs.statSync(VECTOR_CACHE_PATH).mtimeMs;
    const arquivos = fs.readdirSync(DOCUMENTS_PATH);
    if (arquivos.length === 0) return false;

    const todosMaisVelhos = arquivos.every(f =>
        fs.statSync(path.join(DOCUMENTS_PATH, f)).mtimeMs <= cacheMtime
    );
    if (!todosMaisVelhos) return false;

    // Comparar so as datas nao detecta REMOCAO: apagado um documento, os que
    // sobram continuam mais velhos que o cache, e os vetores do arquivo que
    // sumiu seguiriam vivos — a IA citaria um documento inexistente. Por isso
    // o conjunto de arquivos tambem precisa bater com o que o cache indexou.
    try {
        const bruto = lerVetoresDoCache();
        if (!bruto) {
            console.log('♻️ Cache de vetores de outro modelo/biblioteca: reindexando.');
            return false;
        }
        const noCache = new Set(bruto.map(v => nomeDoSource(v.source)));
        const emDisco = new Set(arquivos);
        if (noCache.size !== emDisco.size) return false;
        for (const nome of noCache) {
            if (!emDisco.has(nome)) return false;
        }
    } catch (e) {
        console.warn('⚠️ Cache ilegível ao comparar documentos:', e.message);
        return false;
    }

    return true;
}

async function initAI() {
    if (!(await garantirEmbedder())) return;

    // Reaproveita o cache no boot em vez de revetorizar tudo. O arquivo era
    // gravado a cada vetorização mas nunca lido de volta.
    if (cacheEstaAtualizado()) {
        try {
            const bruto = lerVetoresDoCache();
            if (bruto && bruto.length > 0) {
                vectorStore = bruto;
                knowledgeBase = bruto.map(v => ({ text: v.text, source: v.source }));
                console.log(`♻️ Cache reaproveitado: ${vectorStore.length} vetores, sem revetorizar.`);
                console.log("🚀 IA RAG Pronta para perguntas!\n");
                return;
            }
        } catch (e) {
            console.warn("⚠️ Cache ilegível, refazendo a vetorização:", e.message);
        }
    }

    knowledgeBase = await loadDocuments();
    if (knowledgeBase.length === 0) {
        console.warn("⚠️ Base de conhecimento vazia! O RAG não usará arquivos.");
    }
    console.log(`📊 Iniciando vetorização de ${knowledgeBase.length} blocos...`);
    vectorStore = await vetorizar(knowledgeBase);
    console.log(`\n✅ Vetorização concluída! Temos ${vectorStore.length} vetores prontos.`);
    salvarCache();
    console.log("🚀 IA RAG Pronta para perguntas!\n");
}

// Indexa UM documento recém-enviado, somando ao que já está em memória.
// Antes o /api/train zerava tudo e reprocessava o corpus inteiro a cada upload.
async function indexarDocumento(nomeArquivo) {
    if (!(await garantirEmbedder())) {
        throw new Error("Modelo de embeddings indisponível.");
    }
    const blocos = await loadDocuments(nomeArquivo);
    if (blocos.length === 0) {
        console.warn(`⚠️ Nenhum conteúdo extraído de ${nomeArquivo}.`);
        return 0;
    }
    console.log(`📊 Vetorizando ${blocos.length} blocos novos de ${nomeArquivo}...`);
    const novosVetores = await vetorizar(blocos);
    knowledgeBase = knowledgeBase.concat(blocos);
    vectorStore = vectorStore.concat(novosVetores);
    console.log(`\n✅ +${novosVetores.length} vetores. Total: ${vectorStore.length}.`);
    salvarCache();
    return novosVetores.length;
}

initAI();

// ============================================================
// ======================== ROTAS =============================
// ============================================================

// --- AUTENTICAÇÃO ---

// POST /api/register (RF01 - com seleção de perfil)
app.post('/api/register', async (req, res) => {
    try {
        const { fullName, email, ra, password, role } = req.body;
        if (!fullName || !email || !password) {
            return res.status(400).json({ error: "Nome, e-mail e senha são obrigatórios." });
        }
        // RF01 — validacao autoritativa no servidor (o cliente so avisa).
        const erroEmail = validarEmailInstitucional(email);
        if (erroEmail) return res.status(400).json({ error: erroEmail });
        const erroSenha = validarSenha(password);
        if (erroSenha) return res.status(400).json({ error: erroSenha });

        const hashedPassword = await bcrypt.hash(password, 12); // RNF03 — fator mínimo 12
        // RF01/RN08 — apenas ALUNO pode se auto-registrar; Professor/Admin são atribuídos por administrador
        const allowedRoles = ['ALUNO'];
        const userRole = allowedRoles.includes(role) ? role : 'ALUNO';

        await prisma.user.create({
            data: { name: fullName, email, ra: ra || null, password: hashedPassword, role: userRole }
        });
        res.json({ message: "Cadastro realizado com sucesso!" });
    } catch (error) {
        console.error("Erro no cadastro:", error);
        res.status(400).json({ error: "Erro ao cadastrar. E-mail ou RA já existem." });
    }
});

// POST /api/login (RF02 - JWT 8h + Refresh Token RNF04)
app.post('/api/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const user = typeof email === 'string' ? await prisma.user.findUnique({ where: { email } }) : null;
        const credenciaisInvalidas = "E-mail ou senha inválidos.";
        if (!user) {
            // RF02: mesmo custo de bcrypt para e-mail inexistente, para o tempo de
            // resposta não revelar quais e-mails têm conta.
            await bcrypt.compare(String(password ?? ''), HASH_FICTICIO);
            return res.status(401).json({ error: credenciaisInvalidas });
        }
        // Regras do bloqueio em auth-regras.js (testadas sem servidor).
        if (contaBloqueada(user)) {
            return res.status(429).json({ error: "Muitas tentativas inválidas. Tente novamente mais tarde." });
        }
        if (!(await bcrypt.compare(String(password ?? ''), user.password))) {
            await prisma.user.update({
                where: { id: user.id },
                data: aposSenhaErrada(user),
            });
            return res.status(401).json({ error: credenciaisInvalidas });
        }
        // Só depois da senha certa: "conta desativada" não serve para descobrir e-mails.
        if (!user.isActive) return res.status(403).json({ error: "Conta desativada. Contate o administrador." });
        // RF07: senha temporária vale 60 min.
        if (senhaTemporariaExpirada(user)) {
            return res.status(401).json({ error: "A senha temporária expirou. Solicite uma nova recuperação de senha ou procure um administrador." });
        }
        await prisma.user.update({
            where: { id: user.id },
            data: { failedLoginAttempts: 0, lockedUntil: null }
        });

        const token = jwt.sign({ id: user.id, sessionVersion: user.sessionVersion }, JWT_SECRET, { expiresIn: JWT_EXPIRATION });

        // Gera Refresh Token (RNF04)
        const refreshToken = crypto.randomUUID();
        const refreshExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 dias
        await prisma.refreshToken.create({
            data: { token: refreshToken, userId: user.id, expiresAt: refreshExpiresAt }
        });
        setRefreshCookie(res, refreshToken);

        res.json({
            auth: true, token,
            name: user.name, id: user.id, role: user.role,
            email: user.email, ra: user.ra,
            isTempPassword: user.isTempPassword
        });
    } catch (error) {
        console.error("Erro no login:", error);
        res.status(500).json({ error: "Erro interno no login." });
    }
});

// POST /api/auth/refresh (RNF04 - Renovação silenciosa)
app.post('/api/auth/refresh', async (req, res) => {
    try {
        const refreshToken = refreshTokenFromCookie(req);
        // Sem cookie não há sessão: 401, como token inválido (não é erro do pedido).
        if (!refreshToken) return res.status(401).json({ error: "Sessão não encontrada. Faça login." });

        const stored = await prisma.refreshToken.findUnique({ where: { token: refreshToken } });
        if (!stored) return res.status(401).json({ error: "Refresh token inválido." });
        if (new Date() > stored.expiresAt) {
            await prisma.refreshToken.delete({ where: { id: stored.id } });
            return res.status(401).json({ error: "Refresh token expirado. Faça login novamente." });
        }

        const user = await prisma.user.findUnique({ where: { id: stored.userId } });
        if (!user || !user.isActive) {
            await prisma.refreshToken.delete({ where: { id: stored.id } });
            return res.status(401).json({ error: "Usuário não encontrado ou desativado." });
        }

        // Gera novos tokens (rotação)
        const newAccessToken = jwt.sign({ id: user.id, sessionVersion: user.sessionVersion }, JWT_SECRET, { expiresIn: JWT_EXPIRATION });
        const newRefreshToken = crypto.randomUUID();
        const newExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

        // Invalida o antigo e cria o novo
        await prisma.refreshToken.delete({ where: { id: stored.id } });
        await prisma.refreshToken.create({
            data: { token: newRefreshToken, userId: user.id, expiresAt: newExpiresAt }
        });
        setRefreshCookie(res, newRefreshToken);

        res.json({
            token: newAccessToken,
            name: user.name, id: user.id, role: user.role,
            email: user.email, ra: user.ra,
            isTempPassword: user.isTempPassword
        });
    } catch (error) {
        console.error("Erro no refresh:", error);
        res.status(500).json({ error: "Erro interno na renovação." });
    }
});

// POST /api/auth/logout (Invalida refresh token)
app.post('/api/auth/logout', async (req, res) => {
    try {
        const refreshToken = refreshTokenFromCookie(req);
        if (refreshToken) {
            await prisma.refreshToken.deleteMany({ where: { token: refreshToken } });
        }
        clearRefreshCookie(res);
        res.json({ message: "Logout realizado com sucesso." });
    } catch {
        res.status(500).json({ error: "Erro no logout." });
    }
});

// POST /api/change-password
app.post('/api/change-password', authMiddleware, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        // O ALVO e sempre o dono do token — nunca um id vindo do corpo. Antes a
        // rota era publica e aceitava { userId, newPassword }: qualquer um trocava
        // a senha de qualquer conta (inclusive admin) sem estar logado.
        const userId = req.userId;
        if (!newPassword) return res.status(400).json({ error: "Informe a nova senha." });
        // RF07: a nova senha segue a mesma política do cadastro (RF01) —
        // mínimo de 8 caracteres, com letras e números. Antes só o tamanho
        // era conferido e "abcdefgh" era aceita.
        const erroNovaSenha = validarSenha(newPassword);
        if (erroNovaSenha) return res.status(400).json({ error: erroNovaSenha });

        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) return res.status(404).json({ error: "Usuário não encontrado." });

        // Senha atual e obrigatoria — a unica isencao e a troca forcada de senha
        // temporaria (o usuario acabou de entrar com a senha do e-mail e ainda
        // nao tem uma senha "propria" para reconferir).
        if (user.isTempPassword !== 1) {
            if (!currentPassword) return res.status(400).json({ error: "Informe a senha atual." });
            const valid = await bcrypt.compare(currentPassword, user.password);
            if (!valid) return res.status(401).json({ error: "Senha atual incorreta." });
        }

        const hashedNew = await bcrypt.hash(newPassword, 12); // RNF03
        await prisma.user.update({
            where: { id: userId },
            data: { password: hashedNew, isTempPassword: 0, tempPasswordExpiresAt: null }
        });
        await invalidarSessoesDoUsuario(userId);
        clearRefreshCookie(res);

        // RF07 - trilha de auditoria: o próprio usuário trocou a senha.
        await registrarAuditoria({
            action: 'SENHA_TROCADA',
            actorUserId: userId,
            targetUserId: userId,
            detail: user.isTempPassword === 1 ? 'Troca de senha temporária' : 'Troca de senha pelo usuário',
            ip: ipDaRequisicao(req),
        });

        res.json({ message: "Senha atualizada com sucesso!" });
    } catch (error) {
        console.error("Erro ao trocar senha:", error);
        res.status(500).json({ error: "Erro interno ao trocar senha." });
    }
});

// POST /api/reset-password (RF07)
app.post('/api/reset-password', async (req, res) => {
    try {
        const { email } = req.body;
        // Resposta SEMPRE generica: nao revela se o e-mail existe (evita
        // enumeracao de contas) e NUNCA devolve a senha no corpo — antes
        // qualquer um com um e-mail assumia a conta lendo a resposta.
        const mensagemGenerica = "Se existir uma conta com esse e-mail, enviamos as instruções de recuperação. Em ambiente sem e-mail, procure um administrador.";

        const user = typeof email === 'string' ? await prisma.user.findUnique({ where: { email } }) : null;
        if (user && user.isActive) {
            const tempPassword = gerarSenhaTemporaria();
            // O e-mail sai ANTES de trocar a senha. Antes a senha era trocada
            // primeiro: sem SMTP (ou com falha no envio) a temporária nunca
            // chegava e a senha antiga já não valia — o usuário ficava sem
            // acesso até um administrador gerar outra. Agora, se o e-mail não
            // sai, a senha atual continua valendo.
            const enviado = await enviarEmail(
                user.email,
                'AcademAI - Recuperação de Senha',
                'Use a senha temporária abaixo para entrar no AcademAI.<br>Ela vale por 60 minutos. Ao fazer login, você será solicitado a criar uma nova senha.',
                {
                    variante: 'seguranca',
                    titulo: 'Recuperação de senha',
                    destaque: { rotulo: 'Sua senha temporária', valor: tempPassword },
                    acao: { texto: 'Entrar no AcademAI', url: `${urlDoSistema()}/login` },
                    observacao: 'Não foi você que pediu? Entre com a senha temporária e crie uma nova senha, ou procure o administrador do laboratório.',
                }
            );
            if (enviado) {
                const hashedTemp = await bcrypt.hash(tempPassword, 12); // RNF03
                await prisma.user.update({
                    where: { id: user.id },
                    data: { password: hashedTemp, isTempPassword: 1, tempPasswordExpiresAt: validadeSenhaTemporaria() }
                });
                await invalidarSessoesDoUsuario(user.id);
            }
            await registrarAuditoria({
                action: 'SENHA_RESET',
                targetUserId: user.id,
                detail: enviado
                    ? `Recuperação de senha solicitada para ${email}: senha temporária enviada por e-mail`
                    : `Recuperação de senha solicitada para ${email}: e-mail não enviado (sem SMTP ou falha no envio); senha atual mantida`,
                ip: ipDaRequisicao(req),
            });
        }
        res.json({ message: mensagemGenerica });
    } catch (error) {
        console.error("Erro ao resetar senha:", error);
        res.status(500).json({ error: "Erro interno ao resetar senha." });
    }
});

// POST /api/users/:id/reset-password (RF07 - reset offline pelo administrador)
// Gera uma senha temporaria e a devolve AO ADMIN autenticado, que a repassa ao
// usuario. Registrado em auditoria. E o unico caminho que revela a senha, e so
// para quem tem papel de admin.
app.post('/api/users/:id/reset-password', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const alvoId = parseInt(req.params.id);
        const alvo = await prisma.user.findUnique({ where: { id: alvoId } });
        if (!alvo) return res.status(404).json({ error: "Usuário não encontrado." });

        const tempPassword = gerarSenhaTemporaria();
        const hashedTemp = await bcrypt.hash(tempPassword, 12); // RNF03
        await prisma.user.update({
            where: { id: alvoId },
            data: { password: hashedTemp, isTempPassword: 1, tempPasswordExpiresAt: validadeSenhaTemporaria() }
        });
        await invalidarSessoesDoUsuario(alvoId);
        await registrarAuditoria({
            action: 'SENHA_RESET_ADMIN',
            actorUserId: req.userId,
            targetUserId: alvoId,
            detail: `Reset offline de senha de ${alvo.email}`,
            ip: ipDaRequisicao(req),
        });
        res.json({
            message: `Senha temporária de ${alvo.name} gerada. Ela vale por 60 minutos; repasse ao usuário, que a trocará no próximo login.`,
            tempPassword,
        });
    } catch (error) {
        console.error("Erro no reset de senha pelo admin:", error);
        res.status(500).json({ error: "Erro ao resetar senha." });
    }
});

// --- GESTÃO DE USUÁRIOS (RF04) ---

// Campos de usuário que podem sair da API (nunca hash de senha nem dados de sessão).
const CAMPOS_PUBLICOS_USUARIO = {
    id: true, name: true, email: true, ra: true, role: true, trainings: true, isActive: true, escopoAprovacao: true,
};
const semSegredos = (u) => u && Object.fromEntries(Object.keys(CAMPOS_PUBLICOS_USUARIO).map((k) => [k, u[k]]));

// GET /api/users (RNF05 - protegido)
app.get('/api/users', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const users = await prisma.user.findMany({ select: CAMPOS_PUBLICOS_USUARIO });
        res.json(users);
    } catch {
        res.status(500).json({ error: "Erro ao buscar usuários." });
    }
});

// PUT /api/users/me — o próprio usuário altera o nome e o e-mail, sem depender
// do admin. Perfil, R.A., treinamentos e escopo continuam só com o admin (rota
// abaixo). Fica antes de /api/users/:id para o "me" não cair naquela rota.
app.put('/api/users/me', authMiddleware, async (req, res) => {
    try {
        const { name, email } = req.body;
        const existingUser = await prisma.user.findUnique({ where: { id: req.userId } });
        if (!existingUser || !existingUser.isActive) return res.status(404).json({ error: "Usuário não encontrado." });

        const novoNome = typeof name === 'string' ? name.trim() : '';
        if (!novoNome) return res.status(400).json({ error: "Informe o nome." });
        const novoEmail = typeof email === 'string' ? email.trim() : '';
        if (novoEmail !== existingUser.email) {
            const erroEmail = erroDeEmailParaPapel(novoEmail, existingUser.role);
            if (erroEmail) return res.status(400).json({ error: erroEmail });
        }

        const updatedUser = await prisma.user.update({
            where: { id: existingUser.id },
            data: { name: novoNome, email: novoEmail },
        });
        const mudou = ['name', 'email'].filter((k) => updatedUser[k] !== existingUser[k]);
        if (mudou.length) {
            await registrarAuditoria({
                action: ACOES.USUARIO_ALTERADO,
                actorUserId: req.userId,
                targetUserId: existingUser.id,
                detail: detalhe({ campos: mudou.join(','), origem: 'proprio usuario' }),
                ip: ipDaRequisicao(req),
            });
        }
        await sincronizarContaDeEnvio(); // e-mail do admin = conta de envio
        res.json({ message: "Dados atualizados com sucesso!", user: semSegredos(updatedUser) });
    } catch (error) {
        if (error?.code === 'P2002') return res.status(400).json({ error: "Este e-mail já está cadastrado para outro usuário." });
        res.status(500).json({ error: "Erro ao atualizar seus dados." });
    }
});

// PUT /api/users/:id (RF04 - protegido, permite alterar perfil e escopo do professor)
app.put('/api/users/:id', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        const { name, email, ra, trainings, role, escopoAprovacao } = req.body;
        const existingUser = await prisma.user.findUnique({ where: { id: userId } });
        if (!existingUser) return res.status(404).json({ error: "Usuário não encontrado." });

        // Validações de segurança ao alterar perfil (RN08)
        if (role && role !== existingUser.role) {
            const allowedRoles = ['ALUNO', 'PROFESSOR', 'ADMIN'];
            if (!allowedRoles.includes(role)) {
                return res.status(400).json({ error: "Perfil inválido." });
            }
            // Proteger rebaixamento do último admin ativo (RN05)
            if (existingUser.role === 'ADMIN' && role !== 'ADMIN') {
                const activeAdmins = await prisma.user.count({ where: { role: 'ADMIN', isActive: true } });
                if (activeAdmins <= 1) {
                    return res.status(400).json({ error: "Não é possível alterar o perfil do único administrador ativo." });
                }
            }
        }
        if (email !== undefined && email !== existingUser.email) {
            const erroEmail = erroDeEmailParaPapel(email, role || existingUser.role);
            if (erroEmail) return res.status(400).json({ error: erroEmail });
        }

        const updateData = {
            name: typeof name === 'string' && name.trim() ? name.trim() : existingUser.name,
            email: email ?? existingUser.email,
            ra: ra || null,
            trainings: trainings !== undefined ? trainings : existingUser.trainings
        };
        if (role) updateData.role = role; // RF04 — admin pode alterar perfil do usuário
        // RN02 — escopo de aprovação do professor (lista de modelos; vazio = todos)
        if (escopoAprovacao !== undefined) updateData.escopoAprovacao = gravarEscopo(escopoAprovacao);

        const updatedUser = await prisma.user.update({ where: { id: userId }, data: updateData });
        const mudou = Object.keys(updateData).filter((k) => String(updateData[k] ?? '') !== String(existingUser[k] ?? ''));
        if (mudou.length) {
            await registrarAuditoria({
                action: ACOES.USUARIO_ALTERADO,
                actorUserId: req.userId,
                targetUserId: userId,
                detail: detalhe({ campos: mudou.join(','), perfil: updateData.role, escopo: updateData.escopoAprovacao }),
                ip: ipDaRequisicao(req),
            });
        }
        await sincronizarContaDeEnvio(); // e-mail do admin = conta de envio
        res.json({ message: "Usuário atualizado com sucesso!", user: semSegredos(updatedUser) });
    } catch (error) {
        if (error?.code === 'P2002') return res.status(400).json({ error: "E-mail ou RA já cadastrados para outro usuário." });
        res.status(500).json({ error: "Erro ao atualizar usuário." });
    }
});


// DELETE /api/users/:id (RNF05 - protegido)
// RF17: o histórico de reservas é imutável. Usuário que já reservou não é
// excluído (isso apagaria o histórico); o caminho é anonimizar (RNF28).
app.delete('/api/users/:id', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        const existingUser = await prisma.user.findUnique({ where: { id: userId } });
        if (!existingUser) return res.status(404).json({ error: "Usuário não encontrado." });
        if (existingUser.role === 'ADMIN') return res.status(403).json({ error: "Perfis de administrador não podem ser excluídos." });

        const reservas = await prisma.appointment.count({ where: { userId } });
        if (reservas > 0) {
            return res.status(409).json({
                error: `Este usuário tem ${reservas} reserva(s) no histórico, que é imutável. Use "Anonimizar" para remover os dados pessoais e manter o histórico.`,
                podeAnonimizar: true,
            });
        }

        await prisma.notification.deleteMany({ where: { userId } });
        await prisma.user.delete({ where: { id: userId } });
        await registrarAuditoria({
            action: ACOES.USUARIO_EXCLUIDO, actorUserId: req.userId, targetUserId: userId,
            detail: detalhe({ perfil: existingUser.role }), ip: ipDaRequisicao(req),
        });
        res.json({ message: "Usuário excluído com sucesso!" });
    } catch {
        res.status(500).json({ error: "Erro ao excluir usuário." });
    }
});

// POST /api/users/:id/anonimizar (RNF28 — eliminação de dados pessoais a pedido do titular)
// Troca nome, e-mail e RA por marcadores, desativa a conta, encerra as sessões,
// apaga as notificações e cancela as reservas futuras. O histórico de reservas
// fica, mas sem identificar a pessoa (RF17 + LGPD).
app.post('/api/users/:id/anonimizar', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        const alvo = await prisma.user.findUnique({ where: { id: userId } });
        if (!alvo) return res.status(404).json({ error: "Usuário não encontrado." });
        if (userId === req.userId) return res.status(400).json({ error: "Você não pode anonimizar a própria conta." });
        if (alvo.role === 'ADMIN' && alvo.isActive) {
            const ativos = await prisma.user.count({ where: { role: 'ADMIN', isActive: true } });
            if (ativos <= 1) return res.status(400).json({ error: "Não é possível anonimizar o único administrador ativo." });
        }

        const hoje = hojeISO();
        const senhaAleatoria = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 12);
        const [, canceladas] = await prisma.$transaction([
            prisma.user.update({
                where: { id: userId },
                data: {
                    name: `Usuário anonimizado #${userId}`,
                    email: `anonimizado-${userId}@anonimizado.invalid`,
                    ra: null,
                    trainings: '',
                    escopoAprovacao: '',
                    password: senhaAleatoria,
                    isActive: false,
                    isTempPassword: 0,
                    tempPasswordExpiresAt: null,
                    sessionVersion: { increment: 1 },
                },
            }),
            prisma.appointment.updateMany({
                where: { userId, status: { in: ['PENDENTE', 'APROVADA'] }, date: { gte: hoje } },
                data: { status: 'CANCELADA' },
            }),
            prisma.notification.deleteMany({ where: { userId } }),
            prisma.refreshToken.deleteMany({ where: { userId } }),
        ]);
        await registrarAuditoria({
            action: ACOES.USUARIO_ANONIMIZADO, actorUserId: req.userId, targetUserId: userId,
            detail: detalhe({ reservas_futuras_canceladas: canceladas.count }), ip: ipDaRequisicao(req),
        });
        await sincronizarContaDeEnvio(); // admin anonimizado deixa de ser a conta de envio
        res.json({ message: `Dados pessoais removidos. ${canceladas.count} reserva(s) futura(s) cancelada(s); o histórico foi mantido sem identificação.` });
    } catch (error) {
        console.error("Erro ao anonimizar usuário:", error);
        res.status(500).json({ error: "Erro ao anonimizar usuário." });
    }
});

// GET /api/users/:id/dados (RNF28 — acesso do titular aos próprios dados)
// O próprio usuário ou um administrador baixam, em JSON, os dados pessoais, as
// reservas e as notificações. A exportação fica registrada (RNF30).
app.get('/api/users/:id/dados', authMiddleware, async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        if (isNaN(userId)) return res.status(400).json({ error: "ID inválido" });
        const solicitante = await prisma.user.findUnique({ where: { id: req.userId } });
        if (userId !== req.userId && solicitante?.role !== 'ADMIN') {
            return res.status(403).json({ error: "Você só pode exportar os seus próprios dados." });
        }
        const usuario = await prisma.user.findUnique({ where: { id: userId }, select: CAMPOS_PUBLICOS_USUARIO });
        if (!usuario) return res.status(404).json({ error: "Usuário não encontrado." });
        const [reservas, notificacoes] = await Promise.all([
            prisma.appointment.findMany({
                where: { userId },
                select: { id: true, date: true, time: true, endTime: true, status: true, justification: true, rejectionReason: true, createdAt: true, equipment: { select: { name: true } } },
                orderBy: { id: 'asc' },
            }),
            prisma.notification.findMany({ where: { userId }, select: { type: true, message: true, isRead: true, createdAt: true }, orderBy: { id: 'asc' } }),
        ]);
        await registrarAuditoria({
            action: ACOES.DADOS_EXPORTADOS, actorUserId: req.userId, targetUserId: userId, ip: ipDaRequisicao(req),
        });
        res.setHeader('Content-Disposition', `attachment; filename="academai-dados-usuario-${userId}.json"`);
        res.json({ geradoEm: new Date().toISOString(), usuario, reservas, notificacoes });
    } catch (error) {
        console.error("Erro ao exportar dados:", error);
        res.status(500).json({ error: "Erro ao exportar dados." });
    }
});

// PUT /api/users/:id/toggle-active (RF04 - ativar/desativar)
app.put('/api/users/:id/toggle-active', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (!user) return res.status(404).json({ error: "Usuário não encontrado." });

        // RN05: não permitir desativar o único administrador ativo
        if (user.role === 'ADMIN') {
            const activeAdmins = await prisma.user.count({ where: { role: 'ADMIN', isActive: true } });
            if (activeAdmins <= 1 && user.isActive) {
                return res.status(400).json({ error: "Não é possível desativar o único administrador ativo." });
            }
        }

        const updated = await prisma.user.update({
            where: { id: userId },
            data: { isActive: !user.isActive }
        });
        await registrarAuditoria({
            action: updated.isActive ? ACOES.USUARIO_ATIVADO : ACOES.USUARIO_DESATIVADO,
            actorUserId: req.userId, targetUserId: userId, ip: ipDaRequisicao(req),
        });
        res.json({ message: `Conta ${updated.isActive ? 'ativada' : 'desativada'} com sucesso!`, user: semSegredos(updated) });
    } catch {
        res.status(500).json({ error: "Erro ao alterar status da conta." });
    }
});

// GET /api/users/:id/stats — Estatísticas dinâmicas do perfil (RF17)
app.get('/api/users/:id/stats', authMiddleware, async (req, res) => {
    try {
        const userId = parseInt(req.params.id);
        if (isNaN(userId)) return res.status(400).json({ error: "ID inválido" });

        // RNF30: só o dono ou um ADMIN veem as estatísticas de um usuário, como
        // em GET /api/appointments/:userId. Antes qualquer pessoa logada lia as
        // horas de uso e os treinamentos de qualquer id (IDOR).
        const solicitante = await prisma.user.findUnique({ where: { id: req.userId } });
        if (userId !== req.userId && solicitante?.role !== 'ADMIN') {
            return res.status(403).json({ error: "Você só pode ver as suas próprias estatísticas." });
        }

        // Semestre atual: Jan-Jun ou Jul-Dez
        const now = new Date();
        const semesterStartMonth = now.getMonth() < 6 ? 0 : 6;
        const semesterStart = new Date(now.getFullYear(), semesterStartMonth, 1).toISOString().split('T')[0];
        const semesterEnd = now.toISOString().split('T')[0];

        const semesterAppointments = await prisma.appointment.findMany({
            where: {
                userId,
                date: { gte: semesterStart, lte: semesterEnd },
                status: { in: ['APROVADA', 'CONCLUIDA'] }
            },
            select: { time: true, endTime: true, equipmentId: true }
        });

        // Calcula horas totais somando duração de cada reserva
        let totalMinutes = 0;
        for (const appt of semesterAppointments) {
            if (appt.time && appt.endTime) {
                const [sh, sm] = appt.time.split(':').map(Number);
                const [eh, em] = appt.endTime.split(':').map(Number);
                totalMinutes += Math.max(0, (eh * 60 + em) - (sh * 60 + sm));
            } else {
                totalMinutes += 60; // fallback: assume 1h por reserva sem endTime
            }
        }

        // Conta equipamentos distintos (como "projetos")
        const distinctEquipments = new Set(semesterAppointments.map(a => a.equipmentId));

        // Treinamentos concluídos a partir do campo trainings do usuário
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { trainings: true }
        });

        res.json({
            semesterHours: parseFloat((totalMinutes / 60).toFixed(1)),
            projectCount: distinctEquipments.size,
            completedTrainings: user?.trainings || ''
        });
    } catch (error) {
        console.error('Erro ao buscar estatísticas:', error);
        res.status(500).json({ error: 'Erro interno ao calcular estatísticas.' });
    }
});

// --- EQUIPAMENTOS (RF05) ---

app.get('/api/equipment', async (req, res) => {
    try {
        const equipment = await prisma.equipment.findMany();
        res.json(equipment);
    } catch {
        res.status(500).json({ error: "Erro ao buscar equipamentos." });
    }
});

app.get('/api/equipment/:id', async (req, res) => {
    try {
        const equipment = await prisma.equipment.findUnique({ where: { id: parseInt(req.params.id) } });
        if (!equipment) return res.status(404).json({ error: "Equipamento não encontrado." });
        res.json(equipment);
    } catch {
        res.status(500).json({ error: "Erro interno." });
    }
});

// Nome de uma unidade dentro do modelo: unidade unica fica com o nome do
// modelo; a partir de duas, ganha sufixo numerado ("Bambu Lab 01").
function nomeDaUnidade(modelo, indice, total) {
    if (total === 1) return modelo;
    return `${modelo} ${String(indice + 1).padStart(2, '0')}`;
}

app.post('/api/equipment', authMiddleware, roleMiddleware(['ADMIN']), upload.single('image'), async (req, res) => {
    try {
        const { name, description, status, specs, quantity, requiresTraining } = req.body;
        const imagePath = req.file ? `/uploads/${req.file.filename}` : null;
        const fullDescription = JSON.stringify({
            specs: specs || '', description: description || '',
            requiresTraining: requiresTraining === true || requiresTraining === 'true'
        });
        const newQuantity = parseInt(quantity) || 1;
        // O nome digitado pelo admin JA e o modelo. As unidades derivam dele,
        // entao nao ha nada para adivinhar por regex.
        const modelo = (name || '').trim();
        if (!modelo) return res.status(400).json({ error: "O nome do equipamento é obrigatório." });

        const created = [];
        for (let i = 0; i < newQuantity; i++) {
            const unit = await prisma.equipment.create({
                data: {
                    name: nomeDaUnidade(modelo, i, newQuantity),
                    modelo,
                    description: fullDescription,
                    imagePath,
                    status: status || STATUS.DISPONIVEL
                }
            });
            created.push(unit);
        }
        await registrarAuditoria({
            action: ACOES.EQUIPAMENTO_CRIADO, actorUserId: req.userId,
            detail: detalhe({ modelo, unidades: created.length, status: status || STATUS.DISPONIVEL }), ip: ipDaRequisicao(req),
        });
        res.status(201).json({ message: "Equipamento(s) salvo(s)!", equipment: created });
    } catch (error) {
        console.error("Erro ao criar equipamento:", error);
        res.status(500).json({ error: "Erro interno." });
    }
});

app.put('/api/equipment/:id', authMiddleware, roleMiddleware(['ADMIN']), upload.single('image'), async (req, res) => {
    try {
        const equipmentId = parseInt(req.params.id);
        const { name, description, status, specs, quantity, requiresTraining } = req.body;
        const target = await prisma.equipment.findUnique({ where: { id: equipmentId } });
        if (!target) return res.status(404).json({ error: "Equipamento não encontrado." });

        // O grupo vem do campo 'modelo', nao de adivinhacao sobre o nome. Isso
        // importa aqui em especial: mais abaixo esta rota apaga unidades, e
        // antes ela decidia quais apagar por casamento de regex.
        const groupItems = await prisma.equipment.findMany({
            where: { modelo: target.modelo },
            orderBy: { id: 'asc' }
        });

        const fullDescription = JSON.stringify({
            specs: specs || '', description: description || '',
            requiresTraining: requiresTraining === true || requiresTraining === 'true'
        });
        let newImagePath = target.imagePath;
        if (req.file) newImagePath = `/uploads/${req.file.filename}`;
        const newQuantity = parseInt(quantity) || groupItems.length || 1;
        // Renomear o grupo e renomear o modelo: as unidades derivam dele.
        const novoModelo = name ? name.trim() : target.modelo;

        if (newQuantity >= groupItems.length) {
            for (let i = 0; i < groupItems.length; i++) {
                await prisma.equipment.update({
                    where: { id: groupItems[i].id },
                    data: { name: nomeDaUnidade(novoModelo, i, newQuantity), modelo: novoModelo, description: fullDescription, status: status || groupItems[i].status, imagePath: newImagePath }
                });
            }
            for (let i = groupItems.length; i < newQuantity; i++) {
                await prisma.equipment.create({
                    data: { name: nomeDaUnidade(novoModelo, i, newQuantity), modelo: novoModelo, description: fullDescription, status: status || STATUS.DISPONIVEL, imagePath: newImagePath }
                });
            }
        } else {
            // RF05/RN06/RF17 - unidades com reservas (ativas ou no histórico) não são
            // removidas: apagar a unidade apagaria o histórico. Use o status Manutenção.
            const idsToDelete = groupItems.slice(newQuantity).map(item => item.id);
            const reservasDasUnidades = await prisma.appointment.count({
                where: { equipmentId: { in: idsToDelete } }
            });
            if (reservasDasUnidades > 0) {
                return res.status(400).json({ error: `Não é possível reduzir a quantidade: as unidades que seriam removidas têm ${reservasDasUnidades} reserva(s) no histórico. Para tirá-las de uso, altere o status para Manutenção.` });
            }

            for (let i = 0; i < newQuantity; i++) {
                await prisma.equipment.update({
                    where: { id: groupItems[i].id },
                    data: { name: nomeDaUnidade(novoModelo, i, newQuantity), modelo: novoModelo, description: fullDescription, status: status || groupItems[i].status, imagePath: newImagePath }
                });
            }
            await prisma.equipment.deleteMany({ where: { id: { in: idsToDelete } } });
        }
        await registrarAuditoria({
            action: ACOES.EQUIPAMENTO_ALTERADO, actorUserId: req.userId,
            detail: detalhe({ modelo: novoModelo, unidades: newQuantity, status: status || target.status }), ip: ipDaRequisicao(req),
        });
        res.json({ message: "Equipamento atualizado com sucesso!" });
    } catch (error) {
        console.error("Erro ao atualizar equipamento:", error);
        res.status(500).json({ error: "Erro interno no servidor." });
    }
});

app.delete('/api/equipment/:id', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const equipmentId = parseInt(req.params.id);
        const target = await prisma.equipment.findUnique({ where: { id: equipmentId } });
        if (!target) return res.status(404).json({ error: "Equipamento não encontrado." });
        
        // RF05/RN06: com reservas ativas a exclusão é bloqueada; RF17: com reservas
        // no histórico também, porque excluir o recurso apagaria esse histórico.
        // Nos dois casos o caminho é desativar o recurso (status Manutenção).
        const activeReservations = await prisma.appointment.count({
            where: { equipmentId, status: { in: ['PENDENTE', 'APROVADA'] } }
        });
        if (activeReservations > 0) {
            return res.status(400).json({ error: `Não é possível excluir. Existem ${activeReservations} reserva(s) ativa(s) para este equipamento. Para tirá-lo de uso, altere o status para Manutenção.` });
        }
        const historico = await prisma.appointment.count({ where: { equipmentId } });
        if (historico > 0) {
            return res.status(400).json({ error: `Não é possível excluir: o equipamento tem ${historico} reserva(s) no histórico, que é imutável. Para tirá-lo de uso, altere o status para Manutenção.` });
        }

        await prisma.equipment.delete({ where: { id: equipmentId } });
        await registrarAuditoria({
            action: ACOES.EQUIPAMENTO_EXCLUIDO, actorUserId: req.userId,
            detail: detalhe({ equipamento: target.name }), ip: ipDaRequisicao(req),
        });

        res.json({ message: "Equipamento excluído com sucesso!" });
    } catch (error) {
        console.error("Erro ao excluir equipamento:", error);
        res.status(500).json({ error: "Erro interno no servidor." });
    }
});

// --- RESERVAS / AGENDAMENTOS (RF08-RF16) ---

// POST /api/schedule (RF08, RF11, RF16 - com auto-aprovação e verificação de conflito)
app.post('/api/schedule', authMiddleware, async (req, res) => {
    try {
        const { equipmentId, date, time, endTime, justification } = req.body;
        const userId = req.userId;
        if (!userId) return res.status(401).json({ error: "Usuário não autenticado." });
        if (!equipmentId || !date || !time) {
            return res.status(400).json({ error: "Equipamento, data e horário são obrigatórios." });
        }
        if (!dataValida(date)) return res.status(400).json({ error: "Data inválida. Use o formato AAAA-MM-DD." });
        // RF08: a finalidade é obrigatória (o formulário já exigia; a API não).
        if (typeof justification !== 'string' || !justification.trim()) {
            return res.status(400).json({ error: "Informe a finalidade do uso." });
        }

        const eqId = parseInt(equipmentId);
        const uId = parseInt(userId);

        const equipment = await prisma.equipment.findUnique({ where: { id: eqId } });
        if (!equipment) return res.status(404).json({ error: "Equipamento não encontrado." });
        if (ehManutencao(equipment.status)) {
            return res.status(403).json({ error: "Este equipamento está bloqueado para uso no momento e não aceita reservas." });
        }

        const blockedDate = await buscarBloqueioQueImpede(prisma, date, eqId);
        if (blockedDate) {
            return res.status(403).json({ error: `A data selecionada está bloqueada. Motivo: ${motivoDoBloqueio(blockedDate)}` });
        }

        // Sem hora de término não existe reserva com duração: a tela mostrava
        // "16:00 às 16:00" e o teste de conflito não tinha intervalo para comparar.
        if (!horarioValido(time) || !horarioValido(endTime)) {
            return res.status(400).json({ error: "Horário de início e de término devem estar no formato HH:MM." });
        }
        if (paraMinutos(endTime) <= paraMinutos(time)) {
            return res.status(400).json({ error: "O horário de término deve ser posterior ao de início." });
        }
        if (paraMinutos(time) < paraMinutos(HORA_ABERTURA) || paraMinutos(endTime) > paraMinutos(HORA_FECHAMENTO)) {
            return res.status(400).json({ error: `As reservas só podem ocorrer entre ${HORA_ABERTURA} e ${HORA_FECHAMENTO}.` });
        }

        // RF08/RN04 - Antecedência mínima (barra o passado) e duração mín/máx.
        const regras = validarRegrasTemporais(date, time, endTime);
        if (!regras.ok) {
            return res.status(400).json({ error: regras.erro });
        }

        const user = await prisma.user.findUnique({ where: { id: uId } });
        if (!user) return res.status(401).json({ error: "Usuário não autenticado." });

        // RF16/RN03 + RF08: conflito, limite de reservas ativas e gravação numa
        // transação, sob trava (reservas.js) — o mesmo caminho do chat.
        // RF11: PROFESSOR e ADMIN são aprovados automaticamente; ALUNO fica PENDENTE.
        // RF12/RF13: notificações (tela + e-mail) e auditoria saem de lá.
        const gravada = await gravarReserva(prisma, {
            usuario: user, equipamento: equipment, date, time, endTime, justification, origem: 'formulario',
        });
        if (!gravada.ok && gravada.codigo === 'CONFLITO') {
            // RN07: horários livres calculados pelo backend.
            const alternativas = await horariosAlternativos(prisma, { equipmentId: eqId, date, time, endTime });
            const sugestao = alternativas.length ? ` Horários livres com a mesma duração: ${textoAlternativas(alternativas)}.` : '';
            return res.status(409).json({
                error: `Conflito de horário! Já existe uma reserva para este equipamento neste período.${sugestao}`,
                alternativas,
            });
        }
        if (!gravada.ok) {
            return res.status(409).json({
                error: `Você atingiu o limite de ${gravada.detalhe} reservas ativas. Cancele ou aguarde a conclusão de uma antes de solicitar outra.`,
            });
        }
        const newAppointment = gravada.reserva;
        const msg = newAppointment.status === 'APROVADA'
            ? "Reserva aprovada automaticamente!"
            : "Reserva solicitada com sucesso! Aguarde aprovação.";
        res.status(201).json({ message: msg, appointment: newAppointment });
    } catch (error) {
        console.error("❌ Erro ao criar agendamento:", error);
        res.status(500).json({ error: "Erro interno ao agendar." });
    }
});

// GET /api/appointments/equipment/:equipmentId (Busca reservas ocupadas do equipamento)
app.get('/api/appointments/equipment/:equipmentId', async (req, res) => {
    try {
        const equipmentId = parseInt(req.params.equipmentId);
        const appointments = await prisma.appointment.findMany({
            where: { 
                equipmentId,
                status: { in: ['PENDENTE', 'APROVADA'] }
            },
            select: { date: true, time: true, endTime: true, status: true }
        });
        res.json(appointments);
    } catch (error) {
        console.error("❌ Erro ao buscar reservas do equipamento:", error);
        res.status(500).json({ error: "Erro interno." });
    }
});

// GET /api/appointments/pending (professor e admin veem pendentes)
app.get('/api/appointments/pending', authMiddleware, roleMiddleware(['ADMIN', 'PROFESSOR']), async (req, res) => {
    try {
        const pendingAppointments = await prisma.appointment.findMany({
            where: { status: "PENDENTE" },
            include: {
                user: { select: { name: true, ra: true, email: true, role: true } },
                equipment: { select: { name: true, modelo: true } }
            },
            orderBy: { createdAt: 'desc' }
        });
        // RN02: o professor só vê o que pode avaliar (reservas de estudantes, no seu escopo).
        const avaliador = await prisma.user.findUnique({ where: { id: req.userId } });
        res.json(pendingAppointments.filter((a) =>
            podeAvaliar(avaliador, { papelSolicitante: a.user.role, modelo: a.equipment.modelo })));
    } catch (error) {
        console.error("❌ Erro ao buscar pendentes:", error);
        res.status(500).json({ error: "Erro interno." });
    }
});

// PUT /api/appointments/:id/status (RF14 - com justificativa de rejeição + RN02)
app.put('/api/appointments/:id/status', authMiddleware, roleMiddleware(['ADMIN', 'PROFESSOR']), async (req, res) => {
    try {
        const { status, rejectionReason } = req.body;
        const appointmentId = parseInt(req.params.id);

        // RF09/RF14: a decisão do avaliador só pode ser APROVADA ou REJEITADA.
        // Antes qualquer texto era gravado como status (ex.: "QUALQUER"), o que
        // tirava a reserva do enum e a fazia sumir de pendentes e de conflitos.
        if (!DECISOES_DE_AVALIACAO.includes(status)) {
            return res.status(400).json({ error: "Status inválido. Use APROVADA ou REJEITADA." });
        }

        // RF14 — justificativa OBRIGATORIA para rejeicao, opcional para aprovacao.
        // Antes o motivo era guardado so "se viesse"; uma rejeicao sem motivo
        // passava direto e o aluno nao sabia o porque.
        const motivoRejeicao = typeof rejectionReason === 'string' ? rejectionReason.trim() : '';
        if (status === 'REJEITADA' && !motivoRejeicao) {
            return res.status(400).json({ error: "Informe a justificativa da rejeição." });
        }

        const appointment = await prisma.appointment.findUnique({
            where: { id: appointmentId },
            include: { user: { select: { role: true } }, equipment: { select: { name: true, modelo: true } } }
        });
        if (!appointment) return res.status(404).json({ error: "Reserva não encontrada." });
        if (appointment.status !== 'PENDENTE') {
            return res.status(400).json({ error: "Esta reserva já foi processada." });
        }

        // RN02 - Professor só aprova reservas de ALUNOS, dentro do escopo definido pelo administrador
        if (req.userRole === 'PROFESSOR') {
            const avaliador = await prisma.user.findUnique({ where: { id: req.userId } });
            if (appointment.user.role !== 'ALUNO') {
                return res.status(403).json({ error: "Professores só podem aprovar ou rejeitar reservas de estudantes." });
            }
            if (!podeAvaliar(avaliador, { papelSolicitante: 'ALUNO', modelo: appointment.equipment?.modelo })) {
                return res.status(403).json({ error: "Este equipamento está fora do seu escopo de aprovação." });
            }
        }

        // Aprovar so e permitido se o dia continuar livre. O bloqueio e checado
        // na criacao, mas a reserva fica pendente por um tempo: se o dia for
        // bloqueado no meio (feriado decretado, manutencao programada), aprovar
        // sem reconferir confirmaria uma reserva num dia fechado.
        // Rejeitar segue permitido — a data bloqueada e ate um motivo para isso.
        if (status === 'APROVADA') {
            const diaBloqueado = await buscarBloqueioQueImpede(prisma, appointment.date, appointment.equipmentId);
            if (diaBloqueado) {
                return res.status(409).json({
                    error: `Não é possível aprovar: a data ${appointment.date} foi bloqueada depois do pedido. Motivo: ${motivoDoBloqueio(diaBloqueado)}. Rejeite a reserva ou remova o bloqueio.`
                });
            }

            const equipamento = await prisma.equipment.findUnique({ where: { id: appointment.equipmentId } });
            if (equipamento && ehManutencao(equipamento.status)) {
                return res.status(409).json({
                    error: `Não é possível aprovar: ${equipamento.name} entrou em manutenção depois do pedido. Rejeite a reserva ou libere o equipamento.`
                });
            }
        }

        const updateData = {
            status,
            approvedById: req.userId
        };
        if (status === 'REJEITADA') {
            updateData.rejectionReason = motivoRejeicao;
        }

        // RN02: a decisão só vale se a reserva ainda estiver PENDENTE no momento da
        // gravação — dois avaliadores ao mesmo tempo não sobrescrevem um ao outro.
        const gravou = await prisma.appointment.updateMany({
            where: { id: appointmentId, status: 'PENDENTE' },
            data: updateData
        });
        if (gravou.count === 0) {
            return res.status(400).json({ error: "Esta reserva já foi processada." });
        }
        const updated = await prisma.appointment.findUnique({ where: { id: appointmentId } });
        await registrarAuditoria({
            action: status === 'APROVADA' ? ACOES.RESERVA_APROVADA : ACOES.RESERVA_REJEITADA,
            actorUserId: req.userId,
            targetUserId: appointment.userId,
            detail: detalhe({ reserva: appointmentId, equipamento: appointment.equipment?.name, data: appointment.date, inicio: appointment.time, motivo: motivoRejeicao }),
            ip: ipDaRequisicao(req),
        });

        // RF12 - Notificar o solicitante
        // `detalhes` só monta o quadro do e-mail; o texto é o mesmo da notificação em tela.
        const detalhesEmail = {
            detalhes: detalhesDaReserva({
                equipamento: appointment.equipment?.name, data: appointment.date, inicio: appointment.time,
                fim: appointment.endTime, motivo: status === 'REJEITADA' ? motivoRejeicao : '',
            }),
        };
        if (status === 'APROVADA') {
            await createNotification(appointment.userId, 'RESERVA_APROVADA',
                `Sua reserva de ${appointment.equipment?.name ?? 'equipamento'} para ${appointment.date} às ${appointment.time} foi aprovada!`, appointmentId, detalhesEmail);
        } else if (status === 'REJEITADA') {
            const reason = motivoRejeicao ? ` Motivo: ${motivoRejeicao}` : '';
            await createNotification(appointment.userId, 'RESERVA_REJEITADA',
                `Sua reserva de ${appointment.equipment?.name ?? 'equipamento'} para ${appointment.date} às ${appointment.time} foi rejeitada.${reason}`, appointmentId, detalhesEmail);
        }

        res.json({ message: `Reserva ${status.toLowerCase()}!`, appointment: updated });
    } catch (error) {
        console.error("❌ Erro ao atualizar status:", error);
        res.status(500).json({ error: "Erro interno ao atualizar reserva." });
    }
});

// NOTA: GET /api/appointments/overview está definida mais abaixo com implementação completa (semana segunda-domingo)


// GET /api/appointments/all-history (Histórico Global - ADMIN)
app.get('/api/appointments/all-history', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        await concluirReservasVencidas(); // RF09
        const appointments = await prisma.appointment.findMany({
            include: { user: { select: { name: true, role: true } }, equipment: { select: { name: true } } },
            orderBy: { id: 'desc' }
        });
        
        const formatted = appointments.map(appt => ({
            id: appt.id, 
            equipment: appt.equipment.name,
            date: appt.date, 
            startTime: appt.time, 
            endTime: appt.endTime,
            status: appt.status, 
            justification: appt.justification,
            rejectionReason: appt.rejectionReason,
            user: appt.user.name,
            userRole: appt.user.role
        }));
        
        res.json(formatted);
    } catch (error) {
        console.error("❌ Erro ao buscar histórico global:", error);
        res.status(500).json({ error: "Erro interno." });
    }
});

// GET /api/appointments/:userId (RNF05 - protegido)
// ATENCAO: rotas literais de /api/appointments precisam vir ANTES da rota
// parametrica :userId abaixo. O Express casa na ordem de declaracao, entao
// com :userId antes a palavra 'overview' era lida como id de usuario,
// parseInt dava NaN e a resposta era 400.
app.get('/api/appointments/overview', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        await concluirReservasVencidas(); // RF09
        const today = new Date();
        const todayStr = today.toISOString().split('T')[0];

        // Calcula início e fim da semana (segunda a domingo)
        const dayOfWeek = today.getDay();
        const monday = new Date(today);
        monday.setDate(today.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
        const sunday = new Date(monday);
        sunday.setDate(monday.getDate() + 6);
        const mondayStr = monday.toISOString().split('T')[0];
        const sundayStr = sunday.toISOString().split('T')[0];

        // Reservas do dia
        const todayAppointments = await prisma.appointment.findMany({
            where: { date: todayStr },
            include: {
                user: { select: { name: true, role: true } },
                equipment: { select: { name: true } }
            },
            orderBy: { time: 'asc' }
        });

        // Reservas da semana
        const weekAppointments = await prisma.appointment.findMany({
            where: { date: { gte: mondayStr, lte: sundayStr } },
            include: {
                user: { select: { name: true, role: true } },
                equipment: { select: { name: true } }
            },
            orderBy: [{ date: 'asc' }, { time: 'asc' }]
        });

        // Pendentes
        const pendingCount = await prisma.appointment.count({
            where: { status: 'PENDENTE' }
        });

        res.json({
            today: todayStr,
            weekStart: mondayStr,
            weekEnd: sundayStr,
            todayAppointments,
            weekAppointments,
            pendingCount
        });
    } catch (error) {
        console.error("❌ Erro no overview:", error);
        res.status(500).json({ error: "Erro ao carregar visão geral." });
    }
});

app.get('/api/appointments/calendar', authMiddleware, roleMiddleware(['ADMIN', 'PROFESSOR']), async (req, res) => {
    try {
        await concluirReservasVencidas(); // RF09
        const { start, end } = req.query;
        const where = {};
        if (start && end) {
            where.date = { gte: start, lte: end };
        }

        const appointments = await prisma.appointment.findMany({
            where,
            include: {
                user: { select: { name: true, role: true, email: true } },
                equipment: { select: { name: true } }
            },
            orderBy: [{ date: 'asc' }, { time: 'asc' }]
        });
        res.json(appointments);
    } catch (error) {
        console.error("❌ Erro no calendário:", error);
        res.status(500).json({ error: "Erro ao carregar calendário." });
    }
});

app.get('/api/appointments/:userId', authMiddleware, async (req, res) => {
    try {
        const userId = parseInt(req.params.userId);
        if (isNaN(userId)) return res.status(400).json({ error: "ID inválido" });

        // So o dono ou um ADMIN veem as reservas de um usuario. Antes, qualquer
        // pessoa logada lia as reservas de qualquer id (IDOR).
        const solicitante = await prisma.user.findUnique({ where: { id: req.userId } });
        if (userId !== req.userId && solicitante?.role !== 'ADMIN') {
            return res.status(403).json({ error: "Você só pode ver as suas próprias reservas." });
        }

        await concluirReservasVencidas(); // RF09
        const appointments = await prisma.appointment.findMany({
            where: { userId },
            include: { equipment: { select: { name: true } } },
            orderBy: { id: 'desc' }
        });

        const formatted = appointments.map(appt => ({
            id: appt.id, equipment: appt.equipment.name,
            date: appt.date, startTime: appt.time, endTime: appt.endTime,
            status: appt.status, justification: appt.justification,
            rejectionReason: appt.rejectionReason
        }));
        res.json(formatted);
    } catch (error) {
        console.error("❌ Erro ao buscar reservas:", error);
        res.status(500).json({ error: "Erro interno." });
    }
});

// PUT /api/appointments/:id/cancel (RF15/RN04 - cancelar reserva com antecedência mínima)
app.put('/api/appointments/:id/cancel', authMiddleware, async (req, res) => {
    try {
        const appointmentId = parseInt(req.params.id);
        const userId = req.userId;
        if (!userId) return res.status(401).json({ error: "Não autenticado." });

        const appointment = await prisma.appointment.findUnique({ where: { id: appointmentId } });
        if (!appointment) return res.status(404).json({ error: "Reserva não encontrada." });
        if (appointment.userId !== userId) {
            return res.status(403).json({ error: "Você só pode cancelar suas próprias reservas." });
        }
        if (!['PENDENTE', 'APROVADA'].includes(appointment.status)) {
            return res.status(400).json({ error: "Apenas reservas pendentes ou aprovadas podem ser canceladas." });
        }

        // RF15/RN04 — antecedência mínima de REGRAS_RESERVA (admin isento)
        const requester = await prisma.user.findUnique({ where: { id: userId } });
        const cancelamento = podeCancelar(appointment, requester?.role);
        if (!cancelamento.ok) {
            return res.status(400).json({ error: cancelamento.erro });
        }

        const updated = await prisma.appointment.update({
            where: { id: appointmentId },
            data: { status: 'CANCELADA' }
        });

        await registrarAuditoria({
            action: ACOES.RESERVA_CANCELADA,
            actorUserId: userId,
            targetUserId: userId,
            detail: detalhe({ reserva: appointmentId, data: appointment.date, inicio: appointment.time, status_anterior: appointment.status }),
            ip: ipDaRequisicao(req),
        });

        // Notifica administradores e os professores do escopo sobre o cancelamento
        const equipamento = await prisma.equipment.findUnique({ where: { id: appointment.equipmentId } });
        await notificarAvaliadores(prisma, {
            papelSolicitante: requester?.role,
            modelo: equipamento?.modelo,
            tipo: 'RESERVA_CANCELADA',
            mensagem: `${requester?.name || 'Usuário'} cancelou a reserva de ${equipamento?.name ?? 'equipamento'} para ${appointment.date} às ${appointment.time}.`,
            relatedId: appointmentId,
            detalhes: detalhesDaReserva({
                solicitante: requester?.name, equipamento: equipamento?.name, data: appointment.date,
                inicio: appointment.time, fim: appointment.endTime,
            }),
        });

        res.json({ message: "Reserva cancelada com sucesso!", appointment: updated });
    } catch (error) {
        console.error("Erro ao cancelar reserva:", error);
        res.status(500).json({ error: "Erro interno." });
    }
});


// --- NOTIFICAÇÕES (RF12/RF13) ---

// GET /api/notifications/:userId (RNF05 - protegido)
app.get('/api/notifications/:userId', authMiddleware, async (req, res) => {
    try {
        const userId = parseInt(req.params.userId);
        // Notificacao e pessoal: so o dono le a sua. Antes vazava para qualquer
        // logado — inclusive mensagens com nome e horario de outras pessoas.
        if (userId !== req.userId) {
            return res.status(403).json({ error: "Acesso negado." });
        }
        const notifications = await prisma.notification.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
            take: 50
        });
        const unreadCount = await prisma.notification.count({
            where: { userId, isRead: false }
        });
        res.json({ notifications, unreadCount });
    } catch {
        res.status(500).json({ error: "Erro ao buscar notificações." });
    }
});

// PUT /api/notifications/:id/read (RNF05 - protegido)
app.put('/api/notifications/:id/read', authMiddleware, async (req, res) => {
    try {
        // Marcar como lida so vale para uma notificacao do proprio usuario.
        const notif = await prisma.notification.findUnique({ where: { id: parseInt(req.params.id) } });
        if (!notif) return res.status(404).json({ error: "Notificação não encontrada." });
        if (notif.userId !== req.userId) return res.status(403).json({ error: "Acesso negado." });

        await prisma.notification.update({
            where: { id: notif.id },
            data: { isRead: true }
        });
        res.json({ message: "Notificação marcada como lida." });
    } catch {
        res.status(500).json({ error: "Erro ao marcar notificação." });
    }
});

// PUT /api/notifications/read-all/:userId (RNF05 - protegido)
app.put('/api/notifications/read-all/:userId', authMiddleware, async (req, res) => {
    try {
        // So o dono marca as proprias como lidas.
        if (parseInt(req.params.userId) !== req.userId) {
            return res.status(403).json({ error: "Acesso negado." });
        }
        await prisma.notification.updateMany({
            where: { userId: req.userId, isRead: false },
            data: { isRead: true }
        });
        res.json({ message: "Todas as notificações marcadas como lidas." });
    } catch {
        res.status(500).json({ error: "Erro ao marcar notificações." });
    }
});

// --- TREINAMENTO IA (ADMIN, RNF05 - protegido) ---
// Upload próprio para documentos: só aceita os formatos do acervo e guarda o
// original em uploads/ apenas até o fim da conversão.
const uploadDocumento = multer({
    storage,
    limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB (Seção 1.6.1)
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        if (FORMATOS_ACEITOS.includes(ext)) return cb(null, true);
        req.formatoRecusado = ext || '(sem extensão)';
        cb(null, false);
    }
});

// Registra a ingestão na trilha de auditoria (aba de logs, RF30).
function logIngestao(req, ok, arquivo, info) {
    const partes = [`arquivo=${arquivo}`, ...Object.entries(info)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}=${v}`)];
    return registrarAuditoria({
        action: ok ? 'INGESTAO_OK' : 'INGESTAO_FALHA',
        actorUserId: req.userId || null,
        detail: partes.join('; ').slice(0, 1000),
        ip: ipDaRequisicao(req),
    });
}

function apagarSeExiste(caminho) {
    try {
        if (caminho && fs.existsSync(caminho)) fs.unlinkSync(caminho);
    } catch (e) {
        console.warn(`⚠️ Não consegui apagar ${caminho}:`, e.message);
    }
}

// Recebe o arquivo tratando os erros do multer (ex.: arquivo > 50 MB), que
// antes caíam no handler padrão do Express e voltavam como HTML 500.
function receberDocumento(req, res, next) {
    uploadDocumento.single('file')(req, res, async (erro) => {
        if (!erro) return next();
        const motivo = erro.code === 'LIMIT_FILE_SIZE' ? 'Arquivo maior que 50 MB.' : `Upload inválido: ${erro.message}`;
        await logIngestao(req, false, '(não recebido)', { motivo });
        res.status(erro.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: motivo });
    });
}

app.post('/api/train', authMiddleware, roleMiddleware(['ADMIN']), receberDocumento, async (req, res) => {
    if (req.formatoRecusado) {
        await logIngestao(req, false, '(não recebido)', { formato: req.formatoRecusado, motivo: 'formato não aceito' });
        return res.status(400).json({ error: `Formato ${req.formatoRecusado} não aceito. Envie PDF, DOCX, MD ou TXT.` });
    }
    if (!req.file) return res.status(400).json({ error: "Nenhum arquivo enviado." });

    // multer entrega o nome em latin1; converte para não estragar acentos ("Manual_Impressão.pdf").
    const convertido = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const original = convertido.includes('\uFFFD') ? req.file.originalname : convertido;
    const inputPath = req.file.path;
    // RN12: nível de acesso escolhido no envio (padrão: todos).
    const acesso = normalizarAcesso(req.body?.acesso);
    const hashArquivo = crypto.createHash('sha256').update(fs.readFileSync(inputPath)).digest('hex');
    const ext = path.extname(original).toLowerCase();
    const formato = ext.slice(1).toUpperCase();
    // PDF/DOCX viram "<nome>.pdf.md"; MD/TXT são guardados como vieram.
    const nomeFinal = FORMATOS_DOCLING.includes(ext) ? `${req.file.filename}.md` : req.file.filename;
    const outputPath = path.join(DOCUMENTS_PATH, nomeFinal);
    const inicio = Date.now();
    let conversao = {};

    // RN14: documento com falha não é indexado e não fica nem em uploads/ nem em documents/.
    const recusar = async (status, motivo) => {
        apagarSeExiste(outputPath);
        await logIngestao(req, false, original, { formato, motivo, tempo_docling_s: conversao.tempo_s });
        return res.status(status).json({ error: `Documento recusado: ${motivo}` });
    };

    try {
        if (!fs.existsSync(DOCUMENTS_PATH)) fs.mkdirSync(DOCUMENTS_PATH, { recursive: true });

        if (FORMATOS_DOCLING.includes(ext)) {
            console.log(`\n🔄 Iniciando conversão: ${original} -> Markdown`);
            conversao = await converterComDocling(inputPath, outputPath);
            if (conversao.status !== 'SUCESSO') {
                console.warn(`❌ Docling recusou ${original}: ${conversao.motivo}`);
                return await recusar(422, conversao.motivo || 'falha na conversão.');
            }
            console.log(`✅ Conversão concluída pelo Docling em ${conversao.tempo_s}s.`);
        } else {
            const texto = fs.readFileSync(inputPath, 'utf-8');
            if (caracteresUteis(texto) < MIN_CARACTERES_UTEIS) {
                return await recusar(422, 'nenhum texto aproveitável no arquivo.');
            }
            fs.writeFileSync(outputPath, texto, 'utf-8');
        }

        // Indexa só o arquivo novo, somando ao que já está em memória.
        const novos = await indexarDocumento(nomeFinal);
        if (novos === 0) {
            return await recusar(422, 'nenhum fragmento pôde ser indexado.');
        }

        // RN11: enviar um documento com o mesmo nome substitui o anterior — nova
        // versão indexada e fragmentos da versão antiga retirados do índice.
        const meta = lerAcervo();
        let anterior = versaoVigente(meta, original);
        if (!anterior && original !== nomeFinal && caminhoSeguroDoDocumento(original) && fs.existsSync(path.join(DOCUMENTS_PATH, original))) {
            anterior = [original, { original, versao: 1 }]; // documento da base inicial, sem metadados
        }
        const versao = anterior ? (anterior[1].versao || 1) + 1 : 1;
        if (anterior) {
            const [nomeAntigo] = anterior;
            const alvoAntigo = caminhoSeguroDoDocumento(nomeAntigo);
            if (alvoAntigo) apagarSeExiste(alvoAntigo.caminho);
            const sourceAntigo = sourceDoArquivo(nomeAntigo);
            knowledgeBase = knowledgeBase.filter((b) => b.source !== sourceAntigo);
            vectorStore = vectorStore.filter((v) => v.source !== sourceAntigo);
            delete meta[nomeAntigo];
            salvarCache();
            await registrarAuditoria({
                action: ACOES.DOCUMENTO_SUBSTITUIDO, actorUserId: req.userId,
                detail: detalhe({ documento: original, versao_anterior: versao - 1, versao_nova: versao, arquivo_antigo: nomeAntigo, arquivo_novo: nomeFinal }),
                ip: ipDaRequisicao(req),
            });
        }
        meta[nomeFinal] = {
            original, versao, acesso, hash: hashArquivo, enviadoPor: req.userId, enviadoEm: new Date().toISOString(),
        };
        salvarAcervo(meta);

        await logIngestao(req, true, original, {
            salvo_como: nomeFinal,
            versao,
            acesso,
            formato,
            paginas: conversao.paginas,
            tabelas: conversao.tabelas,
            imagens: conversao.imagens,
            ocr: conversao.ocr,
            hash: conversao.hash,
            fragmentos: novos,
            tempo_docling_s: conversao.tempo_s,
            tempo_total_s: ((Date.now() - inicio) / 1000).toFixed(2),
        });
        res.json({
            message: versao > 1 ? `Documento atualizado para a versão ${versao}.` : "IA Treinada com sucesso!",
            file: nomeFinal,
            versao,
            acesso,
            blocosIndexados: novos,
            totalVetores: vectorStore.length
        });
    } catch (error) {
        console.error("❌ Erro no treinamento:", error);
        apagarSeExiste(outputPath);
        await logIngestao(req, false, original, { formato, motivo: error.message });
        res.status(500).json({ error: "Falha ao processar documento." });
    } finally {
        // O original só serve para a conversão; não fica guardado.
        apagarSeExiste(inputPath);
    }
});

// Lista o que a IA ja leu. Ate aqui a tela de treinamento era uma via de mao
// unica: subia-se um arquivo e nunca mais se sabia o que estava indexado.
app.get('/api/train/documents', authMiddleware, roleMiddleware(['ADMIN']), (req, res) => {
    try {
        if (!fs.existsSync(DOCUMENTS_PATH)) {
            return res.json({ documentos: [], totalVetores: 0 });
        }

        // Quantos blocos cada arquivo gerou, contados pela origem dos blocos.
        const blocosPorArquivo = {};
        for (const bloco of knowledgeBase) {
            const nome = nomeDoSource(bloco.source);
            blocosPorArquivo[nome] = (blocosPorArquivo[nome] || 0) + 1;
        }

        const meta = lerAcervo();
        const documentos = fs.readdirSync(DOCUMENTS_PATH)
            .filter(nome => {
                const alvo = caminhoSeguroDoDocumento(nome);
                return alvo && fs.statSync(alvo.caminho).isFile();
            })
            .map(nome => {
                const info = fs.statSync(path.join(DOCUMENTS_PATH, nome));
                return {
                    nome,
                    original: rotuloDoArquivo(meta, nome),
                    versao: meta[nome]?.versao ?? 1,
                    acesso: acessoDoArquivo(meta, nome),
                    tamanho: info.size,
                    modificadoEm: info.mtime,
                    blocos: blocosPorArquivo[nome] || 0
                };
            })
            .sort((a, b) => a.original.localeCompare(b.original));

        res.json({ documentos, totalVetores: vectorStore.length, niveisAcesso: NIVEIS_ACESSO.map((n) => ({ valor: n, rotulo: ROTULOS_ACESSO[n] })) });
    } catch (error) {
        console.error('❌ Erro ao listar documentos:', error);
        res.status(500).json({ error: 'Erro ao listar documentos.' });
    }
});

// RN12: muda quem pode ler um documento do acervo (todos, professores ou administradores).
app.put('/api/train/documents/:nome/acesso', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const alvo = caminhoSeguroDoDocumento(req.params.nome);
        if (!alvo || !fs.existsSync(alvo.caminho)) return res.status(404).json({ error: 'Documento não encontrado.' });
        if (!NIVEIS_ACESSO.includes(req.body?.acesso)) {
            return res.status(400).json({ error: `Acesso inválido. Use: ${NIVEIS_ACESSO.join(', ')}.` });
        }
        const meta = lerAcervo();
        meta[alvo.nome] = { original: alvo.nome, versao: 1, ...meta[alvo.nome], acesso: req.body.acesso };
        salvarAcervo(meta);
        await registrarAuditoria({
            action: 'DOCUMENTO_ACESSO_ALTERADO', actorUserId: req.userId,
            detail: detalhe({ documento: meta[alvo.nome].original, acesso: req.body.acesso }), ip: ipDaRequisicao(req),
        });
        res.json({ message: `Acesso atualizado: ${ROTULOS_ACESSO[req.body.acesso]}.`, acesso: req.body.acesso });
    } catch (error) {
        console.error('❌ Erro ao alterar acesso do documento:', error);
        res.status(500).json({ error: 'Erro ao alterar acesso do documento.' });
    }
});

// Remove um documento da base. Precisa tirar das TRES pontas: do disco, da
// memoria (knowledgeBase e vectorStore) e do cache em disco — senao o
// documento volta a valer no proximo restart.
app.delete('/api/train/documents/:nome', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const alvo = caminhoSeguroDoDocumento(req.params.nome);
        if (!alvo) {
            return res.status(400).json({ error: 'Nome de arquivo inválido.' });
        }
        if (!fs.existsSync(alvo.caminho)) {
            return res.status(404).json({ error: 'Documento não encontrado.' });
        }

        fs.unlinkSync(alvo.caminho);

        const source = sourceDoArquivo(alvo.nome);
        const antes = vectorStore.length;
        knowledgeBase = knowledgeBase.filter(b => b.source !== source);
        vectorStore = vectorStore.filter(v => v.source !== source);
        const removidos = antes - vectorStore.length;
        salvarCache();

        const meta = lerAcervo();
        const original = rotuloDoArquivo(meta, alvo.nome);
        if (meta[alvo.nome]) { delete meta[alvo.nome]; salvarAcervo(meta); }
        await registrarAuditoria({
            action: ACOES.DOCUMENTO_REMOVIDO, actorUserId: req.userId,
            detail: detalhe({ documento: original, arquivo: alvo.nome, fragmentos: removidos }), ip: ipDaRequisicao(req),
        });

        console.log(`🗑️ Documento removido: ${alvo.nome} (-${removidos} vetores)`);
        res.json({
            message: 'Documento removido com sucesso!',
            arquivo: alvo.nome,
            vetoresRemovidos: removidos,
            totalVetores: vectorStore.length
        });
    } catch (error) {
        console.error('❌ Erro ao remover documento:', error);
        res.status(500).json({ error: 'Erro ao remover documento.' });
    }
});

// --- CHAT (RAG + RESERVAS) ---
// Padrão "a IA classifica, o sistema responde" (detalhes em chat_intent.js):
//  - Mensagem sem cara de ação vai direto ao RAG (texto livre em stream, como antes).
//  - Senão, o modelo devolve só um JSON {intent, equipamento, data, inicio, fim} num
//    schema fechado; o backend valida, executa e responde com frase fixa + card (JSON).
//  - Se o Ollama não classificar a tempo, um analisador local de palavras-chave assume.
// Contrato: ações respondem application/json { tipo, texto, card, resumo, fonte };
// dúvidas respondem text/plain em stream.
const OLLAMA_URL = 'http://127.0.0.1:11434/api/chat';
const MODELO_CHAT = 'llama3.2';
const TIMEOUT_CLASSIFICACAO_MS = 15000;
const NAO_ENCONTREI = 'Não encontrei essa informação nos documentos institucionais disponíveis.';
// Falhas de reserva que se resolvem escolhendo outro dia/horário na tela de agendamento.
const FALHAS_COM_AGENDAMENTO = [
    'CONFLITO', 'DATA_BLOQUEADA', 'REGRA_TEMPORAL', 'HORARIO_INVALIDO', 'FORA_DO_HORARIO', 'MANUTENCAO',
];

/** Pede ao modelo só a classificação do pedido, no formato do schema. */
async function classificarComIA({ message, history, hoje, nomes }) {
    const resposta = await fetch(OLLAMA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_CLASSIFICACAO_MS),
        body: JSON.stringify({
            model: MODELO_CHAT,
            stream: false,
            format: schemaClassificador(nomes),
            options: { temperature: 0 },
            messages: [
                { role: 'system', content: promptClassificador({ hoje, nomes }) },
                ...history,
                { role: 'user', content: message },
            ],
        }),
    });
    if (!resposta.ok) throw new Error(`Ollama HTTP ${resposta.status}`);
    const data = await resposta.json();
    return JSON.parse(data.message?.content ?? '');
}

/** Responde uma ação (listar, reservar, minhas reservas, cancelar, ajuda, fora do tema) com frase fixa e card. */
async function responderAcao(res, pedido, { userId, equipamentos, fonte }) {
    const { intent, equipamento, data, inicio, fim, filtro } = pedido;
    const enviar = (texto, card = null) =>
        res.json({ tipo: intent, texto, card, resumo: resumoParaHistorico(card), fonte });

    if (intent === 'ajuda') return enviar(TEXTOS.ajuda);
    if (intent === 'fora_do_tema') return enviar(TEXTOS.fora_do_tema);

    if (intent === 'listar_equipamentos') {
        const todos = await executarConsultaEquipamentos();
        const itens = listarParaCard(todos, filtro);
        return enviar(
            textoLista(todos, filtro),
            itens.length ? { tipo: 'equipamentos', itens, total: todos.length, filtro, logado: Boolean(userId) } : null,
        );
    }

    if (intent === 'minhas_reservas' || intent === 'cancelar_reserva') {
        if (!userId) return enviar(TEXTOS.login_reservas, { tipo: 'login' });
        await concluirReservasVencidas(); // RF09, como o GET /api/appointments/:userId
        const acao = intent === 'cancelar_reserva' ? 'cancelar' : 'listar';
        const filtros = acao === 'cancelar' ? { equipamento, data } : {};
        const { itens } = await executarConsultaReservas(userId, { ...filtros, hoje: hojeISO() });
        const filtrado = Boolean(filtros.equipamento || filtros.data);
        return enviar(textoReservas(itens, { acao, filtrado }), itens.length ? { tipo: 'reservas', itens, acao } : null);
    }

    // reservar
    if (!userId) return enviar(TEXTOS.login_necessario, { tipo: 'login' });

    const equipmentId = equipamentos.find((e) => e.name === equipamento)?.id ?? null;
    const sugestao = { equipamento, equipmentId, data, inicio };
    if (!equipamento || !data || !inicio) {
        return enviar(textoFaltamDados(sugestao), { tipo: 'agendar', sugestao });
    }

    // UC12: o chat não grava direto. Valida tudo e mostra a prévia para o usuário
    // confirmar; quem grava é POST /api/chat/confirmar-reserva.
    const resultado = await executarSolicitacaoReserva(
        { equipmentName: equipamento, date: data, time: inicio, endTime: fim ?? undefined },
        userId,
        { simular: true },
    );
    if (resultado.ok) return enviar(textoPrevia(resultado.previa), { tipo: 'confirmar', previa: resultado.previa });
    return enviar(textoReserva(resultado), cardDaFalha(resultado, sugestao));
}

/** Card de uma reserva que não passou nas regras: login, ou abrir o agendamento para ajustar. */
function cardDaFalha(resultado, sugestao) {
    if (resultado.codigo === 'SEM_LOGIN') return { tipo: 'login' };
    if (!FALHAS_COM_AGENDAMENTO.includes(resultado.codigo)) return null;
    // RN07: horários livres calculados pelo backend viram botões no card.
    if (resultado.codigo === 'CONFLITO' && resultado.alternativas?.length) {
        return { tipo: 'agendar', sugestao, alternativas: resultado.alternativas };
    }
    // Em manutenção, o que muda é o equipamento: o card abre o agendamento sem ele.
    return resultado.codigo === 'MANUTENCAO'
        ? { tipo: 'agendar', sugestao: { ...sugestao, equipamento: null, equipmentId: null } }
        : { tipo: 'agendar', sugestao };
}

// Confirmação da prévia (card "Confirmar" do chat, ou "sim" digitado/falado).
// Revalida tudo: entre a prévia e o clique alguém pode ter reservado o mesmo horário.
app.post('/api/chat/confirmar-reserva', optionalAuthMiddleware, async (req, res) => {
    const { equipmentId, date, time, endTime, justification } = req.body ?? {};
    const userId = req.userId || null; // identidade só do token, como no /api/chat
    try {
        const resultado = await executarSolicitacaoReserva({ equipmentId, date, time, endTime, justification }, userId);
        await auditarChat(req, {
            intent: 'confirmar_reserva', equipamento: resultado.reserva?.equipamento ?? equipmentId, data: date, inicio: time, fim: endTime,
            resultado: resultado.ok ? `OK reserva=${resultado.reserva.id} status=${resultado.reserva.status}` : resultado.codigo,
        });
        const enviar = (texto, card = null) =>
            res.json({ tipo: 'reservar', texto, card, resumo: resumoParaHistorico(card), fonte: 'ia', codigo: resultado.codigo ?? null });
        if (resultado.ok) return enviar(textoReserva(resultado), { tipo: 'reserva', reserva: resultado.reserva });
        const sugestao = {
            equipamento: resultado.equipamento ?? null,
            equipmentId: resultado.equipmentId ?? (parseInt(equipmentId) || null),
            data: date ?? null,
            inicio: time ?? null,
        };
        return enviar(textoReserva(resultado), cardDaFalha(resultado, sugestao));
    } catch (error) {
        console.error('❌ Erro ao confirmar reserva pelo chat:', error);
        res.status(500).json({ error: 'Erro ao confirmar a reserva.' });
    }
});

/**
 * RNF17 — registra cada interação com o assistente: usuário, intenção classificada,
 * parâmetros e resultado. A mensagem entra cortada em 200 caracteres (minimização,
 * RNF26) e segue a retenção da trilha de auditoria (scripts/retencao.js).
 */
function auditarChat(req, { intent, fonte, equipamento, data, inicio, fim, resultado, message }) {
    return registrarAuditoria({
        action: ACOES.CHAT_INTERACAO,
        actorUserId: req.userId || null,
        detail: detalhe({
            intencao: intent, classificador: fonte, equipamento, data, inicio, fim, resultado,
            mensagem: message ? String(message).replace(/\s+/g, ' ').slice(0, 200) : null,
        }),
        ip: ipDaRequisicao(req),
    });
}

/** Dúvida sobre o laboratório: RAG com texto livre em stream e as fontes anexadas pelo servidor. */
async function responderComRag(res, { message, history, userId }) {
    // Sem o modelo de embeddings não há como consultar os documentos: avisa em vez
    // de deixar o LLM responder sem eles (o que pareceria uma resposta normal).
    if (ragIndisponivel) {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end(
            `A consulta aos documentos do laboratório está indisponível agora: ${ragIndisponivel} no servidor. ` +
            'Avise o administrador (o modelo é instalado com "npm run baixar-modelos").',
        );
    }

    const user = userId ? await prisma.user.findUnique({ where: { id: parseInt(userId) } }) : null;

    // RF19: top-4 fragmentos, com a fonte de cada um no contexto.
    // RN12/RNF16: só entram fragmentos de documentos que o perfil pode ler.
    let contextText = '';
    let fontes = [];
    const meta = lerAcervo();
    const permitidos = filtrarPorAcesso(vectorStore, meta, user?.role ?? null, nomeDoSource);
    if (permitidos.length > 0) {
        const queryVector = await embedding(embedder, message);
        const topResults = buscar(queryVector, permitidos, TOP_K);
        fontes = [...new Set(topResults.map((r) => rotuloDoArquivo(meta, nomeDoSource(r.item.source))))];
        contextText = topResults
            .map((r) => `[Fonte: ${rotuloDoArquivo(meta, nomeDoSource(r.item.source))}]\n${r.item.text}`)
            .join('\n\n');
    }

    // Perfil do usuário (RF23): muda a resposta de dúvidas como "minha reserva precisa de aprovação?".
    let perfil = 'O usuário é um visitante que não entrou na conta.';
    if (userId) {
        if (user) {
            perfil = user.role === 'PROFESSOR' || user.role === 'ADMIN'
                ? `O usuário é ${user.role}: as reservas dele são aprovadas automaticamente.`
                : 'O usuário é ALUNO: as reservas dele ficam pendentes até um professor ou administrador aprovar.';
        }
    }

    const systemPrompt = `Você é o assistente virtual do AcademAI, de um laboratório universitário.
${perfil}

Responda em português, de forma direta e educada, APENAS com base no contexto documental abaixo.
- Se a resposta não estiver no contexto, diga exatamente: "${NAO_ENCONTREI}"
- Nunca invente informações sobre o laboratório.
- Não escreva a fonte: o sistema acrescenta as fontes consultadas automaticamente.
- Não mencione termos técnicos como "banco de dados", "contexto" ou "fragmento".
- Para ver os equipamentos ou fazer uma reserva, o usuário pode pedir aqui mesmo
  (ex.: "quais equipamentos existem?" ou "reservar a Impressora 3D Finder 01 amanhã às 14:00").
${contextText ? `\nContexto dos documentos do laboratório:\n${contextText}` : '\nNão há documentos institucionais indexados no momento.'}`;

    const resposta = await fetch(OLLAMA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: MODELO_CHAT,
            messages: [{ role: 'system', content: systemPrompt }, ...history, { role: 'user', content: message }],
            stream: true,
        }),
    });

    // RF19: a fonte é anexada pelo servidor, não depende de a IA lembrar de citar.
    await repassarStreamOllama(res, resposta, (texto) => {
        if (!fontes.length || texto.includes('Não encontrei essa informação')) return '';
        return `\n\n📄 ${fontes.length === 1 ? 'Fonte' : 'Fontes'}: ${fontes.join(', ')}`;
    });
}

app.post('/api/chat', optionalAuthMiddleware, async (req, res) => {
    let entrada;
    try {
        entrada = validarEntrada(req.body);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    const { message, history } = entrada;
    // A identidade vem do TOKEN, nunca do corpo. A rota segue aberta a visitante
    // (req.userId indefinido), mas quem esta logado nao pode ser personificado
    // mandando o userId de outra pessoa no JSON.
    const userId = req.userId || null;
    console.log(`💬 Pergunta do Usuário (ID: ${userId || 'Visitante'}):`, message);

    try {
        // Pré-filtro: sem palavra de ação ou de equipamento, é dúvida — direto ao RAG,
        // sem gastar uma chamada de classificação.
        if (!precisaDeFerramentas(message)) {
            console.log('💬 MODO RAG (sem classificação)');
            await auditarChat(req, { intent: 'duvida', fonte: 'pre-filtro', message });
            return await responderComRag(res, { message, history, userId });
        }

        const equipamentos = await prisma.equipment.findMany({ select: { id: true, name: true } });
        const nomes = equipamentos.map((e) => e.name);
        const hoje = hojeISO();

        let pedido;
        let fonte = 'ia';
        try {
            pedido = sanitizar(await classificarComIA({ message, history, hoje, nomes }), nomes);
        } catch (err) {
            console.warn('⚠️ Classificação pela IA falhou, usando o analisador local:', err.message);
            pedido = classificarLocal(message, nomes, hoje);
            fonte = 'local';
        }
        console.log(`🧭 Intenção (${fonte}):`, pedido);
        await auditarChat(req, { ...pedido, fonte, message });

        if (pedido.intent === 'duvida') return await responderComRag(res, { message, history, userId });
        return await responderAcao(res, pedido, { userId, equipamentos, fonte });
    } catch (error) {
        console.error('❌ Erro na Rota Chat:', error);
        if (!res.headersSent) res.status(500).end('Erro ao processar consulta.');
        else if (!res.writableEnded) res.end();
    }
});



// --- PAINEL ADMINISTRATIVO (RF30 / UC14) ---

// GET /api/appointments/overview (Visão geral do dia/semana para admin)

// GET /api/appointments/calendar (Todas as reservas para calendário - admin/professor)

// --- HISTÓRICO COMPLETO (UC10 fluxo alt. 2a) ---

// GET /api/appointments/all-history (Admin vê histórico de todos)
// --- DATAS BLOQUEADAS (Feriados / Recessos) ---
app.get('/api/blocked-dates', async (req, res) => {
    try {
        const blocks = await prisma.blockedDate.findMany({ include: { equipment: true } });
        res.json(blocks);
    } catch {
        res.status(500).json({ error: "Erro ao buscar datas bloqueadas." });
    }
});

app.post('/api/blocked-dates', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const { date, reason, equipmentId } = req.body;
        if (!date) return res.status(400).json({ error: "Data é obrigatória." });

        const eqId = normalizarEquipmentId(equipmentId);
        if (eqId !== null) {
            const equipamento = await prisma.equipment.findUnique({ where: { id: eqId } });
            // Sem esta conferencia o id inexistente estourava a chave estrangeira
            // e virava 500, quando o problema e do pedido.
            if (!equipamento) return res.status(400).json({ error: "Equipamento não encontrado." });
        }

        const { bloqueio, criado } = await criarBloqueioSeNovo(prisma, { date, reason, equipmentId: eqId });
        if (!criado) {
            return res.status(400).json({ error: "Esta data já está bloqueada para esta configuração." });
        }
        res.status(201).json({ message: "Data bloqueada com sucesso!", block: bloqueio });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: "Erro ao bloquear data." });
    }
});

app.delete('/api/blocked-dates/:id', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        await prisma.blockedDate.delete({ where: { id: parseInt(req.params.id) } });
        res.json({ message: "Bloqueio removido com sucesso." });
    } catch {
        res.status(500).json({ error: "Erro ao remover bloqueio." });
    }
});

// --- REGRAS DE RESERVA (RF08/RF15 — configuráveis pelo administrador) ---
// GET é público: as telas de agendamento usam os valores para montar as opções.
app.get('/api/config/reservas', (req, res) => {
    res.json({ regras: REGRAS_RESERVA, padrao: REGRAS_PADRAO, faixas: FAIXAS_REGRAS, funcionamento: { abertura: HORA_ABERTURA, fechamento: HORA_FECHAMENTO } });
});

app.put('/api/config/reservas', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const antes = { ...REGRAS_RESERVA };
        const resultado = salvarRegras(req.body ?? {});
        if (!resultado.ok) return res.status(400).json({ error: resultado.erro });
        const mudou = Object.keys(resultado.regras).filter((k) => resultado.regras[k] !== antes[k]);
        await registrarAuditoria({
            action: ACOES.REGRAS_ALTERADAS, actorUserId: req.userId,
            detail: detalhe(Object.fromEntries(mudou.map((k) => [k, `${antes[k]}→${resultado.regras[k]}`]))) || 'sem alterações',
            ip: ipDaRequisicao(req),
        });
        res.json({ message: 'Regras de reserva atualizadas.', regras: REGRAS_RESERVA });
    } catch (error) {
        console.error('❌ Erro ao salvar regras:', error);
        res.status(500).json({ error: 'Erro ao salvar as regras de reserva.' });
    }
});

// --- E-MAIL DE ENVIO (o e-mail do administrador é a conta do sistema) ---
// Os e-mails saem do e-mail cadastrado do administrador, que também recebe as
// notificações de admin e o formulário de contato. No painel ele informa só a
// senha de app desse e-mail; o servidor é descoberto sozinho. A senha é
// gravada cifrada e nunca volta nesta API.

/**
 * Validação do e-mail ao alterar um usuário. Administrador pode usar qualquer
 * e-mail real (é a conta que envia e recebe os e-mails do sistema); os demais
 * perfis seguem o domínio institucional (RF01).
 */
function erroDeEmailParaPapel(email, papel) {
    return papel === 'ADMIN' ? erroDeEndereco(email) : validarEmailInstitucional(email);
}

/** Mantém a conta de envio igual ao e-mail atual do admin dono dela. Nunca lança erro. */
async function sincronizarContaDeEnvio() {
    try {
        if (!CONFIG_EMAIL.adminId) return;
        const admin = await prisma.user.findUnique({ where: { id: CONFIG_EMAIL.adminId }, select: { id: true, email: true, role: true } });
        const resultado = sincronizarComAdmin(admin);
        if (resultado === 'trocada') console.log(`📧 O e-mail do administrador mudou: a conta de envio agora é ${CONFIG_EMAIL.conta} (falta a senha de app).`);
        if (resultado === 'removida') console.log('📧 O administrador dono da conta de envio não existe mais como ADMIN: envio de e-mails desligado.');
    } catch (e) {
        console.error('⚠️ Falha ao sincronizar a conta de envio:', e.message);
    }
}

async function estadoConfigEmail(adminId) {
    const admin = await prisma.user.findUnique({ where: { id: adminId }, select: { id: true, name: true, email: true } });
    const efetivo = remetenteEfetivo();
    const { conta, remetenteNome, servidor, porta, seguranca, urlSistema } = CONFIG_EMAIL;
    const contaEhSua = CONFIG_EMAIL.adminId === admin.id;
    // Conta de outro admin, ou cadastrada antes desta versão (sem dono): o painel avisa.
    const dono = contaEhSua || !CONFIG_EMAIL.conta
        ? null
        : CONFIG_EMAIL.adminId
            ? await prisma.user.findUnique({ where: { id: CONFIG_EMAIL.adminId }, select: { name: true, email: true } })
            : { name: 'cadastrada antes desta atualização', email: CONFIG_EMAIL.conta };
    // Sugestão de servidor para o e-mail deste admin (domínio conhecido ou MX).
    const sugestao = contaMicrosoftPessoal(admin.email) || erroDeEndereco(admin.email) ? null : await detectarServidor(admin.email);
    const avisos = avisosDaConfig();
    if (erroDeEndereco(admin.email)) {
        avisos.unshift('Seu e-mail de administrador não é um endereço válido para envio. Troque-o em "Dados pessoais".');
    } else if (contaMicrosoftPessoal(admin.email)) {
        avisos.unshift('Seu e-mail de administrador é Outlook/Hotmail pessoal, e a Microsoft não aceita senha para envio de e-mails nesse tipo de conta. Troque-o em "Dados pessoais" por um Gmail ou pelo e-mail institucional.');
    } else if (admin.email.toLowerCase().endsWith('@academai.com')) {
        avisos.unshift('Seu e-mail de administrador ainda é o fictício do cadastro inicial (@academai.com). Troque-o por um e-mail real em "Dados pessoais" e volte aqui.');
    }
    return {
        admin: { id: admin.id, nome: admin.name, email: admin.email },
        contaEhSua,
        dono: dono ? { nome: dono.name, email: dono.email } : null,
        config: { conta, remetenteNome, servidor, porta, seguranca, urlSistema },
        senhaDefinida: Boolean(CONFIG_EMAIL.senhaCifrada),
        padrao: { remetenteNome: CONFIG_EMAIL_PADRAO.remetenteNome },
        efetivo: { nome: efetivo.nome, endereco: efetivo.endereco, origem: efetivo.origem, urlSistema: urlDoSistema() },
        smtp: { ...resumoSmtp(), ativo: smtpDisponivel() },
        sugestao,
        avisos,
    };
}

app.get('/api/config/email', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        await sincronizarContaDeEnvio();
        res.json(await estadoConfigEmail(req.userId));
    } catch (error) {
        console.error('❌ Erro ao ler configuração de e-mail:', error.message);
        res.status(500).json({ error: 'Erro ao carregar a configuração de e-mail.' });
    }
});

// Salva a senha de app do e-mail do admin logado (e as opções) e conecta.
app.put('/api/config/email', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const admin = await prisma.user.findUnique({ where: { id: req.userId }, select: { id: true, email: true } });
        const { conta: _ignorada, ...corpo } = req.body ?? {};
        if (_ignorada !== undefined && String(_ignorada).trim().toLowerCase() !== admin.email.toLowerCase()) {
            return res.status(400).json({ error: 'A conta de envio é sempre o seu e-mail de administrador. Para usar outro, troque-o em "Dados pessoais".' });
        }
        const antes = { ...CONFIG_EMAIL };
        const v = validarConfigEmail({ ...corpo, conta: admin.email });
        if (!v.ok) return res.status(400).json({ error: v.erro.replace('E-mail de envio:', 'Seu e-mail de administrador:') });
        const config = { ...v.config, adminId: admin.id };

        // Sem servidor: descobre sozinho pelo e-mail.
        if (!config.servidor) {
            const achado = await detectarServidor(config.conta);
            if (achado) Object.assign(config, { servidor: achado.servidor, porta: achado.porta, seguranca: achado.seguranca });
        }

        // Conta completa e algo mudou: testa conexão e login antes de salvar.
        let aviso = null;
        let conectou = false;
        const opcoes = opcoesDoPainel(config);
        if (opcoes && !config.verificadoEm) {
            const teste = await verificarOpcoes(opcoes);
            if (teste.ok) {
                config.verificadoEm = new Date().toISOString();
                conectou = true;
            } else if (['EAUTH', 'EENVELOPE'].includes(teste.codigo)) {
                return res.status(400).json({ error: `Não salvei: ${teste.erro}` });
            } else {
                aviso = `${teste.erro} A configuração foi salva e será usada quando houver conexão.`;
            }
        }

        gravarConfigEmail(config);
        const mudou = Object.keys(config).filter((k) => k !== 'verificadoEm' && config[k] !== antes[k]);
        await registrarAuditoria({
            action: ACOES.EMAIL_CONFIG_ALTERADA, actorUserId: req.userId,
            detail: detalhe(Object.fromEntries(mudou.map((k) => [k, k === 'senhaCifrada' ? (config[k] ? 'alterada' : 'removida') : `${antes[k] || '—'}→${config[k] || '—'}`]))) || 'sem alterações',
            ip: ipDaRequisicao(req),
        });
        const message = conectou
            ? `Conectado! Os e-mails do sistema agora saem de ${config.conta}.`
            : config.senhaCifrada ? 'Configuração salva.' : `Configuração salva, mas falta a senha de app de ${config.conta}.`;
        res.json({ message, aviso, ...(await estadoConfigEmail(req.userId)) });
    } catch (error) {
        console.error('❌ Erro ao salvar configuração de e-mail:', error.message);
        res.status(500).json({ error: 'Erro ao salvar a configuração de e-mail.' });
    }
});

// Desliga o envio (apaga a senha guardada). Os e-mails voltam a ficar só no console.
app.delete('/api/config/email/conta', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const antes = CONFIG_EMAIL.conta;
        removerContaDeEnvio();
        await registrarAuditoria({
            action: ACOES.EMAIL_CONFIG_ALTERADA, actorUserId: req.userId,
            detail: detalhe({ conta: `${antes || '—'}→—`, senhaCifrada: 'removida' }), ip: ipDaRequisicao(req),
        });
        res.json({ message: 'Envio de e-mails desligado e senha apagada.', ...(await estadoConfigEmail(req.userId)) });
    } catch (error) {
        console.error('❌ Erro ao remover a conta de envio:', error.message);
        res.status(500).json({ error: 'Erro ao remover a conta de envio.' });
    }
});

// Envia um e-mail de teste para o endereço informado pelo admin (nunca para
// destinatários automáticos), com o remetente e o layout atuais.
app.post('/api/config/email/teste', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        // Sem destinatário informado, o teste vai para o próprio admin.
        let para = typeof req.body?.para === 'string' ? req.body.para.trim() : '';
        if (!para) para = (await prisma.user.findUnique({ where: { id: req.userId }, select: { email: true } }))?.email || '';
        const erro = erroDeEndereco(para);
        if (erro) return res.status(400).json({ error: `Destinatário do teste: ${erro}` });
        if (!smtpDisponivel()) {
            return res.status(503).json({ error: 'Envio de e-mails desligado: informe a senha de app do seu e-mail de administrador acima. Até lá, os e-mails ficam apenas no console do servidor.' });
        }
        const conexao = await verificarSmtp();
        const envio = conexao.ok
            ? await enviarEmailDetalhado(para, 'AcademAI - E-mail de teste',
                'Este é um e-mail de teste enviado pelo painel do administrador. Se você o recebeu, o envio de e-mails do AcademAI está funcionando com o remetente abaixo.',
                {
                    variante: 'info',
                    titulo: 'E-mail de teste',
                    detalhes: [
                        { rotulo: 'Remetente', valor: `${remetenteEfetivo().nome} <${remetenteEfetivo().endereco}>` },
                        { rotulo: 'Servidor SMTP', valor: resumoSmtp().servidor },
                        { rotulo: 'Enviado em', valor: new Date().toLocaleString('pt-BR') },
                    ],
                    acao: { texto: 'Acessar o AcademAI', url: urlDoSistema() },
                    motivoRodape: 'Você recebeu esta mensagem porque um administrador do AcademAI pediu um e-mail de teste para este endereço.',
                })
            : conexao;
        await registrarAuditoria({
            action: ACOES.EMAIL_TESTE, actorUserId: req.userId,
            detail: detalhe({ para, remetente: remetenteEfetivo().endereco, resultado: envio.ok ? 'enviado' : (envio.codigo || envio.motivo) }),
            ip: ipDaRequisicao(req),
        });
        if (!envio.ok) return res.status(502).json({ error: envio.erro || 'Falha ao enviar o e-mail de teste.' });
        res.json({ message: `E-mail de teste enviado para ${para}. Confira a caixa de entrada (e o spam).` });
    } catch (error) {
        console.error('❌ Erro no e-mail de teste:', error.message);
        res.status(500).json({ error: 'Erro interno ao enviar o e-mail de teste.' });
    }
});

// --- LOGS E RELATÓRIOS (RF30) ---
// O painel admin ja tinha visao geral, pendencias, calendario, usuarios,
// equipamentos e documentos; faltava o "acesso a logs e relatorios basicos".

// GET /api/audit-logs — trilha de auditoria (RF07), so ADMIN. Resolve os
// nomes de ator/alvo para exibicao.
app.get('/api/audit-logs', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        const limite = Math.min(parseInt(req.query.limit) || 100, 500);
        const logs = await prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: limite });
        const ids = [...new Set(logs.flatMap((l) => [l.actorUserId, l.targetUserId]).filter(Boolean))];
        const usuarios = ids.length
            ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
            : [];
        const porId = Object.fromEntries(usuarios.map((u) => [u.id, u.name]));
        const formatted = logs.map((l) => ({
            id: l.id,
            action: l.action,
            actor: l.actorUserId ? (porId[l.actorUserId] || `#${l.actorUserId}`) : 'Sistema/anônimo',
            target: l.targetUserId ? (porId[l.targetUserId] || `#${l.targetUserId}`) : null,
            detail: l.detail,
            ip: l.ip,
            createdAt: l.createdAt,
        }));
        res.json(formatted);
    } catch (error) {
        console.error("❌ Erro ao buscar logs de auditoria:", error);
        res.status(500).json({ error: "Erro ao carregar logs." });
    }
});

// --- CONTATO (Envia mensagem para o e-mail oficial do TCC via SMTP) ---
app.post('/api/contact', async (req, res) => {
    try {
        const { nome, email, assunto, mensagem } = req.body ?? {};
        if (!nome?.trim() || !email?.trim() || !assunto?.trim() || !mensagem?.trim()) {
            return res.status(400).json({ error: 'Preencha todos os campos do formulário.' });
        }

        // Destino: CONTACT_EMAIL (opcional) → e-mail do admin (conta de envio) → SMTP_USER antigo.
        const destino = process.env.CONTACT_EMAIL || CONFIG_EMAIL.conta || process.env.SMTP_USER;
        if (!destino) {
            return res.status(503).json({ error: 'E-mail de destino não configurado no servidor.' });
        }

        const mapaAssuntos = {
            duvida: 'Dúvida Geral',
            projeto: 'Ajuda com Projeto',
            equipamento: 'Problema em Equipamento',
            sugestao: 'Sugestão',
        };
        const assuntoLegivel = mapaAssuntos[assunto] || assunto;

        const corpoHtml = `
            <p><strong>Nome:</strong> ${escaparHtml(nome.trim())}</p>
            <p><strong>E-mail para resposta:</strong> ${escaparHtml(email.trim())}</p>
            <p><strong>Assunto:</strong> ${escaparHtml(assuntoLegivel)}</p>
            <hr>
            <p><strong>Mensagem:</strong><br>${escaparHtml(mensagem.trim()).replace(/\n/g, '<br>')}</p>
        `;

        const emailResposta = email.trim();
        const enviado = await enviarEmail(
            destino,
            `[AcademAI Contato] ${assuntoLegivel} - ${nome.trim()}`,
            corpoHtml,
            {
                variante: 'info',
                titulo: 'Nova mensagem de contato',
                acao: erroDeEndereco(emailResposta) ? undefined : {
                    texto: `Responder a ${nome.trim()}`.slice(0, 60),
                    url: `mailto:${encodeURIComponent(emailResposta)}?subject=${encodeURIComponent(`Re: ${assuntoLegivel}`)}`,
                },
                motivoRodape: 'Mensagem enviada pelo formulário de contato do AcademAI.',
            }
        );

        if (!enviado) {
            return res.status(502).json({ error: 'Não foi possível enviar a mensagem no momento. Tente novamente mais tarde.' });
        }

        res.json({ message: 'Mensagem enviada com sucesso! Nossa equipe responderá em breve.' });
    } catch (error) {
        console.error('❌ Erro na rota de contato:', error);
        res.status(500).json({ error: 'Erro interno ao enviar mensagem.' });
    }
});


// GET /api/reports/summary — relatorios basicos (RF30), so ADMIN.
app.get('/api/reports/summary', authMiddleware, roleMiddleware(['ADMIN']), async (req, res) => {
    try {
        await concluirReservasVencidas(); // RF09 — numeros refletem o status atual
        const [porStatus, porRole, totalEquipamentos, totalReservas, totalUsuarios] = await Promise.all([
            prisma.appointment.groupBy({ by: ['status'], _count: true }),
            prisma.user.groupBy({ by: ['role'], _count: true }),
            prisma.equipment.count(),
            prisma.appointment.count(),
            prisma.user.count(),
        ]);

        const porEquip = await prisma.appointment.groupBy({ by: ['equipmentId'], _count: true });
        const equipIds = porEquip.map((e) => e.equipmentId);
        const equips = equipIds.length
            ? await prisma.equipment.findMany({ where: { id: { in: equipIds } }, select: { id: true, name: true } })
            : [];
        const nomeEquip = Object.fromEntries(equips.map((e) => [e.id, e.name]));
        const topEquipamentos = porEquip
            .map((e) => ({ equipamento: nomeEquip[e.equipmentId] || `#${e.equipmentId}`, total: e._count }))
            .sort((a, b) => b.total - a.total)
            .slice(0, 5);

        res.json({
            totalReservas,
            totalEquipamentos,
            totalUsuarios,
            reservasPorStatus: porStatus.map((s) => ({ status: s.status, total: s._count })),
            usuariosPorPapel: porRole.map((r) => ({ papel: r.role, total: r._count })),
            topEquipamentos,
        });
    } catch (error) {
        console.error("❌ Erro ao gerar relatório:", error);
        res.status(500).json({ error: "Erro ao gerar relatório." });
    }
});

app.listen(PORT, async () => {
    console.log(`🔥 Servidor AcademAI: http://localhost:${PORT}`);
    await sincronizarContaDeEnvio(); // o e-mail do admin pode ter mudado com o servidor parado
    const concluidas = await concluirReservasVencidas(); // RF09 — regulariza ao subir
    if (concluidas) console.log(`✅ RF09: ${concluidas} reserva(s) vencida(s) marcada(s) como CONCLUIDA.`);
});