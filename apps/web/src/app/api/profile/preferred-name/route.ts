import { createSupabaseServerClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';

/**
 * GET /api/profile/preferred-name
 * The caller's own legal and preferred first name, for the self-service Settings card.
 * `employeeId` is null for accounts without an employee record; they cannot set a preferred name.
 */
export async function GET(): Promise<NextResponse> {
  try {
    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data, error } = await supabase
      .from('employees')
      .select('id, first_name, last_name, preferred_name')
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .maybeSingle();

    if (error) {
      console.error('Error loading preferred name:', error.message);
      return NextResponse.json({ error: 'Failed to load preferred name' }, { status: 500 });
    }

    return NextResponse.json({
      data: {
        employeeId: data?.id ?? null,
        firstName: data?.first_name ?? null,
        lastName: data?.last_name ?? null,
        preferredName: data?.preferred_name ?? null,
      },
    });
  } catch (error) {
    console.error('Unexpected error in GET /api/profile/preferred-name:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
