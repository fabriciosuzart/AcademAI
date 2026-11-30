import { describe, expect, it } from 'vitest';
import { pareceAlucinacao } from './transcricao';

describe('pareceAlucinacao', () => {
    it('reconhece o laço do Whisper', () => {
        // Saída real do Whisper base com áudio ruim no microfone do Assistente
        expect(pareceAlucinacao(' que o que é que é que é que é que é que é que é que é')).toBe(true);
        expect(pareceAlucinacao('obrigado obrigado obrigado obrigado obrigado obrigado obrigado obrigado')).toBe(true);
    });

    it('aceita frases normais, mesmo com palavras repetidas', () => {
        expect(pareceAlucinacao('Quais equipamentos estão disponíveis amanhã?')).toBe(false);
        expect(pareceAlucinacao('Sem um, dois, três.')).toBe(false);
        expect(pareceAlucinacao('um um um um')).toBe(false);
        expect(pareceAlucinacao('que é que é')).toBe(false);
        expect(pareceAlucinacao('')).toBe(false);
    });
});
