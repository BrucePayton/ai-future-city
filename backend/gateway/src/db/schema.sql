-- Skill Trading Platform Database Schema
-- Multi-tenant architecture with tenant isolation

-- 1) Tenants (租户/团队)
CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT UNIQUE,
  type TEXT NOT NULL DEFAULT 'individual' CHECK (type IN ('individual', 'team', 'enterprise')),
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'enterprise')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  openclaw_config JSONB,
  settings JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS tenants_slug ON tenants(slug);
CREATE INDEX IF NOT EXISTS tenants_status ON tenants(status);

-- 2) Users (用户) - can belong to multiple tenants
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id TEXT,
  display_name TEXT NOT NULL,
  email TEXT,
  avatar_url TEXT,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS users_external_id ON users(external_id);

-- 3) Tenant Users (租户成员关联)
CREATE TABLE IF NOT EXISTS tenant_users (
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  display_name TEXT,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, user_id)
);

-- 4) Skills (技能/服务)
CREATE TABLE IF NOT EXISTS skills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  owner_id UUID REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL,
  pricing JSONB NOT NULL DEFAULT '{"type":"fixed"}',
  commission_rate DECIMAL(5,2) DEFAULT 10.00,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  view_count INT DEFAULT 0,
  sales_count INT DEFAULT 0,
  avg_rating DECIMAL(3,2) DEFAULT 0.00,
  total_earnings DECIMAL(20,8) DEFAULT 0,
  tags TEXT[] DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS skills_tenant_id ON skills(tenant_id);
CREATE INDEX IF NOT EXISTS skills_owner_id ON skills(owner_id);
CREATE INDEX IF NOT EXISTS skills_category ON skills(category);
CREATE INDEX IF NOT EXISTS skills_status ON skills(status);

-- 6) Orders (订单)
CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id UUID REFERENCES skills(id),
  buyer_id UUID REFERENCES users(id),
  seller_id UUID REFERENCES users(id),
  amount DECIMAL(20,8) NOT NULL,
  commission DECIMAL(20,8) DEFAULT 0,
  net_amount DECIMAL(20,8) NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'completed', 'cancelled', 'refunded')),
  tx_hash TEXT,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS orders_skill_id ON orders(skill_id);
CREATE INDEX IF NOT EXISTS orders_buyer_id ON orders(buyer_id);
CREATE INDEX IF NOT EXISTS orders_seller_id ON orders(seller_id);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);

-- 5) Reviews (评价)
CREATE TABLE IF NOT EXISTS reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id UUID REFERENCES skills(id) ON DELETE CASCADE,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  reviewer_id UUID REFERENCES users(id),
  reviewee_id UUID REFERENCES users(id),
  rating INT NOT NULL CHECK (rating >= 1 AND rating <= 5),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS reviews_skill_id ON reviews(skill_id);
CREATE INDEX IF NOT EXISTS reviews_reviewer_id ON reviews(reviewer_id);

-- 7) Wallets (钱包)
CREATE TABLE IF NOT EXISTS wallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id),
  balance DECIMAL(20,8) DEFAULT 0,
  frozen DECIMAL(20,8) DEFAULT 0,
  total_earned DECIMAL(20,8) DEFAULT 0,
  total_withdrawn DECIMAL(20,8) DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, user_id)
);

CREATE INDEX IF NOT EXISTS wallets_tenant_id ON wallets(tenant_id);
CREATE INDEX IF NOT EXISTS wallets_user_id ON wallets(user_id);

-- 8) Transactions (交易记录)
CREATE TABLE IF NOT EXISTS transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id UUID REFERENCES wallets(id) ON DELETE CASCADE,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  amount DECIMAL(20,8) NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('deposit', 'withdraw', 'payment', 'commission', 'refund', 'freeze', 'unfreeze')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  tx_hash TEXT,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS transactions_wallet_id ON transactions(wallet_id);
CREATE INDEX IF NOT EXISTS transactions_order_id ON transactions(order_id);
CREATE INDEX IF NOT EXISTS transactions_type ON transactions(type);

