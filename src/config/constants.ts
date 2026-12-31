import type { ModelProvider } from '../utils/model-utils.js';
import supportedModelData from './data/supported-models.json' with { type: 'json' };
import { DANGEROUS_COMMANDS } from '../security/dangerous-command-data.js';
import { getOllamaV1BaseUrl } from '../utils/ollama-url.js';
/**
 * Centralized configuration constants for Code Buddy
 */

export const AGENT_CONFIG = {
  /** Maximum number of tool execution rounds before stopping */
  MAX_TOOL_ROUNDS: 30,
  /** Default temperature for model generation */
  DEFAULT_TEMPERATURE: 0.7,
  /** Timeout for agent operations (ms) */
  AGENT_TIMEOUT: 300000, // 5 minutes
} as const;

export const SEARCH_CONFIG = {
  /** Maximum depth for directory traversal */
  MAX_DEPTH: 10,
  /** Number of context lines to show before match */
  CONTEXT_BEFORE: 3,
  /** Number of context lines to show after match */
  CONTEXT_AFTER: 3,
  /** Maximum number of search results to display */
  MAX_RESULTS: 100,
  /** Cache TTL for search results (ms) */
  CACHE_TTL: 60000, // 1 minute
} as const;

export const TEXT_EDITOR_CONFIG = {
  /** Similarity threshold for fuzzy matching (0-1) */
  SIMILARITY_THRESHOLD: 0.8,
  /** Maximum file size to edit (bytes) */
  MAX_FILE_SIZE: 10 * 1024 * 1024, // 10MB
  /** Default encoding for text files */
  DEFAULT_ENCODING: 'utf-8',
} as const;

export const BASH_CONFIG = {
  /** Timeout for bash command execution (ms) */
  COMMAND_TIMEOUT: 30000, // 30 seconds
  /** Maximum output size to capture (bytes) */
  MAX_OUTPUT_SIZE: 1024 * 1024, // 1MB
  /** Dangerous commands that require confirmation */
  DANGEROUS_COMMANDS: [...DANGEROUS_COMMANDS],
  /** Blocked commands that are never allowed */
  BLOCKED_COMMANDS: [
    'fork',
    ':(){ :|:& };:',  // fork bomb
  ],
} as const;

export const UI_CONFIG = {
  /** Maximum lines to display in confirmation dialog */
  MAX_PREVIEW_LINES: 500,
  /** Refresh rate for streaming updates (ms) */
  STREAM_REFRESH_RATE: 100,
  /** Token count update interval (ms) */
  TOKEN_UPDATE_INTERVAL: 500,
} as const;

export const API_CONFIG = {
  /** Default base URL for CodeBuddy API */
  DEFAULT_BASE_URL: 'https://api.x.ai/v1',
  /** Default model */
  DEFAULT_MODEL: supportedModelData.defaultModel,
  /** Request timeout (ms) */
  REQUEST_TIMEOUT: 60000, // 1 minute
  /** Maximum retries for failed requests */
  MAX_RETRIES: 3,
  /** Retry delay (ms) */
  RETRY_DELAY: 1000,
  /** LM Studio default base URL */
  LMSTUDIO_BASE_URL: 'http://localhost:1234/v1',
  /** Ollama default base URL */
  OLLAMA_BASE_URL: getOllamaV1BaseUrl(),
} as const;

export const PATHS = {
  /** User settings directory */
  SETTINGS_DIR: '.codebuddy',
  /** User settings file name */
  SETTINGS_FILE: 'user-settings.json',
  /** Custom instructions file name */
  CUSTOM_INSTRUCTIONS_FILE: 'CODEBUDDY.md',
  /** Cache directory name */
  CACHE_DIR: '.cache',
} as const;

type SupportedProvider = Exclude<ModelProvider, 'unknown'>;
export const SUPPORTED_MODELS = supportedModelData.models as typeof supportedModelData.models & Record<keyof typeof supportedModelData.models, { maxTokens: number; provider: SupportedProvider }>;
export const TOKEN_LIMITS = supportedModelData.tokenLimits;

// === Server ===

