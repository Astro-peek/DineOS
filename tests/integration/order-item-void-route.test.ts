import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRestaurantAccess: vi.fn(),
  requireSupabaseDb: vi.fn(),
}));

vi.mock('@/lib/auth/session', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/session')>('@/lib/auth/session');
  return {
    ...actual,
    requireRestaurantAccess: mocks.requireRestaurantAccess,
  };
});
vi.mock('@/lib/db', async () => {
  const actual = await vi.importActual<typeof import('@/lib/db')>('@/lib/db');
  return {
    ...actual,
    requireSupabaseDb: mocks.requireSupabaseDb,
  };
});

import { AuthError } from '@/lib/auth/session';
import { POST } from '@/app/api/admin/orders/[orderId]/items/[itemId]/void/route';

beforeEach(() => {
  mocks.requireRestaurantAccess.mockReset();
  mocks.requireSupabaseDb.mockReset();
});

describe('POST /api/admin/orders/[orderId]/items/[itemId]/void (#119)', () => {
  it('returns 403 when caller lacks ORDERS_CANCEL permission', async () => {
    mocks.requireRestaurantAccess.mockRejectedValue(new AuthError('Forbidden', 403));

    const res = await POST(
      new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: 1,
          reason: 'Out of stock',
          idempotencyKey: 'key-12345678',
        }),
      }),
      { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
    );

    expect(res.status).toBe(403);
    expect(mocks.requireSupabaseDb).not.toHaveBeenCalled();
  });

  it('returns 400 when void reason is missing or quantity is invalid', async () => {
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });

    const res = await POST(
      new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: 0,
          reason: 'x',
          idempotencyKey: 'short',
        }),
      }),
      { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
    );

    expect(res.status).toBe(400);
    expect(mocks.requireSupabaseDb).not.toHaveBeenCalled();
  });
});
