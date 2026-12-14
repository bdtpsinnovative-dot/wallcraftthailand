import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';
import {
  CACHE_TAGS,
  findDuplicateCompanyByNormalizedName,
  getCachedCompanies,
  splitCompanyNameEnTh,
  stripInvisibleChars,
} from '@/app/lib/public-cache';

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

export async function POST(request: Request) {
  try {
    const supabase = createClient(supabaseUrl!, supabaseServiceKey!);
    const body = await request.json();
    let { name, customer_type_id } = body;

    if (!name) return NextResponse.json({ error: 'กรุณาระบุชื่อบริษัท' }, { status: 400 });

    const cleanName = stripInvisibleChars(String(name)).replace(/\s+/g, ' ').trim();
    if (!cleanName) return NextResponse.json({ error: 'กรุณาระบุชื่อบริษัท' }, { status: 400 });

    // 🌟 แปลงค่าว่างให้เป็น null เพื่อให้ Database ยอมรับ
    if (customer_type_id === '' || customer_type_id === 'null') customer_type_id = null;

    // 🛡️ Anti-duplicate guard (normalized across corporate suffixes, &, Thai/EN parens, invisible chars)
    const normalizedMatch = await findDuplicateCompanyByNormalizedName(cleanName);
    if (normalizedMatch) {
      return NextResponse.json(
        { ...normalizedMatch, already_exists: true },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const safeLookup = cleanName.replace(/[,()]/g, ' ').trim();
    const { data: existingCompany } = await supabase
      .from('companies')
      .select('id, name, name_th, customer_type_id')
      .or(`name.ilike.${safeLookup},name_th.ilike.${safeLookup}`)
      .limit(1)
      .maybeSingle();

    if (existingCompany) {
      return NextResponse.json(
        { ...existingCompany, already_exists: true },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    // เก็บชื่ออังกฤษ/ไทยแยกคอลัมน์ ไม่ต่อ "(ชื่อไทย)" ไว้ใน name
    const split = splitCompanyNameEnTh(cleanName);
    const { data, error } = await supabase
      .from('companies')
      .insert({ name: split.name, name_th: split.name_th, customer_type_id: customer_type_id })
      .select('id, name, name_th, customer_type_id')
      .single();

    if (error) throw error;

    // Auto-purge companies cache immediately when a new company is added
    revalidateTag(CACHE_TAGS.COMPANIES, { expire: 0 });

    return NextResponse.json(data, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const typeId = searchParams.get('type_id') || '';
  const q = searchParams.get('q') || '';
  try {
    const data = await getCachedCompanies({ q, typeId });
    return NextResponse.json(data, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
