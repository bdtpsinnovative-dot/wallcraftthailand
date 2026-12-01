import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { messaging } from '../../../lib/firebase-admin';
import { purgeVisitPlansEdgeCache } from '../../../lib/visit-plans-edge-cache';

const supabaseUrl = process.env.SUPABASE_URL!;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const MAX_RANGE_DAYS = 62;

async function purgeAfterVisitPlanChange() {
  try {
    await purgeVisitPlansEdgeCache();
  } catch (error) {
    // The write succeeded. Keep availability high; the 60-second edge TTL is the fallback.
    console.error('[VisitPlans] Failed to purge edge cache:', error);
  }
}

function readDateRange(searchParams: URLSearchParams) {
  const start = searchParams.get('start_date');
  const end = searchParams.get('end_date');
  // Older mobile releases do not send a date range. Preserve their existing
  // 12-week board until they update: 4 weeks back through 8 weeks forward.
  if (!start && !end) {
    const now = new Date();
    const monday = new Date(now);
    monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    monday.setHours(0, 0, 0, 0);
    const startDate = new Date(monday);
    startDate.setDate(startDate.getDate() - 28);
    const endDate = new Date(monday);
    endDate.setDate(endDate.getDate() + 55);
    endDate.setHours(23, 59, 59, 999);
    return { startDate, endDate, legacy: true } as const;
  }
  if (!start || !end || !/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return { error: 'ต้องระบุ start_date และ end_date ในรูปแบบ YYYY-MM-DD' } as const;
  }
  const startDate = new Date(`${start}T00:00:00.000Z`);
  const endDate = new Date(`${end}T23:59:59.999Z`);
  const days = (endDate.getTime() - startDate.getTime()) / 86400000 + 1;
  if (!Number.isFinite(days) || days < 1 || days > MAX_RANGE_DAYS) {
    return { error: `ช่วงวันที่ต้องอยู่ระหว่าง 1 ถึง ${MAX_RANGE_DAYS} วัน` } as const;
  }
  return { startDate, endDate, legacy: false } as const;
}

function visitPlanErrorResponse(err: any) {
  const rawMessage = String(err?.message || err || 'Internal Server Error');
  const missingRequiredColumn = /(start_time|end_time|client_request_id)/i.test(rawMessage)
    && /(column|schema cache|does not exist|could not find)/i.test(rawMessage);

  if (missingRequiredColumn) {
    return NextResponse.json({
      code: 'VISIT_PLAN_REQUIRED_COLUMNS_MISSING',
      error: 'ฐานข้อมูลยังไม่มีคอลัมน์ที่จำเป็นสำหรับแผนงาน กรุณารัน SQL migration ก่อน',
    }, { status: 500 });
  }

  const code = err?.code ? String(err.code) : 'VISIT_PLAN_REQUEST_FAILED';
  let friendlyMessage = 'บันทึกแผนงานไม่สำเร็จ กรุณาตรวจสอบข้อมูลแล้วลองใหม่';
  if (code === '23503') {
    friendlyMessage = 'ข้อมูลที่เลือกไม่ตรงกับข้อมูลในระบบ อาจเป็นบริษัท เซล หรือประเภทโครงการที่ถูกลบไปแล้ว';
  } else if (code === '22P02') {
    friendlyMessage = 'รูปแบบข้อมูลบางช่องไม่ถูกต้อง กรุณาเลือกข้อมูลใหม่แล้วลองอีกครั้ง';
  } else if (code === '42501') {
    friendlyMessage = 'ไม่มีสิทธิ์บันทึกแผนงานนี้ กรุณาเข้าสู่ระบบใหม่';
  }

  return NextResponse.json({
    code,
    error: friendlyMessage,
    details: err?.details || rawMessage,
    hint: err?.hint || null,
  }, { status: 500 });
}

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
    const assignedTo = searchParams.get('assigned_to');
    const range = readDateRange(searchParams);
    if ('error' in range) return NextResponse.json({ error: range.error }, { status: 400 });

    const { data: requesterProfile } = await supabase
      .from('profiles')
      .select('role, full_name')
      .eq('id', user.id)
      .single();

    const isAdmin = requesterProfile?.role === 'admin';

    const select = `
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
        profiles (id, full_name, avatar_url)`;
    const visitPlans: any[] = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      let query = supabase.from('visit_plans').select(select).eq('is_deleted', false)
        .gte('planned_date', range.startDate.toISOString()).lte('planned_date', range.endDate.toISOString())
        .order('planned_date', { ascending: true }).order('id', { ascending: true }).range(from, from + pageSize - 1);
      query = isAdmin && assignedTo && assignedTo !== 'all' ? query.eq('user_id', assignedTo) : (!isAdmin ? query.eq('user_id', user.id) : query);
      const { data, error } = await query;
      if (error) throw error;
      visitPlans.push(...(data || []));
      if (!data || data.length < pageSize) break;
    }

    const includeCancelled = searchParams.get('include_cancelled') === 'true';
    const includeAutoDropped = searchParams.get('include_auto_dropped') === 'true';

    // 🤖 กฎคำนวณออโต้ 20 วัน: แพลนที่เลยกำหนดเกิน 20 วัน และยังคงสถานะ pending (ไม่มีการเช็คอิน)
    // ถือว่าเซลล์ปล่อยงานไปแล้ว -> ระบบจะซ่อนจากแอปมือถืออัตโนมัติ เพื่อไม่ให้รกหน้าจอเซลล์
    const AUTO_DROP_DAYS = 20;
    const autoDropCutoff = new Date();
    autoDropCutoff.setDate(autoDropCutoff.getDate() - AUTO_DROP_DAYS);
    const autoDropCutoffStr = autoDropCutoff.toISOString().split('T')[0];

    const filteredPlans = (visitPlans || []).filter((plan: any) => {
      // 1. ถ้าถูกตั้งเป็น cancelled (ซ่อน) -> ซ่อนจากแอป
      if (!includeCancelled && plan.status === 'cancelled') {
        return false;
      }
      // 2. ถ้าเป็น pending และเลยกำหนดเกิน 20 วัน -> ซ่อนจากแอปอัตโนมัติ
      if (!includeAutoDropped && plan.status === 'pending' && plan.planned_date) {
        const pDateStr = String(plan.planned_date).split('T')[0];
        if (pDateStr < autoDropCutoffStr) {
          return false;
        }
      }
      return true;
    });

    const normalizedPlans = filteredPlans.map((plan: any) => {
      const profile = Array.isArray(plan.profiles)
        ? plan.profiles[0]
        : plan.profiles;
      const assignedName = typeof profile?.full_name === 'string'
        ? profile.full_name.trim()
        : null;

      return {
        ...plan,
        assigned_name: assignedName,
      };
    });

    return NextResponse.json(
      { visit_plans: normalizedPlans },
      {
        headers: {
          // Browsers and the Flutter client never retain private plan data.
          // Cloudflare Worker is the sole cache layer for this endpoint.
          'Cache-Control': 'no-store',
          'Cloudflare-CDN-Cache-Control': 'no-store',
          'X-Visit-Plans-Range': range.legacy ? 'legacy-default' : 'requested',
        },
      }
    );
  } catch (err: any) {
    console.error('[VisitPlans][GET] Error:', err);
    return visitPlanErrorResponse(err);
  }
}

