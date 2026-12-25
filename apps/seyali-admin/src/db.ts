import { DatabaseSync } from "node:sqlite"
import { one } from "./json.ts"
import { VersionRow } from "./rows.ts"
import { grantInternalZdrExceptions, labelProviderRetention } from "./retention-migrations.ts"

export type Db = DatabaseSync
export type Migration = string | ((db: Db) => void)

const migrations: readonly Migration[] = [
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE members (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    seat_tier TEXT NOT NULL DEFAULT 'standard' CHECK (seat_tier IN ('standard', 'premium')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'scim', 'sso')),
    external_id TEXT,
    signed_out_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'scim')),
    external_id TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE group_members (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, member_id)
  );

  CREATE TABLE roles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    permissions TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE role_assignments (
    role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('member', 'group')),
    subject_id TEXT NOT NULL,
    PRIMARY KEY (role_id, subject_type, subject_id)
  );

  CREATE TABLE keys (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('personal', 'admin', 'scim', 'session')),
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER,
    last_used_at INTEGER
  );

  CREATE TABLE policies (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('agent', 'models', 'retention')),
    scope_type TEXT NOT NULL CHECK (scope_type IN ('org', 'group')),
    scope_id TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (kind, scope_type, scope_id)
  );

  CREATE TABLE budgets (
    id TEXT PRIMARY KEY,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('org', 'group', 'member', 'tier')),
    scope_id TEXT NOT NULL DEFAULT '',
    period TEXT NOT NULL CHECK (period IN ('day', 'week', 'month')),
    limit_usd REAL NOT NULL CHECK (limit_usd >= 0),
    mode TEXT NOT NULL CHECK (mode IN ('hard', 'soft')),
    pooled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE usage (
    id TEXT PRIMARY KEY,
    ts INTEGER NOT NULL,
    member_id TEXT NOT NULL,
    model TEXT NOT NULL,
    client TEXT NOT NULL DEFAULT 'unknown',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    status INTEGER NOT NULL,
    verdict TEXT NOT NULL DEFAULT 'allowed'
  );
  CREATE INDEX usage_member_ts ON usage (member_id, ts);
  CREATE INDEX usage_ts ON usage (ts);

  CREATE TABLE usage_groups (
    usage_id TEXT NOT NULL REFERENCES usage(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL,
    PRIMARY KEY (usage_id, group_id)
  );
  CREATE INDEX usage_groups_group ON usage_groups (group_id);

  CREATE TABLE transcripts (
    id TEXT PRIMARY KEY,
    usage_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    member_id TEXT NOT NULL,
    model TEXT NOT NULL,
    request TEXT NOT NULL,
    response TEXT NOT NULL,
    delete_after INTEGER NOT NULL
  );
  CREATE INDEX transcripts_member_ts ON transcripts (member_id, ts);
  CREATE INDEX transcripts_delete_after ON transcripts (delete_after);

  CREATE TABLE legal_holds (
    id TEXT PRIMARY KEY,
    member_id TEXT,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    released_at INTEGER
  );

  CREATE TABLE coding_events (
    id TEXT PRIMARY KEY,
    ts INTEGER NOT NULL,
    member_id TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '',
    lines_added INTEGER NOT NULL DEFAULT 0,
    lines_removed INTEGER NOT NULL DEFAULT 0,
    lines_accepted INTEGER NOT NULL DEFAULT 0,
    commits INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX coding_events_member_ts ON coding_events (member_id, ts);

  CREATE TABLE audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '{}',
    ip TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX audit_ts ON audit (ts);

  CREATE TABLE siem_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    event TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );
  `,
  `
  CREATE TABLE sign_in_attempts (
    state TEXT PRIMARY KEY,
    nonce TEXT NOT NULL,
    verifier TEXT NOT NULL,
    return_to TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    position INTEGER NOT NULL,
    config TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  INSERT INTO providers (id, position, config, created_at, updated_at)
  SELECT 'prv_model_endpoint', 0,
         json_object('name', 'Model endpoint', 'kind', 'openai',
                     'baseURL', json_extract(value, '$.upstream.baseURL'),
                     'apiKey', json_extract(value, '$.upstream.apiKey'),
                     'vertex', NULL, 'prefix', NULL, 'models', json('[]'), 'enabled', json('true')),
         CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM settings
  WHERE key = 'org' AND json_extract(value, '$.upstream.baseURL') IS NOT NULL;

  UPDATE settings SET value = json_remove(value, '$.upstream') WHERE key = 'org';
  `,
  `
  CREATE TABLE desktop_grants (
    hash TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  `,
  `
  CREATE TABLE plugins (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    owner_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    org_wide INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE config_objects (
    id TEXT PRIMARY KEY,
    plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
    object_type TEXT NOT NULL CHECK (object_type IN ('skill', 'agent', 'command')),
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    current_version_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (plugin_id, object_type, name)
  );

  CREATE TABLE config_versions (
    id TEXT PRIMARY KEY,
    config_object_id TEXT NOT NULL REFERENCES config_objects(id) ON DELETE CASCADE,
    raw_source_text TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE plugin_access (
    id TEXT PRIMARY KEY,
    plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
    member_id TEXT REFERENCES members(id) ON DELETE CASCADE,
    group_id TEXT REFERENCES groups(id) ON DELETE CASCADE,
    org_wide INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE mcp_connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    auth_type TEXT NOT NULL CHECK (auth_type IN ('none', 'apikey')),
    credential_mode TEXT NOT NULL CHECK (credential_mode IN ('shared', 'per_member')),
    shared_secret TEXT,
    access TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE mcp_member_credentials (
    connection_id TEXT NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    secret TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (connection_id, member_id)
  );
  `,
  `
  CREATE TABLE automations (
    id TEXT PRIMARY KEY,
    owner_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    origin TEXT NOT NULL DEFAULT 'automation' CHECK (origin IN ('automation', 'one_off')),
    state TEXT NOT NULL CHECK (state IN ('active', 'inactive', 'needs_attention', 'archived')),
    current_revision_id TEXT NOT NULL,
    next_due_at INTEGER,
    latest_run_at INTEGER,
    latest_successful_run_id TEXT,
    attention TEXT,
    sharing TEXT NOT NULL DEFAULT '{"orgWide":false,"memberIds":[],"teamIds":[]}',
    shared_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER
  );
  CREATE INDEX automations_owner ON automations (owner_member_id, created_at);
  CREATE INDEX automations_due ON automations (state, next_due_at);

  CREATE TABLE automation_revisions (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    instructions TEXT NOT NULL,
    schedule TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    model_variant TEXT,
    execution_target TEXT NOT NULL CHECK (execution_target IN ('desktop', 'cloud')),
    workspace_id TEXT,
    maximum_runtime_ms INTEGER NOT NULL,
    digest TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (automation_id, version)
  );

  CREATE TABLE automation_runs (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    revision_id TEXT NOT NULL REFERENCES automation_revisions(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'recovery', 'manual')),
    scheduled_for INTEGER,
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled', 'skipped')),
    execution_target TEXT NOT NULL CHECK (execution_target IN ('desktop', 'cloud')),
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    model_variant TEXT,
    available_at INTEGER NOT NULL,
    lease_owner TEXT,
    lease_expires_at INTEGER,
    heartbeat_at INTEGER,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER,
    finished_at INTEGER,
    error TEXT,
    result_summary TEXT,
    session_id TEXT,
    workspace_id TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cost_micros INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX automation_runs_status ON automation_runs (status, execution_target, available_at);
  CREATE INDEX automation_runs_automation ON automation_runs (automation_id, created_at);

  CREATE TABLE automation_run_events (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (run_id, attempt, sequence)
  );

  CREATE TABLE automation_runners (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    app_version TEXT NOT NULL,
    capabilities TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE INDEX automation_runners_member ON automation_runners (member_id, last_seen_at);
  `,
  `
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    plugin_id TEXT NOT NULL UNIQUE REFERENCES plugins(id) ON DELETE CASCADE,
    owner_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT,
    current_revision_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE artifact_revisions (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT,
    react_source TEXT NOT NULL,
    css_source TEXT NOT NULL,
    text_fallback TEXT NOT NULL,
    tools TEXT NOT NULL,
    storage TEXT,
    html TEXT NOT NULL,
    digest TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX artifact_revisions_artifact ON artifact_revisions (artifact_id, created_at);

  CREATE TABLE artifact_rows (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    collection TEXT NOT NULL,
    data TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    delete_after INTEGER NOT NULL
  );
  CREATE INDEX artifact_rows_collection ON artifact_rows (artifact_id, collection, created_at);
  CREATE INDEX artifact_rows_expiry ON artifact_rows (delete_after);
  `,
  `
  ALTER TABLE automation_runners ADD COLUMN label TEXT;
  ALTER TABLE automation_runners ADD COLUMN disconnected_at INTEGER;

  CREATE TABLE push_devices (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('ios')),
    environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
    token TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX push_devices_member ON push_devices (member_id);
  CREATE INDEX push_devices_key ON push_devices (key_id);
  `,
  `
  CREATE TABLE handoff_computers (
    runner_id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE handoffs (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    runner_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    folder_name TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('local', 'checkpointed', 'moving', 'cloud', 'returning', 'returned', 'discarded', 'failed')),
    session_status TEXT NOT NULL CHECK (session_status IN ('running', 'waiting', 'idle')),
    last_step_at INTEGER,
    checkpoint_id TEXT,
    base_checkpoint_id TEXT,
    reason TEXT,
    error_code TEXT,
    error_message TEXT,
    key_id TEXT,
    cloud_status TEXT,
    files INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    moved_at INTEGER,
    returning_at INTEGER,
    return_ready_at INTEGER,
    return_resume INTEGER,
    return_session_sha256 TEXT,
    return_session_size INTEGER,
    return_skipped TEXT,
    finished_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX handoffs_active ON handoffs (runner_id, workspace_id, session_id)
    WHERE state IN ('local', 'checkpointed', 'moving', 'cloud', 'returning');
  CREATE INDEX handoffs_member ON handoffs (member_id, state);
  CREATE INDEX handoffs_expiry ON handoffs (expires_at);

  CREATE TABLE handoff_checkpoints (
    id TEXT PRIMARY KEY,
    handoff_id TEXT NOT NULL REFERENCES handoffs(id) ON DELETE CASCADE,
    base_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'committed')),
    session_status TEXT NOT NULL CHECK (session_status IN ('running', 'waiting', 'idle')),
    step_at INTEGER NOT NULL,
    session_sha256 TEXT NOT NULL,
    session_size INTEGER NOT NULL,
    git INTEGER NOT NULL,
    ignores TEXT NOT NULL,
    files INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    committed_at INTEGER
  );
  CREATE INDEX handoff_checkpoints_handoff ON handoff_checkpoints (handoff_id, status);

  CREATE TABLE handoff_files (
    checkpoint_id TEXT NOT NULL REFERENCES handoff_checkpoints(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'symlink')),
    sha256 TEXT,
    size INTEGER NOT NULL,
    mode INTEGER NOT NULL,
    target TEXT,
    PRIMARY KEY (checkpoint_id, path)
  );
  CREATE INDEX handoff_files_sha256 ON handoff_files (sha256);

  CREATE TABLE handoff_changes (
    handoff_id TEXT NOT NULL REFERENCES handoffs(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('write', 'delete')),
    kind TEXT CHECK (kind IN ('file', 'symlink')),
    sha256 TEXT,
    size INTEGER,
    mode INTEGER,
    target TEXT,
    base_kind TEXT CHECK (base_kind IN ('file', 'symlink')),
    base_sha256 TEXT,
    base_target TEXT,
    PRIMARY KEY (handoff_id, path)
  );
  CREATE INDEX handoff_changes_sha256 ON handoff_changes (sha256);

  CREATE TABLE handoff_blobs (
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, sha256)
  );
  `,
  `
  CREATE TABLE remote_session_holders (
    command_id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    runner_id TEXT NOT NULL REFERENCES automation_runners(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('remote_session_create', 'remote_session_attach')),
    workspace_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (runner_id, workspace_id, session_id)
  );
  ALTER TABLE automation_runners ADD COLUMN session_access TEXT CHECK (session_access IN ('off', 'created', 'all'));
  ALTER TABLE automation_runners ADD COLUMN session_access_chosen INTEGER;
  `,
  `
  CREATE TABLE config_version_files (
    version_id TEXT NOT NULL REFERENCES config_versions(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (version_id, path)
  );
  ALTER TABLE plugins ADD COLUMN builtin TEXT;
  ALTER TABLE config_objects ADD COLUMN models TEXT NOT NULL DEFAULT '[]';
  CREATE UNIQUE INDEX plugins_builtin ON plugins (builtin) WHERE builtin IS NOT NULL;
  `,
  `
  CREATE TABLE cyber_applications (
    id TEXT PRIMARY KEY,
    applicant_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    applicant_email TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('submitted', 'needs_info', 'approved', 'rejected', 'expired', 'revoked')),
    company_name TEXT NOT NULL,
    website TEXT NOT NULL,
    domain TEXT NOT NULL,
    company_country TEXT NOT NULL,
    applicant_country TEXT NOT NULL,
    lead_name TEXT NOT NULL,
    lead_role TEXT NOT NULL,
    lead_email TEXT NOT NULL,
    use_case TEXT NOT NULL,
    systems TEXT NOT NULL,
    systems_attested_at INTEGER NOT NULL,
    models TEXT NOT NULL,
    aup_version TEXT NOT NULL,
    aup_sha256 TEXT NOT NULL,
    aup_accepted_at INTEGER NOT NULL,
    domain_token TEXT NOT NULL,
    domain_verified_at INTEGER,
    domain_checked_at INTEGER,
    domain_check TEXT,
    checklist TEXT NOT NULL DEFAULT '{}',
    message TEXT,
    decided_by TEXT,
    decided_at INTEGER,
    submitted_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX cyber_applications_status ON cyber_applications (status, submitted_at);
  CREATE INDEX cyber_applications_applicant ON cyber_applications (applicant_member_id);

  CREATE TABLE cyber_application_people (
    application_id TEXT NOT NULL REFERENCES cyber_applications(id) ON DELETE CASCADE,
    email TEXT NOT NULL COLLATE NOCASE,
    member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    PRIMARY KEY (application_id, email)
  );

  CREATE TABLE cyber_grants (
    id TEXT PRIMARY KEY,
    application_id TEXT NOT NULL REFERENCES cyber_applications(id) ON DELETE CASCADE,
    email TEXT NOT NULL COLLATE NOCASE,
    member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    invited INTEGER NOT NULL DEFAULT 0,
    model TEXT NOT NULL,
    aup_version TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    renewed_at INTEGER,
    revoked_at INTEGER,
    revoked_by TEXT,
    revoke_reason TEXT
  );
  CREATE INDEX cyber_grants_member ON cyber_grants (member_id);
  CREATE INDEX cyber_grants_email ON cyber_grants (email);
  CREATE INDEX cyber_grants_application ON cyber_grants (application_id);

  CREATE TABLE cyber_grant_ips (
    grant_id TEXT NOT NULL REFERENCES cyber_grants(id) ON DELETE CASCADE,
    day INTEGER NOT NULL,
    ip_hash TEXT NOT NULL,
    PRIMARY KEY (grant_id, day, ip_hash)
  );
  CREATE INDEX cyber_grant_ips_day ON cyber_grant_ips (day);

  INSERT OR IGNORE INTO roles (id, name, permissions, created_at)
  VALUES ('role_cyber_reviewer', 'Cyber reviewer', '["cyber.review"]', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  `,
  `
  CREATE TABLE credit_ledger (
    id TEXT PRIMARY KEY,
    ts INTEGER NOT NULL,
    month TEXT NOT NULL,
    member_id TEXT NOT NULL,
    model TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('hold', 'charge')),
    credits REAL NOT NULL CHECK (credits >= 0),
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    usage_id TEXT,
    expires_at INTEGER
  );
  CREATE INDEX credit_ledger_month ON credit_ledger (month, kind);
  CREATE INDEX credit_ledger_member ON credit_ledger (member_id, month);

  CREATE TABLE metered_use (
    id TEXT PRIMARY KEY,
    ts INTEGER NOT NULL,
    month TEXT NOT NULL,
    member_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('handoff_ms', 'scan')),
    amount REAL NOT NULL CHECK (amount >= 0),
    ref TEXT
  );
  CREATE INDEX metered_use_month ON metered_use (month, kind);

  CREATE TABLE request_rate (
    member_id TEXT NOT NULL,
    minute INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (member_id, minute)
  );
  `,
  labelProviderRetention,
  grantInternalZdrExceptions,
]

export function openDb(path: string): Db {
  const db = new DatabaseSync(path)
  db.exec("PRAGMA foreign_keys = ON")
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL")
  return migrate(db)
}

export function migrate(db: Db, through = migrations.length): Db {
  return runMigrations(db, migrations, "schema_version", through)
}

export function runMigrations(db: Db, list: readonly Migration[], table: "schema_version" | "platform_schema_version", through = list.length): Db {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (version INTEGER NOT NULL)`)
  const row = one(VersionRow, db.prepare(`SELECT version FROM ${table}`).get())
  if (!row) db.prepare(`INSERT INTO ${table} (version) VALUES (0)`).run()
  const applied = row?.version ?? 0
  for (const [index, sql] of list.entries()) {
    if (index < applied || index >= through) continue
    transaction(db, () => {
      if (typeof sql === "string") db.exec(sql)
      else sql(db)
      db.prepare(`UPDATE ${table} SET version = ?`).run(index + 1)
    })
  }
  return db
}

export function transaction<T>(db: Db, work: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = work()
    db.exec("COMMIT")
    return result
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}
