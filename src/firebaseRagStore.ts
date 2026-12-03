import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  type User
} from 'firebase/auth';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  query,
  where,
  setDoc,
  updateDoc,
  writeBatch,
  onSnapshot,
  serverTimestamp,
  type Unsubscribe
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export const BOOTSTRAPPED_ADMIN_EMAIL = 'ygyan0804@gmail.com';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write'
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function formatQuotaErrorIfApplicable(error: unknown): string | null {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes("Quota exceeded for quota metric 'Free daily read units per project")) {
    return `Firebase Firestore free daily read quota exceeded. Upgrade or review usage here: https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firebaseConfig.firestoreDatabaseId}/data?openUpgradeDialog=true`;
  }
  if (msg.includes('Quota exceeded')) {
    return 'Firebase Firestore daily free-tier quota exceeded (Spark plan resets daily).';
  }
  return null;
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const quotaMessage = formatQuotaErrorIfApplicable(error);
  const rawMessage = error instanceof Error ? error.message : String(error);
  const errInfo: FirestoreErrorInfo = {
    error: quotaMessage || rawMessage,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email
        })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<{ online: boolean; message?: string }> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return { online: true };
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      return {
        online: false,
        message: 'Firebase client is offline. Please verify your Firebase configuration.'
      };
    }
    return { online: true };
  }
}

export interface FirebaseRagDoc {
  id: string;
  title: string;
  fileName: string;
  department: string;
  requiredSecurityRole: 'Public' | 'InternalEmployee' | 'ConfidentialAdmin';
  characterCount: number;
  estimatedTokens: number;
  chunksCount: number;
  ownerUid: string;
  createdAt?: any;
  updatedAt?: any;
}

export interface FirebaseRagChunk {
  id: string;
  docId: string;
  title: string;
  chunkIndex: number;
  content: string;
  department: string;
  requiredSecurityRole: 'Public' | 'InternalEmployee' | 'ConfidentialAdmin';
  tokenCount: number;
  embedding: number[];
  ownerUid: string;
  createdAt?: any;
}

export interface FirebaseQaCacheEntry {
  id: string;
  normalizedQuestion: string;
  question: string;
  answer: string;
  contextFound: boolean;
  executionMode: 'FirebaseVectorRAG' | 'DirectLlmFallback';
  corpusVersion: string;
  sources: string[];
  visibility: 'public';
  ownerUid: string;
  createdAt?: any;
  updatedAt?: any;
}

export interface FirebaseAppStub {
  id: string;
  corpusVersion: string;
  similarityThreshold: number;
  starterQuestions: string[];
  visibility: 'public';
  ownerUid: string;
  updatedAt?: any;
}

export function isVerifiedFirebaseAdminUser(user: User | null): boolean {
  if (!user || !user.emailVerified) return false;
  return (user.email || '').toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase();
}

export function toSafeFirestoreId(raw: string, fallbackPrefix = 'id'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = cleaned || `${fallbackPrefix}_${Date.now()}`;
  return base.slice(0, 128);
}

export function normalizeQuestionKey(question: string): string {
  return question
    .toLowerCase()
    .replace(/[?!.,;:'"()[\]{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
}

export async function buildQaCacheId(question: string, corpusVersion: string): Promise<string> {
  const normalized = normalizeQuestionKey(question) || 'empty';
  const payload = `${corpusVersion}::${normalized}`;
  const encoded = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `qa_${hex.slice(0, 48)}`;
}

export function generateDeterministicVector768(text: string, dimensions = 768): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1);

  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i];
    let hash = 2166136261;
    for (let c = 0; c < word.length; c++) {
      hash ^= word.charCodeAt(c);
      hash = Math.imul(hash, 16777619);
    }
    const dim = Math.abs(hash) % dimensions;
    const sign = (hash & 1) === 0 ? 1 : -1;
    vector[dim] += sign / (1 + Math.log(i + 1));
  }

  let sumSq = 0;
  for (let i = 0; i < dimensions; i++) sumSq += vector[i] * vector[i];
  const norm = Math.sqrt(sumSq) || 1;
  return vector.map((v) => Math.round((v / norm) * 1e6) / 1e6);
}

