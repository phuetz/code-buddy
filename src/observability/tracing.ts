/**
 * Tracing Provider
 *
 * Initializes OpenTelemetry for distributed tracing.
 */

import { NodeSDK } from '@opentelemetry/sdk-node';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { envDetector, hostDetector, osDetector, resourceFromAttributes, serviceInstanceIdDetector } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { logger } from '../utils/logger.js';

let sdk: NodeSDK | null = null;

function safeResourceDetectors() {
  const configured = process.env.OTEL_NODE_RESOURCE_DETECTORS;
  if (!configured) return [envDetector, hostDetector];

  // The SDK's process detector exports argv, which may contain prompts or keys.
  const detectors = new Map([
    ['host', hostDetector], ['os', osDetector], ['serviceinstance', serviceInstanceIdDetector], ['env', envDetector],
  ]);
  const requested = configured.split(',').map(value => value.trim());
  if (requested.includes('all')) return [...detectors.values()];
  if (requested.includes('none')) return [];
  return requested.flatMap(name => {
    const detector = detectors.get(name);
    return detector ? [detector] : [];
  });
}

export async function initTracing({ headless = false } = {}): Promise<void> {
  if (sdk) {
    return;
  }

  const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  
  if (!otlpEndpoint) {
     logger.debug('OpenTelemetry tracing disabled (OTEL_EXPORTER_OTLP_ENDPOINT not set)');
     return;
  }

  try {
    // A one-shot command flushes before exit. Respect an operator's SDK timeout.
    const usePromptTimeout = headless && !process.env.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT
      && !process.env.OTEL_EXPORTER_OTLP_TIMEOUT;
    const traceExporter = new OTLPTraceExporter({
      url: `${otlpEndpoint}/v1/traces`,
      timeoutMillis: usePromptTimeout ? 1000 : undefined,
    });

    sdk = new NodeSDK({
      resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: 'codebuddy',
        [ATTR_SERVICE_VERSION]: process.env.npm_package_version || 'unknown',
      }),
      resourceDetectors: safeResourceDetectors(),
      traceExporter,
      instrumentations: [
        new HttpInstrumentation(),
        // Add more instrumentations here (e.g., Express, SQLite if used)
      ],
    });

    sdk.start();
    logger.info('OpenTelemetry tracing initialized', { endpoint: otlpEndpoint });

    // Graceful shutdown
    process.once('SIGTERM', shutdownTracing);

  } catch (error) {
     logger.error('Failed to initialize OpenTelemetry tracing', { error });
  }
}

async function shutdownTracing(): Promise<void> {
  if (!sdk) return;
  const activeSdk = sdk;
  sdk = null;
  process.removeListener('SIGTERM', shutdownTracing);
  try {
    await activeSdk.shutdown();
    logger.info('OpenTelemetry tracing shut down');
  } catch (error) {
    logger.error('Error shutting down OpenTelemetry tracing', { error });
  }
}

/** Record the headless lifecycle without adding prompt or response text to the span. */
export async function traceHeadlessRun(run: () => Promise<number>): Promise<number> {
  if (!sdk) return run();

  try {
    return await trace.getTracer('codebuddy').startActiveSpan('codebuddy.cli.prompt', async span => {
      try {
        const exitCode = await run();
        span.setAttribute('codebuddy.exit_code', exitCode);
        if (exitCode !== 0) span.setStatus({ code: SpanStatusCode.ERROR });
        return exitCode;
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });
  } finally {
    await shutdownTracing();
  }
}
