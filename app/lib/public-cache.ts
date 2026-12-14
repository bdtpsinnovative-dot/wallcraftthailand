import { unstable_cache } from 'next/cache';
import { createClient } from '@supabase/supabase-js';
import { supabase } from '@/app/lib/supabase';
import { getProductViewCounts } from '@/app/lib/product-views';

// 1 year in seconds (365 days)
export const ONE_YEAR_SECONDS = 31536000;

export const CACHE_TAGS = {
  PRODUCTS: 'wallcraft-products',
  COLLECTIONS: 'wallcraft-collections',
  INSPIRATION: 'wallcraft-inspiration',
  SITEMAP: 'wallcraft-sitemap',
  MASTER_DATA: 'wallcraft-master-data',
  CHECK_UPDATE: 'wallcraft-check-update',
  COMPANIES: 'wallcraft-companies',
  PROJECTS: 'wallcraft-projects',
  POOL_PROJECTS: 'wallcraft-pool-projects',
  VISIT_PLANS: 'wallcraft-visit-plans',
} as const;

export const CLOUDFLARE_PUBLIC_API_HEADERS: Record<string, string> = {
  'Cache-Control': 'public, max-age=0, s-maxage=31536000, stale-while-revalidate=86400',
  'Cloudflare-CDN-Cache-Control': 'public, max-age=31536000, stale-while-revalidate=86400',
};

export const CLOUDFLARE_MOBILE_PRODUCTS_HEADERS: Record<string, string> = {
  'Cache-Control': 'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
  'Cloudflare-CDN-Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
};

export function productCacheTag(productId: string | number): string {
  return `wallcraft-product:${String(productId)}`;
}

export function collectionCacheTag(collectionName: string): string {
  return `wallcraft-collection:${collectionName.trim().toLowerCase()}`;
}

function getServiceSupabase() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return null;
  return createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export async function getCachedCollectionProducts(collectionName: string) {
  const normalized = collectionName.trim().toLowerCase();
  const cachedFn = unstable_cache(
    async () => {
      if (!supabase) {
        return { products: null, error: 'Supabase is not configured.' };
      }

      const { data, error } = await supabase
        .from('products')
        .select(`
          *,
          product_variants (
            id, sku, color, film, pattern, variant_image, description
          )
        `)
        .ilike('collection', `%${collectionName}%`)
        .order('id', { ascending: true });

      return {
        products: data,
        error: error?.message ?? null,
      };
    },
    ['public-collection-products-v2', normalized],
    {
      revalidate: ONE_YEAR_SECONDS,
      tags: [
        CACHE_TAGS.PRODUCTS,
        CACHE_TAGS.COLLECTIONS,
        collectionCacheTag(normalized),
      ],
    }
  );

  const res = await cachedFn();
  if (res.products && res.products.length > 0) {
    const views = await getProductViewCounts();
    const sorted = [...res.products].sort((a: any, b: any) => {
      const viewsA = views[a.id] || 0;
      const viewsB = views[b.id] || 0;
      if (viewsB !== viewsA) return viewsB - viewsA;
      return b.id - a.id;
    });
    return { ...res, products: sorted };
  }

  return res;
}

export async function getCachedProduct(productId: string) {
  const cachedFn = unstable_cache(
    async () => {
      if (!supabase) {
        return { product: null, error: 'Supabase is not configured.' };
      }

      const { data, error } = await supabase
        .from('products')
        .select('*, product_variants (*)')
        .eq('id', productId)
        .single();

      return {
        product: data,
        error: error?.message ?? null,
      };
    },
    ['public-product-detail-v2', String(productId)],
    {
      revalidate: ONE_YEAR_SECONDS,
      tags: [CACHE_TAGS.PRODUCTS, productCacheTag(productId)],
    }
  );

  return cachedFn();
}

export const getCachedInspirationProducts = unstable_cache(
  async () => {
    if (!supabase) {
      return [];
    }

    const { data, error } = await supabase
      .from('products')
      .select('id, name, collection, image_url')
      .not('image_url', 'is', null);

    if (error || !data) {
      return [];
    }

    return data.filter(
      (p: { image_url?: string | null }) =>
        typeof p.image_url === 'string' && p.image_url.startsWith('http')
    );
  },
  ['public-inspiration-products-v2'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.PRODUCTS, CACHE_TAGS.INSPIRATION],
  }
);

export const getCachedSitemapProducts = unstable_cache(
  async () => {
    if (!supabase) {
      return [];
    }

    const { data, error } = await supabase
      .from('products')
      .select('id, collection');

    if (error || !data) {
      return [];
    }

    return data;
  },
  ['public-sitemap-products-v2'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.PRODUCTS, CACHE_TAGS.SITEMAP],
  }
);

// ============================================================
// Mobile App Shared / Public Read-Only API Caches (1 Year)
// ============================================================

export interface MobileProductsQuery {
  keyword: string;
  page: number;
  limit: number;
  collection: string;
  collectionsGroup: string;
}

// 🌟 อัลกอริทึมจัดลำดับสินค้า: จัดกลุ่มสินค้าไฮไลท์ และแยกอุปกรณ์เสริมออกจากหน้าแรก
const TIER_1_COLLECTIONS = new Set([
  'tarra stone', 'panorama', 'strength rock', 'geo form', 'geoform',
  'urban form', 'nature grain', 'rust', 'finesse', 'wood', 'metalic',
  'metallic', 'fabric', 'leather', 'velvet', 'signature', 'stone',
  'semi outdoor', 'decor panel', 'solid panel', 'hollow core', 'hollow core panel'
]);

const ACCESSORY_COLLECTIONS = new Set([
  'accessories', 'profile', 'pvc profile', 'aluminium & led'
]);