export function cosineSimilarityVectors(vecA: number[], vecB: number[]): number {
  if (!vecA?.length || !vecB?.length || vecA.length !== vecB.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot += vecA[i] * vecB[i];
    magA += vecA[i] * vecA[i];
    magB += vecB[i] * vecB[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

function sanitizeSecurityRole(role?: string): 'Public' | 'InternalEmployee' | 'ConfidentialAdmin' {
  if (role === 'InternalEmployee' || role === 'ConfidentialAdmin') return role;
  return 'Public';
}

function sanitizeEmbedding(emb?: number[], fallbackText = ''): number[] {
  const source = Array.isArray(emb) && emb.length > 0 ? emb : generateDeterministicVector768(fallbackText, 768);
  return source
    .slice(0, 1024)
    .map((n) => (typeof n === 'number' && Number.isFinite(n) ? n : 0));
}

export async function signInFirebaseAdminWithGoogle(): Promise<User> {
  const credential = await signInWithPopup(auth, googleProvider);
  if (!credential.user.emailVerified) {
    await signOut(auth);
    throw new Error('Google account email must be verified to access Firebase admin controls.');
  }
  if ((credential.user.email || '').toLowerCase() !== BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase()) {
    const adminDoc = await getDoc(doc(db, 'admins', credential.user.uid)).catch(() => null);
    if (!adminDoc || !adminDoc.exists()) {
      await signOut(auth);
      throw new Error(`Account ${credential.user.email} is not authorized as an administrator.`);
    }
  }
  return credential.user;
}

export async function signOutFirebaseUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeFirebaseAuth(cb: (user: User | null) => void): Unsubscribe {
  return onAuthStateChanged(auth, cb);
}

export async function fetchVectorStoreFromFirestore(isAdminUser: boolean): Promise<{
  documents: FirebaseRagDoc[];
  chunks: FirebaseRagChunk[];
  qaCache: FirebaseQaCacheEntry[];
  appStub: FirebaseAppStub | null;
}> {
  const docsQuery = isAdminUser
    ? collection(db, 'rag_documents')
    : query(collection(db, 'rag_documents'), where('requiredSecurityRole', '==', 'Public'));

  const chunksQuery = isAdminUser
    ? collection(db, 'rag_chunks')
    : query(collection(db, 'rag_chunks'), where('requiredSecurityRole', '==', 'Public'));

  const cacheQuery = isAdminUser
    ? collection(db, 'rag_qa_cache')
    : query(collection(db, 'rag_qa_cache'), where('visibility', '==', 'public'));

  const stubsQuery = isAdminUser
    ? collection(db, 'app_stubs')
    : query(collection(db, 'app_stubs'), where('visibility', '==', 'public'));

  let docsSnap;
  try {
    docsSnap = await getDocs(docsQuery);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'rag_documents');
  }

  let chunksSnap;
  try {
    chunksSnap = await getDocs(chunksQuery);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'rag_chunks');
  }

  let cacheSnap;
  try {
    cacheSnap = await getDocs(cacheQuery);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'rag_qa_cache');
  }

  let stubsSnap;
  try {
    stubsSnap = await getDocs(stubsQuery);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'app_stubs');
  }

  const documents = docsSnap.docs.map((d) => {
    const data = d.data() as any;
    const createdAtIso =
      data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : String(data.createdAt || new Date().toISOString());
    return {
      ...data,
      id: d.id,
      createdAt: createdAtIso
    } as FirebaseRagDoc;
  });

  const chunks = chunksSnap.docs.map((c) => {
    const data = c.data() as any;
    return {
      ...data,
      id: c.id
    } as FirebaseRagChunk;
  });

  const qaCache = cacheSnap.docs.map((qDoc) => {
    const data = qDoc.data() as any;
    return {
      ...data,
      id: qDoc.id
    } as FirebaseQaCacheEntry;
  });

  const defaultStubDoc = stubsSnap.docs.find((s) => s.id === 'default_config') || stubsSnap.docs[0];
  const appStub = defaultStubDoc ? ({ ...defaultStubDoc.data(), id: defaultStubDoc.id } as FirebaseAppStub) : null;

  return { documents, chunks, qaCache, appStub };
}

