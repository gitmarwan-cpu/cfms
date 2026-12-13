# CFMS — WP-04A.2 Final Delivery Report

Date: 2026-11-21

## Repository state

- Before and after: `feature/admin-ui-ux` at `b06ba21cebb5b531e31e2a38a1c825a6a3dd6269`.
- The worktree already contained uncommitted WP-related changes before execution; they were preserved and extended.
- No files were staged, committed, pushed, reverted, reset, stashed, or deleted.

## Delivered implementation

- Registered `platform.users.view_tenant_roles` in the platform permission catalog without adding it to the default `platform_admin` grants.
- Enforced the boundary at the API:
  - membership managers can discover and manage memberships but receive no tenant role assignments;
  - tenant-role viewers can read assignment metadata, but cannot manage memberships;
  - tenant-role mutations require both permissions;
  - platform-user detail responses independently gate memberships, tenant-role assignments, and platform roles.
- Returned only supported role-assignment states: `active` and `role_inactive`; account state remains separate.
- Updated platform membership and user-detail UI to clear protected data before reload, distinguish authorized/hidden role states, and identify inactive underlying roles.
- Added `organizationId` request validation for platform audit filtering. The existing service query retains `organization_id` plus its JSON/action `OR` filter, which Prisma groups as an AND with the tenant id.

## Validation evidence

- Passed: backend TypeScript typecheck and production build.
- Passed: frontend TypeScript typecheck and production build.
- Passed: focused database-free Jest suite — 3 suites, 45 tests:
  - `platformMembershipDiscovery.unit.test.js`
  - `platformAuditValidation.unit.test.js`
  - `platformRoleSubset.unit.test.js`
- Not run: PostgreSQL-backed integration tests and the edited platform-user membership integration test. The assignment explicitly prohibited any database connection.

## Remaining release conditions

- **Deployment blocker:** target environments must register the new catalog permission through the approved seed/provisioning process before deploying backend/frontend code that requires it. It is intentionally not automatically granted to any role.
- **Verification blocker:** run the PostgreSQL-backed authorization, cross-tenant disclosure, and audit-filter integration tests in an approved isolated database environment.
- **Deferred RBAC debt:** Platform role viewing and mutation remain coupled under `platform.users.manage`, as explicitly approved; this work package does not resolve that coupling.

## Assessment

The implementation scope is complete and the database-free checks pass. WP-04A.2 is not yet release-complete under its strict definition of done because database-backed integration validation and target-environment catalog registration were intentionally not performed. Proceed to WP-04A.3 only after those release conditions are satisfied.
