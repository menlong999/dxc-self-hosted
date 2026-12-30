import { createHash } from "node:crypto";
import path from "node:path";

import {
  CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
  CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
  CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
  CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
  contentKnowledgeModelSchema,
  type ContentKnowledgeModel,
} from "@dxc/contracts";

import {
  ensurePrivateDirectory,
  LocalStateError,
  readPrivateBuffer,
  readPrivateFile,
  writePrivateBuffer,
  writePrivateJson,
} from "./local-state.js";

const MODEL_MARKER_NAME = "content-embedding-model.json";
const MODEL_BASE_URL = `https://huggingface.co/${CONTENT_KNOWLEDGE_EMBEDDING_MODEL}/resolve/${CONTENT_KNOWLEDGE_EMBEDDING_REVISION}`;
const ONNX_RUNTIME_MODULE_NAME: string = "onnxruntime-web";
const TOKENIZERS_MODULE_NAME: string = "@huggingface/tokenizers";
const QUERY_INSTRUCTION = "为这个句子生成表示以用于检索相关文章：";
const MAXIMUM_TOKENS = 512;
const EMBEDDING_BATCH_SIZE = 8;
const MODEL_DOWNLOAD_TIMEOUT_MS = 300_000;

interface ModelArtifact {
  readonly maximumBytes: number;
  readonly name: "model_quantized.onnx" | "tokenizer.json" | "tokenizer_config.json";
  readonly remotePath: string;
  readonly sha256: string;
}

const MODEL_ARTIFACTS: readonly ModelArtifact[] = [
  {
    maximumBytes: 25 * 1024 * 1024,
    name: "model_quantized.onnx",
    remotePath: "onnx/model_quantized.onnx",
    sha256: "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
  },
  {
    maximumBytes: 512 * 1024,
    name: "tokenizer.json",
    remotePath: "tokenizer.json",
    sha256: "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
  },
  {
    maximumBytes: 8 * 1024,
    name: "tokenizer_config.json",
    remotePath: "tokenizer_config.json",
    sha256: "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a",
  },
];

interface TensorInput {
  readonly data: BigInt64Array;
  readonly dims: readonly number[];
}

interface TensorOutput {
  readonly data: ArrayLike<number>;
  readonly dims: readonly number[];
  readonly type: string;
}

interface OnnxSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  release(): Promise<void>;
  run(
    feeds: Readonly<Record<string, TensorInput>>,
  ): Promise<Readonly<Record<string, TensorOutput>>>;
}

interface OnnxRuntime {
  readonly env: {
    readonly wasm: {
      numThreads: number;
    };
  };
  readonly InferenceSession: {
    create(
      model: Uint8Array,
      options: {
        readonly executionProviders: readonly ["wasm"];
        readonly graphOptimizationLevel: "all";
      },
    ): Promise<OnnxSession>;
  };
  readonly Tensor: new (
    type: "int64",
    data: BigInt64Array,
    dimensions: readonly number[],
  ) => TensorInput;
}

interface EmbeddingRuntime {
  readonly onnx: OnnxRuntime;
  readonly session: OnnxSession;
  readonly tokenizer: TokenizerLike;
}

interface Encoding {
  readonly attention_mask: readonly number[];
  readonly ids: readonly number[];
  readonly token_type_ids?: readonly number[];
}

interface TokenizerLike {
  encode(
    text: string,
    options: { readonly return_token_type_ids: true },
  ): Encoding & { readonly token_type_ids: readonly number[] };
  token_to_id(token: string): number | undefined;
}

interface TokenizerConstructor {
  new (tokenizer: object, config: object): TokenizerLike;
}

export interface KnowledgeEmbedder {
  readonly model: ContentKnowledgeModel;
  embedDocuments(texts: readonly string[]): Promise<readonly Float32Array[]>;
  embedQuery(query: string): Promise<Float32Array>;
}

