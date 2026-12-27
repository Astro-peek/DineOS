-- PENDING MIGRATION: order_item_voids.sql
-- DO NOT assign a numeric prefix inside supabase/migrations/ until issue #85 resolves
-- the existing migration version collisions. Once #85 lands, move this file into
-- supabase/migrations/<next_version>_order_item_voids.sql.

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS voided_quantity integer NOT NULL DEFAULT 0
    CHECK (voided_quantity >= 0 AND voided_quantity <= quantity),
  ADD COLUMN IF NOT EXISTS void_status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (void_status IN ('ACTIVE', 'PARTIALLY_VOIDED', 'VOIDED'));

CREATE TABLE IF NOT EXISTS public.order_item_voids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES public.restaurants(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  order_item_id uuid NOT NULL REFERENCES public.order_items(id) ON DELETE RESTRICT,
  quantity_voided integer NOT NULL CHECK (quantity_voided > 0),
  reason text NOT NULL CHECK (char_length(trim(reason)) >= 3 AND char_length(reason) <= 500),
  voided_by uuid NOT NULL REFERENCES public.profiles(id),
  voided_by_role text NOT NULL CHECK (voided_by_role IN ('OWNER', 'MANAGER')),
  manager_override boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 8 AND 128),
  inventory_restored boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_order_item_voids_idempotency UNIQUE (order_item_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_order_item_voids_order
  ON public.order_item_voids (restaurant_id, order_id, created_at DESC);

ALTER TABLE public.order_item_voids ENABLE ROW LEVEL SECURITY;