-- 9) Withdrawals (提现)
CREATE TABLE IF NOT EXISTS withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id UUID REFERENCES wallets(id) ON DELETE CASCADE,
  amount DECIMAL(20,8) NOT NULL,
  fee DECIMAL(20,8) DEFAULT 0,
  net_amount DECIMAL(20,8) NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('crypto', 'bank', 'balance')),
  to_address TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'rejected')),
  tx_hash TEXT,
  reject_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS withdrawals_wallet_id ON withdrawals(wallet_id);
CREATE INDEX IF NOT EXISTS withdrawals_status ON withdrawals(status);

-- 10) Payment Orders (支付订单)
CREATE TABLE IF NOT EXISTS payment_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_no TEXT UNIQUE NOT NULL,
  user_id UUID REFERENCES users(id),
  amount DECIMAL(20,8) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  payment_method TEXT NOT NULL,
  product_id TEXT,
  product_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'expired', 'cancelled')),
  payment_url TEXT,
  qr_code TEXT,
  expires_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS payment_orders_order_no ON payment_orders(order_no);
CREATE INDEX IF NOT EXISTS payment_orders_user_id ON payment_orders(user_id);
CREATE INDEX IF NOT EXISTS payment_orders_status ON payment_orders(status);

-- 11) Top-up Orders (充值订单)
CREATE TABLE IF NOT EXISTS topup_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID UNIQUE NOT NULL,
  user_id UUID REFERENCES users(id),
  amount DECIMAL(20,8) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  payment_method TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  wallet_address TEXT,
  payment_url TEXT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12) Withdraw Orders (提现订单)
CREATE TABLE IF NOT EXISTS withdraw_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id),
  amount DECIMAL(20,8) NOT NULL,
  fee DECIMAL(20,8) DEFAULT 0,
  net_amount DECIMAL(20,8) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  method TEXT NOT NULL CHECK (method IN ('crypto', 'bank', 'balance')),
  to_address TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'rejected')),
  tx_hash TEXT,
  reject_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS withdraw_orders_user_id ON withdraw_orders(user_id);
CREATE INDEX IF NOT EXISTS withdraw_orders_status ON withdraw_orders(status);

-- 13) Platform Revenue (平台收入)
CREATE TABLE IF NOT EXISTS platform_revenue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type TEXT NOT NULL CHECK (source_type IN ('commission', 'subscription', 'listing', 'other')),
  source_id TEXT,
  amount DECIMAL(20,8) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'collected', 'refunded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS platform_revenue_source ON platform_revenue(source_type, source_id);

-- 14) Assistant Hidden/Delisted IDs (租户级别的助手隐藏/下线)
CREATE TABLE IF NOT EXISTS assistant_hidden_ids (
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS assistant_delisted_ids (
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

-- 15) Assistant configs use tenant-local string IDs, matching persistence-pg.
CREATE TABLE IF NOT EXISTS assistant_configs (
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  persona JSONB NOT NULL DEFAULT '{}',
  tools JSONB NOT NULL DEFAULT '[]',
  constraints JSONB NOT NULL DEFAULT '[]',
  cost_control JSONB NOT NULL DEFAULT '{}',
  chat_evaluate_pass_threshold DOUBLE PRECISION,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS assistant_configs_tenant ON assistant_configs(tenant_id);

-- 16) Sessions (会话存储)
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  data JSONB NOT NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS sessions_tenant_id ON sessions(tenant_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);

-- 19) Tasks (任务)
CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  skill_id UUID REFERENCES skills(id),
  creator_id UUID NOT NULL REFERENCES users(id),
  assigned_tenant_id UUID REFERENCES tenants(id),
  assigned_user_id UUID REFERENCES users(id),
  title TEXT NOT NULL,
  description TEXT,
  required_skills TEXT[] DEFAULT '{}',
  budget DECIMAL(20,8),
  deadline TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','matched','doing','done','cancelled')),
  match_mode TEXT NOT NULL DEFAULT 'auto' CHECK (match_mode IN ('auto','抢单','派单')),
  openclaw_config JSONB,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS tasks_tenant_id ON tasks(tenant_id);
