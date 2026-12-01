-- Run once in Supabase SQL Editor to speed up visit-plans board queries.
CREATE INDEX IF NOT EXISTS visit_plans_active_planned_date_idx
  ON public.visit_plans (planned_date, id)
  WHERE is_deleted = false;

CREATE INDEX IF NOT EXISTS visit_plans_active_user_planned_date_idx
  ON public.visit_plans (user_id, planned_date, id)
  WHERE is_deleted = false;
