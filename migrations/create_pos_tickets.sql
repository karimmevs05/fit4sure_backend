-- A real "order" for the counter: the cashier types a customer name (and
-- optional phone), gets a ticket number back immediately to call out when
-- it's ready -- same idea as any counter-service ticket. Resolved to a
-- real customers row via the existing findOrCreateCustomerByContact
-- matching (phone first, then name) rather than always falling back to
-- the generic "Walk-in / Counter Sale" account every POS sale used
-- before this. ticket_number resets daily (human-friendly "Order #7", not
-- an ever-climbing id) -- fine for a single physical counter; a race
-- between two simultaneous registers isn't a real scenario here.
CREATE TABLE IF NOT EXISTS pos_tickets (
  id SERIAL PRIMARY KEY,
  ticket_number INTEGER NOT NULL,
  customer_name VARCHAR(100),
  customer_phone VARCHAR(20),
  customer_id INTEGER REFERENCES customers(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Every real order line this ticket's sale produced -- lets a receipt or
-- a "what did ticket #7 order" lookup join straight through.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ticket_id INTEGER REFERENCES pos_tickets(id);
