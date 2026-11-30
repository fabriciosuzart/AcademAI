// Converte um e-mail ditado (transcrito pelo Whisper) em endereço.
//
// Exemplos: "Maria ponto Silva arroba alunos ponto unisanta ponto br." vira
// "maria.silva@alunos.unisanta.br"; "tê cê cê 2026 eng arroba gmail ponto com"
// vira "tcc2026eng@gmail.com".
//
// O Whisper base erra com frequência nomes de domínio ("academai" vira "academ
// mais"). Por isso o domínio é trocado pelo conhecido mais próximo, quando está
// perto o bastante de um deles: quem dita só precisa acertar a parte antes do "@".
import { levenshtein } from './comandosVoz';

/**
 * Domínios aceitos no cadastro (backend/validacao-cadastro.js, DOMINIOS_PADRAO),
 * mais o subdomínio dos alunos. Se a instituição mudar INSTITUTIONAL_EMAIL_DOMAINS
 * no backend, atualize esta lista também.
 */
export const DOMINIOS_CONHECIDOS = [
    'alunos.unisanta.br',
    'unisanta.br',
    'academai.com',
    'gmail.com',
    'outlook.com',
    'outlook.com.br',
];

/** Nomes de letras que não são palavras comuns: viram a letra em qualquer lugar. */
const LETRAS: Record<string, string> = {
    jota: 'j', aga: 'h', erre: 'r', efe: 'f', eme: 'm', ene: 'n', xis: 'x',
    ipsilon: 'y', dablio: 'w', dabliu: 'w', ka: 'k', gue: 'g', ge: 'g',
    be: 'b', ce: 'c', pe: 'p', te: 't', ve: 'v', ze: 'z',
};

/**
 * Nomes de letras que também são palavras comuns ("de", "que", "ele"...): só viram
 * letra quando estão no meio de uma soletração, ao lado de outra letra ou número.
 * Assim "pedro ponto de ponto souza" mantém o "de".
 */
const LETRAS_AMBIGUAS: Record<string, string> = {
    de: 'd', que: 'q', ele: 'l', esse: 's', e: 'e',
};

const NUMEROS: Record<string, string> = {
    zero: '0', um: '1', uma: '1', dois: '2', duas: '2', tres: '3', quatro: '4',
    cinco: '5', seis: '6', meia: '6', sete: '7', oito: '8', nove: '9',
};

const semAcento = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Token que faz parte de uma soletração: letra solta, número ou nome de letra/número. */
const ehSoletrado = (t: string) =>
    /^[a-z0-9]$/.test(t) || /^\d+$/.test(t) || t in LETRAS || t in NUMEROS;

/** Troca o domínio pelo conhecido mais próximo, se a diferença for pequena. */
export function corrigirDominio(dominio: string): string {
    let melhor: { dominio: string; distancia: number } | null = null;
    for (const conhecido of DOMINIOS_CONHECIDOS) {
        const distancia = levenshtein(dominio, conhecido);
        const limite = Math.max(2, Math.floor(conhecido.length * 0.2));
        if (distancia > limite) continue;
        if (!melhor || distancia < melhor.distancia
            || (distancia === melhor.distancia && conhecido.length > melhor.dominio.length)) {
            melhor = { dominio: conhecido, distancia };
        }
    }
    return melhor ? melhor.dominio : dominio;
}

/**
 * Sem "@" (o Whisper às vezes não escreve o "arroba"): se o texto termina
 * exatamente em ".dominio-conhecido", esse ponto vira o "@". Prefere o domínio
 * mais longo ("alunos.unisanta.br" antes de "unisanta.br").
 */
function inferirArroba(texto: string): string {
    const candidatos = [...DOMINIOS_CONHECIDOS].sort((a, b) => b.length - a.length);
    for (const dominio of candidatos) {
        const sufixo = '.' + dominio;
        if (texto.endsWith(sufixo) && texto.length > sufixo.length) {
            return texto.slice(0, -sufixo.length) + '@' + dominio;
        }
    }
    return texto;
}

export function formatarEmailFalado(transcricao: string): string {
    let t = semAcento(String(transcricao ?? '').toLowerCase()).trim();

    // "meu e-mail é ..." / "o email é ...": fica só o endereço.
    // Exige "o/meu" antes ou "é/:" depois, para não cortar endereços como "emailteste@...".
    t = t.replace(/^(?:(?:o|meu)\s+e-?\s?mail\s*(?:e\s+|eh\s+|:\s*)?|e-?\s?mail\s+(?:e|eh)\s+|e-?\s?mail\s*:\s*)/, '');

    // Símbolos falados. "arroba" também aparece colado ("alunoarrobaacadema").
    t = t.replace(/arroba|arouba|aroba/g, ' @ ');
    t = t.replace(/\b(?:a rouba|a roba|at sign)\b/g, ' @ ');
    t = t.replace(/\b(?:ponto|pontos|dot)\b/g, ' . ');
    t = t.replace(/ponto(?=(?:com|br)\b)/g, ' . ');
    t = t.replace(/\b(?:hifen|traco|dash)\b/g, ' - ');
    t = t.replace(/\b(?:underline|underscore)\b/g, ' _ ');

    // Pontuação da frase (vírgulas, ponto final do Whisper) não faz parte do e-mail.
    t = t.replace(/[,;:!?"'()]/g, ' ');

    const tokens = t.split(/\s+/).filter(Boolean);
    const convertidos = tokens.map((token, i) => {
        const limpo = token.replace(/\.+$/, '') || token;
        if (limpo in NUMEROS) return NUMEROS[limpo] + token.slice(limpo.length);
        if (limpo in LETRAS) return LETRAS[limpo] + token.slice(limpo.length);
        if (limpo in LETRAS_AMBIGUAS) {
            const vizinhoSoletrado = [tokens[i - 1], tokens[i + 1]].some((v) => v !== undefined && ehSoletrado(v));
            if (vizinhoSoletrado) return LETRAS_AMBIGUAS[limpo] + token.slice(limpo.length);
        }
        return token;
    });

    let email = convertidos.join('');
    email = email.replace(/(\d)\.(?=\d)/g, '$1');   // "2. 0. 2. 6" → "2026"
    email = email.replace(/\.{2,}/g, '.');
    email = email.replace(/[.\-_]*@[.\-_]*/g, '@');
    email = email.replace(/^[.\-_]+|[.\-_]+$/g, '');

    const arroba = email.indexOf('@');
    if (arroba === -1) return inferirArroba(email);

    const usuario = email.slice(0, arroba);
    const dominio = email.slice(arroba + 1).replace(/@/g, '');
    return `${usuario}@${corrigirDominio(dominio)}`;
}
