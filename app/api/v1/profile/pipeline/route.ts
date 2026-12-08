import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

const DAY_MS = 86_400_000;
const DECAY_DAYS = 75;
const TEAM_WINDOW_DAYS = 120;
const FOLLOWUP_WINDOW_DAYS = 30;
const NEARBY_RADIUS_M = 750;

function isPlaceholderProjectName(raw: unknown): boolean {
  const lower = (raw?.toString() || '').trim().toLowerCase();
  return (
    !lower ||
    lower === '-' ||
    lower.includes('ไม่ระบุโครงการ') ||
    lower.includes('ไม่มีการระบุโครงการ') ||
    lower.includes('ไม่ระบุชื่อโครงการ') ||
    lower === 'ไม่ระบุ'
  );
}
const LOCATION_DEDUP_M = 150;
const MAX_COMPANY_LOCATIONS = 3;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

interface GpsPoint {
  lat: number;
  lng: number;
}

interface GlobalGpsEntry {
  company: { id: any; name: string; customer_type_id: any };
  locations: GpsPoint[];
  lastVisitedMs: number;
}

// ⚡ Server-Side Caches (5 mins TTL)
const basePipelineCache = new Map<string, { data: any[]; timestamp: number }>();
let globalGpsCache: { entries: Map<any, GlobalGpsEntry>; timestamp: number } | null = null;

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isValidCoordinate(lat: unknown, lng: unknown): boolean {
  const nLat = Number(lat);
  const nLng = Number(lng);
  return (
    Number.isFinite(nLat) &&
    Number.isFinite(nLng) &&
    Math.abs(nLat) > 1 &&
    Math.abs(nLng) > 1 &&
    Math.abs(nLat) <= 90 &&
    Math.abs(nLng) <= 180
  );
}

function appendDistinctLocation(locations: GpsPoint[], lat: number, lng: number) {
  if (locations.length >= MAX_COMPANY_LOCATIONS) return;
  const tooClose = locations.some(
    (p) => haversineMeters(p.lat, p.lng, lat, lng) <= LOCATION_DEDUP_M
  );
  if (!tooClose) {
    locations.push({ lat, lng });
  }
}

function computeMinDistanceMeters(locations: GpsPoint[], userLat: number, userLng: number): number | null {
  if (!locations || locations.length === 0) return null;
  let minDist = Infinity;
  for (const loc of locations) {
    const d = haversineMeters(userLat, userLng, loc.lat, loc.lng);
    if (d < minDist) minDist = d;
  }
  return Number.isFinite(minDist) ? minDist : null;
}

async function getGlobalGpsDirectory(supabase: SupabaseClient): Promise<Map<any, GlobalGpsEntry>> {
  if (globalGpsCache && Date.now() - globalGpsCache.timestamp < CACHE_TTL_MS) {
    return globalGpsCache.entries;
  }

  const entries = new Map<any, GlobalGpsEntry>();
  const pageSize = 1000;
  const maxPages = 3; // Latest ~2,500-3,000 orders with valid coordinates

  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await supabase
      .from('orders')
      .select('company_id, created_at, audit_log, companies (id, name, customer_type_id)')
      .not('company_id', 'is', null)
      .order('created_at', { ascending: false })
      .range(from, to);

    if (error) {
      console.warn('⚠️ [Pipeline] Failed to load global GPS directory page:', error.message);
      break;
    }
    if (!data || data.length === 0) break;

    for (const order of data as any[]) {
      if (!order.company_id || !order.companies) continue;
      const loc = order.audit_log?.location;
      if (!loc || !isValidCoordinate(loc.lat, loc.lng)) continue;

      const lat = Number(loc.lat);
      const lng = Number(loc.lng);
      const orderMs = Date.parse(order.created_at || '') || 0;

      let entry = entries.get(order.company_id);
      if (!entry) {
        entry = {
          company: order.companies,
          locations: [],
          lastVisitedMs: orderMs,
        };
        entries.set(order.company_id, entry);
      } else if (orderMs > entry.lastVisitedMs) {
        entry.lastVisitedMs = orderMs;
      }

      appendDistinctLocation(entry.locations, lat, lng);
    }

    if (data.length < pageSize) break;
  }

  globalGpsCache = { entries, timestamp: Date.now() };
  return entries;
}

