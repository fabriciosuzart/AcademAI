// E-mails: remetente configurável (config-email.js), template-base
// (email-template.js) e envio (notificacoes.js). Rodam sem servidor, sem banco
// e sem SMTP real: o transporte é um objeto falso que só guarda as mensagens.
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
    validarConfigEmail, salvarConfigEmail, carregarConfigEmail, gravarConfigEmail, remetenteEfetivo, urlDoSistema,
    resumoSmtp, avisosDaConfig, mascararEmail, erroDeEndereco, cifrarSenha, decifrarSenha, detectarServidor,
    provedorPorDominio, conexaoEfetiva, opcoesDoPainel, definirArquivoChave, sincronizarComAdmin, removerContaDeEnvio, CONFIG_EMAIL, CONFIG_EMAIL_PADRAO, REMETENTE_LOCAL,
} from '../config-email.js';
import { montarEmail, formatarData, htmlParaTexto, VARIANTES } from '../email-template.js';
import {
    notificar, enviarEmail, enviarEmailDetalhado, verificarSmtp, verificarOpcoes, usarTransporte, detalhesDaReserva, descreverFalhaSmtp,
} from '../notificacoes.js';

const ENV_SMTP = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'FRONTEND_ORIGIN'];
let envAntes;
let pasta;
let arquivo;
let chave;
const opts = () => ({ arquivoChave: chave });

beforeEach(() => {
    envAntes = Object.fromEntries(ENV_SMTP.map((k) => [k, process.env[k]]));
    ENV_SMTP.forEach((k) => delete process.env[k]);
    pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'academai-email-'));
    arquivo = path.join(pasta, 'config-email.json');
    chave = path.join(pasta, '.email-key');
    definirArquivoChave(chave);
    carregarConfigEmail(arquivo); // arquivo inexistente → padrões
    usarTransporte(null);
});

afterEach(() => {
    ENV_SMTP.forEach((k) => (envAntes[k] === undefined ? delete process.env[k] : (process.env[k] = envAntes[k])));
    fs.rmSync(pasta, { recursive: true, force: true });
    usarTransporte(null);
});

/** Transporte falso: guarda o que seria enviado; `falha` simula erro do SMTP. */
function transporteFalso({ falha } = {}) {
    const enviados = [];
    return {
        enviados,
        async sendMail(msg) {
            if (falha) throw Object.assign(new Error('535-5.7.8 Username and Password not accepted (conta-secreta@gmail.com)'), { code: falha });
            enviados.push(msg);
            return { messageId: 'teste' };
        },
        async verify() {
            if (falha) throw Object.assign(new Error('connect ETIMEDOUT 142.250.0.1:587'), { code: falha });
            return true;
        },
    };
}

/** Prisma falso com o mínimo que `notificar` usa. */
function prismaFalso(usuario) {
    const criadas = [];
    return {
        criadas,
        notification: { create: async ({ data }) => { const n = { id: criadas.length + 1, ...data }; criadas.push(n); return n; } },
        user: { findUnique: async () => usuario },
    };
}

/** Cadastra uma conta Gmail completa, como o painel faz. */
function cadastrarGmail(extra = {}) {
    const v = validarConfigEmail({ conta: 'lab.academai@gmail.com', senha: 'abcd efgh ijkl mnop', servidor: 'smtp.gmail.com', porta: 587, seguranca: 'starttls', ...extra }, CONFIG_EMAIL, opts());
    expect(v.ok).toBe(true);
    gravarConfigEmail(v.config, arquivo);
    return v.config;
}