CREATE INDEX IF NOT EXISTS tasks_skill_id ON tasks(skill_id);
CREATE INDEX IF NOT EXISTS tasks_creator_id ON tasks(creator_id);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS tasks_match_mode ON tasks(match_mode);

-- 19.1) Task Subtasks (任务拆分)
CREATE TABLE IF NOT EXISTS task_subtasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  assignee_id UUID REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','doing','done','cancelled')),
  priority INT DEFAULT 0,
  order_index INT DEFAULT 0,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS task_subtasks_tenant_id ON task_subtasks(tenant_id);
CREATE INDEX IF NOT EXISTS task_subtasks_task_id ON task_subtasks(task_id);
CREATE INDEX IF NOT EXISTS task_subtasks_assignee_id ON task_subtasks(assignee_id);
CREATE INDEX IF NOT EXISTS task_subtasks_status ON task_subtasks(status);

-- 17) Teams (临时组队)
CREATE TABLE IF NOT EXISTS teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  owner_id UUID NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'dissolved')),
  task_id UUID REFERENCES tasks(id),
  max_members INT DEFAULT 10,
  invite_code TEXT UNIQUE NOT NULL,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS teams_tenant_id ON teams(tenant_id);
CREATE INDEX IF NOT EXISTS teams_owner_id ON teams(owner_id);
CREATE INDEX IF NOT EXISTS teams_invite_code ON teams(invite_code);

-- 18) Team Members (团队成员)
CREATE TABLE IF NOT EXISTS team_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'left')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS team_members_team_id ON team_members(team_id);
CREATE INDEX IF NOT EXISTS team_members_user_id ON team_members(user_id);

-- 20) OpenClaw Cluster (OpenClaw 集群管理)
CREATE TABLE IF NOT EXISTS openclaw_instances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('platform', 'self-hosted', 'temporary')),
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'busy', 'maintenance')),
  url TEXT NOT NULL,
  token_hash TEXT,
  capacity INT DEFAULT 5,
  current_load INT DEFAULT 0,
  region TEXT,
  endpoint_type TEXT DEFAULT 'ws',
  metadata JSONB DEFAULT '{}',
  last_heartbeat TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS openclaw_instances_tenant_id ON openclaw_instances(tenant_id);
CREATE INDEX IF NOT EXISTS openclaw_instances_status ON openclaw_instances(status);
CREATE INDEX IF NOT EXISTS openclaw_instances_region ON openclaw_instances(region);

-- 21) Task Queue (异步任务队列)
CREATE TABLE IF NOT EXISTS task_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled')),
  payload JSONB NOT NULL,
  result JSONB,
  error TEXT,
  priority INT DEFAULT 0,
  scheduled_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  retry_count INT DEFAULT 0,
  max_retries INT DEFAULT 3,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS task_queue_tenant_id ON task_queue(tenant_id);
CREATE INDEX IF NOT EXISTS task_queue_status ON task_queue(status);
CREATE INDEX IF NOT EXISTS task_queue_type ON task_queue(type);
CREATE INDEX IF NOT EXISTS task_queue_priority ON task_queue(priority);

-- 22) Execution Nodes (多连接宿主机节点池 /ws/node-bridge)
CREATE TABLE IF NOT EXISTS execution_nodes (
  node_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  host_type TEXT NOT NULL,
  hostname TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('idle', 'busy', 'draining', 'offline')),
  availability TEXT NOT NULL DEFAULT 'offline' CHECK (availability IN ('idle_ready', 'user_active_busy', 'slot_full', 'outside_window', 'draining', 'offline')),
  telemetry_json JSONB,
  active_slots INT NOT NULL DEFAULT 0,
  max_slots INT NOT NULL DEFAULT 1,
  capabilities_json JSONB NOT NULL DEFAULT '{}',
  repo_roots_json JSONB NOT NULL DEFAULT '[]',
  last_heartbeat_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, node_id)
);

CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_status ON execution_nodes(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_execution_nodes_tenant_availability ON execution_nodes(tenant_id, availability);

-- 23) Orchestration Runs (DAG 编排批次)
CREATE TABLE IF NOT EXISTS orchestration_runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  workspace_id TEXT NOT NULL DEFAULT 'workspace-demo',
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'needs_you', 'completed', 'failed')),
  runtime_mode TEXT NOT NULL DEFAULT 'live',
  rework_count INT NOT NULL DEFAULT 0,
  max_rework_attempts INT NOT NULL DEFAULT 2,
  auto_merge BOOLEAN NOT NULL DEFAULT FALSE,
  auto_schedule BOOLEAN NOT NULL DEFAULT FALSE,
  mounted_asset_ids_json JSONB,
  disable_experience_injection BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_runs_tenant_updated ON orchestration_runs(tenant_id, updated_at DESC);

-- 24) Orchestration Tasks (编排子任务 DAG 节点)
CREATE TABLE IF NOT EXISTS orchestration_tasks (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  depends_on_json JSONB NOT NULL DEFAULT '[]',
  spec_json JSONB NOT NULL DEFAULT '{}',
  preferred_dialect TEXT NOT NULL,
  worktree_mode TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'dispatched', 'needs_you', 'settled', 'failed')),
  active_dispatch_id TEXT,
  receipt_json JSONB,
  rework_count INT NOT NULL DEFAULT 0,
  max_rework_attempts INT NOT NULL DEFAULT 2,
  auto_merge BOOLEAN NOT NULL DEFAULT FALSE,
  auto_schedule BOOLEAN NOT NULL DEFAULT FALSE,
  requeue_count INT NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('idle', 'normal', 'urgent')),
  mounted_asset_ids_json JSONB,
  injected_experience_ids_json JSONB,
  distilled_experience_id TEXT,
  disable_experience_injection BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_tasks_run_status ON orchestration_tasks(run_id, status);

-- 25) Orchestration Dispatches (Worker 派发实例与 Worktree 租约)
CREATE TABLE IF NOT EXISTS orchestration_dispatches (
  dispatch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  node_id TEXT,
  agent_dialect TEXT NOT NULL,
  effort TEXT NOT NULL,
  worktree_lease_json JSONB NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('working', 'waiting_reply', 'closed', 'exited', 'lost', 'preempted')),
  liveness TEXT NOT NULL CHECK (liveness IN ('verified_alive', 'confirmed_exited', 'unverifiable')),
  hold_mail_id TEXT,
  hold_expires_at BIGINT,
  keep_open BOOLEAN NOT NULL DEFAULT FALSE,
  follow_up_count INT NOT NULL DEFAULT 0,
  last_output_snippet TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}',
  started_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_run_task ON orchestration_dispatches(run_id, task_id);
CREATE INDEX IF NOT EXISTS idx_orchestration_dispatches_node_status ON orchestration_dispatches(node_id, status);

-- 26) Orchestration Mail (反应式唤醒信箱账本)
CREATE TABLE IF NOT EXISTS orchestration_mail (
  mail_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  dispatch_id TEXT,
  task_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('status', 'question', 'reply', 'handoff', 'escalation', 'worker_done', 'review_request', 'review_verdict')),
  from_actor TEXT NOT NULL,
  to_actor TEXT NOT NULL,
  body TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orchestration_mail_run_created ON orchestration_mail(run_id, created_at);

DO $$
DECLARE
  v_had_constraint BOOLEAN;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name = 'orchestration_mail'
  ) THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema()
        AND t.relname = 'orchestration_mail'
        AND c.conname = 'orchestration_mail_type_check'
    ) INTO v_had_constraint;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema()
        AND t.relname = 'orchestration_mail'
        AND c.conname = 'orchestration_mail_type_check'
        AND pg_get_constraintdef(c.oid) LIKE '%review_request%'
        AND pg_get_constraintdef(c.oid) LIKE '%review_verdict%'
    ) THEN
      ALTER TABLE orchestration_mail
        DROP CONSTRAINT IF EXISTS orchestration_mail_type_check;
      ALTER TABLE orchestration_mail
        ADD CONSTRAINT orchestration_mail_type_check
        CHECK (type IN (
          'status',
          'question',
          'reply',
          'handoff',
          'escalation',
          'worker_done',
          'review_request',
          'review_verdict'
        )) NOT VALID;
      IF v_had_constraint THEN
        ALTER TABLE orchestration_mail
          VALIDATE CONSTRAINT orchestration_mail_type_check;
      END IF;
    END IF;
  END IF;
