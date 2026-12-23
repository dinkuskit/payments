---
"@dinkuskit/payments": patch
---

Preserve cryptographic package-content verification on EmDash Registry release retries: when a version is already published and a rebuilt tarball differs only in archive timestamps, fetch the published PDS blob, verify its PDS record checksum and size, and compare every unpacked archive entry bit-for-bit alongside listing media checksums.
