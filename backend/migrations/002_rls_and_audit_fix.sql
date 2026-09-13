-- Close anonymous writes on the FNS tables, and repair the change audit.
--
-- State found 2026-09-13 (read-only catalog queries):
--   * RLS was OFF on articles, newsletter_drafts, db_change_audit and
--     anonymous_usage_tracking, and anon held INSERT/UPDATE/DELETE/TRUNCATE on
--     all four. The anon key ships in the public bundle, so anyone could delete
--     articles, rewrite the published newsletter, or erase the audit log.
--   * record_row_changes() could not run its UPDATE branch: the 3-field cap used
--     a set-returning function inside AND (42804), so every UPDATE that changed
--     a column on an audited table raised and rolled back. Since 2025-11-29 that
--     accident was the only thing stopping anon rewriting articles.analysis.
--
-- Legitimate writers are unaffected by RLS:
--   * woke_ai-news "Scrape News Articles" -> articles, via DATABASE_URL (postgres, BYPASSRLS)
--   * FNS backend /api/blog/ingest -> newsletter_drafts, via DATABASE_URL (postgres)
--   * edge function daily-db-changes -> db_change_audit, via service_role (BYPASSRLS)
--   * freaky_keisha-backend -> anonymous_usage_tracking, via service_role
--
-- Known consequence: /admin's updateArticleAnalysis (src/services/newsService.ts)
-- writes articles as anon. It has failed since 2025-11-29 and will now be refused
-- by RLS instead; it needs a server-side route to work at all.
--
-- ORDER MATTERS. RLS goes on before the trigger is repaired, in one transaction:
-- repairing the trigger alone would re-open anon UPDATE on articles.

BEGIN;

-- 1. Row level security: public read where the app reads, no anon writes.
ALTER TABLE public.articles ENABLE ROW LEVEL SECURITY;
CREATE POLICY articles_public_read ON public.articles
    FOR SELECT TO anon, authenticated USING (true);

ALTER TABLE public.newsletter_drafts ENABLE ROW LEVEL SECURITY;
CREATE POLICY newsletter_drafts_public_read ON public.newsletter_drafts
    FOR SELECT TO anon, authenticated USING (true);

-- No policies: only postgres and service_role may read or write these.
ALTER TABLE public.db_change_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.anonymous_usage_tracking ENABLE ROW LEVEL SECURITY;

-- RLS does not apply to TRUNCATE. Not reachable through PostgREST today, but
-- there is no reason for the API roles to hold it.
REVOKE TRUNCATE, TRIGGER, REFERENCES
    ON public.articles, public.newsletter_drafts,
       public.db_change_audit, public.anonymous_usage_tracking
    FROM anon, authenticated;

-- 2. The audit function. SECURITY DEFINER because blog_posts is written by the
-- browser as anon, and with RLS on db_change_audit an invoker-rights trigger
-- would make those inserts fail. Now also records DELETE, and keeps the OLD
-- value of changed columns so a rewrite can be seen and undone.
CREATE OR REPLACE FUNCTION public.record_row_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  row_json jsonb;
  old_json jsonb;
  changed_cols text[] := '{}';
  pk_cols text[];
  pk_vals jsonb := '{}'::jsonb;
  col text;
  summary_fields jsonb := '{}'::jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    row_json := to_jsonb(OLD);
  ELSE
    row_json := to_jsonb(NEW);
  END IF;

  SELECT array_agg(a.attname)
  INTO pk_cols
  FROM pg_index i
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
  WHERE i.indrelid = TG_RELID
    AND i.indisprimary;

  IF pk_cols IS NOT NULL THEN
    FOREACH col IN ARRAY pk_cols LOOP
      pk_vals := pk_vals || jsonb_build_object(col, row_json -> col);
    END LOOP;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    old_json := to_jsonb(OLD);
    FOR col IN SELECT key FROM jsonb_each(row_json) LOOP
      IF row_json -> col IS DISTINCT FROM old_json -> col THEN
        changed_cols := array_append(changed_cols, col);
        IF cardinality(changed_cols) <= 3 THEN
          summary_fields := summary_fields || jsonb_build_object(
            col, jsonb_build_object('old', old_json -> col, 'new', row_json -> col));
        END IF;
      END IF;
    END LOOP;
  ELSE
    SELECT array_agg(key) INTO changed_cols FROM jsonb_object_keys(row_json) AS key;
    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
    INTO summary_fields
    FROM (
      SELECT key, value FROM jsonb_each(row_json)
      WHERE key IN ('id', 'name', 'title', 'email', 'username')
        AND value <> 'null'::jsonb
      LIMIT 3
    ) s;
  END IF;

  INSERT INTO public.db_change_audit
    (table_schema, table_name, primary_keys, change_type, changed_columns, summary)
  VALUES
    (TG_TABLE_SCHEMA, TG_TABLE_NAME, pk_vals, TG_OP,
     COALESCE(changed_cols, '{}'), COALESCE(summary_fields, '{}'::jsonb));

  RETURN NULL;  -- AFTER ROW trigger: return value is ignored
END;
$function$;

REVOKE ALL ON FUNCTION public.record_row_changes() FROM PUBLIC, anon, authenticated;

-- 3. Fire on DELETE too, on the two tables whose tampering matters most.
DROP TRIGGER articles_audit_trigger ON public.articles;
CREATE TRIGGER articles_audit_trigger
    AFTER INSERT OR UPDATE OR DELETE ON public.articles
    FOR EACH ROW EXECUTE FUNCTION public.record_row_changes();

DROP TRIGGER blog_posts_audit_trigger ON public.blog_posts;
CREATE TRIGGER blog_posts_audit_trigger
    AFTER INSERT OR UPDATE OR DELETE ON public.blog_posts
    FOR EACH ROW EXECUTE FUNCTION public.record_row_changes();

-- newsletter_drafts is what /api/blog serves and has never been audited.
CREATE TRIGGER newsletter_drafts_audit_trigger
    AFTER INSERT OR UPDATE OR DELETE ON public.newsletter_drafts
    FOR EACH ROW EXECUTE FUNCTION public.record_row_changes();

COMMIT;

-- Verify (read-only):
--   select relname, relrowsecurity from pg_class
--    where relnamespace = 'public'::regnamespace
--      and relname in ('articles','newsletter_drafts','db_change_audit','anonymous_usage_tracking');
--   -- after the next daily ingest (~14:45Z) an UPDATE row should appear if the day is re-run:
--   select change_type, table_name, count(*) from db_change_audit group by 1, 2;
