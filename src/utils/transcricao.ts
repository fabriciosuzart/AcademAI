// Conferências sobre o texto que o Whisper devolve.

/**
 * Repetições seguidas que caracterizam o laço do Whisper: 4 para trechos de 2 a 4
 * palavras e 8 para uma palavra só ("um um um um" pode ser uma senha 1111).
 */
const repeticoesDoLaco = (n: number) => Math.max(4, Math.ceil(8 / n));

/**
 * true quando a transcrição é o laço típico do Whisper em áudio ruim: o mesmo
 * trecho de 1 a 4 palavras repetido várias vezes seguidas ("que é que é que é...").
 * Esse texto não deve virar comando nem mensagem no chat.
 */
export function pareceAlucinacao(texto: string): boolean {
    const palavras = texto
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean);

    for (let n = 1; n <= 4; n++) {
        const minimo = repeticoesDoLaco(n);
        for (let inicio = 0; inicio + n * minimo <= palavras.length; inicio++) {
            const trecho = palavras.slice(inicio, inicio + n).join(' ');
            let repeticoes = 1;
            while (palavras.slice(inicio + repeticoes * n, inicio + (repeticoes + 1) * n).join(' ') === trecho) {
                repeticoes++;
                if (repeticoes >= minimo) return true;
            }
        }
    }
    return false;
}
