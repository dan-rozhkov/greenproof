-- Гейт на PR: ожидания и итоги проверки `greenproof / test strength`.
CREATE TABLE gate_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  pr_number int NOT NULL,
  head_sha text NOT NULL,
  base_sha text NOT NULL,
  check_run_id bigint,
  state text NOT NULL CHECK (state IN ('waiting_deploy', 'queued', 'running', 'done', 'superseded', 'expired')),
  run_id uuid REFERENCES runs(id) ON DELETE SET NULL,
  changed_files text[] NOT NULL,
  private boolean NOT NULL,
  -- снимок политики из базового коммита PR: deployment_status и sweeper не ходят за конфигом повторно
  policy jsonb NOT NULL,
  conclusion text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo_id, pr_number, head_sha)
);
CREATE INDEX gate_checks_state_idx ON gate_checks (state, created_at);
CREATE INDEX gate_checks_run_idx ON gate_checks (run_id);

ALTER TABLE runs
  ADD COLUMN pr_number int,
  ADD COLUMN target_files text[],
  ADD COLUMN base_url_override text;