END $$;

-- 27) Orchestration Needs You (人工决策门禁队列)
CREATE TABLE IF NOT EXISTS orchestration_needs_you (
  item_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  mail_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'decision_question',
  title TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL,
  options_json JSONB,
  retry_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  resolution TEXT,
  created_at BIGINT NOT NULL,
  resolved_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_orchestration_needs_you_run_status ON orchestration_needs_you(run_id, status);

-- 27.1) Orchestration Run Transitions (H-01 不可变增量状态图只追加表)
CREATE TABLE IF NOT EXISTS orchestration_run_transitions (
  run_id TEXT NOT NULL REFERENCES orchestration_runs(run_id) ON DELETE CASCADE,
  seq INT NOT NULL CHECK (seq >= 1),
  transition_type TEXT NOT NULL CHECK (transition_type IN ('run', 'task', 'dispatch', 'review', 'lease', 'mail', 'decision')),
  task_id TEXT,
  dispatch_id TEXT,
  node_id TEXT,
  host_type TEXT,
  lease_token BIGINT,
  from_state TEXT,
  to_state TEXT NOT NULL,
  trigger TEXT NOT NULL,
  timestamp_ms BIGINT NOT NULL,
  caused_by_seq INT,
  evidence_json JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY (run_id, seq)
);

