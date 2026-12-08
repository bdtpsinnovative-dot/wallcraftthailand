// app/api/v1/chat/route.ts
import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { AIService, getActiveProvidersSummary } from '../../../lib/services/aiService';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

async function resolveUserId(req: Request, fallbackUserId?: string | null): Promise<string> {
  const authHeader = req.headers.get('Authorization') || req.headers.get('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ') && supabaseUrl && supabaseServiceKey) {
    const token = authHeader.slice(7).trim();
    if (token) {
      try {
        const supabase = createClient(supabaseUrl, supabaseServiceKey);
        const {
          data: { user },
        } = await supabase.auth.getUser(token);
        if (user?.id) return user.id;
      } catch {
        // Fallback below for backward compatibility
      }
    }
  }
  const cleanFallback = (fallbackUserId || '').trim();
  return cleanFallback || 'anonymous';
}

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const sessionId = searchParams.get('session_id')?.trim();
    const fallbackUserId = searchParams.get('user_id');
    const resolvedUserId = await resolveUserId(req, fallbackUserId);

    if (sessionId) {
      const messages = await AIService.getSessionMessages(resolvedUserId, sessionId);
      return NextResponse.json({ sessionId, messages }, { headers: corsHeaders });
    }

    const sessions = await AIService.listSessions(resolvedUserId);
    const activeProviders = getActiveProvidersSummary();
    return NextResponse.json({ sessions, activeProviders }, { headers: corsHeaders });
  } catch (error: any) {
    console.error('[api/v1/chat GET] error:', error);
    return NextResponse.json(
      { error: error?.message || 'ไม่สามารถโหลดประวัติแชทได้' },
      { status: 500, headers: corsHeaders }
    );
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const message = String(body?.message || '').trim();
    const sessionId = body?.sessionId ? String(body.sessionId) : undefined;
    const fallbackUserId = body?.userId ? String(body.userId) : undefined;

    if (!message) {
      return NextResponse.json(
        { error: 'กรุณาพิมพ์หรือพูดข้อความก่อนส่งครับ' },
        { status: 400, headers: corsHeaders }
      );
    }

    const resolvedUserId = await resolveUserId(req, fallbackUserId);
    const result = await AIService.processUserChat(message, resolvedUserId, sessionId);

    return NextResponse.json(
      {
        reply: result.reply,
        sessionId: result.sessionId,
        provider: result.provider,
      },
      { headers: corsHeaders }
    );
  } catch (error: any) {
    console.error('[api/v1/chat POST] error:', error);
    return NextResponse.json(
      { error: error?.message || 'Internal Server Error' },
      { status: 500, headers: corsHeaders }
    );
  }
}

export async function DELETE(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const sessionId = searchParams.get('session_id')?.trim();
    const fallbackUserId = searchParams.get('user_id');

    if (!sessionId) {
      return NextResponse.json(
        { error: 'ต้องระบุ session_id ที่ต้องการลบ' },
        { status: 400, headers: corsHeaders }
      );
    }

    const resolvedUserId = await resolveUserId(req, fallbackUserId);
    await AIService.deleteSession(resolvedUserId, sessionId);

    return NextResponse.json({ ok: true, sessionId }, { headers: corsHeaders });
  } catch (error: any) {
    console.error('[api/v1/chat DELETE] error:', error);
    return NextResponse.json(
      { error: error?.message || 'ไม่สามารถลบประวัติแชทได้' },
      { status: 500, headers: corsHeaders }
    );
  }
}
