// api/_lib/lms-klant-zoek.js
//
// Van een LMS-student naar de CRM-klant: eerst de onboarding, dan de
// onboarding die naar de LMS-student wijst (precies één klant), dan het
// e-mailadres (precies één klant). Geen gok: twee kandidaten = null.
// Gedeeld door de brieven (api/lms-brieven.js) en de regeling (api/lms-regeling.js).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function zoekKlant(crm, invoer) {
  if (invoer.crm_onboarding_id && UUID_RE.test(String(invoer.crm_onboarding_id))) {
    const { data } = await crm.from('onboardings').select('customer_id').eq('id', invoer.crm_onboarding_id).maybeSingle();
    if (data?.customer_id) return data.customer_id;
  }
  if (invoer.lms_student_id && UUID_RE.test(String(invoer.lms_student_id))) {
    const { data } = await crm.from('onboardings').select('customer_id').eq('dfo_lms_student_id', invoer.lms_student_id).not('customer_id', 'is', null).limit(2);
    const ids = [...new Set((data || []).map((r) => r.customer_id))];
    if (ids.length === 1) return ids[0];
  }
  const mail = String(invoer.email || '').trim().toLowerCase();
  if (mail) {
    const { data } = await crm.from('customers').select('id').ilike('email', mail).limit(2);
    if ((data || []).length === 1) return data[0].id;
  }
  return null;
}
