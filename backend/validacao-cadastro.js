// backend/validacao-cadastro.js — validacao de cadastro (RF01), lado servidor.
//
// O frontend (Cadastro.tsx) ja avisa o usuario, mas a checagem do cliente e
// so conveniencia: uma chamada direta a POST /api/register a ignora por
// completo. A regra que vale mora aqui.
//
// RF01: "e-mail institucional (com validacao de formato e verificacao de
// dominio institucional) e senha (minimo 8 caracteres, letras e numeros)".
//
// Os dominios aceitos sao parametrizaveis (o documento enfatiza configuracao
// sem tocar no codigo): INSTITUTIONAL_EMAIL_DOMAINS (lista separada por
// virgula) substitui o padrao. O padrao vale em qualquer maquina sem
// configuracao: unisanta.br (inclui alunos.unisanta.br), gmail.com e
// outlook.com/outlook.com.br, alem de academai.com, das contas do seed.
// Subdominios sao aceitos (ex.: alunos.unisanta.br).
export const DOMINIOS_PADRAO = 'academai.com,unisanta.br,gmail.com,outlook.com,outlook.com.br';

export const DOMINIOS_INSTITUCIONAIS = (process.env.INSTITUTIONAL_EMAIL_DOMAINS || DOMINIOS_PADRAO)
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);

const RE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Retorna uma mensagem de erro (string) se invalido, ou null se valido.
export function validarEmailInstitucional(email) {
    if (typeof email !== 'string' || !RE_EMAIL.test(email)) {
        return 'Informe um e-mail válido.';
    }
    const dominio = email.split('@')[1].toLowerCase();
    const permitido = DOMINIOS_INSTITUCIONAIS.some(
        (d) => dominio === d || dominio.endsWith('.' + d)
    );
    if (!permitido) {
        return `Use um e-mail de um destes domínios: ${DOMINIOS_INSTITUCIONAIS.join(', ')}.`;
    }
    return null;
}

export function validarSenha(senha) {
    if (typeof senha !== 'string' || senha.length < 8) {
        return 'A senha deve ter no mínimo 8 caracteres.';
    }
    if (!/[A-Za-z]/.test(senha) || !/[0-9]/.test(senha)) {
        return 'A senha deve conter letras e números.';
    }
    return null;
}