export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const token = authHeader.split(' ')[1];
    const supabaseUrl = process.env.SUPABASE_URL!;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return NextResponse.json({ error: 'Invalid or Expired Token' }, { status: 401 });
    }

    // Check user profile (role, team_id)
    const { data: profile } = await supabase
      .from('profiles')
      .select('role, team_id')
      .eq('id', user.id)
      .single();

    const isAdmin = profile?.role === 'admin';

    const { searchParams } = new URL(request.url);
    const requestedUserId = searchParams.get('user_id');
    const mode = (searchParams.get('mode') || 'default').trim().toLowerCase();
    const isVisitPlanMode = mode === 'visit_plan';
    const latParam = searchParams.get('lat');
    const lngParam = searchParams.get('lng');
    const hasUserGps =
      !isVisitPlanMode &&
      latParam !== null &&
      lngParam !== null &&
      isValidCoordinate(latParam, lngParam);
    const userLat = hasUserGps ? Number(latParam) : null;
    const userLng = hasUserGps ? Number(lngParam) : null;

    let effectiveUserId = user.id;
    let effectiveTeamId: string | null = profile?.team_id ?? null;

    if (requestedUserId && (isAdmin || requestedUserId === user.id)) {
      effectiveUserId = requestedUserId;
      if (requestedUserId !== user.id) {
        const { data: targetProfile } = await supabase
          .from('profiles')
          .select('team_id')
          .eq('id', requestedUserId)
          .maybeSingle();
        // Fix: always use the target salesperson's own team_id (never fall back to admin's team)
        effectiveTeamId = targetProfile?.team_id ?? null;
      }
    }

    // ⚡ 1. Load or build Base Personal + Team Companies Cache (5 mins TTL)
    const cacheKey = `${effectiveUserId}_${effectiveTeamId || 'noteam'}_${isAdmin}_${mode}`;
    let baseCandidates: any[] | null = null;
    const cachedBase = basePipelineCache.get(cacheKey);
    if (cachedBase && Date.now() - cachedBase.timestamp < CACHE_TTL_MS) {
      baseCandidates = cachedBase.data;
    }

    if (!baseCandidates) {
      const fetchOrders = async (filterFn: (q: any) => any, maxRecords = 500) => {
        const selectFields = `
          company_id,
          user_id,
          team_id,
          created_at,
          audit_log,
          companies (id, name, customer_type_id),
          order_items (
            product_category_id,
            order_item_projects (
              id, project_name, project_type_id
            )
          )
        `;

        let baseQuery = supabase
          .from('orders')
          .select(selectFields)
          .order('created_at', { ascending: false })
          .limit(maxRecords);

        baseQuery = filterFn(baseQuery);
        const { data, error } = await baseQuery;
        if (error) {
          console.error('❌ Supabase orders query error:', error);
          throw error;
        }
        return data || [];
      };

      const fetchTeamPlans = async () => {
        if (!isVisitPlanMode || !effectiveTeamId) return [];
        const { data: teamProfiles } = await supabase
          .from('profiles')
          .select('id')
          .eq('team_id', effectiveTeamId)
          .neq('id', effectiveUserId);
        const memberIds = (teamProfiles || []).map((p: any) => p.id).filter(Boolean);
        if (memberIds.length === 0) return [];
        const { data, error } = await supabase
          .from('visit_plans')
          .select(`
            company_id,
            user_id,
            planned_date,
            status,
            project_type_id,
            product_category_id,
            companies (id, name, customer_type_id),
            projects (id, project_name)
          `)
          .in('user_id', memberIds)
          .neq('is_deleted', true)
          .order('planned_date', { ascending: false })
          .limit(200);
        if (error) {
          console.warn('⚠️ [Pipeline] teamPlans query skipped:', error.message);
          return [];
        }
        return data || [];
      };

      const fetchMyPlans = async () => {
        if (!isVisitPlanMode) return [];
        const { data, error } = await supabase
          .from('visit_plans')
          .select(`
            company_id,
            user_id,
            planned_date,
            status,
            project_type_id,
            product_category_id,
            companies (id, name, customer_type_id),
            projects (id, project_name)
          `)
          .eq('user_id', effectiveUserId)
          .neq('is_deleted', true)
          .order('planned_date', { ascending: false })
          .limit(300);
        if (error) {
          console.warn('⚠️ [Pipeline] myPlans query skipped:', error.message);
          return [];
        }
        return data || [];
      };

      const [myOrders, teamOrders, myPlans, teamPlans] = await Promise.all([
        fetchOrders((q) => q.eq('user_id', effectiveUserId), 1000),
        effectiveTeamId
          ? fetchOrders((q) => q.eq('team_id', effectiveTeamId).neq('user_id', effectiveUserId), 400)
          : Promise.resolve([]),
        fetchMyPlans(),
        fetchTeamPlans(),
      ]);

      const compMap = new Map<any, any>();
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const todayStartMs = todayStart.getTime();
      const followupCutoffMs = Date.now() - FOLLOWUP_WINDOW_DAYS * DAY_MS;

      const ensureCompEntry = (cId: any, rawCompany: any) => {
        const companyObj = Array.isArray(rawCompany) ? rawCompany[0] : rawCompany;
        if (!companyObj) return null;
        if (!compMap.has(cId)) {
          compMap.set(cId, {
            company: { ...companyObj, locations: [] as GpsPoint[] },
            projects: [],
            count: 0,
            my_count: 0,
            team_count: 0,
            my_last_ms: 0,
            team_last_ms: 0,
            last_ms: 0,
            needs_followup: false,
            user_ids: new Set(),
            is_mine: false,
            is_team: false,
            is_global: false,
          });
        }
        return compMap.get(cId);
      };

      const mergeProjectEntry = (
        compData: any,
        proj: any,
        isMine: boolean,
        isTeam: boolean,
        categoryId?: any,
        typeId?: any
      ) => {
        const pName = proj?.project_name?.toString().trim();
        if (!pName || isPlaceholderProjectName(pName)) return;
        const existingProj = compData.projects.find((p: any) => p.project_name === pName);
        if (!existingProj) {
          compData.projects.push({
            id: proj.id,
            project_name: pName,
            project_type_id: proj.project_type_id ?? typeId ?? null,
            product_category_id: proj.product_category_id ?? categoryId ?? null,
            count: 1,
            is_mine: isMine,
            is_team: isTeam,
            is_global: false,
          });
        } else {
          existingProj.count = (existingProj.count || 0) + 1;
          if (isMine) existingProj.is_mine = true;
          if (isTeam) existingProj.is_team = true;
          if (existingProj.project_type_id == null) {
            existingProj.project_type_id = proj.project_type_id ?? typeId ?? null;
          }
          if (existingProj.product_category_id == null) {
            existingProj.product_category_id = proj.product_category_id ?? categoryId ?? null;
          }
        }
      };

      const processOrders = (orders: any[], isMine: boolean, isTeam: boolean) => {
        // Orders arrive sorted NEWEST first (created_at DESC)
        for (const order of orders) {
          if (!order.companies || !order.company_id) continue;
          const compData = ensureCompEntry(order.company_id, order.companies);
          if (!compData) continue;
          const orderMs = Date.parse(order.created_at || '') || 0;

          // Fix: record newest coordinates first and keep up to 3 distinct sites per company
          const loc = order.audit_log?.location;
          if (loc && isValidCoordinate(loc.lat, loc.lng)) {
            const lat = Number(loc.lat);
            const lng = Number(loc.lng);
            appendDistinctLocation(compData.company.locations, lat, lng);
            if (compData.company.lat === undefined || compData.company.lng === undefined) {
              compData.company.lat = lat;
              compData.company.lng = lng;
            }
          }

          compData.count += 1;
          if (orderMs > compData.last_ms) compData.last_ms = orderMs;
          if (order.user_id) compData.user_ids.add(order.user_id);

          if (isMine) {
            compData.is_mine = true;
            compData.my_count += 1;
            if (orderMs > compData.my_last_ms) compData.my_last_ms = orderMs;
          }
          if (isTeam) {
            compData.is_team = true;
            compData.team_count += 1;
            if (orderMs > compData.team_last_ms) compData.team_last_ms = orderMs;
          }

          order.order_items?.forEach((item: any) => {
            item.order_item_projects?.forEach((proj: any) => {
              mergeProjectEntry(compData, proj, isMine, isTeam, item.product_category_id);
            });
          });
        }
      };

      const processPlans = (plans: any[], isMine: boolean, isTeam: boolean) => {
        for (const plan of plans) {
          if (!plan.companies || !plan.company_id) continue;
          const compData = ensureCompEntry(plan.company_id, plan.companies);
          if (!compData) continue;
          const planMs = Date.parse(plan.planned_date || '') || 0;

          compData.count += 1;
          if (planMs > compData.last_ms) compData.last_ms = planMs;
          if (plan.user_id) compData.user_ids.add(plan.user_id);

          if (isMine) {
            compData.is_mine = true;
            compData.my_count += 1;
            if (planMs > compData.my_last_ms) compData.my_last_ms = planMs;

            if (planMs >= followupCutoffMs) {
              const statusLower = (plan.status || '').toString().toLowerCase();
              if (
                statusLower === 'unsuccessful' ||
                (statusLower === 'pending' && planMs < todayStartMs)
              ) {
                compData.needs_followup = true;
              }
            }
          }
          if (isTeam) {
            compData.is_team = true;
            compData.team_count += 1;
            if (planMs > compData.team_last_ms) compData.team_last_ms = planMs;
          }

          const proj = Array.isArray(plan.projects) ? plan.projects[0] : plan.projects;
          if (proj?.id) {
            mergeProjectEntry(
              compData,
              proj,
              isMine,
              isTeam,
              plan.product_category_id,
              plan.project_type_id
            );
          }
        }
      };

      processOrders(myOrders, true, false);
      processOrders(teamOrders, false, true);
      if (isVisitPlanMode) {
        processPlans(myPlans, true, false);
        processPlans(teamPlans, false, true);
      }

      baseCandidates = Array.from(compMap.values()).map((c) => ({
        ...c,
        is_team: c.is_mine ? false : c.is_team,
        user_ids: Array.from(c.user_ids),
      }));
      basePipelineCache.set(cacheKey, { data: baseCandidates, timestamp: Date.now() });
    }

    // ⚡ 2. Compute Unified Smart Score + Dynamic Multi-Point GPS Proximity
    const nowMs = Date.now();
    const scoredMap = new Map<any, any>();

    for (const c of baseCandidates) {
      let baseScore = 0;
      if (c.is_mine) {
        const ageDays = Math.max(0, (nowMs - (c.my_last_ms || c.last_ms || 0)) / DAY_MS);
        baseScore = isVisitPlanMode
          ? 35 * Math.exp(-ageDays / DECAY_DAYS) + 18 * Math.log1p(c.my_count || c.count || 1)
          : 40 * Math.exp(-ageDays / DECAY_DAYS) + 12 * Math.log1p(c.my_count || c.count || 1);
      } else if (c.is_team) {
        const ageDays = Math.max(0, (nowMs - (c.team_last_ms || c.last_ms || 0)) / DAY_MS);
        // Only recommend team companies active within the 120-day window (unless matched by GPS below)
        if (ageDays <= TEAM_WINDOW_DAYS) {
          baseScore = isVisitPlanMode
            ? 14 * Math.exp(-ageDays / DECAY_DAYS) + 7 * Math.log1p(c.team_count || c.count || 1)
            : 18 * Math.exp(-ageDays / DECAY_DAYS) + 6 * Math.log1p(c.team_count || c.count || 1);
        }
      }

      const locations: GpsPoint[] = Array.isArray(c.company?.locations) ? c.company.locations : [];
      const minDist =
        userLat !== null && userLng !== null
          ? computeMinDistanceMeters(locations, userLat, userLng)
          : null;
      const isNearby = minDist !== null && minDist <= NEARBY_RADIUS_M;

      if (baseScore <= 0 && !isNearby) {
        continue;
      }

      let score = baseScore;
      if (isVisitPlanMode && c.needs_followup === true) {
        score += 12;
      }
      if (isNearby && minDist !== null) {
        score += 100 * (1 - minDist / 850);
      }

      scoredMap.set(c.company.id, {
        company: c.company,
        projects: c.projects,
        count: c.count,
        user_ids: c.user_ids,
        is_mine: c.is_mine,
        is_team: c.is_mine ? false : c.is_team,
        is_global: false,
        is_nearby: isNearby,
        needs_followup: Boolean(c.needs_followup),
        distance_m: minDist !== null ? Math.round(minDist) : null,
        last_visited_at: c.last_ms ? new Date(c.last_ms).toISOString() : null,
        score: Number(score.toFixed(2)),
      });
    }

    // Check Global GPS Directory (~699+ companies with coordinates) ONLY when user GPS is available
    if (userLat !== null && userLng !== null) {
      const gpsDir = await getGlobalGpsDirectory(supabase);
      for (const [compId, entry] of gpsDir.entries()) {
        const dist = computeMinDistanceMeters(entry.locations, userLat, userLng);
        if (dist === null || dist > NEARBY_RADIUS_M) continue;

        const existing = scoredMap.get(compId);
        if (existing) {
          // Update locations if global directory found fresher/more distinct points
          if (
            (!existing.is_nearby || (existing.distance_m !== null && dist < existing.distance_m)) &&
            entry.locations.length > 0
          ) {
            const oldBonus = existing.is_nearby && existing.distance_m !== null
              ? 100 * (1 - existing.distance_m / 850)
              : 0;
            const newBonus = 100 * (1 - dist / 850);
            existing.company = {
              ...existing.company,
              lat: entry.locations[0].lat,
              lng: entry.locations[0].lng,
              locations: entry.locations,
            };
            existing.is_nearby = true;
            existing.distance_m = Math.round(dist);
            existing.score = Number((existing.score - oldBonus + newBonus).toFixed(2));
          }
        } else {
          const gpsScore = 100 * (1 - dist / 850);
          scoredMap.set(compId, {
            company: {
              ...entry.company,
              lat: entry.locations[0].lat,
              lng: entry.locations[0].lng,
              locations: entry.locations,
            },
            projects: [],
            count: 0,
            user_ids: [],
            is_mine: false,
            is_team: false,
            is_global: true,
            is_nearby: true,
            distance_m: Math.round(dist),
            last_visited_at: entry.lastVisitedMs ? new Date(entry.lastVisitedMs).toISOString() : null,
            score: Number(gpsScore.toFixed(2)),
          });
        }
      }
    }

    const pipeline = Array.from(scoredMap.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 50);

    return NextResponse.json({ pipeline });
  } catch (err: any) {
    console.error('❌ [Pipeline Error]:', err);
    return NextResponse.json({ error: err.message || String(err) }, { status: 500 });
  }
}