function getProductBaseScore(collection: string, minPrice: number): number {
  const col = (collection || '').toLowerCase().trim();
  // สินค้า ฿0 หรือกลุ่ม Accessories อยู่ท้ายสุด
  if (minPrice <= 0 || ACCESSORY_COLLECTIONS.has(col)) {
    return 0;
  }
  // สินค้าหลัก / คอลเลกชัน Flagship ได้คะแนนตั้งต้น 1,000 คะแนน
  if (TIER_1_COLLECTIONS.has(col)) {
    return 1000;
  }
  return 500;
}

// แคชสินค้าทั้งหมดจาก Supabase (ไม่ดึง embedding vector เพื่อความเร็วสูง < 800ms)
const getAllMobileProducts = unstable_cache(
  async () => {
    const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error('Server Config Error: Missing Supabase Env Variables');
    }

    const selectQuery = 'id,name,collection,image_url,created_at,product_variants(id,sku,color,film,pattern,price,thickness_mm,width_mm,length_mm,variant_image,description)';
    const url = `${supabaseUrl}/rest/v1/products?select=${encodeURIComponent(selectQuery)}`;

    const response = await fetch(url, {
      headers: {
        apikey: supabaseServiceKey,
        Authorization: `Bearer ${supabaseServiceKey}`,
        'Content-Type': 'application/json',
      },
      cache: 'no-store',
    });

    if (!response.ok) {
      throw new Error(`Supabase Error: ${response.status}`);
    }

    const rawData = await response.json();

    return rawData.map((item: any) => {
      const variants = item.product_variants || [];
      let minPrice = 0;
      let maxPrice = 0;

      if (variants.length > 0) {
        const prices = variants.map((v: any) => Number(v.price || 0));
        minPrice = Math.min(...prices);
        maxPrice = Math.max(...prices);
      }

      const imageUrl =
        item.image_url || (variants.length > 0 ? variants[0].variant_image : '');

      return {
        id: item.id,
        name: item.name || 'ไม่มีชื่อสินค้า',
        collection: item.collection || '',
        image: imageUrl,
        minPrice,
        maxPrice,
        variants,
      };
    });
  },
  ['all-mobile-products-v3'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.PRODUCTS, CACHE_TAGS.COLLECTIONS],
  }
);

export async function getCachedMobileProducts(params: MobileProductsQuery) {
  const allProducts = await getAllMobileProducts();
  const views = await getProductViewCounts();

  let filtered = allProducts;

  // กรองตามคำค้นหา (Keyword): ค้นหาทั้งชื่อสินค้า, คอลเลกชัน, และ SKU/สี/ลาย/ฟิล์มใน variants
  // แบบไม่สนเว้นวรรค-ขีด + รองรับหลายคำ + พิมพ์ผิดเล็กน้อย
  const rawKw = params.keyword.trim().toLowerCase();
  const matchScores = new Map<number, number>();
  if (rawKw) {
    const compactKw = normalizeSearchText(rawKw);
    const tokens = rawKw.split(/\s+/).filter(Boolean);
    const compactTokens = tokens.map(normalizeSearchText).filter(Boolean);

    filtered = filtered.filter((p: any) => {
      const nameLower = String(p.name || '').toLowerCase();
      const colLower = String(p.collection || '').toLowerCase();
      const variants: any[] = Array.isArray(p.variants) ? p.variants : [];
      const variantTexts = variants.map((v) =>
        [v.sku, v.color, v.pattern, v.film].filter(Boolean).join(' ').toLowerCase()
      );
      const combinedLower = [nameLower, colLower, ...variantTexts].join(' ');
      const nameCompact = normalizeSearchText(nameLower);
      const colCompact = normalizeSearchText(colLower);
      const combinedCompact = normalizeSearchText(combinedLower);

      let score = 0;

      if (nameCompact === compactKw || colCompact === compactKw) {
        score = 1000;
      } else if (
        variants.some((v) => normalizeSearchText(String(v.sku || '')) === compactKw)
      ) {
        score = 950;
      } else if (
        nameLower.startsWith(rawKw) ||
        colLower.startsWith(rawKw) ||
        (compactKw.length >= 2 &&
          (nameCompact.startsWith(compactKw) || colCompact.startsWith(compactKw)))
      ) {
        score = 600;
      } else if (
        combinedLower.includes(rawKw) ||
        (compactKw.length >= 2 && combinedCompact.includes(compactKw))
      ) {
        score = 400;
      } else if (
        compactTokens.length > 1 &&
        compactTokens.every(
          (t) => combinedCompact.includes(t) || combinedLower.includes(t)
        )
      ) {
        score = 260;
      } else if (compactKw.length >= 3) {
        const bestSim = Math.max(
          diceSimilarity(compactKw, nameCompact),
          diceSimilarity(compactKw, colCompact),
          ...variants.map((v) =>
            diceSimilarity(compactKw, normalizeSearchText(String(v.sku || '')))
          )
        );
        if (bestSim >= 0.45) {
          score = Math.round(bestSim * 180);
        }
      }

      if (score > 0) {
        matchScores.set(p.id, score);
        return true;
      }
      return false;
    });
  }

  // กรองตามหมวดหมู่ (Collection)
  if (params.collection) {
    const targetCol = params.collection.trim().toLowerCase();
    filtered = filtered.filter(
      (p: any) => p.collection && p.collection.trim().toLowerCase() === targetCol
    );
  } else if (params.collectionsGroup) {
    const group = new Set(
      params.collectionsGroup.split(',').map((c) => c.trim().toLowerCase())
    );
    filtered = filtered.filter(
      (p: any) => p.collection && group.has(p.collection.trim().toLowerCase())
    );
  }

  // 🌟 เรียงลำดับตามความตรงคำค้นหา + ความนิยม (Algorithm: คะแนนพื้นฐาน + ยอดกดดูบ่อย * 50)
  filtered = [...filtered].sort((a: any, b: any) => {
    if (rawKw) {
      const matchDiff = (matchScores.get(b.id) || 0) - (matchScores.get(a.id) || 0);
      if (matchDiff !== 0) return matchDiff;
    }

    const viewsA = views[a.id] || 0;
    const viewsB = views[b.id] || 0;
    const scoreA = getProductBaseScore(a.collection, a.minPrice) + viewsA * 50;
    const scoreB = getProductBaseScore(b.collection, b.minPrice) + viewsB * 50;

    // 1. เรียงตามคะแนนรวม (ยอดดู + ความสำคัญของกลุ่มสินค้า)
    if (scoreB !== scoreA) {
      return scoreB - scoreA;
    }
    // 2. เรียงตามยอดเข้าชมสินค้าโดยตรง
    if (viewsB !== viewsA) {
      return viewsB - viewsA;
    }
    // 3. สินค้าที่มีราคาแสดงก่อนสินค้าราคา 0
    if ((b.minPrice > 0 ? 1 : 0) !== (a.minPrice > 0 ? 1 : 0)) {
      return (b.minPrice > 0 ? 1 : 0) - (a.minPrice > 0 ? 1 : 0);
    }
    // 4. สินค้าใหม่มาก่อน (ID ล่าสุด)
    return b.id - a.id;
  });

  // แบ่งหน้า (Pagination)
  const offset = (params.page - 1) * params.limit;
  return filtered.slice(offset, offset + params.limit);
}

