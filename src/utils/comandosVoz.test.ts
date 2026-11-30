import { describe, expect, it } from 'vitest';
import { fuzzyIncludes, levenshtein } from './comandosVoz';

describe('levenshtein', () => {
    it('conta inserções, remoções e trocas', () => {
        expect(levenshtein('casa', 'casa')).toBe(0);
        expect(levenshtein('casa', 'cada')).toBe(1);
        expect(levenshtein('casa', 'casas')).toBe(1);
        expect(levenshtein('', 'abc')).toBe(3);
    });
});

describe('fuzzyIncludes', () => {
    it('palavra-chave curta só vale como palavra inteira', () => {
        // Transcrição ruim de "meu e-mail" no login: não pode abrir o Assistente.
        expect(fuzzyIncludes('louie meia', 'ia')).toBe(false);
        expect(fuzzyIncludes('quero falar com a ia', 'ia')).toBe(true);
        expect(fuzzyIncludes('ia', 'ia')).toBe(true);
        expect(fuzzyIncludes('abrir o chat', 'chat')).toBe(true);
        expect(fuzzyIncludes('chatice', 'chat')).toBe(false);
    });

    it('palavra-chave longa vale por trecho', () => {
        expect(fuzzyIncludes('ver os equipamentos', 'equipamento')).toBe(true);
        expect(fuzzyIncludes('abrir disponibilidade', 'disponibilidade')).toBe(true);
    });

    it('palavra-chave longa aceita pequenos erros de transcrição', () => {
        expect(fuzzyIncludes('abrir disponibilidadi', 'disponibilidade')).toBe(true);
        expect(fuzzyIncludes('ir para equipamentus', 'equipamentos')).toBe(true);
        expect(fuzzyIncludes('e so nivilidade', 'disponibilidade')).toBe(false);
    });

    it('"contato" não casa com "conta"', () => {
        expect(fuzzyIncludes('abrir contato', 'conta')).toBe(false);
    });
});
