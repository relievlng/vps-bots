-- Console commands are saved as jobs too; detail holds what was typed.
ALTER TABLE jobs ADD COLUMN detail TEXT;
