# Revenue Rescue — staging provisioning rehearsal

Date: 2026-12-24. Target: eden-operations-staging (`cjnwvkzqdejozlfswoxp`). Production excluded.

## Evidence

- Local staging plan regression passed, including atomic rollback, duplicate rejection, seven security failures, test-only records, legacy bypass rejection and four membership rejection cases.
- Managed non-superuser ownership test passed at `8e17af9`; provisioning grant ordering corrected at `733e5df`.
- Four remote rollback-only rehearsals: ownership transfer denied; automatic administrative membership assertion rejected; function grant denied; final complete transaction succeeded with all embedded assertions.
- Independent post-rehearsal query confirmed all three billing tables, private billing schema and both billing roles absent.

## Managed PostgreSQL behavior

Role creation automatically grants postgres an ADMIN-only membership from supabase_admin (SET=false, INHERIT=false). Temporary SET membership from postgres is separately granted and revoked. Only the identified automatic membership is accepted by the provisioning assertion. Execution permission is granted to the billing login before transferring private function ownership.

## Security boundary

Test-only billing records; RLS on billing tables; private SECURITY DEFINER function owned by a non-login, non-BYPASSRLS executor; restricted session identity check; legacy public reconciliation execution and service-role direct evidence insertion revoked. The trusted backend must verify Stripe signatures and payment identity. Administrative authority is not eliminated.

## Outstanding gates

Audit effective permissions inherited through PUBLIC and existing schemas/functions, verify Data API exposure and default ACLs, review current Supabase documentation and security advisors, prepare a reproducible migration, obtain approval for persistent staging installation, provision restricted credentials securely, verify actual TLS and session identity, and run persistent signed payment reconciliation and retry tests. No network login or persistent billing installation has yet been validated. No production changes or live payment authorization.
