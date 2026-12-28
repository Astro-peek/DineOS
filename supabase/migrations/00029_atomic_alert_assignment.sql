-- Make operational alert assignment and its ALERT_ASSIGNED audit log atomic.
--
-- Rollout: purely additive. No table, column, policy or data changes and no
-- backfill are required. Apply this file before deploying the application code
-- that calls public.rpc_assign_alert().

CREATE OR REPLACE FUNCTION public.rpc_assign_alert(
  p_restaurant_id UUID,
  p_alert_id UUID,
  p_actor_user_id UUID,
  p_actor_member_id UUID,
  p_assignee_user_id UUID,
  p_expected_assignee_id UUID,
  p_ip_address TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_alert public.alerts%ROWTYPE;
  v_target_status member_status;
  v_updated public.alerts%ROWTYPE;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  IF p_restaurant_id IS NULL
     OR p_alert_id IS NULL
     OR p_actor_user_id IS NULL
     OR p_actor_member_id IS NULL
     OR p_assignee_user_id IS NULL THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Invalid alert assignment parameters.' USING ERRCODE = 'P0001';
  END IF;

  -- Lock the alert row so competing assignment requests serialize cleanly.
  SELECT *
  INTO v_alert
  FROM public.alerts
  WHERE id = p_alert_id
    AND restaurant_id = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:404:Alert not found.' USING ERRCODE = 'P0001';
  END IF;

  IF v_alert.status = 'RESOLVED' THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Cannot assign a resolved alert.' USING ERRCODE = 'P0001';
  END IF;

  -- IS DISTINCT FROM handles NULL vs NULL and NULL vs UUID safely.
  IF v_alert.assigned_to IS DISTINCT FROM p_expected_assignee_id THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Alert assignment has changed. Refresh and try again.' USING ERRCODE = 'P0001';
  END IF;

  -- Re-check target membership under FOR SHARE so concurrent suspension is rejected.
  SELECT status
  INTO v_target_status
  FROM public.restaurant_members
  WHERE restaurant_id = p_restaurant_id
    AND user_id = p_assignee_user_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Target staff member does not belong to this restaurant.' USING ERRCODE = 'P0001';
  END IF;

  IF v_target_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'RESTRO_ERR:400:Target staff member is not active.' USING ERRCODE = 'P0001';
  END IF;

  -- No-op reassignment: return current row without writing a duplicate audit log.
  IF v_alert.assigned_to IS NOT DISTINCT FROM p_assignee_user_id THEN
    RETURN to_jsonb(v_alert);
  END IF;

  UPDATE public.alerts
  SET assigned_to = p_assignee_user_id,
      updated_at = v_now
  WHERE id = v_alert.id
    AND restaurant_id = p_restaurant_id
    AND status <> 'RESOLVED'
    AND assigned_to IS NOT DISTINCT FROM p_expected_assignee_id
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RESTRO_ERR:409:Alert assignment has changed or the alert was resolved. Refresh and try again.' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.staff_audit_logs (
    restaurant_id,
    actor_user_id,
    actor_member_id,
    action,
    entity_type,
    entity_id,
    metadata,
    ip_address
  ) VALUES (
    p_restaurant_id,
    p_actor_user_id,
    p_actor_member_id,
    'ALERT_ASSIGNED',
    'alert',
    v_alert.id::text,
    jsonb_build_object(
      'alertId', v_alert.id::text,
      'alertType', v_alert.type,
      'previousAssigneeId', v_alert.assigned_to,
      'newAssigneeId', p_assignee_user_id,
      'relatedEntityId', v_alert.related_entity_id
    ),
    p_ip_address
  );

  RETURN to_jsonb(v_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_assign_alert(UUID, UUID, UUID, UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_assign_alert(UUID, UUID, UUID, UUID, UUID, UUID, TEXT) TO service_role;