export const getCachedMobileCollections = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) throw new Error('Missing Supabase config');

    const { data, error } = await client.rpc('get_unique_collections');
    if (error) throw error;

    return (data || []).map((item: any) => item.collection_name);
  },
  ['mobile-api-collections-v1'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.PRODUCTS, CACHE_TAGS.COLLECTIONS],
  }
);

export const getCachedCategories = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) throw new Error('Missing Supabase config');

    const { data, error } = await client
      .from('product_categories')
      .select('id, name')
      .order('name', { ascending: true });

    if (error) throw error;
    return data || [];
  },
  ['mobile-api-categories-v1'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.MASTER_DATA],
  }
);

export const getCachedProjectTypes = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) throw new Error('Missing Supabase config');

    const { data, error } = await client
      .from('project_types')
      .select('*')
      .order('name', { ascending: true });

    if (error) throw error;
    return data || [];
  },
  ['mobile-api-project-types-v1'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.MASTER_DATA],
  }
);

export const getCachedCustomerTypes = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) throw new Error('Missing Supabase config');

    const { data, error } = await client
      .from('customer_types')
      .select('id, name')
      .order('name', { ascending: true });

    if (error) throw error;
    return data || [];
  },
  ['mobile-api-customer-types-v1'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.MASTER_DATA],
  }
);

export type AppMenuKey =
  | 'lead_checkin'
  | 'price_check'
  | 'stock_management'
  | 'pi_records'
  | 'pool_project'
  | 'tracking'
  | 'ai_expert'
  | 'ai_search'
  | 'price_check_ai_search';

export type AppMenuVisibility = Record<AppMenuKey, boolean>;

export const DEFAULT_APP_MENU_VISIBILITY: AppMenuVisibility = {
  lead_checkin: true,
  price_check: true,
  stock_management: true,
  pi_records: true,
  pool_project: true,
  tracking: false,
  ai_expert: true,
  ai_search: false,
  price_check_ai_search: true,
};

export function parseAppMenuVisibility(raw: unknown): AppMenuVisibility {
  const result: AppMenuVisibility = { ...DEFAULT_APP_MENU_VISIBILITY };
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return result;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return result;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return result;
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_APP_MENU_VISIBILITY) as AppMenuKey[]) {
    if (typeof obj[key] === 'boolean') {
      result[key] = obj[key] as boolean;
    }
  }
  return result;
}

export const DEFAULT_APP_UPDATE_DATA = {
  // เอาไว้สำหรับแอปเวอร์ชันเก่าที่ยังไม่ได้อัปเดตโค้ดใหม่ จะได้ไม่พัง
  latest_version: '2.0.0',
  latest_version_android: '2.2.0',
  latest_version_ios: '2.0.7',
  download_url_android: 'https://app.wallcraftthailand.com/app-release.apk',
  download_url_ios: 'https://testflight.apple.com/join/BXMvdwVM',
  force_update_android: false,
  force_update_ios: false,
  release_date: '2026-11-12',
  change_log:
    'เพิ่มระบบบันทึกประวัติการโทรทุกเบอร์อัตโนมัติ, ขอสิทธิ์ Caller ID ตั้งแต่เปิดแอป, ย้ายสมุดเบอร์ไว้ในตั้งค่าบัญชี และปรับ UI โทนเข้มเรียบหรู',
  menu_visibility: DEFAULT_APP_MENU_VISIBILITY,
};

export const getCachedAppUpdateSettings = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) return DEFAULT_APP_UPDATE_DATA;

    const { data, error } = await client
      .from('app_release_settings')
      .select(
        'id, latest_version_android, download_url_android, force_update_android, latest_version_ios, download_url_ios, force_update_ios, release_date, change_log'
      )
      .in('id', ['wallcraft_mobile', 'wallcraft_mobile_menu']);

    if (error || !data || data.length === 0) {
      if (error && error.code !== '42P01' && error.code !== 'PGRST205') {
        console.warn('[check-update] Fallback to defaults:', error.message);
      }
      return DEFAULT_APP_UPDATE_DATA;
    }

    const releaseRow = data.find((row: { id?: string }) => row.id === 'wallcraft_mobile');
    const menuRow = data.find((row: { id?: string }) => row.id === 'wallcraft_mobile_menu');

    return {
      latest_version: DEFAULT_APP_UPDATE_DATA.latest_version,
      latest_version_android:
        releaseRow?.latest_version_android || DEFAULT_APP_UPDATE_DATA.latest_version_android,
      latest_version_ios:
        releaseRow?.latest_version_ios || DEFAULT_APP_UPDATE_DATA.latest_version_ios,
      download_url_android:
        releaseRow?.download_url_android || DEFAULT_APP_UPDATE_DATA.download_url_android,
      download_url_ios:
        releaseRow?.download_url_ios || DEFAULT_APP_UPDATE_DATA.download_url_ios,
      force_update_android: Boolean(releaseRow?.force_update_android),
      force_update_ios: Boolean(releaseRow?.force_update_ios),
      release_date: releaseRow?.release_date || DEFAULT_APP_UPDATE_DATA.release_date,
      change_log: releaseRow?.change_log ?? DEFAULT_APP_UPDATE_DATA.change_log,
      menu_visibility: parseAppMenuVisibility(menuRow?.change_log),
    };
  },
  ['mobile-api-check-update-v2'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.CHECK_UPDATE],
  }
);

