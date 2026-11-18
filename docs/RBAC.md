# RBAC — Roles and Permissions

هذه الوحدة جزء من **Core Platform** (وليست خاصة بـ CFMS) — أي وحدة أعمال
مستقبلية تستخدم نفس النظام دون تعديل.

## الجداول

| جدول | الغرض |
|---|---|
| `permissions` | كتالوج نظامي بالكامل (مشترك بين كل المؤسسات دوماً). لا Template+Override هنا. |
| `roles` | Template+Override. `is_system=true` (admin/staff) لا يمكن حذفه/تعديله. |
| `role_permissions` | جسر m:n بين دور وصلاحياته. |
| `user_roles` | إسناد مباشر: مستخدم ← دور، ضمن `organization_id` إلزامي، مع `organization_node_id` اختياري لنطاق أدق. |

*ملاحظة: تم إزالة نظام المجموعات (Groups, GroupRoles, UserGroups) وصلاحيات المجموعات (`groups.view`, `groups.manage`) بشكل دائم عبر الهجرة التصحيحية `20260826150000_remove_groups`.*

## مسار التفويض المعتمد

```
Users → UserRoles → Roles → RolePermissions → Permissions
```

يحسب `services/rbacService.ts::getEffectivePermissions(userId)` الصلاحيات حصرية من
`user_roles` المباشر.

## التحقق في الـ middleware

`middlewares/auth.ts::authorizePermission(code, nodeScopeResolver?)`:
1. يتحقق أن الكود موجود ضمن صلاحيات المستخدم الفعلية.
2. **إلزامي**: يتحقق من أن الصلاحية اكتُسبت ضمن السياق التنظيمي الصحيح — نطاق
   المؤسسة يأتي من تعيين الدور (`user_roles.organization_id`) ويجب أن يطابق
   `req.organizationId` — منع استخدام صلاحية اكتسبها المستخدم في مؤسسة "أ" على
   بيانات مؤسسة "ب" لمجرد كونه عضواً في كلتيهما. الصلاحيات نفسها (`permissions`)
   كتالوج نظامي مشترك لا تحمل `organization_id`.
3. اختياري: يتحقق من نطاق `organization_node_id` عبر محلّل العقدة الخاص بالمسار.

`authorize(...roleCodes)` القديم لا يزال يعمل (توافق خلفي) — يُفضَّل
`authorizePermission` لأي مسار جديد.

## مستلمو تصعيد SLA الآلي

تُستخدم صلاحيات الكتالوج نفسها، مع نطاق المؤسسة والعقدة المحفوظ في `user_roles`،
لاختيار مستلمي تصعيد SLA الآلي؛ لا يُستنتج الاستحقاق من اسم الدور (`admin`) وحده.
تُضبط السياسة في `organizations.notification_settings.slaEscalation` عبر صلاحيات
موجودة غير خاصة بالمنصة، مع `matchMode` يحدد `any` أو `all`. يبدأ الاختيار بالمستخدم
المُسنَد إذا كان حسابه وعضويته نشطين في المؤسسة، وإلا يقتصر البديل على أعضاء نشطين
بتعيين دور tenant-wide (`organization_node_id = NULL`)؛ لذلك لا تُرسل الإشعارات تلقائياً
إلى مستخدمي نطاق فرعي أو إلى مستخدم من مؤسسة أخرى.

## قواعد الملكية عند الإسناد

- لا يمكن إسناد دور لمستخدم غير عضو فعلياً في المؤسسة (`UserOrganization`) أولاً.
- الدور المُسنَد يجب أن يكون نظامياً أو مملوكاً لنفس المؤسسة تحديداً.
- لا يمكن إلغاء آخر `admin` في مؤسسة.

## صلاحية صحة صندوق الإشعارات (`notifications.outbox.view`)

- **النطاق**: صلاحية مستأجر مستقلة تماماً (`module: 'notifications'`).
- **الفصل عن سجل التدقيق**: صلاحية `audit.view` لا تمنح الوصول لصندوق الإشعارات (`/api/notifications/outbox`)، وصلاحية `notifications.outbox.view` لا تمنح الوصول لسجل التدقيق (`/api/audit-logs`).
- **المنح الافتراضي**: تُمنح حصراً لقالب دور مدير المستأجر النظامي العام (`code = 'admin', scope = 'tenant', is_system = true, organization_id = NULL`) عبر الهجرة `20261117100000_add_notification_outbox_view_permission`.
- **الأدوار المخصصة**: لا تُعدل تلقائياً ولا تُمنح الصلاحية إلا باختيار صريح من مدير المؤسسة عند إنشاء/تعديل الدور.

### توافق النشر (Deployment Compatibility Order)

> [!WARNING]
> تطبيق كود الواجهة الخلفية (Backend) والواجهة الأمامية (Frontend) المعتمد على `notifications.outbox.view` **قبل** تطبيق الهجرة في قاعدة البيانات سيؤدي إلى حرمان مديري النظام الحاليين من الوصول لشاشة `/admin/notification-outbox` ومسار `/api/notifications/outbox` (خطأ 403)؛ لأن الصلاحية لن تكون مسندة لأدوارهم بعد.

**ترتيب النشر الإلزامي الآمن لمنع أي انقطاع**:
1. **تطبيق هجرة قاعدة البيانات أولاً** (`npm run migrate` لتشغيل `20261117100000_add_notification_outbox_view_permission`): تضيف الصلاحية وتربطها بدور `admin` النظامي بصورة idempotent وآمنة دون تعطيل النظام القائم.
2. **نشر الواجهة الخلفية (Backend)**: تفعيل التحقق من الصلاحية الجديدة في مسار `GET /api/notifications/outbox`.
3. **نشر الواجهة الأمامية (Frontend)**: تفعيل الـ Gate والقائمة بناءً على الصلاحية الجديدة.
