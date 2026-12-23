/**
 * Local embedding model (SPEC v8 11.2.1, ADR 0004): a small, CPU-only, pinned ONNX model run via
 * @huggingface/transformers, cached under ctxd's own data folder rather than the library's
 * default location, so a node never silently depends on files outside ctxd's control.
 *
 * Loading from the cache never touches the network (#352). `fetchModel` is the only function in
 * this module that can reach it. The library's `pipeline()` is not safe for a cache-only load in
 * this version: before loading, it resolves the file list (`config.json`, `tokenizer_config.json`)
 * against the unpinned "main" revision and ignores `revision` and `local_files_only`, so it sends a
 * request to huggingface.co on every fresh load even when the pinned revision is fully cached, and
 * fetches any file that is missing. That is also why `env.allowRemoteModels = false` breaks
 * tokenizer loading: the preflight then finds no tokenizer at all. So `loadEmbedder` does not call
 * `pipeline()`. It first requires every file in `MODEL_FILES` to be cached (a partial cache counts
 * as not cached), then builds the tokenizer from the cached JSON itself and loads the model with
 * `local_files_only`, so a file that is still missing fails locally instead of being fetched.
 *
 * The transformers import is dynamic, not a top-level import, so a node that never calls
 * `fetchModel` or `loadEmbedder` (semantic_search.compute off, no fetch run) never loads the
 * library or its native onnxruntime-node binding into memory at all.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/** Pinned via https://huggingface.co/api/models/Xenova/all-MiniLM-L6-v2 (sha), not "main". */
export const MODEL_ID = "Xenova/all-MiniLM-L6-v2";
export const MODEL_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
export const MODEL_DTYPE = "q8";
/** The `model_id` this build writes on embedding events and embeds queries with. */
export const FULL_MODEL_ID = `${MODEL_ID}@${MODEL_DTYPE}`;
export const EMBEDDING_DIM = 384;

export function modelCacheDir(dataDir: string): string {
  return join(dataDir, "models");
}

/** Every file the feature-extraction load reads, relative to the pinned revision's cache folder. */
export const MODEL_FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"] as const;

function revisionDir(dataDir: string): string {
  return join(modelCacheDir(dataDir), MODEL_ID, MODEL_REVISION);
}

/** Absolute paths of every cached file the pinned model needs (`MODEL_FILES`). */
export function modelFiles(dataDir: string): string[] {
  return MODEL_FILES.map((file) => join(revisionDir(dataDir), file));
}

/** Whether every file the pinned model needs is cached locally and non-empty. A partial cache is not cached (#352). */
export function isModelCached(dataDir: string): boolean {
  return modelFiles(dataDir).every((file) => existsSync(file) && statSync(file).size > 0);
}

/**
 * Deletes zero-byte model files. `isModelCached` treats them as missing, but the library's file
 * cache only checks that a file exists, so a fetch would keep the empty file instead of downloading it.
 */
export function removeEmptyModelFiles(dataDir: string): void {
  for (const file of modelFiles(dataDir)) if (existsSync(file) && statSync(file).size === 0) rmSync(file);
}

/** Downloads and caches the model under dataDir (`ctxd model fetch`), completing a partial cache. The only network access in this module. */
export async function fetchModel(dataDir: string): Promise<void> {
  removeEmptyModelFiles(dataDir);
  const { pipeline, env } = await import("@huggingface/transformers");
  env.cacheDir = modelCacheDir(dataDir);
  await pipeline("feature-extraction", MODEL_ID, { revision: MODEL_REVISION, dtype: MODEL_DTYPE });
}

export interface Embedder {
  embed(text: string): Promise<number[]>;
}

/**
 * Loads the embedder from the local cache only. Returns null without touching the network if any
 * model file is not cached yet. Never calls the library's `pipeline()` (see the header, #352).
 */
export async function loadEmbedder(dataDir: string): Promise<Embedder | null> {
  if (!isModelCached(dataDir)) return null;
  const transformers = await import("@huggingface/transformers");
  const { AutoModel, FeatureExtractionPipeline, PreTrainedTokenizer, env } = transformers;
  env.cacheDir = modelCacheDir(dataDir);
  const dir = revisionDir(dataDir);
  const tokenizerJSON = JSON.parse(readFileSync(join(dir, "tokenizer.json"), "utf8"));
  const tokenizerConfig = JSON.parse(readFileSync(join(dir, "tokenizer_config.json"), "utf8"));
  // Same class choice as the library's AutoTokenizer.from_pretrained, which cannot be used here.
  const className = String(tokenizerConfig.tokenizer_class ?? "PreTrainedTokenizer").replace(/Fast$/, "");
  const exported = (transformers as unknown as Record<string, unknown>)[className];
  const TokenizerClass = (typeof exported === "function" ? exported : PreTrainedTokenizer) as typeof PreTrainedTokenizer;
  const tokenizer = new TokenizerClass(tokenizerJSON, tokenizerConfig);
  const model = await AutoModel.from_pretrained(MODEL_ID, { revision: MODEL_REVISION, dtype: MODEL_DTYPE, local_files_only: true });
  const extractor = new FeatureExtractionPipeline({ task: "feature-extraction", model, tokenizer });
  return {
    async embed(text: string): Promise<number[]> {
      const output = await extractor(text, { pooling: "mean", normalize: true });
      return Array.from(output.data as Float32Array);
    },
  };
}
