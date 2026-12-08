import { db, storage, auth } from '../firebase/config';
import {
    collection,
    doc,
    getDoc,
    getDocs,
    addDoc,
    updateDoc,
    deleteDoc,
    query,
    orderBy,
    where,
    serverTimestamp,
    limit,
    startAfter,
    QueryDocumentSnapshot,
    DocumentData
} from 'firebase/firestore';
import { deleteStorageFile } from './storageService';
import { logSystemAction } from './auditService';

export interface BlogPost {
    id: string;
    category: string;
    date: string;
    readTime: string;
    title: string;
    excerpt: string;
    content: string;
    imageUrl?: string;
    slug?: string;
    timestamp?: any;
    isPinned?: boolean;
    isPrivate?: boolean;
}

export interface PaginatedBlogResult {
    posts: BlogPost[];
    lastDoc: QueryDocumentSnapshot<DocumentData> | null;
    hasMore: boolean;
}

export const DEFAULT_BLOG_PAGE_SIZE = 10;

export const generateBlogSlug = (title: string): string => {
    return (title || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
};

const isAuthenticatedUser = (): boolean => !!auth?.currentUser && !auth.currentUser.isAnonymous;

const mapBlogPostDoc = (docSnap: QueryDocumentSnapshot<DocumentData> | { id: string; data: () => DocumentData }): BlogPost => {
    const data = docSnap.data();
    return {
        id: docSnap.id,
        category: data.category,
        date: data.date,
        readTime: data.readTime,
        title: data.title,
        excerpt: data.excerpt || '',
        content: data.content || '',
        imageUrl: data.imageUrl,
        slug: data.slug,
        timestamp: data.timestamp,
        isPinned: data.isPinned || false,
        isPrivate: data.isPrivate === true
    };
};

export const sortBlogPosts = (posts: BlogPost[]): BlogPost[] => {
    return [...posts].sort((a, b) => {
        if (Boolean(a.isPinned) !== Boolean(b.isPinned)) return a.isPinned ? -1 : 1;
        const timeA = a.timestamp?.toMillis
            ? a.timestamp.toMillis()
            : (a.timestamp?.seconds ? a.timestamp.seconds * 1000 : new Date(a.date).getTime() || 0);
        const timeB = b.timestamp?.toMillis
            ? b.timestamp.toMillis()
            : (b.timestamp?.seconds ? b.timestamp.seconds * 1000 : new Date(b.date).getTime() || 0);
        return timeB - timeA;
    });
};

const backfillLegacyPrivacyFlag = (docs: QueryDocumentSnapshot<DocumentData>[], isAuth: boolean): void => {
    if (!isAuth || docs.length === 0) return;
    docs.forEach((docSnap) => {
        if (docSnap.data().isPrivate === undefined) {
            updateDoc(docSnap.ref, { isPrivate: false }).catch(() => { });
        }
    });
};

const fetchBlogSnapshot = async (
    maxCount: number,
    cursor?: QueryDocumentSnapshot<DocumentData> | null
) => {
    const blogCol = collection(db, 'blog_posts');
    const isAuth = isAuthenticatedUser();
    const constraints: any[] = [];

    if (!isAuth) {
        // Public unauthenticated visitors only fetch public posts (UDF-AUD-48, UDF-AUD-346)
        constraints.push(where('isPrivate', '==', false));
    }
    constraints.push(orderBy('timestamp', 'desc'));
    if (cursor) {
        constraints.push(startAfter(cursor));
    }
    constraints.push(limit(maxCount));

    try {
        const snap = await getDocs(query(blogCol, ...constraints));
        backfillLegacyPrivacyFlag(snap.docs, isAuth);
        return { docs: snap.docs, usedFallback: false };
    } catch (queryErr) {
        // Fallback for initial public load if composite index is still building
        if (!isAuth && !cursor) {
            const fallbackQ = query(blogCol, where('isPrivate', '==', false), limit(100));
            const snap = await getDocs(fallbackQ);
            return { docs: snap.docs, usedFallback: true };
        }
        throw queryErr;
    }
};

export const getBlogPostsPage = async (options?: {
    pageSize?: number;
    lastDoc?: QueryDocumentSnapshot<DocumentData> | null;
}): Promise<PaginatedBlogResult> => {
    const pageSize = Math.max(1, options?.pageSize ?? DEFAULT_BLOG_PAGE_SIZE);
    const cursor = options?.lastDoc ?? null;

    try {
        const { docs, usedFallback } = await fetchBlogSnapshot(pageSize + 1, cursor);
        if (usedFallback) {
            return {
                posts: sortBlogPosts(docs.map(mapBlogPostDoc)),
                lastDoc: null,
                hasMore: false
            };
        }

        const hasMore = docs.length > pageSize;
        const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;
        return {
            posts: sortBlogPosts(pageDocs.map(mapBlogPostDoc)),
            lastDoc: pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null,
            hasMore
        };
    } catch (err) {
        console.error('Error fetching paginated blog posts:', err);
        return { posts: [], lastDoc: null, hasMore: false };
    }
};

export const getBlogPostByIdOrSlug = async (
    idOrSlug: string
): Promise<{ post: BlogPost | null; accessDenied?: boolean }> => {
    const cleanTarget = (idOrSlug || '').trim();
    if (!cleanTarget) return { post: null };

    const isAuth = isAuthenticatedUser();
    try {
        const directSnap = await getDoc(doc(db, 'blog_posts', cleanTarget));
        if (directSnap.exists()) {
            const post = mapBlogPostDoc(directSnap);
            return {
                post,
                accessDenied: Boolean(post.isPrivate && !isAuth)
            };
        }
    } catch (err: any) {
        if (err?.code === 'permission-denied') {
            return { post: null, accessDenied: true };
        }
    }

    try {
        let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
        for (let page = 0; page < 5; page++) {
            const { docs, usedFallback } = await fetchBlogSnapshot(100, cursor);
            const match = docs.find((d) => {
                const data = d.data();
                return d.id === cleanTarget || data.slug === cleanTarget || generateBlogSlug(data.title) === cleanTarget;
            });
            if (match) {
                return { post: mapBlogPostDoc(match) };
            }
            if (usedFallback || docs.length < 100) break;
            cursor = docs[docs.length - 1];
        }
        return { post: null };
    } catch (err) {
        console.error('Error resolving blog post by slug:', err);
        return { post: null };
    }
};

export const getBlogPosts = async (): Promise<BlogPost[]> => {
    try {
        const { docs } = await fetchBlogSnapshot(100);
        return sortBlogPosts(docs.map(mapBlogPostDoc));
    } catch (err) {
        console.error('Error fetching blog posts:', err);
        return [];
    }
};

export const createBlogPost = async (post: Omit<BlogPost, 'id' | 'timestamp'>): Promise<string> => {
    const blogCol = collection(db, 'blog_posts');
    const docRef = await addDoc(blogCol, {
        ...post,
        isPrivate: post.isPrivate === true,
        timestamp: serverTimestamp(),
    } as any);
    await logSystemAction('CREATE', 'SYSTEM', `Published new blog post: "${post.title}" (${post.category})`);
    return docRef.id;
};

export const updateBlogPost = async (id: string, updates: Partial<Omit<BlogPost, 'id' | 'timestamp'>>): Promise<void> => {
    const docRef = doc(db, 'blog_posts', id);
    await updateDoc(docRef, {
        ...updates,
        updatedAt: serverTimestamp(),
    } as any);
    await logSystemAction('UPDATE', 'SYSTEM', `Updated blog post ${id}${updates.title ? ` ("${updates.title}")` : ''}`);
};

export const deleteBlogPost = async (id: string, imageUrl?: string): Promise<void> => {
    if (imageUrl && !imageUrl.startsWith('http://') && (!imageUrl.startsWith('https://') || imageUrl.includes('firebasestorage'))) {
        try {
            await deleteStorageFile(imageUrl);
        } catch (err) {
            console.warn('Could not delete storage image for blog post:', err);
        }
    }
    const docRef = doc(db, 'blog_posts', id);
    await deleteDoc(docRef);
    await logSystemAction('DELETE', 'SYSTEM', `Deleted blog post ${id}`);
};