export const SERVER_CONFIG = {
  /** Default port for the API server */
  DEFAULT_PORT: 3000,
  /**
   * Default host to bind the server to. Loopback since 2.3.0: exposing the
   * server to the network is an explicit choice (`--host 0.0.0.0` or
   * `HOST=0.0.0.0`), and then `JWT_SECRET` must be set.
   */
  DEFAULT_HOST: '127.0.0.1',
  /** Default maximum request body size */
  DEFAULT_MAX_REQUEST_SIZE: '10mb',
  /** Default maximum WebSocket connections */
  DEFAULT_MAX_CONNECTIONS: 100,
  /** Default JWT expiration */
  DEFAULT_JWT_EXPIRATION: '24h',
  /**
   * Per-client buffered-bytes ceiling for the WS broadcast() send path
   * before drop-on-overflow kicks in (Phase (d).7). At ~1 KB per fleet
   * event this allows ~2000 events of slack. Guards against slow-consumer
   * memory blow-up: a hung remote Claude won't be able to back up the
   * server's ws send buffer indefinitely. Override with the env var
   * CODEBUDDY_FLEET_BROADCAST_BUFFER_LIMIT (bytes) for tests / tuning.
   */
  WS_BROADCAST_BUFFER_LIMIT: 2 * 1024 * 1024,
  /**
   * Hard ceiling for one inbound WebSocket frame. The ws package otherwise
   * accepts frames far larger than any Code Buddy protocol message needs.
   */
  WS_MAX_PAYLOAD_BYTES: 2 * 1024 * 1024,
} as const;

// === Timeouts ===

export const TIMEOUT_CONFIG = {
  /** Default timeout for external command execution (ms) */
  DEFAULT_COMMAND_TIMEOUT: 30000,
  /** Default timeout for download/OCR operations (ms) */
  DEFAULT_DOWNLOAD_TIMEOUT: 60000,
  /** Default export interval for telemetry/metrics (ms) */
  DEFAULT_EXPORT_INTERVAL: 30000,
  /** Default WebSocket heartbeat interval (ms) */
  WS_HEARTBEAT_INTERVAL: 30000,
  /** Default WebSocket idle timeout (ms) */
  WS_IDLE_TIMEOUT: 60000,
  /** Default webhook request timeout (ms) */
  DEFAULT_WEBHOOK_TIMEOUT: 30000,
  /** Default rate limit window (ms) */
  DEFAULT_RATE_LIMIT_WINDOW: 60000,
  /** Default metrics export interval (ms) */
  DEFAULT_METRICS_INTERVAL: 60000,
  /** Default rate limit cleanup interval (ms) */
  RATE_LIMIT_CLEANUP_INTERVAL: 60000,
} as const;

// === URLs ===

export const URL_CONFIG = {
  /** Default cloud API endpoint, overridable via CODEBUDDY_CLOUD_URL env var */
  CLOUD_API_ENDPOINT: process.env.CODEBUDDY_CLOUD_URL || 'https://api.codebuddy.cloud',
  /** Default OTLP endpoint for OpenTelemetry */
  DEFAULT_OTLP_ENDPOINT: 'http://localhost:4318',
} as const;

// === Limits ===

export const LIMIT_CONFIG = {
  /** Maximum entries in the rate limit store before eviction */
  MAX_RATE_LIMIT_ENTRIES: 10000,
  /** Default rate limit: max requests per window */
  DEFAULT_RATE_LIMIT_MAX: 100,
  /** Auth endpoint rate limit: max requests per window */
  AUTH_RATE_LIMIT_MAX: 10,
  /** Read-only endpoint rate limit: max requests per window */
  READONLY_RATE_LIMIT_MAX: 200,
  /** Sensitive endpoint rate limit: max requests per window */
  SENSITIVE_RATE_LIMIT_MAX: 5,
  /** Maximum webhook request body size (bytes) */
  DEFAULT_WEBHOOK_MAX_BODY_SIZE: 1024 * 1024, // 1MB
  /** Maximum internal metrics buffer size */
  MAX_OTEL_METRICS: 1000,
  /** Maximum image size for multimodal input (bytes) */
  DEFAULT_MAX_IMAGE_SIZE: 20 * 1024 * 1024, // 20MB
  /** Maximum image dimension for auto-resize */
  DEFAULT_MAX_IMAGE_DIMENSION: 2048,
} as const;

export const ERROR_MESSAGES = {
  NO_API_KEY: 'No API key found. Please set XAI_API_KEY environment variable or provide --api-key flag.',
  TOOL_EXECUTION_FAILED: 'Tool execution failed',
  FILE_NOT_FOUND: 'File not found',
  INVALID_COMMAND: 'Invalid or dangerous command',
  NETWORK_ERROR: 'Network error occurred',
  TIMEOUT_ERROR: 'Operation timed out',
} as const;

export const SUCCESS_MESSAGES = {
  FILE_CREATED: 'File created successfully',
  FILE_UPDATED: 'File updated successfully',
  FILE_DELETED: 'File deleted successfully',
  COMMAND_EXECUTED: 'Command executed successfully',
} as const;