export function subscribeVectorStoreRealtime(
  isAdminUser: boolean,
  callbacks: {
    onDocs: (docs: FirebaseRagDoc[]) => void;
    onChunks: (chunks: FirebaseRagChunk[]) => void;
    onQaCache: (entries: FirebaseQaCacheEntry[]) => void;
    onStub: (stub: FirebaseAppStub | null) => void;
  }
): () => void {
  const docsQuery = isAdminUser
    ? collection(db, 'rag_documents')
    : query(collection(db, 'rag_documents'), where('requiredSecurityRole', '==', 'Public'));

  const chunksQuery = isAdminUser
    ? collection(db, 'rag_chunks')
    : query(collection(db, 'rag_chunks'), where('requiredSecurityRole', '==', 'Public'));

  const cacheQuery = isAdminUser
    ? collection(db, 'rag_qa_cache')
    : query(collection(db, 'rag_qa_cache'), where('visibility', '==', 'public'));

  const stubsQuery = isAdminUser
    ? collection(db, 'app_stubs')
    : query(collection(db, 'app_stubs'), where('visibility', '==', 'public'));

  const unsubDocs = onSnapshot(
    docsQuery,
    (snap) => {
      const list = snap.docs.map((d) => {
        const data = d.data() as any;
        const createdAtIso =
          data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : String(data.createdAt || new Date().toISOString());
        return { ...data, id: d.id, createdAt: createdAtIso } as FirebaseRagDoc;
      });
      callbacks.onDocs(list);
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, 'rag_documents');
    }
  );

  const unsubChunks = onSnapshot(
    chunksQuery,
    (snap) => {
      const list = snap.docs.map((c) => ({ ...(c.data() as any), id: c.id }) as FirebaseRagChunk);
      callbacks.onChunks(list);
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, 'rag_chunks');
    }
  );

  const unsubCache = onSnapshot(
    cacheQuery,
    (snap) => {
      const list = snap.docs.map((e) => ({ ...(e.data() as any), id: e.id }) as FirebaseQaCacheEntry);
      callbacks.onQaCache(list);
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, 'rag_qa_cache');
    }
  );

  const unsubStubs = onSnapshot(
    stubsQuery,
    (snap) => {
      const found = snap.docs.find((s) => s.id === 'default_config') || snap.docs[0];
      callbacks.onStub(found ? ({ ...(found.data() as any), id: found.id } as FirebaseAppStub) : null);
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, 'app_stubs');
    }
  );

  return () => {
    unsubDocs();
    unsubChunks();
    unsubCache();
    unsubStubs();
  };
}

export async function bumpAppStubCorpusVersion(
  ownerUid: string,
  starterQuestions?: string[]
): Promise<string> {
  const newVersion = `v_${Date.now()}`;
  const stubRef = doc(db, 'app_stubs', 'default_config');
  const defaultQuestions = starterQuestions && starterQuestions.length > 0
    ? starterQuestions.slice(0, 20).map((q) => String(q).slice(0, 300))
    : [
        'What is Reflection in C#?',
        'Who developed you?',
        'What is the capital of India?'
      ];

  let existingSnap;
  try {
    existingSnap = await getDoc(stubRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, 'app_stubs/default_config');
  }

  const payload = {
    id: 'default_config',
    corpusVersion: newVersion,
    similarityThreshold: 0.30,
    starterQuestions: existingSnap.exists() && !starterQuestions
      ? ((existingSnap.data() as any).starterQuestions || defaultQuestions).slice(0, 20)
      : defaultQuestions,
    visibility: 'public' as const,
    ownerUid: toSafeFirestoreId(existingSnap.exists() ? (existingSnap.data() as any).ownerUid || ownerUid : ownerUid),
    updatedAt: serverTimestamp()
  };

  try {
    if (existingSnap.exists()) {
      await updateDoc(stubRef, {
        corpusVersion: payload.corpusVersion,
        similarityThreshold: payload.similarityThreshold,
        starterQuestions: payload.starterQuestions,
        updatedAt: serverTimestamp()
      });
    } else {
      await setDoc(stubRef, payload);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'app_stubs/default_config');
  }

  return newVersion;
}

