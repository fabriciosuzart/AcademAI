// Casamento de comandos de voz (VoiceNavigator).
//
// Fica fora do componente para poder ser testado sozinho (comandosVoz.test.ts).

/** Distância de Levenshtein: quantas inserções, remoções ou trocas levam `a` a `b`. */
export function levenshtein(a: string, b: string): number {
    const m = a.length, n = b.length;
    const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
        Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
    );
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            dp[i][j] = a[i - 1] === b[j - 1]
                ? dp[i - 1][j - 1]
                : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
        }
    }
    return dp[m][n];
}

/** Até este tamanho, a palavra-chave só vale como palavra inteira e sem erro. */
const TAMANHO_PALAVRA_CURTA = 4;

const escaparRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * true se o texto (já em minúsculas, sem acento e sem pontuação) contém a palavra-chave.
 *
 * - Palavras-chave curtas ("ia", "chat", "home") só valem como palavra inteira. Antes
 *   bastava aparecer dentro de outra palavra: "meia" continha "ia", e uma transcrição
 *   ruim como "louie meia" levava o usuário ao Assistente no meio do login.
 * - As demais valem por trecho ("equipamento" dentro de "equipamentos") ou com até 1
 *   (palavras de 5 letras) ou 2 erros, comparando grupos de palavras do mesmo tamanho.
 */
export function fuzzyIncludes(text: string, keyword: string): boolean {
    if (keyword.length <= TAMANHO_PALAVRA_CURTA) {
        return new RegExp(`(^|\\s)${escaparRegex(keyword)}(\\s|$)`).test(text);
    }

    if (text.includes(keyword)) {
        // Evitar que "contato" seja pego pela palavra-chave "conta"
        if (keyword === 'conta' && text.includes('contato')) return false;
        return true;
    }

    const textWords = text.split(/\s+/);
    const keyWordsCount = keyword.split(/\s+/).length;
    const threshold = keyword.length <= 5 ? 1 : 2;

    for (let i = 0; i <= textWords.length - keyWordsCount; i++) {
        const slice = textWords.slice(i, i + keyWordsCount).join(' ');
        if (levenshtein(slice, keyword) <= threshold) {
            return true;
        }
    }
    return false;
}