describe('Conta de envio pelo painel (config-email.js)', () => {
    it('não precisa de nada no .env: e-mail + senha de app bastam', () => {
        expect(conexaoEfetiva().origem).toBe('nenhuma');
        cadastrarGmail();
        const c = conexaoEfetiva(chave);
        expect(c.origem).toBe('painel');
        expect(c.opcoes).toMatchObject({ host: 'smtp.gmail.com', port: 587, secure: false, requireTLS: true, auth: { user: 'lab.academai@gmail.com', pass: 'abcdefghijklmnop' } });
        expect(c.from).toEqual({ name: 'AcademAI', address: 'lab.academai@gmail.com' });
    });

    it('guarda a senha cifrada (nunca em texto puro) e a recupera com a chave da máquina', () => {
        cadastrarGmail();
        const gravado = fs.readFileSync(arquivo, 'utf-8');
        expect(gravado).not.toContain('abcdefghijklmnop');
        expect(gravado).not.toContain('abcd efgh');
        expect(JSON.parse(gravado).senhaCifrada).toMatch(/^v1:/);
        expect(decifrarSenha(JSON.parse(gravado).senhaCifrada, chave)).toBe('abcdefghijklmnop');
        expect(fs.existsSync(chave)).toBe(true);
    });

    it('senha cifrada não abre com outra chave nem se for adulterada', () => {
        const cifrada = cifrarSenha('segredo', chave);
        expect(decifrarSenha(cifrada, path.join(pasta, 'outra-chave'))).toBeNull();
        expect(decifrarSenha(cifrada.slice(0, -4) + 'AAAA', chave)).toBeNull();
        expect(decifrarSenha('lixo', chave)).toBeNull();
    });

    it('persiste e sobrevive a um "reinício" (recarga do arquivo)', () => {
        cadastrarGmail({ remetenteNome: 'Lab Maker' });
        Object.assign(CONFIG_EMAIL, CONFIG_EMAIL_PADRAO); // simula processo novo
        carregarConfigEmail(arquivo);
        expect(CONFIG_EMAIL).toMatchObject({ conta: 'lab.academai@gmail.com', remetenteNome: 'Lab Maker', servidor: 'smtp.gmail.com' });
        expect(conexaoEfetiva(chave).origem).toBe('painel');
    });

    it('senha ausente mantém a atual; trocar a conta apaga a senha e o servidor antigos', () => {
        cadastrarGmail();
        const antes = CONFIG_EMAIL.senhaCifrada;
        let v = validarConfigEmail({ remetenteNome: 'Outro nome' }, CONFIG_EMAIL, opts());
        expect(v.config.senhaCifrada).toBe(antes);
        v = validarConfigEmail({ conta: 'outra.conta@yahoo.com.br' }, CONFIG_EMAIL, opts());
        expect(v.config).toMatchObject({ senhaCifrada: '', servidor: '', porta: 0 });
    });

    it.each([
        ['sem arroba', 'laboratorio.unisanta.br'],
        ['domínio sem TLD', 'lab@unisanta'],
        ['quebra de linha', 'lab@unisanta.br\nBcc: x@y.com'],
        ['domínio reservado', 'anonimizado-3@anonimizado.invalid'],
        ['domínio .local', 'noreply@academai.local'],
    ])('recusa conta inválida: %s', (_caso, email) => {
        const v = validarConfigEmail({ conta: email }, CONFIG_EMAIL, opts());
        expect(v.ok).toBe(false);
        expect(v.erro).toMatch(/E-mail de envio/);
    });

    it('recusa Outlook/Hotmail pessoal com explicação (a Microsoft não aceita senha no SMTP)', () => {
        const v = validarConfigEmail({ conta: 'lab@hotmail.com' }, CONFIG_EMAIL, opts());
        expect(v.ok).toBe(false);
        expect(v.erro).toMatch(/Outlook\/Hotmail/);
    });

    it('recusa nome com quebra de linha, servidor/porta/segurança inválidos e campos desconhecidos', () => {
        expect(validarConfigEmail({ remetenteNome: 'AcademAI\r\nBcc: x@y.com' }).ok).toBe(false);
        expect(validarConfigEmail({ servidor: 'smtp gmail' }).ok).toBe(false);
        expect(validarConfigEmail({ porta: 70000 }).ok).toBe(false);
        expect(validarConfigEmail({ seguranca: 'nenhuma' }).ok).toBe(false);
        expect(validarConfigEmail({ senhaCifrada: 'x' }).ok).toBe(false);
        expect(validarConfigEmail({ urlSistema: 'javascript:alert(1)' }).ok).toBe(false);
        expect(validarConfigEmail([]).ok).toBe(false);
    });

    it('descobre o servidor pelo domínio e, para contas institucionais, pelo MX', async () => {
        expect(provedorPorDominio('x@gmail.com')).toMatchObject({ servidor: 'smtp.gmail.com', porta: 587 });
        expect(await detectarServidor('x@yahoo.com.br')).toMatchObject({ servidor: 'smtp.mail.yahoo.com', porta: 465, seguranca: 'ssl' });
        const mxGoogle = async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }];
        const mxMicrosoft = async () => [{ exchange: 'unisanta-br.mail.protection.outlook.com', priority: 0 }];
        expect(await detectarServidor('lab@unisanta.br', { resolverMx: mxGoogle })).toMatchObject({ servidor: 'smtp.gmail.com', origem: 'mx' });
        expect(await detectarServidor('lab@unisanta.br', { resolverMx: mxMicrosoft })).toMatchObject({ servidor: 'smtp.office365.com', origem: 'mx' });
    });

    it('sem rede ou provedor desconhecido: devolve null (preenchimento manual)', async () => {
        const semRede = async () => { throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }); };
        const lento = () => new Promise(() => {});
        expect(await detectarServidor('lab@unisanta.br', { resolverMx: semRede })).toBeNull();
        expect(await detectarServidor('lab@unisanta.br', { resolverMx: lento, limiteMs: 50 })).toBeNull();
        expect(await detectarServidor('lab@hotmail.com')).toBeNull();
    });

    it('sem conta no painel, o .env antigo continua valendo (compatibilidade)', () => {
        process.env.SMTP_HOST = 'smtp.gmail.com';
        process.env.SMTP_USER = 'conta.antiga@gmail.com';
        process.env.SMTP_PASS = 'x';
        process.env.SMTP_FROM = '"AcademAI Sistema" <conta.antiga@gmail.com>';
        expect(conexaoEfetiva(chave)).toMatchObject({ origem: 'env', from: { name: 'AcademAI Sistema', address: 'conta.antiga@gmail.com' } });
        cadastrarGmail();
        expect(conexaoEfetiva(chave).origem).toBe('painel'); // o painel tem prioridade
    });

    it('conta incompleta (sem senha ou sem servidor) não é usada', () => {
        gravarConfigEmail({ ...CONFIG_EMAIL, conta: 'lab@unisanta.br' }, arquivo);
        expect(opcoesDoPainel(CONFIG_EMAIL, chave)).toBeNull();
        expect(conexaoEfetiva(chave).origem).toBe('nenhuma');
        expect(avisosDaConfig().join(' ')).toMatch(/Falta a senha/);
    });

    it('resumo e estado nunca trazem a senha', () => {
        cadastrarGmail();
        const r = resumoSmtp();
        expect(JSON.stringify(r)).not.toMatch(/abcd|mnop/);
        expect(r).toMatchObject({ configurado: true, origem: 'painel', servidor: 'smtp.gmail.com', senhaDefinida: true });
        expect(mascararEmail('academai.tcc@gmail.com')).toBe('ac**********@gmail.com');
    });

    it('URL dos botões: painel → FRONTEND_ORIGIN → localhost', () => {
        expect(urlDoSistema()).toBe('http://localhost:5173');
        process.env.FRONTEND_ORIGIN = 'http://192.168.0.10:5173/';
        expect(urlDoSistema()).toBe('http://192.168.0.10:5173');
        salvarConfigEmail({ urlSistema: 'https://academai.unisanta.br/' }, arquivo, opts());
        expect(urlDoSistema()).toBe('https://academai.unisanta.br');
    });

    it('sem conta nenhuma, avisa o modo offline e o remetente é o local', () => {
        expect(avisosDaConfig().join(' ')).toMatch(/modo offline/);
        expect(remetenteEfetivo().endereco).toBe(REMETENTE_LOCAL);
    });

    it('acompanha o e-mail do admin: trocou o e-mail → usa o novo e pede senha de novo', () => {
        gravarConfigEmail({ ...cadastrarGmail(), adminId: 1 }, arquivo);
        expect(sincronizarComAdmin({ id: 1, email: 'lab.academai@gmail.com', role: 'ADMIN' }, arquivo)).toBe('sem-mudanca');
        expect(sincronizarComAdmin({ id: 1, email: 'coord.lab@gmail.com', role: 'ADMIN' }, arquivo)).toBe('trocada');
        expect(CONFIG_EMAIL).toMatchObject({ adminId: 1, conta: 'coord.lab@gmail.com', senhaCifrada: '', servidor: '' });
        expect(conexaoEfetiva(chave).origem).toBe('nenhuma'); // sem senha da conta nova, não envia
        expect(JSON.parse(fs.readFileSync(arquivo, 'utf-8')).conta).toBe('coord.lab@gmail.com');
    });

    it('admin rebaixado, anonimizado ou removido deixa de ser a conta de envio', () => {
        for (const admin of [{ id: 1, email: 'lab.academai@gmail.com', role: 'PROFESSOR' }, { id: 1, email: 'anonimizado-1@anonimizado.invalid', role: 'ADMIN' }, null]) {
            gravarConfigEmail({ ...cadastrarGmail(), adminId: 1, remetenteNome: 'Lab' }, arquivo);
            expect(sincronizarComAdmin(admin, arquivo)).toBe('removida');
            expect(CONFIG_EMAIL).toMatchObject({ adminId: 0, conta: '', senhaCifrada: '', remetenteNome: 'Lab' });
        }
    });

    it('desligar o envio apaga a senha e mantém nome e URL', () => {
        gravarConfigEmail({ ...cadastrarGmail({ urlSistema: 'https://academai.unisanta.br' }), adminId: 1 }, arquivo);
        removerContaDeEnvio(arquivo);
        expect(CONFIG_EMAIL).toMatchObject({ conta: '', senhaCifrada: '', adminId: 0, urlSistema: 'https://academai.unisanta.br' });
        expect(fs.readFileSync(arquivo, 'utf-8')).not.toMatch(/v1:/);
    });

    it('valida destinatário do teste com a mesma regra', () => {
        expect(erroDeEndereco('admin@academai.com')).toBeNull();
        expect(erroDeEndereco('')).toMatch(/Informe/);
        expect(erroDeEndereco('x@y')).toMatch(/inválido/);
    });
});

