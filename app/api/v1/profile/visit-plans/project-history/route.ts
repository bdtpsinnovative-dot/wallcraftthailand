import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

const supabaseUrl = process.env.SUPABASE_URL!;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

const DAY_MS = 86_400_000;
const DECAY_DAYS = 75;
const FOLLOWUP_WINDOW_DAYS = 30;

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

// Dedicated endpoint for the new visit-plan form.
// It ranks projects for the selected salesperson (or admin-assigned target rep)
// using Recency x Frequency across orders and visit plans + follow-up priority.
export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const token = authHeader.split(' ')[1];
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return NextResponse.json({ error: 'Invalid or Expired Token' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const companyId = searchParams.get('company_id');
    const requestedUserId = searchParams.get('user_id');
    if (!companyId) {
      return NextResponse.json(
        { code: 'COMPANY_REQUIRED', error: 'กรุณาเลือกบริษัทก่อนค้นหาโครงการ' },
        { status: 400 }
      );
    }

    const { data: requesterProfile } = await supabase
      .from('profiles')
      .select('role, team_id')
      .eq('id', user.id)
      .single();
    const isAdmin = requesterProfile?.role === 'admin';
    const targetUserId = isAdmin && requestedUserId ? requestedUserId : user.id;

    let targetTeamId: string | null = requesterProfile?.team_id ?? null;
    if (targetUserId !== user.id) {
      const { data: targetProfile } = await supabase
        .from('profiles')
        .select('team_id')
        .eq('id', targetUserId)
        .maybeSingle();
      targetTeamId = targetProfile?.team_id ?? null;
    }

    // Fetch team member IDs when target rep has a team (so visit plans from teammates count as team)
    const teamMemberIds = new Set<string>();
    if (targetTeamId) {
      const { data: teamProfiles } = await supabase
        .from('profiles')
        .select('id')
        .eq('team_id', targetTeamId);
      for (const tp of teamProfiles || []) {
        if (tp?.id) teamMemberIds.add(String(tp.id));
      }
    }

    let ordersQuery = supabase
      .from('orders')
      .select(`
        user_id,
        team_id,
        created_at,
        order_items (
          product_category_id,
          order_item_projects (id, project_name, project_type_id)
        )
      `)
      .eq('company_id', companyId)
      .order('created_at', { ascending: false });

    let plansQuery = supabase
      .from('visit_plans')
      .select(`
        user_id,
        project_id,
        project_type_id,
        product_category_id,
        planned_date,
        status,
        projects (id, project_name)
      `)
      .eq('company_id', companyId)
      .neq('is_deleted', true)
      .order('planned_date', { ascending: false });

    // Non-admins can inspect projects for targetUserId or their team under this company.
    if (!isAdmin) {
      const allowedIds = Array.from(new Set([targetUserId, ...teamMemberIds]));
      ordersQuery = ordersQuery.in('user_id', allowedIds);
      plansQuery = plansQuery.in('user_id', allowedIds);
    }

    const [ordersResult, plansResult] = await Promise.all([
      ordersQuery.limit(1000),
      plansQuery.limit(1000),
    ]);
    if (ordersResult.error) throw ordersResult.error;
    if (plansResult.error) throw plansResult.error;

    const nowMs = Date.now();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();
    const followupCutoffMs = nowMs - FOLLOWUP_WINDOW_DAYS * DAY_MS;

    const projects = new Map<string, any>();

    const recordProjectEvent = (
      project: any,
      ownerId: string | null,
      teamId: string | null,
      eventMs: number,
      categoryId?: any,
      typeId?: any,
      planStatus?: string
    ) => {
      const id = project?.id?.toString();
      const name = project?.project_name?.toString().trim();
      if (!id || isPlaceholderProjectName(name)) return;

      let existing = projects.get(id);
      if (!existing) {
        existing = {
          id,
          project_name: name,
          project_type_id: project?.project_type_id ?? typeId ?? null,
          product_category_id: project?.product_category_id ?? categoryId ?? null,
          is_mine: false,
          is_team: false,
          count: 0,
          my_count: 0,
          team_count: 0,
          other_count: 0,
          my_last_ms: 0,
          team_last_ms: 0,
          other_last_ms: 0,
          needs_followup: false,
        };
        projects.set(id, existing);
      }

      if (existing.project_type_id == null) {
        existing.project_type_id = project?.project_type_id ?? typeId ?? null;
      }
      if (existing.product_category_id == null) {
        existing.product_category_id = project?.product_category_id ?? categoryId ?? null;
      }

      existing.count += 1;
      const isMine = ownerId === targetUserId;
      const isTeam =
        !isMine &&
        ((targetTeamId != null && teamId === targetTeamId) ||
          (ownerId != null && teamMemberIds.has(String(ownerId))));

      if (isMine) {
        existing.is_mine = true;
        existing.my_count += 1;
        if (eventMs > existing.my_last_ms) existing.my_last_ms = eventMs;

        if (planStatus && eventMs >= followupCutoffMs) {
          const normalizedStatus = planStatus.toLowerCase();
          if (
            normalizedStatus === 'unsuccessful' ||
            (normalizedStatus === 'pending' && eventMs < todayStartMs)
          ) {
            existing.needs_followup = true;
          }
        }
      } else if (isTeam) {
        existing.is_team = true;
        existing.team_count += 1;
        if (eventMs > existing.team_last_ms) existing.team_last_ms = eventMs;
      } else {
        existing.other_count += 1;
        if (eventMs > existing.other_last_ms) existing.other_last_ms = eventMs;
      }
    };

    for (const order of ordersResult.data || []) {
      const orderMs = Date.parse(order.created_at || '') || 0;
      for (const item of order.order_items || []) {
        for (const project of item.order_item_projects || []) {
          recordProjectEvent(
            project,
            order.user_id,
            order.team_id ?? null,
            orderMs,
            item.product_category_id
          );
        }
      }
    }

    for (const plan of plansResult.data || []) {
      const project = Array.isArray(plan.projects) ? plan.projects[0] : plan.projects;
      const planMs = Date.parse(plan.planned_date || '') || 0;
      recordProjectEvent(
        project || { id: plan.project_id },
        plan.user_id,
        null,
        planMs,
        plan.product_category_id,
        plan.project_type_id,
        plan.status?.toString()
      );
    }

    const scored = Array.from(projects.values()).map((proj) => {
      let score = 0;
      if (proj.is_mine) {
        const ageDays = Math.max(0, (nowMs - (proj.my_last_ms || 0)) / DAY_MS);
        score =
          45 * Math.exp(-ageDays / DECAY_DAYS) +
          10 * Math.log1p(proj.my_count || 1) +
          (proj.needs_followup ? 12 : 0);
      } else if (proj.is_team) {
        const ageDays = Math.max(0, (nowMs - (proj.team_last_ms || 0)) / DAY_MS);
        score = 20 * Math.exp(-ageDays / DECAY_DAYS) + 5 * Math.log1p(proj.team_count || 1);
      } else {
        const ageDays = Math.max(0, (nowMs - (proj.other_last_ms || 0)) / DAY_MS);
        score = 8 * Math.exp(-ageDays / DECAY_DAYS) + 2 * Math.log1p(proj.other_count || 1);
      }

      return {
        id: proj.id,
        project_name: proj.project_name,
        project_type_id: proj.project_type_id,
        product_category_id: proj.product_category_id,
        is_mine: proj.is_mine,
        is_team: proj.is_mine ? false : proj.is_team,
        count: proj.count,
        needs_followup: proj.needs_followup,
        score: Number(score.toFixed(2)),
      };
    });

    const result = scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.project_name.localeCompare(b.project_name, 'th');
    });

    return NextResponse.json({
      company_id: companyId,
      user_id: targetUserId,
      projects: result,
    });
  } catch (err: any) {
    console.error('[VisitPlanProjectHistory] Error:', err);
    return NextResponse.json(
      {
        code: err?.code || 'VISIT_PLAN_PROJECT_HISTORY_FAILED',
        error: 'โหลดโครงการของบริษัทไม่สำเร็จ',
        details: err?.message || String(err),
      },
      { status: 500 }
    );
  }
}