export async function purgeCloudflareZoneCache(): Promise<{
  purged: boolean;
  skipped?: boolean;
  error?: string;
}> {
  const zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();

  if (!zoneId || !apiToken) {
    return {
      purged: false,
      skipped: true,
      error: 'CLOUDFLARE_ZONE_ID or CLOUDFLARE_API_TOKEN not configured',
    };
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    const res = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ purge_everything: true }),
        cache: 'no-store',
        signal: controller.signal,
      }
    );

    clearTimeout(timeoutId);

    const data = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      errors?: Array<{ message?: string }>;
    };

    if (!res.ok || data.success === false) {
      const cfMsg =
        data.errors?.map((e) => e.message).filter(Boolean).join('; ') ||
        `HTTP ${res.status}`;
      return {
        purged: false,
        error: `Cloudflare Purge failed: ${cfMsg}`,
      };
    }

    return { purged: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Network error';
    return {
      purged: false,
      error: `Cloudflare Purge error: ${msg}`,
    };
  }
}

// ============================================================
// Companies, Projects, New Record & Pool Server Caches (1 Year)
// ============================================================

const INVISIBLE_CHARS_REGEX = /[\u200b\u200c\u200d\ufeff\xa0]/g;

export function stripInvisibleChars(raw: string): string {
  return (raw || '').replace(INVISIBLE_CHARS_REGEX, '');
}

export function normalizeCompanyDedupKey(raw: string): string {
  if (!raw) return '';
  let s = stripInvisibleChars(raw).toLowerCase();
  const suffixes = [
    'co., ltd.',
    'co.,ltd.',
    'co. ltd.',
    'co., ltd',
    'co.ltd.',
    'co.,ltd',
    'company limited',
    'public company limited',
    'plc.',
    'plc',
    'limited',
    'ltd.',
    'ltd',
    'inc.',
    'จำกัด (มหาชน)',
    'จำกัด',
    'บริษัท',
    'ห้างหุ้นส่วนจำกัด',
    'ห้างหุ้นส่วนสามัญ',
    'หจก.',
    'บจก.',
    'บมจ.',
  ];
  for (const w of suffixes) {
    s = s.split(w).join(' ');
  }
  s = s.replace(/&/g, 'and');
  return s.replace(/[^a-z0-9\u0e00-\u0e7f]+/g, '');
}

function splitTrailingParen(raw: string): { base: string; inner: string } {
  const cleaned = stripInvisibleChars(raw).trim();
  const match = cleaned.match(/^(.*?)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*$/);
  if (match && match[1].trim() && match[2].trim()) {
    return { base: match[1].trim(), inner: match[2].trim() };
  }
  return { base: cleaned, inner: '' };
}

const THAI_CHAR_RE = /[\u0E00-\u0E7F]/;

/**
 * Splits "English Name (ชื่อไทย)" into separate `name` / `name_th` values so the
 * Thai name is never stored inside `name`. Leaves the input untouched when it
 * isn't that pattern (e.g. "ABC (Thailand)" or a Thai-only name).
 */
export function splitCompanyNameEnTh(raw: string): { name: string; name_th: string | null } {
  const cleaned = stripInvisibleChars(raw).replace(/\s+/g, ' ').trim();
  const { base, inner } = splitTrailingParen(cleaned);
  if (inner && THAI_CHAR_RE.test(inner) && !THAI_CHAR_RE.test(base)) {
    return { name: base, name_th: inner };
  }
  return { name: cleaned, name_th: null };
}

export function extractCompanyNameVariants(
  name: string,
  nameTh?: string | null
): string[] {
  const keys = new Set<string>();
  const addKey = (val?: string | null) => {
    if (!val) return;
    const k = normalizeCompanyDedupKey(val);
    if (k.length >= 2) keys.add(k);
  };

  addKey(name);
  const { base, inner } = splitTrailingParen(name);
  addKey(base);
  addKey(inner);
  addKey(nameTh);

  return Array.from(keys);
}

function normalizeSearchText(raw: string): string {
  return stripInvisibleChars(raw || '')
    .toLowerCase()
    .replace(/[\s\-_.,()&/'"`]+/g, '');
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const gram = a.slice(i, i + 2);
    bigramsA.set(gram, (bigramsA.get(gram) || 0) + 1);
  }

  let matches = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const gram = b.slice(i, i + 2);
    const count = bigramsA.get(gram) || 0;
    if (count > 0) {
      bigramsA.set(gram, count - 1);
      matches++;
    }
  }
  return (2 * matches) / (a.length + b.length - 2);
}

const getCachedAllCompaniesDirectory = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) throw new Error('Missing Supabase config');

    const PAGE_SIZE = 1000;
    const allRows: Array<{
      id: string;
      name: string;
      name_th: string | null;
      customer_type_id: string | null;
    }> = [];

    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await client
        .from('companies')
        .select('id, name, name_th, customer_type_id')
        .order('name', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);

      if (error) throw error;
      if (!data || data.length === 0) break;
      allRows.push(...(data as typeof allRows));
      if (data.length < PAGE_SIZE) break;
    }

    return allRows;
  },
  ['mobile-api-companies-directory-v1'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.COMPANIES],
  }
);

