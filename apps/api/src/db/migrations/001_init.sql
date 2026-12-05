CREATE TABLE tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token_sha256 text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE installations (
  id bigint PRIMARY KEY,
  -- NULL до привязки установки админом (link-installation)
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  account_login text NOT NULL,
  suspended_at timestamptz,
  deleted_at timestamptz
);

CREATE TABLE repos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  installation_id bigint REFERENCES installations(id),
  full_name text NOT NULL,
  base_url text,
  variables jsonb NOT NULL DEFAULT '{}',
  egress_allow text[] NOT NULL DEFAULT '{}',
  UNIQUE NULLS NOT DISTINCT (tenant_id, full_name)
);

CREATE TABLE repo_secrets (
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  name text NOT NULL,
  ciphertext bytea NOT NULL,
  iv bytea NOT NULL,
  tag bytea NOT NULL,
  PRIMARY KEY (repo_id, name)
);

CREATE TABLE runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  repo_id uuid REFERENCES repos(id) ON DELETE SET NULL,
  -- имя репозитория (нормализованное), если загрузивший его не заведён в repos
  repo_name text,
  source text NOT NULL CHECK (source IN ('hosted', 'agent')),
  commit_sha text,
  ref text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'expired')),
  error_code text,
  error_message text,
  share_token text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  lease_until timestamptz,
  worker_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  report jsonb,
  log text,
  delivery_id text UNIQUE
);
CREATE INDEX runs_queue_idx ON runs (status, created_at);
CREATE INDEX runs_tenant_idx ON runs (tenant_id, created_at DESC);

CREATE TABLE webhook_deliveries (
  id text PRIMARY KEY,
  event text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  -- время последней попытки обработки (для повторов reprocessPendingDeliveries)
  updated_at timestamptz NOT NULL DEFAULT now(),
  outcome text,
  -- сырой payload: GitHub сам не повторяет доставки, повтор делаем мы
  payload jsonb,
  attempts int NOT NULL DEFAULT 0,
  last_error text
);
