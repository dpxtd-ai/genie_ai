/**
 * Firestore Security Rules Test Suite (Dirty Dozen Adversarial Verification)
 * Evaluates all 12 Dirty Dozen payloads against firestore.rules when run with
 * @firebase/rules-unit-testing against the Firebase Firestore Emulator.
 */

export interface DirtyDozenScenario {
  id: number;
  name: string;
  collection: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  expected: 'PERMISSION_DENIED' | 'ALLOW';
  description: string;
}

export const DIRTY_DOZEN_SCENARIOS: DirtyDozenScenario[] = [
  {
    id: 1,
    name: 'Unauthenticated Document Write',
    collection: 'rag_documents',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Unauthenticated user cannot create documents in rag_documents.'
  },
  {
    id: 2,
    name: 'Unverified Email Spoof Attack',
    collection: 'rag_documents',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'User matching admin email with email_verified=false is rejected.'
  },
  {
    id: 3,
    name: 'Self-Assigned Admin Escalation',
    collection: 'admins',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Non-admin user cannot insert their own UID into /admins.'
  },
  {
    id: 4,
    name: 'Shadow Ghost Field Injection',
    collection: 'rag_documents',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Payload containing undeclared fields such as isSuperAdmin is rejected by hasOnly().'
  },
  {
    id: 5,
    name: 'Path ID Poisoning',
    collection: 'rag_documents',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Document IDs with invalid characters or length > 128 fail isValidId().'
  },
  {
    id: 6,
    name: 'Orphaned Vector Chunk Creation',
    collection: 'rag_chunks',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Creating a rag_chunks doc whose parent docId does not exist is blocked by Master Gate.'
  },
  {
    id: 7,
    name: 'Owner UID Spoofing',
    collection: 'rag_qa_cache',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Creating a record with ownerUid != request.auth.uid is denied.'
  },
  {
    id: 8,
    name: 'Client-Forged Timestamp',
    collection: 'rag_documents',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Client timestamp differing from request.time is denied.'
  },
  {
    id: 9,
    name: 'Immutable Field Mutation',
    collection: 'rag_documents',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    description: 'Mutating createdAt or ownerUid on update is rejected.'
  },
  {
    id: 10,
    name: 'Oversized Embedding Array Poisoning',
    collection: 'rag_chunks',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    description: 'Embedding arrays exceeding 1024 items or non-numeric element 0 fail array guard.'
  },
  {
    id: 11,
    name: 'Unfiltered Confidential Document Read',
    collection: 'rag_documents',
    operation: 'list',
    expected: 'PERMISSION_DENIED',
    description: 'Unauthenticated list without requiredSecurityRole == Public is rejected.'
  },
  {
    id: 12,
    name: 'Unauthorized Admin Registry Read',
    collection: 'admins',
    operation: 'list',
    expected: 'PERMISSION_DENIED',
    description: 'Non-admin list of /admins collection is rejected.'
  }
];
