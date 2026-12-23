---
"@dinkuskit/payments": patch
---

Allow EmDash Registry release verification retries to succeed when the version is already published and a fresh tarball pack has different archive timestamps, while continuing to verify the publisher PDS record, package slug, version, gzip multihash metadata, and listing media checksums.