export async function saveDocumentWithChunksToFirestore(
  docInput: {
    id: string;
    title: string;
    fileName: string;
    department?: string;
    requiredSecurityRole?: string;
    characterCount?: number;
    estimatedTokens?: number;
  },
  chunksInput: Array<{
    id: string;
    chunkIndex: number;
    content: string;
    department?: string;
    requiredSecurityRole?: string;
    tokenCount?: number;
    embedding?: number[];
  }>,
  ownerUid: string
): Promise<{ docId: string; chunksCount: number; corpusVersion: string }> {
  const safeOwnerUid = toSafeFirestoreId(ownerUid);
  const safeDocId = toSafeFirestoreId(docInput.id, 'doc');
  const role = sanitizeSecurityRole(docInput.requiredSecurityRole);
  const dept = String(docInput.department || 'General').trim().slice(0, 100) || 'General';
  const title = String(docInput.title || 'Untitled Document').trim().slice(0, 300) || 'Untitled Document';
  const fileName = String(docInput.fileName || `${title}.txt`).trim().slice(0, 300) || 'document.txt';

  const docPayload = {
    id: safeDocId,
    title,
    fileName,
    department: dept,
    requiredSecurityRole: role,
    characterCount: Math.max(0, Math.min(5000000, Math.floor(Number(docInput.characterCount || 0)))),
    estimatedTokens: Math.max(0, Math.min(2000000, Math.floor(Number(docInput.estimatedTokens || 0)))),
    chunksCount: Math.max(0, Math.min(5000, chunksInput.length)),
    ownerUid: safeOwnerUid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  // Commit parent document + first batch of chunks atomically so existsAfter() passes
  const chunkPayloads = chunksInput.slice(0, 5000).map((c, idx) => {
    const safeChunkId = toSafeFirestoreId(c.id || `${safeDocId}_${idx}`, `${safeDocId}_${idx}`);
    const content = String(c.content || '').trim().slice(0, 8000) || ' ';
    return {
      id: safeChunkId,
      docId: safeDocId,
      title,
      chunkIndex: Math.max(0, Math.min(5000, Math.floor(Number(c.chunkIndex ?? idx)))),
      content,
      department: String(c.department || dept).trim().slice(0, 100) || dept,
      requiredSecurityRole: sanitizeSecurityRole(c.requiredSecurityRole || role),
      tokenCount: Math.max(0, Math.min(4000, Math.floor(Number(c.tokenCount ?? Math.ceil(content.length / 4))))),
      embedding: sanitizeEmbedding(c.embedding, content),
      ownerUid: safeOwnerUid,
      createdAt: serverTimestamp()
    };
  });

  const firstSlice = chunkPayloads.slice(0, 350);
  const restSlice = chunkPayloads.slice(350);

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'rag_documents', safeDocId), docPayload);
    for (const chunk of firstSlice) {
      batch.set(doc(db, 'rag_chunks', chunk.id), chunk);
    }
    await batch.commit();

    for (let i = 0; i < restSlice.length; i += 350) {
      const subBatch = writeBatch(db);
      for (const chunk of restSlice.slice(i, i + 350)) {
        subBatch.set(doc(db, 'rag_chunks', chunk.id), chunk);
      }
      await subBatch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `rag_documents/${safeDocId}`);
  }

  const corpusVersion = await bumpAppStubCorpusVersion(safeOwnerUid);
  return { docId: safeDocId, chunksCount: chunkPayloads.length, corpusVersion };
}

export async function seedManyDocumentsToFirestore(
  docs: Array<{
    id: string;
    title: string;
    fileName: string;
    department?: string;
    requiredSecurityRole?: string;
    characterCount?: number;
    estimatedTokens?: number;
  }>,
  chunks: Array<{
    id: string;
    docId: string;
    chunkIndex: number;
    content: string;
    department?: string;
    requiredSecurityRole?: string;
    tokenCount?: number;
    embedding?: number[];
  }>,
  ownerUid: string
): Promise<{ seededDocs: number; corpusVersion: string }> {
  let seededDocs = 0;
  let lastVersion = `v_${Date.now()}`;

  for (const d of docs) {
    const safeId = toSafeFirestoreId(d.id, 'doc');
    let existingDoc;
    try {
      existingDoc = await getDoc(doc(db, 'rag_documents', safeId));
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `rag_documents/${safeId}`);
    }
    if (existingDoc.exists()) continue;

    const matchingChunks = chunks.filter(
      (c) => toSafeFirestoreId(c.docId, 'doc') === safeId || c.docId === d.id
    );
    if (matchingChunks.length === 0) continue;

    const res = await saveDocumentWithChunksToFirestore(d, matchingChunks, ownerUid);
    seededDocs++;
    lastVersion = res.corpusVersion;
  }

  if (seededDocs === 0) {
    lastVersion = await bumpAppStubCorpusVersion(ownerUid);
  }

  return { seededDocs, corpusVersion: lastVersion };
}

