# Nightly encrypted database backup

Owner decision I-2 (Dec 4 2026): every night, a copy of each database goes to an S3 bucket of its own,
encrypted so that only the owner can read it.

## How it works

Every night at 03:15 New York time the job does this for each database:

1. **Dump.** `mysqldump` 8.4.8, the same version as the server, reads one consistent snapshot. It holds no
   locks, so the app keeps working.
2. **Compress and encrypt.** The dump is gzipped and then encrypted with the owner's OpenPGP **public** key.
   The readable dump only ever passes through memory between programs; the only file written to disk is
   the encrypted one.
3. **Upload.** It goes to `s3://<bucket>/inventoz-db/<year>/<month>/<database>-<UTC time>.sql.gz.gpg`.
   - S3 checks that the bytes arrived intact.
   - A small `.json` manifest goes next to it: size, sha256, which key it was encrypted to.
   - `inventoz-db/status/latest.json` records whether the night succeeded.

The server can **write** backups but cannot **read, list or delete** them, and it holds no key that decrypts
them. The private key stays with the owner. If the server were ever compromised, the old backups would stay
safe and unreadable. Bucket versioning keeps a copy even if an object is overwritten.

| Check | How |
| --- | --- |
| A dump that stopped half-way is never saved | The job checks the dump ends with mysqldump's last line, and checks both programs' exit codes |
| Damaged upload | `Content-MD5`: S3 refuses bytes that don't match |
| Upload hiccup | Network errors, 5xx and 429 are retried twice (5 s, 30 s); 4xx is not retried |
| Failed night | Retried twice, 30 minutes apart; the failure is written to `status/latest.json` |
| Secrets | The password goes in a private option file, never on a command line. The password and secret key are blanked out of every log line and status file |

Tested end to end in Docker (`node --test ops/db-backup/test/e2e.docker.test.js`). The test uses a MySQL
8.4.8 source with the production schema plus 100,000 rows of awkward values, and logs in with only the grants
below. A second database is built like LM's, with a guard trigger, a stored procedure and a view that
reads `inventory`. It then:

- backs up two databases;
- decrypts with the private key;
- counts rows with the restore kit;
- restores the dump and compares every table's checksum;
- covers failures: wrong password, wrong key, S3 errors, an unknown host, and a user without `SHOW_ROUTINE`.

Unit tests: `node --test ops/db-backup/test/units.test.js ops/db-backup/test/sigv4.test.js`. Request signing
is checked against AWS's own test suite.

## Setup (owner, once; about 45 minutes)

Do the steps in order. Never paste keys or passwords into chat or into a file in the repository.

### 1. Make the backup key pair (on your PC)

1. Install **Gpg4win** from gpg4win.org and open **Kleopatra**.
2. **File → New OpenPGP Key Pair…**. Name it `Inventoz database backups`; the email is optional.
3. **Advanced Settings…**: choose **ECC** (or RSA 4096) and untick "Valid until". Then **OK → Create**.
4. Set a long passphrase and save it in your password manager.
5. Right-click the new key → **Export…**. Save it as `inventoz-backups-public.asc`. This is the public half,
   which the server gets.
6. Right-click the key → **Backup Secret Keys…**. Save it as `inventoz-backups-SECRET.asc`.
   - Put this file in your password manager as an attachment, plus one offline copy (a USB stick in a safe place).
   - Then delete it from Downloads.
   - **Without this file and its passphrase, the backups can never be read.**
7. Double-click the key and copy its **fingerprint** (40 characters). You'll need it in step 5.
8. Turn the public key into one line for Easypanel (PowerShell):

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$HOME\Downloads\inventoz-backups-public.asc")) | Set-Clipboard
```

### 2. Create the bucket (AWS console → S3 → Create bucket)

1. **Name**: `inventoz-db-backups-<something unique>`. **Region**: the same as the RDS database.
2. **Block all public access**: on.
3. **Bucket Versioning**: Enable.
4. **Default encryption**: SSE-S3.
5. Create the bucket.
6. Open the bucket → **Management → Create lifecycle rule**:
   - Name it `keep-90-days` and apply it to all objects.
   - **Expire current versions** after 90 days.
   - **Permanently delete noncurrent versions** after 30 days.

### 3. Create a write-only AWS user (IAM → Users → Create user)

1. **Name**: `inventoz-db-backup`. No console access.
2. **Permissions → Create inline policy → JSON**, replacing `BUCKET` with your bucket name:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "WriteBackupsOnly",
      "Effect": "Allow",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::BUCKET/inventoz-db/*"
    }
  ]
}
```

