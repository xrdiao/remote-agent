import assert from 'node:assert/strict';
import {generateKeyPairSync, randomBytes} from 'node:crypto';
import {hubPkceChallenge} from '../../../server/hub/enrollment.mjs';

export function enrollmentApplicant(fields={}) {
  const code_verifier=randomBytes(32).toString('base64url');
  return { ...fields, code_verifier, challenge:hubPkceChallenge(code_verifier), transaction:randomBytes(24).toString('base64url') };
}
export const fixtureEntryKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
export async function enrollFixture(store,kind,subject,preset={},fields={}) {
  const applicant=enrollmentApplicant(fields);
  const {code_verifier,...identity}=applicant;
  await store.enrollment.open(store.cli,kind,preset,subject);
  const requested=await store.enrollment.request(kind,subject,identity);
  assert.equal(requested.state,'pending');
  await store.decide(requested.id,true);
  const grant=await store.enrollment.status(requested.id,kind,subject,identity);
  const result=kind==='agent'?grant:await store.enrollment.redeem(kind,subject,{...identity,request_id:requested.id,code:grant.code,code_verifier});
  assert.equal(result.state,'approved');
  return {...result,id:result.device};
}