function artifactPath(cacheDirectory: string, artifact: ModelArtifact): string {
  return path.join(cacheDirectory, artifact.name);
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

async function readVerifiedArtifact(
  cacheDirectory: string,
  artifact: ModelArtifact,
): Promise<Buffer | undefined> {
  try {
    const contents = await readPrivateBuffer(
      artifactPath(cacheDirectory, artifact),
      artifact.maximumBytes,
    );
    if (sha256(contents) !== artifact.sha256) {
      throw new Error("local model artifact checksum is invalid");
    }
    return contents;
  } catch (error) {
    if (error instanceof LocalStateError && error.failure === "missing") {
      return undefined;
    }
    throw error;
  }
}

async function downloadArtifact(cacheDirectory: string, artifact: ModelArtifact): Promise<Buffer> {
  const response = await fetch(`${MODEL_BASE_URL}/${artifact.remotePath}`, {
    headers: {
      "user-agent": "dxc-cli/0.1",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(MODEL_DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error("local model artifact download failed");
  }
  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > artifact.maximumBytes) {
    throw new Error("local model artifact is too large");
  }
  const contents = Buffer.from(await response.arrayBuffer());
  if (contents.byteLength > artifact.maximumBytes || sha256(contents) !== artifact.sha256) {
    throw new Error("downloaded model artifact checksum is invalid");
  }
  await writePrivateBuffer(artifactPath(cacheDirectory, artifact), contents);
  return contents;
}

async function ensureModelArtifacts(
  cacheDirectory: string,
): Promise<ReadonlyMap<ModelArtifact["name"], Buffer>> {
  await ensurePrivateDirectory(cacheDirectory);
  const artifacts = new Map<ModelArtifact["name"], Buffer>();
  for (const artifact of MODEL_ARTIFACTS) {
    const cached = await readVerifiedArtifact(cacheDirectory, artifact);
    artifacts.set(artifact.name, cached ?? (await downloadArtifact(cacheDirectory, artifact)));
  }
  return artifacts;
}

function modelMarkerPath(cacheDirectory: string): string {
  return path.join(cacheDirectory, MODEL_MARKER_NAME);
}

function parseJsonObject(value: Buffer, label: string): object {
  const parsed: unknown = JSON.parse(value.toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} is invalid`);
  }
  return parsed;
}

async function loadOnnxRuntime(): Promise<OnnxRuntime> {
  // The dynamic import keeps browser-only declarations out of the strict Node TypeScript graph.
  const loaded: unknown = await import(ONNX_RUNTIME_MODULE_NAME);
  if (
    typeof loaded !== "object" ||
    loaded === null ||
    !("env" in loaded) ||
    typeof loaded.env !== "object" ||
    loaded.env === null ||
    !("InferenceSession" in loaded) ||
    (typeof loaded.InferenceSession !== "object" &&
      typeof loaded.InferenceSession !== "function") ||
    loaded.InferenceSession === null ||
    !("Tensor" in loaded) ||
    typeof loaded.Tensor !== "function"
  ) {
    throw new Error("ONNX runtime module is invalid");
  }
  return loaded as OnnxRuntime;
}

async function loadTokenizerConstructor(): Promise<TokenizerConstructor> {
  // Tokenizers.js currently publishes declarations without NodeNext file extensions.
  const loaded: unknown = await import(TOKENIZERS_MODULE_NAME);
  if (
    typeof loaded !== "object" ||
    loaded === null ||
    !("Tokenizer" in loaded) ||
    typeof loaded.Tokenizer !== "function"
  ) {
    throw new Error("tokenizer module is invalid");
  }
  return loaded.Tokenizer as TokenizerConstructor;
}

async function createEmbeddingRuntime(cacheDirectory: string): Promise<EmbeddingRuntime> {
  const artifacts = await ensureModelArtifacts(cacheDirectory);
  const tokenizerJson = artifacts.get("tokenizer.json");
  const tokenizerConfig = artifacts.get("tokenizer_config.json");
  const model = artifacts.get("model_quantized.onnx");
  if (tokenizerJson === undefined || tokenizerConfig === undefined || model === undefined) {
    throw new Error("local model artifacts are incomplete");
  }

  const Tokenizer = await loadTokenizerConstructor();
  const tokenizer = new Tokenizer(
    parseJsonObject(tokenizerJson, "tokenizer"),
    parseJsonObject(tokenizerConfig, "tokenizer config"),
  );
  const onnx = await loadOnnxRuntime();
  // ONNX Runtime documents Node.js support for the single-threaded WASM execution provider.
  onnx.env.wasm.numThreads = 1;
  const session = await onnx.InferenceSession.create(model, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
  if (
    !["input_ids", "attention_mask", "token_type_ids"].every((name) =>
      session.inputNames.includes(name),
    ) ||
    !session.outputNames.includes("last_hidden_state")
  ) {
    await session.release();
    throw new Error("local model input or output contract is invalid");
  }
  return { onnx, session, tokenizer };
}

interface EncodedInput {
  readonly attentionMask: readonly number[];
  readonly ids: readonly number[];
  readonly tokenTypeIds: readonly number[];
}

function truncateEncoding(encoding: Encoding, tokenizer: TokenizerLike): EncodedInput {
  const tokenTypeIds = encoding.token_type_ids ?? encoding.ids.map(() => 0);
  if (encoding.ids.length <= MAXIMUM_TOKENS) {
    return {
      attentionMask: encoding.attention_mask,
      ids: encoding.ids,
      tokenTypeIds,
    };
  }

  const separatorId = tokenizer.token_to_id("[SEP]");
  if (separatorId === undefined) {
    throw new Error("tokenizer separator token is missing");
  }
  const ids = encoding.ids.slice(0, MAXIMUM_TOKENS);
  ids[MAXIMUM_TOKENS - 1] = separatorId;
  const attentionMask = encoding.attention_mask.slice(0, MAXIMUM_TOKENS);
  attentionMask[MAXIMUM_TOKENS - 1] = 1;
  const truncatedTokenTypes = tokenTypeIds.slice(0, MAXIMUM_TOKENS);
  truncatedTokenTypes[MAXIMUM_TOKENS - 1] = 0;
  return {
    attentionMask,
    ids,
    tokenTypeIds: truncatedTokenTypes,
  };
}

function paddedTensorData(
  inputs: readonly EncodedInput[],
  field: keyof EncodedInput,
  sequenceLength: number,
  padId: number,
): BigInt64Array {
  const values = new BigInt64Array(inputs.length * sequenceLength);
  for (const [rowIndex, input] of inputs.entries()) {
    const row = input[field];
    for (let columnIndex = 0; columnIndex < sequenceLength; columnIndex += 1) {
      const fallback = field === "ids" ? padId : 0;
      values[rowIndex * sequenceLength + columnIndex] = BigInt(row[columnIndex] ?? fallback);
    }
  }
  return values;
}

async function embedBatch(
  runtime: EmbeddingRuntime,
  texts: readonly string[],
): Promise<readonly Float32Array[]> {
  if (texts.length === 0) {
    return [];
  }
  const inputs = texts.map((text) =>
    truncateEncoding(
      runtime.tokenizer.encode(text, { return_token_type_ids: true }),
      runtime.tokenizer,
    ),
  );
  const sequenceLength = Math.max(...inputs.map((input) => input.ids.length));
  const dimensions = [inputs.length, sequenceLength] as const;
  const padId = runtime.tokenizer.token_to_id("[PAD]");
  if (padId === undefined) {
    throw new Error("tokenizer padding token is missing");
  }
  const output = await runtime.session.run({
    attention_mask: new runtime.onnx.Tensor(
      "int64",
      paddedTensorData(inputs, "attentionMask", sequenceLength, padId),
      dimensions,
    ),
    input_ids: new runtime.onnx.Tensor(
      "int64",
      paddedTensorData(inputs, "ids", sequenceLength, padId),
      dimensions,
    ),
    token_type_ids: new runtime.onnx.Tensor(
      "int64",
      paddedTensorData(inputs, "tokenTypeIds", sequenceLength, padId),
      dimensions,
    ),
  });
  const tensor = output["last_hidden_state"];
  if (
    tensor === undefined ||
    tensor.type !== "float32" ||
    tensor.dims.length !== 3 ||
    tensor.dims[0] !== inputs.length ||
    tensor.dims[1] !== sequenceLength ||
    tensor.dims[2] !== CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS
  ) {
    throw new Error("embedding output contract is invalid");
  }

  const vectors: Float32Array[] = [];
  const rowStride = sequenceLength * CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS;
  for (let rowIndex = 0; rowIndex < inputs.length; rowIndex += 1) {
    const vector = new Float32Array(CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS);
    let squaredNorm = 0;
    const offset = rowIndex * rowStride;
    for (let index = 0; index < vector.length; index += 1) {
      const value = tensor.data[offset + index];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error("embedding output contains an invalid value");
      }
      vector[index] = value;
      squaredNorm += value * value;
    }
    const norm = Math.sqrt(squaredNorm);
    if (!Number.isFinite(norm) || norm === 0) {
      throw new Error("embedding output norm is invalid");
    }
    for (let index = 0; index < vector.length; index += 1) {
      vector[index] = (vector[index] ?? 0) / norm;
    }
    vectors.push(vector);
  }
  return vectors;
}

export async function isKnowledgeModelCached(cacheDirectory: string): Promise<boolean> {
  try {
    const raw = await readPrivateFile(modelMarkerPath(cacheDirectory), 16 * 1024);
    const value = JSON.parse(raw) as {
      readonly artifacts?: unknown;
      readonly model?: unknown;
      readonly runtime?: unknown;
    };
    if (
      !contentKnowledgeModelSchema.safeParse(value.model).success ||
      value.runtime !== "onnxruntime-web@1.22.0" ||
      !Array.isArray(value.artifacts) ||
      value.artifacts.join(",") !== MODEL_ARTIFACTS.map((artifact) => artifact.sha256).join(",")
    ) {
      return false;
    }
    return (
      await Promise.all(
        MODEL_ARTIFACTS.map((artifact) => readVerifiedArtifact(cacheDirectory, artifact)),
      )
    ).every((artifact) => artifact !== undefined);
  } catch {
    return false;
  }
}

export class LocalBgeKnowledgeEmbedder implements KnowledgeEmbedder {
  readonly model = contentKnowledgeModelSchema.parse({
    dimensions: CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
    id: CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
    quantization: CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
    revision: CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
  });

  readonly #cacheDirectory: string;
  readonly #now: () => Date;
  #runtimePromise: Promise<EmbeddingRuntime> | undefined;

  constructor(cacheDirectory: string, now: () => Date = () => new Date()) {
    this.#cacheDirectory = cacheDirectory;
    this.#now = now;
  }

  async #runtime(): Promise<EmbeddingRuntime> {
    if (this.#runtimePromise === undefined) {
      this.#runtimePromise = (async () => {
        const runtime = await createEmbeddingRuntime(this.#cacheDirectory);
        await writePrivateJson(modelMarkerPath(this.#cacheDirectory), {
          artifacts: MODEL_ARTIFACTS.map((artifact) => artifact.sha256),
          model: this.model,
          readyAt: this.#now().toISOString(),
          runtime: "onnxruntime-web@1.22.0",
        });
        return runtime;
      })();
    }
    return this.#runtimePromise;
  }

  async embedDocuments(texts: readonly string[]): Promise<readonly Float32Array[]> {
    const runtime = await this.#runtime();
    const results: Float32Array[] = [];
    for (let index = 0; index < texts.length; index += EMBEDDING_BATCH_SIZE) {
      results.push(
        ...(await embedBatch(runtime, texts.slice(index, index + EMBEDDING_BATCH_SIZE))),
      );
    }
    return results;
  }

  async embedQuery(query: string): Promise<Float32Array> {
    const runtime = await this.#runtime();
    const [vector] = await embedBatch(runtime, [`${QUERY_INSTRUCTION}${query}`]);
    if (vector === undefined) {
      throw new Error("embedding output is empty");
    }
    return vector;
  }
}
