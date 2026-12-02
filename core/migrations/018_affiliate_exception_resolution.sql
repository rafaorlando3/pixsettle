ALTER TABLE state_transitions
  ADD COLUMN resolved_exception_id bigint REFERENCES state_transitions(id),
  ADD COLUMN exception_actor text,
  ADD COLUMN exception_code text,
  ADD COLUMN exception_fact_key text,
  ADD CONSTRAINT affiliate_exception_resolution_shape CHECK (
    CASE WHEN entity = 'affiliate_exception' AND to_state = 'resolved' THEN
      resolved_exception_id IS NOT NULL AND source = 'merchant_review'
      AND exception_actor IS NOT NULL AND btrim(exception_actor) <> ''
      AND reason IS NOT NULL AND btrim(reason) <> ''
    ELSE resolved_exception_id IS NULL AND exception_actor IS NULL END
  );

CREATE UNIQUE INDEX affiliate_exception_one_resolution
  ON state_transitions (resolved_exception_id) WHERE resolved_exception_id IS NOT NULL;

CREATE UNIQUE INDEX affiliate_exception_one_fact
  ON state_transitions (entity_id, source, exception_fact_key) WHERE exception_fact_key IS NOT NULL;

CREATE INDEX affiliate_exception_incidents
  ON state_transitions (entity_id, source, to_state, lower(reason), id)
  WHERE entity = 'affiliate_exception' AND to_state <> 'resolved';
