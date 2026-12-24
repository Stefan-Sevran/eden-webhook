# Persistent staging billing installation — 2026-12-24

Target: eden-operations-staging (cjnwvkzqdejozlfswoxp). Production untouched.

R6.3.2.5b.2: remote preflight 7/7: prerequisites present, three billing tables, private schema and billing roles absent. pg_net 0.20.4 remains an activation blocker.

R6.3.2.5b.3: installed the four SQL drafts using the reviewed staging-plan transformations and assertions in one committed transaction with 3s lock timeout. Independent subsequent query verified 8/8: all three billing tables RLS enabled, both roles NOLOGIN and without elevated attributes, direct anon/authenticated/billing-login table access denied, private schema/function access denied to anon/authenticated/service_role, service_role evidence table INSERT denied, legacy reconciliation execute denied to service_role, validated test-only customer/invoice constraints, all three tables empty. No credentials provisioned or processing enabled.

R6.3.2.5b.4: security advisor scan at 2026-12-24T10:49:37Z returned 17 INFO RLS without policies, 41 WARN authenticated SECURITY DEFINER, 1 WARN leaked password protection disabled, matching pre-installation counts. No findings named the newly installed billing objects. Existing findings remain open for appropriate review; advisor scan is not a security certification.

Activation remains blocked pending effective pg_net privilege isolation, restricted login provisioning and TLS/role verification, persistent genuine Stripe webhook validation, and production safeguards. Workspace and RRReport may proceed using controlled fixtures; no live payment processing authorized.
