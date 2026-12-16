CREATE TABLE corporate_projects (
    corporation INTEGER NOT NULL,
    id TEXT NOT NULL,
    manager INTEGER NOT NULL,
    manager_name TEXT NOT NULL,
    profile TEXT NOT NULL CHECK (json_valid(profile)),
    status TEXT NOT NULL CHECK (status IN ('draft','planning','pending_approval','approved','active','on_hold','completed','cancelled','archived')),
    revision INTEGER NOT NULL DEFAULT 1,
    mutation TEXT NOT NULL,
    plan_revision INTEGER,
    latest_plan INTEGER,
    approval TEXT CHECK (approval IS NULL OR json_valid(approval)),
    original_estimate TEXT,
    current_estimate TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (corporation,id)
) WITHOUT ROWID;

CREATE INDEX project_overview ON corporate_projects(corporation,status,updated_at DESC,id);

CREATE TABLE project_plans (
    corporation INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    parameters TEXT NOT NULL CHECK (json_valid(parameters)),
    snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
    estimate TEXT,
    release TEXT NOT NULL,
    author INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (corporation,project_id,version),
    FOREIGN KEY (corporation,project_id) REFERENCES corporate_projects(corporation,id)
) WITHOUT ROWID;

CREATE TABLE project_tasks (
    corporation INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    id TEXT NOT NULL,
    parent_id TEXT,
    details TEXT NOT NULL CHECK (json_valid(details)),
    status TEXT NOT NULL CHECK (status IN ('draft','ready','in_progress','completed','cancelled')),
    fulfilled INTEGER NOT NULL DEFAULT 0 CHECK (fulfilled>=0),
    actual_cost TEXT,
    order_id TEXT,
    plan_revision INTEGER,
    reviewed_plan_revision INTEGER,
    source_job TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (corporation,project_id,id),
    FOREIGN KEY (corporation,project_id) REFERENCES corporate_projects(corporation,id),
    FOREIGN KEY (corporation,project_id,parent_id) REFERENCES project_tasks(corporation,project_id,id),
    FOREIGN KEY (corporation,order_id) REFERENCES orders(corporation,id),
    FOREIGN KEY (corporation,project_id,plan_revision) REFERENCES project_plans(corporation,project_id,version)
) WITHOUT ROWID;

CREATE UNIQUE INDEX project_unique_order ON project_tasks(corporation,order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX project_unique_job ON project_tasks(corporation,project_id,plan_revision,source_job) WHERE source_job IS NOT NULL;

CREATE TABLE project_activity (
    corporation INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    actor INTEGER NOT NULL,
    actor_name TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    kind TEXT NOT NULL,
    data TEXT NOT NULL CHECK (json_valid(data)),
    PRIMARY KEY (corporation,project_id,revision),
    FOREIGN KEY (corporation,project_id) REFERENCES corporate_projects(corporation,id)
) WITHOUT ROWID;

CREATE TABLE project_expenses (
    corporation INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    id TEXT NOT NULL,
    category TEXT NOT NULL,
    amount TEXT NOT NULL,
    description TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    voided_at TEXT,
    PRIMARY KEY (corporation,project_id,id),
    FOREIGN KEY (corporation,project_id) REFERENCES corporate_projects(corporation,id)
) WITHOUT ROWID;
