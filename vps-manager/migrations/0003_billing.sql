-- Bot billing: a bot can be paid for by a subscription; when that isn't paid, the panel turns the bot off.
ALTER TABLE bot_settings ADD COLUMN billing_sub_id INTEGER;                       -- subscriptions.id
ALTER TABLE bot_settings ADD COLUMN billing_enforce INTEGER NOT NULL DEFAULT 0;   -- turn the bot off when unpaid
ALTER TABLE bot_settings ADD COLUMN billing_grace_days INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bot_settings ADD COLUMN billing_auto_resume INTEGER NOT NULL DEFAULT 1; -- start it again once paid
ALTER TABLE bot_settings ADD COLUMN billing_suspended_at INTEGER;                 -- when the panel turned it off for non-payment
