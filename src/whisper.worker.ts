import { pipeline, env, type AutomaticSpeechRecognitionPipeline, type ProgressCallback } from '@huggingface/transformers';

// Configuração 100% OFFLINE (RNF11)
env.allowRemoteModels = false; 
env.allowLocalModels = true; 

// Caminho relativo à origem do app (public/models). Precisa ser relativo: com uma
// URL completa ("http://.../models/"), o Transformers.js 4 não confere se o
// tokenizer existe na pasta local e, com allowRemoteModels = false, carrega o
// Whisper sem tokenizer. A transcrição falhava com "Cannot read properties of
// null (reading 'feature_extractor')" em todo navegador sem os arquivos em cache.
env.localModelPath = '/models/';

// Teto de tokens da transcrição. Uma gravação de 5 a 8 s de fala cabe com folga;
// sem o teto, um áudio ruim pode prender o Whisper num laço ("que é que é...")
// até o máximo do modelo (448 tokens), por dezenas de segundos.
const MAX_TOKENS_TRANSCRICAO = 96;

// Opções do ONNX Runtime: binários servidos de public/wasm e uma thread só.
// O objeto `wasm` é do próprio runtime (somente leitura no tipo): ajusta os campos dele.
const wasmPaths = self.location.origin + '/wasm/';
const onnx = env.backends.onnx;
if (onnx.wasm) {
    onnx.wasm.wasmPaths = wasmPaths;
    onnx.wasm.numThreads = 1;
} else {
    Object.assign(onnx, { wasm: { wasmPaths, numThreads: 1 } });
}

class PipelineFactory {
    static task = 'automatic-speech-recognition' as const;
    static model = 'Xenova/whisper-base';
    static instance: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

    static getInstance(progress_callback?: ProgressCallback) {
        if (this.instance === null) {
            this.instance = pipeline(this.task, this.model, {
                // Versão quantizada: os arquivos *_quantized.onnx de public/models.
                dtype: 'q8',
                progress_callback,
            });
        }
        return this.instance;
    }
}

const mensagem = (err: unknown) => (err instanceof Error ? err.message : String(err));

self.addEventListener('message', async (event: MessageEvent) => {
    const { type, audio } = event.data;

    if (type === 'load') {
        try {
            await PipelineFactory.getInstance((x) => {
                self.postMessage({ status: 'progress', data: x });
            });
            self.postMessage({ status: 'ready' });
        } catch (err) {
            self.postMessage({ status: 'error', data: mensagem(err) });
        }
    } else if (type === 'transcribe') {
        try {
            const transcriber = await PipelineFactory.getInstance();
            const output = await transcriber(audio, {
                language: 'portuguese',
                task: 'transcribe',
                max_new_tokens: MAX_TOKENS_TRANSCRICAO,
            });
            // Um áudio só: o resultado é um objeto (lista só quando entram vários áudios).
            const text = Array.isArray(output) ? (output[0]?.text ?? '') : output.text;
            self.postMessage({ status: 'complete', text });
        } catch (err) {
            self.postMessage({ status: 'error', data: mensagem(err) });
        }
    }
});