export async function findDuplicateCompanyByNormalizedName(name: string) {
  const inputKeys = extractCompanyNameVariants(name);
  if (inputKeys.length === 0) return null;
  const inputSet = new Set(inputKeys);

  const all = await getCachedAllCompaniesDirectory();
  for (const row of all) {
    const rowVariants = extractCompanyNameVariants(row.name, row.name_th);
    if (rowVariants.some((k) => inputSet.has(k))) {
      return row;
    }
  }
  return null;
}

export async function getCachedCompanies(params: { q: string; typeId: string }) {
  const all = await getCachedAllCompaniesDirectory();
  const typeFilter =
    params.typeId &&
    params.typeId !== 'null' &&
    params.typeId !== 'undefined'
      ? params.typeId.trim()
      : '';

  const scoped = typeFilter
    ? all.filter((c) => c.customer_type_id === typeFilter)
    : all;

  const rawQ = stripInvisibleChars(params.q).trim().toLowerCase();
  if (!rawQ) {
    return scoped.slice(0, 60);
  }

  const compactQ = normalizeSearchText(rawQ);
  const tokens = rawQ.split(/\s+/).filter(Boolean);
  const compactTokens = tokens.map(normalizeSearchText).filter(Boolean);

  const scored: Array<{ row: (typeof scoped)[number]; score: number }> = [];

  for (const row of scoped) {
    const enLower = stripInvisibleChars(row.name || '').toLowerCase();
    const enBaseLower = splitTrailingParen(row.name || '').base.toLowerCase();
    const thLower = stripInvisibleChars(row.name_th || '').toLowerCase();
    const enCompact = normalizeSearchText(enLower);
    const enBaseCompact = normalizeSearchText(enBaseLower);
    const thCompact = normalizeSearchText(thLower);
    const combinedLower = `${enLower} ${thLower}`.trim();
    const combinedCompact = `${enCompact}${thCompact}`;

    let score = 0;

    if (
      enCompact === compactQ ||
      enBaseCompact === compactQ ||
      thCompact === compactQ
    ) {
      score = 1000;
    } else if (
      enLower.startsWith(rawQ) ||
      enBaseLower.startsWith(rawQ) ||
      thLower.startsWith(rawQ) ||
      (compactQ.length >= 2 &&
        (enCompact.startsWith(compactQ) ||
          enBaseCompact.startsWith(compactQ) ||
          thCompact.startsWith(compactQ)))
    ) {
      score = 600;
    } else if (
      enLower.includes(rawQ) ||
      thLower.includes(rawQ) ||
      (compactQ.length >= 2 &&
        (enCompact.includes(compactQ) || thCompact.includes(compactQ)))
    ) {
      score = 400;
    } else if (
      compactTokens.length > 1 &&
      compactTokens.every((t) => combinedCompact.includes(t) || combinedLower.includes(t))
    ) {
      score = 260;
    } else if (compactQ.length >= 3) {
      const simEn = diceSimilarity(compactQ, enCompact.slice(0, compactQ.length + 8));
      const simTh = thCompact
        ? diceSimilarity(compactQ, thCompact.slice(0, compactQ.length + 8))
        : 0;
      const fullSim = Math.max(
        simEn,
        simTh,
        diceSimilarity(compactQ, enCompact),
        diceSimilarity(compactQ, enBaseCompact),
        thCompact ? diceSimilarity(compactQ, thCompact) : 0
      );
      if (fullSim >= 0.45) {
        score = Math.round(fullSim * 180);
      }
    }

    if (score > 0) {
      scored.push({ row, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (a.row.name || '').localeCompare(b.row.name || '');
  });

  return scored.slice(0, 60).map((item) => item.row);
}

export const getCachedProjects = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) throw new Error('Missing Supabase config');

    const { data, error } = await client
      .from('projects')
      .select('id, project_name')
      .order('project_name', { ascending: true })
      .limit(100);

    if (error) throw error;
    return data || [];
  },
  ['mobile-api-projects-v1'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.PROJECTS],
  }
);

export const getCachedNewRecordBootstrap = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) throw new Error('Missing Supabase config');

    const fetchAllProjects = async () => {
      const batchSize = 1000;
      const allProjects: any[] = [];
      let from = 0;
      while (true) {
        const { data, error } = await client
          .from('projects')
          .select('*')
          .order('created_at', { ascending: false })
          .range(from, from + batchSize - 1);
        if (error || !data || data.length === 0) break;
        allProjects.push(...data);
        if (data.length < batchSize) break;
        from += batchSize;
      }
      return allProjects;
    };

    const [customerTypes, productCategories, projects, projectTypes] =
      await Promise.all([
        client.from('customer_types').select('*').order('created_at'),
        client.from('product_categories').select('*').order('created_at'),
        fetchAllProjects(),
        client.from('project_types').select('*').order('id'),
      ]);

    return {
      customer_types: customerTypes.data || [],
      product_categories: productCategories.data || [],
      projects: projects || [],
      project_types: projectTypes.data || [],
    };
  },
  ['mobile-api-new-record-bootstrap-v1'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.PROJECTS, CACHE_TAGS.MASTER_DATA],
  }
);

