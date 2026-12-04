# Off-server backup of the uploads volume

Status: steps given to the owner on Dec 4 2026. Production change made by the owner, not by code.

The backend's files live in the Easypanel volume `inventoz-backend-uploads`, mounted at `/workspace/uploads`.
They survive redeploys, but until this backup exists they are on one server only.

Design:
- Easypanel volume backup in **Sync** mode, which keeps a mirror of the volume and copies only changed files.
- Destination: an AWS S3 bucket with **Versioning on**. Sync deletes from the backup any file deleted on the server, so versioning is what keeps old copies.
- The credential Easypanel uses can list, read, write and delete objects, but not `s3:DeleteObjectVersion`. A leaked or misused key therefore can't erase history.

Steps:
1. **Bucket.** Create it in the same region as the database, with Block Public Access on, Versioning enabled and SSE-S3 encryption.
2. **IAM user.** Create `easypanel-uploads-backup` with the inline policy below and an access key. Keep the key only in the password manager.
3. **Storage provider.** In Easypanel, go to Settings → Server → Storage Providers → Add Provider → AWS S3. Enter the bucket and region, leave the endpoint and storage class empty.
4. **Backup.** On the backend service, open Volume Backups and create one: volume `inventoz-backend-uploads`, enabled, daily `0 2 * * *`, the provider above, destination path `inventoz/backend-uploads`, Mode **Sync**.
5. **Verify.** Run Manual Run and check Volume Backups Logs. The bucket should contain the folders that have files. Download one file and open it. Check the next scheduled run the following day.

Inline policy (replace BUCKET):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "ListBucket", "Effect": "Allow", "Action": ["s3:ListBucket", "s3:GetBucketLocation"], "Resource": "arn:aws:s3:::BUCKET" },
    { "Sid": "Objects", "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"], "Resource": "arn:aws:s3:::BUCKET/*" }
  ]
}
```

Restore is manual in Easypanel (no restore button). Follow these steps; the procedure is to be rehearsed with the restore kit:
1. Stop the backend.
2. Take a safety copy of the current volume.
3. Copy the chosen version of the files from the bucket into the volume, keeping the folder structure.
4. Start the backend.
5. Open a few invoices with attachments and proofs.
