// Template-base dos e-mails do AcademAI (HTML + texto simples).
//
// Todos os e-mails passam por aqui (notificacoes.js → enviarEmail), para que a
// identidade visual fique num lugar só. Regras de compatibilidade seguidas:
// - layout em <table> com estilos inline (Gmail e Outlook ignoram boa parte do CSS);
// - nenhuma imagem, fonte ou folha de estilo externa (o sistema pode rodar em
//   rede institucional ou sem internet): a marca é tipográfica;
// - largura máxima de 600 px, fluida no celular (bloco @media e, no Outlook
//   desktop, uma tabela fixa via comentário condicional MSO);
// - botão "à prova de falhas": a cor fica na célula da tabela, não só no link;
// - versão em texto simples gerada a partir dos mesmos dados.
//
// As cores vêm de src/index.css (sky → indigo sobre slate) e dos estados do
// sistema (verde = aprovada, vermelho = rejeitada, âmbar = pendente...).

import { URL } from 'url';

/** Escapa texto para HTML. (Cópia local para o template não depender de notificacoes.js.) */
function esc(texto) {
    return String(texto ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const MARCA = Object.freeze({
    nome: 'AcademAI',
    subtitulo: 'Sistema de Reservas do Laboratório',
    azul: '#0ea5e9',    // --brand-1
    indigo: '#4f46e5',  // --brand-2
    fundoCabecalho: '#0f172a', // --bg
    fundo: '#f1f5f9',   // slate-100
    cartao: '#ffffff',
    borda: '#e2e8f0',   // slate-200
    texto: '#0f172a',
    texto2: '#334155',  // slate-700
    textoSuave: '#64748b', // slate-500
    fonte: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
});

/**
 * Variantes visuais por situação. `rotulo` aparece no selo do topo do cartão e
 * no texto simples; `simbolo` é um caractere comum (sem emoji colorido, que o
 * Outlook desktop desenha mal).
 */
export const VARIANTES = Object.freeze({
    aprovada: { rotulo: 'Aprovada', simbolo: '✓', cor: '#047857', fundo: '#ecfdf5', borda: '#10b981' },
    rejeitada: { rotulo: 'Rejeitada', simbolo: '✕', cor: '#b91c1c', fundo: '#fef2f2', borda: '#ef4444' },
    cancelada: { rotulo: 'Cancelada', simbolo: '⊘', cor: '#334155', fundo: '#f1f5f9', borda: '#64748b' },
    pendente: { rotulo: 'Pendente', simbolo: '◷', cor: '#b45309', fundo: '#fffbeb', borda: '#f59e0b' },
    concluida: { rotulo: 'Concluída', simbolo: '✓', cor: '#1d4ed8', fundo: '#eff6ff', borda: '#3b82f6' },
    seguranca: { rotulo: 'Segurança', simbolo: '●', cor: '#4338ca', fundo: '#eef2ff', borda: '#4f46e5' },
    info: { rotulo: 'Aviso', simbolo: '•', cor: '#0369a1', fundo: '#f0f9ff', borda: '#0ea5e9' },
});

const DIAS_SEMANA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

/** "2026-12-03" → "03/12/2026 (quinta-feira)". Outros formatos voltam como vieram. */
export function formatarData(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? ''));
    if (!m) return String(iso ?? '');
    const dia = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay();
    return `${m[3]}/${m[2]}/${m[1]} (${DIAS_SEMANA[dia]})`;
}

/** "10:00" + "11:30" → "10:00 às 11:30"; sem término, só o início. */
export function formatarHorario(inicio, fim) {
    if (!inicio) return '';
    return fim ? `${inicio} às ${fim}` : String(inicio);
}

/** Só deixa passar links http(s); qualquer outra coisa vira null (sem botão). */
function urlSegura(url) {
    try {
        const u = new URL(String(url));
        return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:' ? u.toString() : null;
    } catch {
        return null;
    }
}

