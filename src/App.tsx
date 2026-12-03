import React, { useState, useEffect, useRef } from 'react';
import { marked } from 'marked';
import JSZip from 'jszip';
import {
  UploadCloud,
  MessageSquare,
  FileText,
  Trash2,
  Send,
  Sparkles,
  Download,
  Code,
  CheckCircle2,
  AlertCircle,
  Folder,
  FileCode,
  Copy,
  Check,
  RefreshCw,
  Info,
  RotateCcw,
  Sun,
  Moon,
  BookOpen,
  Terminal,
  ShieldCheck,
  Cpu,
  Layers,
  HelpCircle,
  Database,
  HardDrive,
  Search,
  Tag,
  ChevronDown,
  ChevronUp,
  Globe,
  Cloud,
  AlertTriangle,
  Lock,
  LogIn,
  LogOut,
  User
} from 'lucide-react';
import { INTERVIEW_QUESTIONS } from './interviewData';
import {
  GithubSyncConfig,
  loadGithubSyncConfig,
  saveGithubSyncConfig,
  fetchGlobalStoreFromGithubOrStatic,
  mergeDocumentsIntoGithub,
  forceDeleteFromGithub,
  testGithubConnection,
  normalizeDoc,
  normalizeChunk,
  validateBackendUrl,
  buildApiUrl,
  synthesizeReadableAnswerFromChunks
} from './githubStore';
import {
  testFirestoreConnection,
  subscribeFirebaseAuth,
  signInFirebaseAdminWithGoogle,
  signOutFirebaseUser,
  isVerifiedFirebaseAdminUser,
  fetchVectorStoreFromFirestore,
  subscribeVectorStoreRealtime,
  saveDocumentWithChunksToFirestore,
  seedManyDocumentsToFirestore,
  deleteDocumentFromFirestore,
  clearAllFromFirestore,
  lookupQaCacheInFirestore,
  saveQaCacheToFirestore,
  generateDeterministicVector768,
  cosineSimilarityVectors,
  normalizeQuestionKey,
  formatQuotaErrorIfApplicable,
  BOOTSTRAPPED_ADMIN_EMAIL,
  type FirebaseQaCacheEntry,
  type FirebaseAppStub
} from './firebaseRagStore';

// Configure marked for GitHub-Flavored Markdown
marked.setOptions({
  gfm: true,
  breaks: true,
});

function sanitizeRenderedHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[\s\S]*?\2/gi, '$1="#"');
}

