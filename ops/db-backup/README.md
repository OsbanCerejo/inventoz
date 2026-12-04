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

Before you start, the backup code must be on GitHub: push the `purchasing/phase0` branch first. Until that branch is
merged into `production`, the code exists only there. Creating this service does not touch the backend or the
frontend. Easypanel's labels can differ slightly between versions.

**5a. Create the service**

1. Open Easypanel and click the **project where the Inventoz backend runs**. Using the same project and server
   matters: RDS already lets this server connect.
2. Click **+ Service** (top right) → **App**.
3. Name: `inventoz-db-backup` → **Create**.

**5b. Where the code is (Source)**

1. In the new service, open **Source** and pick the **GitHub** tab. Don't use the tab called "Dockerfile": it is for
   pasting a file by hand.
2. Fill in:
   - **Owner**: the same GitHub account as the backend.
   - **Repository**: the Inventoz repository.
   - **Branch**: `purchasing/phase0`. After the branch is merged, you can change this to `production`.
   - **Build Path**: `/ops/db-backup`.
3. Click **Save**.

**5c. How to build it (Build)**

1. On the same page, in the **Build** section, choose **Dockerfile**.
2. **File**: exactly `Dockerfile`, with a lowercase f. The server treats `DockerFile` as a different name, and the
   build fails with `open DockerFile: no such file or directory`. The file is read from inside the build path, so
   this means `ops/db-backup/Dockerfile`.
3. Click **Save**.

**5d. Settings (Environment)**

1. Open **Environment**.
2. Paste this block into the box. Then type each value after its `=`:
   - one setting per line;
   - no quotes;
   - no spaces around `=`.
3. Click **Save**.

```text
BACKUP_DB_HOST=
BACKUP_DB_PORT=3306
BACKUP_DB_USER=inventoz_backup
BACKUP_DB_PASSWORD=
BACKUP_DATABASES=inventory,listing_mgmt
BACKUP_PUBLIC_KEY_B64=
BACKUP_KEY_FINGERPRINT=
BACKUP_S3_BUCKET=
BACKUP_S3_REGION=
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
BACKUP_TIME=03:15
BACKUP_TIMEZONE=America/New_York
```

| Setting | Where the value comes from |
| --- | --- |
| `BACKUP_DB_HOST` | The RDS endpoint. Copy it from the backend service's Environment (its database host setting). |
| `BACKUP_DB_PASSWORD` | The password you generated in step 4 for `inventoz_backup`. |
| `BACKUP_DATABASES` | Leave as is, unless LM's `LM_DB_SCHEMA` (LM api → Environment) says something other than `listing_mgmt`; then use that name. |
| `BACKUP_PUBLIC_KEY_B64` | The long single line copied to the clipboard in step 1.8. Paste it as one line. |
| `BACKUP_KEY_FINGERPRINT` | The fingerprint from step 1.7. Spaces are fine. |
| `BACKUP_S3_BUCKET` | The bucket name from step 2. |
| `BACKUP_S3_REGION` | The bucket's region, for example `us-east-1`. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | The access key from step 3. |
| `BACKUP_TIME`, `BACKUP_TIMEZONE` | When it runs each night (24-hour clock). Leave as is unless you want another time. |

Don't add `BACKUP_DB_SSL_MODE`. Without it, the connection to the database is always encrypted.

**5e. No web address (Domains)**

Open **Domains**. If Easypanel added a default address, delete it: this service has no web page. Leaving it does no
harm; it would only show an error page.

**5f. Deploy**

1. Optional: under **Deployments**, turn **Auto Deploy** off, so the service only changes when you click Deploy.
2. Under **Advanced**, keep **Replicas** at 1. Two copies would make two backups each night.
3. Click **Deploy** (top right). The first build takes 2 to 5 minutes, because it downloads MySQL 8.4.8 and Node.
4. Open **Logs**. Within a minute you should see two lines:
   - `settings: {...}`: the host, user, databases and bucket. The password and keys are never printed.
   - `waiting for 03:15 America/New_York (first run: today)`, or `tomorrow` if it is already past 03:15.
5. If the log lists a setting instead (for example `BACKUP_S3_BUCKET is not set`), fix it in **Environment**, click
   **Save**, then **Deploy** again. Until the settings are complete, the service keeps restarting and shows the
   same list.
6. If Logs only says `Waiting for service … to start`, the build failed. Open the newest entry under **Deployments**
   to read why.

> **Never share a failed build log in full.** When a build fails, Easypanel prints every Environment value in its last
> line (`Command failed … --build-arg 'BACKUP_DB_PASSWORD=…' …`), including the password and the AWS secret key.
> Share only the lines above `Command failed`. If a full log was shared, replace the database password (`ALTER USER`)
> and the AWS access key (deactivate, delete, create a new one), then update Environment. The values are not stored
> in the image: the Dockerfile declares no build arguments.

### 6. First run

1. In Easypanel, open the service's **Console** and run `node /app/backup.js --check`. Every line should say `ok`.
   The check dumps nothing; it writes `inventoz-db/status/check.json`.
2. Then run `node /app/backup.js --once`. It prints one `saved …` line per database.
3. In S3, open `inventoz-db/` and confirm today's files are there, plus `status/latest.json` with `"ok": true`.

A good `--check` prints `public key ok`, `tools`, `database ok`, `privileges ok` and `S3 ok`. If it prints
`FAILED: …` instead:

| Message contains | What to fix |
| --- | --- |
| `database login failed: … Can't connect` | RDS isn't letting this server in. Check the RDS security group allows the Easypanel server on port 3306, the same rule the backend uses. |
| `database login failed: … Access denied` | Wrong `BACKUP_DB_USER` or `BACKUP_DB_PASSWORD`, or step 4 wasn't run. |
| `cannot see: listing_mgmt` | The grant for `listing_mgmt` in step 4 is missing, or LM's database has another name (`LM_DB_SCHEMA`). |
| `can't read stored procedures` | Run the `GRANT SHOW_ROUTINE` line from step 4. |
| `fingerprint is …, not the expected …` | A different key was exported, or the fingerprint has a typo. Redo steps 1.5 to 1.8. |
| `holds a private key` | The secret key file was pasted. Use `inventoz-backups-public.asc` (step 1.5). |
| `S3 refused the upload: AccessDenied` | The IAM policy's bucket name doesn't match `BACKUP_S3_BUCKET`, or the policy isn't attached to the user. |
| `InvalidAccessKeyId` or `SignatureDoesNotMatch` | `AWS_ACCESS_KEY_ID` or `AWS_SECRET_ACCESS_KEY` was mistyped. |
| `AuthorizationHeaderMalformed` or `PermanentRedirect` | `BACKUP_S3_REGION` isn't the bucket's region. |
| `NoSuchBucket` | `BACKUP_S3_BUCKET` is mistyped. |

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
