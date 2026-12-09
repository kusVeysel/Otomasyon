import { createHmac } from 'node:crypto';
import { EngineError } from '@otonom/shared';
import type { ApprovalNotification, ApprovalNotifier } from './engine.js';
import { safeHttpRequest, type EgressPolicy } from './http-client.js';

/**
 * Delivers approval tokens to an operator-controlled endpoint (chat bridge, ticketing, mail relay).
 * Requests are signed: `X-Otonom-Signature: sha256=HMAC(secret, timestamp + "." + body)`.
 */
export class WebhookApprovalNotifier implements ApprovalNotifier {
  constructor(
    private readonly url: string,
    private readonly secret: string,
    private readonly egress: EgressPolicy,
    private readonly publicBaseUrl: string | undefined,
  ) {
    if (secret.length < 32) throw new EngineError('VALIDATION_FAILED', 'APPROVAL_NOTIFY_SECRET must be at least 32 characters');
  }

  async notify(n: ApprovalNotification): Promise<void> {
    const body = Buffer.from(
      JSON.stringify({
        ...n,
        decide_url: this.publicBaseUrl ? `${this.publicBaseUrl.replace(/\/$/, '')}/v1/approvals/${n.approval_id}/decision` : null,
      }),
      'utf8',
    );
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac('sha256', this.secret).update(`${timestamp}.`).update(body).digest('hex');
    const res = await safeHttpRequest(
      {
        method: 'POST',
        url: this.url,
        headers: { 'content-type': 'application/json', 'x-otonom-timestamp': timestamp, 'x-otonom-signature': `sha256=${signature}` },
        body,
        timeoutMs: 10_000,
      },
      this.egress,
    );
    if (res.status < 200 || res.status >= 300) throw new EngineError('UPSTREAM_HTTP_ERROR', `Approval notifier responded with HTTP ${res.status}`, { retryable: true });
  }
}
