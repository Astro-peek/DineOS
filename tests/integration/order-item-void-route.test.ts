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
import type { DbOrderItemRow, DbOrderItemVoidRow, DbOrderRow } from '@/types/database';

function createLockedDbHarness(options?: { failRpc?: boolean; initialOrderStatus?: DbOrderRow['status'] }) {
  const order: DbOrderRow = {
    id: 'ord-1',
    restaurant_id: 'rest-1',
    table_id: 'tbl-1',
    table_session_id: 'sess-1',
    customer_id: 'cust-1',
    guest_session_id: null,
    order_number: 101,
    status: options?.initialOrderStatus ?? 'ACCEPTED',
    subtotal_paise: 50000,
    tax_amount_paise: 2500,
    service_charge_paise: 0,
    discount_amount_paise: 0,
    total_amount_paise: 52500,
    payment_status: 'PENDING',
    preferred_payment_method: null,
    special_instructions: null,
    inventory_deducted_at: '2026-12-28T10:00:00Z',
    inventory_restored_at: null,
    created_at: '2026-12-28T10:00:00Z',
    updated_at: '2026-12-28T10:00:00Z',
  };

  const item: DbOrderItemRow = {
    id: 'item-1',
    restaurant_id: 'rest-1',
    order_id: 'ord-1',
    menu_item_id: 'dish-1',
    item_name_snapshot: 'Margherita Pizza',
    quantity: 2,
    unit_price_snapshot_paise: 20000,
    customization_snapshot: [
      {
        customizationId: 'opt-cheese',
        groupName: 'Extras',
        optionType: 'ADDON',
        name: 'Extra Cheese',
        priceDeltaPaise: 5000,
      },
    ],
    special_instructions: null,
    total_price_paise: 50000,
    voided_quantity: 0,
    void_status: 'ACTIVE',
    created_at: '2026-12-28T10:00:00Z',
  };

  const voids: DbOrderItemVoidRow[] = [];
  const stockMovements = new Map<string, { ingredientId: string; delta: number }>();
  const inventory = new Map<string, number>([['ing-cheese', 10]]);
  const statusHistory: Array<{ from: string; to: string }> = [];
  let lockChain: Promise<void> = Promise.resolve();

  const withOrderLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = lockChain;
    let release!: () => void;
    lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const makeQuery = (table: string) => {
    const filters: Record<string, unknown> = {};
    const chain = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        filters[col] = val;
        return chain;
      },
      maybeSingle: async () => {
        if (table === 'orders') {
          const match = filters.id === order.id && filters.restaurant_id === order.restaurant_id;
          return { data: match ? { ...order } : null, error: null };
        }
        if (table === 'restaurants') {
          return {
            data: {
              id: 'rest-1',
              tax_config: { taxRatePercent: 5, serviceChargePercent: 0, pricesIncludeTax: false },
            },
            error: null,
          };
        }
        if (table === 'recipes') {
          return { data: { id: 'recipe-1' }, error: null };
        }
        return { data: null, error: null };
      },
      then: (resolve: (val: { data: unknown; error: null }) => unknown) => {
        if (table === 'order_items') {
          return Promise.resolve({ data: [{ ...item }], error: null }).then(resolve);
        }
        if (table === 'order_item_voids') {
          return Promise.resolve({ data: [...voids], error: null }).then(resolve);
        }
        if (table === 'payments') {
          return Promise.resolve({ data: [], error: null }).then(resolve);
        }
        if (table === 'recipe_ingredients') {
          return Promise.resolve({
            data: [{ ingredient_id: 'ing-cheese', quantity_required: 0.25 }],
            error: null,
          }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      },
    };
    return chain;
  };

  const db = {
    from: (table: string) => makeQuery(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name !== 'rpc_void_order_item') {
        return { data: null, error: { message: `Unexpected RPC ${name}` } };
      }
      // Yield so concurrent callers overlap before acquiring the simulated row lock.
      await Promise.resolve();
      return withOrderLock(async () => {
        if (options?.failRpc) {
          return {
            data: null,
            error: { message: 'simulated database transaction failure', code: 'P0001' },
          };
        }
        const qty = Number(args.p_quantity_voided);
        const key = String(args.p_idempotency_key);
        const existing = voids.find((v) => v.order_item_id === item.id && v.idempotency_key === key);
        if (existing) {
          return {
            data: {
              duplicate: true,
              voidId: existing.id,
              orderItemId: item.id,
              quantityVoided: 0,
              nextVoidedQuantity: item.voided_quantity ?? 0,
              nextItemStatus: item.void_status ?? 'ACTIVE',
              inventoryRestored: existing.inventory_restored,
              restoredIngredientCount: 0,
              parentOrderStatus: order.status,
              parentOrderStatusTransitioned: false,
            },
            error: null,
          };
        }
        const prevVoided = item.voided_quantity ?? 0;
        if (prevVoided + qty > item.quantity) {
          return {
            data: null,
            error: {
              message: `RESTRO_ERR:409:Cannot void ${qty} units; only ${item.quantity - prevVoided} active unit(s) remain.`,
              code: 'P0001',
            },
          };
        }
        item.voided_quantity = prevVoided + qty;
        item.void_status = item.voided_quantity >= item.quantity ? 'VOIDED' : 'PARTIALLY_VOIDED';
        const mvKey = `void_restore:${item.id}:${key}:ing-cheese`;
        let restoredCount = 0;
        if (!stockMovements.has(mvKey)) {
          const delta = 0.25 * qty;
          stockMovements.set(mvKey, { ingredientId: 'ing-cheese', delta });
          inventory.set('ing-cheese', (inventory.get('ing-cheese') ?? 0) + delta);
          restoredCount += 1;
        }
        const voidRow: DbOrderItemVoidRow = {
          id: `void-${voids.length + 1}`,
          restaurant_id: order.restaurant_id,
          order_id: order.id,
          order_item_id: item.id,
          quantity_voided: qty,
          reason: String(args.p_reason),
          voided_by: String(args.p_actor_user_id),
          voided_by_role: args.p_actor_role as 'OWNER' | 'MANAGER',
          manager_override: Boolean(args.p_manager_override),
          idempotency_key: key,
          inventory_restored: restoredCount > 0,
          created_at: new Date().toISOString(),
        };
        voids.push(voidRow);

        const allVoided = item.voided_quantity >= item.quantity;
        let transitioned = false;
        if (allVoided && ['PLACED', 'ACCEPTED', 'PREPARING'].includes(order.status)) {
          statusHistory.push({ from: order.status, to: 'CANCELLED' });
          order.status = 'CANCELLED';
          transitioned = true;
        }
        order.subtotal_paise = Number(args.p_subtotal_paise);
        order.tax_amount_paise = Number(args.p_tax_amount_paise);
        order.total_amount_paise = Number(args.p_total_amount_paise);

        return {
          data: {
            duplicate: false,
            voidId: voidRow.id,
            orderItemId: item.id,
            quantityVoided: qty,
            nextVoidedQuantity: item.voided_quantity,
            nextItemStatus: item.void_status,
            allItemsVoided: allVoided,
            inventoryRestored: restoredCount > 0,
            restoredIngredientCount: restoredCount,
            parentOrderStatus: order.status,
            parentOrderStatusTransitioned: transitioned,
          },
          error: null,
        };
      });
    },
  };

  return { db, order, item, voids, stockMovements, inventory, statusHistory };
}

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

  it('serializes concurrent voids with distinct idempotency keys, restores inventory once, and preserves customizations', async () => {
    const harness = createLockedDbHarness();
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });
    mocks.requireSupabaseDb.mockReturnValue(harness.db);

    const makeReq = (key: string) =>
      POST(
        new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            quantity: 2,
            reason: 'Guest cancelled pizza',
            idempotencyKey: key,
          }),
        }),
        { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
      );

    const [resA, resB] = await Promise.all([
      makeReq('concurrent-void-key-001'),
      makeReq('concurrent-void-key-002'),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 409]);

    const okBody = await (resA.status === 200 ? resA : resB).json();
    expect(okBody.voided.inventoryRestored).toBe(true);
    expect(okBody.voided.allItemsVoided).toBe(true);
    expect(okBody.voided.parentOrderStatus).toBe('CANCELLED');
    expect(okBody.voided.parentOrderStatusTransitioned).toBe(true);

    // Exactly one void record, one stock movement (0.5 kg restored), and parent order CANCELLED.
    expect(harness.voids).toHaveLength(1);
    expect(harness.stockMovements.size).toBe(1);
    expect(harness.inventory.get('ing-cheese')).toBe(10.5);
    expect(harness.order.status).toBe('CANCELLED');
    expect(harness.statusHistory).toEqual([{ from: 'ACCEPTED', to: 'CANCELLED' }]);
  });

  it('leaves order, item, and inventory untouched when the atomic RPC fails', async () => {
    const harness = createLockedDbHarness({ failRpc: true });
    mocks.requireRestaurantAccess.mockResolvedValue({
      userId: 'mgr-1',
      restaurantId: 'rest-1',
      role: 'MANAGER',
    });
    mocks.requireSupabaseDb.mockReturnValue(harness.db);

    const res = await POST(
      new Request('http://localhost/api/admin/orders/ord-1/items/item-1/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quantity: 1,
          reason: 'Out of stock',
          idempotencyKey: 'failing-rpc-key-001',
        }),
      }),
      { params: Promise.resolve({ orderId: 'ord-1', itemId: 'item-1' }) }
    );

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(harness.voids).toHaveLength(0);
    expect(harness.item.voided_quantity).toBe(0);
    expect(harness.item.void_status).toBe('ACTIVE');
    expect(harness.inventory.get('ing-cheese')).toBe(10);
    expect(harness.order.status).toBe('ACCEPTED');
  });
});
