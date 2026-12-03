# Firestore Security Specification (Phase 0)

## 1. Data Invariants
1. **Master Safety Net**: All unmatched paths are denied by default (`match /{document=**} { allow read, write: if false; }`).
2. **Verified Admin Writes Only**: Unauthenticated and non-admin callers cannot create, update, or delete `admins`, `rag_documents`, `rag_chunks`, `rag_qa_cache`, or `app_stubs` records.
3. **Spoof-Resistant Admin Verification**: `isAdmin()` requires `request.auth != null && request.auth.token.email_verified == true` AND either the bootstrapped admin email (`ygyan0804@gmail.com`) or existence in `/admins/$(request.auth.uid)`.
4. **Master Gate / Relational Integrity**: Every `rag_chunks/{chunkId}` creation must reference an existing or same-batch `rag_documents/{docId}` record (`exists(...) || existsAfter(...)`).
5. **Public vs. Restricted Read Isolation (Zero Blanket Reads)**: `rag_documents` and `rag_chunks` only permit unauthenticated `get` / `list` when `resource.data.requiredSecurityRole == 'Public'`; `InternalEmployee` and `ConfidentialAdmin` records are restricted to `isAdmin()`. `rag_qa_cache` and `app_stubs` require `resource.data.visibility == 'public'` or `isAdmin()`.
6. **Strict Schema, Path ID, Array Bounds & Server Timestamp Integrity**: Every write enforces `isValidId()`, exact `keys().hasAll(...) && keys().hasOnly(...)`, `.size()` caps on all strings and bounded arrays (`embedding.size() <= 1024`, `sources.size() <= 20`, `starterQuestions.size() <= 20`), `ownerUid == request.auth.uid` on create, immutable `ownerUid`/`createdAt`/`id`/`docId` on update, and `== request.time` server timestamps.

## 2. The "Dirty Dozen" Payloads (Expected: `PERMISSION_DENIED`)
1. **Unauthenticated Document Write**: Guest attempts `setDoc(/rag_documents/doc_1, ...)` -> Denied (`!isAdmin()`).
2. **Unverified Admin Email Spoof**: User with `email: "ygyan0804@gmail.com"` and `email_verified: false` attempts write -> Denied (`email_verified == true` check).
3. **Self-Assigned Admin Escalation**: Authenticated non-admin attempts `setDoc(/admins/{uid}, { role: "admin" })` -> Denied (`!isBootstrappedAdmin()`).
4. **Shadow / Ghost Field Injection**: Admin sends `{ ...validDoc, isSuperAdmin: true }` -> Denied (`keys().hasOnly(...)` fails).
5. **Path ID Poisoning (Oversized/Invalid ID)**: Request targets `/rag_documents/bad id with spaces!` or >128 chars -> Denied (`isValidId()` fails).
6. **Orphaned Vector Chunk**: Admin creates `/rag_chunks/chunk_orphan` pointing to non-existent `docId: "missing_doc"` -> Denied (`exists` / `existsAfter` Master Gate fails).
7. **Owner UID Spoofing**: Admin creates document with `ownerUid: "someone_else"` -> Denied (`ownerUid == request.auth.uid` fails).
8. **Spoofed Client Timestamp**: Admin sends `createdAt: new Date("2020-01-01")` instead of `serverTimestamp()` -> Denied (`createdAt == request.time` fails).
9. **Immutable Field Tampering on Update**: Admin attempts to mutate `docId` on `/rag_chunks/c1` or `createdAt`/`ownerUid` on `/rag_documents/d1` -> Denied (`affectedKeys().hasOnly(...)` + equality check fails).
10. **Oversized Embedding Array (Denial of Wallet)**: Admin submits `embedding` array of 2,500 elements or string element `[ "bad" ]` -> Denied (`size() <= 1024` & `embedding[0] is number` fails).
11. **Confidential Document Leak via Unauthenticated List**: Guest queries `collection('rag_documents')` without `where('requiredSecurityRole', '==', 'Public')` or fetches a `ConfidentialAdmin` document -> Denied (`resource.data.requiredSecurityRole == 'Public'` fails).
12. **PII / Admin Table Read**: Non-admin user attempts `getDoc(/admins/{uid})` or `list(/admins)` -> Denied (`isAdmin()` / `request.auth.uid == adminUid` fails).
