import { NextResponse } from 'next/server';
import { requireRestaurantAccess } from '@/lib/auth/session';
import { requireSupabaseDb, unwrapList, unwrapMaybe } from '@/lib/db';
import { jsonError } from '@/lib/http/responses';
import { PERMISSIONS } from '@/lib/permissions/rbac';
import {
  ItemVoidError,
  orderItemVoidRequestSchema,
  planOrderItemVoid,
  type RecipeIngredientShare,
} from '@/services/orders/item-voids';
import type {
  DbOrderItemRow,
  DbOrderItemVoidRow,
  DbOrderRow,
  DbPaymentRow,
  DbRecipeIngredientRow,
  DbRecipeRow,
  DbRestaurantRow,
} from '@/types/database';

export async function POST(
  request: Request,
  context: { params: Promise<{ orderId: string; itemId: string }> }
) {
  try {
    const actor = await requireRestaurantAccess(['OWNER', 'MANAGER'], PERMISSIONS.ORDERS_CANCEL);
    const { orderId, itemId } = await context.params;
    const rawBody = await request.json().catch(() => null);
    const parsed = orderItemVoidRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || 'Invalid void request.' },
        { status: 400 }
      );
    }

    const db = requireSupabaseDb();
    const order = unwrapMaybe(
      await db
        .from('orders')
        .select('*')
        .eq('id', orderId)
        .eq('restaurant_id', actor.restaurantId)
        .maybeSingle<DbOrderRow>(),
      'getOrderForVoid'
    );
    if (!order) {
      return NextResponse.json({ error: 'Order not found.' }, { status: 404 });
    }

    const [itemsRes, restaurantRes, voidsRes, paymentsRes] = await Promise.all([
      db
        .from('order_items')
        .select('*')
        .eq('order_id', order.id)
        .eq('restaurant_id', actor.restaurantId),
      db
        .from('restaurants')
        .select('id, tax_config')
        .eq('id', actor.restaurantId)
        .maybeSingle<Pick<DbRestaurantRow, 'id' | 'tax_config'>>(),
      db
        .from('order_item_voids')
        .select('*')
        .eq('order_id', order.id)
        .eq('restaurant_id', actor.restaurantId),
      db
        .from('payments')
        .select('id, amount_paise, refunded_amount_paise, status, split_participant_id')
        .eq('order_id', order.id)
        .eq('restaurant_id', actor.restaurantId),
    ]);

    const allOrderItems = unwrapList(itemsRes, 'listOrderItemsForVoid') as DbOrderItemRow[];
    const targetItem = allOrderItems.find((item) => item.id === itemId);
    if (!targetItem) {
      return NextResponse.json({ error: 'Order item not found.' }, { status: 404 });
    }

    const existingVoids = unwrapList(voidsRes, 'listOrderItemVoids') as DbOrderItemVoidRow[];
    const payments = unwrapList(paymentsRes, 'listPaymentsForVoid') as Pick<
      DbPaymentRow,
      'id' | 'amount_paise' | 'refunded_amount_paise' | 'status' | 'split_participant_id'
    >[];

    const settledPaidPaise = payments
      .filter((p) => p.status === 'SUCCESS' || p.status === 'PARTIALLY_REFUNDED')
      .reduce((sum, p) => sum + Math.max(0, p.amount_paise - (p.refunded_amount_paise ?? 0)), 0);
    const hasSplitPayments = payments.some((p) => p.split_participant_id !== null);

    let recipeIngredients: RecipeIngredientShare[] = [];
    if (order.inventory_deducted_at && targetItem.menu_item_id) {
      const recipe = unwrapMaybe(
        await db
          .from('recipes')
          .select('id')
          .eq('restaurant_id', actor.restaurantId)
          .eq('menu_item_id', targetItem.menu_item_id)
          .maybeSingle<Pick<DbRecipeRow, 'id'>>(),
        'getRecipeForVoid'
      );
      if (recipe) {
        const rows = unwrapList(
          await db
            .from('recipe_ingredients')
            .select('ingredient_id, quantity_required')
            .eq('restaurant_id', actor.restaurantId)
            .eq('recipe_id', recipe.id),
          'listRecipeIngredientsForVoid'
        ) as Pick<DbRecipeIngredientRow, 'ingredient_id' | 'quantity_required'>[];
        recipeIngredients = rows.map((row) => ({
          ingredientId: row.ingredient_id,
          quantityPerUnit: Number(row.quantity_required),
        }));
      }
    }

    const restaurant = unwrapMaybe(restaurantRes, 'getRestaurantTaxConfigForVoid');
    const taxConfig = restaurant?.tax_config ?? {
      taxRatePercent: 0,
      serviceChargePercent: 0,
      pricesIncludeTax: false,
    };

    const plan = planOrderItemVoid({
      actorRestaurantId: actor.restaurantId,
      actorRole: actor.role,
      order,
      targetItem,
      allOrderItems,
      existingVoids,
      taxConfig,
      settledPaidPaise,
      hasSplitPayments,
      recipeIngredients,
      request: parsed.data,
    });

    if (plan.duplicate) {
      return NextResponse.json({ voided: plan, duplicate: true }, { status: 200 });
    }

    // Persist void audit record, preserving original item snapshot & quantity.
    const { error: voidInsertError } = await db.from('order_item_voids').insert({
      restaurant_id: actor.restaurantId,
      order_id: order.id,
      order_item_id: targetItem.id,
      quantity_voided: plan.quantityVoided,
      reason: parsed.data.reason,
      voided_by: actor.userId,
      voided_by_role: actor.role,
      manager_override: Boolean(parsed.data.managerOverride),
      idempotency_key: parsed.data.idempotencyKey,
      // Keep false until the atomic DB RPC (pending migration #85) applies inventory restoration rows.
      inventory_restored: false,
    });
    if (voidInsertError) {
      if (voidInsertError.code === '23505') {
        return NextResponse.json(
          { error: 'Duplicate void request already processed.' },
          { status: 409 }
        );
      }
      throw voidInsertError;
    }

    await Promise.all([
      db
        .from('order_items')
        .update({
          voided_quantity: plan.nextVoidedQuantity,
          void_status: plan.nextItemStatus,
        })
        .eq('id', targetItem.id)
        .eq('restaurant_id', actor.restaurantId),
      db
        .from('orders')
        .update({
          subtotal_paise: plan.pricing.subtotalPaise,
          tax_amount_paise: plan.pricing.taxAmountPaise,
          service_charge_paise: plan.pricing.serviceChargePaise,
          discount_amount_paise: plan.pricing.discountAmountPaise,
          total_amount_paise: plan.pricing.totalAmountPaise,
          updated_at: new Date().toISOString(),
        })
        .eq('id', order.id)
        .eq('restaurant_id', actor.restaurantId),
    ]);

    return NextResponse.json({ voided: plan, duplicate: false }, { status: 200 });
  } catch (err) {
    if (err instanceof ItemVoidError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    return jsonError(err);
  }
}