export async function POST(request: Request) {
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

    const body = await request.json();
    const { planned_date, start_time, end_time, client_request_id, company_id, project_id, project_concept, project_type_id, product_category_id, user_id: assignedUserId } = body;

    if (!planned_date) {
      return NextResponse.json({ code: 'PLANNED_DATE_REQUIRED', error: 'กรุณาเลือกวันที่เข้าพบ' }, { status: 400 });
    }
    if (!company_id) {
      return NextResponse.json({ code: 'COMPANY_REQUIRED', error: 'กรุณาเลือกบริษัทก่อนบันทึกแผนงาน' }, { status: 400 });
    }

    if (client_request_id) {
      const { data: existingPlan, error: existingPlanError } = await supabase
        .from('visit_plans')
        .select('*')
        .eq('client_request_id', client_request_id)
        .maybeSingle();

      if (existingPlanError) throw existingPlanError;
      if (existingPlan) {
        return NextResponse.json({ ...existingPlan, already_created: true });
      }
    }

    const { data: requesterProfile } = await supabase
      .from('profiles')
      .select('role, full_name')
      .eq('id', user.id)
      .single();

    const isAdmin = requesterProfile?.role === 'admin';
    const targetUserId = (isAdmin && assignedUserId) ? assignedUserId : user.id;

    // โครงการจากประวัติออเดอร์อาจเป็น id ของ order_item_projects ไม่ใช่
    // projects.id จึงต้องตรวจสอบก่อน เพื่อไม่ให้ชน Foreign Key ตอนบันทึก
    let validProjectId: string | null = null;
    if (project_id) {
      const { data: projectRef, error: projectLookupError } = await supabase
        .from('projects')
        .select('id')
        .eq('id', project_id)
        .maybeSingle();
      if (projectLookupError) throw projectLookupError;
      validProjectId = projectRef?.id ?? null;
      if (!validProjectId) {
        console.warn(`[VisitPlans][POST] Project id ${project_id} was not found; saving project name as concept instead.`);
      }
    }

    const { data, error } = await supabase
      .from('visit_plans')
      .insert({
        planned_date,
        start_time: start_time || null,
        end_time: end_time || null,
        client_request_id: client_request_id || null,
        company_id,
        project_id: validProjectId,
        project_concept: project_concept || null,
        project_type_id: project_type_id || null,
        product_category_id: product_category_id || null,
        user_id: targetUserId,
        status: 'pending',
        is_deleted: false
      })
      .select()
      .single();

    if (error) throw error;

    // Send notification if admin assigns to someone else
    if (isAdmin && targetUserId !== user.id) {
      try {
        const { data: targetProfile } = await supabase
          .from('profiles')
          .select('fcm_tokens, full_name')
          .eq('id', targetUserId)
          .single();

        const rawTokens = targetProfile?.fcm_tokens;
        const fcmTokens = Array.isArray(rawTokens) 
          ? rawTokens.map((entry: any) => {
              if (typeof entry === 'string') return entry;
              if (entry && typeof entry === 'object' && 'token' in entry) {
                return typeof entry.token === 'string' ? entry.token : null;
              }
              return null;
            }).filter(Boolean)
          : [];

        if (fcmTokens.length > 0) {
          let companyName = 'ไม่ระบุบริษัท';
          if (company_id) {
            const { data: comp } = await supabase.from('companies').select('name').eq('id', company_id).single();
            if (comp) companyName = comp.name;
          }

          let projectName = project_concept;
          if (validProjectId) {
            const { data: proj } = await supabase.from('projects').select('project_name').eq('id', validProjectId).single();
            if (proj) projectName = proj.project_name;
          }

          const message = {
            notification: { 
              title: 'คุณได้รับมอบหมายแผนงานใหม่', 
              body: `${requesterProfile.full_name || 'แอดมิน'} ได้มอบหมายแผนการเข้าพบลูกค้า ${companyName} ให้คุณ` 
            },
            data: { type: 'new_visit_plan' },
            tokens: fcmTokens as string[],
            android: { priority: 'high' as const },
            apns: { payload: { aps: { sound: 'default', badge: 1 } } },
          };
          await messaging.sendEachForMulticast(message);
        }
      } catch (notifyErr) {
        console.error("Failed to send assignment notification:", notifyErr);
      }
    }

    await purgeAfterVisitPlanChange();
    return NextResponse.json(data);
  } catch (err: any) {
    console.error('[VisitPlans][POST] Error:', err);
    return visitPlanErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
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
    const body = await request.json();
    const id = searchParams.get('id') || body.id;
    if (!id) {
      return NextResponse.json({ code: 'VISIT_PLAN_ID_REQUIRED', error: 'ไม่พบรหัสแผนงานที่ต้องการแก้ไข' }, { status: 400 });
    }
    if (!body.planned_date) {
      return NextResponse.json({ code: 'PLANNED_DATE_REQUIRED', error: 'กรุณาเลือกวันที่เข้าพบ' }, { status: 400 });
    }
    if (!body.company_id) {
      return NextResponse.json({ code: 'COMPANY_REQUIRED', error: 'กรุณาเลือกบริษัทก่อนบันทึกแผนงาน' }, { status: 400 });
    }

    const { data: requesterProfile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single();
    const isAdmin = requesterProfile?.role === 'admin';

    let validProjectId: string | null = null;
    if (body.project_id) {
      const { data: projectRef, error: projectLookupError } = await supabase
        .from('projects')
        .select('id')
        .eq('id', body.project_id)
        .maybeSingle();
      if (projectLookupError) throw projectLookupError;
      validProjectId = projectRef?.id ?? null;
    }

    const updateData: Record<string, any> = {
      planned_date: body.planned_date,
      start_time: body.start_time || null,
      end_time: body.end_time || null,
      company_id: body.company_id,
      project_id: validProjectId,
      project_concept: body.project_concept || null,
      project_type_id: body.project_type_id || null,
      product_category_id: body.product_category_id || null,
    };
    if (body.status) updateData.status = body.status;
    if (isAdmin && body.user_id) updateData.user_id = body.user_id;

    let query = supabase.from('visit_plans').update(updateData).eq('id', id);
    if (!isAdmin) query = query.eq('user_id', user.id);

    const { data, error } = await query.select().single();
    if (error) {
      if (error.code === 'PGRST116') {
        return NextResponse.json({ code: 'VISIT_PLAN_NOT_FOUND', error: 'ไม่พบแผนงานนี้ หรือไม่มีสิทธิ์แก้ไข' }, { status: 404 });
      }
      throw error;
    }

    await purgeAfterVisitPlanChange();
    return NextResponse.json(data);
  } catch (err: any) {
    console.error('[VisitPlans][PATCH] Error:', err);
    return visitPlanErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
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

    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'Missing id parameter' }, { status: 400 });
    }

    const { data: requesterProfile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single();

    const isAdmin = requesterProfile?.role === 'admin';

    let query = supabase.from('visit_plans').delete().eq('id', id);
    if (!isAdmin) {
      query = query.eq('user_id', user.id);
    }

    const { error } = await query;

    if (error) throw error;
    await purgeAfterVisitPlanChange();
    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
