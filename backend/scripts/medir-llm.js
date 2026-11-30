/* Desempenho do LLM no Ollama: tokens/s, tempo até o 1º token, carga a frio e RAM do modelo
 * (TCC p.15 — comparação de modelos, SS15; p.67 — tokens/s, SS43).
 *
 * Copie para backend/scripts/ e adicione ao backend/package.json, em "scripts":
 *   "medir-llm": "node scripts/medir-llm.js"
 *
 * Uso (dentro de backend/, com o Ollama rodando; o backend NÃO precisa estar de pé):
 *   npm run medir-llm
 *   npm run medir-llm -- --modelos llama3.2:1b,llama3.2,qwen2.5:3b --repeticoes 3
 *   npm run medir-llm -- --num-ctx 4096 --temperatura 0 --num-predict 200
 *
 * Cada modelo precisa já estar baixado (ollama pull <modelo>, uma vez, com internet).
 * Para cada modelo: 1 chamada de aquecimento (a carga a frio é registrada à parte) e
 * depois `repeticoes` rodadas sobre as perguntas. Usa streaming, como o chat do sistema.
 * Os tempos de geração vêm do próprio Ollama (eval_count / eval_duration).
 * O contexto é SIMULADO: trechos dos documentos de backend/documents (.md/.txt), só para
 * dar ao modelo um prompt de tamanho parecido com o do RAG. Não mede a qualidade da resposta.
 * Saída: docs/medicoes/llm-<data>.json, .md e .csv (uma linha por chamada)
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import {
    BACKEND_DIR, lerArgumentos, ambiente, media, mediana, tabelaMd, tabelaAmbiente, salvarRelatorio,
} from './util.js';

const PERGUNTAS = [
    'Qual é a tolerância de atraso de uma reserva?',
    'Quais equipamentos exigem treinamento?',
    'Posso entrar no laboratório de bermuda?',
    'Quantas máquinas o laboratório tem?',
    'Como faço para cancelar uma reserva?',
    'Qual é o horário disponível para reservas?',
];

const args = lerArgumentos({
    url: 'http://127.0.0.1:11434',
    modelos: 'llama3.2',
    repeticoes: '2',
    'num-predict': '200',
    temperatura: '0',
    contexto: '4000',
});
const modelos = String(args.modelos).split(',').map(m => m.trim()).filter(Boolean);
const repeticoes = Math.max(1, parseInt(args.repeticoes, 10) || 2);
const numPredict = parseInt(args['num-predict'], 10) || 200;
const temperatura = Number(args.temperatura);
const numCtx = args['num-ctx'] ? parseInt(args['num-ctx'], 10) : null;
const contextoChars = parseInt(args.contexto, 10) || 0;

const s = (ns) => (ns || 0) / 1e9;
const comTag = (m) => (m.includes(':') ? m : `${m}:latest`);

function commit() {
    try {
        return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: BACKEND_DIR, encoding: 'utf-8' }).trim();
    } catch {
        return 'desconhecido';
    }
}

/** Texto de apoio simulando o contexto do RAG (primeiros caracteres dos .md/.txt do acervo). */
function lerContexto(limite) {
    if (!limite) return '';
    const pasta = path.join(BACKEND_DIR, 'documents');
    if (!fs.existsSync(pasta)) return '';
    let texto = '';
    for (const nome of fs.readdirSync(pasta).sort()) {
        if (!/\.(md|txt)$/i.test(nome)) continue;
        texto += fs.readFileSync(path.join(pasta, nome), 'utf-8').replace(/\s+/g, ' ') + '\n';
        if (texto.length >= limite) break;
    }
    return texto.slice(0, limite);
}

