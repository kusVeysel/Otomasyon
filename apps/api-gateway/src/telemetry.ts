import { startNodeSDK } from '@opentelemetry/sdk-node';
import type { Logger } from '@otonom/shared';

/**
 * Starts the OpenTelemetry SDK from standard OTEL_* environment variables (endpoint, protocol,
 * exporters, sampler). Disabled unless an OTLP endpoint is configured, so local runs stay quiet.
 */
export function initTelemetry(serviceName: string, logger: Logger): () => Promise<void> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_SDK_DISABLED === 'true') {
    logger.info('telemetry export disabled (set OTEL_EXPORTER_OTLP_ENDPOINT to enable)');
    return async () => {};
  }
  process.env.OTEL_SERVICE_NAME ??= serviceName;
  const sdk = startNodeSDK({ resourceAttributes: { 'service.name': process.env.OTEL_SERVICE_NAME } });
  logger.info('telemetry export enabled', { endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT });
  return () => sdk.shutdown();
}
