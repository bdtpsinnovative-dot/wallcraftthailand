ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS name_th text;

CREATE INDEX IF NOT EXISTS companies_name_idx
  ON public.companies (name);

CREATE INDEX IF NOT EXISTS companies_name_th_idx
  ON public.companies (name_th)
  WHERE name_th IS NOT NULL;
