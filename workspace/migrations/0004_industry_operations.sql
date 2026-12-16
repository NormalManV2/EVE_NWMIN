ALTER TABLE orders ADD COLUMN plan TEXT NOT NULL DEFAULT '{}';
ALTER TABLE orders ADD COLUMN batches TEXT NOT NULL DEFAULT '[]';
ALTER TABLE orders ADD COLUMN reserved TEXT NOT NULL DEFAULT '{}';
ALTER TABLE orders ADD COLUMN actual TEXT;
ALTER TABLE orders ADD COLUMN outcome TEXT NOT NULL DEFAULT '';
ALTER TABLE producers ADD COLUMN base TEXT NOT NULL DEFAULT '';
ALTER TABLE producers ADD COLUMN untilUtc TEXT;
ALTER TABLE producers ADD COLUMN slots INTEGER;

CREATE TABLE stock (
    corporation INTEGER NOT NULL, item TEXT NOT NULL COLLATE NOCASE,
    quantity INTEGER NOT NULL CHECK(quantity >= 0), PRIMARY KEY(corporation,item)
);
CREATE VIEW stock_balance AS
SELECT s.*, s.quantity - coalesce((
    SELECT sum(r.value) FROM orders o, json_each(o.reserved) r
    WHERE o.corporation=s.corporation AND r.key=s.item COLLATE NOCASE
    AND o.status NOT IN ('CANCELLED','COMPLETE')
),0) AS available FROM stock s;

CREATE VIEW producer_load AS
SELECT p.*, (SELECT count(*) FROM orders o WHERE o.corporation=p.corporation
    AND o.assignee=p.pilot AND o.status IN ('PRODUCTION','TRANSIT')) +
    (SELECT count(*) FROM orders o,json_each(o.batches) b WHERE o.corporation=p.corporation
    AND o.status='BATCHES' AND b.value->>'pilot'=p.pilot AND b.value->>'done'=0) AS jobs
FROM producers p;

CREATE TRIGGER use_reserved_stock AFTER UPDATE OF status ON orders
WHEN NEW.status='COMPLETE' AND OLD.status!='COMPLETE' BEGIN
    UPDATE stock SET quantity=quantity-r.value FROM json_each(NEW.reserved) r
    WHERE corporation=NEW.corporation AND item=r.key COLLATE NOCASE;
END;

CREATE TRIGGER next_collection AFTER UPDATE OF status ON orders
WHEN NEW.status='COMPLETE' AND OLD.status!='COMPLETE' AND NEW.plan->>'kind'='PI'
    AND NEW.plan->>'intervalDays'>0 BEGIN
    INSERT INTO orders(corporation,id,item,quantity,pickup,destination,due,notes,requester,requestedBy,status,history,plan)
    VALUES(NEW.corporation,lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-'||hex(randomblob(2))||'-'||hex(randomblob(2))||'-'||hex(randomblob(6))),
        NEW.item,NEW.quantity,NEW.pickup,NEW.destination,
        strftime('%Y-%m-%dT%H:%M:%fZ',max(NEW.due,strftime('%Y-%m-%dT%H:%M:%fZ','now')), '+'||(NEW.plan->>'intervalDays')||' days'),
        NEW.notes,NEW.requester,NEW.requestedBy,'APPROVED',
        json_array(json_object('at',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'pilot',NEW.requester,'name',NEW.requestedBy,
        'label','Recurring collection following '||NEW.id)),NEW.plan);
END;

