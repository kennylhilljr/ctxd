import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL_FILES, MODEL_ID, MODEL_REVISION, isModelCached, loadEmbedder, modelCacheDir, modelFiles, removeEmptyModelFiles } from "../../src/embed/model.js";

/**
 * Loading the embedding model from the cache never touches the network (SPEC v8 11.2.1, #352).
 * Both the global `fetch` and the library's own `env.fetch` (which captures `fetch` when the library
 * is imported) are replaced with a stub that records every call, and every test expects none.
 */

const fetchCalls: string[] = [];
const blockedFetch = async (input: unknown): Promise<never> => {
  fetchCalls.push(String(input));
  throw new Error(`unexpected network fetch: ${String(input)}`);
};
let restoreLibraryFetch: (() => void) | null = null;

beforeEach(async () => {
  fetchCalls.length = 0;
  vi.stubGlobal("fetch", blockedFetch);
  const { env } = await import("@huggingface/transformers");
  const original = env.fetch;
  env.fetch = blockedFetch;
  restoreLibraryFetch = () => {
    env.fetch = original;
  };
});

afterEach(() => {
  restoreLibraryFetch?.();
  vi.unstubAllGlobals();
});

function tmpDataDir(): string {
  return mkdtempSync(join(tmpdir(), "ctxd-embed-offline-"));
}

/** Small local stand-ins for each model file: valid JSON where the loader parses JSON, a non-model weight file. */
const STAND_INS: Record<(typeof MODEL_FILES)[number], string> = {
  "config.json": JSON.stringify({ model_type: "bert", architectures: ["BertModel"] }),
  "tokenizer.json": JSON.stringify({
    version: "1.0",
    added_tokens: [],
    normalizer: null,
    pre_tokenizer: { type: "Whitespace" },
    post_processor: null,
    decoder: null,
    model: { type: "WordPiece", unk_token: "[UNK]", continuing_subword_prefix: "##", max_input_chars_per_word: 100, vocab: { "[UNK]": 0, "[CLS]": 1, "[SEP]": 2, "[PAD]": 3, probe: 4 } },
  }),
  "tokenizer_config.json": JSON.stringify({ tokenizer_class: "BertTokenizer", unk_token: "[UNK]", cls_token: "[CLS]", sep_token: "[SEP]", pad_token: "[PAD]" }),
  "onnx/model_quantized.onnx": "not a real model, just a presence marker",
};

function writeCache(dataDir: string, files: readonly string[]): void {
  for (const file of files) {
    const path = join(modelCacheDir(dataDir), MODEL_ID, MODEL_REVISION, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, STAND_INS[file as keyof typeof STAND_INS]);
  }
}

describe("loadEmbedder: a cache-only load never fetches (#352)", () => {
  it("returns null without fetching when the weight file is present but config.json is missing", async () => {
    const dataDir = tmpDataDir();
    writeCache(dataDir, ["onnx/model_quantized.onnx"]);
    expect(isModelCached(dataDir)).toBe(false);
    await expect(loadEmbedder(dataDir)).resolves.toBeNull();
    expect(fetchCalls).toEqual([]);
  });

  it.each(MODEL_FILES.map((missing) => [missing]))("treats a cache missing only %s as not cached, and does not fetch it", async (missing) => {
    const dataDir = tmpDataDir();
    writeCache(dataDir, MODEL_FILES.filter((file) => file !== missing));
    expect(isModelCached(dataDir)).toBe(false);
    await expect(loadEmbedder(dataDir)).resolves.toBeNull();
    expect(fetchCalls).toEqual([]);
  });

  it("treats an empty model file as not cached", () => {
    const dataDir = tmpDataDir();
    writeCache(dataDir, MODEL_FILES);
    writeFileSync(modelFiles(dataDir)[0]!, "");
    expect(isModelCached(dataDir)).toBe(false);
  });

  it("a fetch first removes empty model files, so the library downloads them again instead of keeping them", () => {
    const dataDir = tmpDataDir();
    writeCache(dataDir, MODEL_FILES);
    const [empty, ...kept] = modelFiles(dataDir);
    writeFileSync(empty!, "");
    removeEmptyModelFiles(dataDir);
    expect(existsSync(empty!)).toBe(false);
    expect(kept.every((file) => existsSync(file))).toBe(true);
  });

  it("with every file present, a load that fails does so locally instead of fetching", async () => {
    // The stand-in weight file is not a real model, so the load reaches the model step and fails there.
    const dataDir = tmpDataDir();
    writeCache(dataDir, MODEL_FILES);
    expect(isModelCached(dataDir)).toBe(true);
    await expect(loadEmbedder(dataDir)).rejects.toThrow(/protobuf|onnx|model/i);
    expect(fetchCalls).toEqual([]);
  });

});
