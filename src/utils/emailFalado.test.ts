import { describe, expect, it } from 'vitest';
import { corrigirDominio, formatarEmailFalado } from './emailFalado';

describe('formatarEmailFalado', () => {
    it.each([
        // Transcrição que já sai como endereço
        ['aluno1@academai.com', 'aluno1@academai.com'],
        ['maria.silva@alunos.unisanta.br', 'maria.silva@alunos.unisanta.br'],
        // Ponto final e vírgulas que o Whisper coloca na frase
        ['Aluno 1 arroba academai ponto com.', 'aluno1@academai.com'],
        ['Prof arroba academai.com.', 'prof@academai.com'],
        ['Ana arroba gmail ponto com.', 'ana@gmail.com'],
        ['Ana, arroba, Gmail, ponto com.', 'ana@gmail.com'],
        // Números falados e soletração
        ['aluno um arroba academai ponto com', 'aluno1@academai.com'],
        ['TCC 2026 ENG arroba gmail.com.', 'tcc2026eng@gmail.com'],
        ['tê cê cê 2026 eng arroba gmail ponto com', 'tcc2026eng@gmail.com'],
        ['tê cê cê dois zero dois seis e ene gê arroba gmail ponto com', 'tcc2026eng@gmail.com'],
        // Letras dobradas e acentos
        ['Anna ponto Costa arroba alunos ponto unisanta ponto br', 'anna.costa@alunos.unisanta.br'],
        ['João ponto Rossi arroba unisanta ponto br', 'joao.rossi@unisanta.br'],
        // "de" de sobrenome não vira a letra d
        ['Pedro ponto de ponto Souza arroba alunos ponto unisanta ponto br', 'pedro.de.souza@alunos.unisanta.br'],
        ['Maria ponto Silva arroba alunos ponto unisanta ponto br.', 'maria.silva@alunos.unisanta.br'],
        // Prefixo falado antes do endereço
        ['Meu e-mail é ana arroba gmail ponto com', 'ana@gmail.com'],
        ['O email é joao arroba gmail ponto com.', 'joao@gmail.com'],
        // ...mas um endereço que começa com "email" fica inteiro
        ['emailteste arroba gmail ponto com', 'emailteste@gmail.com'],
    ])('"%s" → %s', (falado, esperado) => {
        expect(formatarEmailFalado(falado)).toBe(esperado);
    });

    it.each([
        // Transcrições reais do Whisper base nos testes com voz: o domínio é recuperado
        ['Alumum arroba acade mais ponto com.', 'alumum@academai.com'],
        ['Alunoarrobaacadema.com', 'aluno@academai.com'],
        ['O email é alunumarrobaacadema.com', 'alunum@academai.com'],
        ['Professor Arroba, academ mais.com', 'professor@academai.com'],
        ['Ana a roba gmail ponto com', 'ana@gmail.com'],
    ])('domínio deformado pelo Whisper: "%s" → %s', (falado, esperado) => {
        expect(formatarEmailFalado(falado)).toBe(esperado);
    });

    it('sem "arroba", usa o domínio conhecido no fim do texto (o mais longo)', () => {
        expect(formatarEmailFalado('maria.silva.alunos.unisanta.br')).toBe('maria.silva@alunos.unisanta.br');
        expect(formatarEmailFalado('joao.rossi.unisanta.br')).toBe('joao.rossi@unisanta.br');
    });

    it('não força um domínio desconhecido nem inventa o "@"', () => {
        expect(formatarEmailFalado('contato arroba empresa ponto com ponto br')).toBe('contato@empresa.com.br');
        expect(formatarEmailFalado('maria silva')).toBe('mariasilva');
        expect(formatarEmailFalado('')).toBe('');
    });
});

describe('corrigirDominio', () => {
    it('mantém o domínio exato, inclusive o dos professores', () => {
        expect(corrigirDominio('unisanta.br')).toBe('unisanta.br');
        expect(corrigirDominio('alunos.unisanta.br')).toBe('alunos.unisanta.br');
        expect(corrigirDominio('gmail.com')).toBe('gmail.com');
    });

    it('corrige pequenas diferenças', () => {
        expect(corrigirDominio('academais.com')).toBe('academai.com');
        expect(corrigirDominio('gmeil.com')).toBe('gmail.com');
        expect(corrigirDominio('alohnus.unisanta.br')).toBe('alunos.unisanta.br');
    });

    it('deixa como está o que não se parece com nenhum conhecido', () => {
        expect(corrigirDominio('empresa.com.br')).toBe('empresa.com.br');
    });
});
