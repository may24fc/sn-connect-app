export { AI_MODELS, type AiModelId, type AiModelKey } from './models';
export { createOpenAIClient, OpenAIDebugLoggingError } from './openai-client';

export {
  createChatCompletion,
  defaultReasoningEffort,
  modelRequestParams,
  type ChatCompletionRequest,
  type ChatCompletionStreamRequest,
  type ModelRequestOptions,
  type ModelRequestParams,
  type ReasoningEffortSetting,
} from './completions';

export {
  generateEmbedding,
  generateBatchEmbeddings,
  embedTexts,
  EmbedGateClosedError,
  EMBED_BATCH_SIZE,
  EMBED_REQUEST_TIMEOUT_MS,
  cosineSimilarity,
  estimateTokenCount,
  type EmbeddingConfig,
  type EmbeddingResult,
  type BatchEmbeddingResult,
  type EmbedTextsOptions,
  type EmbedTextsResult,
} from './embeddings';

export {
  chat,
  chatStream,
  chatWithoutContext,
  streamCompletion,
  completeText,
  completeJson,
  CompleteJsonError,
  type CompleteJsonOptions,
  type CompletionStreamOptions,
  type ChatRole,
  type ChatMessage,
  type RetrievedContext,
  type ChatConfig,
  type SourceCitation,
  type ChatResponse,
  type ChatStreamEvent,
  STREAM_INCOMPLETE_ERROR,
} from './chat';

export {
  chunkDocument,
  chunkDocuments,
  extractText,
  type DocumentSourceType,
  type ChunkingConfig,
  type ChunkMetadata,
  type DocumentChunk,
  type DocumentInput,
  type ChunkingResult,
} from './chunking';

export {
  chunkText,
  type ChunkTextOptions,
  type TextChunk,
} from './drive-chunking';

export {
  extractProjectIntake,
  transcribeVoice,
  type IntakeExtractionResult,
  type IntakeExtractionConfig,
  type VoiceTranscriptionConfig,
} from './intake';

export {
  extractReceiptFromImage,
  extractReceiptFromText,
  type ReceiptExtractionResult,
  type ReceiptExtractionConfig,
  type ReceiptExtractionFieldConfidence,
} from './receipt';

export {
  extractContactFromImage,
  type ContactExtractionResult,
  type ContactExtractionConfig,
} from './contact';
