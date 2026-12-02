LOCK TABLE state_transitions IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM state_transitions
     WHERE resolved_exception_id IS NOT NULL OR exception_fact_key IS NOT NULL
        OR exception_actor IS NOT NULL OR exception_code IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'affiliate exception audit exists; retain migration 018 and roll back code only';
  END IF;
END $$;

DROP INDEX affiliate_exception_incidents;
DROP INDEX affiliate_exception_one_fact;
DROP INDEX affiliate_exception_one_resolution;
ALTER TABLE state_transitions
  DROP CONSTRAINT affiliate_exception_resolution_shape,
  DROP COLUMN resolved_exception_id,
  DROP COLUMN exception_actor,
  DROP COLUMN exception_code,
  DROP COLUMN exception_fact_key;
