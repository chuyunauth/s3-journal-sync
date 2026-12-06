# Security

Use a private test bucket and test vault first. Prefer a bucket-scoped credential; never paste credentials into issue reports or screenshots. When sharing diagnostics, remove private paths or note names. If the credential leaks, revoke it at the storage provider and issue a replacement. A provider account with permissions across unrelated buckets is not needed.

If you suspect unintended writes, stop automated sync on all devices, preserve the local vaults and storage objects, and recover from an independent backup before resuming. Do not clear the bucket or recreate marker files by hand.

Report security issues privately using the maintainer's private reporting channel (enable GitHub private vulnerability reporting when setting up the public repository). Include the plugin version, affected platform, a minimal test-vault reproduction, and the relevant redacted log lines. Do not include API keys or private note contents.

The path guard checks resolved vault paths and rejects detected links. A concurrently changing filesystem, a compromised endpoint, and malicious direct bucket modifications are outside the safety guarantee. The bucket root is for read-only browsing; retain the private version journal and an independent backup.