export async function deleteDocumentFromFirestore(docId: string, ownerUid: string): Promise<string> {
  const safeDocId = toSafeFirestoreId(docId);
  try {
    const chunksSnap = await getDocs(
      query(collection(db, 'rag_chunks'), where('docId', '==', safeDocId))
    );
    const refs = chunksSnap.docs.map((c) => c.ref);

    for (let i = 0; i < refs.length; i += 350) {
      const batch = writeBatch(db);
      for (const r of refs.slice(i, i + 350)) {
        batch.delete(r);
      }
      if (i + 350 >= refs.length) {
        batch.delete(doc(db, 'rag_documents', safeDocId));
      }
      await batch.commit();
    }

    if (refs.length === 0) {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'rag_documents', safeDocId));
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `rag_documents/${safeDocId}`);
  }

  return bumpAppStubCorpusVersion(ownerUid);
}

export async function clearAllFromFirestore(ownerUid: string): Promise<string> {
  try {
    const [chunksSnap, docsSnap, cacheSnap] = await Promise.all([
      getDocs(collection(db, 'rag_chunks')),
      getDocs(collection(db, 'rag_documents')),
      getDocs(collection(db, 'rag_qa_cache'))
    ]);

    const allRefs = [
      ...chunksSnap.docs.map((d) => d.ref),
      ...docsSnap.docs.map((d) => d.ref),
      ...cacheSnap.docs.map((d) => d.ref)
    ];

    for (let i = 0; i < allRefs.length; i += 350) {
      const batch = writeBatch(db);
      for (const ref of allRefs.slice(i, i + 350)) {
        batch.delete(ref);
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, 'rag_documents');
  }

  return bumpAppStubCorpusVersion(ownerUid);
}

export async function lookupQaCacheInFirestore(
  question: string,
  corpusVersion: string
): Promise<FirebaseQaCacheEntry | null> {
  const cacheId = await buildQaCacheId(question, corpusVersion);
  try {
    const q = query(
      collection(db, 'rag_qa_cache'),
      where('id', '==', cacheId),
      where('visibility', '==', 'public')
    );
    const snap = await getDocs(q);
    if (snap.empty) return null;
    const first = snap.docs[0];
    const data = first.data() as any;
    if (data.corpusVersion !== corpusVersion) return null;
    return { ...data, id: first.id } as FirebaseQaCacheEntry;
  } catch (err) {
    console.warn('Firestore cache lookup skipped:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

export async function saveQaCacheToFirestore(
  input: {
    question: string;
    answer: string;
    contextFound: boolean;
    executionMode: 'FirebaseVectorRAG' | 'DirectLlmFallback';
    corpusVersion: string;
    sources: string[];
  },
  ownerUid: string
): Promise<void> {
  const safeOwnerUid = toSafeFirestoreId(ownerUid);
  const cacheId = await buildQaCacheId(input.question, input.corpusVersion);
  const normalizedQuestion = normalizeQuestionKey(input.question) || 'empty';
  const cleanQuestion = String(input.question || '').trim().slice(0, 1000) || normalizedQuestion;
  const cleanAnswer = String(input.answer || '').trim().slice(0, 24000);
  if (!cleanAnswer) return;

  const cleanSources = Array.from(new Set(input.sources.map((s) => String(s).slice(0, 300)))).slice(0, 20);
  const ref = doc(db, 'rag_qa_cache', cacheId);

  try {
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      await updateDoc(ref, {
        question: cleanQuestion,
        answer: cleanAnswer,
        contextFound: Boolean(input.contextFound),
        executionMode: input.executionMode,
        corpusVersion: String(input.corpusVersion || 'v_default').slice(0, 128),
        sources: cleanSources,
        updatedAt: serverTimestamp()
      });
    } else {
      await setDoc(ref, {
        id: cacheId,
        normalizedQuestion,
        question: cleanQuestion,
        answer: cleanAnswer,
        contextFound: Boolean(input.contextFound),
        executionMode: input.executionMode,
        corpusVersion: String(input.corpusVersion || 'v_default').slice(0, 128),
        sources: cleanSources,
        visibility: 'public',
        ownerUid: safeOwnerUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `rag_qa_cache/${cacheId}`);
  }
}
