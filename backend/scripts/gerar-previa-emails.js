// Gera a prévia visual de todos os e-mails do sistema, com dados fictícios.
//
//   node scripts/gerar-previa-emails.js   (dentro de backend/)
//
// Saída em docs/emails-preview/: um .html e um .txt por tipo de e-mail e um
// index.html que mostra cada um em largura de computador e de celular.
// Não usa banco nem SMTP: os e-mails passam pelo mesmo caminho do sistema
// (notificar / enviarEmail) com um transporte falso que só guarda o resultado.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

process.env.NODE_ENV = 'test'; // notificacoes.js não carrega o .env (nada de SMTP real)
const { notificar, enviarEmail, usarTransporte, detalhesDaReserva, escaparHtml } = await import('../notificacoes.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAIDA = path.join(__dirname, '..', '..', 'docs', 'emails-preview');
fs.mkdirSync(SAIDA, { recursive: true });

const capturados = [];
usarTransporte({ sendMail: async (m) => { capturados.push(m); return {}; } });

const prismaCom = (usuario) => ({
    notification: { create: async ({ data }) => ({ id: 1, ...data }) },
    user: { findUnique: async () => ({ isActive: true, ...usuario }) },
});
const ana = { email: 'ana.souza@exemplo.edu.br', name: 'Ana Souza' };
const prof = { email: 'carlos.lima@exemplo.edu.br', name: 'Carlos Lima' };
const reserva = { equipamento: 'Cortadora a Laser', data: '2026-12-07', inicio: '10:00', fim: '11:30' };
const quando = '2026-12-07, das 10:00 às 11:30';
const url = 'http://localhost:5173';

const casos = [
    ['01-solicitacao-recebida', 'Confirmação de solicitação (aluno)', () => notificar(prismaCom(ana), 1, 'NOVA_PENDENTE',
        `Sua reserva de Cortadora a Laser para ${quando} foi enviada e aguarda aprovação.`, 1, { detalhes: detalhesDaReserva(reserva) })],
    ['02-solicitacao-de-aprovacao', 'Solicitação de aprovação (professor/admin)', () => notificar(prismaCom(prof), 2, 'NOVA_PENDENTE',
        `Ana Souza solicitou reserva de Cortadora a Laser para ${quando}. Aguarda sua aprovação.`, 1,
        { publico: 'avaliador', detalhes: detalhesDaReserva({ ...reserva, solicitante: 'Ana Souza', justificativa: 'Corte das peças do protótipo do TCC.' }) })],
    ['03-reserva-aprovada', 'Aprovação de reserva', () => notificar(prismaCom(ana), 1, 'RESERVA_APROVADA',
        'Sua reserva de Cortadora a Laser para 2026-12-07 às 10:00 foi aprovada!', 1, { detalhes: detalhesDaReserva(reserva) })],
    ['04-reserva-aprovada-automaticamente', 'Aprovação automática (professor/admin que reserva)', () => notificar(prismaCom(prof), 2, 'RESERVA_APROVADA',
        `Sua reserva de Cortadora a Laser para ${quando} foi aprovada automaticamente.`, 1, { detalhes: detalhesDaReserva(reserva) })],
    ['05-reserva-rejeitada', 'Reprovação de reserva', () => notificar(prismaCom(ana), 1, 'RESERVA_REJEITADA',
        'Sua reserva de Cortadora a Laser para 2026-12-07 às 10:00 foi rejeitada. Motivo: Equipamento reservado para aula prática.', 1,
        { detalhes: detalhesDaReserva({ ...reserva, motivo: 'Equipamento reservado para aula prática.' }) })],
    ['06-reserva-cancelada', 'Cancelamento de reserva (aviso aos avaliadores)', () => notificar(prismaCom(prof), 2, 'RESERVA_CANCELADA',
        'Ana Souza cancelou a reserva de Cortadora a Laser para 2026-12-07 às 10:00.', 1,
        { publico: 'avaliador', detalhes: detalhesDaReserva({ ...reserva, solicitante: 'Ana Souza' }) })],
    // Mesmas opções de POST /api/reset-password (server.js).
    ['07-recuperacao-de-senha', 'Recuperação de senha (senha temporária)', () => enviarEmail(ana.email, 'AcademAI - Recuperação de Senha',
        'Use a senha temporária abaixo para entrar no AcademAI.<br>Ela vale por 60 minutos. Ao fazer login, você será solicitado a criar uma nova senha.',
        {
            variante: 'seguranca', titulo: 'Recuperação de senha',
            destaque: { rotulo: 'Sua senha temporária', valor: 'Kx7m-P2qa-9TzR' },
            acao: { texto: 'Entrar no AcademAI', url: `${url}/login` },
            observacao: 'Não foi você que pediu? Entre com a senha temporária e crie uma nova senha, ou procure o administrador do laboratório.',
        })],
    // Mesmo corpo e opções de POST /api/contact (server.js).
    ['08-contato', 'Formulário de contato (para a equipe)', () => enviarEmail('laboratorio@exemplo.edu.br', '[AcademAI Contato] Problema em Equipamento - Maria Oliveira',
        `
            <p><strong>Nome:</strong> ${escaparHtml('Maria Oliveira')}</p>
            <p><strong>E-mail para resposta:</strong> ${escaparHtml('maria.oliveira@exemplo.edu.br')}</p>
            <p><strong>Assunto:</strong> ${escaparHtml('Problema em Equipamento')}</p>
            <hr>
            <p><strong>Mensagem:</strong><br>${escaparHtml('A cortadora a laser está com o botão de emergência solto.\nPodem verificar antes da aula de quinta?').replace(/\n/g, '<br>')}</p>
        `,
        {
            variante: 'info', titulo: 'Nova mensagem de contato',
            acao: { texto: 'Responder a Maria Oliveira', url: `mailto:maria.oliveira@exemplo.edu.br?subject=${encodeURIComponent('Re: Problema em Equipamento')}` },
            motivoRodape: 'Mensagem enviada pelo formulário de contato do AcademAI.',
        })],
    // Mesmas opções de POST /api/config/email/teste (server.js).
    ['09-email-de-teste', 'E-mail de teste (painel do administrador)', () => enviarEmail('admin.lab@exemplo.edu.br', 'AcademAI - E-mail de teste',
        'Este é um e-mail de teste enviado pelo painel do administrador. Se você o recebeu, o envio de e-mails do AcademAI está funcionando com o remetente abaixo.',
        {
            variante: 'info', titulo: 'E-mail de teste',
            detalhes: [
                { rotulo: 'Remetente', valor: 'AcademAI <laboratorio@exemplo.edu.br>' },
                { rotulo: 'Servidor SMTP', valor: 'smtp.exemplo.edu.br' },
                { rotulo: 'Enviado em', valor: '29/11/2026, 22:40:00' },
            ],
            acao: { texto: 'Acessar o AcademAI', url },
            motivoRodape: 'Você recebeu esta mensagem porque um administrador do AcademAI pediu um e-mail de teste para este endereço.',
        })],
];

const itens = [];
for (const [arquivo, rotulo, enviar] of casos) {
    capturados.length = 0;
    await enviar();
    const [m] = capturados;
    if (!m) throw new Error(`Nada foi gerado para ${arquivo}`);
    fs.writeFileSync(path.join(SAIDA, `${arquivo}.html`), m.html, 'utf-8');
    fs.writeFileSync(path.join(SAIDA, `${arquivo}.txt`), m.text, 'utf-8');
    itens.push({ arquivo, rotulo, assunto: m.subject, para: m.to, html: m.html, text: m.text });
}

const srcdoc = (html) => html.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const indice = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>AcademAI — Prévia dos e-mails</title>
<style>
  body { margin:0; font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif; background:#0f172a; color:#e2e8f0; }
  header { padding:28px 32px; background:linear-gradient(135deg,#0ea5e9,#4f46e5); color:#fff; }
  header h1 { margin:0 0 6px; font-size:24px; } header p { margin:0; opacity:.9; }
  nav { padding:16px 32px; display:flex; flex-wrap:wrap; gap:8px; border-bottom:1px solid #334155; }
  nav a { color:#7dd3fc; text-decoration:none; font-size:13px; border:1px solid #334155; border-radius:999px; padding:4px 10px; }
  section { padding:28px 32px; border-bottom:1px solid #1e293b; }
  h2 { margin:0 0 4px; font-size:18px; } .meta { color:#94a3b8; font-size:13px; margin-bottom:16px; }
  .telas { display:flex; gap:24px; flex-wrap:wrap; align-items:flex-start; }
  .tela { background:#1e293b; border:1px solid #334155; border-radius:12px; padding:10px; }
  .tela span { display:block; font-size:12px; color:#94a3b8; margin:0 0 8px 4px; }
  iframe { border:0; background:#fff; border-radius:6px; display:block; }
  details { margin-top:14px; } summary { cursor:pointer; color:#7dd3fc; font-size:13px; }
  pre { white-space:pre-wrap; background:#020617; border:1px solid #334155; border-radius:8px; padding:14px; font-size:12px; color:#cbd5e1; max-width:900px; }
</style></head><body>
<header><h1>AcademAI — prévia dos e-mails</h1><p>${itens.length} tipos de e-mail, com dados fictícios, no layout de computador e de celular. Gerado por backend/scripts/gerar-previa-emails.js.</p></header>
<nav>${itens.map((i) => `<a href="#${i.arquivo}">${esc(i.rotulo)}</a>`).join('')}</nav>
${itens.map((i) => `<section id="${i.arquivo}">
  <h2>${esc(i.rotulo)}</h2>
  <div class="meta">Assunto: <strong>${esc(i.assunto)}</strong> · Para: ${esc(i.para)} · Arquivos: ${i.arquivo}.html / ${i.arquivo}.txt</div>
  <div class="telas">
    <div class="tela"><span>Computador (640 px)</span><iframe title="${esc(i.rotulo)} — computador" width="640" height="900" srcdoc="${srcdoc(i.html)}"></iframe></div>
    <div class="tela"><span>Celular (375 px)</span><iframe title="${esc(i.rotulo)} — celular" width="375" height="1180" srcdoc="${srcdoc(i.html)}"></iframe></div>
  </div>
  <details><summary>Versão em texto simples</summary><pre>${esc(i.text)}</pre></details>
</section>`).join('\n')}
</body></html>`;
fs.writeFileSync(path.join(SAIDA, 'index.html'), indice, 'utf-8');
console.log(`✅ ${itens.length} prévias geradas em ${path.relative(process.cwd(), SAIDA)}`);