async function chamar(modelo, mensagens) {
    const opcoes = { temperature: temperatura, num_predict: numPredict };
    if (numCtx) opcoes.num_ctx = numCtx;
    const inicio = performance.now();
    const resp = await fetch(`${args.url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelo, messages: mensagens, stream: true, options: opcoes }),
    });
    if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);

    const decoder = new TextDecoder();
    let buffer = '', texto = '', primeiro = null, final = null;
    const tratar = (linha) => {
        if (!linha.trim()) return;
        const obj = JSON.parse(linha);
        if (obj.error) throw new Error(obj.error);
        const conteudo = obj.message?.content || '';
        if (conteudo && primeiro === null) primeiro = performance.now() - inicio;
        texto += conteudo;
        if (obj.done) final = obj;
    };
    for await (const pedaco of resp.body) {
        buffer += decoder.decode(pedaco, { stream: true });
        let i;
        while ((i = buffer.indexOf('\n')) >= 0) {
            tratar(buffer.slice(0, i));
            buffer = buffer.slice(i + 1);
        }
    }
    tratar(buffer);
    const total = performance.now() - inicio;
    if (!final) throw new Error('A resposta terminou sem o resumo final (done) do Ollama.');
    return {
        texto,
        primeiro_token_s: (primeiro ?? total) / 1000,
        total_s: total / 1000,
        carga_modelo_s: s(final.load_duration),
        tokens_prompt: final.prompt_eval_count || 0,
        prompt_s: s(final.prompt_eval_duration),
        tokens_gerados: final.eval_count || 0,
        geracao_s: s(final.eval_duration),
    };
}

async function descreverModelo(modelo) {
    try {
        const r = await fetch(`${args.url}/api/tags`);
        const m = (await r.json()).models?.find(x => x.name === comTag(modelo) || x.model === comTag(modelo));
        if (!m) return null;
        return {
            id: String(m.digest || '').slice(0, 12),
            tamanho_gb: +(m.size / 1024 ** 3).toFixed(2),
            parametros: m.details?.parameter_size || '—',
            quantizacao: m.details?.quantization_level || '—',
        };
    } catch {
        return null;
    }
}

async function memoriaDoModelo(modelo) {
    try {
        const r = await fetch(`${args.url}/api/ps`);
        const m = (await r.json()).models?.find(x => x.name === comTag(modelo) || x.model === comTag(modelo));
        if (!m) return { ram_mb: null, vram_mb: null };
        return {
            ram_mb: Math.round((m.size - (m.size_vram || 0)) / 1024 ** 2),
            vram_mb: Math.round((m.size_vram || 0) / 1024 ** 2),
        };
    } catch {
        return { ram_mb: null, vram_mb: null };
    }
}

const descarregar = (modelo) => fetch(`${args.url}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelo, keep_alive: 0 }),
}).catch(() => null);