export const getCachedPoolFilters = unstable_cache(
  async () => {
    const client = getServiceSupabase();
    if (!client) throw new Error('Missing Supabase config');

    const [categoriesRes, projectTypesRes, profilesRes] = await Promise.all([
      client.from('product_categories').select('name').order('name'),
      client.from('project_types').select('name').order('name'),
      client
        .from('profiles')
        .select('full_name')
        .not('full_name', 'is', null)
        .order('full_name'),
    ]);

    return {
      categories: categoriesRes.data?.map((c: any) => c.name) || [],
      projectTypes: projectTypesRes.data?.map((p: any) => p.name) || [],
      saleNames: profilesRes.data?.map((p: any) => p.full_name) || [],
    };
  },
  ['mobile-api-pool-filters-v1'],
  {
    revalidate: ONE_YEAR_SECONDS,
    tags: [CACHE_TAGS.MASTER_DATA, CACHE_TAGS.POOL_PROJECTS],
  }
);

export interface PoolProjectsCacheParams {
  page: number;
  limit: number;
  scope: string;
  userId: string;
  teamId: string;
  searchKeyword: string;
  categories: string;
  sales: string;
  types: string;
  areas: string;
  dateRange: string;
  isImportant: boolean;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function parseThaiDateDayRange(kw: string): { startIso: string; endIso: string } | null {
  const m = kw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  let year = Number(m[3]);
  if (year > 2400) year -= 543;
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1970 || year > 2100) {
    return null;
  }
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return {
    startIso: `${year}-${mm}-${dd}T00:00:00.000+07:00`,
    endIso: `${year}-${mm}-${dd}T23:59:59.999+07:00`,
  };
}

async function resolvePoolOrderItemIdsByKeyword(
  client: NonNullable<ReturnType<typeof getServiceSupabase>>,
  rawKeyword: string
): Promise<string[]> {
  const kw = stripInvisibleChars(rawKeyword).trim();
  if (!kw) return [];

  const safeKw = kw.replace(/[,()]/g, ' ').trim();
  const kwLower = kw.toLowerCase();
  const compactKw = normalizeSearchText(kwLower);
  const thaiDateRange = parseThaiDateDayRange(kw);

  // 1. Parallel lookups across companies directory (in-memory), profiles, categories, projects, and item notes
  const [allCompanies, profilesRes, categoriesRes, projectsRes, itemNotesRes, orderDirectRes] =
    await Promise.all([
      getCachedAllCompaniesDirectory(),
      safeKw
        ? client.from('profiles').select('id').ilike('full_name', `%${safeKw}%`).limit(100)
        : Promise.resolve({ data: [] as Array<{ id: string }> }),
      safeKw
        ? client.from('product_categories').select('id').ilike('name', `%${safeKw}%`).limit(50)
        : Promise.resolve({ data: [] as Array<{ id: string }> }),
      safeKw
        ? client
            .from('order_item_projects')
            .select('order_item_id')
            .eq('is_deleted', false)
            .or(
              `project_name.ilike.%${safeKw}%,account_developer.ilike.%${safeKw}%,account_architecture.ilike.%${safeKw}%,account_interior.ilike.%${safeKw}%,account_contractor.ilike.%${safeKw}%,contact_developer.ilike.%${safeKw}%,contact_architecture.ilike.%${safeKw}%,contact_interior.ilike.%${safeKw}%,contact_contractor.ilike.%${safeKw}%,project_note.ilike.%${safeKw}%`
            )
            .limit(1000)
        : Promise.resolve({ data: [] as Array<{ order_item_id: string }> }),
      safeKw
        ? client.from('order_items').select('id').ilike('note', `%${safeKw}%`).limit(1000)
        : Promise.resolve({ data: [] as Array<{ id: string }> }),
      safeKw
        ? client
            .from('orders')
            .select('id')
            .or(`customer_name.ilike.%${safeKw}%,phone.ilike.%${safeKw}%`)
            .limit(1000)
        : Promise.resolve({ data: [] as Array<{ id: string }> }),
    ]);

  const matchingCompanyIds: string[] = [];
  for (const row of allCompanies) {
    const enLower = stripInvisibleChars(row.name || '').toLowerCase();
    const thLower = stripInvisibleChars(row.name_th || '').toLowerCase();
    const enCompact = normalizeSearchText(enLower);
    const thCompact = normalizeSearchText(thLower);
    if (
      enLower.includes(kwLower) ||
      thLower.includes(kwLower) ||
      (compactKw.length >= 2 &&
        (enCompact.includes(compactKw) || thCompact.includes(compactKw)))
    ) {
      matchingCompanyIds.push(row.id);
      if (matchingCompanyIds.length >= 500) break;
    }
  }

  const matchingUserIds = (profilesRes.data || []).map((p: { id: string }) => p.id);
  const matchingCategoryIds = (categoriesRes.data || []).map((c: { id: string }) => c.id);

  // 2. Collect matching order IDs (company_id chunks, user_id, direct customer_name/phone, and optional Thai date)
  const matchingOrderIds = new Set<string>(
    (orderDirectRes.data || []).map((o: { id: string }) => o.id)
  );

  const orderSubQueries: Array<PromiseLike<unknown>> = [];
  for (const compChunk of chunkArray(matchingCompanyIds, 150)) {
    orderSubQueries.push(
      client
        .from('orders')
        .select('id')
        .in('company_id', compChunk)
        .limit(1000)
        .then(({ data }) => {
          for (const r of data || []) matchingOrderIds.add((r as { id: string }).id);
        })
    );
  }
  if (matchingUserIds.length > 0) {
    for (const userChunk of chunkArray(matchingUserIds, 100)) {
      orderSubQueries.push(
        client
          .from('orders')
          .select('id')
          .in('user_id', userChunk)
          .limit(1000)
          .then(({ data }) => {
            for (const r of data || []) matchingOrderIds.add((r as { id: string }).id);
          })
      );
    }
  }
  if (thaiDateRange) {
    orderSubQueries.push(
      client
        .from('orders')
        .select('id')
        .gte('created_at', thaiDateRange.startIso)
        .lte('created_at', thaiDateRange.endIso)
        .limit(1000)
        .then(({ data }) => {
          for (const r of data || []) matchingOrderIds.add((r as { id: string }).id);
        })
    );
  }
  if (orderSubQueries.length > 0) {
    await Promise.all(orderSubQueries);
  }

  // 3. Collect all candidate order_item_ids
  const matchedItemIds = new Set<string>();
  for (const r of projectsRes.data || []) {
    if ((r as { order_item_id?: string }).order_item_id) {
      matchedItemIds.add((r as { order_item_id: string }).order_item_id);
    }
  }
  for (const r of itemNotesRes.data || []) {
    if ((r as { id?: string }).id) matchedItemIds.add((r as { id: string }).id);
  }

  const itemSubQueries: Array<PromiseLike<unknown>> = [];
  for (const ordChunk of chunkArray(Array.from(matchingOrderIds), 150)) {
    itemSubQueries.push(
      client
        .from('order_items')
        .select('id')
        .in('order_id', ordChunk)
        .limit(1000)
        .then(({ data }) => {
          for (const r of data || []) matchedItemIds.add((r as { id: string }).id);
        })
    );
  }
  if (matchingCategoryIds.length > 0) {
    itemSubQueries.push(
      client
        .from('order_items')
        .select('id')
        .in('product_category_id', matchingCategoryIds)
        .limit(1000)
        .then(({ data }) => {
          for (const r of data || []) matchedItemIds.add((r as { id: string }).id);
        })
    );
  }
  if (itemSubQueries.length > 0) {
    await Promise.all(itemSubQueries);
  }

  const allMatched = Array.from(matchedItemIds);
  if (allMatched.length <= 180) {
    return allMatched;
  }

  // Keep newest matching item IDs so PostgREST .in() URL stays safely under length limits
  const datedRows: Array<{ id: string; created_at: string }> = [];
  await Promise.all(
    chunkArray(allMatched.slice(0, 1500), 150).map((chunk) =>
      client
        .from('order_items')
        .select('id, created_at')
        .in('id', chunk)
        .then(({ data }) => {
          for (const r of data || []) {
            datedRows.push(r as { id: string; created_at: string });
          }
        })
    )
  );
  datedRows.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  return datedRows.slice(0, 180).map((r) => r.id);
}

