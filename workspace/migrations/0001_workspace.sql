CREATE TABLE sessions (
    digest TEXT PRIMARY KEY,
    corporation INTEGER NOT NULL,
    pilot INTEGER NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('browser','pair','desktop')),
    expires INTEGER NOT NULL,
    verified INTEGER NOT NULL
);
CREATE INDEX session_expiration ON sessions(expires);

CREATE TABLE orders (
    corporation INTEGER NOT NULL,
    id TEXT NOT NULL,
    item TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    pickup TEXT NOT NULL,
    destination TEXT NOT NULL,
    due TEXT NOT NULL,
    notes TEXT NOT NULL,
    requester INTEGER NOT NULL,
    requestedBy TEXT NOT NULL,
    assignee INTEGER,
    assignedTo TEXT,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    history TEXT NOT NULL,
    PRIMARY KEY (corporation, id)
);
CREATE INDEX order_deadlines ON orders(corporation, due);
