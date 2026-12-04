-- Runs right after the restore, before the app container starts. Clears credentials held in the data.
-- Found by scanning the schema for credential-like columns (Dec 4, 2026). Extend it when a new one appears.
-- User passwords are bcrypt hashes and stay; the app here uses its own JWT secrets, so old tokens are invalid.

UPDATE `settings` SET `whatnot_password` = 'cleared-by-restore-kit', `whatnot_username` = CONCAT('cleared-', `id`);
UPDATE `UserSessions` SET `isActive` = 0;