export async function getCachedPoolProjects(params: PoolProjectsCacheParams) {
  // Include scope owner ONLY when needed so 'all' shares one cache entry across authorized users,
  // 'team' shares within the same team, and 'mine' is isolated per user.
  const scopeOwnerKey =
    params.scope === 'mine'
      ? `u:${params.userId}`
      : params.scope === 'team'
        ? `t:${params.teamId || 'none'}`
        : 'all';

  // Include current Bangkok date when a relative dateRange filter is active
  const dateKey = params.dateRange
    ? new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10)
    : '';

  const keyParts = [
    'mobile-api-pool-projects-v2',
    `sc:${params.scope}:${scopeOwnerKey}`,
    `p:${params.page}`,
    `l:${params.limit}`,
    `q:${params.searchKeyword.trim().toLowerCase()}`,
    `cat:${params.categories}`,
    `sal:${params.sales}`,
    `typ:${params.types}`,
    `ar:${params.areas}`,
    `dr:${params.dateRange}:${dateKey}`,
    `imp:${params.isImportant ? '1' : '0'}`,
  ];

  const cachedFn = unstable_cache(
    async () => {
      const client = getServiceSupabase();
      if (!client) throw new Error('Missing Supabase config');

      const from = (params.page - 1) * params.limit;
      const to = from + params.limit - 1;

      const selectCategories = params.categories
        ? 'product_categories!inner(name)'
        : 'product_categories(name)';
      const selectProjectTypes = params.types
        ? 'project_types!inner(name)'
        : 'project_types(name)';
      const selectProfiles = params.sales
        ? 'profiles!inner(full_name, teams(team_name))'
        : 'profiles(full_name, teams(team_name))';

      let query = client
        .from('order_items')
        .select(
          `
          *,
          ${selectCategories},
          order_item_projects!inner(
            id,
            area_sqm,
            project_name,
            is_important,
            project_type_id,
            queue_level,
            project_year,
            ${selectProjectTypes},
            account_developer,
            contact_developer,
            account_architecture,
            contact_architecture,
            account_interior,
            contact_interior,
            account_contractor,
            contact_contractor,
            is_deleted
          ),
          orders!inner(
            id,
            created_at,
            customer_name,
            phone,
            customer_types(name),
            is_synced,
            audit_log,
            admin_edits,
            user_id,
            team_id,
            ${selectProfiles},
            companies(name, customer_types(name))
          )
        `,
          { count: 'exact' }
        )
        .eq('order_item_projects.is_deleted', false)
        .order('created_at', { ascending: false });

      if (params.scope === 'mine') {
        query = query.eq('orders.user_id', params.userId);
      } else if (params.scope === 'team' && params.teamId) {
        query = query.eq('orders.team_id', params.teamId);
      }

      if (params.searchKeyword.trim() !== '') {
        const matchedItemIds = await resolvePoolOrderItemIdsByKeyword(
          client,
          params.searchKeyword
        );
        if (matchedItemIds.length === 0) {
          return {
            data: [],
            total: 0,
            page: params.page,
            limit: params.limit,
          };
        }
        query = query.in('id', matchedItemIds);
      }

      if (params.categories) {
        query = query.in('product_categories.name', params.categories.split(','));
      }

      if (params.sales) {
        query = query.in('orders.profiles.full_name', params.sales.split(','));
      }

      if (params.types) {
        query = query.in(
          'order_item_projects.project_types.name',
          params.types.split(',')
        );
      }

      if (params.isImportant) {
        query = query.eq('order_item_projects.is_important', true);
      }

      if (params.dateRange) {
        const now = new Date();
        let daysToSubtract = 0;

        if (params.dateRange === '7 วันล่าสุด') daysToSubtract = 7;
        else if (params.dateRange === '14 วันล่าสุด') daysToSubtract = 14;
        else if (params.dateRange === '30 วันล่าสุด') daysToSubtract = 30;

        if (daysToSubtract > 0) {
          now.setDate(now.getDate() - daysToSubtract);
          query = query.gte('orders.created_at', now.toISOString());
        }
      }

      if (params.areas) {
        const areaArray = params.areas.split(',');
        const orConditions: string[] = [];

        for (const range of areaArray) {
          if (range === 'น้อยกว่า 50 sq.m.') orConditions.push('area_sqm.lt.50');
          else if (range === '50 - 200 sq.m.')
            orConditions.push('and(area_sqm.gte.50,area_sqm.lte.200)');
          else if (range === '201 - 500 sq.m.')
            orConditions.push('and(area_sqm.gte.201,area_sqm.lte.500)');
          else if (range === 'มากกว่า 500 sq.m.') orConditions.push('area_sqm.gt.500');
        }

        if (orConditions.length > 0) {
          query = query.or(orConditions.join(','), {
            foreignTable: 'order_item_projects',
          });
        }
      }

      const { data, count, error } = await query.range(from, to);
      if (error) throw error;

      const normalizedData = (data || []).map((item: any) => {
        if (item.orders) {
          const projects = Array.isArray(item.order_item_projects)
            ? item.order_item_projects
            : [];
          let fallbackComp = '';
          for (const p of projects) {
            fallbackComp =
              p.account_developer ||
              p.account_architecture ||
              p.account_interior ||
              p.account_contractor ||
              '';
            if (fallbackComp) break;
          }

          const existingCompanyName = item.orders.companies?.name || '';
          const effectiveCompanyName = existingCompanyName || fallbackComp;
          const customerName = (item.orders.customer_name || '').trim();

          const finalName = effectiveCompanyName || customerName;

          if (finalName) {
            item.orders.companies = {
              ...(item.orders.companies || {}),
              name: finalName,
            };
          }
        }
        return item;
      });

      return {
        data: normalizedData,
        total: count,
        page: params.page,
        limit: params.limit,
      };
    },
    keyParts,
    {
      revalidate: ONE_YEAR_SECONDS,
      tags: [CACHE_TAGS.POOL_PROJECTS],
    }
  );

  return cachedFn();
}

