---
"@bradygaster/squad-sdk": minor
---

Registered memory providers now receive the local entry id on write as `entryId`, and `LocalMemoryStore` calls `delete(entryId)` on each provider that supports the entry's class when the entry is deleted or superseded by `promote()`. Provider deletes run after the local change, are audited, and never fail the local operation. If the entry is deleted or superseded while a provider write is still running, the store deletes that provider's copy once the write returns.