3. **Security credentials → Create access key**. Choose "Application running outside AWS".
4. Save both values in your password manager. You'll paste them into Easypanel in step 5.

### 4. Create a read-only database user

There are two databases on the RDS server. Listing Management reads and writes `inventory`, and keeps its own
tables (listing links, orders, sync history, its logins) in `listing_mgmt`. Both are backed up. To confirm
the second name, look at `LM_DB_SCHEMA` in the LM api service's Environment tab in Easypanel.

Run this as the RDS admin user in your SQL tool. Generate the password in your password manager.

```sql
CREATE USER 'inventoz_backup'@'%' IDENTIFIED BY 'paste-generated-password';
GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES ON inventory.* TO 'inventoz_backup'@'%';
GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES ON listing_mgmt.* TO 'inventoz_backup'@'%';
GRANT SHOW_ROUTINE ON *.* TO 'inventoz_backup'@'%';
```

Why `SHOW_ROUTINE`:

- LM has a stored procedure.
- Without this grant, mysqldump silently leaves it out and still reports success.
- The job checks the grant and refuses to run without it.
- If RDS refuses `SHOW_ROUTINE`, use `GRANT SELECT ON *.* TO 'inventoz_backup'@'%';` instead. It is wider, but still read-only.

### 5. Create the service in Easypanel

1. In your project: **+ Service → App**. Name it `inventoz-db-backup`.
2. **Source: GitHub**, this repository, the branch you deploy.
3. **Build: Dockerfile**, build path `/ops/db-backup`.
4. **Environment**: add the variables below.
5. No domain and no port are needed. Click **Deploy**.

| Variable | Value |
| --- | --- |
| `BACKUP_DB_HOST` | the RDS endpoint (same as the backend's database host) |
| `BACKUP_DB_PORT` | `3306` |
| `BACKUP_DB_USER` | `inventoz_backup` |
| `BACKUP_DB_PASSWORD` | the password from step 4 |
| `BACKUP_DATABASES` | `inventory,listing_mgmt` |
| `BACKUP_PUBLIC_KEY_B64` | the line copied in step 1.8 |
| `BACKUP_KEY_FINGERPRINT` | the 40-character fingerprint from step 1.7 |
| `BACKUP_S3_BUCKET` | the bucket name |
| `BACKUP_S3_REGION` | e.g. `us-east-1` |
| `AWS_ACCESS_KEY_ID` | from step 3 |
| `AWS_SECRET_ACCESS_KEY` | from step 3 |
| `BACKUP_TIME` | `03:15` (optional; 24-hour) |
| `BACKUP_TIMEZONE` | `America/New_York` (optional) |
| `BACKUP_DB_SSL_MODE` | leave unset (encrypted connection required) |

### 6. First run

1. In Easypanel, open the service's **Console** and run `node /app/backup.js --check`. Every line should say `ok`.
   The check dumps nothing; it writes `inventoz-db/status/check.json`.
2. Then run `node /app/backup.js --once`. It prints one `saved …` line per database.
3. In S3, open `inventoz-db/` and confirm today's files are there, plus `status/latest.json` with `"ok": true`.

## Every month: prove a backup restores (about 20 minutes)

1. Download last night's `inventory-….sql.gz.gpg` from S3.
2. Kleopatra → **Decrypt/Verify…** → enter the passphrase. You get `inventory-….sql.gz`.
3. In this repository, with Docker running: `node ops/restore/restore.js --dump "<path to the .sql.gz>"`.
   It reads `.sql.gz` directly.
4. Read `ops/restore/out/rehearsal-report.json`: every step should pass. Delete the decrypted file afterwards.

## Checking it worked

`inventoz-db/status/latest.json` should show `"ok": true` with today's date. Easypanel's log shows one line
per step. A notification when a night fails is planned in the backlog (FB-004, "backup failure").

## Limits

- One file per database, up to 5 GB encrypted. Today's database is far below that; multi-part upload would
  be added if one ever came close.
- MySQL users and grants are not in the dump. In a full rebuild, create LM's database users (see LM's
  `docs/DEPLOYMENT.md`) before restoring either database. LM's triggers, views and procedure run as those users, including any LM trigger on `inventory.Products`; without the user, saving a product would fail.
- The restore kit rehearses `inventory`; `listing_mgmt` restores the same way into its own database. RDS's own automated backups
  remain the first line for a fast in-place restore. This bucket is the independent copy.
