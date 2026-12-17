import { NextResponse } from 'next/server';
import { authenticateRequestUser, getSupabaseAdmin } from '@/app/lib/auth-helper';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const CURRENT_TERMS_VERSION = '1.1';

const VALID_SCOPES = new Set(['inventory', 'price_check', 'pi_records']);

function resolveScope(rawScope: unknown): 'inventory' | 'price_check' | 'pi_records' {
  if (typeof rawScope === 'string' && VALID_SCOPES.has(rawScope.trim())) {
    return rawScope.trim() as 'inventory' | 'price_check' | 'pi_records';
  }
  return 'pi_records';
}

function getMetadataKeys(scope: 'inventory' | 'price_check' | 'pi_records') {
  return {
    acceptedKey: `${scope}_terms_accepted`,
    versionKey: `${scope}_terms_version`,
    acceptedAtKey: `${scope}_terms_accepted_at`,
  };
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(request: Request) {
  try {
    const { user, error: authError } = await authenticateRequestUser(request);
    if (authError || !user) {
      return NextResponse.json(
        { success: false, error: 'Invalid or Expired Token' },
        { status: 401, headers: CORS_HEADERS }
      );
    }

    const url = new URL(request.url);
    const scope = resolveScope(url.searchParams.get('scope'));
    const { acceptedKey, versionKey, acceptedAtKey } = getMetadataKeys(scope);

    const meta = user.user_metadata || {};
    const accepted =
      meta[acceptedKey] === true && meta[versionKey] === CURRENT_TERMS_VERSION;

    return NextResponse.json(
      {
        success: true,
        scope,
        accepted,
        version: CURRENT_TERMS_VERSION,
        accepted_at: meta[acceptedAtKey] || null,
      },
      { headers: CORS_HEADERS }
    );
  } catch (err: any) {
    console.error('Usage Terms GET Error:', err);
    return NextResponse.json(
      { success: false, error: 'Internal Server Error' },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}

export async function POST(request: Request) {
  try {
    let body: any = {};
    try {
      body = await request.json();
    } catch (_) {}

    const { user, error: authError } = await authenticateRequestUser(
      request,
      body?.token ?? null
    );
    if (authError || !user) {
      return NextResponse.json(
        { success: false, error: 'Invalid or Expired Token' },
        { status: 401, headers: CORS_HEADERS }
      );
    }

    const url = new URL(request.url);
    const scope = resolveScope(body?.scope ?? url.searchParams.get('scope'));
    const { acceptedKey, versionKey, acceptedAtKey } = getMetadataKeys(scope);

    const supabase = getSupabaseAdmin();
    const acceptedAt = new Date().toISOString();
    const version =
      typeof body?.version === 'string' && body.version.trim().length > 0
        ? body.version.trim()
        : CURRENT_TERMS_VERSION;

    const updatedMeta = {
      ...(user.user_metadata || {}),
      [acceptedKey]: true,
      [versionKey]: version,
      [acceptedAtKey]: acceptedAt,
    };

    const { error: updateError } = await supabase.auth.admin.updateUserById(
      user.id,
      { user_metadata: updatedMeta }
    );

    if (updateError) {
      console.error('Usage Terms Update Error:', updateError.message);
      return NextResponse.json(
        { success: false, error: updateError.message },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        scope,
        accepted: true,
        version,
        accepted_at: acceptedAt,
      },
      { headers: CORS_HEADERS }
    );
  } catch (err: any) {
    console.error('Usage Terms POST Error:', err);
    return NextResponse.json(
      { success: false, error: 'Internal Server Error' },
      { status: 500, headers: CORS_HEADERS }
    );
  }
}