async function main() {
    const amb = await ambiente();
    if (amb.ollama === 'não detectado') throw new Error('Ollama não está respondendo em 127.0.0.1:11434.');
    const contexto = lerContexto(contextoChars);
    if (contextoChars && !contexto) console.warn('⚠️  Sem .md/.txt em backend/documents: o prompt vai sem contexto simulado.');

    // O marcador no início deixa cada prompt diferente desde o primeiro token: sem ele o Ollama
    // reaproveita o cache do prefixo (mesmo contexto) e o tempo até o 1º token fica otimista demais.
    let sequencia = 0;
    const montar = (pergunta) => [
        { role: 'system', content: `[consulta ${Date.now()}-${++sequencia}] Responda em português, usando o CONTEXTO ` +
            'quando ele tiver a informação, em 3 a 5 frases. Se não tiver, diga que não encontrou.' },
        { role: 'user', content: `CONTEXTO:\n${contexto || '(vazio)'}\n\nPERGUNTA: ${pergunta}` },
    ];

    const linhas = [];
    const resumo = [];
    const respostas = [];

    for (const modelo of modelos) {
        const info = await descreverModelo(modelo);
        if (!info) {
            console.warn(`⚠️  ${modelo} não está instalado (ollama pull ${modelo}). Pulando.`);
            continue;
        }
        console.log(`\n▶ ${modelo} (${info.parametros}, ${info.quantizacao})`);

        await descarregar(modelo); // garante carga a frio real
        const frio = await chamar(modelo, montar(PERGUNTAS[0]));
        console.log(`  carga a frio: ${frio.carga_modelo_s.toFixed(2)} s`);

        const medidas = [];
        for (let r = 1; r <= repeticoes; r++) {
            for (let q = 0; q < PERGUNTAS.length; q++) {
                const m = await chamar(modelo, montar(PERGUNTAS[q]));
                const tokS = m.geracao_s > 0 ? m.tokens_gerados / m.geracao_s : 0;
                const promptS = m.prompt_s > 0 ? m.tokens_prompt / m.prompt_s : 0;
                medidas.push({ ...m, tokS, promptS });
                linhas.push({
                    modelo, rodada: r, pergunta_id: q + 1,
                    tokens_prompt: m.tokens_prompt, tokens_gerados: m.tokens_gerados,
                    tokens_por_s: +tokS.toFixed(2), prompt_tokens_por_s: +promptS.toFixed(1),
                    primeiro_token_s: +m.primeiro_token_s.toFixed(2), total_s: +m.total_s.toFixed(2),
                });
                if (r === 1) respostas.push({ modelo, pergunta: PERGUNTAS[q], resposta: m.texto.trim() });
                process.stdout.write(`  rodada ${r}/${repeticoes} pergunta ${q + 1}/${PERGUNTAS.length}: ${tokS.toFixed(1)} tok/s\r`);
            }
        }
        console.log();
        const mem = await memoriaDoModelo(modelo);
        await descarregar(modelo);

        resumo.push({
            modelo, parametros: info.parametros, quantizacao: info.quantizacao, id: info.id, tamanho_gb: info.tamanho_gb,
            carga_a_frio_s: +frio.carga_modelo_s.toFixed(2),
            tokens_por_s_mediana: +mediana(medidas.map(m => m.tokS)).toFixed(2),
            tokens_por_s_media: media(medidas.map(m => m.tokS)),
            tokens_por_s_minimo: +Math.min(...medidas.map(m => m.tokS)).toFixed(2),
            prompt_tokens_por_s_mediana: +mediana(medidas.map(m => m.promptS)).toFixed(1),
            primeiro_token_mediana_s: +mediana(medidas.map(m => m.primeiro_token_s)).toFixed(2),
            total_mediana_s: +mediana(medidas.map(m => m.total_s)).toFixed(2),
            tokens_prompt_medio: Math.round(media(medidas.map(m => m.tokens_prompt))),
            tokens_gerados_medio: Math.round(media(medidas.map(m => m.tokens_gerados))),
            memoria_modelo_mb: mem.ram_mb == null ? null : mem.ram_mb + mem.vram_mb,
            ram_modelo_mb: mem.ram_mb, vram_modelo_mb: mem.vram_mb,
            chamadas: medidas.length,
        });
        console.log(resumo.at(-1));
    }
    if (!resumo.length) throw new Error('Nenhum modelo medido. Confira "ollama list".');

    const config = {
        commit: commit(), modelos, repeticoes, perguntas: PERGUNTAS.length, num_predict: numPredict,
        temperatura, num_ctx: numCtx ?? 'padrão do Ollama', contexto_simulado_caracteres: contexto.length,
    };
    const md = [
        '# Desempenho do LLM no Ollama',
        '',
        tabelaMd(resumo, [
            { titulo: 'Modelo', campo: 'modelo' }, { titulo: 'Parâmetros', campo: 'parametros' },
            { titulo: 'Quantização', campo: 'quantizacao' }, { titulo: 'Tokens/s (mediana)', campo: 'tokens_por_s_mediana' },
            { titulo: 'Tokens/s (mínimo)', campo: 'tokens_por_s_minimo' }, { titulo: '1º token (s, mediana)', campo: 'primeiro_token_mediana_s' },
            { titulo: 'Resposta completa (s, mediana)', campo: 'total_mediana_s' }, { titulo: 'Carga a frio (s)', campo: 'carga_a_frio_s' },
            { titulo: 'Tokens gerados (média)', campo: 'tokens_gerados_medio' },
            { titulo: 'Memória do modelo (MB)', campo: 'memoria_modelo_mb' },
        ]),
        '',
        '## Configuração',
        tabelaMd(Object.entries(config).map(([k, v]) => ({ k, v: Array.isArray(v) ? v.join(', ') : v })),
            [{ titulo: 'Item', campo: 'k' }, { titulo: 'Valor', campo: 'v' }]),
        '',
        '## Ambiente',
        tabelaAmbiente(amb),
        '',
        '> Gerado por `backend/scripts/medir-llm.js`. Tokens/s = eval_count / eval_duration (Ollama). ' +
            '"1º token" = tempo de relógio até o primeiro trecho chegar. O contexto é simulado (ver cabeçalho do script). ' +
            '"Memória do modelo" = RAM + VRAM informadas pelo Ollama (no Mac, memória unificada: tudo aparece como VRAM).',
        '',
    ].join('\n');

    const base = salvarRelatorio('llm', { ambiente: amb, configuracao: config, resumo, chamadas: linhas, respostas }, md);
    const cols = Object.keys(linhas[0]);
    const csv = [cols.join(',')].concat(linhas.map(l => cols.map(c => JSON.stringify(l[c] ?? '')).join(','))).join('\n');
    fs.writeFileSync(`${base}.csv`, csv, 'utf-8');
    console.log(`\n${md}\n📄 Relatório salvo em ${base}.md, .json e .csv`);
}

main().catch((e) => {
    console.error('❌', e.message);
    process.exit(1);
});
