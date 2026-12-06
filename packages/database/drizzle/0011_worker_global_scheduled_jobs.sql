-- The worker mirrors its global pg-boss schedules into scheduled_jobs with
-- tenant_id NULL. Permit only the worker role to manage those global rows;
-- tenant-owned rows continue to be governed by the authenticated tenant policy.
CREATE POLICY guardian_worker_global_scheduled_jobs
  ON public.scheduled_jobs
  FOR ALL
  TO guardian_worker
  USING (tenant_id IS NULL)
  WITH CHECK (tenant_id IS NULL);