-- 28) Enterprise MCP Server Assets (企业级 MCP 资产注册表)
CREATE TABLE IF NOT EXISTS mcp_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  description TEXT NOT NULL DEFAULT '',
  transport TEXT NOT NULL CHECK (transport IN ('stdio', 'sse', 'http')),
  command TEXT,
  args_json JSONB,
  url TEXT,
  env_refs_json JSONB NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'tenant' CHECK (visibility IN ('tenant', 'team', 'public')),
  tags_json JSONB NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_assets_tenant_status ON mcp_assets(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_mcp_assets_visibility_status ON mcp_assets(visibility, status);

-- 29) Enterprise Skill Assets (企业级 Skill 资产注册表)
CREATE TABLE IF NOT EXISTS skill_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  namespace TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  description TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'tenant' CHECK (visibility IN ('tenant', 'team', 'public')),
  tags_json JSONB NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_skill_assets_tenant_status ON skill_assets(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_skill_assets_visibility_status ON skill_assets(visibility, status);

-- 29.1) Assistants Devices & Workspace Sessions (同构助手在线态与活跃会话表)
CREATE TABLE IF NOT EXISTS assistants_devices (
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'pc',
  status TEXT NOT NULL DEFAULT 'offline',
  last_seen_at BIGINT NOT NULL DEFAULT 0,
  name TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS workspace_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workspace_sessions_tenant_status ON workspace_sessions(tenant_id, status);

-- 30) Experience Entries (P2 实战防坑经验库与混合检索底座)
CREATE TABLE IF NOT EXISTS experience_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  repo_pattern TEXT NOT NULL DEFAULT '*',
  dialect TEXT NOT NULL DEFAULT '*',
  title TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  solution TEXT NOT NULL,
  pitfalls_json JSONB NOT NULL DEFAULT '[]',
  tags_json JSONB NOT NULL DEFAULT '[]',
  source_run_id TEXT,
  source_task_id TEXT,
  source_dispatch_id TEXT,
  commit_sha TEXT,
  rework_recovered BOOLEAN NOT NULL DEFAULT FALSE,
  hit_count INT NOT NULL DEFAULT 0,
  helpful_score DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  fingerprint TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experience_entries_tenant_status
  ON experience_entries(tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_experience_entries_tenant_fingerprint
  ON experience_entries(tenant_id, fingerprint);

-- 31) Telemetry Samples (P2 多终端心跳闲忙采样时间序列表)
CREATE TABLE IF NOT EXISTS telemetry_samples (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  node_id TEXT NOT NULL,
  status TEXT NOT NULL,
  availability TEXT NOT NULL,
  active_slots INT NOT NULL DEFAULT 0,
  max_slots INT NOT NULL DEFAULT 1,
  hid_idle_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
  cpu_load_1m DOUBLE PRECISION NOT NULL DEFAULT 0,
  memory_free_pct DOUBLE PRECISION NOT NULL DEFAULT 50,
  user_active BOOLEAN NOT NULL DEFAULT FALSE,
  in_allowed_window BOOLEAN NOT NULL DEFAULT TRUE,
  preempt_count INT NOT NULL DEFAULT 0,
  sampled_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_samples_tenant_sampled
  ON telemetry_samples(tenant_id, sampled_at DESC);
CREATE INDEX IF NOT EXISTS idx_telemetry_samples_node_sampled
  ON telemetry_samples(node_id, sampled_at DESC);

-- 32) Audit Events (P2 全链路结构化可核验审计流水表)
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
  category TEXT NOT NULL CHECK (category IN ('node', 'dispatch', 'qa', 'asset', 'experience', 'auth')),
  action TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warn', 'error')),
  actor_id TEXT,
  run_id TEXT,
  task_id TEXT,
  dispatch_id TEXT,
  node_id TEXT,
  summary TEXT NOT NULL,
  metadata_json JSONB,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_created
  ON audit_events(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_category
  ON audit_events(tenant_id, category, created_at DESC);

-- Default tenant for development
INSERT INTO tenants (id, name, slug, type, plan, status)
VALUES ('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'Default Tenant', 'default', 'individual', 'free', 'active')
ON CONFLICT (id) DO NOTHING;

-- Default user for development
INSERT INTO users (id, display_name, email)
VALUES ('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'Default User', 'default@example.com')
ON CONFLICT (id) DO NOTHING;
-- BEGIN P3A (shared SQLite / PostgreSQL DDL)
CREATE TABLE IF NOT EXISTS project_spaces (
  project_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, team_id TEXT,
  slug TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  repo_url TEXT NOT NULL, default_branch TEXT NOT NULL, default_gate_command TEXT NOT NULL,
  default_mcp_ids_json TEXT NOT NULL, default_skill_ids_json TEXT NOT NULL,
  context_doc_md TEXT NOT NULL, access_policy TEXT NOT NULL, allowed_node_ids_json TEXT NOT NULL,
  git_provider TEXT NOT NULL DEFAULT 'none', git_api_base_url TEXT NOT NULL DEFAULT '',
  workspace_mode TEXT, webhook_secret_env_ref TEXT, outbound_allowed_domains_json TEXT,
  daily_token_budget BIGINT, owner_user_id TEXT,
  git_repo_path TEXT NOT NULL DEFAULT '', git_token_env_ref TEXT NOT NULL DEFAULT '',
  auto_create_pr BOOLEAN NOT NULL DEFAULT FALSE,
  require_qa_review BOOLEAN NOT NULL DEFAULT FALSE,
  allow_auto_merge BOOLEAN NOT NULL, publish_pr_branch_prefix TEXT NOT NULL,
  status TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, slug)
);
CREATE TABLE IF NOT EXISTS node_pairing_codes (
  code TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, team_id TEXT, created_by TEXT,
  label TEXT, allowed_project_ids_json TEXT, created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL, used_at BIGINT, used_by_node_id TEXT
);
CREATE TABLE IF NOT EXISTS node_credentials (
  node_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, team_id TEXT,
  label TEXT, allowed_project_ids_json TEXT, token_hash TEXT NOT NULL,
  hostname TEXT NOT NULL, host_type TEXT NOT NULL, os TEXT, arch TEXT,
  created_at BIGINT NOT NULL, last_used_at BIGINT, revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_node_credentials_tenant ON node_credentials(tenant_id);
-- END P3A

-- BEGIN R1
CREATE TABLE IF NOT EXISTS expert_bots (
  bot_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, slug TEXT NOT NULL,
  settings_json TEXT NOT NULL, soul_md TEXT NOT NULL, specialty TEXT,
  soul_revision INTEGER NOT NULL, memory_md TEXT NOT NULL,
  memory_line_count INTEGER NOT NULL, memory_revision INTEGER NOT NULL,
  created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
  UNIQUE (tenant_id, slug)
);
CREATE TABLE IF NOT EXISTS bot_memory_topics (
  bot_id TEXT NOT NULL REFERENCES expert_bots(bot_id) ON DELETE CASCADE,
  topic TEXT NOT NULL, content_md TEXT NOT NULL, revision INTEGER NOT NULL,
  updated_at BIGINT NOT NULL, PRIMARY KEY(bot_id, topic)
);
CREATE TABLE IF NOT EXISTS project_bot_bindings (
  tenant_id TEXT NOT NULL, project_id TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES expert_bots(bot_id),
  team_role TEXT NOT NULL, is_primary_super_agent INTEGER NOT NULL,
  is_primary_qa_reviewer INTEGER NOT NULL, created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL, PRIMARY KEY(tenant_id,project_id,bot_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_super ON project_bot_bindings(tenant_id,project_id) WHERE is_primary_super_agent=1;
CREATE UNIQUE INDEX IF NOT EXISTS one_reviewer ON project_bot_bindings(tenant_id,project_id) WHERE is_primary_qa_reviewer=1;
-- END R1

-- BEGIN R3 ARTIFACTS
CREATE TABLE IF NOT EXISTS project_artifacts (
  artifact_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  run_id TEXT,
  task_id TEXT,
  created_at BIGINT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_artifacts_lookup ON project_artifacts(tenant_id,project_id,created_at);
-- END R3 ARTIFACTS

-- BEGIN R4 IM_PROVIDER
CREATE TABLE IF NOT EXISTS im_channels (
  channel_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT,
  platform TEXT NOT NULL,
  name TEXT NOT NULL,
  connection_mode TEXT NOT NULL DEFAULT 'webhook',
  session_mode TEXT NOT NULL DEFAULT 'thread',
  region TEXT DEFAULT 'cn',
  api_base_url TEXT,
  app_id TEXT NOT NULL,
  app_secret_env_ref TEXT,
  verification_token_env_ref TEXT,
  encrypt_key_env_ref TEXT,
  corp_id TEXT,
  agent_id TEXT,
  ws_endpoint TEXT,
  default_bot_slug TEXT,
  stream_output_enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  last_connected_at BIGINT,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_im_channels_tenant ON im_channels(tenant_id, platform);

CREATE TABLE IF NOT EXISTS im_sessions (
  session_key TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  bot_slug TEXT,
  active_stream_card_id TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_im_sessions_run ON im_sessions(run_id);
CREATE INDEX IF NOT EXISTS idx_im_sessions_tenant_channel ON im_sessions(tenant_id, channel_id);

CREATE TABLE IF NOT EXISTS im_message_dedup (
  dedup_key TEXT PRIMARY KEY,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_im_message_dedup_expires ON im_message_dedup(expires_at);

CREATE TABLE IF NOT EXISTS agent_providers (
  provider_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  app_type TEXT NOT NULL,
  dialect TEXT NOT NULL,
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL DEFAULT 'official',
  base_url TEXT NOT NULL,
  api_key_env_ref TEXT,
  default_model TEXT,
  extra_env_json TEXT NOT NULL DEFAULT '{}',
  is_current INTEGER NOT NULL DEFAULT 0,
  in_failover_queue INTEGER NOT NULL DEFAULT 0,
  sort_index INTEGER NOT NULL DEFAULT 0,
  cost_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  limit_daily_usd DOUBLE PRECISION,
  limit_monthly_usd DOUBLE PRECISION,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_providers_failover
  ON agent_providers(tenant_id, app_type, in_failover_queue, sort_index);

CREATE TABLE IF NOT EXISTS provider_proxy_configs (
  tenant_id TEXT NOT NULL,
  app_type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, app_type)
);
-- END R4 IM_PROVIDER