/** Converte o HTML simples do corpo (p, br, strong, hr) em texto puro. */
export function htmlParaTexto(html) {
    return String(html ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|h\d|li|tr)>/gi, '\n')
        .replace(/<hr\s*\/?>/gi, '\n----\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .split('\n').map((l) => l.trim()).join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** Selo de status (tabela, para o Outlook respeitar fundo e borda). */
function selo(v) {
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;">
  <tr><td style="background-color:${v.fundo};border:1px solid ${v.borda};border-radius:999px;padding:4px 12px;font-family:${MARCA.fonte};font-size:12px;line-height:16px;font-weight:700;color:${v.cor};letter-spacing:.3px;text-transform:uppercase;">${esc(v.simbolo)}&nbsp;&nbsp;${esc(v.rotulo)}</td></tr>
</table>`;
}

function blocoDestaque(destaque, v) {
    if (!destaque?.valor) return '';
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 4px 0;">
  <tr><td style="background-color:${v.fundo};border:1px dashed ${v.borda};border-radius:10px;padding:16px;text-align:center;font-family:${MARCA.fonte};">
    <div style="font-size:12px;line-height:16px;color:${MARCA.textoSuave};text-transform:uppercase;letter-spacing:.6px;margin-bottom:6px;">${esc(destaque.rotulo || '')}</div>
    <div style="font-family:Consolas,'Courier New',monospace;font-size:24px;line-height:32px;font-weight:700;color:${v.cor};letter-spacing:2px;word-break:break-all;">${esc(destaque.valor)}</div>
  </td></tr>
</table>`;
}

function blocoDetalhes(detalhes, v) {
    const linhas = (detalhes || []).filter((d) => d && d.valor !== undefined && d.valor !== null && String(d.valor).trim() !== '');
    if (!linhas.length) return '';
    const tr = linhas.map((d, i) => `
    <tr>
      <td class="det-rotulo" valign="top" style="padding:10px 12px;${i ? `border-top:1px solid ${MARCA.borda};` : ''}font-family:${MARCA.fonte};font-size:13px;line-height:20px;color:${MARCA.textoSuave};width:38%;">${esc(d.rotulo)}</td>
      <td class="det-valor" valign="top" style="padding:10px 12px;${i ? `border-top:1px solid ${MARCA.borda};` : ''}font-family:${MARCA.fonte};font-size:14px;line-height:20px;color:${MARCA.texto};font-weight:600;">${esc(d.valor)}</td>
    </tr>`).join('');
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 4px 0;border:1px solid ${MARCA.borda};border-left:4px solid ${v.borda};border-radius:8px;border-collapse:separate;background-color:#f8fafc;">${tr}
</table>`;
}

function blocoBotao(acao) {
    const url = acao?.url ? urlSegura(acao.url) : null;
    if (!url || !acao.texto) return '';
    const u = esc(url);
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" class="botao" style="margin:28px 0 8px 0;border-collapse:separate;">
  <tr><td align="center" bgcolor="${MARCA.indigo}" style="background-color:${MARCA.indigo};background-image:linear-gradient(135deg,${MARCA.azul},${MARCA.indigo});border-radius:8px;">
    <a href="${u}" target="_blank" style="display:inline-block;padding:13px 28px;font-family:${MARCA.fonte};font-size:15px;line-height:20px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:8px;border:1px solid ${MARCA.indigo};">${esc(acao.texto)}</a>
  </td></tr>
</table>${url.startsWith('mailto:') ? '' : `
<p style="margin:8px 0 0 0;font-family:${MARCA.fonte};font-size:12px;line-height:18px;color:${MARCA.textoSuave};">Se o botão não funcionar, copie e cole no navegador:<br><a href="${u}" target="_blank" style="color:${MARCA.azul};word-break:break-all;">${esc(url)}</a></p>`}`;
}

/**
 * Monta o e-mail. Todos os campos são texto puro (escapados aqui), exceto
 * `mensagemHtml`, que já chega escapado (é o corpo que as rotas sempre montaram).
 *
 * @param {object} p
 * @param {string} p.assunto        assunto (vai no <title>)
 * @param {keyof VARIANTES} [p.variante='info']
 * @param {string} [p.titulo]       título grande do cartão (padrão: o assunto)
 * @param {string} [p.saudacao]     ex.: "Olá, Ana,"
 * @param {string} [p.mensagemHtml] corpo principal, HTML já escapado
 * @param {string} [p.mensagemTexto] corpo em texto puro (padrão: derivado do HTML)
 * @param {{rotulo:string, valor:string}} [p.destaque] valor em evidência (ex.: senha temporária)
 * @param {{rotulo:string, valor:string}[]} [p.detalhes] linhas de informação
 * @param {{texto:string, url:string}} [p.acao] botão de ação
 * @param {string} [p.observacao]   nota em letra menor depois do conteúdo
 * @param {string} [p.motivoRodape] por que a pessoa recebeu o e-mail
 * @param {string} [p.urlSistema]   link "Acessar o AcademAI" do rodapé
 * @returns {{ html: string, text: string }}
 */
export function montarEmail({
    assunto = 'AcademAI',
    variante = 'info',
    titulo,
    saudacao,
    mensagemHtml = '',
    mensagemTexto,
    destaque,
    detalhes = [],
    acao,
    observacao,
    motivoRodape = 'Você recebeu esta mensagem porque possui cadastro no AcademAI.',
    urlSistema,
} = {}) {
    const v = VARIANTES[variante] || VARIANTES.info;
    const tituloFinal = titulo || String(assunto).replace(/^[^\p{L}\p{N}[]+/u, '').trim() || 'AcademAI';
    const corpoTexto = mensagemTexto ?? htmlParaTexto(mensagemHtml);
    const preheader = corpoTexto.replace(/\s+/g, ' ').slice(0, 140);
    const urlRodape = urlSistema ? urlSegura(urlSistema) : null;
    const ano = new Date().getFullYear();

    const html = `<!DOCTYPE html>
<html lang="pt-BR" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(assunto)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>
  body { margin:0; padding:0; width:100% !important; -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
  table { border-collapse:collapse; mso-table-lspace:0pt; mso-table-rspace:0pt; }
  a { color:${MARCA.azul}; }
  @media only screen and (max-width:620px) {
    .container { width:100% !important; }
    .px { padding-left:20px !important; padding-right:20px !important; }
    .titulo { font-size:22px !important; line-height:28px !important; }
    .botao, .botao td { width:100% !important; }
    .botao a { display:block !important; text-align:center !important; }
    .det-rotulo, .det-valor { display:block !important; width:auto !important; }
    .det-valor { border-top:0 !important; padding-top:0 !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:${MARCA.fundo};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${MARCA.fundo};opacity:0;">${esc(preheader)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${MARCA.fundo}" style="background-color:${MARCA.fundo};">
<tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
<table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">

  <!-- Cabeçalho -->
  <tr><td class="px" bgcolor="${MARCA.fundoCabecalho}" style="background-color:${MARCA.fundoCabecalho};border-radius:12px 12px 0 0;padding:22px 32px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td style="font-family:${MARCA.fonte};font-size:22px;line-height:28px;font-weight:800;color:#ffffff;letter-spacing:-.3px;">Academ<span style="color:#38bdf8;">AI</span></td>
      <td align="right" style="font-family:${MARCA.fonte};font-size:12px;line-height:16px;color:#94a3b8;">${esc(MARCA.subtitulo)}</td>
    </tr></table>
  </td></tr>
  <tr><td height="4" bgcolor="${MARCA.azul}" style="height:4px;line-height:4px;font-size:4px;background-color:${MARCA.azul};background-image:linear-gradient(90deg,${MARCA.azul},${MARCA.indigo});">&nbsp;</td></tr>

  <!-- Conteúdo -->
  <tr><td class="px" bgcolor="${MARCA.cartao}" style="background-color:${MARCA.cartao};padding:32px;border-left:1px solid ${MARCA.borda};border-right:1px solid ${MARCA.borda};">
    ${selo(v)}
    <h1 class="titulo" style="margin:16px 0 8px 0;font-family:${MARCA.fonte};font-size:24px;line-height:32px;font-weight:800;color:${MARCA.texto};">${esc(tituloFinal)}</h1>
    ${saudacao ? `<p style="margin:16px 0 0 0;font-family:${MARCA.fonte};font-size:15px;line-height:24px;color:${MARCA.texto2};">${esc(saudacao)}</p>` : ''}
    ${mensagemHtml ? `<div style="margin:12px 0 0 0;font-family:${MARCA.fonte};font-size:15px;line-height:24px;color:${MARCA.texto2};">${mensagemHtml}</div>` : ''}
    ${blocoDestaque(destaque, v)}
    ${blocoDetalhes(detalhes, v)}
    ${blocoBotao(acao)}
    ${observacao ? `<p style="margin:24px 0 0 0;padding-top:16px;border-top:1px solid ${MARCA.borda};font-family:${MARCA.fonte};font-size:13px;line-height:20px;color:${MARCA.textoSuave};">${esc(observacao)}</p>` : ''}
  </td></tr>

  <!-- Rodapé -->
  <tr><td class="px" bgcolor="#f8fafc" style="background-color:#f8fafc;border:1px solid ${MARCA.borda};border-radius:0 0 12px 12px;padding:20px 32px;font-family:${MARCA.fonte};font-size:12px;line-height:18px;color:${MARCA.textoSuave};">
    <strong style="color:${MARCA.texto2};">${esc(MARCA.nome)}</strong> · ${esc(MARCA.subtitulo)}<br>
    Mensagem automática — por favor, não responda a este e-mail.${urlRodape ? ` <a href="${esc(urlRodape)}" target="_blank" style="color:${MARCA.azul};text-decoration:underline;">Acessar o AcademAI</a>` : ''}<br>
    ${esc(motivoRodape)}<br>
    <span style="color:#94a3b8;">© ${ano} AcademAI</span>
  </td></tr>

</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;

    // ── Versão em texto simples ─────────────────────────────────────────
    const partes = [
        `${MARCA.nome} — ${MARCA.subtitulo}`,
        '='.repeat(48),
        `[${v.rotulo.toUpperCase()}] ${tituloFinal}`,
        '',
    ];
    if (saudacao) partes.push(saudacao, '');
    if (corpoTexto) partes.push(corpoTexto, '');
    if (destaque?.valor) partes.push(`${destaque.rotulo || 'Destaque'}: ${destaque.valor}`, '');
    const linhas = (detalhes || []).filter((d) => d && d.valor !== undefined && d.valor !== null && String(d.valor).trim() !== '');
    if (linhas.length) partes.push(...linhas.map((d) => `- ${d.rotulo}: ${d.valor}`), '');
    const urlAcao = acao?.url ? urlSegura(acao.url) : null;
    if (urlAcao && acao.texto) partes.push(`${acao.texto}: ${urlAcao}`, '');
    if (observacao) partes.push(observacao, '');
    partes.push(
        '--',
        `${MARCA.nome} · Mensagem automática — por favor, não responda a este e-mail.`,
        motivoRodape,
    );
    if (urlRodape) partes.push(`Acessar o AcademAI: ${urlRodape}`);

    return { html, text: partes.join('\n') };
}
