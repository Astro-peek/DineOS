// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReceiptEmailCard } from '@/components/customer/ReceiptEmailCard';

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast }) }));

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ReceiptEmailCard', () => {
  it('shows sign-in guidance when unauthenticated', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({ error: 'Unauthorized' }, 401)));
    render(<ReceiptEmailCard orderId="order-1" />);
    expect(
      await screen.findByText(/Sign in with a verified email address/i)
    ).toBeTruthy();
  });

  it('disables sending when account email is unverified', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply({
          orderId: 'order-1',
          restaurantId: 'rest-1',
          eligible: true,
          ineligibleReason: null,
          verifiedEmail: false,
          verifiedEmailMasked: null,
          canSend: false,
          cooldownRemainingSeconds: 0,
          latestDelivery: null,
          deliveries: [],
        })
      )
    );
    render(<ReceiptEmailCard orderId="order-1" />);
    expect(
      await screen.findByText(/Verify your account email address/i)
    ).toBeTruthy();
    const btn = screen.getByRole('button', { name: /Email receipt/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it('reuses idempotency key on network error, uses a fresh key after recorded failure, and shows sent state', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const postReplies: Array<ReturnType<typeof reply> | Error> = [
      new Error('network down'),
      reply(
        {
          delivery: {
            id: 'del-fail',
            status: 'FAILED',
            failureCode: 'SMTP_TIMEOUT',
            failureMessage: 'The email service took too long to respond. Please retry in a moment.',
            isResend: false,
            requestedAt: '2026-12-30T12:00:00.000Z',
            completedAt: '2026-12-30T12:00:02.000Z',
            retryable: true,
          },
          error: 'The email service took too long to respond. Please retry in a moment.',
          retryable: true,
        },
        503
      ),
      reply(
        {
          delivery: {
            id: 'del-ok',
            status: 'SENT',
            failureCode: null,
            failureMessage: null,
            isResend: false,
            requestedAt: '2026-12-30T12:00:05.000Z',
            completedAt: '2026-12-30T12:00:06.000Z',
            retryable: false,
          },
          verifiedEmailMasked: 'p***s@example.com',
          cooldownRemainingSeconds: 60,
        },
        201
      ),
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init?.method) {
          return reply({
            orderId: 'order-1',
            restaurantId: 'rest-1',
            eligible: true,
            ineligibleReason: null,
            verifiedEmail: true,
            verifiedEmailMasked: 'p***s@example.com',
            canSend: true,
            cooldownRemainingSeconds: 0,
            latestDelivery: null,
            deliveries: [],
          });
        }
        sentBodies.push(JSON.parse(String(init.body)));
        const next = postReplies.shift();
        if (next instanceof Error) throw next;
        return next;
      })
    );

    render(<ReceiptEmailCard orderId="order-1" />);
    const sendBtn = await screen.findByRole('button', { name: /Email receipt/i });
    expect(screen.getByText('p***s@example.com')).toBeTruthy();

    // 1. Network error keeps key for retry.
    fireEvent.click(sendBtn);
    await screen.findByText(/Network error while sending receipt email/i);

    // 2. Retry hits recorded 503 failure (same key).
    fireEvent.click(screen.getByRole('button', { name: /Retry email/i }));
    await screen.findByText(/took too long to respond/i);

    // 3. Retry after recorded failure uses a fresh key and succeeds.
    fireEvent.click(screen.getByRole('button', { name: /Retry email/i }));
    await waitFor(() => expect(screen.getByText(/Receipt emailed/i)).toBeTruthy());

    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[1].idempotencyKey).toBe(sentBodies[0].idempotencyKey);
    expect(sentBodies[2].idempotencyKey).not.toBe(sentBodies[1].idempotencyKey);
    expect(screen.getByText(/You can resend in/i)).toBeTruthy();
  });
});
