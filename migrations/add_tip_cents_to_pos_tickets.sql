-- Real on-reader tips collected via Stripe Terminal's tipping screen
-- (config_override.tipping.amount_eligible, see adminTerminal.js and the
-- Fit4sure @BP Gas location's tipping Configuration). Lives on the ticket,
-- not any one order line, since a tip belongs to the whole sale. Cash
-- sales never carry a tip -- there's no reader step to collect one on.
ALTER TABLE pos_tickets ADD COLUMN IF NOT EXISTS tip_cents INTEGER NOT NULL DEFAULT 0;