describe('Template-base (email-template.js)', () => {
    const base = {
        assunto: '✅ Reserva Aprovada',
        variante: 'aprovada',
        titulo: 'Reserva aprovada',
        saudacao: 'Olá, Ana,',
        mensagemHtml: 'Sua reserva de Prototipadora para 2026-12-03 às 10:00 foi aprovada!',
        detalhes: [{ rotulo: 'Equipamento', valor: 'Prototipadora' }, { rotulo: 'Vazio', valor: '' }],
        acao: { texto: 'Ver minhas reservas', url: 'http://localhost:5173/perfil' },
        urlSistema: 'http://localhost:5173',
    };

    it('gera HTML completo com cabeçalho, selo, conteúdo, botão e rodapé', () => {
        const { html } = montarEmail(base);
        expect(html).toMatch(/^<!DOCTYPE html>/);
        expect(html).toContain('lang="pt-BR"');
        expect(html).toContain('Academ<span');
        expect(html).toContain('Aprovada');
        expect(html).toContain('Reserva aprovada');
        expect(html).toContain('Olá, Ana,');
        expect(html).toContain('href="http://localhost:5173/perfil"');
        expect(html).toContain('não responda a este e-mail');
        expect(html).not.toContain('Vazio'); // linha sem valor não aparece
    });

    it('é compatível com Outlook/Gmail: tabelas, estilos inline, MSO e media query', () => {
        const { html } = montarEmail(base);
        expect(html).toContain('<!--[if mso]>');
        expect(html).toContain('role="presentation"');
        expect(html).toContain('@media only screen and (max-width:620px)');
        expect(html).toContain('bgcolor=');
    });

    it('não depende de nada externo (sem imagens, fontes ou CSS remotos)', () => {
        const { html } = montarEmail(base);
        expect(html).not.toMatch(/<img|<link|@import|url\(|src=/i);
    });

    it('escapa o que vem de usuário (nomes, detalhes, títulos)', () => {
        const { html, text } = montarEmail({
            ...base,
            titulo: '<script>alert(1)</script>',
            saudacao: 'Olá, <b>x</b>',
            detalhes: [{ rotulo: 'Motivo', valor: '"><img src=x onerror=alert(1)>' }],
        });
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('<img');
        expect(html).toContain('&lt;script&gt;');
        expect(text).toContain('<script>alert(1)</script>'); // texto puro não é HTML
    });

    it('só cria botão para http(s) e mailto', () => {
        expect(montarEmail({ ...base, acao: { texto: 'X', url: 'javascript:alert(1)' } }).html).not.toContain('javascript:');
        expect(montarEmail({ ...base, acao: { texto: 'X', url: 'mailto:a@b.com' } }).html).toContain('href="mailto:a@b.com"');
    });

    it('versão em texto simples traz status, mensagem, detalhes e link', () => {
        const { text } = montarEmail(base);
        expect(text).toContain('[APROVADA] Reserva aprovada');
        expect(text).toContain('Sua reserva de Prototipadora');
        expect(text).toContain('- Equipamento: Prototipadora');
        expect(text).toContain('Ver minhas reservas: http://localhost:5173/perfil');
        expect(text).not.toMatch(/<[a-z]/i);
    });

    it('tem uma variante visual para cada situação', () => {
        for (const v of ['aprovada', 'rejeitada', 'cancelada', 'pendente', 'concluida', 'seguranca', 'info']) {
            expect(VARIANTES[v]).toBeDefined();
            expect(montarEmail({ ...base, variante: v }).text).toContain(`[${VARIANTES[v].rotulo.toUpperCase()}]`);
        }
    });

    it('formata datas e converte HTML legado em texto', () => {
        expect(formatarData('2026-12-03')).toBe('03/12/2026 (quinta-feira)');
        expect(formatarData('amanhã')).toBe('amanhã');
        expect(htmlParaTexto('<p><strong>Nome:</strong> Ana &amp; Bia</p><hr><p>Oi<br>tudo bem?</p>')).toBe('Nome: Ana & Bia\n\n----\nOi\ntudo bem?');
    });
});

describe('Envio (notificacoes.js)', () => {
    const usuario = { email: 'aluno1@academai.com', isActive: true, name: 'Aluno Um' };

    it('sem SMTP: não envia, só registra, e a notificação em tela é criada (modo offline)', async () => {
        const prisma = prismaFalso(usuario);
        const r = await enviarEmailDetalhado('x@unisanta.br', 'Assunto', 'corpo');
        expect(r).toEqual({ ok: false, motivo: 'SEM_SMTP' });
        const n = await notificar(prisma, 3, 'RESERVA_APROVADA', 'Sua reserva foi aprovada!', 7);
        expect(n).toMatchObject({ userId: 3, type: 'RESERVA_APROVADA', relatedId: 7 });
        expect(await verificarSmtp()).toEqual({ ok: false, motivo: 'SEM_SMTP' });
    });

    it('usa a conta do painel no envio seguinte, sem reiniciar', async () => {
        const t = transporteFalso();
        usarTransporte(t);
        process.env.SMTP_HOST = 'smtp.gmail.com';
        process.env.SMTP_FROM = '"AcademAI" <conta.antiga@gmail.com>';
        await enviarEmail('a@unisanta.br', 'A', 'um');
        cadastrarGmail({ remetenteNome: 'Lab Maker' });
        await enviarEmail('a@unisanta.br', 'B', 'dois');
        expect(t.enviados[0].from).toEqual({ name: 'AcademAI', address: 'conta.antiga@gmail.com' });
        expect(t.enviados[1].from).toEqual({ name: 'Lab Maker', address: 'lab.academai@gmail.com' });
    });

    it('verifica uma conta antes de salvar (login recusado → EAUTH)', async () => {
        usarTransporte(transporteFalso({ falha: 'EAUTH' }));
        const r = await verificarOpcoes({ host: 'smtp.gmail.com', port: 587, auth: { user: 'a@gmail.com', pass: 'x' } });
        expect(r).toMatchObject({ ok: false, codigo: 'EAUTH' });
        expect(r.erro).toMatch(/senha de app/);
    });

    it('notificar mantém destinatário, assunto e texto, e manda HTML + texto', async () => {
        const t = transporteFalso();
        usarTransporte(t);
        const prisma = prismaFalso(usuario);
        const mensagem = 'Sua reserva de Prototipadora para 2026-12-03, das 10:00 às 11:00 foi enviada e aguarda aprovação.';
        await notificar(prisma, 3, 'NOVA_PENDENTE', mensagem, 9, {
            detalhes: detalhesDaReserva({ equipamento: 'Prototipadora', data: '2026-12-03', inicio: '10:00', fim: '11:00' }),
        });
        const [m] = t.enviados;
        expect(m.to).toBe('aluno1@academai.com');
        expect(m.subject).toBe('⏳ Nova Reserva Pendente');
        expect(m.html).toContain(mensagem);
        expect(m.html).toContain('Solicitação de reserva recebida');
        expect(m.html).toContain('Olá, Aluno,');
        expect(m.text).toContain('- Data: 03/12/2026 (quinta-feira)');
        expect(m.text).toContain('- Horário: 10:00 às 11:00');
        expect(m.text).toContain('Ver minhas reservas: http://localhost:5173/perfil');
        expect(prisma.criadas[0].message).toBe(mensagem); // tela recebe o mesmo texto de antes
    });

    it('avaliador recebe título e botão próprios', async () => {
        const t = transporteFalso();
        usarTransporte(t);
        await notificar(prismaFalso({ ...usuario, name: 'Prof' }), 2, 'NOVA_PENDENTE', 'Aluno 1 solicitou reserva.', 9, { publico: 'avaliador' });
        expect(t.enviados[0].html).toContain('Nova reserva aguardando aprovação');
        expect(t.enviados[0].text).toContain('Analisar solicitação:');
    });

    it('não envia e-mail para conta desativada', async () => {
        const t = transporteFalso();
        usarTransporte(t);
        const prisma = prismaFalso({ ...usuario, isActive: false });
        expect(await notificar(prisma, 3, 'RESERVA_REJEITADA', 'x', 1)).not.toBeNull();
        expect(t.enviados).toHaveLength(0);
    });

    it('falha do SMTP não derruba a notificação nem vaza a resposta do servidor', async () => {
        usarTransporte(transporteFalso({ falha: 'EAUTH' }));
        const prisma = prismaFalso(usuario);
        const n = await notificar(prisma, 3, 'RESERVA_CANCELADA', 'Cancelada.', 1);
        expect(n).not.toBeNull();
        const r = await enviarEmailDetalhado('a@unisanta.br', 'A', 'x');
        expect(r).toMatchObject({ ok: false, motivo: 'FALHA_SMTP', codigo: 'EAUTH' });
        expect(r.erro).not.toContain('conta-secreta');
        expect(r.erro).toMatch(/recusou o login/);
    });

    it('sem rede: verificação devolve mensagem de conexão', async () => {
        usarTransporte(transporteFalso({ falha: 'ETIMEDOUT' }));
        const r = await verificarSmtp();
        expect(r.ok).toBe(false);
        expect(r.erro).toMatch(/conectar/);
        expect(descreverFalhaSmtp({ code: 'QUALQUER' })).toBe('Falha ao enviar pelo servidor SMTP.');
    });
});