export interface VisitPlansBoardCacheParams {
  userId: string;
  isAdmin: boolean;
  assignedTo: string;
  startDateIso: string;
  endDateIso: string;
  includeCancelled: boolean;
  includeAutoDropped: boolean;
}

export async function getCachedVisitPlansBoard(params: VisitPlansBoardCacheParams) {
  // Include Bangkok date so the 20-day auto-drop rule stays accurate across midnight.
  const bangkokToday = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const targetUserKey = params.isAdmin
    ? (params.assignedTo && params.assignedTo !== 'all' ? `u:${params.assignedTo}` : 'all')
    : `u:${params.userId}`;

  const keyParts = [
    'mobile-api-visit-plans-board-v1',
    `who:${targetUserKey}`,
    `from:${params.startDateIso}`,
    `to:${params.endDateIso}`,
    `cancel:${params.includeCancelled ? '1' : '0'}`,
    `drop:${params.includeAutoDropped ? '1' : '0'}`,
    `day:${bangkokToday}`,
  ];

  const cachedFn = unstable_cache(
    async () => {
      const client = getServiceSupabase();
      if (!client) throw new Error('Missing Supabase config');

      const PAGE_SIZE = 1000;
      const allRows: any[] = [];
      let from = 0;

      while (true) {
        let query = client
          .from('visit_plans')
          .select(`
            id,
            planned_date,
            start_time,
            end_time,
            project_concept,
            status,
            is_deleted,
            user_id,
            company_id,
            project_id,
            project_type_id,
            product_category_id,
            companies (id, name, customer_type_id),
            projects (id, project_name),
            project_types (id, name),
            product_categories (id, name),
            profiles (id, full_name, avatar_url)
          `);

        if (params.isAdmin) {
          if (params.assignedTo && params.assignedTo !== 'all') {
            query = query.eq('user_id', params.assignedTo);
          }
        } else {
          query = query.eq('user_id', params.userId);
        }

        const { data: batch, error } = await query
          .eq('is_deleted', false)
          .gte('planned_date', params.startDateIso)
          .lte('planned_date', params.endDateIso)
          .order('planned_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, from + PAGE_SIZE - 1);

        if (error) throw error;
        if (!batch || batch.length === 0) break;

        allRows.push(...batch);
        if (batch.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
      }

      const AUTO_DROP_DAYS = 20;
      const autoDropCutoff = new Date();
      autoDropCutoff.setDate(autoDropCutoff.getDate() - AUTO_DROP_DAYS);
      const autoDropCutoffStr = autoDropCutoff.toISOString().split('T')[0];

      const filteredPlans = allRows.filter((plan: any) => {
        if (!params.includeCancelled && plan.status === 'cancelled') {
          return false;
        }
        if (!params.includeAutoDropped && plan.status === 'pending' && plan.planned_date) {
          const pDateStr = String(plan.planned_date).split('T')[0];
          if (pDateStr < autoDropCutoffStr) {
            return false;
          }
        }
        return true;
      });

      return filteredPlans.map((plan: any) => {
        const profile = Array.isArray(plan.profiles) ? plan.profiles[0] : plan.profiles;
        const assignedName = typeof profile?.full_name === 'string'
          ? profile.full_name.trim()
          : null;

        return {
          ...plan,
          assigned_name: assignedName,
        };
      });
    },
    keyParts,
    {
      // Event-driven invalidation via CACHE_TAGS.VISIT_PLANS + 5-min safety net TTL
      revalidate: 300,
      tags: [CACHE_TAGS.VISIT_PLANS],
    }
  );

  return cachedFn();
}