function renderFormattedMarkdown(text: string): string {
  if (!text) return '';

  const withCitations = text.replace(
    /\[(?:Doc|Source):\s*([^#\]]+)?\s*#?(\d+)?\]/gi,
    '<span class="rag-citation-badge">$&</span>'
  );

  try {
    return sanitizeRenderedHtml(marked.parse(withCitations) as string);
  } catch (err) {
    console.error('Markdown parse error:', err);
    return text;
  }
}

interface ChatMessage {
  id: string;
  sender: 'user' | 'assistant';
  text: string;
  timestamp: string;
  contextFound?: boolean;
  retrievedCount?: number;
  sources?: any[];
  citations?: any[];
  executionMode?: string;
  durationMs?: number;
  pipelineSteps?: string[];
  needsSetup?: boolean;
}

interface StoredDoc {
  id: string;
  title: string;
  fileName: string;
  department: string;
  characterCount: number;
  estimatedTokens: number;
  createdAt: string;
  chunksCount: number;
  syncedToGithub?: boolean;
  syncedToFirebase?: boolean;
}

interface CodeFileItem {
  path: string;
  name: string;
  size: number;
  isDir: boolean;
  content?: string;
}

interface ClientChunk {
  id: string;
  docId: string;
  title: string;
  chunkIndex: number;
  content: string;
  department: string;
  embedding?: number[];
}

// Levenshtein distance for fuzzy matching typos (e.g. "refleaction" vs "reflection")
function levenshteinDist(s1: string, s2: string): number {
  if (s1 === s2) return 0;
  if (!s1.length) return s2.length;
  if (!s2.length) return s1.length;
  const v0 = new Int32Array(s2.length + 1);
  const v1 = new Int32Array(s2.length + 1);
  for (let i = 0; i <= s2.length; i++) v0[i] = i;
  for (let i = 0; i < s1.length; i++) {
    v1[0] = i + 1;
    for (let j = 0; j < s2.length; j++) {
      const cost = s1[i] === s2[j] ? 0 : 1;
      v1[j + 1] = Math.min(v1[j] + 1, v0[j + 1] + 1, v0[j] + cost);
    }
    for (let j = 0; j <= s2.length; j++) v0[j] = v1[j];
  }
  return v1[s2.length];
}

function splitCamelAndWords(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^\w\s#+.]/g, ' ')
    .split(/\s+/)
    .map(w => w.trim())
    .filter(w => w.length > 1);
}

function computeWordSimilarity(w1: string, w2: string): number {
  if (w1 === w2) return 1.0;
  if (w1.length < 3 || w2.length < 3) return w1 === w2 ? 1.0 : 0;

  const minLen = Math.min(w1.length, w2.length);
  const maxLen = Math.max(w1.length, w2.length);
  const lenRatio = minLen / maxLen;

  // Prefix/substring similarity only when the shorter token represents most of the longer word
  if (minLen >= 4 && lenRatio >= 0.60 && (w1.startsWith(w2) || w2.startsWith(w1))) {
    return 0.92;
  }
  if (minLen >= 5 && lenRatio >= 0.70 && (w1.includes(w2) || w2.includes(w1))) {
    return 0.88;
  }

  const dist = levenshteinDist(w1, w2);
  if (dist <= 2 && maxLen >= 5 && lenRatio >= 0.70) return 1 - (dist / maxLen);
  if (dist === 1 && minLen >= 4) return 0.85;
  return 0;
}

const STOP_WORDS = new Set([
  'what', 'who', 'whom', 'whose', 'which', 'is', 'are', 'was', 'were', 'am',
  'be', 'been', 'being', 'the', 'a', 'an', 'in', 'on', 'at', 'by', 'for',
  'with', 'about', 'against', 'between', 'into', 'through', 'during', 'before',
  'after', 'above', 'below', 'to', 'from', 'up', 'down', 'of', 'off', 'over',
  'under', 'again', 'further', 'then', 'once', 'here', 'there', 'when', 'where',
  'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other',
  'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than',
  'too', 'very', 'can', 'will', 'just', 'should', 'now', 'tell', 'me', 'my',
  'mine', 'you', 'your', 'yours', 'yourself', 'we', 'our', 'ours', 'us', 'they',
  'their', 'theirs', 'them', 'he', 'him', 'his', 'she', 'her', 'hers', 'it',
  'its', 'itself', 'this', 'that', 'these', 'those', 'do', 'does', 'did',
  'done', 'have', 'has', 'had', 'give', 'explain', 'describe', 'define', 'please'
]);

const GENERIC_QUALIFIER_WORDS = new Set([
  'c#', 'csharp', '.net', 'dotnet', 'net', 'java', 'python', 'javascript', 'typescript',
  'js', 'ts', 'react', 'angular', 'node', 'nodejs', 'sql', 'postgres', 'postgresql',
  'firebase', 'firestore', 'api', 'code', 'example', 'examples', 'syntax', 'overview',
  'basics', 'introduction', 'intro', 'guide', 'tutorial', 'difference', 'between',
  'pros', 'cons', 'advantages', 'disadvantages', 'use', 'used', 'using', 'work', 'works',
  'working', 'concept', 'feature', 'features', 'programming', 'language', 'system', 'data'
]);

function scoreChunkRelevance(
  query: string,
  chunk: { title?: string; content: string }
): { score: number; matchedWords: string[] } {
  const rawWords = splitCamelAndWords(query);
  const contentWords = rawWords.filter(w => !STOP_WORDS.has(w));
  const queryTerms = contentWords.length > 0 ? contentWords : rawWords;

  if (queryTerms.length === 0) return { score: 0, matchedWords: [] };

  const subjectTermsList = queryTerms.filter(w => !GENERIC_QUALIFIER_WORDS.has(w));
  const requiredSubjects = subjectTermsList.length > 0 ? subjectTermsList : queryTerms;
  const subjectTermSet = new Set(requiredSubjects);

  const titleTokens = splitCamelAndWords(chunk.title || '');
  const titleTokenSet = new Set(titleTokens);
  const contentTokens = splitCamelAndWords(chunk.content);
  const contentTokenSet = new Set(contentTokens);
  const allTokens = Array.from(new Set([...titleTokens, ...contentTokens]));

  const matchedWords: string[] = [];
  let totalTermScore = 0;
  let matchedSubjectCount = 0;
  let subjectScoreSum = 0;

  for (const qTerm of queryTerms) {
    let bestTermScore = 0;

    if (contentTokenSet.has(qTerm)) {
      bestTermScore = Math.max(bestTermScore, 1.0);
    }
    if (titleTokenSet.has(qTerm)) {
      bestTermScore = Math.max(bestTermScore, 1.2);
    }

    if (bestTermScore < 1.0) {
      for (const cWord of allTokens) {
        const sim = computeWordSimilarity(qTerm, cWord);
        if (sim >= 0.72) {
          bestTermScore = Math.max(bestTermScore, sim);
          if (titleTokenSet.has(cWord)) {
            bestTermScore += 0.25;
          }
          if (bestTermScore >= 1.0) break;
        }
      }
    }

    if (bestTermScore >= 0.72) {
      matchedWords.push(qTerm);
      totalTermScore += bestTermScore;
      if (subjectTermSet.has(qTerm) && bestTermScore >= 0.78) {
        matchedSubjectCount++;
        subjectScoreSum += Math.min(bestTermScore, 1.2);
      }
    }
  }

  const minRequiredSubjects = requiredSubjects.length === 1 ? 1 : Math.ceil(requiredSubjects.length * 0.5);
  if (matchedSubjectCount < minRequiredSubjects) {
    return { score: 0, matchedWords: [] };
  }

  const subjectCoverage = subjectScoreSum / requiredSubjects.length;
  if (subjectCoverage < 0.50) {
    return { score: 0, matchedWords: [] };
  }

  const coverage = totalTermScore / queryTerms.length;
  let titleBonus = 0;
  for (const qTerm of requiredSubjects) {
    for (const tWord of titleTokens) {
      const titleSim = computeWordSimilarity(qTerm, tWord);
      if (titleSim >= 0.78) {
        titleBonus = Math.max(titleBonus, 0.40);
      }
    }
  }

  const finalScore = Math.min(coverage + titleBonus, 1.0);
  return { score: finalScore, matchedWords };
}

const STATIC_ADMIN_SALT = 'genie-rag-static-v1:';
const STATIC_ADMIN_SHA256 = '81c7dc8b5a74753405c0ca868cd55f8c6e219fc5ff57006b359ff3ca5b9d6c9b';

async function sha256HexBrowser(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await window.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export default function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    return (localStorage.getItem('genie_theme') as 'dark' | 'light') || 'dark';
  });
  const [activeOption, setActiveOption] = useState<'upload' | 'chat' | 'docs'>('chat');
  const [showCodeModal, setShowCodeModal] = useState(false);

  // Admin Authentication State (kept strictly in React memory; hidden on initial load)
  const [adminToken, setAdminToken] = useState<string>('');
  const [adminUsername, setAdminUsername] = useState<string>('');
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const isAdmin = Boolean(adminToken);

  const getAdminHeaders = (extra?: Record<string, string>, tokenOverride?: string): Record<string, string> => {
    const token = tokenOverride !== undefined ? tokenOverride : adminToken;
    const headers: Record<string, string> = { ...(extra || {}) };
    if (token && !token.startsWith('static-session:')) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  };

  // Option 1: Upload Documents State (persisted to localStorage for offline/GitHub Pages/DB disconnects)
  const [documents, setDocuments] = useState<StoredDoc[]>(() => {
    try {
      const saved = localStorage.getItem('genie_stored_documents');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [isUploading, setIsUploading] = useState(false);
  const [uploadMessage, setUploadMessage] = useState<{
    text: string;
    variant?: 'success' | 'warning' | 'error';
    needsGithubSync?: boolean;
  } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const lastSyncAtRef = useRef<number>(0);

  // Option 2: AI Chat State
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      sender: 'assistant',
      text: 'Hello! I am Genie. How can I help you?',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      contextFound: true
    }
  ]);
  const [userInput, setUserInput] = useState('');
  const [isAiThinking, setIsAiThinking] = useState(false);
  const [thinkingSteps, setThinkingSteps] = useState<Array<{ label: string; state: 'active' | 'done' | 'fallback' }>>([]);
  const chatScrollRef = useRef<HTMLDivElement>(null);

  // Code Modal State
  const [codeFiles, setCodeFiles] = useState<CodeFileItem[]>([]);
  const [selectedFile, setSelectedFile] = useState<CodeFileItem | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedBash, setCopiedBash] = useState<string | null>(null);

  // Interview Guide State
  const [interviewSearch, setInterviewSearch] = useState('');
  const [interviewCategory, setInterviewCategory] = useState<string>('all');
  const [expandedQuestionId, setExpandedQuestionId] = useState<string | null>(null);

  // Client-side Vector Chunks for GitHub Pages / Static hosting (persisted to localStorage)
  const [clientChunks, setClientChunks] = useState<ClientChunk[]>(() => {
    try {
      const saved = localStorage.getItem('genie_stored_chunks');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  // Sync state changes to localStorage
  useEffect(() => {
    try {
      localStorage.setItem('genie_stored_documents', JSON.stringify(documents));
    } catch (e) {
      console.warn('Could not persist documents to localStorage:', e);
    }
  }, [documents]);

  useEffect(() => {
    try {
      localStorage.setItem('genie_stored_chunks', JSON.stringify(clientChunks));
    } catch (e) {
      console.warn('Could not persist chunks to localStorage:', e);
    }
  }, [clientChunks]);

  // Global GitHub Sync & Force-Delete State
  const [githubConfig, setGithubConfig] = useState<GithubSyncConfig>(() => loadGithubSyncConfig());
  const [showGithubModal, setShowGithubModal] = useState(false);
  const [ghDraft, setGhDraft] = useState<GithubSyncConfig>(() => loadGithubSyncConfig());
  const [testingGithub, setTestingGithub] = useState(false);
  const [githubTestResult, setGithubTestResult] = useState<{ ok: boolean; canPush: boolean; message: string } | null>(null);
  const [isSyncingGithub, setIsSyncingGithub] = useState(false);
  const [serverGithubConfigured, setServerGithubConfigured] = useState(false);
  const [globalSourceLabel, setGlobalSourceLabel] = useState<'firebase-live' | 'github-live' | 'static-bundle' | 'server' | 'local'>('firebase-live');
  const [forceDeleteModal, setForceDeleteModal] = useState<{ mode: 'single'; doc: StoredDoc } | { mode: 'all' } | null>(null);
  const [forceDeleteConfirmText, setForceDeleteConfirmText] = useState('');
  const [isForceDeleting, setIsForceDeleting] = useState(false);

  // Firebase Vector DB, Q&A Stub Cache & Google Auth State
  const [firebaseUser, setFirebaseUser] = useState<{ uid: string; email: string | null; emailVerified: boolean } | null>(null);
  const [firebaseOnline, setFirebaseOnline] = useState(true);
  const [firebaseQaCache, setFirebaseQaCache] = useState<FirebaseQaCacheEntry[]>([]);
  const [firebaseStub, setFirebaseStub] = useState<FirebaseAppStub | null>(null);
  const [isSyncingFirebase, setIsSyncingFirebase] = useState(false);
  const hasFirebaseDocsRef = useRef(false);
  const seededOnLoginRef = useRef(false);
  const isFirebaseAdmin = Boolean(
    firebaseUser &&
      firebaseUser.emailVerified &&
      (firebaseUser.email || '').toLowerCase() === BOOTSTRAPPED_ADMIN_EMAIL.toLowerCase()
  );

  useEffect(() => {
    testFirestoreConnection().then((res) => {
      setFirebaseOnline(res.online);
    });
    fetchDocuments();
  }, []);

  useEffect(() => {
    const unsubAuth = subscribeFirebaseAuth(async (user) => {
      if (user) {
        setFirebaseUser({
          uid: user.uid,
          email: user.email,
          emailVerified: user.emailVerified
        });

        if (isVerifiedFirebaseAdminUser(user)) {
          try {
            const idToken = await user.getIdToken();
            const res = await fetch(buildApiUrl('/api/auth/firebase-login', githubConfig), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken })
            });
            if (res.ok) {
              const data = await res.json();
              if (data.token) {
                setAdminToken(data.token);
                setAdminUsername(data.username || user.email || BOOTSTRAPPED_ADMIN_EMAIL);
                fetchCodeFiles(data.token);
              }
            } else if (!adminToken) {
              setAdminToken(`firebase-session:${user.uid}`);
              setAdminUsername(user.email || BOOTSTRAPPED_ADMIN_EMAIL);
            }
          } catch {
            if (!adminToken) {
              setAdminToken(`firebase-session:${user.uid}`);
              setAdminUsername(user.email || BOOTSTRAPPED_ADMIN_EMAIL);
            }
          }

          if (!seededOnLoginRef.current) {
            seededOnLoginRef.current = true;
            try {
              const fb = await fetchVectorStoreFromFirestore(true);
              if (fb.documents.length === 0) {
                const loaded = await fetchDocuments();
                if (loaded.docs.length > 0 && loaded.chunks.length > 0) {
                  await seedManyDocumentsToFirestore(loaded.docs, loaded.chunks, user.uid);
                }
              }
            } catch (err) {
              console.warn('Auto-seed check skipped:', err);
            }
          }
        }
      } else {
        seededOnLoginRef.current = false;
        setFirebaseUser(null);
      }
    });
    return () => unsubAuth();
  }, []);

  useEffect(() => {
    const unsubRealtime = subscribeVectorStoreRealtime(isFirebaseAdmin, {
      onDocs: (fbDocs) => {
        if (fbDocs.length > 0) {
          hasFirebaseDocsRef.current = true;
          const mappedDocs: StoredDoc[] = fbDocs.map((d) => ({
            id: d.id,
            title: d.title,
            fileName: d.fileName,
            department: d.department || 'General',
            characterCount: d.characterCount || 0,
            estimatedTokens: d.estimatedTokens || 0,
            createdAt: typeof d.createdAt === 'string' ? d.createdAt : new Date().toISOString(),
            chunksCount: d.chunksCount || 0,
            syncedToGithub: false,
            syncedToFirebase: true
          }));
          setDocuments((prev) => {
            const pendingLocal = prev.filter((p) => p.syncedToFirebase === false && !mappedDocs.some((m) => m.id === p.id));
            return [...pendingLocal, ...mappedDocs];
          });
          setGlobalSourceLabel('firebase-live');
        } else if (hasFirebaseDocsRef.current) {
          hasFirebaseDocsRef.current = false;
          setDocuments([]);
          setClientChunks([]);
        }
      },
      onChunks: (fbChunks) => {
        if (fbChunks.length > 0) {
          const mappedChunks: ClientChunk[] = fbChunks.map((c) => ({
            id: c.id,
            docId: c.docId,
            title: c.title,
            chunkIndex: c.chunkIndex,
            content: c.content,
            department: c.department || 'General',
            embedding: Array.isArray(c.embedding) ? c.embedding : undefined
          }));
          setClientChunks((prev) => {
            const fbIds = new Set(mappedChunks.map((m) => m.id));
            const localExtras = prev.filter((p) => !fbIds.has(p.id) && p.docId.startsWith('client-doc-'));
            return [...localExtras, ...mappedChunks];
          });
        }
      },
      onQaCache: (entries) => {
        setFirebaseQaCache(entries);
      },
      onStub: (stub) => {
        setFirebaseStub(stub);
      }
    });
    return () => unsubRealtime();
  }, [isFirebaseAdmin]);

  useEffect(() => {
    const maybeAutoRefresh = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastSyncAtRef.current >= 30_000) {
        fetchDocuments();
      }
    };
    window.addEventListener('focus', maybeAutoRefresh);
    document.addEventListener('visibilitychange', maybeAutoRefresh);
    return () => {
      window.removeEventListener('focus', maybeAutoRefresh);
      document.removeEventListener('visibilitychange', maybeAutoRefresh);
    };
  }, [githubConfig, isFirebaseAdmin]);

  useEffect(() => {
    if ((activeOption === 'upload' || activeOption === 'chat') && Date.now() - lastSyncAtRef.current >= 30_000) {
      fetchDocuments();
    }
  }, [activeOption]);

  useEffect(() => {
    localStorage.setItem('genie_theme', theme);
  }, [theme]);

  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [chatMessages, isAiThinking]);

  const toggleTheme = () => {
    setTheme(prev => prev === 'dark' ? 'light' : 'dark');
  };

  const fetchDocuments = async (overrideConfig?: GithubSyncConfig): Promise<{
    serverGithubConfigured: boolean;
    docs: StoredDoc[];
    chunks: ClientChunk[];
    qaCache: FirebaseQaCacheEntry[];
    appStub: FirebaseAppStub | null;
  }> => {
    const activeGhConfig = overrideConfig || githubConfig;
    let remoteDocs: StoredDoc[] = [];
    let remoteChunks: ClientChunk[] = [];
    let remoteQaCache: FirebaseQaCacheEntry[] = firebaseQaCache;
    let remoteAppStub: FirebaseAppStub | null = firebaseStub;
    let fetchedRemote = false;
    let detectedServerGithub = serverGithubConfigured;

    // 1. Primary Shared Store: Firebase Firestore Vector DB + Q&A Stubs
    try {
      const fbStore = await fetchVectorStoreFromFirestore(isFirebaseAdmin);
      remoteQaCache = fbStore.qaCache;
      remoteAppStub = fbStore.appStub;
      setFirebaseQaCache(fbStore.qaCache);
      setFirebaseStub(fbStore.appStub);
      setFirebaseOnline(true);

      if (fbStore.documents.length > 0) {
        hasFirebaseDocsRef.current = true;
        remoteDocs = fbStore.documents.map((d) => ({
          id: d.id,
          title: d.title,
          fileName: d.fileName,
          department: d.department || 'General',
          characterCount: d.characterCount || 0,
          estimatedTokens: d.estimatedTokens || 0,
          createdAt: typeof d.createdAt === 'string' ? d.createdAt : new Date().toISOString(),
          chunksCount: d.chunksCount || 0,
          syncedToGithub: false,
          syncedToFirebase: true
        }));
        remoteChunks = fbStore.chunks.map((c) => ({
          id: c.id,
          docId: c.docId,
          title: c.title,
          chunkIndex: c.chunkIndex,
          content: c.content,
          department: c.department || 'General',
          embedding: Array.isArray(c.embedding) ? c.embedding : undefined
        }));
        fetchedRemote = true;
        setGlobalSourceLabel('firebase-live');
      }
    } catch (fbErr) {
      const quotaMsg = formatQuotaErrorIfApplicable(fbErr);
      if (quotaMsg) {
        setUploadMessage({ text: quotaMsg, variant: 'warning' });
      }
      console.warn('Firestore fetch fallback triggered:', fbErr);
    }

    // 2. Check full-stack backend global store (for server config & seed fallback when Firestore is empty)
    try {
      const res = await fetch(buildApiUrl(`/api/global-store?t=${Date.now()}`, activeGhConfig), { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (typeof data.githubConfigured === 'boolean') {
          detectedServerGithub = data.githubConfigured;
          setServerGithubConfigured(data.githubConfigured);
        }
        if (!overrideConfig && data.githubOwner && data.githubRepoName) {
          const syncedCfg: GithubSyncConfig = {
            owner: data.githubOwner,
            repo: data.githubRepoName,
            branch: data.githubBranch || 'main',
            filePath: data.githubStorePath || 'public/global_vector_store.json',
            token: activeGhConfig.token,
            backendUrl: activeGhConfig.backendUrl
          };
          setGithubConfig(syncedCfg);
          saveGithubSyncConfig(syncedCfg);
        }
        if (remoteDocs.length === 0 && Array.isArray(data.documents) && Array.isArray(data.chunks)) {
          remoteDocs = data.documents.map((d: any) => ({ ...normalizeDoc(d, true), syncedToFirebase: false }));
          remoteChunks = data.chunks.map(normalizeChunk);
          fetchedRemote = true;
          setGlobalSourceLabel(data.githubLiveReachable ? 'github-live' : 'server');
        }
      }
    } catch {
      // Static hosting / GitHub Pages
    }

    // 3. Fetch live global store from GitHub (raw/API) or static bundled ./global_vector_store.json if still empty
    if (!fetchedRemote || remoteDocs.length === 0) {
      const ghRes = await fetchGlobalStoreFromGithubOrStatic(activeGhConfig);
      if (ghRes) {
        const remoteDocIds = new Set(remoteDocs.map(d => d.id));
        for (const d of ghRes.store.documents) {
          if (!remoteDocIds.has(d.id)) remoteDocs.push({ ...normalizeDoc(d, true), syncedToFirebase: false });
        }
        const remoteChunkIds = new Set(remoteChunks.map(c => c.id));
        for (const c of ghRes.store.chunks) {
          if (!remoteChunkIds.has(c.id)) remoteChunks.push(normalizeChunk(c));
        }
        fetchedRemote = true;
        setGlobalSourceLabel(ghRes.source);
      }
    }

    // 4. Preserve local unsynced documents from localStorage
    let localDocs: StoredDoc[] = [];
    let localChunks: ClientChunk[] = [];
    try {
      const savedDocs = localStorage.getItem('genie_stored_documents');
      if (savedDocs) {
        const parsed = JSON.parse(savedDocs);
        if (Array.isArray(parsed)) localDocs = parsed;
      }
      const savedChunks = localStorage.getItem('genie_stored_chunks');
      if (savedChunks) {
        const parsed = JSON.parse(savedChunks);
        if (Array.isArray(parsed)) localChunks = parsed;
      }
    } catch (err) {
      console.warn('Error reading from localStorage:', err);
    }

    const mergedDocsMap = new Map<string, StoredDoc>();
    for (const d of remoteDocs) {
      mergedDocsMap.set(d.id, d);
    }
    for (const d of localDocs) {
      if (!fetchedRemote || (d.syncedToFirebase === false && d.syncedToGithub === false)) {
        if (!mergedDocsMap.has(d.id)) {
          mergedDocsMap.set(d.id, d);
        }
      }
    }

    const activeDocIds = new Set(mergedDocsMap.keys());
    const mergedChunksMap = new Map<string, ClientChunk>();
    for (const c of remoteChunks) {
      if (activeDocIds.has(c.docId)) mergedChunksMap.set(c.id, c);
    }
    for (const c of localChunks) {
      const cDocId = c.docId || (c as any).documentId;
      if (activeDocIds.has(cDocId) && !mergedChunksMap.has(c.id)) {
        mergedChunksMap.set(c.id, normalizeChunk(c));
      }
    }

    const finalDocs = Array.from(mergedDocsMap.values());
    const finalChunks = Array.from(mergedChunksMap.values());

    setDocuments(finalDocs);
    setClientChunks(finalChunks);
    lastSyncAtRef.current = Date.now();

    try {
      localStorage.setItem('genie_stored_documents', JSON.stringify(finalDocs));
      localStorage.setItem('genie_stored_chunks', JSON.stringify(finalChunks));
    } catch (err) {
      console.warn('LocalStorage update error:', err);
    }

    return {
      serverGithubConfigured: detectedServerGithub,
      docs: finalDocs,
      chunks: finalChunks,
      qaCache: remoteQaCache,
      appStub: remoteAppStub
    };
  };

  const getFallbackCodeFiles = (): CodeFileItem[] => [
    {
      path: 'rag_llm/dotnet/src/RagLlm.Core/Services/RagQueryService.cs',
      name: 'RagQueryService.cs',
      size: 4200,
      isDir: false,
      content: `using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using RagLlm.Core.Interfaces;
using RagLlm.Core.Models;

namespace RagLlm.Core.Services
{
    public class RagQueryService : IRagQueryService
    {
        private readonly IVectorStore _vectorStore;
        private readonly IEmbeddingService _embeddingService;
        private readonly ILlmService _llmService;

        public RagQueryService(
            IVectorStore vectorStore,
            IEmbeddingService embeddingService,
            ILlmService llmService)
        {
            _vectorStore = vectorStore;
            _embeddingService = embeddingService;
            _llmService = llmService;
        }

        public async Task<RagQueryResponse> ExecuteQueryAsync(RagQueryRequest request)
        {
            // 1. Embed query
            var queryVector = await _embeddingService.GetEmbeddingAsync(request.Question);

            // 2. Vector search with similarity threshold
            var matches = await _vectorStore.SearchSimilarChunksAsync(
                queryVector,
                request.MinSimilarityScore,
                request.TopK,
                request.DepartmentFilter,
                request.UserRoles);

            var contextFound = matches != null && matches.Count > 0;

            // 3. Dual-path routing
            string answer;
            if (contextFound)
            {
                var prompt = BuildGroundedPrompt(request.Question, matches);
                answer = await _llmService.GenerateAnswerAsync(prompt);
            }
            else
            {
                // Fallback: Send directly to LLM without hallucinating false contexts
                answer = await _llmService.GenerateAnswerAsync(request.Question);
            }

            return new RagQueryResponse
            {
                Question = request.Question,
                Answer = answer,
                ContextFound = contextFound,
                ExecutionMode = contextFound ? "RetrievalAugmented" : "DirectLlmFallback",
                RetrievedChunksCount = matches?.Count ?? 0,
                Sources = matches
            };
        }

        private string BuildGroundedPrompt(string question, List<VectorChunk> chunks)
        {
            var contextBlocks = string.Join("\\n\\n", chunks.Select(c =>
                $"--- [Doc: {c.DocumentTitle} #{c.ChunkIndex}] ---\\n{c.Content}"));

            return $"Context:\\n{contextBlocks}\\n\\nQuestion: {question}\\n\\nAnswer strictly using context citations.";
        }
    }
}`
    },
    {
      path: 'rag_llm/dotnet/src/RagLlm.Api/Controllers/RagController.cs',
      name: 'RagController.cs',
      size: 2800,
      isDir: false,
      content: `using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using RagLlm.Core.Interfaces;
using RagLlm.Core.Models;

namespace RagLlm.Api.Controllers
{
    [ApiController]
    [Route("api/[controller]")]
    public class RagController : ControllerBase
    {
        private readonly IRagQueryService _ragService;

        public RagController(IRagQueryService ragService)
        {
            _ragService = ragService;
        }

        [HttpPost("query")]
        public async Task<IActionResult> Query([FromBody] RagQueryRequest request)
        {
            if (string.IsNullOrWhiteSpace(request?.Question))
                return BadRequest("Question is required.");

            var response = await _ragService.ExecuteQueryAsync(request);
            return Ok(response);
        }
    }
}`
    },
    {
      path: 'rag_llm/angular/src/app/services/rag-api.service.ts',
      name: 'rag-api.service.ts',
      size: 2100,
      isDir: false,
      content: `import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

@Injectable({
  providedIn: 'root'
})
export class RagApiService {
  private readonly baseUrl = '/api/rag';

  constructor(private http: HttpClient) {}

  query(question: string, minSimilarity = 0.50): Observable<any> {
    return this.http.post<any>(\`\${this.baseUrl}/query\`, {
      question,
      minSimilarityScore: minSimilarity,
      topK: 4
    });
  }

  uploadDocument(formData: FormData): Observable<any> {
    return this.http.post<any>('/api/documents/upload-file', formData);
  }
}`
    },
    {
      path: 'TECHNICAL_DOCUMENTATION.md',
      name: 'TECHNICAL_DOCUMENTATION.md',
      size: 6500,
      isDir: false,
      content: `# Genie RAG AI Assistant – Technical Documentation & Interview Guide
Full documentation of the 8-step pipeline, sentence-aware sliding window chunking with 20% overlap, 768-d vector embeddings, and zero-hallucination dual routing.`
    }
  ];

  const fetchCodeFiles = async (tokenOverride?: string) => {
    try {
      const res = await fetch(buildApiUrl('/api/rag/code-files', githubConfig), {
        headers: getAdminHeaders(undefined, tokenOverride)
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data) && data.length > 0) {
          setCodeFiles(data);
          const first = data.find((f: CodeFileItem) => !f.isDir);
          if (first) setSelectedFile(first);
          return;
        }
      }
    } catch {
      // Fallback
    }

    const fallbacks = getFallbackCodeFiles();
    setCodeFiles(fallbacks);
    setSelectedFile(fallbacks[0]);
  };

  const handleAdminLogin = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const user = loginUsername.trim();
    const pass = loginPassword;
    if (!user || !pass) {
      setLoginError('Please enter both username and password.');
      return;
    }

    setIsLoggingIn(true);
    setLoginError(null);
    let backendAvailable = false;

    try {
      const res = await fetch(buildApiUrl('/api/auth/login', githubConfig), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: user, password: pass })
      });

      if (res.status !== 404 && res.status !== 405) {
        backendAvailable = true;
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.token) {
          setAdminToken(data.token);
          setAdminUsername(data.username || user);
          setShowLoginModal(false);
          setLoginPassword('');
          setLoginError(null);
          fetchCodeFiles(data.token);
          setIsLoggingIn(false);
          return;
        }
        setLoginError(data.error || 'Invalid admin username or password.');
        setIsLoggingIn(false);
        return;
      }
    } catch {
      // Backend unavailable (static GitHub Pages mode)
    }

    if (!backendAvailable) {
      try {
        const digestHex = await sha256HexBrowser(STATIC_ADMIN_SALT + pass);
        if (user === 'admin' && digestHex === STATIC_ADMIN_SHA256) {
          const staticToken = `static-session:${Date.now()}`;
          setAdminToken(staticToken);
          setAdminUsername(user);
          setShowLoginModal(false);
          setLoginPassword('');
          setLoginError(null);
          fetchCodeFiles(staticToken);
          setIsLoggingIn(false);
          return;
        }
      } catch {
        // Fallback error handled below
      }
      setLoginError('Invalid admin username or password.');
    }
    setIsLoggingIn(false);
  };

  const handleFirebaseGoogleLogin = async () => {
    setIsLoggingIn(true);
    setLoginError(null);
    try {
      const user = await signInFirebaseAdminWithGoogle();
      setFirebaseUser({
        uid: user.uid,
        email: user.email,
        emailVerified: user.emailVerified
      });

      let issuedToken = `firebase-session:${user.uid}`;
      try {
        const idToken = await user.getIdToken();
        const res = await fetch(buildApiUrl('/api/auth/firebase-login', githubConfig), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken })
        });
        if (res.ok) {
          const data = await res.json();
          if (data.token) issuedToken = data.token;
        }
      } catch {
        // Offline/static fallback keeps Firebase Google session active
      }

      setAdminToken(issuedToken);
      setAdminUsername(user.email || BOOTSTRAPPED_ADMIN_EMAIL);
      setShowLoginModal(false);
      setLoginPassword('');
      setLoginError(null);
      fetchCodeFiles(issuedToken);

      // Seed Firebase Firestore if empty
      try {
        const fb = await fetchVectorStoreFromFirestore(true);
        if (fb.documents.length === 0 && documents.length > 0 && clientChunks.length > 0) {
          await seedManyDocumentsToFirestore(documents, clientChunks, user.uid);
        }
        await fetchDocuments();
      } catch (seedErr) {
        console.warn('Firestore initial seed warning:', seedErr);
      }
    } catch (err: any) {
      setLoginError(err?.message || 'Google Admin sign-in failed.');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handlePushAllToFirebase = async () => {
    if (!firebaseUser || !isFirebaseAdmin) {
      setShowLoginModal(true);
      return;
    }
    setIsSyncingFirebase(true);
    setUploadMessage(null);
    try {
      const result = await seedManyDocumentsToFirestore(documents, clientChunks, firebaseUser.uid);
      await fetchDocuments();
      setUploadMessage({
        text: `Synced ${result.seededDocs} document(s) to Firebase Firestore Vector DB (corpus ${result.corpusVersion}). Every user now shares the same vector store & Q&A cache.`,
        variant: 'success'
      });
    } catch (err: any) {
      const quotaMsg = formatQuotaErrorIfApplicable(err);
      setUploadMessage({
        text: quotaMsg || `Firebase sync failed: ${err?.message || String(err)}`,
        variant: 'error'
      });
    } finally {
      setIsSyncingFirebase(false);
    }
  };

  const handleAdminLogout = async () => {
    const currentToken = adminToken;
    setAdminToken('');
    setAdminUsername('');
    if (activeOption === 'upload') {
      setActiveOption('chat');
    }
    setShowGithubModal(false);
    setShowCodeModal(false);
    setForceDeleteModal(null);

    if (firebaseUser) {
      try {
        await signOutFirebaseUser();
      } catch {
        // Ignore sign-out errors
      }
    }

    if (currentToken && !currentToken.startsWith('static-session:') && !currentToken.startsWith('firebase-session:')) {
      try {
        await fetch(buildApiUrl('/api/auth/logout', githubConfig), {
          method: 'POST',
          headers: getAdminHeaders(undefined, currentToken)
        });
      } catch {
        // Ignore network errors on logout
      }
    }
  };

  const handleDownloadCodebaseZip = async () => {
    if (!isAdmin) return;
    try {
      const res = await fetch(buildApiUrl('/api/rag/download-zip', githubConfig), {
        headers: getAdminHeaders()
      });
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'rag_llm_angular_dotnet.zip';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        return;
      }
    } catch {
      // Static fallback below
    }

    const files = codeFiles.length > 0 ? codeFiles : getFallbackCodeFiles();
    const zip = new JSZip();
    for (const f of files) {
      if (!f.isDir && f.content) {
        zip.file(f.path, f.content);
      }
    }
    const blob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rag_llm_angular_dotnet.zip';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Option 1: File Upload Handler (saves to Firebase Vector DB + Server + optional GitHub)
  const handleFileUpload = async (file: File) => {
    if (!isAdmin) return;
    setIsUploading(true);
    setUploadMessage(null);

    const reader = new FileReader();

    reader.onload = async () => {
      try {
        const result = reader.result as string;
        const base64Data = result.includes(',') ? result.split(',')[1] : result;
        const title = file.name.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ');

        try {
          const res = await fetch(buildApiUrl('/api/documents/upload-file', githubConfig), {
            method: 'POST',
            headers: getAdminHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              fileName: file.name,
              base64Data,
              title
            })
          });

          if (res.ok) {
            const data = await res.json();
            let savedToFirebase = false;
            let firebaseNote = '';
            if (isFirebaseAdmin && firebaseUser && data.document && Array.isArray(data.chunks)) {
              try {
                const fbRes = await saveDocumentWithChunksToFirestore(
                  data.document,
                  data.chunks,
                  firebaseUser.uid
                );
                savedToFirebase = true;
                firebaseNote = ` Stored permanently in Firebase Vector DB (corpus ${fbRes.corpusVersion}).`;
              } catch (fbErr: any) {
                firebaseNote = ` Firebase write skipped (${fbErr?.message || 'error'}).`;
              }
            } else {
              firebaseNote = ' Sign in with Google Admin to store permanently in Firebase Vector DB.';
            }

            let syncedGlobally = Boolean(data.githubSync?.synced);
            if (!syncedGlobally && githubConfig.token) {
              try {
                const gsRes = await fetch(buildApiUrl('/api/global-store', githubConfig));
                if (gsRes.ok) {
                  const gsData = await gsRes.json();
                  const docOnly = (gsData.documents || []).filter((d: any) => d.id === data.documentId).map((d: any) => normalizeDoc(d, true));
                  const chunksOnly = (gsData.chunks || []).filter((c: any) => (c.docId || c.documentId) === data.documentId).map(normalizeChunk);
                  await mergeDocumentsIntoGithub(githubConfig, docOnly, chunksOnly, `chore(vector-store): upload chunks for ${file.name}`);
                  syncedGlobally = true;
                }
              } catch {
                // Non-blocking GitHub mirror
              }
            }

            setUploadMessage({
              text: `Ingested "${file.name}" (${data.chunksCreated} vector chunks).${firebaseNote}`,
              variant: savedToFirebase ? 'success' : 'warning',
              needsGithubSync: false
            });
            await fetchDocuments();
            return;
          }
        } catch {
          // Fall through to in-browser processing
        }

        // In-Browser Client-Side Ingestion Fallback
        let extractedText = '';
        const ext = file.name.toLowerCase().slice(file.name.lastIndexOf('.'));

        if (ext === '.docx' || ext === '.doc') {
          try {
            const zip = await JSZip.loadAsync(file);
            const docXml = await zip.file('word/document.xml')?.async('string');
            if (docXml) {
              extractedText = docXml.replace(/<\/w:p>/g, '\n\n').replace(/<[^>]+>/g, '');
            }
          } catch (e) {
            console.warn('In-browser DOCX parse error:', e);
          }
        }

        if (!extractedText) {
          extractedText = await file.text();
        }

        if (!extractedText || extractedText.trim().length === 0) {
          throw new Error('Unable to extract readable text from document.');
        }

        const clean = extractedText.replace(/\s+/g, ' ').trim();
        const sentences = clean.split(/(?<=[.?!])\s+/);
        const newChunks: ClientChunk[] = [];
        const docId = `client-doc-${Date.now()}`;
        let cur = '';
        let chunkIndex = 0;

        for (const s of sentences) {
          if ((cur + ' ' + s).length > 600) {
            const textChunk = cur.trim();
            newChunks.push({
              id: `${docId}-${chunkIndex}`,
              docId,
              title,
              chunkIndex: chunkIndex++,
              content: textChunk,
              department: 'General',
              embedding: generateDeterministicVector768(textChunk, 768)
            });
            const words = cur.split(' ');
            cur = words.slice(-15).join(' ') + ' ' + s;
          } else {
            cur += (cur ? ' ' : '') + s;
          }
        }

        if (cur.trim()) {
          const textChunk = cur.trim();
          newChunks.push({
            id: `${docId}-${chunkIndex}`,
            docId,
            title,
            chunkIndex: chunkIndex++,
            content: textChunk,
            department: 'General',
            embedding: generateDeterministicVector768(textChunk, 768)
          });
        }

        const newDoc: StoredDoc = {
          id: docId,
          title,
          fileName: file.name,
          department: 'General',
          characterCount: clean.length,
          estimatedTokens: Math.ceil(clean.length / 4),
          createdAt: new Date().toISOString(),
          chunksCount: newChunks.length,
          syncedToGithub: false,
          syncedToFirebase: false
        };

        let savedToFirebase = false;
        let firebaseErrMsg = '';
        if (isFirebaseAdmin && firebaseUser) {
          try {
            const fbRes = await saveDocumentWithChunksToFirestore(newDoc, newChunks, firebaseUser.uid);
            savedToFirebase = true;
            newDoc.syncedToFirebase = true;
            setGlobalSourceLabel('firebase-live');
            firebaseErrMsg = ` Stored permanently in Firebase Vector DB (corpus ${fbRes.corpusVersion}).`;
          } catch (fbErr: any) {
            firebaseErrMsg = ` Firebase upload failed: ${fbErr?.message || String(fbErr)}`;
          }
        }

        const updatedChunks = [...newChunks, ...clientChunks];
        const updatedDocs = [newDoc, ...documents];
        setClientChunks(updatedChunks);
        setDocuments(updatedDocs);
        try {
          localStorage.setItem('genie_stored_chunks', JSON.stringify(updatedChunks));
          localStorage.setItem('genie_stored_documents', JSON.stringify(updatedDocs));
        } catch (e) {
          console.warn('LocalStorage save error:', e);
        }

        setUploadMessage({
          text: savedToFirebase
            ? `Uploaded "${file.name}" (${newChunks.length} chunks).${firebaseErrMsg}`
            : `Saved "${file.name}" (${newChunks.length} chunks) locally.${firebaseErrMsg || ' Sign in with Google Admin to sync to Firebase Vector DB.'}`,
          variant: savedToFirebase ? 'success' : 'warning',
          needsGithubSync: false
        });
      } catch (err: any) {
        setUploadMessage({ text: err.message || 'Error processing file', variant: 'error' });
      } finally {
        setIsUploading(false);
      }
    };

    reader.readAsDataURL(file);
  };

  const handlePushAllToGithub = async (
    overrideCfg?: GithubSyncConfig,
    overrideServerConfigured?: boolean,
    overrideDocs?: StoredDoc[],
    overrideChunks?: ClientChunk[]
  ) => {
    const cfg = overrideCfg || githubConfig;
    const activeDocs = overrideDocs || documents;
    const activeChunks = overrideChunks || clientChunks;
    const canUseServer = Boolean(
      overrideServerConfigured !== undefined
        ? overrideServerConfigured
        : serverGithubConfigured || cfg.backendUrl
    );
    if (!cfg.token && !canUseServer) {
      setGhDraft(cfg);
      setShowGithubModal(true);
      return;
    }
    setIsSyncingGithub(true);
    setUploadMessage(null);
    try {
      // 1. Try server-side GitHub sync first (uses server GITHUB_TOKEN / GITHUB_REPO / GITHUB_BRANCH / GITHUB_STORE_PATH)
      if (!cfg.token && canUseServer) {
        const serverResp = await fetch(buildApiUrl('/api/github/sync', cfg), {
          method: 'POST',
          headers: getAdminHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            owner: cfg.owner,
            repo: cfg.repo,
            branch: cfg.branch,
            filePath: cfg.filePath,
            documents: activeDocs,
            chunks: activeChunks
          })
        });
        const serverData = await serverResp.json();
        if (!serverResp.ok || !serverData.synced) {
          throw new Error(serverData.message || 'Server GitHub sync failed.');
        }
        await fetchDocuments(cfg);
        setUploadMessage({
          text: `Synced ${serverData.documentsCount ?? activeDocs.length} document(s) & ${serverData.chunksCount ?? activeChunks.length} chunks to GitHub (${cfg.owner}/${cfg.repo} on branch "${cfg.branch}"). Globally accessible across all browsers & devices!`,
          variant: 'success'
        });
        return;
      }

      // 2. Direct browser GitHub sync (for GitHub Pages static hosting or custom browser token)
      const merged = await mergeDocumentsIntoGithub(
        cfg,
        activeDocs.map(d => normalizeDoc(d, true)),
        activeChunks.map(normalizeChunk),
        `chore(vector-store): sync ${activeDocs.length} document(s) to global store`
      );
      const syncedDocs = merged.documents.map(d => normalizeDoc(d, true));
      const syncedChunks = merged.chunks.map(normalizeChunk);
      setDocuments(syncedDocs);
      setClientChunks(syncedChunks);
      setGlobalSourceLabel('github-live');
      localStorage.setItem('genie_stored_documents', JSON.stringify(syncedDocs));
      localStorage.setItem('genie_stored_chunks', JSON.stringify(syncedChunks));
      setUploadMessage({
        text: `Synced ${syncedDocs.length} document(s) & ${syncedChunks.length} chunks to GitHub (${cfg.owner}/${cfg.repo}/${cfg.filePath}). Globally accessible across all browsers & devices!`,
        variant: 'success'
      });
    } catch (err: any) {
      setUploadMessage({
        text: `GitHub sync failed: ${err?.message || String(err)}`,
        variant: 'error',
        needsGithubSync: true
      });
    } finally {
      setIsSyncingGithub(false);
    }
  };

  const handlePushSingleDoc = async (doc: StoredDoc) => {
    const canUseServer = Boolean(serverGithubConfigured || githubConfig.backendUrl);
    if (!githubConfig.token && !canUseServer) {
      setGhDraft(githubConfig);
      setGithubTestResult(null);
      setShowGithubModal(true);
      return;
    }

    setIsSyncingGithub(true);
    setUploadMessage(null);
    const docChunks = clientChunks.filter(c => c.docId === doc.id || (c as any).documentId === doc.id);

    try {
      if (!githubConfig.token && canUseServer) {
        const serverResp = await fetch(buildApiUrl('/api/github/sync', githubConfig), {
          method: 'POST',
          headers: getAdminHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            owner: githubConfig.owner,
            repo: githubConfig.repo,
            branch: githubConfig.branch,
            filePath: githubConfig.filePath,
            documents: [normalizeDoc(doc, true)],
            chunks: docChunks.map(normalizeChunk)
          })
        });
        const serverData = await serverResp.json();
        if (!serverResp.ok || !serverData.synced) {
          throw new Error(serverData.message || 'Server GitHub sync failed.');
        }
        await fetchDocuments(githubConfig);
        setUploadMessage({
          text: `Pushed "${doc.fileName}" globally to GitHub (${githubConfig.owner}/${githubConfig.repo}). Other browsers can now see it!`,
          variant: 'success'
        });
        return;
      }

      const merged = await mergeDocumentsIntoGithub(
        githubConfig,
        [normalizeDoc(doc, true)],
        docChunks.map(normalizeChunk),
        `chore(vector-store): upload chunks for ${doc.fileName}`
      );
      const syncedDocs = merged.documents.map(d => normalizeDoc(d, true));
      const syncedChunks = merged.chunks.map(normalizeChunk);
      setDocuments(syncedDocs);
      setClientChunks(syncedChunks);
      setGlobalSourceLabel('github-live');
      localStorage.setItem('genie_stored_documents', JSON.stringify(syncedDocs));
      localStorage.setItem('genie_stored_chunks', JSON.stringify(syncedChunks));
      setUploadMessage({
        text: `Pushed "${doc.fileName}" globally to GitHub (${githubConfig.owner}/${githubConfig.repo}). Other browsers can now see it!`,
        variant: 'success'
      });
    } catch (err: any) {
      setUploadMessage({
        text: `Could not push "${doc.fileName}": ${err?.message || String(err)}`,
        variant: 'error',
        needsGithubSync: true
      });
    } finally {
      setIsSyncingGithub(false);
    }
  };

  const executeForceDelete = async () => {
    if (!forceDeleteModal) return;
    if (forceDeleteModal.mode === 'all' && forceDeleteConfirmText.trim() !== 'FORCE DELETE ALL') {
      return;
    }

    setIsForceDeleting(true);
    try {
      if (forceDeleteModal.mode === 'single') {
        const targetId = forceDeleteModal.doc.id;
        let firebaseDeleted = false;
        let firebaseNote = '';
        if (isFirebaseAdmin && firebaseUser) {
          try {
            await deleteDocumentFromFirestore(targetId, firebaseUser.uid);
            firebaseDeleted = true;
            firebaseNote = ' Removed from Firebase Vector DB.';
          } catch (fbErr: any) {
            firebaseNote = ` Firebase delete note: ${fbErr?.message || String(fbErr)}.`;
          }
        }

        let serverDeletedOnGithub = false;
        try {
          const delRes = await fetch(buildApiUrl(`/api/documents/${encodeURIComponent(targetId)}`, githubConfig), {
            method: 'DELETE',
            headers: getAdminHeaders()
          });
          if (delRes.ok) {
            const delData = await delRes.json().catch(() => ({}));
            serverDeletedOnGithub = Boolean(delData?.githubSync?.synced);
          }
        } catch {
          // Ignore on static hosting
        }

        let ghNotice = serverDeletedOnGithub ? ' Removed from GitHub global store.' : '';
        if (!serverDeletedOnGithub && githubConfig.token && forceDeleteModal.doc.syncedToGithub) {
          try {
            await forceDeleteFromGithub(
              githubConfig,
              [targetId],
              `chore(vector-store): force delete ${forceDeleteModal.doc.fileName}`
            );
            ghNotice = ' Removed from GitHub global store.';
          } catch (ghErr: any) {
            ghNotice = ` Note: GitHub deletion failed (${ghErr.message}).`;
          }
        }

        const updatedDocs = documents.filter(d => d.id !== targetId);
        const updatedChunks = clientChunks.filter(c => c.docId !== targetId);
        setDocuments(updatedDocs);
        setClientChunks(updatedChunks);
        try {
          localStorage.setItem('genie_stored_documents', JSON.stringify(updatedDocs));
          localStorage.setItem('genie_stored_chunks', JSON.stringify(updatedChunks));
        } catch {}

        setUploadMessage({
          text: `Force-deleted "${forceDeleteModal.doc.fileName}".${firebaseNote}${ghNotice}`,
          variant: firebaseDeleted || !isFirebaseAdmin ? 'success' : 'warning'
        });
      } else {
        let firebaseNote = '';
        if (isFirebaseAdmin && firebaseUser) {
          try {
            await clearAllFromFirestore(firebaseUser.uid);
            hasFirebaseDocsRef.current = false;
            firebaseNote = ' Cleared Firebase Vector DB & Q&A cache.';
          } catch (fbErr: any) {
            firebaseNote = ` Firebase clear note: ${fbErr?.message || String(fbErr)}.`;
          }
        }

        let serverClearedOnGithub = false;
        try {
          const clearRes = await fetch(buildApiUrl('/api/documents/clear-all', githubConfig), {
            method: 'POST',
            headers: getAdminHeaders()
          });
          if (clearRes.ok) {
            const clearData = await clearRes.json().catch(() => ({}));
            serverClearedOnGithub = Boolean(clearData?.githubSync?.synced);
          }
        } catch {
          // Ignore on static hosting
        }

        let ghNotice = serverClearedOnGithub ? ' Global GitHub chunk store cleared.' : '';
        if (!serverClearedOnGithub && githubConfig.token) {
          try {
            await forceDeleteFromGithub(githubConfig, 'ALL', 'chore(vector-store): force delete all global documents');
            ghNotice = ' Global GitHub chunk store cleared.';
          } catch (ghErr: any) {
            ghNotice = ` Note: GitHub global clear failed (${ghErr.message}).`;
          }
        }

        setDocuments([]);
        setClientChunks([]);
        setFirebaseQaCache([]);
        try {
          localStorage.removeItem('genie_stored_documents');
          localStorage.removeItem('genie_stored_chunks');
        } catch {}
        setUploadMessage({
          text: `Force-deleted all documents and vector chunks.${firebaseNote}${ghNotice}`,
          variant: 'success'
        });
      }
    } finally {
      setIsForceDeleting(false);
      setForceDeleteModal(null);
      setForceDeleteConfirmText('');
    }
  };

  // Export & Backup Stored Vector Knowledge Base to a JSON file
  const handleExportStore = () => {
    const data = {
      app: 'Genie AI Vector Store',
      exportedAt: new Date().toISOString(),
      documents,
      chunks: clientChunks
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `genie_vector_store_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Import / Restore Stored Vector Knowledge Base from a JSON file
  const handleImportStore = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const text = event.target?.result as string;
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed.documents) && Array.isArray(parsed.chunks)) {
          const importedDocs = parsed.documents.map((d: any) => normalizeDoc(d, Boolean(d.syncedToGithub)));
          const importedChunks = parsed.chunks.map(normalizeChunk);
          setDocuments(importedDocs);
          setClientChunks(importedChunks);
          localStorage.setItem('genie_stored_documents', JSON.stringify(importedDocs));
          localStorage.setItem('genie_stored_chunks', JSON.stringify(importedChunks));
          setUploadMessage({
            text: `Loaded ${importedDocs.length} documents and ${importedChunks.length} chunks from backup file! Click "Push to GitHub" if you want to share them globally.`,
            variant: 'warning',
            needsGithubSync: importedDocs.some((d: StoredDoc) => !d.syncedToGithub)
          });
        }
      } catch (err: any) {
        setUploadMessage({ text: 'Invalid vector store JSON file.', variant: 'error' });
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  // Option 2: AI Chat Query Execution (Firebase Vector DB + Q&A Stub Cache FIRST -> Server LLM fallback)
  const handleSendChat = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!userInput.trim() || isAiThinking) return;

    const questionText = userInput.trim();
    setUserInput('');

    const userMsg: ChatMessage = {
      id: Date.now().toString(),
      sender: 'user',
      text: questionText,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };

    setChatMessages((prev) => [...prev, userMsg]);
    setIsAiThinking(true);
    setThinkingSteps([{ label: 'Searching Firebase Vector DB & Q&A cache...', state: 'active' }]);

    try {
      // Ensure Firebase stub, Q&A cache, and chunks are hydrated before evaluating cache keys (avoids initial mount race)
      let activeStub = firebaseStub;
      let activeQaCache = firebaseQaCache;
      let activeChunks = clientChunks;
      let activeDocsCount = documents.length;

      if (!activeStub || activeChunks.length === 0) {
        try {
          const loaded = await fetchDocuments();
          if (loaded.appStub) activeStub = loaded.appStub;
          if (loaded.qaCache.length > 0) activeQaCache = loaded.qaCache;
          if (loaded.chunks.length > 0) activeChunks = loaded.chunks;
          if (loaded.docs.length > 0) activeDocsCount = loaded.docs.length;
        } catch {
          // Proceed gracefully with currently available state
        }
      }

      const normalizedQ = normalizeQuestionKey(questionText);
      const baseCorpusVersion = activeStub?.corpusVersion || (activeDocsCount > 0 ? `v_corpus_${activeDocsCount}` : 'v_default');
      const activeCorpusVersion = `${baseCorpusVersion}__r2`;
      const candidateVersions = Array.from(new Set([activeCorpusVersion, baseCorpusVersion]));

      const isValidCachedEntry = (entry: FirebaseQaCacheEntry | null | undefined): entry is FirebaseQaCacheEntry => {
        if (!entry || !entry.answer) return false;
        if (entry.answer.includes('### Key Details from Knowledge Base')) return false;
        const normEntryQ = entry.normalizedQuestion || normalizeQuestionKey(entry.question || '');
        if (
          entry.contextFound &&
          normEntryQ.includes('class') &&
          !normEntryQ.includes('reflection') &&
          Array.isArray(entry.sources) &&
          entry.sources.includes('Reflection')
        ) {
          return false;
        }
        return true;
      };

      // Step 1: Check Firebase canonical Q&A stub cache first (prefer __r2 namespace, then base corpusVersion)
      let cachedHit: FirebaseQaCacheEntry | null = null;
      for (const ver of candidateVersions) {
        const memMatch = activeQaCache.find(
          (entry) =>
            entry.corpusVersion === ver &&
            (entry.normalizedQuestion === normalizedQ || normalizeQuestionKey(entry.question) === normalizedQ) &&
            isValidCachedEntry(entry)
        );
        if (memMatch) {
          cachedHit = memMatch;
          break;
        }
      }

      if (!cachedHit && firebaseOnline) {
        for (const ver of candidateVersions) {
          const remoteMatch = await lookupQaCacheInFirestore(questionText, ver);
          if (isValidCachedEntry(remoteMatch)) {
            cachedHit = remoteMatch;
            break;
          }
        }
      }

      if (cachedHit) {
        const matchedVer = cachedHit.corpusVersion || activeCorpusVersion;
        setThinkingSteps([
          { label: `Matched Firebase Q&A cache (${matchedVer})`, state: 'done' },
          { label: 'Returning canonical response...', state: 'done' }
        ]);
        setChatMessages((prev) => [
          ...prev,
          {
            id: (Date.now() + 1).toString(),
            sender: 'assistant',
            text: cachedHit!.answer,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            contextFound: Boolean(cachedHit!.contextFound),
            retrievedCount: cachedHit!.sources?.length || 0,
            sources: cachedHit!.sources || [],
            executionMode: cachedHit!.executionMode,
            pipelineSteps: [
              `Matched Firebase Q&A cache (corpus ${matchedVer})`,
              cachedHit!.contextFound ? 'Served deterministic Firebase RAG response' : 'Served deterministic Firebase cached LLM response'
            ]
          }
        ]);
        return;
      }

      // Step 2: Score Firebase Vector DB chunks using both deterministic 768-d cosine similarity & lexical matching
      const queryVec768 = generateDeterministicVector768(questionText, 768);
      const threshold = typeof activeStub?.similarityThreshold === 'number' ? activeStub.similarityThreshold : 0.30;

      const scoredChunks = activeChunks.map((chunk) => {
        const { score: lexicalScore, matchedWords } = scoreChunkRelevance(questionText, chunk);
        if (lexicalScore <= 0) {
          return { ...chunk, score: 0, matchedWords: [] };
        }
        const semanticScore =
          Array.isArray(chunk.embedding) && chunk.embedding.length === 768
            ? Math.max(0, cosineSimilarityVectors(queryVec768, chunk.embedding))
            : 0;
        const combinedScore = Math.min(1, Math.max(lexicalScore, lexicalScore * 0.8 + semanticScore * 0.2));
        return { ...chunk, score: combinedScore, matchedWords };
      });

      const docMaxScore = new Map<string, number>();
      for (const c of scoredChunks) {
        docMaxScore.set(c.docId, Math.max(docMaxScore.get(c.docId) || 0, c.score));
      }

      const topDocScore = Array.from(docMaxScore.values()).reduce((max, s) => Math.max(max, s), 0);
      const contextFoundInFirebase = topDocScore >= threshold;

      let matchedChunks: Array<ClientChunk & { score: number; matchedWords: string[] }> = [];
      if (contextFoundInFirebase) {
        const docThreshold = Math.max(threshold, topDocScore * 0.72);
        const matchedDocIds = new Set(
          Array.from(docMaxScore.entries())
            .filter(([, score]) => score >= docThreshold)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 2)
            .map(([docId]) => docId)
        );

        matchedChunks = scoredChunks
          .filter((c) => matchedDocIds.has(c.docId))
          .sort((a, b) => {
            const docScoreDiff = (docMaxScore.get(b.docId) || 0) - (docMaxScore.get(a.docId) || 0);
            if (Math.abs(docScoreDiff) > 0.001) return docScoreDiff;
            if (a.docId === b.docId) return a.chunkIndex - b.chunkIndex;
            return a.docId.localeCompare(b.docId);
          })
          .slice(0, 6);
      }

      if (matchedChunks.length > 0) {
        setThinkingSteps([
          { label: `Searched Firebase Vector DB — matched ${matchedChunks.length} chunk(s)`, state: 'done' },
          { label: 'Generating grounded answer via LLM...', state: 'active' }
        ]);
      } else {
        setThinkingSteps([
          { label: 'Searched Firebase Vector DB — no matching context found', state: 'fallback' },
          { label: 'Routing directly to LLM for deterministic answer...', state: 'active' }
        ]);
      }

      // Step 4: Call server LLM with matched Firebase chunks (or empty [] for direct LLM fallback at temperature 0.1)
      let res: Response | null = null;
      const payloadBody = JSON.stringify({
        question: questionText,
        useProvidedChunks: true,
        matchedChunks: matchedChunks.map((c) => ({
          id: c.id,
          docId: c.docId,
          title: c.title,
          chunkIndex: c.chunkIndex,
          content: c.content,
          department: c.department || 'General',
          score: c.score
        })),
        topK: 4
      });

      const primaryUrl = buildApiUrl('/api/rag/query', githubConfig);
      try {
        res = await fetch(primaryUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payloadBody,
          signal: AbortSignal.timeout(45000)
        });
      } catch {
        res = null;
      }

      if ((!res || !res.ok) && primaryUrl !== '/api/rag/query') {
        try {
          res = await fetch('/api/rag/query', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payloadBody,
            signal: AbortSignal.timeout(45000)
          });
        } catch {
          res = null;
        }
      }

      if (res && res.ok) {
        const data = await res.json();
        let finalAnswer = typeof data.answer === 'string' ? data.answer : '';
        const sourceChunks = Array.isArray(data.sources) ? data.sources : matchedChunks;
        const resolvedContextFound = Boolean(data.contextFound);
        const isLlmFallbackNotice = Boolean(data.llmError) || finalAnswer.startsWith('### AI Generation Notice');

        if (resolvedContextFound && !finalAnswer && sourceChunks.length > 0) {
          finalAnswer = synthesizeReadableAnswerFromChunks(sourceChunks);
        }

        const executionMode: 'FirebaseVectorRAG' | 'DirectLlmFallback' = resolvedContextFound
          ? 'FirebaseVectorRAG'
          : 'DirectLlmFallback';

        // Persist canonical Q&A stub in Firebase when verified Firebase Admin runs a clean query
        if (isFirebaseAdmin && firebaseUser && !isLlmFallbackNotice && finalAnswer.trim()) {
          saveQaCacheToFirestore(
            {
              question: questionText,
              answer: finalAnswer,
              contextFound: resolvedContextFound,
              executionMode,
              corpusVersion: activeCorpusVersion,
              sources: Array.from(new Set(matchedChunks.map((c) => c.title)))
            },
            firebaseUser.uid
          ).catch((cacheErr) => {
            console.warn('Could not save Q&A cache stub:', cacheErr);
          });
        }

        setChatMessages((prev) => [
          ...prev,
          {
            id: (Date.now() + 1).toString(),
            sender: 'assistant',
            text: finalAnswer,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            contextFound: resolvedContextFound,
            retrievedCount: data.retrievedChunksCount || matchedChunks.length,
            sources: data.sources,
            citations: data.citations,
            executionMode,
            durationMs: data.metrics?.totalDurationMs,
            pipelineSteps: resolvedContextFound
              ? [
                  `Searched Firebase Vector DB (matched ${matchedChunks.length} chunk(s))`,
                  !isLlmFallbackNotice ? 'Answered with LLM grounded in Firebase context' : 'Synthesized cited answer from Firebase chunks'
                ]
              : [
                  'Searched Firebase Vector DB (no matching context found)',
                  !isLlmFallbackNotice ? 'Answered directly via LLM fallback' : 'LLM configuration notice'
                ]
          }
        ]);
        return;
      }

      if (res && (res.headers.get('content-type') || '').includes('application/json')) {
        const errJson = await res.json().catch(() => ({}));
        setChatMessages((prev) => [
          ...prev,
          {
            id: (Date.now() + 1).toString(),
            sender: 'assistant',
            text: `### Server API Error (HTTP ${res!.status})\n\nThe backend server responded with an error while processing **"${questionText}"**:\n\n* **Details:** ${errJson.error || res!.statusText || 'Unexpected server error'}`,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            contextFound: false,
            executionMode: 'DirectLlmFallback',
            pipelineSteps: ['Searched Firebase Vector DB', `Server returned HTTP ${res!.status}`]
          }
        ]);
        return;
      }

      // Step 5: Offline / static hosting fallback if backend server is unreachable
      if (matchedChunks.length > 0) {
        const answerText = synthesizeReadableAnswerFromChunks(matchedChunks);
        setChatMessages((prev) => [
          ...prev,
          {
            id: (Date.now() + 1).toString(),
            sender: 'assistant',
            text: answerText,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            contextFound: true,
            executionMode: 'FirebaseVectorRAG',
            retrievedCount: matchedChunks.length,
            sources: Array.from(new Set(matchedChunks.map((c) => c.title))),
            citations: matchedChunks.map((c) => ({
              citationLabel: `Doc: ${c.title} #${c.chunkIndex}`,
              documentTitle: c.title,
              chunkIndex: c.chunkIndex,
              similarityScore: Math.min(Math.round(c.score * 100) / 100, 1),
              department: c.department || 'General',
              snippet: c.content.slice(0, 150) + '...'
            })),
            pipelineSteps: [
              `Searched Firebase Vector DB (matched ${matchedChunks.length} chunk(s))`,
              'Synthesized cited answer from Firebase chunks'
            ]
          }
        ]);
        return;
      }

      const offlineText = `### Live LLM Server Unavailable on Static Hosting

Searched Firebase Vector DB and Q&A cache and found **no matching pre-indexed documents or cached answer** for **"${questionText}"**.

* **Why this happens on GitHub Pages:** GitHub Pages hosts static frontend files only and does not run the Node/Express server or store \`GEMINI_API_KEY\`. Questions matched by Firebase Vector DB or already cached in Firebase work directly here, while brand-new uncached LLM questions require a running backend server.
* **Next Step:** Open the live full-stack app URL, ask questions covered by the knowledge base, or configure a deployed **Backend Server URL** (\`VITE_BACKEND_URL\`) in Admin Sync settings.`;

      setChatMessages((prev) => [
        ...prev,
        {
          id: (Date.now() + 1).toString(),
          sender: 'assistant',
          text: offlineText,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          contextFound: false,
          executionMode: 'DirectLlmFallback',
          retrievedCount: 0,
          sources: [],
          citations: [],
          needsSetup: true,
          pipelineSteps: [
            'Searched Firebase Vector DB (no context found)',
            'Backend server unreachable for direct LLM fallback'
          ]
        }
      ]);
    } catch (unexpectedErr: any) {
      setChatMessages((prev) => [
        ...prev,
        {
          id: (Date.now() + 1).toString(),
          sender: 'assistant',
          text: `### Query Fallback Notice\n\nUnable to complete the request for **"${questionText}"** (${unexpectedErr?.message || 'unexpected error'}). Please try again.`,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          contextFound: false,
          executionMode: 'DirectLlmFallback',
          pipelineSteps: ['Firebase search interrupted — recovered gracefully']
        }
      ]);
    } finally {
      setIsAiThinking(false);
      setThinkingSteps([]);
    }
  };

  const copyCode = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  const copyBashSnippet = (id: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedBash(id);
    setTimeout(() => setCopiedBash(null), 2000);
  };

  const isDark = theme === 'dark';

  return (
    <div className={`min-h-screen flex flex-col font-sans transition-colors duration-200 ${isDark ? 'dark bg-slate-950 text-slate-100 selection:bg-indigo-600 selection:text-white' : 'light bg-slate-50 text-slate-900 selection:bg-indigo-500 selection:text-white'}`}>
      {/* Top Header */}
      <header className={`border-b sticky top-0 z-30 transition-colors backdrop-blur ${isDark ? 'border-slate-800/90 bg-slate-900/90' : 'border-slate-200/90 bg-white/90 shadow-xs'}`}>
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center font-bold text-white shadow-md shadow-indigo-600/30">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h1 className="font-bold text-sm flex items-center gap-2">
                <span className={isDark ? 'text-white' : 'text-slate-900'}>Genie AI Assistant</span>
              </h1>
            </div>
          </div>

          {/* Header Navigation Switcher, Theme Toggle & Admin Controls */}
          <div className="flex items-center gap-2">
            <div className={`flex items-center p-1 rounded-xl border ${isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-100 border-slate-200'}`}>
              {isAdmin && (
                <button
                  onClick={() => setActiveOption('upload')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all ${
                    activeOption === 'upload'
                      ? 'bg-indigo-600 text-white font-semibold shadow-xs'
                      : isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-600 hover:text-slate-900'
                  }`}>
                  <UploadCloud className="w-3.5 h-3.5" />
                  <span>1. Upload</span>
                </button>
              )}

              <button
                onClick={() => setActiveOption('chat')}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all ${
                  activeOption === 'chat'
                    ? 'bg-indigo-600 text-white font-semibold shadow-xs'
                    : isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-600 hover:text-slate-900'
                }`}>
                <MessageSquare className="w-3.5 h-3.5" />
                <span>{isAdmin ? '2. AI Chat' : 'AI Chat'}</span>
              </button>

              <button
                onClick={() => setActiveOption('docs')}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all ${
                  activeOption === 'docs'
                    ? 'bg-indigo-600 text-white font-semibold shadow-xs'
                    : isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-600 hover:text-slate-900'
                }`}>
                <BookOpen className="w-3.5 h-3.5" />
                <span>{isAdmin ? '3. Docs & Interview' : 'Docs & Interview'}</span>
              </button>
            </div>

            {/* Dark / Light Mode Toggle Button */}
            <button
              onClick={toggleTheme}
              className={`p-2 rounded-xl text-xs transition-colors border ${isDark ? 'bg-slate-900 hover:bg-slate-800 text-amber-400 border-slate-800' : 'bg-white hover:bg-slate-100 text-indigo-600 border-slate-200 shadow-xs'}`}
              title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}>
              {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            {isAdmin ? (
              <>
                {/* GitHub Global Store Sync Button */}
                <button
                  onClick={() => {
                    setGhDraft(githubConfig);
                    setGithubTestResult(null);
                    setShowGithubModal(true);
                  }}
                  className={`px-2.5 py-1.5 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors border ${
                    githubConfig.token || serverGithubConfigured
                      ? 'bg-sky-500/10 text-sky-400 border-sky-500/30 hover:bg-sky-500/20'
                      : isDark ? 'bg-slate-900 hover:bg-slate-800 text-slate-300 border-slate-800' : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-200 shadow-xs'
                  }`}
                  title="Configure Global GitHub Chunk Storage">
                  <Globe className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">GitHub Sync</span>
                  {(githubConfig.token || serverGithubConfigured) && <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />}
                </button>

                {/* Code Explorer / Export */}
                <button
                  onClick={() => {
                    if (codeFiles.length === 0) fetchCodeFiles();
                    setShowCodeModal(true);
                  }}
                  className={`p-2 rounded-xl text-xs transition-colors border ${isDark ? 'bg-slate-900 hover:bg-slate-800 text-slate-300 border-slate-800' : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-200 shadow-xs'}`}
                  title="Inspect rag_llm Codebase">
                  <Code className="w-4 h-4" />
                </button>

                {/* Admin Logout Button */}
                <button
                  onClick={handleAdminLogout}
                  className={`px-2.5 py-1.5 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors border ${isDark ? 'bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border-rose-500/30' : 'bg-rose-50 hover:bg-rose-100 text-rose-600 border-rose-200'}`}
                  title={`Signed in as ${adminUsername || 'admin'} — Click to logout`}>
                  <LogOut className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Logout</span>
                </button>
              </>
            ) : (
              /* Red-Highlighted Admin Login Button (shown on load until admin logs in) */
              <button
                onClick={() => {
                  setLoginError(null);
                  setShowLoginModal(true);
                }}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all bg-rose-600 hover:bg-rose-500 text-white border border-rose-500 shadow-md shadow-rose-600/25"
                title="Admin Login">
                <Lock className="w-3.5 h-3.5" />
                <span>Login</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main App Container */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6">
        
        {/* ============================================================ */}
        {/* OPTION 1: UPLOAD DOCUMENTS (PDF, CSV, TEXT, WORD DOCS)      */}
        {/* ============================================================ */}
        {isAdmin && activeOption === 'upload' && (
          <div className="space-y-6 animate-fadeIn">
            {/* Upload Box */}
            <div className={`border rounded-2xl p-6 shadow-xl transition-colors ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm'}`}>
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 mb-4">
                <div>
                  <h2 className="text-base font-bold flex items-center gap-2">
                    <UploadCloud className="w-5 h-5 text-indigo-500" />
                    <span>Upload Documents for Vector Ingestion</span>
                  </h2>
                  <p className={`text-xs mt-0.5 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    Upload your <strong>PDF</strong>, <strong>CSV</strong>, <strong>TXT</strong>, or <strong>Word (.docx)</strong> files to clean and store them in the vector database.
                  </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    onClick={() => fetchDocuments()}
                    className={`px-3 py-1.5 border rounded-lg text-xs flex items-center gap-1.5 transition-colors ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-sky-300 border-sky-500/30' : 'bg-sky-50 hover:bg-sky-100 text-sky-700 border-sky-200'}`}
                    title="Refresh vector store and Q&A cache from Firebase Firestore">
                    <RefreshCw className="w-3.5 h-3.5 text-sky-400" />
                    <span>Refresh Store</span>
                  </button>

                  <button
                    onClick={() => handlePushAllToFirebase()}
                    disabled={isSyncingFirebase || documents.length === 0}
                    className={`px-3 py-1.5 border rounded-lg text-xs flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                      isFirebaseAdmin
                        ? isDark ? 'bg-emerald-950/60 hover:bg-emerald-900/60 text-emerald-300 border-emerald-700/70' : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-200'
                        : isDark ? 'bg-slate-800 hover:bg-slate-700 text-amber-300 border-amber-500/30' : 'bg-amber-50 hover:bg-amber-100 text-amber-700 border-amber-200'
                    }`}
                    title="Seed or sync all local/server documents into shared Firebase Vector DB">
                    <Database className="w-3.5 h-3.5" />
                    <span>{isSyncingFirebase ? 'Syncing Firebase...' : 'Sync to Firebase'}</span>
                  </button>

                  <input
                    type="file"
                    ref={jsonInputRef}
                    onChange={handleImportStore}
                    accept=".json"
                    className="hidden"
                  />
                  <button
                    onClick={() => jsonInputRef.current?.click()}
                    className={`px-3 py-1.5 border rounded-lg text-xs flex items-center gap-1.5 transition-colors ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700' : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'}`}
                    title="Import previously saved vector store JSON backup">
                    <HardDrive className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Import Store</span>
                  </button>

                  {documents.length > 0 && (
                    <>
                      <button
                        onClick={handleExportStore}
                        className={`px-3 py-1.5 border rounded-lg text-xs flex items-center gap-1.5 transition-colors ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-indigo-300 border-indigo-500/30' : 'bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border-indigo-200'}`}
                        title="Download backup JSON file of all ingested vector documents">
                        <Download className="w-3.5 h-3.5 text-indigo-500" />
                        <span>Export Store</span>
                      </button>

                      <button
                        onClick={() => {
                          setForceDeleteConfirmText('');
                          setForceDeleteModal({ mode: 'all' });
                        }}
                        className={`px-3 py-1.5 border rounded-lg text-xs flex items-center gap-1.5 transition-colors ${isDark ? 'bg-rose-950/60 hover:bg-rose-900/60 text-rose-300 border-rose-800/80' : 'bg-rose-50 hover:bg-rose-100 text-rose-700 border-rose-200'}`}>
                        <Trash2 className="w-3.5 h-3.5 text-rose-500" />
                        <span>Force Delete All</span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Firebase Shared Vector DB & Q&A Cache Status Banner */}
              <div className={`mb-4 p-3 rounded-xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
                isFirebaseAdmin
                  ? isDark ? 'bg-emerald-950/30 border-emerald-800/60 text-emerald-200' : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : isDark ? 'bg-slate-950/60 border-slate-800 text-slate-300' : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}>
                <div className="flex items-start sm:items-center gap-2">
                  <Database className={`w-4 h-4 shrink-0 mt-0.5 sm:mt-0 ${isFirebaseAdmin ? 'text-emerald-400' : 'text-amber-400'}`} />
                  <div>
                    <span className="font-semibold">Firebase Vector DB &amp; Q&amp;A Stubs: </span>
                    <span className="text-[11px] opacity-90">
                      {globalSourceLabel === 'firebase-live'
                        ? `Live Firebase Read Active (${documents.length} docs, ${clientChunks.length} chunks, ${firebaseQaCache.length} cached answers)`
                        : `Fallback Store (${globalSourceLabel})`}
                      {isFirebaseAdmin
                        ? ` • Google Admin (${firebaseUser?.email})`
                        : ' • Sign in with Google Admin to write/seed Firebase'}
                    </span>
                  </div>
                </div>
                {!isFirebaseAdmin && (
                  <button
                    onClick={handleFirebaseGoogleLogin}
                    disabled={isLoggingIn}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold shrink-0 bg-indigo-600 hover:bg-indigo-500 text-white transition-colors">
                    {isLoggingIn ? 'Signing in...' : 'Sign in with Google for Firebase'}
                  </button>
                )}
              </div>

              {/* Drag & Drop Zone */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                    handleFileUpload(e.dataTransfer.files[0]);
                  }
                }}
                onClick={() => fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-2xl p-8 text-center cursor-pointer transition-all ${
                  dragOver
                    ? 'border-indigo-500 bg-indigo-500/10'
                    : isDark
                    ? 'border-slate-700 hover:border-indigo-500 bg-slate-950/40'
                    : 'border-slate-300 hover:border-indigo-500 bg-slate-50'
                }`}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.csv,.txt,.doc,.docx"
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      handleFileUpload(e.target.files[0]);
                    }
                  }}
                  className="hidden"
                />

                <div className="space-y-3">
                  <div className={`w-12 h-12 rounded-xl mx-auto flex items-center justify-center border shadow-md ${isDark ? 'bg-indigo-950/80 text-indigo-400 border-indigo-800' : 'bg-indigo-50 text-indigo-600 border-indigo-200'}`}>
                    {isUploading ? (
                      <RefreshCw className="w-6 h-6 animate-spin text-indigo-500" />
                    ) : (
                      <UploadCloud className="w-6 h-6" />
                    )}
                  </div>

                  <div>
                    <div className="text-sm font-semibold">
                      {isUploading ? 'Extracting, chunking & syncing document globally...' : 'Click to select or drag and drop a document'}
                    </div>
                    <div className={`text-xs mt-1 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                      Supports PDF (.pdf), CSV (.csv), Plain Text (.txt), Word (.docx) • Retained permanently until Force Delete
                    </div>
                  </div>
                </div>
              </div>

              {/* Upload Notification */}
              {uploadMessage && (
                <div
                  className={`mt-4 p-3 rounded-xl text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 border ${
                    uploadMessage.variant === 'error'
                      ? isDark ? 'bg-rose-950/50 border-rose-800 text-rose-200' : 'bg-rose-50 border-rose-200 text-rose-700'
                      : uploadMessage.variant === 'warning'
                      ? isDark ? 'bg-amber-950/50 border-amber-700 text-amber-200' : 'bg-amber-50 border-amber-300 text-amber-800'
                      : isDark ? 'bg-emerald-950/50 border-emerald-700 text-emerald-200' : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                  }`}>
                  <div className="flex items-start sm:items-center gap-2">
                    {uploadMessage.variant === 'error' ? (
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0" />
                    ) : uploadMessage.variant === 'warning' ? (
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0 text-amber-400" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0" />
                    )}
                    <span>{uploadMessage.text}</span>
                  </div>
                  {uploadMessage.needsGithubSync && (
                    <button
                      onClick={() => {
                        setGhDraft(githubConfig);
                        setGithubTestResult(null);
                        setShowGithubModal(true);
                      }}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold shrink-0 bg-indigo-600 hover:bg-indigo-500 text-white transition-colors">
                      Enable GitHub Sync &amp; Push
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Ingested Documents List */}
            <div className={`border rounded-2xl p-6 shadow-xl transition-colors ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm'}`}>
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <FileText className="w-4 h-4 text-indigo-500" />
                  <span>Ingested Vector Documents ({documents.length})</span>
                </h3>
                <span className={`text-xs ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                  Protected — never deleted until you Force Delete
                </span>
              </div>

              {documents.length === 0 ? (
                <div className={`p-8 text-center text-xs ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                  No documents in vector store. Ready for deployment. Upload your first document above.
                </div>
              ) : (
                <div className={`divide-y ${isDark ? 'divide-slate-800/80' : 'divide-slate-100'}`}>
                  {documents.map((doc) => (
                    <div key={doc.id} className="py-3 flex justify-between items-center text-xs gap-3">
                      <div className="min-w-0">
                        <div className={`font-semibold flex items-center gap-2 flex-wrap ${isDark ? 'text-slate-100' : 'text-slate-800'}`}>
                          <span>{doc.title}</span>
                          {doc.syncedToFirebase ? (
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${isDark ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}`}>
                              Firebase Vector DB
                            </span>
                          ) : doc.syncedToGithub ? (
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${isDark ? 'bg-sky-950/60 text-sky-300 border-sky-800/70' : 'bg-sky-50 text-sky-700 border-sky-200'}`}>
                              Global Store
                            </span>
                          ) : (
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${isDark ? 'bg-amber-950/60 text-amber-300 border-amber-800/70' : 'bg-amber-50 text-amber-700 border-amber-200'}`}>
                              Pending Firebase Sync
                            </span>
                          )}
                        </div>
                        <div className={`text-[11px] font-mono mt-0.5 truncate ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                          {doc.fileName} • {doc.chunksCount} chunks • ~{doc.estimatedTokens} tokens
                        </div>
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        <span className={`px-2 py-0.5 font-mono text-[10px] rounded border ${isDark ? 'bg-slate-800 text-slate-300 border-slate-700' : 'bg-slate-100 text-slate-700 border-slate-200'}`}>
                          {doc.department}
                        </span>
                        <button
                          onClick={() => {
                            setForceDeleteConfirmText('');
                            setForceDeleteModal({ mode: 'single', doc });
                          }}
                          className={`p-1.5 rounded transition-colors ${isDark ? 'text-rose-400 hover:text-rose-300 hover:bg-rose-950/40' : 'text-rose-600 hover:text-rose-700 hover:bg-rose-50'}`}
                          title="Force Delete from Global Vector Store">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ============================================================ */}
        {/* OPTION 2: AI CHAT (VECTOR SIMILARITY -> LLM WITH FALLBACK)   */}
        {/* ============================================================ */}
        {activeOption === 'chat' && (
          <div className="space-y-4 flex flex-col h-[78vh] animate-fadeIn">
            {/* Process Indicator Card */}
            <div className={`border rounded-xl px-4 py-2.5 text-xs flex items-center justify-between transition-colors ${isDark ? 'bg-slate-900 border-slate-800 text-slate-300' : 'bg-white border-slate-200 text-slate-700 shadow-xs'}`}>
               
              <button
                onClick={() => setChatMessages([])}
                className={`text-[11px] transition-colors whitespace-nowrap ml-4 flex items-center gap-1 ${isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800'}`}>
                <RotateCcw className="w-3 h-3" />
                <span>Clear Chat</span>
              </button>
            </div>

            {/* Chat Thread */}
            <div
              ref={chatScrollRef}
              className={`flex-1 border rounded-2xl p-4 sm:p-6 overflow-y-auto space-y-4 shadow-inner transition-colors ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-slate-100/70 border-slate-200'}`}>
              {chatMessages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex flex-col ${msg.sender === 'user' ? 'items-end' : 'items-start'}`}>
                  {msg.sender === 'user' ? (
                    <div className="max-w-xl bg-indigo-600 text-white rounded-2xl rounded-tr-sm px-4 py-2.5 text-xs shadow-md">
                      {msg.text}
                    </div>
                  ) : (
                    <div className={`max-w-2xl border rounded-2xl rounded-tl-sm p-4 text-xs space-y-2.5 shadow-md transition-colors ${isDark ? 'bg-slate-950 border-slate-800' : 'bg-white border-slate-200 shadow-xs'}`}>
                      {/* Process Badge (Requirement 7) */}
                      {msg.contextFound !== undefined && (
                        <div className={`flex items-center justify-between gap-2 border-b pb-2 ${isDark ? 'border-slate-800/80' : 'border-slate-100'}`}>
                          <span
                            className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border flex items-center gap-1.5 ${
                              msg.contextFound
                                ? isDark ? 'bg-emerald-950 text-emerald-300 border-emerald-700/80' : 'bg-emerald-50 text-emerald-700 border-emerald-300'
                                : isDark ? 'bg-amber-950 text-amber-300 border-amber-700/80' : 'bg-amber-50 text-amber-700 border-amber-300'
                            }`}>
                            {msg.contextFound ? (
                              <>
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                                <span>Context Found (Vector Search Matched)</span>
                              </>
                            ) : (
                              <>
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-500"></span>
                                <span>No Context Found (Sent Direct Prompt to LLM)</span>
                              </>
                            )}
                          </span>

                          <span className={`text-[10px] font-mono ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
                            {msg.timestamp}
                          </span>
                        </div>
                      )}

                      {/* Pipeline Step Trace */}
                      {msg.pipelineSteps && msg.pipelineSteps.length > 0 && (
                        <div className={`flex flex-wrap items-center gap-1.5 text-[10px] ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                          {msg.pipelineSteps.map((step, idx) => (
                            <React.Fragment key={idx}>
                              <span className="inline-flex items-center gap-1">
                                <CheckCircle2 className={`w-3 h-3 ${msg.contextFound ? 'text-emerald-400' : 'text-amber-400'}`} />
                                <span>{step}</span>
                              </span>
                              {idx < msg.pipelineSteps!.length - 1 && <span className="opacity-50">→</span>}
                            </React.Fragment>
                          ))}
                        </div>
                      )}

                      {/* Formatted Assistant Answer with Markdown Rendering */}
                      <div
                        className="rag-markdown"
                        dangerouslySetInnerHTML={{ __html: renderFormattedMarkdown(msg.text) }}
                      />

                      {msg.needsSetup && isAdmin && (
                        <div className="pt-2 border-t border-slate-800/30 flex flex-wrap gap-2">
                          <button
                            onClick={() => {
                              setGhDraft(githubConfig);
                              setGithubTestResult(null);
                              setShowGithubModal(true);
                            }}
                            className="px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-sky-600 hover:bg-sky-500 text-white flex items-center gap-1.5">
                            <Globe className="w-3 h-3" />
                            <span>Configure Backend Server URL</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {isAiThinking && (
                <div className={`self-start max-w-xl border rounded-2xl p-4 text-xs space-y-2 ${isDark ? 'bg-slate-950 border-slate-800 text-slate-300' : 'bg-white border-slate-200 text-slate-700 shadow-xs'}`}>
                  {thinkingSteps.length > 0 ? (
                    thinkingSteps.map((step, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        {step.state === 'active' ? (
                          <RefreshCw className="w-3.5 h-3.5 text-indigo-400 animate-spin shrink-0" />
                        ) : step.state === 'done' ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        ) : (
                          <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        )}
                        <span className={step.state === 'active' ? 'font-medium' : 'opacity-80'}>
                          {step.label}
                        </span>
                      </div>
                    ))
                  ) : (
                    <div className="flex items-center gap-2">
                      <RefreshCw className="w-3.5 h-3.5 text-indigo-500 animate-spin" />
                      <span>Searching into vector database &amp; answering with the help of LLM...</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Prompt Form */}
            <form onSubmit={handleSendChat} className="flex gap-2">
              <input
                type="text"
                value={userInput}
                onChange={(e) => setUserInput(e.target.value)}
                placeholder="Ask a question (e.g. 'what is reflection in c#?' or ask about your uploaded docs)..."
                className={`flex-1 border rounded-xl px-4 py-3 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors ${isDark ? 'bg-slate-900 border-slate-800 text-slate-100 placeholder-slate-500' : 'bg-white border-slate-300 text-slate-900 placeholder-slate-400 shadow-xs'}`}
              />
              <button
                type="submit"
                disabled={isAiThinking || !userInput.trim()}
                className="px-6 py-3 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all shadow-md shadow-indigo-600/20">
                <Send className="w-3.5 h-3.5" />
                <span>Send</span>
              </button>
            </form>
          </div>
        )}

        {/* ============================================================ */}
        {/* OPTION 3: TECHNICAL DOCS & INTERVIEW GUIDE                   */}
        {/* ============================================================ */}
        {activeOption === 'docs' && (
          <div className="space-y-6 animate-fadeIn pb-12">
            {/* Header Banner */}
            <div className={`border rounded-2xl p-6 transition-colors ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm'}`}>
              <div className="flex items-start justify-between">
                <div>
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-indigo-500/10 text-indigo-500 border border-indigo-500/20 mb-2">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>Production Architecture &amp; System Design</span>
                  </div>
                  <h2 className="text-lg font-bold">Genie RAG AI Technical Docs &amp; Interviewer Guide</h2>
                  <p className={`text-xs mt-1 max-w-3xl ${isDark ? 'text-slate-400' : 'text-slate-600'}`}>
                    Everything you need to explain this system to an engineering interviewer: architecture diagrams, chunking mathematics, dual-path routing, scalability strategies, and copy-paste run commands.
                  </p>
                </div>

                {isAdmin && (
                  <button
                    onClick={handleDownloadCodebaseZip}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 shadow-md shadow-indigo-600/20 transition-all shrink-0">
                    <Download className="w-4 h-4" />
                    <span>Download Codebase (.ZIP)</span>
                  </button>
                )}
              </div>
            </div>

            {/* 30-Second Elevator Pitch */}
            <div className={`border rounded-2xl p-5 border-l-4 border-l-indigo-500 ${isDark ? 'bg-indigo-950/20 border-slate-800' : 'bg-indigo-50/50 border-slate-200'}`}>
              <h3 className="text-xs font-bold uppercase tracking-wider text-indigo-500 flex items-center gap-1.5 mb-1.5">
                <Sparkles className="w-4 h-4" />
                <span>30-Second Interviewer Pitch</span>
              </h3>
              <p className={`text-xs leading-relaxed italic ${isDark ? 'text-slate-200' : 'text-slate-800'}`}>
                "I designed and built <strong>Genie</strong>, an enterprise RAG assistant with React, Angular, and .NET. It ingests multi-format enterprise files (PDF, CSV, TXT, Word DOCX), chunks them using sentence-aware sliding windows with 20% overlap, and indexes them with 768-dimensional Gemini embeddings. At query time, it computes cosine similarity with role-based security filters. If relevant context exists (&ge; 0.50), it injects cited chunks into Gemini 3.8 Flash. If no context exists, it gracefully routes the prompt directly to the LLM to prevent false hallucinations."
              </p>
            </div>

            {/* 8-Step Lifecycle Grid */}
            <div className={`border rounded-2xl p-6 ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm'}`}>
              <h3 className="text-sm font-bold flex items-center gap-2 mb-4">
                <Layers className="w-4 h-4 text-indigo-500" />
                <span>The 8-Step RAG Pipeline Execution Flow</span>
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div className={`p-3.5 rounded-xl border ${isDark ? 'bg-slate-950/80 border-slate-800/80' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="font-bold text-indigo-500 mb-1">1. Multi-Format Ingestion</div>
                  <p className={isDark ? 'text-slate-400' : 'text-slate-600'}>
                    Parses PDF via Gemini, DOCX via JSZip XML extraction, and CSV into key-value records.
                  </p>
                </div>

                <div className={`p-3.5 rounded-xl border ${isDark ? 'bg-slate-950/80 border-slate-800/80' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="font-bold text-indigo-500 mb-1">2. Sanitization</div>
                  <p className={isDark ? 'text-slate-400' : 'text-slate-600'}>
                    Cleans zero-width characters, excessive whitespace, and preserves code fences &amp; headers.
                  </p>
                </div>

                <div className={`p-3.5 rounded-xl border ${isDark ? 'bg-slate-950/80 border-slate-800/80' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="font-bold text-indigo-500 mb-1">3. 20% Overlap Chunking</div>
                  <p className={isDark ? 'text-slate-400' : 'text-slate-600'}>
                    350-450 token chunks with 70-80 token overlap so definitions cut across splits aren't lost.
                  </p>
                </div>

                <div className={`p-3.5 rounded-xl border ${isDark ? 'bg-slate-950/80 border-slate-800/80' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="font-bold text-indigo-500 mb-1">4. 768-D Embeddings</div>
                  <p className={isDark ? 'text-slate-400' : 'text-slate-600'}>
                    L2-normalized dense embeddings via gemini-embedding-2 for fast dot products.
                  </p>
                </div>

                <div className={`p-3.5 rounded-xl border ${isDark ? 'bg-slate-950/80 border-slate-800/80' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="font-bold text-indigo-500 mb-1">5. Pre-Query RBAC</div>
                  <p className={isDark ? 'text-slate-400' : 'text-slate-600'}>
                    Security classification check runs <em>before</em> retrieval so unauthorized data never leaks.
                  </p>
                </div>

                <div className={`p-3.5 rounded-xl border ${isDark ? 'bg-slate-950/80 border-slate-800/80' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="font-bold text-indigo-500 mb-1">6. Cosine Similarity</div>
                  <p className={isDark ? 'text-slate-400' : 'text-slate-600'}>
                    Dot product similarity filter (&ge; 0.50 threshold) takes Top-4 highest ranked chunks.
                  </p>
                </div>

                <div className={`p-3.5 rounded-xl border ${isDark ? 'bg-slate-950/80 border-slate-800/80' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="font-bold text-indigo-500 mb-1">7. Dual Routing Guardrail</div>
                  <p className={isDark ? 'text-slate-400' : 'text-slate-600'}>
                    Context found &rarr; cited RAG answer. No context &rarr; direct LLM prompt without hallucinating!
                  </p>
                </div>

                <div className={`p-3.5 rounded-xl border ${isDark ? 'bg-slate-950/80 border-slate-800/80' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="font-bold text-indigo-500 mb-1">8. Source Verification</div>
                  <p className={isDark ? 'text-slate-400' : 'text-slate-600'}>
                    Extracts [Doc: Title #Idx] tags and links them back to physical vector chunks for audit.
                  </p>
                </div>
              </div>
            </div>

            {/* How to Run Commands */}
            <div className={`border rounded-2xl p-6 ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm'}`}>
              <h3 className="text-sm font-bold flex items-center gap-2 mb-3">
                <Terminal className="w-4 h-4 text-indigo-500" />
                <span>How to Run Locally (Developer Commands)</span>
              </h3>

              <div className="space-y-3 text-xs font-mono">
                {/* 1. React & Express */}
                <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="flex justify-between items-center mb-1 text-[11px] font-sans font-semibold text-indigo-500">
                    <span>1. Run Full-Stack React + Express Server (Port 3000)</span>
                    <button
                      onClick={() => copyBashSnippet('react', 'npm install\nnpm run dev')}
                      className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 font-sans">
                      {copiedBash === 'react' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedBash === 'react' ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className={isDark ? 'text-slate-300' : 'text-slate-700'}>
                    npm install<br />
                    npm run dev
                  </div>
                </div>

                {/* 2. .NET 9 API */}
                <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="flex justify-between items-center mb-1 text-[11px] font-sans font-semibold text-indigo-500">
                    <span>2. Run ASP.NET Core 9.0 Web API (Port 5000 / Swagger)</span>
                    <button
                      onClick={() => copyBashSnippet('dotnet', 'cd rag_llm/dotnet/src/RagLlm.Api\ndotnet restore\ndotnet run')}
                      className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 font-sans">
                      {copiedBash === 'dotnet' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedBash === 'dotnet' ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className={isDark ? 'text-slate-300' : 'text-slate-700'}>
                    cd rag_llm/dotnet/src/RagLlm.Api<br />
                    dotnet restore<br />
                    dotnet run
                  </div>
                </div>

                {/* 3. Angular 19 */}
                <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="flex justify-between items-center mb-1 text-[11px] font-sans font-semibold text-indigo-500">
                    <span>3. Run Angular 19 Client SPA (Port 4200)</span>
                    <button
                      onClick={() => copyBashSnippet('angular', 'cd rag_llm/angular\nnpm install\nnpm start')}
                      className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 font-sans">
                      {copiedBash === 'angular' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedBash === 'angular' ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className={isDark ? 'text-slate-300' : 'text-slate-700'}>
                    cd rag_llm/angular<br />
                    npm install<br />
                    npm start
                  </div>
                </div>

                {/* 4. PostgreSQL pgvector */}
                <div className={`p-3 rounded-xl border ${isDark ? 'bg-slate-950 border-slate-800' : 'bg-slate-50 border-slate-200'}`}>
                  <div className="flex justify-between items-center mb-1 text-[11px] font-sans font-semibold text-indigo-500">
                    <span>4. Start PostgreSQL with pgvector (Docker)</span>
                    <button
                      onClick={() => copyBashSnippet('docker', 'docker run -d --name rag-pgvector -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ragdb -p 5432:5432 pgvector/pgvector:pg16')}
                      className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 font-sans">
                      {copiedBash === 'docker' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedBash === 'docker' ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className={isDark ? 'text-slate-300' : 'text-slate-700'}>
                    docker run -d --name rag-pgvector -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=ragdb -p 5432:5432 pgvector/pgvector:pg16
                  </div>
                </div>
              </div>
            </div>

            {/* Deep-Dive Interview Questions & Model Answers */}
            <div className={`border rounded-2xl p-6 ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200 shadow-sm'}`}>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                <div>
                  <h3 className="text-sm font-bold flex items-center gap-2">
                    <HelpCircle className="w-4 h-4 text-indigo-500" />
                    <span>Top 12 Production RAG Interview Questions &amp; Model Answers</span>
                  </h3>
                  <p className={`text-xs mt-0.5 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    Master key architectural tradeoffs, chunking math, fuzzy retrieval, RBAC security, and scaling patterns.
                  </p>
                </div>
                <div className="text-xs font-mono px-2.5 py-1 rounded-lg border bg-indigo-500/10 text-indigo-400 border-indigo-500/20 w-fit">
                  {INTERVIEW_QUESTIONS.length} Questions Loaded
                </div>
              </div>

              {/* Search & Category Filter */}
              <div className="space-y-3 mb-5">
                <div className="relative">
                  <Search className="w-4 h-4 absolute left-3 top-3 text-slate-400" />
                  <input
                    type="text"
                    value={interviewSearch}
                    onChange={(e) => setInterviewSearch(e.target.value)}
                    placeholder="Search questions by topic, keyword, or tag (e.g., 'overlap', 'pgvector', 'typo', 'RBAC', 'latency')..."
                    className={`w-full pl-9 pr-9 py-2.5 text-xs rounded-xl border focus:outline-none focus:ring-2 focus:ring-indigo-500 transition-colors ${
                      isDark ? 'bg-slate-950 border-slate-800 text-slate-100 placeholder-slate-500' : 'bg-slate-50 border-slate-300 text-slate-900 placeholder-slate-400'
                    }`}
                  />
                  {interviewSearch && (
                    <button
                      onClick={() => setInterviewSearch('')}
                      className="absolute right-3 top-2.5 text-xs text-slate-400 hover:text-slate-200">
                      ✕
                    </button>
                  )}
                </div>

                {/* Category Pills */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1 text-xs">
                  {[
                    { id: 'all', label: 'All Questions', count: INTERVIEW_QUESTIONS.length },
                    { id: 'architecture', label: 'Architecture & Guardrails', count: INTERVIEW_QUESTIONS.filter(q => q.category === 'architecture').length },
                    { id: 'chunking', label: 'Chunking & Ingestion', count: INTERVIEW_QUESTIONS.filter(q => q.category === 'chunking').length },
                    { id: 'retrieval', label: 'Retrieval & Search', count: INTERVIEW_QUESTIONS.filter(q => q.category === 'retrieval').length },
                    { id: 'scaling', label: 'Scale & Performance', count: INTERVIEW_QUESTIONS.filter(q => q.category === 'scaling').length },
                    { id: 'production', label: 'Production & DevOps', count: INTERVIEW_QUESTIONS.filter(q => q.category === 'production').length }
                  ].map((cat) => (
                    <button
                      key={cat.id}
                      onClick={() => setInterviewCategory(cat.id)}
                      className={`px-3 py-1 rounded-lg transition-all text-[11px] whitespace-nowrap flex items-center gap-1.5 border ${
                        interviewCategory === cat.id
                          ? 'bg-indigo-600 text-white font-semibold border-indigo-600 shadow-xs'
                          : isDark
                          ? 'bg-slate-950 hover:bg-slate-800 text-slate-300 border-slate-800'
                          : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-200'
                      }`}>
                      <span>{cat.label}</span>
                      <span className={`text-[10px] px-1 rounded ${interviewCategory === cat.id ? 'bg-indigo-700 text-white' : isDark ? 'bg-slate-800 text-slate-400' : 'bg-slate-200 text-slate-600'}`}>
                        {cat.count}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Questions List */}
              <div className="space-y-4">
                {INTERVIEW_QUESTIONS.filter((q) => {
                  const matchesCat = interviewCategory === 'all' || q.category === interviewCategory;
                  const query = interviewSearch.toLowerCase().trim();
                  if (!query) return matchesCat;
                  const matchesSearch =
                    q.question.toLowerCase().includes(query) ||
                    q.summary.toLowerCase().includes(query) ||
                    q.tags.some(t => t.toLowerCase().includes(query)) ||
                    q.answerBullets.some(b => b.title.toLowerCase().includes(query) || b.text.toLowerCase().includes(query));
                  return matchesCat && matchesSearch;
                }).map((q) => {
                  const isExpanded = expandedQuestionId === q.id || !interviewSearch;
                  return (
                    <div
                      key={q.id}
                      className={`p-4 rounded-xl border transition-all ${
                        isDark ? 'bg-slate-950/70 border-slate-800 hover:border-slate-700' : 'bg-slate-50 border-slate-200 hover:border-slate-300'
                      }`}>
                      {/* Top Header */}
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="px-2 py-0.5 rounded-md font-mono text-[10px] font-bold bg-indigo-600 text-white">
                            Q{q.number}
                          </span>
                          <span className={`px-2 py-0.5 rounded text-[10px] font-medium border ${
                            isDark ? 'bg-slate-900 border-slate-800 text-slate-300' : 'bg-white border-slate-200 text-slate-600'
                          }`}>
                            {q.categoryLabel}
                          </span>
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            onClick={() => {
                              setUserInput(q.question);
                              setActiveOption('chat');
                            }}
                            className={`text-[10px] px-2 py-0.5 rounded border transition-colors flex items-center gap-1 ${
                              isDark ? 'bg-indigo-950/50 hover:bg-indigo-900 text-indigo-300 border-indigo-800' : 'bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border-indigo-200'
                            }`}
                            title="Test this question in AI Chat">
                            <Send className="w-2.5 h-2.5" />
                            <span>Ask in AI Chat</span>
                          </button>

                          <button
                            onClick={() => setExpandedQuestionId(expandedQuestionId === q.id ? null : q.id)}
                            className="text-slate-400 hover:text-slate-200 p-1">
                            {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                      </div>

                      {/* Question Heading */}
                      <h4 className={`font-bold text-sm mb-1.5 ${isDark ? 'text-indigo-400' : 'text-indigo-600'}`}>
                        {q.question}
                      </h4>

                      {/* Executive Summary */}
                      <p className={`text-xs italic mb-3 ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                        &ldquo;{q.summary}&rdquo;
                      </p>

                      {/* Answer Breakdown */}
                      {isExpanded && (
                        <div className="space-y-2 border-t pt-3 mt-2 border-slate-800/40 text-xs">
                          {q.answerBullets.map((bullet, idx) => (
                            <div key={idx} className="flex items-start gap-2">
                              <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 mt-1.5 shrink-0" />
                              <div className={isDark ? 'text-slate-300' : 'text-slate-700'}>
                                <strong className={`font-semibold ${isDark ? 'text-slate-100' : 'text-slate-900'}`}>
                                  {bullet.title}:
                                </strong>{' '}
                                {bullet.text}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Tag Chips */}
                      <div className="flex items-center gap-1.5 mt-3 pt-2 border-t border-slate-800/30 flex-wrap">
                        <Tag className="w-3 h-3 text-slate-500 shrink-0" />
                        {q.tags.map((t, idx) => (
                          <span
                            key={idx}
                            onClick={() => setInterviewSearch(t)}
                            className={`text-[10px] font-mono px-1.5 py-0.5 rounded cursor-pointer transition-colors ${
                              isDark ? 'bg-slate-900 hover:bg-slate-800 text-slate-400' : 'bg-slate-200 hover:bg-slate-300 text-slate-600'
                            }`}>
                            #{t}
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })}

                {INTERVIEW_QUESTIONS.filter((q) => {
                  const matchesCat = interviewCategory === 'all' || q.category === interviewCategory;
                  const query = interviewSearch.toLowerCase().trim();
                  if (!query) return matchesCat;
                  return matchesCat && (
                    q.question.toLowerCase().includes(query) ||
                    q.summary.toLowerCase().includes(query) ||
                    q.tags.some(t => t.toLowerCase().includes(query))
                  );
                }).length === 0 && (
                  <div className={`p-8 text-center text-xs rounded-xl border ${isDark ? 'border-slate-800 text-slate-500' : 'border-slate-200 text-slate-400'}`}>
                    No interview questions match "{interviewSearch}". Try searching for keywords like "pgvector", "overlap", "typo", or "scaling".
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

      </main>

      {/* Code Modal */}
      {isAdmin && showCodeModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className={`border rounded-2xl max-w-4xl w-full h-[85vh] flex flex-col overflow-hidden shadow-2xl transition-colors ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
            <div className={`p-4 border-b flex justify-between items-center ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
              <div className="flex items-center gap-2">
                <Code className="w-4 h-4 text-indigo-500" />
                <h3 className="font-bold text-sm">rag_llm Codebase (Angular &amp; .NET)</h3>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={handleDownloadCodebaseZip}
                  className={`px-3 py-1 border rounded-lg text-xs flex items-center gap-1.5 transition-colors ${isDark ? 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700' : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300'}`}>
                  <Download className="w-3.5 h-3.5" />
                  <span>Download ZIP</span>
                </button>
                <button
                  onClick={() => setShowCodeModal(false)}
                  className={`p-1 rounded-lg ${isDark ? 'text-slate-400 hover:text-white' : 'text-slate-500 hover:text-slate-900'}`}>
                  ✕
                </button>
              </div>
            </div>

            <div className="flex-1 grid grid-cols-12 overflow-hidden">
              {/* File Tree */}
              <div className={`col-span-4 border-r p-3 overflow-y-auto font-mono text-xs space-y-1 ${isDark ? 'border-slate-800' : 'border-slate-200 bg-slate-50'}`}>
                {codeFiles.map((file, i) => (
                  <div
                    key={i}
                    onClick={() => !file.isDir && setSelectedFile(file)}
                    className={`flex items-center gap-1.5 px-2 py-1 rounded cursor-pointer ${
                      file.isDir
                        ? isDark ? 'text-slate-500 font-bold' : 'text-slate-400 font-bold'
                        : selectedFile?.path === file.path
                        ? 'bg-indigo-600 text-white font-medium'
                        : isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-slate-700 hover:bg-slate-200'
                    }`}>
                    {file.isDir ? (
                      <Folder className="w-3 h-3 text-amber-500 shrink-0" />
                    ) : (
                      <FileCode className="w-3 h-3 text-indigo-500 shrink-0" />
                    )}
                    <span className="truncate text-[11px]">{file.path}</span>
                  </div>
                ))}
              </div>

              {/* Code Preview */}
              <div className={`col-span-8 flex flex-col overflow-hidden ${isDark ? 'bg-slate-950' : 'bg-slate-900 text-slate-100'}`}>
                {selectedFile ? (
                  <>
                    <div className="p-2 border-b border-slate-800 flex justify-between items-center text-xs font-mono text-slate-400">
                      <span>{selectedFile.path}</span>
                      <button
                        onClick={() => copyCode(selectedFile.content || '')}
                        className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 hover:text-white flex items-center gap-1">
                        {copiedCode ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                    <pre className="flex-1 p-3 overflow-auto font-mono text-[11px] text-slate-200 leading-relaxed">
                      <code>{selectedFile.content}</code>
                    </pre>
                  </>
                ) : (
                  <div className="flex-1 flex items-center justify-center text-xs text-slate-500">
                    Select a file to inspect.
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* GitHub Global Store Configuration Modal */}
      {isAdmin && showGithubModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className={`w-full max-w-lg rounded-2xl border p-6 shadow-2xl flex flex-col gap-4 ${isDark ? 'bg-slate-900 border-slate-800 text-white' : 'bg-white border-slate-200 text-slate-900'}`}>
            <div className="flex items-center justify-between pb-3 border-b border-slate-800/20">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-sky-600/15 text-sky-400 flex items-center justify-center">
                  <Globe className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm">Global GitHub Chunk Store Settings</h3>
                  <p className="text-xs text-slate-400">Persist chunked uploads on GitHub so all users &amp; devices access them</p>
                </div>
              </div>
              <button
                onClick={() => setShowGithubModal(false)}
                className="text-slate-400 hover:text-slate-200 text-sm font-semibold p-1">
                ✕
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="font-semibold block mb-1 text-slate-300">GitHub Owner</label>
                <input
                  type="text"
                  value={ghDraft.owner}
                  onChange={(e) => setGhDraft({ ...ghDraft, owner: e.target.value })}
                  placeholder="dpxtd-ai"
                  className={`w-full px-3 py-2 text-xs font-mono rounded-xl border focus:outline-none focus:ring-2 focus:ring-sky-500 ${isDark ? 'bg-slate-950 border-slate-800 text-white' : 'bg-slate-50 border-slate-300 text-slate-900'}`}
                />
              </div>
              <div>
                <label className="font-semibold block mb-1 text-slate-300">Repository</label>
                <input
                  type="text"
                  value={ghDraft.repo}
                  onChange={(e) => setGhDraft({ ...ghDraft, repo: e.target.value })}
                  placeholder="genie_ai"
                  className={`w-full px-3 py-2 text-xs font-mono rounded-xl border focus:outline-none focus:ring-2 focus:ring-sky-500 ${isDark ? 'bg-slate-950 border-slate-800 text-white' : 'bg-slate-50 border-slate-300 text-slate-900'}`}
                />
              </div>
              <div>
                <label className="font-semibold block mb-1 text-slate-300">Branch</label>
                <input
                  type="text"
                  value={ghDraft.branch}
                  onChange={(e) => setGhDraft({ ...ghDraft, branch: e.target.value })}
                  placeholder="main"
                  className={`w-full px-3 py-2 text-xs font-mono rounded-xl border focus:outline-none focus:ring-2 focus:ring-sky-500 ${isDark ? 'bg-slate-950 border-slate-800 text-white' : 'bg-slate-50 border-slate-300 text-slate-900'}`}
                />
              </div>
              <div>
                <label className="font-semibold block mb-1 text-slate-300">Global Chunk File Path</label>
                <input
                  type="text"
                  value={ghDraft.filePath}
                  onChange={(e) => setGhDraft({ ...ghDraft, filePath: e.target.value })}
                  placeholder="public/global_vector_store.json"
                  className={`w-full px-3 py-2 text-xs font-mono rounded-xl border focus:outline-none focus:ring-2 focus:ring-sky-500 ${isDark ? 'bg-slate-950 border-slate-800 text-white' : 'bg-slate-50 border-slate-300 text-slate-900'}`}
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-slate-300 block">
                  Backend Server URL <span className="font-normal text-slate-400">(Optional — live Node/Cloud Run server URL only, NOT a github.com repo link)</span>
                </label>
                {ghDraft.backendUrl && (
                  <button
                    type="button"
                    onClick={() => setGhDraft({ ...ghDraft, backendUrl: '' })}
                    className="text-[11px] text-rose-400 hover:text-rose-300 shrink-0">
                    Clear
                  </button>
                )}
              </div>
              <input
                type="url"
                placeholder="https://your-live-server.run.app (leave blank on the hosted app)"
                value={ghDraft.backendUrl || ''}
                onChange={(e) => setGhDraft({ ...ghDraft, backendUrl: e.target.value })}
                className={`w-full px-3 py-2 text-xs font-mono rounded-xl border focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                  isDark ? 'bg-slate-950 border-slate-800 text-white' : 'bg-slate-50 border-slate-300 text-slate-900'
                }`}
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  {serverGithubConfigured
                    ? 'Server GITHUB_TOKEN is active and shared across all sessions.'
                    : 'Server GitHub token is managed via backend environment secrets (never prompted in browser).'}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    onClick={async () => {
                      const backendErr = validateBackendUrl(ghDraft.backendUrl);
                      if (backendErr) {
                        setGithubTestResult({
                          ok: false,
                          canPush: false,
                          message: backendErr
                        });
                        return;
                      }
                      setTestingGithub(true);
                      setGithubTestResult(null);
                      try {
                        const apiRes = await fetch(buildApiUrl('/api/github/test', ghDraft), {
                          method: 'POST',
                          headers: getAdminHeaders({ 'Content-Type': 'application/json' }),
                          body: JSON.stringify({
                            owner: ghDraft.owner,
                            repo: ghDraft.repo,
                            branch: ghDraft.branch,
                            filePath: ghDraft.filePath
                          })
                        });
                        if (apiRes.ok) {
                          const data = await apiRes.json();
                          setGithubTestResult(data);
                          setTestingGithub(false);
                          return;
                        }
                      } catch {
                        // Static hosting fallback
                      }
                      const res = await testGithubConnection({ ...ghDraft, token: '' });
                      setGithubTestResult(res);
                      setTestingGithub(false);
                    }}
                    disabled={testingGithub}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-slate-800 hover:bg-slate-700 text-sky-300 border border-sky-500/30 disabled:opacity-50">
                    {testingGithub ? 'Testing...' : 'Test Repo'}
                  </button>
                </div>
              </div>

              {githubTestResult && (
                <div className={`p-3 rounded-xl border text-xs ${
                  githubTestResult.ok
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                }`}>
                  {githubTestResult.message}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800/20">
              <button
                onClick={() => setShowGithubModal(false)}
                className={`px-3 py-1.5 rounded-xl text-xs font-medium ${isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
                Cancel
              </button>
              <button
                onClick={async () => {
                  const backendErr = validateBackendUrl(ghDraft.backendUrl);
                  if (backendErr) {
                    setGithubTestResult({
                      ok: false,
                      canPush: false,
                      message: backendErr
                    });
                    return;
                  }
                  const normalized = saveGithubSyncConfig(ghDraft);
                  setGithubConfig(normalized);
                  setShowGithubModal(false);
                  const pendingDocsBeforeSync = documents.filter(d => d.syncedToGithub === false);
                  const remoteInfo = await fetchDocuments(normalized);
                  if (pendingDocsBeforeSync.length > 0 && (normalized.token || normalized.backendUrl || remoteInfo.serverGithubConfigured)) {
                    await handlePushAllToGithub(
                      normalized,
                      remoteInfo.serverGithubConfigured,
                      remoteInfo.docs,
                      remoteInfo.chunks
                    );
                  }
                }}
                className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-sky-600 text-white hover:bg-sky-500 shadow-md shadow-sky-600/20">
                Save &amp; Sync
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Force Delete Confirmation Modal (Prevents Accidental Data Loss) */}
      {isAdmin && forceDeleteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-xs">
          <div className={`w-full max-w-md rounded-2xl border p-6 shadow-2xl flex flex-col gap-4 ${isDark ? 'bg-slate-900 border-rose-900/60 text-white' : 'bg-white border-rose-200 text-slate-900'}`}>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-500/15 text-rose-400 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-bold text-sm">
                  {forceDeleteModal.mode === 'all' ? 'Force Delete All Global Vector Data?' : 'Force Delete Uploaded File?'}
                </h3>
                <p className="text-xs text-slate-400">
                  Uploaded chunk data is kept permanently until you force-delete it.
                </p>
              </div>
            </div>

            <div className={`p-3 rounded-xl border text-xs space-y-1.5 ${isDark ? 'bg-rose-950/30 border-rose-900/50 text-rose-200' : 'bg-rose-50 border-rose-200 text-rose-800'}`}>
              {forceDeleteModal.mode === 'single' ? (
                <>
                  <p>
                    You are about to permanently remove <strong>{forceDeleteModal.doc.fileName}</strong> ({forceDeleteModal.doc.chunksCount} chunks).
                  </p>
                  <p className="opacity-85">
                    {(githubConfig.token || serverGithubConfigured) && forceDeleteModal.doc.syncedToGithub !== false
                      ? `This will commit the deletion to GitHub (${githubConfig.owner}/${githubConfig.repo}/${githubConfig.filePath}) and remove it for all users on all devices.`
                      : forceDeleteModal.doc.syncedToGithub
                      ? 'Note: No GitHub write token is configured in this browser, so this only removes your local copy unless you configure GitHub Sync.'
                      : 'This pending local document and its chunks will be permanently removed.'}
                  </p>
                </>
              ) : (
                <>
                  <p>
                    This will permanently delete all <strong>{documents.length} document(s)</strong> and <strong>{clientChunks.length} chunks</strong>.
                  </p>
                  <p className="font-semibold">Type <code className="px-1.5 py-0.5 rounded bg-rose-900/50 text-white">FORCE DELETE ALL</code> below to confirm:</p>
                  <input
                    type="text"
                    value={forceDeleteConfirmText}
                    onChange={(e) => setForceDeleteConfirmText(e.target.value)}
                    placeholder="FORCE DELETE ALL"
                    className={`w-full mt-1 px-3 py-2 text-xs font-mono rounded-lg border focus:outline-none focus:ring-2 focus:ring-rose-500 ${isDark ? 'bg-slate-950 border-rose-800 text-white' : 'bg-white border-rose-300 text-slate-900'}`}
                  />
                </>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setForceDeleteModal(null);
                  setForceDeleteConfirmText('');
                }}
                disabled={isForceDeleting}
                className={`px-3 py-1.5 rounded-xl text-xs font-medium ${isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
                Keep File
              </button>
              <button
                onClick={executeForceDelete}
                disabled={isForceDeleting || (forceDeleteModal.mode === 'all' && forceDeleteConfirmText.trim() !== 'FORCE DELETE ALL')}
                className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-50 shadow-md shadow-rose-600/20">
                {isForceDeleting ? 'Force Deleting...' : 'Force Delete Permanently'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Admin Login Modal */}
      {showLoginModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs">
          <form
            onSubmit={handleAdminLogin}
            className={`w-full max-w-sm rounded-2xl border p-6 shadow-2xl flex flex-col gap-4 ${isDark ? 'bg-slate-900 border-slate-800 text-white' : 'bg-white border-slate-200 text-slate-900'}`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-rose-500/15 text-rose-500 flex items-center justify-center">
                  <Lock className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="font-bold text-sm">Admin Login</h3>
                  <p className={`text-[11px] ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                    Sign in to access Upload, GitHub Sync &amp; Code Explorer
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowLoginModal(false);
                  setLoginError(null);
                }}
                className={`p-1 rounded-lg text-xs ${isDark ? 'text-slate-400 hover:text-white' : 'text-slate-500 hover:text-slate-900'}`}>
                ✕
              </button>
            </div>

            <div className="space-y-3">
              <button
                type="button"
                onClick={handleFirebaseGoogleLogin}
                disabled={isLoggingIn}
                className="w-full py-2.5 px-3 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white flex items-center justify-center gap-2 shadow-md shadow-indigo-600/20 disabled:opacity-50 transition-colors">
                <Database className="w-3.5 h-3.5" />
                <span>Sign in with Google (Firebase Admin)</span>
              </button>

              <div className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-slate-500">
                <div className="flex-1 h-px bg-slate-800/50" />
                <span>or admin credentials</span>
                <div className="flex-1 h-px bg-slate-800/50" />
              </div>

              <div>
                <label className={`block text-[11px] font-medium mb-1 ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                  Username
                </label>
                <div className="relative">
                  <User className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={loginUsername}
                    onChange={(e) => setLoginUsername(e.target.value)}
                    placeholder="admin"
                    autoComplete="username"
                    autoFocus
                    className={`w-full pl-9 pr-3 py-2 text-xs rounded-xl border focus:outline-none focus:ring-2 focus:ring-rose-500 ${isDark ? 'bg-slate-950 border-slate-800 text-white placeholder-slate-500' : 'bg-slate-50 border-slate-200 text-slate-900 placeholder-slate-400'}`}
                  />
                </div>
              </div>

              <div>
                <label className={`block text-[11px] font-medium mb-1 ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                  Password
                </label>
                <div className="relative">
                  <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Enter admin password"
                    autoComplete="current-password"
                    className={`w-full pl-9 pr-3 py-2 text-xs rounded-xl border focus:outline-none focus:ring-2 focus:ring-rose-500 ${isDark ? 'bg-slate-950 border-slate-800 text-white placeholder-slate-500' : 'bg-slate-50 border-slate-200 text-slate-900 placeholder-slate-400'}`}
                  />
                </div>
              </div>

              {loginError && (
                <div className="p-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-400 text-xs flex items-center gap-2">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{loginError}</span>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800/20">
              <button
                type="button"
                onClick={() => {
                  setShowLoginModal(false);
                  setLoginError(null);
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-medium ${isDark ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}>
                Cancel
              </button>
              <button
                type="submit"
                disabled={isLoggingIn}
                className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white flex items-center gap-1.5 shadow-md shadow-rose-600/25 disabled:opacity-50">
                <LogIn className="w-3.5 h-3.5" />
                <span>{isLoggingIn ? 'Signing in...' : 'Sign In'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
